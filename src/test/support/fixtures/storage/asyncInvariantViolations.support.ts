import { deliverCaptainSpawnNotices } from "../../../../execution";
import { applyQueuedCommand, createActorConversation, deliverFlowRunTerminalAsCaptainInput, markManagedShellRunning, recordFlowRunTerminalDeliveryInTx, recoverSessionStartup, startManagedShell, startTurn, submitCommand, submitSessionStop, type SessionDbHandle } from "../../../../storage";
import { completeTestModelToolInvocation } from "../../harnesses/storageHarness";
import { createTurnInTx } from "../../../../storage/conversations/turnWriter";
import {
	addTurn, endChild, endShell, finishTool, finishTurn, openIdleWorld, CAPTAIN_HANDLE, shellExitNoticeId, spawnChild, startAsyncShell, startTool, startUnansweredModelCall,
	type TeammateHandle, type IdleWorld,
} from "./teammateIdleFixture";
import { endedFlow, insertRuntimeDelivery, moreSystemItem } from "./noticeCarrierFixture";
import { addNodeTurn } from "./nodeTurnFixture";
import type { ExpectedFinding } from "./asyncInvariantAssert.support";

export type InvariantViolationScene = {
	world: IdleWorld;
	/** Call only after asserting that the baseline has no findings. Never run a runtime on the corrupted database. */
	corrupt(): ExpectedFinding[];
};

/**
 * Negative-only fixtures may violate an insert-only/lifecycle trigger to test the reader.
 * Save and restore the exact DDL immediately; these states are not claims about states the product can create.
 * The database remains isolated and is disposed by storage-harness, never reopened or handed to a runtime.
 */
export function withoutInvariantTrigger(db: SessionDbHandle, name: string, mutate: () => void): void {
	const row = db.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql: string } | null;
	if (!row) throw new Error(`Missing negative-fixture trigger: ${name}`);
	if (!/^[a-z_]+$/.test(name)) throw new Error(`Invalid trigger identifier: ${name}`);
	db.sqlite.exec(`DROP TRIGGER ${name}`);
	try { mutate(); } finally { db.sqlite.exec(row.sql); }
}

export async function parentEndedWithLiveModel(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const turnId = addTurn(world, CAPTAIN_HANDLE, "invariant_parent");
	startUnansweredModelCall(world, turnId, "invariant_child");
	return {
		world,
		corrupt() {
			// The parent is still running, so this transition needs no trigger bypass. Only its child is left open.
			world.db.sqlite.prepare("UPDATE turns SET status='cancelled', terminal_at=? WHERE turn_id=?").run(world.tick(), turnId);
			return [{ invariant: 1, code: "child_open_after_parent_ended", subject_id: "model_invariant_child" }];
		},
	};
}

export async function duplicateFlowDelivery(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const flowRunId = "flow_invariant_duplicate";
	endedFlow(world, flowRunId);
	const turn = addTurn(world, CAPTAIN_HANDLE, "invariant_duplicate");
	const item = moreSystemItem(world, CAPTAIN_HANDLE, turn, "invariant_first");
	world.db.transaction((tx) => recordFlowRunTerminalDeliveryInTx(tx, { flow_run_id: flowRunId, channel: "in_turn", item_id: item, at: world.tick() }));
	return {
		world,
		corrupt() {
			const second = moreSystemItem(world, CAPTAIN_HANDLE, turn, "invariant_second");
			withoutInvariantTrigger(world.db, "captain_flow_terminal_deliveries_validate_after_insert", () => {
				world.db.sqlite.prepare(`INSERT INTO captain_flow_terminal_deliveries
					(flow_run_id,terminal_event_seq,channel,item_id,tool_invocation_id,created_at)
					SELECT flow_run_id,terminal_event_seq,'in_turn',?,NULL,? FROM captain_flow_terminal_deliveries WHERE item_id=?`)
					.run(second, world.tick(), item);
			});
			return [{ invariant: 2, code: "duplicate_counting_delivery", subject_id: flowRunId, recipient_conversation_id: CAPTAIN_HANDLE.conversationId }];
		},
	};
}

/** K34: recovery invalidates the original carrier; a queued redelivery and Resume then make both inputs count. */
export async function resumedNoticeDuplicatesRedelivery(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const parent = addTurn(world, CAPTAIN_HANDLE, "invariant_retry_source");
	const child = spawnChild(world, CAPTAIN_HANDLE, parent, "invariant_retry_child", "background");
	endChild(world, child.childTurnId);
	finishTurn(world, parent, CAPTAIN_HANDLE.conversationId);
	deliverCaptainSpawnNotices(world.db, world.tick());
	const first = world.db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries WHERE agent_spawn_id=?").get(child.agentSpawnId) as { item_id: string };
	const carrier = "turn_invariant_notice_before_restart";
	world.db.transaction((tx) => createTurnInTx(tx, { turn_id: carrier, actor_id: CAPTAIN_HANDLE.actorId, conversation_id: CAPTAIN_HANDLE.conversationId, input_item_id: first.item_id, created_at: world.tick() }));
	startTurn(world.db, carrier, world.tick());
	startUnansweredModelCall(world, carrier, "invariant_notice_before_restart");
	// Only durable storage facts exist: no old runtime writer can race startup recovery.
	recoverSessionStartup({ db: world.db, now: () => world.tick() });
	deliverCaptainSpawnNotices(world.db, world.tick());
	const deliveries = world.db.sqlite.prepare("SELECT delivery_id FROM agent_spawn_deliveries WHERE agent_spawn_id=?").all(child.agentSpawnId);
	if (deliveries.length !== 2) throw new Error(`Expected two recovery notice attempts, got ${deliveries.length}`);
	return {
		world,
		corrupt() {
			const resumed = submitCommand(world.db, { client_command_id: "invariant_resume_notice", command_type: "turn.retry_interrupted", conversation_id: CAPTAIN_HANDLE.conversationId, turn_id: carrier, now: world.tick() });
			if (resumed.kind !== "accepted") throw new Error(`Resume rejected: ${JSON.stringify(resumed)}`);
			return [{ invariant: 2, code: "duplicate_counting_delivery", subject_id: child.agentSpawnId, recipient_conversation_id: CAPTAIN_HANDLE.conversationId }];
		},
	};
}

export async function flowDeliveryWhileHeld(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const flowRunId = "flow_invariant_held";
	endedFlow(world, flowRunId);
	addTurn(world, CAPTAIN_HANDLE, "invariant_stop_anchor");
	const action = submitSessionStop(world.db, { kind: "stop", client_command_id: "invariant_held_stop", requested_by: { kind: "user" }, now: world.tick() });
	if (action.kind !== "applied") throw new Error(`Stop was not applied: ${action.kind}`);
	return {
		world,
		corrupt() {
			// Deliberately omit attachStopSummaryInTx; the low-level delivery writer does not enforce deferral.
			const turn = addTurn(world, CAPTAIN_HANDLE, "invariant_held_carrier");
			const item = moreSystemItem(world, CAPTAIN_HANDLE, turn, "invariant_held");
			const delivery = world.db.transaction((tx) => recordFlowRunTerminalDeliveryInTx(tx, { flow_run_id: flowRunId, channel: "in_turn", item_id: item, at: world.tick() }));
			return [{ invariant: 3, code: "counting_delivery_while_held", subject_id: `captain_flow_terminal_deliveries:${delivery.delivery.delivery_id}`, recipient_conversation_id: CAPTAIN_HANDLE.conversationId, stop_action_id: action.action.stop_action_id }];
		},
	};
}

export async function stoppedTurnReopened(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const turnId = addTurn(world, CAPTAIN_HANDLE, "invariant_resurrected");
	const action = submitSessionStop(world.db, { kind: "stop", client_command_id: "invariant_resurrection_stop", requested_by: { kind: "user" }, now: world.tick() });
	if (action.kind !== "applied") throw new Error(`Stop was not applied: ${action.kind}`);
	return {
		world,
		corrupt() {
			withoutInvariantTrigger(world.db, "turns_lifecycle_before_update", () => {
				world.db.sqlite.prepare("UPDATE turns SET status='running', terminal_at=NULL WHERE turn_id=?").run(turnId);
			});
			return [{ invariant: 4, code: "open_after_stop", subject_id: turnId }];
		},
	};
}

export async function backgroundOwnedByOrdinaryAgent(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	createActorConversation(world.db, { actor_id: "actor_ordinary_invariant", actor_kind: "ordinary", parent_actor_id: CAPTAIN_HANDLE.actorId, conversation_id: "conversation_ordinary_invariant", created_at: world.tick() });
	const ordinary: TeammateHandle = { actorId: "actor_ordinary_invariant", conversationId: "conversation_ordinary_invariant", teammateId: "" };
	const parent = addTurn(world, ordinary, "invariant_owner");
	// An ordinary Agent's own Turn is legal. Its attempt to own background work is not.
	return {
		world,
		corrupt() {
			// Use the same storage writers as agent.spawn, bypassing only tool admission.
			const child = spawnChild(world, ordinary, parent, "invariant_illegal_owner", "background");
			return [{ invariant: 5, code: "owner_not_captain_or_teammate", subject_id: child.agentSpawnId, recipient_conversation_id: ordinary.conversationId }];
		},
	};
}

/** No corrupt SQL: real Resume of an old notice input, with or without an input queue that Stop can hold. */
export async function noticeResumeStop(answered = false, holdInput = true) {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const { db } = world;
	const flowRunId = "flow_invariant_anchorless";
	endedFlow(world, flowRunId);
	const queued = deliverFlowRunTerminalAsCaptainInput(db, { flow_run_id: flowRunId, render: () => "ANCHORLESS-FLOW-NOTICE", now: world.tick() });
	if (queued.kind !== "queued") throw new Error(`Notice not queued: ${JSON.stringify(queued)}`);
	const delivery = db.sqlite.prepare(`SELECT delivery.delivery_id, delivery.item_id, command.command_id
		FROM captain_flow_terminal_deliveries delivery JOIN commands command ON command.input_item_id=delivery.item_id WHERE delivery.flow_run_id=?`)
		.get(flowRunId) as { delivery_id: number; item_id: string; command_id: string };
	const carrier = "turn_invariant_anchorless_carrier";
	const applied = applyQueuedCommand(db, delivery.command_id, { turn_id: carrier }, world.tick());
	if (applied.status !== "applied") throw new Error(`Notice command not applied: ${JSON.stringify(applied)}`);
	startTurn(db, carrier, world.tick());
	if (answered) finishTool(world, startTool(world, carrier, "anchorless_answer", "tool:graph.list", {}));
	startUnansweredModelCall(world, carrier, "anchorless_unanswered");
	// Storage-only crash boundary: there is no old runtime or second redelivery attempt.
	recoverSessionStartup({ db, now: () => world.tick() });
	// Without this real input there is nothing left for Stop to end, hold or fold, so it writes no action.
	// With it, Stop has a Hold-command event anchor, despite ending no Turn or Flow.
	if (holdInput) {
		const input = submitCommand(db, { command_type: "captain.send_message", client_command_id: "anchorless_real_input", conversation_id: CAPTAIN_HANDLE.conversationId, input: { text: "Waiting human input" }, now: world.tick() });
		if (input.kind !== "accepted") throw new Error(`Real input rejected: ${JSON.stringify(input)}`);
	}
	const stopped = submitSessionStop(db, { kind: "stop", client_command_id: "anchorless_stop", requested_by: { kind: "user" }, now: world.tick() });
	return {
		world, flowId: flowRunId, carrier, delivery, stopped,
		resume() {
			return submitCommand(db, { command_type: "turn.retry_interrupted", client_command_id: "anchorless_resume", conversation_id: CAPTAIN_HANDLE.conversationId, turn_id: carrier, server_ids: { turn_id: "turn_invariant_anchorless_retry" }, now: world.tick() });
		},
	};
}

export async function independentSideEffectDelivery(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const turn = addTurn(world, CAPTAIN_HANDLE, "invariant_side_effect");
	const shell = startAsyncShell(world, turn, "invariant_side_effect");
	endShell(world, shell.processRef, { cleanup_reason: "flow_terminal" });
	finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
	return {
		world,
		corrupt() {
			const carrier = addTurn(world, CAPTAIN_HANDLE, "invariant_side_effect_carrier");
			const item = moreSystemItem(world, CAPTAIN_HANDLE, carrier, "invariant_side_effect");
			// Negative input only: bypass the scan that excludes scope-cleanup results. The delivery trigger accepts this row.
			insertRuntimeDelivery(world.db, shellExitNoticeId(shell.toolInvocationId), item, world.tick());
			return [{ invariant: 2, code: "independent_delivery_after_summary_or_none", subject_id: shell.processRef, recipient_conversation_id: CAPTAIN_HANDLE.conversationId }];
		},
	};
}

export async function backgroundStartedInsideGraph(): Promise<InvariantViolationScene> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const node = addNodeTurn(world);
	return {
		world,
		corrupt() {
			// Real writers, bypassing only the runtime's background-work admission policy in a graph.
			const tool = startTool(world, node.turnId, "invariant_graph_background", "tool:shell.exec", { command: "graph-background", mode: "background" });
			const process = "process_invariant_graph_background";
			// Completion makes the node ready again. Do not use finishTool's standalone-Turn redispatch inside a node.
			completeTestModelToolInvocation(world.db, { tool_invocation_id: tool, outcome: "success", tool_result: { ok: true, summary: "started", structured: { process_ref: process } }, terminal_at: world.tick() });
			startManagedShell(world.db, { process_ref: process, origin_tool_invocation_id: tool, command: "graph-background", created_at: world.tick() });
			markManagedShellRunning(world.db, process, { started_at: world.tick() });
			return [{ invariant: 5, code: "background_work_from_graph", subject_id: process, recipient_conversation_id: node.teammate.conversationId }];
		},
	};
}

