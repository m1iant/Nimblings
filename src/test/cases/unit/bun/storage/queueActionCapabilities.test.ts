import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { addTeammate, addTurn, openIdleWorld, CAPTAIN_HANDLE, type TeammateHandle } from "../../../../support/fixtures/storage/teammateIdleFixture";

// REFACTOR-ASYNC-20261113 / WP22 / DONE-4-D. Read and then execute on the very same facts.
// Availability concerns admission of a well-shaped request, including Send accepted into a held queue.
// Guide here promotes an existing queue item; Interrupt is conversation.interrupt, not Send now.
const actions = ["send", "guide", "retarget_as_queue", "hold", "release", "move", "edit", "clear", "run_now", "interrupt"] as const;
type Action = typeof actions[number];
type Decision = { available: true } | { available: false; reason: string };
type Selection = {
	conversation_id: string; expected_turn_id: string | null; expected_node_run_id: string | null; expected_snapshot_event_seq: number;
	target_command_id: string; expected_input_item_id: string; before_command_id: string; steer_command_id: string;
};
type Runtime = { modelBackedRuntime: boolean; runtimeAvailable: boolean };
type Capabilities = { queue_scope: string; snapshot_event_seq: number; actions: Record<Action, Decision> };
type ReadCapabilities = (db: storage.SessionDbHandle, selection: Selection, runtime: Runtime) => Capabilities;
const cases = ["active", "terminal", "session_paused", "queue_held", "stale_snapshot", "stale_turn", "missing_selected", "missing_steer", "invalid_neighbor", "runtime_unavailable", "missing_owner"] as const;

function accepted(result: storage.SubmitCommandResult) {
	expect(result.kind, JSON.stringify(result)).toBe("accepted");
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	return result.command;
}
const durable = (db: storage.SessionDbHandle) => ({
	changes: db.sqlite.prepare("SELECT total_changes() n").get(),
	commands: db.sqlite.prepare("SELECT * FROM commands ORDER BY command_id").all(),
	events: db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all(),
	items: db.sqlite.prepare("SELECT * FROM conversation_items ORDER BY conversation_id,item_ordinal").all(),
	turns: db.sqlite.prepare("SELECT * FROM turns ORDER BY turn_id").all(),
});

for (const owner of ["captain", "teammate", "nimbling"] as const) describe(`${owner} queue action capabilities agree with their actual writers`, () => {
	for (const state of cases) for (const action of actions) it(`${state}/${action}`, async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z"), db = world.db;
		let handle: TeammateHandle = CAPTAIN_HANDLE;
		if (owner === "teammate") handle = addTeammate(world, "queue-capability");
		if (owner === "nimbling") {
			const nimbling = storage.createSidebarNimbling(db, { created_at: world.tick() });
			handle = { teammateId: "", actorId: nimbling.actor_id, conversationId: nimbling.conversation_id };
		}
		const turn = addTurn(world, handle, "working");
		const inputType = owner === "captain" ? "captain.send_message" : "ainode.send_message";
		const scope = `conversation:${handle.conversationId}`;
		const queued = [0, 1].map(index => accepted(storage.submitCommand(db, { command_type: inputType,
			client_command_id: `queued_${index}`, conversation_id: handle.conversationId, input: { text: `Pending ${index}` }, now: world.tick() })));
		const steer = accepted(storage.submitTurnSteerCommand(db, { client_command_id: "pending_guide", conversation_id: handle.conversationId,
			expected_turn_id: turn, input_content: { parts: [{ type: "text", text: "PENDING GUIDE" }] }, now: world.tick() }, { modelBackedRuntime: true }));
		if (state === "terminal") storage.terminalizeTurn(db, { turn_id: turn, status: "cancelled", terminal_at: world.tick() });
		if (state === "session_paused") accepted(storage.submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: storage.readSessionExecutionStateSync(db).control_sequence, now: world.tick() }));
		if (state === "queue_held") accepted(storage.submitQueueManagementCommand(db, { command_type: "queue.hold", client_command_id: "hold_initial",
			queue_scope: scope, expected_snapshot_event_seq: storage.readCommandQueueStateSync(db, scope).snapshot_event_seq, now: world.tick() }));
		const snapshot = storage.readCommandQueueStateSync(db, scope).snapshot_event_seq;
		const selection: Selection = { conversation_id: state === "missing_owner" ? "conversation_absent" : handle.conversationId,
			expected_turn_id: state === "stale_turn" ? "turn_absent" : turn,
			expected_node_run_id: null,
			expected_snapshot_event_seq: state === "stale_snapshot" ? 0 : snapshot,
			target_command_id: state === "missing_selected" ? "command_absent" : queued[0]!.command_id,
			expected_input_item_id: queued[0]!.input_item_id!, before_command_id: state === "invalid_neighbor" ? queued[0]!.command_id : queued[1]!.command_id,
			steer_command_id: state === "missing_steer" ? "steer_absent" : steer.command_id };
		const runtime = { modelBackedRuntime: state !== "runtime_unavailable", runtimeAvailable: state !== "runtime_unavailable" };
		const selectedScope = `conversation:${selection.conversation_id}`;
		const selectedSnapshot = storage.readCommandQueueStateSync(db, selectedScope).snapshot_event_seq;
		const fn = Reflect.get(storage, "readQueueActionCapabilitiesSync"), before = durable(db);
		// Even while the new export is absent (red phase), every cell still executes its actual writer below.
		const capabilities = typeof fn === "function" ? (fn as ReadCapabilities)(db, selection, runtime) : undefined;
		expect(durable(db), "the capability read must not write, including rolled-back dry-run writes").toEqual(before);
		const base = { client_command_id: "perform_selected_action", now: world.tick() };
		const queueBase = { ...base, queue_scope: selectedScope, expected_snapshot_event_seq: selection.expected_snapshot_event_seq };
		let result: storage.SubmitCommandResult;
		switch (action) {
			case "send": result = storage.submitCommand(db, { ...base, command_type: inputType, conversation_id: selection.conversation_id, input: { text: "ACTUAL SEND" } }); break;
			case "guide": result = storage.submitQueueGuideCommand(db, { ...queueBase, target_command_id: selection.target_command_id,
				expected_input_item_id: selection.expected_input_item_id, expected_turn_id: selection.expected_turn_id! }, { modelBackedRuntime: runtime.modelBackedRuntime }); break;
			case "retarget_as_queue": result = storage.submitTurnSteerActionCommand(db, { ...base, command_type: "steer.retarget_as_queue",
				conversation_id: selection.conversation_id, steer_command_id: selection.steer_command_id }); break;
			case "hold": case "release": case "clear": result = storage.submitQueueManagementCommand(db, { ...queueBase, command_type: `queue.${action}` }); break;
			case "move": result = storage.submitQueueManagementCommand(db, { ...queueBase, command_type: "queue.item.move",
				target_command_id: selection.target_command_id, before_command_id: selection.before_command_id }); break;
			case "edit": result = storage.submitQueueManagementCommand(db, { ...queueBase, command_type: "queue.item.edit",
				target_command_id: selection.target_command_id, input_content: { parts: [{ type: "text", text: "EDITED" }] } }); break;
			case "run_now": result = storage.submitQueueRunNowCommand(db, { ...queueBase, target_command_id: selection.target_command_id,
				expected_turn_id: selection.expected_turn_id, ...(selection.expected_node_run_id !== null ? { expected_node_run_id: selection.expected_node_run_id } : {}) }, { runtimeAvailable: runtime.runtimeAvailable }); break;
			case "interrupt": result = storage.submitCommand(db, { ...base, command_type: "conversation.interrupt", conversation_id: selection.conversation_id,
				expected_turn_id: selection.expected_turn_id! }); break;
		}
		expect(["accepted", "rejected"], JSON.stringify(result)).toContain(result.kind);
		expect(fn, `missing readQueueActionCapabilitiesSync: ${owner}/${state}/${action}; actual writer=${JSON.stringify(result)}`).toBeTypeOf("function");
		expect(capabilities).toMatchObject({ queue_scope: selectedScope, snapshot_event_seq: selectedSnapshot });
		expect(Object.keys(capabilities!.actions)).toEqual([...actions]);
		expect(capabilities!.actions[action]).toEqual(result.kind === "rejected" ? { available: false, reason: result.code } : { available: true });
	});
});

describe("Teammate node-room Run now capabilities agree with the page-shaped writer request", () => {
	for (const state of ["working", "waiting_reply"] as const)
		for (const coordinate of ["correct", "wrong", "missing"] as const) it(`${state}/${coordinate} node coordinate`, async () => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z"), db = world.db;
			const teammate = addTeammate(world, "queue-node-teammate");
			const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: teammate.teammateId }] } })
				.start("start").aiNode("work", { context_mode: "fresh", initial_prompt: "Work", teammate_ref: { teammateId: teammate.teammateId } }).end("end")
				.edge("in", "start", "work").edge("out", "work", "end").build();
			storage.createGraphWithSnapshot(db, { graph_id: "graph", graph_snapshot_id: "snapshot", graph_json: graphSnapshotDocument(graph), created_at: world.tick() });
			storage.createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot", created_at: world.tick() });
			storage.markFlowRunRunning(db, "flow", world.tick());
			storage.createNodeRun(db, { node_run_id: "node", flow_run_id: "flow", graph_node_id: "work", status: "ready", created_at: world.tick() });
			storage.startNodeRun(db, "node", world.tick());
			const turn = storage.createAINodeTurn(db, { node_run_id: "node", teammate_id: teammate.teammateId, prompt: "Work", turn_id: "node-turn", created_at: world.tick() });
			expect(db.transaction(tx => storage.acquireTeammateTurnLaneFact(tx, { turn_id: turn.turn_id, started_at: world.tick() })).kind).toBe("acquired");
			if (state === "waiting_reply") storage.completeTurnWithAssistantOutput(db, { turn_id: turn.turn_id, status: "completed", assistant: { conversation_id: turn.conversation_id, text: "Awaiting your reply" }, terminal_at: world.tick() });
			expect(storage.readConversationRoomSync(db, turn.conversation_id)).toMatchObject({ kind: state, node_run_id: "node", turn_id: turn.turn_id });
			const expectedTurnId = state === "working" ? turn.turn_id : null;
			expect(storage.readConversationInterruptTargetSync(db, turn.conversation_id)).toMatchObject({ available: true, kind: "ainode", node_run_id: "node", expected_turn_id: expectedTurnId });
			const queued = accepted(storage.submitCommand(db, { command_type: "ainode.send_message", client_command_id: "queued", conversation_id: turn.conversation_id, input: { text: "Run this queued input now" }, now: world.tick() }));
			const scope = `conversation:${turn.conversation_id}`;
			const selection: Selection = { conversation_id: turn.conversation_id, expected_turn_id: expectedTurnId,
				expected_node_run_id: coordinate === "correct" ? "node" : coordinate === "wrong" ? "other-node" : null,
				expected_snapshot_event_seq: storage.readCommandQueueStateSync(db, scope).snapshot_event_seq,
				target_command_id: queued.command_id, expected_input_item_id: queued.input_item_id!, before_command_id: "", steer_command_id: "" };
			const before = durable(db);
			const capabilities = storage.readQueueActionCapabilitiesSync(db, selection, { modelBackedRuntime: true, runtimeAvailable: true });
			expect(durable(db), "the node-room capability read must not write").toEqual(before);
			const result = storage.submitQueueRunNowCommand(db, { client_command_id: "run-queued-now", queue_scope: scope, target_command_id: selection.target_command_id,
				expected_snapshot_event_seq: selection.expected_snapshot_event_seq, expected_turn_id: selection.expected_turn_id,
				...(selection.expected_node_run_id !== null ? { expected_node_run_id: selection.expected_node_run_id } : {}), now: world.tick() }, { runtimeAvailable: true });
			if (coordinate === "correct") {
				const command = accepted(result);
				expect(storage.readTurnInterruptSummarySync(db, command.command_id)).toMatchObject({ node_run_id: "node", selected_command_id: queued.command_id,
					...(state === "working" ? { old_turn_id: turn.turn_id } : {}) });
			} else expect(result).toMatchObject({ kind: "rejected", code: "interrupt_target_stale" });
			expect(capabilities.actions.run_now).toEqual(coordinate === "correct" ? { available: true } : { available: false, reason: "interrupt_target_stale" });
		});
});
