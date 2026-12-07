import { createModelRequestGate, requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postSessionStopRoute } from "../../../../../server";
import type { ModelToolCall } from "../../../../../model";
import { listOwedFlowRunTerminalNotices } from "../../../../../storage";
import { isFlowRunTerminalDeferredSync } from "../../../../../storage/sessions/sessionStopDeferral";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import {
	type AsyncKeepWorld, type KeepRequest, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";

// A Flow end that a Session Stop holds back is not delivered (async-behavior-table.md K43); it must not wake a wait either. The
// waits run in a notice Turn that a newer Flow's end opened after the Stop: such a Turn reads only a reminder of the Stop and does
// not lift the hold (a real input would deliver the summary and release it). External results: the tool results the model reads.

const until = (condition: () => boolean | Promise<boolean>, label: string) => waitUntil(condition, label, { timeoutMs: 15_000 });
/** Waits for its gate file and gives up on its own after 60 s. */
const gatedCommand = (gate: string) => `i=0; while [ ! -f ${gate} ]; do i=$((i+1)); [ $i -gt 1200 ] && exit 3; sleep 0.05; done; echo passed`;

async function saveShellGraph(world: AsyncKeepWorld, version: string, command: string) {
	await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
		.shellNode("work", { label: "Work", cwd: world.db.session.project_root, timeout_ms: 70_000, command })
		.end("end").edge("in", "start", "work").edge("out", "work", "end").build());
	return testGraphIdForVersion(version);
}

async function runAsUser(world: AsyncKeepWorld, version: string): Promise<string> {
	const started = await world.context.flowRunService!.startGraphVersionRun({
		graphId: testGraphIdForVersion(version), graphVersionId: version, clientCommandId: `run_${version}`, requestedBy: { actorId: "user" },
	});
	if (!started.flowRunId) throw new Error(`The Run did not start: ${JSON.stringify(started)}`);
	// Started, not waited for: Flow A stays on its gate until the Stop cancels it.
	void drainAppServerRuntime(world.context, started.flowRunId).catch(() => undefined);
	return started.flowRunId;
}

const flowRunStatus = (world: AsyncKeepWorld, id: string) => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(id) as { status: string }).status;
/** The result text of the tool call `toolCallId` as the next request of that Turn carries it. */
const structuredOf = (call: KeepRequest | undefined, toolCallId: string) =>
	(call?.request.input.find((item) => item.tool_result?.toolCallId === toolCallId)?.tool_result as { structured?: Record<string, unknown> } | undefined)?.structured ?? {};

describe("a Flow end held back by a Stop does not wake a wait", () => {
	it("K43: in a notice Turn after the Stop, an active Turn and a foreground graph.run do not receive by the held Flow end", async () => {
		let noticeTurn: string | undefined;
		const held = createModelRequestGate();
		await withAsyncKeepWorld({
			tag: "held-flow-end-wake",
			script: async (call) => {
				if (call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice")) noticeTurn = call.turnId;
				if (call.turnId !== noticeTurn) return { text: "ok" };
				if (call.turnRequest === 1) { await held.wait(call.request); return { tools: [requestCheckpoint()] }; }
				if (call.turnRequest === 2) return { tools: [{ tool_call_id: "wait_d", tool_id: "tool:graph.run", arguments_json: { graph_id: testGraphIdForVersion("version_held_d"), graph_version_id: "version_held_d" } }] };
				return { text: "done waiting" };
			},
		}, async (world) => {
			try {
				const root = world.db.session.project_root;
				await saveShellGraph(world, "version_held_a", gatedCommand("gate-a"));
				await saveShellGraph(world, "version_held_b", "echo B");
				await saveShellGraph(world, "version_held_d", gatedCommand("gate-d"));
				// Flow A runs when the Session Stop comes: its end is held back from Captain.
				const flowA = await runAsUser(world, "version_held_a");
				await until(() => ["running", "waiting_tool"].includes(flowRunStatus(world, flowA)), "Flow A running");
				const stopped = await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("held_stop"));
				expect(stopped.body).toMatchObject({ status: "applied" });
				await until(() => flowRunStatus(world, flowA) === "cancelled", "Flow A cancelled by the Stop");
				expect(listOwedFlowRunTerminalNotices(world.db).map((owed) => owed.flow_run_id)).toContain(flowA);
				expect(isFlowRunTerminalDeferredSync(world.db, "conversation_captain", flowA)).toBe(true);
				// Flow B starts after the Stop; its end opens a notice Turn, which reads a reminder only and keeps the hold.
				const flowB = await runAsUser(world, "version_held_b");
				await until(() => flowRunStatus(world, flowB) === "succeeded", "Flow B ended");
				await held.entered;
				held.release();
				await until(() => world.model.requests.some((call) => call.turnId === noticeTurn && call.turnRequest === 2), "the next request after the gate");
				const afterGate = world.model.requests.find((call) => call.turnId === noticeTurn && call.turnRequest === 2);
				// The held Flow end is absent even after the request is allowed to finish.
				expect(keepRequestText(afterGate!)).not.toContain(flowA);
				// The foreground graph.run on Flow D: it must still be waiting once its call has started and D runs.
				await until(() => Boolean(world.db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE flow_run_id NOT IN (?, ?) AND status='running'").get(flowA, flowB))
					|| Boolean(world.db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE flow_run_id NOT IN (?, ?) AND status='waiting_tool'").get(flowA, flowB)), "Flow D running");
				writeFileSync(join(root, "gate-d"), "open");
				await until(() => world.model.requests.some((call) => call.turnId === noticeTurn && call.turnRequest === 3), "graph.run returned");
				const afterRun = world.model.requests.find((call) => call.turnId === noticeTurn && call.turnRequest === 3);
				expect(keepRequestText(afterRun!)).not.toContain(flowA);
				expect(structuredOf(afterRun, "wait_d")).toMatchObject({ execution_phase: "terminal", status: "succeeded" });
				await world.waitForCaptainIdle();
				// The hold is still in place: A's end is still owed.
				expect(listOwedFlowRunTerminalNotices(world.db).map((owed) => owed.flow_run_id)).toContain(flowA);
				if (!existsSync(join(root, "gate-a"))) writeFileSync(join(root, "gate-a"), "open");
			} finally { held.release(); }
		});
	});
});
