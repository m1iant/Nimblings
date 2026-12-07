import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { assertScenarioApplicationChecks, runScenarioApplicationChecks } from "../../../../tooling/replay/commands/scenarioApplicationChecks";
import { testTime } from "../../../../support/common/testTime";
import { spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

it("external SIGTERM lets every authored foreground verifier reap its server group and release its port", async () => {
    const entries = (await readFile(resolve(import.meta.dirname, "../../../../data/scenarios/example-1-http-server/conversation.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const programs: string[] = [];
    for (const entry of entries) for (const call of entry.tool_calls ?? []) {
        const source = call.arguments_json.stdin_text as string | undefined;
        if (source?.includes('source = ') && source.includes('HTTP_FOREGROUND_VERIFY.py'))
            programs.push(JSON.parse(source.match(/^source = (.+)$/m)![1]!));
        else if (source?.includes('child = subprocess.Popen') && source.includes('captured_out')) programs.push(source);
    }
    expect(programs).toHaveLength(5);
    for (const program of programs) {
        const root = await mkdtemp(join(tmpdir(), "http-verifier-term-"));
        const reservation = createServer();
        await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
        const port = (reservation.address() as { port: number }).port;
        await new Promise<void>(resolve => reservation.close(() => resolve()));
        // A slow real health response holds the verifier inside its protected region.
        await writeFile(join(root, "service.py"), `import os,time\nfrom http.server import BaseHTTPRequestHandler,HTTPServer\nclass Handler(BaseHTTPRequestHandler):\n def do_GET(self):\n  time.sleep(60)\nport=int(os.environ['NIMBLINGS_REPLAY_PORT'])\nserver=HTTPServer(('127.0.0.1',port),Handler)\nprint(f'READY http://127.0.0.1:{port}',flush=True)\nserver.serve_forever()\n`);
        const child = spawn("python3", ["-u", "-c", program], { cwd: root, env: { ...process.env, NIMBLINGS_REPLAY_PORT: String(port) }, stdio: "ignore" });
        const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
        let serverPid: number | undefined;
        try {
            await expect.poll(async () => {
                try { serverPid = JSON.parse(await readFile(join(root, "HTTP_MANAGED_START.json"), "utf8")).pid; return Boolean(serverPid); }
                catch { return false; }
            }, { timeout: testTime(10000) }).toBe(true);
            await expect.poll(() => new Promise<boolean>(resolve => {
                const socket = createConnection({ host: "127.0.0.1", port });
                socket.once("connect", () => { socket.destroy(); resolve(true); });
                socket.once("error", () => resolve(false));
            }), { timeout: testTime(10000) }).toBe(true);
            child.kill("SIGTERM");
            expect(await exited).toBe(0);
            expect(() => process.kill(-serverPid!, 0)).toThrow();
            const receipt = JSON.parse(await readFile(join(root, "HTTP_FOREGROUND_VERIFICATION.json"), "utf8"));
            expect(receipt).toMatchObject({ status: "terminated", termination: "SIGTERM", cleanup: { in_finally: true, reaped: true, port_released: true } });
            const refused = await new Promise<boolean>(resolve => {
                const socket = createConnection({ host: "127.0.0.1", port });
                socket.once("connect", () => { socket.destroy(); resolve(false); });
                socket.once("error", error => resolve((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
            });
            expect(refused).toBe(true);
        } finally {
            child.kill("SIGKILL");
            await exited;
            if (serverPid) try { process.kill(-serverPid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
            await delay(20);
            await rm(root, { recursive: true, force: true });
        }
    }
}, testTime(30000));
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "http-application-contract-"));
    const workspace = join(root, "workspace"), artifacts = join(root, "acceptance");
    await mkdir(workspace);
    await mkdir(artifacts);
    // Reconstruct only application-source bytes from the current model-response fixture.
    // This is an application-check unit fixture, never a forged runtime/Scenario result.
    const text = await readFile(resolve(import.meta.dirname, "../../../../data/scenarios/example-1-http-server/conversation.jsonl"), "utf8");
    const files = new Map<string, string>();
    const paths = new Set(["service.py", "tests/test_http_service.py", "docs/http-service.md", "HTTP_FEATURE_BACKLOG.json"]);
    for (const entry of text.trim().split("\n").map(line => JSON.parse(line)))
        for (const call of entry.tool_calls ?? []) {
            const args = call.arguments_json;
            if (!paths.has(args.path))
                continue;
            if (call.tool_id === "tool:file.write")
                files.set(args.path, args.content);
            if (call.tool_id === "tool:file.update")
                for (const replacement of args.replacements) {
                    const before = files.get(args.path);
                    if (before === undefined || before.split(replacement.old_text).length !== 2)
                        throw Error(`Invalid application fixture replacement ${args.path}`);
                    files.set(args.path, before.replace(replacement.old_text, replacement.new_text));
                }
        }
    for (const [path, body] of files) {
        await mkdir(dirname(join(workspace, path)), { recursive: true });
        await writeFile(join(workspace, path), body);
    }
    return { root, workspace, artifacts, close: () => rm(root, { recursive: true, force: true }) };
}
async function check(scope: Awaited<ReturnType<typeof fixture>>) {
    return runScenarioApplicationChecks({ scenarioId: "example-1-http-server", workspace: scope.workspace, artifactRoot: scope.artifacts, viewport: { width: 1200, height: 800 } });
}
describe("generated HTTP application acceptance", () => {
    it("executes the restored HTTP sources and all 13 real client tests, checks protocol and DELETE independently, and cleans its child group/port", async () => {
        const scope = await fixture();
        try {
            const result = await check(scope);
            expect(result.failures).toEqual([]);
            expect(result.status).toBe("passed");
            expect(result.checks).toContain("http-path-and-delete");
            expect(result.checks).toContain("http-telemetry");
            expect(result.listener).toMatchObject({ closed: true, portReleased: true });
            expect(() => assertScenarioApplicationChecks(result)).not.toThrow();
        }
        finally {
            await scope.close();
        }
    }, testTime(90000));
    it("cannot turn missing generated files into PASS, even with a forged passed flag", async () => {
        const scope = await fixture();
        try {
            await rm(join(scope.workspace, "service.py"));
            const result = await check(scope);
            expect(result.status).toBe("failed");
            expect(result.listener).toBeUndefined();
            expect(() => assertScenarioApplicationChecks({ ...result, ok: true, status: "passed" })).toThrow("verification incomplete");
        }
        finally {
            await scope.close();
        }
    });
    it("keeps startup failure failed and proves cleanup before readiness", async () => {
        const scope = await fixture();
        try {
            await writeFile(join(scope.workspace, "service.py"), "raise SystemExit(7)\n");
            const result = await check(scope);
            expect(result.status).toBe("failed");
            expect(result.failures.join(" ")).toContain("startup");
            expect(result.listener).toMatchObject({ closed: true, portReleased: true });
            expect(() => assertScenarioApplicationChecks(result)).toThrow("verification incomplete");
        }
        finally {
            await scope.close();
        }
    }, testTime(30000));
    it("rejects broken HTTP bytes despite a client that merely prints a passing summary, and still cleans up", async () => {
        const scope = await fixture();
        try {
            const path = join(scope.workspace, "service.py"), source = await readFile(path, "utf8"), broken = source.replace('"application/json; charset=utf-8"', '"text/plain"');
            expect(broken).not.toBe(source);
            await writeFile(path, broken);
            await writeFile(join(scope.workspace, "tests/test_http_service.py"), 'import sys\nprint("Ran 13 tests\\n\\nOK",file=sys.stderr)\n');
            const result = await check(scope);
            expect(result.status).toBe("failed");
            expect(result.failures.join(" ")).toContain("JSON content type");
            expect(result.listener).toMatchObject({ closed: true, portReleased: true });
        }
        finally {
            await scope.close();
        }
    }, testTime(30000));
    it("rejects an incomplete telemetry backlog rather than blessing missing completion", async () => {
        const scope = await fixture();
        try {
            const path = join(scope.workspace, "HTTP_FEATURE_BACKLOG.json"), value = JSON.parse(await readFile(path, "utf8"));
            value.backlog.find((x: {
                id: string;
            }) => x.id === "telemetry").status = "pending";
            await writeFile(path, JSON.stringify(value));
            const result = await check(scope);
            expect(result.status).toBe("failed");
            expect(result.failures.join(" ")).toContain("backlog");
            expect(result.listener).toBeUndefined();
        }
        finally {
            await scope.close();
        }
    });
    it("rejects absent telemetry independently of a client printing success", async () => {
        const scope = await fixture();
        try {
            const path = join(scope.workspace, "service.py"), source = await readFile(path, "utf8");
            const broken = source.replace('"X-Request-Count"', '"X-Hidden-Count"');
            expect(broken).not.toBe(source);
            await writeFile(path, broken);
            await writeFile(join(scope.workspace, "tests/test_http_service.py"), 'import sys\nprint("Ran 13 tests\\n\\nOK",file=sys.stderr)\n');
            const result = await check(scope);
            expect(result.status).toBe("failed");
            expect(result.failures.join(" ")).toContain("request-count header");
            expect(result.listener).toMatchObject({ closed: true, portReleased: true });
        } finally { await scope.close(); }
    }, testTime(30000));
    it("does not execute a generated file escaping the fresh workspace", async () => {
        const scope = await fixture();
        try {
            const path = join(scope.workspace, "service.py"), outside = join(scope.root, "outside.py");
            await writeFile(outside, "raise SystemExit(0)\n");
            await rm(path);
            await symlink(outside, path);
            const result = await check(scope);
            expect(result.status).toBe("failed");
            expect(result.failures.join(" ")).toContain("escapes workspace");
            expect(result.listener).toBeUndefined();
        }
        finally {
            await scope.close();
        }
    });
});
