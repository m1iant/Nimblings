import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import * as reattachModule from "../../../../../server/captain/captainFlowRunReattach";
import * as storageModule from "../../../../../storage";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	createFlowRun,
	createGraphWithSnapshot,
	materializeToolResult,
	readNormalizedToolResultItemSync,
	markFlowRunRunning,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendRunningModelToolFixture } from "../../../../support/harnesses/storageHarness";
import { testTime } from "../../../../support/common/testTime";

// graph.wait is not a tool. A model never sees it, a call to it is refused like any unknown tool, and a call of it left open in the
// history gets no special treatment at startup: recovery marks it unknown like any other unfinished call.
// Real Captain context, Flows, Turns and storage; the model's answers are scripted; the open call is written through the same
// storage fixture the other tool-call tests use, because no running version can start one.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly captainRequests: ModelRequest[] = [];
	constructor(private readonly respond: (index: number) => Round = () => ({ text: "Noted." })) {}
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const index = this.captainRequests.length;
		this.captainRequests.push(structuredClone(input.request));
		const round = this.respond(index);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		const call = { tool_call_id: `captain_call_${index}`, tool_id: round.tool, arguments_json: round.args as never };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
	}
}

// The settlement stamps its result with the real clock, so every fixture fact is stamped in the past, never ahead of it.
let clockMs = Date.parse("2026-01-01T05:00:00.000Z");
const stamp = () => new Date(clockMs += 1000).toISOString();

async function setup(program: Program) {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2026-01-01T00:00:00.000Z", step_ms: 1 });
	prepareSessionRuntimeStartup(db, clock.tick());
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "captain-graph-wait-retired" };
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`wait-retired-${db.session.db_path}`), model, graphGeneratorModel: model,
		modelAdapters: [program], shellRuntime: "disabled",
	});
	return { db, context };
}

/** A Flow on the real Flow facts without the runtime: it ends as the test says, through the owner's own API. */
function flowFacts(db: SessionDbHandle, flowRunId: string, end?: "succeeded" | "failed" | "cancelled" | "interrupted") {
	if (!db.sqlite.prepare("SELECT 1 FROM graph_snapshots WHERE graph_snapshot_id='snapshot_facts'").get()) {
		createGraphWithSnapshot(db, { graph_id: "graph_facts", graph_snapshot_id: "snapshot_facts",
			graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build()), created_at: stamp() });
	}
	createFlowRun(db, { flow_run_id: flowRunId, graph_snapshot_id: "snapshot_facts", created_at: stamp() });
	markFlowRunRunning(db, flowRunId, stamp());
	if (end) terminalizeFlowRun(db, { flow_run_id: flowRunId, status: end as never, terminal_at: stamp() });
}

let counter = 0;
/** Captain's Turn has an open graph.wait call on the Flow, the way a former version left it at a restart. */
async function openLegacyWait(db: SessionDbHandle, flowRunId: string, afterEventSeq = 0) {
	const n = ++counter;
	const turnId = `turn_legacy_${n}`;
	submitCommand(db, {
		client_command_id: `user_legacy_${n}`, command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: "wait for it" }, server_ids: { command_id: `command_legacy_${n}`, input_item_id: `input_legacy_${n}` }, now: stamp(),
	});
	applyQueuedCommand(db, `command_legacy_${n}`, { turn_id: turnId }, stamp());
	startTurn(db, turnId, stamp());
	await appendRunningModelToolFixture(db, {
		model_call_id: `model_legacy_${n}`, model_tool_call_id: `call_legacy_${n}`, tool_invocation_id: `tool_legacy_${n}`, tool_id: "tool:graph.wait",
		arguments_json: { flow_run_id: flowRunId, after_event_seq: afterEventSeq },
		provenance: { session_id: db.session.session_id, conversation_id: "conversation_captain", turn_id: turnId, actor_id: "actor_captain" } as never,
		occurred_at: stamp(),
	});
	return { tool: `tool_legacy_${n}`, turn: turnId };
}

const toolResult = (db: SessionDbHandle, toolInvocationId: string) => {
	const row = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(toolInvocationId) as { result_item_id: string | null };
	return row.result_item_id ? materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id)) : undefined;
};
const operationStatus = (db: SessionDbHandle, id: string) => (db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(id) as { operation_status: string }).operation_status;
const turnStatus = (db: SessionDbHandle, id: string) => (db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(id) as { status: string }).status;

function submit(context: AppServerContext, text: string, id: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

describe("graph.wait is not a Captain tool any more", () => {
	it("is absent from the request Captain's model receives, while graph.run is still there", async () => {
		const program = new Program();
		const { context } = await setup(program);
		expect((await submit(context, "hello", "wait_gone_1")).body).toMatchObject({ status: "completed" });
		const ids = (program.captainRequests[0]!.tools ?? []).map((tool) => tool.id);
		expect(ids).toContain("tool:graph.run");
		expect(ids).not.toContain("tool:graph.wait");
		expect(JSON.stringify(program.captainRequests[0])).not.toContain("graph.wait");
	}, testTime(30_000));

	it("refuses a call to tool:graph.wait like any unknown tool and lets the Turn go on", async () => {
		const program = new Program((index) => index === 0
			? { tool: "tool:graph.wait", args: { flow_run_id: "flow_whatever", after_event_seq: 0 } } : { text: "Understood." });
		const { db, context } = await setup(program);
		expect((await submit(context, "wait for it", "wait_gone_2")).body).toMatchObject({ status: "completed" });
		expect(program.captainRequests).toHaveLength(2);
		const invocation = db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:graph.wait'").get() as { tool_invocation_id: string };
		expect(toolResult(db, invocation.tool_invocation_id)).toMatchObject({ ok: false, error: { code: "tool_not_found" } });
		expect(operationStatus(db, invocation.tool_invocation_id)).toBe("finished");
		// Nothing waited for the Flow: no delivery, nothing watching it.
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries").get()).toEqual({ n: 0 });
	}, testTime(30_000));
});

describe("a graph.wait call left open by a former version gets no special treatment", () => {
	it("an open graph.wait call is an ordinary unfinished call: recovery marks it unknown and interrupts its Turn, and the host has no settlement for it", async () => {
		const { db } = await setup(new Program());
		flowFacts(db, "flow_gone");
		const call = await openLegacyWait(db, "flow_gone");
		prepareSessionRuntimeStartup(db);
		const recovery = recoverSessionStartup({ db });
		expect(recovery.crashedOperationIds).toContain(call.tool);
		expect(recovery.interruptedTurnIds).toContain(call.turn);
		expect(turnStatus(db, call.turn)).toBe("interrupted");
		expect(Object.keys(reattachModule)).not.toContain("settleLegacyCaptainGraphWaits");
		expect(Object.keys(storageModule)).not.toContain("readOpenLegacyCaptainGraphWaits");
	}, testTime(30_000));
});
