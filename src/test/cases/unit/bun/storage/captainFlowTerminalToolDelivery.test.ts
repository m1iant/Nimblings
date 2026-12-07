import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	createFlowRun,
	createGraphWithSnapshot,
	ensureCaptainActorConversation,
	listOwedFlowRunTerminalNotices,
	readFlowRunTerminalDeliveriesSync,
	readCaptainFlowRunWatchSync,
	markFlowRunRunning,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	appendRunningModelToolFixture,
	completeTestModelToolInvocation,
	completeTestModelToolInvocationInTx,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// When Captain's graph.run result carries a Flow's end, the same
// transaction that writes the result records a tool_result delivery, and the Flow watch reads the delivery table.
// Real FlowRuns, a real Captain Turn and the real tool-result write path; nothing is faked past that.

const at = (second: number) => `2026-11-09T02:00:${String(second).padStart(2, "0")}.000Z`;
type End = "succeeded" | "failed" | "cancelled" | "interrupted";

async function dbWithFlows(flowRuns: Array<{ id: string; end?: End }>): Promise<SessionDbHandle> {
	const db = await openTempSessionDb();
	createGraphWithSnapshot(db, {
		graph_id: "graph_t", graph_snapshot_id: "snapshot_t",
		graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build()),
		created_at: at(0),
	});
	let second = 1;
	for (const flowRun of flowRuns) {
		createFlowRun(db, { flow_run_id: flowRun.id, graph_snapshot_id: "snapshot_t", created_at: at(second++) });
		markFlowRunRunning(db, flowRun.id, at(second++));
		if (flowRun.end) terminalizeFlowRun(db, { flow_run_id: flowRun.id, status: flowRun.end as never, terminal_at: at(second++) });
	}
	return db;
}

function openCaptainTurn(db: SessionDbHandle) {
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at(20) });
	submitCommand(db, {
		client_command_id: "user_1", command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: "run it" }, server_ids: { command_id: "command_1", input_item_id: "input_1" }, now: at(21),
	});
	applyQueuedCommand(db, "command_1", { turn_id: "turn_1" }, at(21));
	startTurn(db, "turn_1", at(22));
}

let counter = 0;
/** Captain calls a tool and the call's result is written the way production writes it. Returns the invocation and result ids. */
async function callTool(db: SessionDbHandle, toolId: string, structured: Record<string, unknown>, ok = true) {
	const n = ++counter;
	const provenance = { session_id: "session_test", conversation_id: "conversation_captain", turn_id: "turn_1", actor_id: "actor_captain" } as never;
	await appendRunningModelToolFixture(db, {
		model_call_id: `model_${n}`, model_tool_call_id: `call_${n}`, tool_invocation_id: `tool_${n}`, tool_id: toolId,
		arguments_json: {}, provenance, occurred_at: at(24),
	});
	completeTestModelToolInvocation(db, {
		tool_invocation_id: `tool_${n}`, outcome: ok ? "success" : "failure", result_item_id: `result_${n}`, terminal_at: at(25),
		tool_result: ok
			? { ok: true, summary: "done", modelText: "{}", structured: structured as never }
			: { ok: false, summary: "ended", modelText: "{}", structured: structured as never, error: { code: "graph_run_ended", message: "ended", retryable: false } },
	});
	// The result puts the Turn back in the queue; the next model call needs it running again.
	startTurn(db, "turn_1", at(26));
	return { tool: `tool_${n}`, result: `result_${n}` };
}

const terminal = (flowRun: string, status: End) => ({ execution_phase: "terminal", status, flow_run_id: flowRun, graph_id: "graph_t", graph_version_id: "snapshot_t" });
const attention = (flowRun: string) => ({ execution_phase: "attention", status: "running", flow_run_id: flowRun, graph_id: "graph_t", after_event_seq: 1, attention: [] });
const deliveries = (db: SessionDbHandle) => db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries").get() as { n: number };

describe("Captain's graph.run result that carries a Flow's end", () => {
	it("records exactly one tool_result delivery in the transaction that writes the graph.run result", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "succeeded" }]);
		openCaptainTurn(db);
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
		const call = await callTool(db, "tool:graph.run", terminal("flow_a", "succeeded"));
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_a")).toMatchObject([
			{ flow_run_id: "flow_a", channel: "tool_result", item_id: call.result, tool_invocation_id: call.tool },
		]);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
	});

	for (const end of ["failed", "cancelled", "interrupted"] as const) {
		it(`records the delivery for a ${end} Flow whose result is an error result`, async () => {
			const db = await dbWithFlows([{ id: "flow_a", end }]);
			openCaptainTurn(db);
			const call = await callTool(db, "tool:graph.run", terminal("flow_a", end), false);
			expect(readFlowRunTerminalDeliveriesSync(db, "flow_a")).toMatchObject([{ channel: "tool_result", item_id: call.result, tool_invocation_id: call.tool }]);
			expect(deliveries(db)).toEqual({ n: 1 });
		});
	}

	it("records nothing for a result that is not the end: attention, or a call on a Flow that still runs", async () => {
		const db = await dbWithFlows([{ id: "flow_b", end: "failed" }, { id: "flow_a" }]);
		openCaptainTurn(db);
		await callTool(db, "tool:graph.run", attention("flow_a"));
		// A result that says terminal for a Flow whose end was never recorded does not break the call and records nothing.
		await callTool(db, "tool:graph.run", terminal("flow_a", "succeeded"));
		await callTool(db, "tool:graph.run", terminal("flow_unknown", "succeeded"));
		expect(deliveries(db)).toEqual({ n: 0 });
		// The end of flow_b is still owed.
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_b"]);
	});

	it("records nothing for a tool that is not graph.run, even with a terminal-looking result (graph.wait is no longer a tool)", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		openCaptainTurn(db);
		await callTool(db, "tool:test", terminal("flow_a", "failed"), false);
		await callTool(db, "tool:graph.wait", terminal("flow_a", "failed"), false);
		expect(deliveries(db)).toEqual({ n: 0 });
	});

	it("registers an end once when two calls return it: the second is a read", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "succeeded" }]);
		openCaptainTurn(db);
		const first = await callTool(db, "tool:graph.run", terminal("flow_a", "succeeded"));
		const second = await callTool(db, "tool:graph.run", terminal("flow_a", "succeeded"));
		const rows = readFlowRunTerminalDeliveriesSync(db, "flow_a");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ item_id: first.result, tool_invocation_id: first.tool });
		expect(second.tool).not.toBe(first.tool);
	});

	it("rolls the delivery back with the result when the transaction fails after it", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "succeeded" }]);
		openCaptainTurn(db);
		const provenance = { session_id: "session_test", conversation_id: "conversation_captain", turn_id: "turn_1", actor_id: "actor_captain" } as never;
		await appendRunningModelToolFixture(db, {
			model_call_id: "model_rb", model_tool_call_id: "call_rb", tool_invocation_id: "tool_rb", tool_id: "tool:graph.run",
			arguments_json: {}, provenance, occurred_at: at(24),
		});
		expect(() => db.transaction((tx) => {
			completeTestModelToolInvocationInTx(tx, {
				tool_invocation_id: "tool_rb", outcome: "success", result_item_id: "result_rb", terminal_at: at(25),
				tool_result: { ok: true, summary: "done", modelText: "{}", structured: terminal("flow_a", "succeeded") as never },
			});
			expect(deliveries(db)).toEqual({ n: 1 });
			throw new Error("the write failed after the result");
		})).toThrow("write failed");
		expect(deliveries(db)).toEqual({ n: 0 });
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
	});
});

describe("Flow watch reads the delivery table", () => {
	it("says the end was reported by a tool exactly when a tool_result delivery exists", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "succeeded" }]);
		openCaptainTurn(db);
		expect(readCaptainFlowRunWatchSync(db, "flow_a").terminal_reported_by).toBeUndefined();
		await callTool(db, "tool:graph.run", terminal("flow_a", "succeeded"));
		expect(readCaptainFlowRunWatchSync(db, "flow_a")).toMatchObject({ terminal_reported_by: "tool" });
	});

	it("does not decide from the attention cursor: a result that carries a cursor but no end leaves the end unreported", async () => {
		const db = await dbWithFlows([{ id: "flow_a" }]);
		openCaptainTurn(db);
		await callTool(db, "tool:graph.run", attention("flow_a"));
		terminalizeFlowRun(db, { flow_run_id: "flow_a", status: "succeeded", terminal_at: at(40) });
		expect(readCaptainFlowRunWatchSync(db, "flow_a").terminal_reported_by).toBeUndefined();
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
	});
});
