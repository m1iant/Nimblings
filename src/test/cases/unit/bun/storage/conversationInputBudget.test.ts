import { describe, expect, it } from "vitest";

import { setTurnSteerSelection } from "../../../../../core/contracts/turnSteer";
import type { ModelRequest } from "../../../../../modelContext";
import { deliverTeammateAgentSpawnNotices } from "../../../../../execution";
import {
	applyIdleConversationQueuedSends,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	readTeammateNoticeTurnBudgetSync,
	readCommandByIdSync,
	readCommandQueueStateSync,
	readReminderChainCountSync,
	scheduleReminderInTx,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	submitQueueManagementCommand,
} from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { readLastRealInputSync } from "../../../../../storage/conversations/conversationInputBudget";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { attachInputRequestInTx } from "../../../../../storage/commands/inputRequestWriter";
import { appendStorageModelCallPersistenceEventInTx } from "../../../../../storage/operations/modelCallPersistence";
import { readTurnSteerSync } from "../../../../../storage/conversations/turnSteerState";
import { submitTurnSteerCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	addTeammate,
	addTurn,
	endChild,
	finishTool,
	finishTurn,
	openIdleWorld,
	queueChatMessage,
	CAPTAIN_HANDLE,
	spawnNotifyChild,
	startTool,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// One budget-segment rule for the Teammate's 24 notice
// Turns and Captain's reminder chain. A segment starts when a legitimate person/Captain input is APPLIED (a Turn made from it). Queuing one
// does not, withdrawing or editing a queued one changes nothing, and a Guide, a questionnaire answer, a node visit and a notice never
// start one. Direct chat is told from a notice by the stored delivery records, not by the id of its Item.
// Clock: 2030-01-01 (every fact is written with the world's own clock; the code under test never stamps the real clock here).

const START = "2030-01-01T00:00:00.000Z";

function launch(world: IdleWorld, teammate: TeammateHandle, tag: string, count: number) {
	const turnId = addTurn(world, teammate, tag);
	const spawns = Array.from({ length: count }, (_, index) => spawnNotifyChild(world, teammate, turnId, `${tag}_${index}`));
	finishTurn(world, turnId, teammate.conversationId);
	return spawns;
}

/** Ends the Nimbling, delivers its notice as a queued input and runs that Turn to its end. */
function roundTrip(world: IdleWorld, spawn: { childTurnId: string }) {
	endChild(world, spawn.childTurnId);
	if (deliverTeammateAgentSpawnNotices(world.db, world.tick()).length === 0) return;
	runQueuedHead(world);
}

function runQueuedHead(world: IdleWorld): string | undefined {
	const [applied] = applyIdleConversationQueuedSends(world.db, { now: world.tick() });
	if (!applied?.applied_turn_id) return undefined;
	startTurn(world.db, applied.applied_turn_id, world.tick());
	const conversation = world.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(applied.applied_turn_id) as { conversation_id: string };
	finishTurn(world, applied.applied_turn_id, conversation.conversation_id);
	return applied.applied_turn_id;
}

/** Ends the Nimbling, queues its notice, applies and starts that notice Turn and leaves it running: the Teammate is busy without a new real input. */
function leaveNoticeTurnRunning(world: IdleWorld, spawn: { childTurnId: string }): string {
	endChild(world, spawn.childTurnId);
	expect(deliverTeammateAgentSpawnNotices(world.db, world.tick())).toHaveLength(1);
	const [applied] = applyIdleConversationQueuedSends(world.db, { now: world.tick() });
	startTurn(world.db, applied!.applied_turn_id!, world.tick());
	return applied!.applied_turn_id!;
}

const used = (world: IdleWorld, teammate: TeammateHandle) => readTeammateNoticeTurnBudgetSync(world.db, teammate.conversationId);

function cancelQueued(world: IdleWorld, commandId: string, id: string) {
	const scope = readCommandByIdSync(world.db, commandId)!.queue_scope;
	return submitQueueManagementCommand(world.db, {
		command_type: "queue.item.cancel", client_command_id: id, queue_scope: scope, now: world.tick(), target_command_id: commandId,
		expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
	} as never);
}

describe("Teammate notice Turns: a segment starts when a real input is applied", () => {
	it("is not reset by a real message that is only queued, and is not moved back when it is withdrawn (23 of 24)", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const spawns = launch(world, tester, "b23", 24);
		for (let index = 0; index < 22; index += 1) roundTrip(world, spawns[index]!);
		// The 23rd notice Turn is running, so a real message that arrives now can only wait in the queue.
		const running = leaveNoticeTurnRunning(world, spawns[22]!);
		expect(used(world, tester)).toMatchObject({ used: 23, reached: false });
		const queued = queueChatMessage(world, tester, "queued_real");
		expect(used(world, tester).used).toBe(23);
		expect(cancelQueued(world, queued, "withdraw")).toMatchObject({ kind: "accepted" });
		expect(used(world, tester).used).toBe(23);
		finishTurn(world, running, tester.conversationId);
	});

	it("stays full (24 of 24) while a real message waits in the queue, and starts a new segment only when it is applied", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const spawns = launch(world, tester, "b24", 25);
		for (let index = 0; index < 24; index += 1) roundTrip(world, spawns[index]!);
		expect(used(world, tester)).toMatchObject({ used: 24, reached: true });
		queueChatMessage(world, tester, "waiting_real");
		expect(used(world, tester)).toMatchObject({ used: 24, reached: true });
		// It is applied (the queue head becomes a Turn): now the segment is new.
		const appliedTurn = runQueuedHead(world);
		expect(appliedTurn).toBeTruthy();
		expect(used(world, tester)).toMatchObject({ used: 0, reached: false });
	});

	it("is not changed by editing a queued real message (the replacement is queued too)", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const spawns = launch(world, tester, "edit", 25);
		for (let index = 0; index < 24; index += 1) roundTrip(world, spawns[index]!);
		const queued = queueChatMessage(world, tester, "to_edit");
		const scope = readCommandByIdSync(world.db, queued)!.queue_scope;
		const edited = submitQueueManagementCommand(world.db, {
			command_type: "queue.item.edit", client_command_id: "edit_it", queue_scope: scope, now: world.tick(), target_command_id: queued,
			expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
			input_content: { parts: [{ type: "text", text: "revised" }] },
		} as never);
		expect(edited).toMatchObject({ kind: "accepted" });
		expect(readCommandByIdSync(world.db, queued)?.status).toBe("cancelled");
		expect(used(world, tester)).toMatchObject({ used: 24, reached: true });
	});

	it("does not take a direct chat message for a real input while it waits for its Turn, and does not need its id to tell it from a notice", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const spawns = launch(world, tester, "direct", 25);
		for (let index = 0; index < 23; index += 1) roundTrip(world, spawns[index]!);
		// The 24th notice Turn is running, so the chat message is accepted but has no Turn yet.
		const running = leaveNoticeTurnRunning(world, spawns[23]!);
		expect(used(world, tester)).toMatchObject({ used: 24, reached: true });
		const chat = submitAgentDirectMessage({ db: world.db, conversationId: tester.conversationId, clientCommandId: "chat", text: "hello", at: world.tick() });
		expect(chat.queued).toBe(true);
		expect(used(world, tester)).toMatchObject({ used: 24, reached: true });
		// When the running Turn ends the message gets its Turn: only then is it an applied input and the segment is new.
		finishTurn(world, running, tester.conversationId);
		expect(used(world, tester)).toMatchObject({ used: 24, reached: true });
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE input_item_id=?").get(chat.itemId)).toEqual({ n: 0 });
		expect(applyIdleConversationQueuedSends(world.db, { now: world.tick() })).toHaveLength(1);
		expect(used(world, tester)).toMatchObject({ used: 0, reached: false });
	});

	it("starts a new segment from any Turn that is not a notice, whatever its Item id looks like", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const spawns = launch(world, tester, "plain", 25);
		for (let index = 0; index < 24; index += 1) roundTrip(world, spawns[index]!);
		expect(used(world, tester).reached).toBe(true);
		finishTurn(world, addTurn(world, tester, "plain_work"), tester.conversationId);
		expect(used(world, tester)).toMatchObject({ used: 0, reached: false });
	});
});

describe("Captain reminder chain: the same rule", () => {
	function scheduleOne(world: IdleWorld, captainTurn: string, tag: string) {
		const reminderId = startTool(world, captainTurn, tag, "tool:captain.reminder_set", { delay_seconds: 60, note: tag });
		const result = world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: reminderId, conversation_id: "conversation_captain", turn_id: captainTurn, note: tag, delay_seconds: 60, now: world.tick() }));
		expect(result.kind).toBe("scheduled");
		finishTool(world, reminderId);
	}
	const chain = (world: IdleWorld) => readReminderChainCountSync(world.db, "conversation_captain");

	it("is not reset by an answer to Captain's questionnaire", async () => {
		const world = await openIdleWorld(START);
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "rq");
		scheduleOne(world, captainTurn, "q1");
		scheduleOne(world, captainTurn, "q2");
		expect(chain(world)).toBe(2);
		// A questionnaire Captain asked in a model call: its answer becomes the result Item of that call.
		const requestId = startTool(world, captainTurn, "ask", "tool:user.input_request", { prompt: "Which one?" });
		world.db.transaction((tx) => {
			transitionOperationRunningInTx(tx, requestId, world.tick());
			attachInputRequestInTx(tx, { input_request_id: requestId, created_at: world.tick() });
		});
		const answered = submitCommand(world.db, { client_command_id: "answer_1", command_type: "input.answer", input_request_id: requestId, answer: { text: "yes" } as never, now: world.tick() });
		expect(answered.kind).toBe("accepted");
		expect(chain(world)).toBe(2);
	});

	it("is not reset by a Guide that was applied to the running Turn", async () => {
		const world = await openIdleWorld(START);
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "rg");
		scheduleOne(world, captainTurn, "g1");
		const guide = submitTurnSteerCommand(world.db, {
			client_command_id: "guide_1", conversation_id: "conversation_captain", expected_turn_id: captainTurn,
			input_content: { parts: [{ type: "text", text: "go left" }] },
		}, { modelBackedRuntime: true });
		expect(guide.kind).toBe("accepted");
		if (guide.kind !== "accepted") return;
		const row = readTurnSteerSync(world.db, guide.command.command_id)!;
		const request: ModelRequest = {
			model: { provider_id: "fixture", model_id: "fixture" },
			input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: row.text, content: row.parts, provenance: { component: "messages", ref: row.input_item_id }, priority: 7 } as never],
			provenance: { session_id: world.db.session.session_id, conversation_id: "conversation_captain", turn_id: captainTurn, actor_id: "actor_captain" },
		};
		setTurnSteerSelection(request, { turn_id: captainTurn, command_ids: [guide.command.command_id] });
		world.db.transaction((tx) => appendStorageModelCallPersistenceEventInTx(tx, {
			event_type: "model.model_call.started", operation_id: "model_guide", model_call_id: "model_guide", provenance: request.provenance, payload: {}, request,
		}));
		expect(readCommandByIdSync(world.db, guide.command.command_id)?.status).toBe("applied");
		expect(chain(world)).toBe(1);
	});

	it("is reset by a real message once it is applied, and a notice Turn resets nothing", async () => {
		const world = await openIdleWorld(START);
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "rr");
		scheduleOne(world, captainTurn, "r1");
		finishTurn(world, captainTurn, "conversation_captain");
		expect(chain(world)).toBe(1);
		const next = addTurn(world, CAPTAIN_HANDLE, "rr2");
		expect(chain(world)).toBe(0);
		finishTurn(world, next, "conversation_captain");
	});
});

describe("Captain reminder chain: the position of a Turn, as for the Teammate", () => {
	// Both budgets place a Turn by its position among the conversation's Turns, never by where an Item was written.
	it("does not count in a new segment the reminder set by the Turn that was running when that segment's message was queued", async () => {
		const world = await openIdleWorld(START);
		const running = addTurn(world, CAPTAIN_HANDLE, "rq_running");
		// The person's next message is queued while the Turn runs: its input Item is written now.
		const queued = submitCommand(world.db, {
			client_command_id: "client_rq_next", command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: "next" }, server_ids: { command_id: "command_rq_next", input_item_id: "item_rq_next" }, now: world.tick(),
		});
		expect(queued.kind).toBe("accepted");
		// Then the running Turn schedules a reminder (its call Item is written after the message's) and ends.
		const reminderId = startTool(world, running, "late", "tool:captain.reminder_set", { delay_seconds: 60, note: "late" });
		expect(world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: reminderId, conversation_id: "conversation_captain", turn_id: running, note: "late", delay_seconds: 60, now: world.tick() })).kind).toBe("scheduled");
		finishTool(world, reminderId);
		expect(readReminderChainCountSync(world.db, "conversation_captain")).toBe(1);
		finishTurn(world, running, "conversation_captain");
		// The queued message is applied: its Turn comes after the running one, so the reminder belongs to the segment before it.
		world.db.transaction((tx) => createTurnInTx(tx, { turn_id: "turn_rq_next", conversation_id: "conversation_captain", input_item_id: "item_rq_next", actor_id: "actor_captain", created_at: world.tick() }));
		startTurn(world.db, "turn_rq_next", world.tick());
		expect(readReminderChainCountSync(world.db, "conversation_captain")).toBe(0);
	});
});

describe("the shared definition of the last real input", () => {
	it("ignores a Turn of a node visit, a retry of a Turn, and a notice Turn; takes the newest other Turn", async () => {
		const world = await openIdleWorld(START);
		const db = world.db;
		expect(readLastRealInputSync(db, "conversation_captain")).toBeUndefined();
		const first = addTurn(world, CAPTAIN_HANDLE, "first");
		finishTurn(world, first, "conversation_captain");
		const real = readLastRealInputSync(db, "conversation_captain");
		expect(real).toMatchObject({ turn_id: first });

		// A node visit in an AINode conversation is no real input.
		const graph = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fresh", initial_prompt: "Run" }).end("end").edge("in", "start", "ai").edge("out", "ai", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph", graph_snapshot_id: "snapshot", graph_json: graphSnapshotDocument(graph) });
		createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot" });
		markFlowRunRunning(db, "flow");
		createNodeRun(db, { node_run_id: "node", flow_run_id: "flow", graph_node_id: "ai", status: "ready" });
		startNodeRun(db, "node");
		createAINodeTurn(db, { node_run_id: "node", prompt: "Run", conversation_id: "ai-conversation", input_item_id: "ai-initial", turn_id: "ai-turn" });
		expect(readLastRealInputSync(db, "ai-conversation")).toBeUndefined();

		// The notice Turn of a Teammate is none either.
		const tester = addTeammate(world, "tester");
		const spawns = launch(world, tester, "shared", 1);
		const beforeNotice = readLastRealInputSync(db, tester.conversationId);
		roundTrip(world, spawns[0]!);
		expect(readLastRealInputSync(db, tester.conversationId)).toEqual(beforeNotice);
	});
});
