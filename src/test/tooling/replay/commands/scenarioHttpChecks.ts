/** HTTP acceptance executes the generated files, independently of narrated receipts. */
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import type { ApplicationCheckResult } from "./scenarioApplicationChecks";
import { testTime } from "../../../support/common/testTime";
export const HTTP_APPLICATION_CHECKS = ["generated-http-files", "http-readiness", "http-client-suite", "http-base-and-errors", "http-path-and-delete", "http-backlog-scope", "http-telemetry", "http-cleanup"] as const;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const runFile = promisify(execFile);
async function freshPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string")
        throw new Error("HTTP acceptance port missing.");
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return address.port;
}
async function portReleased(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = createConnection({ host: "127.0.0.1", port });
        const finish = (value: boolean) => { socket.destroy(); resolve(value); };
        socket.once("connect", () => finish(false));
        socket.once("error", error => finish((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
        socket.setTimeout(1000, () => finish(false));
    });
}
function requireFact(value: unknown, message: string): asserts value { if (!value)
    throw new Error(message); }
async function request(port: number, method: string, path: string, status: number, payload: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, signal: AbortSignal.timeout(testTime(5000)) });
    const body = await response.text();
    // Objects below are already in lexical key order, as specified by the service contract.
    const expected = JSON.stringify(payload) + "\n";
    requireFact(response.status === status, `${method} ${path}: status ${response.status}, expected ${status}`);
    requireFact(response.headers.get("content-type") === "application/json; charset=utf-8", `${path}: JSON content type`);
    requireFact(response.headers.get("content-length") === String(Buffer.byteLength(body)), `${path}: byte Content-Length`);
    requireFact(response.headers.get("connection")?.toLowerCase() === "close", `${path}: Connection close`);
    requireFact(body === expected, `${method} ${path}: deterministic JSON body mismatch`);
    const count = response.headers.get("x-request-count");
    requireFact(count && /^[1-9][0-9]*$/.test(count), `${path}: request-count header`);
    return Number(count);
}
export async function checkHttpApplication(workspace: string, artifactRoot: string, result: ApplicationCheckResult): Promise<ApplicationCheckResult> {
    result.ok = false;
    result.status = "failed";
    await mkdir(artifactRoot, { recursive: true });
    try {
        const root = await realpath(workspace);
        for (const path of ["service.py", "tests/test_http_service.py", "docs/http-service.md", "HTTP_FEATURE_BACKLOG.json"]) {
            const actual = await realpath(join(root, path));
            const rel = relative(root, actual);
            requireFact(!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && (await stat(actual)).isFile(), `HTTP file escapes workspace: ${path}`);
            const body = await readFile(actual);
            requireFact(body.length > 0, `Empty generated HTTP file: ${path}`);
            result.assets.push({ path, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") });
        }
        result.checks.push("generated-http-files");
        const backlog = JSON.parse(await readFile(join(root, "HTTP_FEATURE_BACKLOG.json"), "utf8"));
        requireFact(backlog.schema_version === 1 && JSON.stringify(backlog.backlog?.map((x: {
            id: string;
            status: string;
        }) => [x.id, x.status])) === JSON.stringify([["base", "complete"], ["path", "complete"], ["delete", "complete"], ["telemetry", "complete"], ["deeper_verification", "complete"]]), "HTTP backlog must truthfully record all five features complete after the six Runs.");
        result.checks.push("http-backlog-scope");
        const port = await freshPort();
        const child = spawn("python3", ["-u", "service.py"], { cwd: root, env: { ...process.env, NIMBLINGS_REPLAY_PORT: String(port) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        let output = "", errorOutput = "", spawnError: Error | undefined, closed = false;
        const terminal = new Promise<void>(resolve => { child.once("error", error => { spawnError = error; }); child.once("close", () => { closed = true; resolve(); }); });
        const waitForExit = async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([terminal, new Promise<void>(resolve => { timer = setTimeout(resolve, testTime(5000)); })]);
            } finally {
                clearTimeout(timer);
            }
        };
        child.stdout.on("data", data => { output = (output + String(data)).slice(-65536); });
        child.stderr.on("data", data => { errorOutput = (errorOutput + String(data)).slice(-65536); });
        try {
            const deadline = Date.now() + testTime(10000);
            while (!output.split(/\r?\n/).includes(`READY http://127.0.0.1:${port}`)) {
                if (spawnError || closed)
                    throw new Error(`Generated HTTP service failed startup: ${spawnError?.message ?? errorOutput}`);
                requireFact(Date.now() < deadline, "Generated HTTP service READY timeout.");
                await pause(20);
            }
            requireFact(child.pid, "Generated HTTP child PID missing.");
            const marker = JSON.parse(await readFile(join(root, "HTTP_SERVER_PID.json"), "utf8"));
            requireFact(marker.pid === child.pid && marker.host === "127.0.0.1" && marker.port === port, "Generated HTTP PID/port marker mismatch.");
            result.listener = { owner: "application-acceptance", pid: child.pid, host: "127.0.0.1", port, url: `http://127.0.0.1:${port}`, closed: false, portReleased: false };
            await request(port, "GET", "/health", 200, { status: "ok" });
            result.checks.push("http-readiness");
            const client = await runFile("python3", ["tests/test_http_service.py", "--base-url", result.listener.url], { cwd: root, env: { ...process.env, NIMBLINGS_REPLAY_PORT: String(port) }, timeout: testTime(60000), maxBuffer: 1048576 });
            requireFact(/Ran 13 tests\b/.test(client.stderr) && /\bOK\s*$/.test(client.stderr), "Generated HTTP client did not execute all 13 tests.");
            result.metrics.push({ client_stdout: client.stdout, client_stderr: client.stderr });
            result.checks.push("http-client-suite");
            for (const [path, status, payload] of [["/hello?name=Ada", 200, { message: "Hello, Ada!" }], ["/hello?name=Zo%C3%AB", 200, { message: "Hello, Zoë!" }], ["/hello", 400, { error: "missing_name" }], ["/hello?name=", 400, { error: "missing_name" }], ["/does-not-exist", 404, { error: "not_found" }]] as const)
                await request(port, "GET", path, status, payload);
            await request(port, "POST", "/health", 501, { error: "unsupported_method" });
            result.checks.push("http-base-and-errors");
            for (const id of ["42", "12345678901234567890"]) {
                await request(port, "GET", `/items/${id}`, 200, { id });
                for (let repeat = 0; repeat < 2; repeat++)
                    await request(port, "DELETE", `/items/${id}`, 200, { deleted: true, id });
                await request(port, "GET", `/items/${id}`, 200, { id });
            }
            for (const method of ["GET", "DELETE"]) {
                for (const path of ["/items", "/items/0", "/items/01", "/items/42/extra", "/items/%34%32"])
                    await request(port, method, path, 400, { error: "invalid_item_path" });
                await request(port, method, "/itemsXYZ/42", 404, { error: "not_found" });
            }
            result.checks.push("http-path-and-delete");
            const metrics = async () => {
                const response = await fetch(result.listener!.url + "/metrics", { signal: AbortSignal.timeout(testTime(5000)) });
                const body = await response.text(), count = Number(response.headers.get("x-request-count"));
                requireFact(response.status === 200 && Number.isSafeInteger(count) && count > 0, "HTTP metrics status/count");
                requireFact(body === JSON.stringify({ request_count: count }) + "\n", "HTTP metrics body/header equality");
                return count;
            };
            const baseline = await metrics();
            requireFact(await metrics() === baseline + 1, "HTTP metrics must advance on each request");
            let count = baseline + 1;
            for (const [method, path, status, payload] of [["GET", "/hello?name=Ada&name=Grace", 200, { message: "Hello, Ada!" }], ["GET", "/hello?name=&name=Ada", 400, { error: "missing_name" }], ["DELETE", "/items/42", 200, { deleted: true, id: "42" }], ["GET", "/items/42", 200, { id: "42" }], ["OPTIONS", "/metrics", 501, { error: "unsupported_method" }]] as const)
                requireFact(await request(port, method, path, status, payload) === ++count, "HTTP mixed response telemetry delta");
            const head = await fetch(result.listener.url + "/metrics", { method: "HEAD", signal: AbortSignal.timeout(testTime(5000)) });
            requireFact(head.status === 501 && await head.text() === "" && Number(head.headers.get("x-request-count")) === ++count, "HTTP HEAD framing/count");
            requireFact(Number(head.headers.get("content-length")) === Buffer.byteLength(JSON.stringify({ error: "unsupported_method" }) + "\n"), "HTTP HEAD representation length");
            requireFact(await metrics() === count + 1, "HTTP final metrics must include errors, methods and itself");
            result.checks.push("http-telemetry");
        }
        finally {
            const signal = (name: NodeJS.Signals) => { if (!closed && child.pid)
                try {
                    process.kill(-child.pid, name);
                }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
                        throw error;
                } };
            signal("SIGTERM");
            await waitForExit();
            if (!closed) {
                signal("SIGKILL");
                await waitForExit();
            }
            const released = await portReleased(port);
            // Also publish cleanup on failures before readiness, without making them PASS.
            result.listener ??= { owner: "application-acceptance", pid: child.pid ?? 0, host: "127.0.0.1", port, url: `http://127.0.0.1:${port}`, closed: false, portReleased: false };
            result.listener.closed = closed;
            result.listener.portReleased = released;
            result.metrics.push({ server_stdout: output, server_stderr: errorOutput, exit_code: child.exitCode, signal: child.signalCode });
            requireFact(closed && released, "Generated HTTP process group or port cleanup failed.");
            result.checks.push("http-cleanup");
        }
        result.ok = HTTP_APPLICATION_CHECKS.every(name => result.checks.includes(name));
        result.status = result.ok ? "passed" : "failed";
    }
    catch (error) {
        result.failures.push(error instanceof Error ? error.message : String(error));
    }
    await writeFile(join(artifactRoot, "http-application.json"), JSON.stringify(result, null, 2));
    return result;
}
