import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createSessionCommand, startNimblingsServer } from "../../../../../server";
import { closeSessionDb, openSessionDb } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { nodeCommand } from "../../../../support/harnesses/appServerHarness";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// Trial A T6: a normal product close (SIGTERM path) while a Flow ShellNode command is running used to leave the command alive and the
// close unfinished. Real product host, real Flow, real child process; close must end the command and finish within a bounded time.

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const alive = (pid: number) => {
	try { process.kill(pid, 0); return true; } catch { return false; }
};

describe("normal product close with a running Flow ShellNode", { timeout: testTime(60_000) }, () => {
	it("ends the node command and completes the close within a bounded time", async () => {
		const workspaceRoot = mkdtempSync(join(tmpdir(), "nimblings-normal-shutdown-"));
		tempDirs.push(workspaceRoot);
		const pidFile = join(workspaceRoot, "node.pid");
		const sentinel = join(workspaceRoot, "node.sentinel");
		const barrierMs = 25_000;
		const script = `const fs=require("fs");fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{fs.writeFileSync(${JSON.stringify(sentinel)},"passed");process.exit(0)},${barrierMs});setInterval(()=>{},1000);`;
		const sessionId = "normal_shutdown_flow_shell";
		const server = await startNimblingsServer({ workspaceRoot, port: 0, sessionId });
		let pid = 0;
		let closed = false;
		try {
			const graphVersionId = "graph_version_normal_shutdown";
			await persistCompiledGraph(server.db, graphVersionId, createGraphFixtureBuilder().start("start")
				.shellNode("long", { label: "Long", cwd: workspaceRoot, timeout_ms: 120_000, command: nodeCommand(script) })
				.end("end").edge("s", "start", "long").edge("e", "long", "end").build());
			const response = await fetch(`${server.url}/sessions/${sessionId}/graph-versions/${graphVersionId}/runs`, {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: "client_normal_shutdown", payload: { graph_id: testGraphIdForVersion(graphVersionId), requested_by: { actor_id: "actor_captain" } } }),
			});
			expect(((await response.json()) as { status?: string }).status).toBe("accepted");
			pid = await vi.waitFor(() => {
				expect(existsSync(pidFile)).toBe(true);
				const text = readFileSync(pidFile, "utf8");
				expect(text).not.toBe("");
				return Number(text);
			}, { timeout: testTime(10_000), interval: 20 });
			expect(alive(pid)).toBe(true);

			const startedAt = Date.now();
			await server.close();
			closed = true;
			// The close Promise itself covers the cleanup: when it returns the command is already gone and the barrier was never reached.
			expect(Date.now() - startedAt).toBeLessThan(15_000);
			expect(alive(pid)).toBe(false);
			expect(existsSync(sentinel)).toBe(false);
		} finally {
			if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
			if (!closed) await server.close().catch(() => undefined);
		}
	});

	it("fails the close, names the owner and leaves the database open when Captain work does not settle", async () => {
		const workspaceRoot = mkdtempSync(join(tmpdir(), "nimblings-normal-shutdown-"));
		tempDirs.push(workspaceRoot);
		const server = await startNimblingsServer({ workspaceRoot, port: 0, sessionId: "normal_shutdown_stuck_captain" });
		const context = server.context!;
		const waitForIdle = () => new Promise<void>(() => undefined);
		context.captainInteractionService = { ...context.captainInteractionService, waitForIdle } as typeof context.captainInteractionService;
		try {
			await expect(server.close()).rejects.toThrow(/database stays open.*Captain interaction/s);
			// A writer was still active: the handle is still usable, nothing was closed behind it.
			expect(server.db!.sqlite.prepare("SELECT 1 AS one").get()).toEqual({ one: 1 });
		} finally {
			context.captainInteractionService = undefined;
			await server.close().catch(() => undefined);
		}
	}, testTime(30_000));

	it("still closes the other Sessions when one cannot settle: B's command ends and B's database is released", async () => {
		const workspaceRoot = mkdtempSync(join(tmpdir(), "nimblings-normal-shutdown-"));
		tempDirs.push(workspaceRoot);
		const pidFile = join(workspaceRoot, "b.pid");
		const script = `const fs=require("fs");fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`;
		const server = await startNimblingsServer({ workspaceRoot, port: 0, sessionId: "shutdown_session_a" });
		let pid = 0;
		try {
			const created = await createSessionCommand(server.context!, { clientCommandId: "client_shutdown_session_b", title: "B", requestedBy: { actorId: "actor_captain" } });
			if (created.status !== "completed") throw new Error(`session create ${created.status}`);
			const sessionB = String(created.result_ref?.session_id);
			const dbB = server.getSessionDb(sessionB)!;
			const graphVersionId = "graph_version_shutdown_b";
			await persistCompiledGraph(dbB, graphVersionId, createGraphFixtureBuilder().start("start")
				.shellNode("long", { label: "Long", cwd: workspaceRoot, timeout_ms: 120_000, command: nodeCommand(script) })
				.end("end").edge("s", "start", "long").edge("e", "long", "end").build());
			await fetch(`${server.url}/sessions/${sessionB}/graph-versions/${graphVersionId}/runs`, {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: "client_run_b", payload: { graph_id: testGraphIdForVersion(graphVersionId), requested_by: { actor_id: "actor_captain" } } }),
			});
			pid = await vi.waitFor(() => {
				expect(existsSync(pidFile)).toBe(true);
				const text = readFileSync(pidFile, "utf8");
				expect(text).not.toBe("");
				return Number(text);
			}, { timeout: testTime(10_000), interval: 20 });
			// Session A (the initial one, closed first) never settles its Captain work.
			const contextA = server.context!;
			contextA.captainInteractionService = { ...contextA.captainInteractionService, waitForIdle: () => new Promise<void>(() => undefined) } as typeof contextA.captainInteractionService;
			await expect(server.close()).rejects.toThrow(/database stays open.*Captain interaction/s);
			expect(alive(pid)).toBe(false);
			expect(server.getSessionDb(sessionB)).toBeUndefined();
			expect(server.getSessionDb("shutdown_session_a")).toBe(server.db);
			// B's database was really released (it opens again); A's is still held (a second open is refused).
			const reopenedB = await openSessionDb({ project_root: workspaceRoot, session_id: sessionB, create_if_missing: false });
			await closeSessionDb(reopenedB.db);
			await expect(openSessionDb({ project_root: workspaceRoot, session_id: "shutdown_session_a", create_if_missing: false })).rejects.toMatchObject({ code: "session_db_locked" });
		} finally {
			if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
			const heldContext = server.context;
			if (heldContext) heldContext.captainInteractionService = undefined;
			await server.close().catch(() => undefined);
		}
	}, testTime(60_000));
});
