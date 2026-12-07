import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createForegroundRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	ensureCaptainSessionFacts,
	pauseFlowRunCommand,
	postSessionStopRoute,
	runGraphVersionCommand,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { nodeCommand } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// A Session-wide Stop or Kill must reach the running ShellNode of a Flow the same way the Stop FlowRun button does: the Flow runtime's
// own cancellation ends the node's foreground command. Real Flow, real ShellNode, a real child process; the clock is 2030-01-01.

const BARRIER_MS = 6000;

type Case = { action: "stop" | "kill"; paused: boolean };
const CASES: Case[] = [
	{ action: "stop", paused: false },
	{ action: "kill", paused: false },
	{ action: "stop", paused: true },
	{ action: "kill", paused: true },
];

const alive = (pid: number) => {
	try { process.kill(pid, 0); return true; } catch { return false; }
};

describe("a Session Stop or Kill ends the running ShellNode of a Flow", () => {
	for (const { action, paused } of CASES) {
		it(`${action}${paused ? " of a paused Flow" : ""}: the child process exits, never passes the barrier, the shell operation is cancelled`, async () => {
			const db = await openTempSessionDb();
			const pidFile = join(db.session.project_root, `pid-${action}-${paused}`);
			const sentinel = join(db.session.project_root, `sentinel-${action}-${paused}`);
			const script = `const fs=require("fs");fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{fs.writeFileSync(${JSON.stringify(sentinel)},"passed");process.exit(0)},${BARRIER_MS});setInterval(()=>{},1000);`;
			const graphVersionId = `stop_flow_${action}_${paused}`;
			await persistCompiledGraph(db, graphVersionId, createGraphFixtureBuilder().start("start")
				.shellNode("long", { label: "Long", cwd: db.session.project_root, timeout_ms: 20_000, command: nodeCommand(script) })
				.end("end").edge("s", "start", "long").edge("e", "long", "end").build());
			const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
			await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
			const context = createForegroundRealShellAppServerContext({
				sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
				ids: createDeterministicIdSource(`stop-flow-${action}-${paused}`), now: () => clock.tick(),
				model: { provider_id: "fake", model_id: "deterministic" }, adapter: new FakeProviderAdapter({ scripts: [] }),
			});
			let pid = 0;
			try {
				// The command returns when the Flow ends, so it is not awaited before the Stop.
				const running = runGraphVersionCommand(context, {
					graphId: testGraphIdForVersion(graphVersionId), graphVersionId, clientCommandId: `run_${action}_${paused}`,
					requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain", turnId: "turn_1" },
				});
				const flowRunId = await vi.waitFor(() => {
					const row = db.sqlite.prepare("SELECT flow_run_id FROM flow_runs LIMIT 1").get() as { flow_run_id: string } | undefined;
					expect(row).toBeDefined();
					return row!.flow_run_id;
				}, { timeout: testTime(8000), interval: 20 });
				pid = await vi.waitFor(() => {
					expect(existsSync(pidFile)).toBe(true);
					const text = readFileSync(pidFile, "utf8");
					expect(text).not.toBe("");
					return Number(text);
				}, { timeout: testTime(8000), interval: 20 });
				expect(alive(pid)).toBe(true);
				if (paused) {
					const pause = await pauseFlowRunCommand(context, { flowRunId: flowRunId, clientCommandId: `pause_${action}`, requestedBy: { actorId: "actor_captain" } });
					expect(pause.status).toBe("completed");
				}
				const response = await postSessionStopRoute(context, { sessionId: context.sessionId, action }, { client_command_id: `${action}_${paused}`, payload: { requested_by: { actor_id: "actor_captain" } } });
				expect(response.body).toMatchObject({ status: "applied", kind: action });
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "cancelled" });
				// The child is gone well before the barrier, and never writes the sentinel.
				await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: testTime(1500), interval: 20 });
				await new Promise((resolve) => setTimeout(resolve, BARRIER_MS + 700));
				expect(existsSync(sentinel)).toBe(false);
				await running;
				const operation = db.sqlite.prepare(`SELECT operation.operation_status AS status, operation.outcome AS outcome FROM tool_invocations tool
					JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:shell.exec'`).get() as { status: string; outcome: string };
				expect(operation).toEqual({ status: "finished", outcome: "cancelled" });
				expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id='long'").get()).toEqual({ status: "cancelled" });
			} finally {
				if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
				for (const file of [pidFile, sentinel]) if (existsSync(file)) rmSync(file, { force: true });
			}
		}, testTime(40_000));
	}
});
