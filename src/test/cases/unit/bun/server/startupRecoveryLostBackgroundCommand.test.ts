import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
} from "../../../../../server";
import { answerInputRequestCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { resumeRecoveredCaptainAndAgentWork } from "../../../../../server/bootstrap/start";
import { settleDetachedShellCalls } from "../../../../../server/captain/captainFlowRunReattach";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	createGraphWithSnapshot,
	materializeToolResult,
	readNormalizedToolResultItemSync,
	recordToolDetachmentInTx,
	spawnAgentChild,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { readReattachableCaptainFlowRuns, recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { addTeammate, addTurn, askUser, finishTool, CAPTAIN_HANDLE, spawnChild, startAsyncShell, startTool, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../../support/common/testTime";

// Startup recovery and a background command lost in a restart. A background command belongs to no Turn: when the restart loses it, a Captain
// Turn that recovery keeps anyway (a question waiting for the answer, a child Agent being waited for, a graph.run waiting on its Flow, a call
// the user moved to the background) is not interrupted because of it, while foreground work that cannot be recovered still takes its Turn
// down. A Teammate's direct chat Turn in the same state is carried on by the Agent runtime; a Turn a spawn handed to a Teammate is still interrupted. Real Captain context, Turns and storage; the history is written with the
// storage fixtures the idle-Teammate tests use. Fixture facts are stamped in the past.

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: AdapterStreamInput["request"][] = [];
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield { kind: "text_delta", text: "Noted." };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

let clockMs = Date.parse("2026-01-01T05:00:00.000Z");
const stamp = () => {
	clockMs += 1000;
	return new Date(clockMs).toISOString();
};

async function setup(withTeammate = false) {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: withTeammate ? "2030-01-01T00:00:00.000Z" : "2026-01-01T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "lost-background-command" };
	const program = new Program();
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`lost-background-command-${db.session.db_path}`), model, graphGeneratorModel: model,
		modelAdapters: [program],
		...(withTeammate ? { now: () => clock.tick(), teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")) } : {}),
	});
	return { db, context, requests: program.requests };
}

const toolResult = (db: SessionDbHandle, toolInvocationId: string) => {
	const row = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(toolInvocationId) as { result_item_id: string | null };
	return row.result_item_id ? materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id)) : undefined;
};
const operationStatus = (db: SessionDbHandle, id: string) => (db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(id) as { operation_status: string }).operation_status;
const worldOf = (db: SessionDbHandle): IdleWorld => ({ db, tick: stamp });
const recover = (db: SessionDbHandle) => recoverSessionStartup({ db });
const statusOf = (db: SessionDbHandle, id: string) => (db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(id) as { status: string }).status;

function recordResumes(context: Awaited<ReturnType<typeof setup>>["context"]): string[] {
	const resumed: string[] = [];
	const service = context.captainInteractionService!;
	const original = service.resumeAnsweredTurn!.bind(service);
	service.resumeAnsweredTurn = (turnId: string) => { resumed.push(turnId); original(turnId); };
	return resumed;
}

describe("a graph.run waiting on its Flow is kept at startup", () => {
	it("a graph.run call that waits on its Flow is kept the same way: a lost background command of its Turn does not interrupt the Turn", async () => {
		const { db } = await setup();
		const world = worldOf(db);
		createGraphWithSnapshot(db, { graph_id: "graph_m1", graph_snapshot_id: "snapshot_m1",
			graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build()), created_at: stamp() });
		const turn = addTurn(world, CAPTAIN_HANDLE, "m1g");
		const started = startAsyncShell(world, turn, "m1gp");
		const run = startTool(world, turn, "m1gr", "tool:graph.run", { graph_id: "graph_m1" });
		expect(submitCommand(db, { client_command_id: `captain_run_${turn}_model_m1gr_model_m1gr_call`, command_type: "graph.run", graph_id: "graph_m1" }).kind).toBe("accepted");
		expect(readReattachableCaptainFlowRuns(db).map((row) => row.tool_invocation_id)).toEqual([run]);
		const recovered = recover(db);
		expect(recovered.crashedOperationIds).toContain(started.processRef);
		expect(recovered.crashedOperationIds).not.toContain(run);
		expect(recovered.interruptedTurnIds).not.toContain(turn);
		expect(["starting", "running"]).toContain(operationStatus(db, run));
	}, testTime(30_000));
});

describe("a lost background command does not take down a Turn that recovery keeps anyway", () => {
	it("the Turn started the command and then asked the user: the question survives the restart and the answer carries the Turn on", async () => {
		const { db, context } = await setup();
		const world = worldOf(db);
		const turn = addTurn(world, CAPTAIN_HANDLE, "n1q");
		const started = startAsyncShell(world, turn, "n1qp");
		const question = askUser(world, turn, "n1q");
		const recovered = recover(db);
		expect(recovered.crashedOperationIds).toContain(started.processRef);
		expect(recovered.interruptedTurnIds).not.toContain(turn);
		expect(statusOf(db, turn)).toBe("waiting_input");
		expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question)).toEqual({ status: "pending" });
		const answered = await answerInputRequestCommand(context, { inputRequestId: question, answer: { text: "go on" }, clientCommandId: "n1q_answer", requestedBy: { actorId: "user" } } as never);
		expect(JSON.stringify(answered)).not.toContain("rejected");
		expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question)).toEqual({ status: "answered" });
		expect(statusOf(db, turn)).not.toBe("interrupted");
		await context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));

	it("the Turn started the command and then waits for a child Agent it spawned: the wait survives the restart", async () => {
		const { db } = await setup();
		const world = worldOf(db);
		const turn = addTurn(world, CAPTAIN_HANDLE, "n1a");
		const started = startAsyncShell(world, turn, "n1ap");
		spawnChild(world, CAPTAIN_HANDLE, turn, "n1a", "foreground");
		const recovered = recover(db);
		expect(recovered.crashedOperationIds).toContain(started.processRef);
		expect(recovered.interruptedTurnIds).not.toContain(turn);
		expect(statusOf(db, turn)).not.toBe("interrupted");
	}, testTime(30_000));

	// A Captain Turn as production writes it: it has an applied captain.send_message command, so startup recovery continues it (captainTurnIds).
	const captainTurnWithCommand = (db: SessionDbHandle, tag: string) => {
		const turnId = `turn_${tag}`;
		submitCommand(db, {
			client_command_id: `user_${tag}`, command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: `work ${tag}` }, server_ids: { command_id: `command_${tag}`, input_item_id: `input_${tag}` }, now: stamp(),
		});
		applyQueuedCommand(db, `command_${tag}`, { turn_id: turnId }, stamp());
		startTurn(db, turnId, stamp());
		return turnId;
	};

	it("a Captain Turn between two steps (the foreground tool before has its result, the next model request is due) is not interrupted by a lost background command, and recovery continues it", async () => {
		const { db } = await setup();
		const world = worldOf(db);
		const turn = captainTurnWithCommand(db, "n1s");
		const started = startAsyncShell(world, turn, "n1sp");
		const read = startTool(world, turn, "n1sr", "tool:file.read", { path: "a.txt" });
		finishTool(world, read);
		const recovered = recover(db);
		expect(recovered.crashedOperationIds).toContain(started.processRef);
		expect(recovered.interruptedTurnIds).not.toContain(turn);
		expect(statusOf(db, turn)).toBe("running");
		expect(recovered.captainTurnIds).toContain(turn);
	}, testTime(30_000));

	it("a Teammate's direct chat Turn in the same state is not interrupted either: recovery hands it to the Agent runtime, which runs it as the Teammate", async () => {
		const { db, context, requests } = await setup(true);
		const world = worldOf(db);
		const teammate = addTeammate(world, "reviewer");
		const turn = addTurn(world, teammate, "n1c");
		const started = startAsyncShell(world, turn, "n1cp");
		const read = startTool(world, turn, "n1cr", "tool:file.read", { path: "a.txt" });
		finishTool(world, read);
		const recovered = recover(db);
		expect(recovered.crashedOperationIds).toContain(started.processRef);
		expect(recovered.interruptedTurnIds).not.toContain(turn);
		expect(statusOf(db, turn)).toBe("running");
		// It is in the Agent list, not Captain's.
		expect(recovered.agentTurnIds).toContain(turn);
		expect(recovered.captainTurnIds).not.toContain(turn);
		await resumeRecoveredCaptainAndAgentWork(context, recovered);
		await context.agentRuntime!.waitForIdle();
		expect(statusOf(db, turn)).toBe("completed");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.provenance).toMatchObject({ turn_id: turn, actor_id: teammate.actorId });
		expect(JSON.stringify(requests[0]?.input)).toContain("REVIEWER-PROMPT");
		await context.agentRuntime!.stop({ timeoutMs: 5_000 });
	}, testTime(30_000));

	it("a Turn that a spawn handed to a Teammate, in the same state, is not interrupted either (K29): recovery continues the task", async () => {
		const { db } = await setup(true);
		const world = worldOf(db);
		const caller = addTeammate(world, "reviewer");
		const callerTurn = addTurn(world, caller, "n1p");
		const worker = addTeammate(world, "worker");
		const spawnToolId = startTool(world, callerTurn, "n1spawn", "tool:agent.spawn", { task: "t", mode: "background" });
		const toWorker = spawnAgentChild(db, { agent_spawn_id: spawnToolId, child_actor_id: worker.actorId, input: { task: "t" }, child_turn_id: "turn_n1w", child_input_item_id: "item_n1w", mode: "background", created_at: stamp() });
		if (toWorker.kind !== "spawned") throw new Error(`spawn rejected: ${toWorker.code}`);
		finishTool(world, spawnToolId, { agent_spawn_id: spawnToolId });
		startTurn(db, toWorker.child_turn_id, stamp());
		const started = startAsyncShell(world, toWorker.child_turn_id, "n1wp");
		const read = startTool(world, toWorker.child_turn_id, "n1wr", "tool:file.read", { path: "a.txt" });
		finishTool(world, read);
		const recovered = recover(db);
		expect(recovered.crashedOperationIds).toContain(started.processRef);
		// The command belongs to no Turn: its loss does not end the task Turn, which recovery hands to the Agent runtime.
		expect(recovered.interruptedTurnIds).not.toContain(toWorker.child_turn_id);
		expect(statusOf(db, toWorker.child_turn_id)).toBe("running");
		expect(recovered.agentTurnIds).toContain(toWorker.child_turn_id);
	}, testTime(30_000));

	it("a Captain Turn with a lost background command and foreground work that cannot be recovered is still interrupted", async () => {
		const { db } = await setup();
		const world = worldOf(db);
		const turn = captainTurnWithCommand(db, "n1f");
		startAsyncShell(world, turn, "n1fp");
		// Only this test builds a running process row for a foreground command (see the note on the foreground test above).
		startAsyncShell(world, turn, "n1ffg", { mode: "foreground" });
		expect(recover(db).interruptedTurnIds).toContain(turn);
	}, testTime(30_000));
});

describe("a moved shell call in the Turn of a lost background command", () => {
	it("the real case: the Turn is not interrupted, the moved call is settled once as moved, and the Turn carries on", async () => {
		const { db, context } = await setup();
		const world = worldOf(db);
		const turn = addTurn(world, CAPTAIN_HANDLE, "n2");
		const started = startAsyncShell(world, turn, "n2p");
		const moved = startTool(world, turn, "n2m", "tool:shell.exec", { command: "sleep 100" });
		expect(db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: moved, at: stamp() }))).toEqual({ kind: "recorded" });
		const resumed = recordResumes(context);
		const recovered = recover(db);
		expect(recovered.crashedOperationIds).toContain(started.processRef);
		expect(recovered.crashedOperationIds).not.toContain(moved);
		expect(recovered.interruptedTurnIds).not.toContain(turn);
		expect(settleDetachedShellCalls(context)).toBe(1);
		expect(toolResult(db, moved)).toMatchObject({ ok: true, structured: { moved_to_background: true, process_tracked: false } });
		expect(resumed).toEqual([turn]);
		expect(settleDetachedShellCalls(context)).toBe(0);
		await context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));
});
