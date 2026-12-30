import {
	assertSessionExecutionAllowedInTx,
} from "../sessions/sessionExecutionControl";
import {
	insertEventInTx,
} from "../eventInsert";
import {
	type JsonValue,
	TurnSteerContinuationRequiredError,
	aiNodeResultFromToolStructured,
	aiNodeResultNodeValue,
	type AINodeResult,
} from "../../core";
import type {
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	nowIso,
} from "../utils";
import {
	requireOne,
	graphExecutionImmediate,
} from "../writeChecks";
import {
	assertTurnInterruptStartAllowedInTx,
} from "../conversations/turnInterruptState";
import {
	readPendingTurnSteersSync,
} from "../conversations/turnSteerState";
import {
	readNormalizedToolResultItemSync,
} from "../operations/toolResultItemReader";
import {
	appendAcceptedItemInTx,
} from "../conversations/conversationItemWriter";
import {
	createTurnInTx,
	terminalizeAINodeGuardTurnInTx,
	terminalizeTurnInTx,
} from "../conversations/turnWriter";
import {
	resolveAINodeOwnerInTx,
} from "./aiNodeConversationOwner";
import {
	publishNodeResultInTx,
} from "./nodeResultWriter";
import {
	parseStoredGraph,
} from "./flowSuccessPolicy";
import {
	terminalizeNodeInTx,
} from "./nodeRunWriter";

/** Creates and starts the exact default-AINode Conversation/Turn owner. */
export function createAINodeTurn(
	db: SessionDbHandle,
	input: {
		node_run_id: string;
		prompt: string;
		teammate_id?: string;
		/** A normal AINode owns a distinct ordinary Actor; the Session Captain is its parent when available. */
		parent_actor_id?: string;
		actor_id?: string;
		conversation_id?: string;
		input_item_id?: string;
		turn_id?: string;
		created_at?: string;
	},
): {
	/** `running` when the Turn started at once; `queued` when it waits for its lane or for the Conversation to become idle. */
	status: "running" | "queued";
	actor_id?: string;
	conversation_id: string;
	input_item_id: string;
	turn_id: string;
} {
	return graphExecutionImmediate(db, (tx) => {
		assertSessionExecutionAllowedInTx(tx);
		const at = input.created_at ?? nowIso();
		const owner = tx.sqlite
			.prepare(`
				SELECT 1 FROM node_runs node JOIN flow_runs flow
				  ON flow.flow_run_id=node.flow_run_id
				WHERE node.node_run_id=? AND node.status='running'
				  AND flow.status='running'
			`)
			.get(input.node_run_id);
		if (!owner) throw new Error(`ainode_turn_fenced: ${input.node_run_id}`);
		const location = tx.sqlite
			.prepare("SELECT flow_run_id, graph_node_id FROM node_runs WHERE node_run_id=?")
			.get(input.node_run_id) as { flow_run_id: string; graph_node_id: string };
		const { teammateOwner: teammateOwner, actorOwner, conversationId } = resolveAINodeOwnerInTx(tx, {
			flow_run_id: location.flow_run_id,
			graph_node_id: location.graph_node_id,
			node_run_id: input.node_run_id,
			teammate_id: input.teammate_id,
			parent_actor_id: input.parent_actor_id,
			actor_id: input.actor_id,
			conversation_id: input.conversation_id,
			created_at: at,
		});
		const item = appendAcceptedItemInTx(tx, {
			item_id: input.input_item_id,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: input.prompt,
			created_at: at,
		});
		const turn = createTurnInTx(tx, {
			turn_id: input.turn_id,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			...(actorOwner
				? {
						actor_id: actorOwner.actor_id,
						...(teammateOwner ? { execution_teammate_id: input.teammate_id } : {}),
					}
				: { actor_discriminator: "actor_default_ai_node" as const }),
			node_run_id: input.node_run_id,
			created_at: at,
		});
		// A Teammate Turn waits for its lane. Any other node Turn starts at once
		// unless the shared Conversation is busy (for example a direct chat Turn
		// with this node's nimbling); then it stays queued and resumes when idle.
		const started =
			!teammateOwner && !conversationHasOtherActiveTurnInTx(tx, conversationId, turn.turn_id);
		if (started) {
			assertTurnInterruptStartAllowedInTx(tx, turn.turn_id);
			const changed = tx.sqlite
				.prepare(`
					UPDATE turns SET status='running', started_at=?
					WHERE turn_id=? AND status='queued'
				`)
				.run(at, turn.turn_id);
			requireOne(changed.changes, `turn_dispatch_fenced: ${turn.turn_id}`);
			insertEventInTx(tx, {
				event_type: "turn.running",
				subject_kind: "turn",
				subject_id: turn.turn_id,
				occurred_at: at,
				payload: {},
			});
		}
		return {
			status: started ? ("running" as const) : ("queued" as const),
			actor_id: actorOwner?.actor_id,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			turn_id: turn.turn_id,
		};
	});
}

/**
 * Commits AINode Turn completion and, only after its accepted Conversation
 * lane is empty, the exact NodeResult. An already-durable queued user message
 * owns the next Turn and therefore fences premature Node terminalization.
 */
export function completeAINodeTurn(
	db: SessionDbHandle,
	input: {
		turn_id: string;
		node_run_id: string;
		result: AINodeResult;
		/** Only a schema/Guard-accepted completion may settle without consuming pending Guide. */
		steer_budget_exhausted?: true;
		node_result_id?: string;
		terminal_at?: string;
		record_guard_facts?: (tx: StorageTransaction, at: string) => void;
	},
): { node_result_id?: string } {
	const result = graphExecutionImmediate(db, (tx) => {
		const owner = tx.sqlite
			.prepare("SELECT node_run_id, conversation_id FROM turns WHERE turn_id=?")
			.get(input.turn_id) as { node_run_id: string | null; conversation_id: string } | undefined;
		if (owner?.node_run_id !== input.node_run_id) {
			throw new Error(`ainode_turn_owner_mismatch: ${input.turn_id}`);
		}
		const at = input.terminal_at ?? nowIso();
		input.record_guard_facts?.(tx, at);
		if (!input.steer_budget_exhausted && readPendingTurnSteersSync(tx, input.turn_id).length) return { steer_continuation: true as const };
		terminalizeTurnInTx(tx, {
			turn_id: input.turn_id,
			status: "completed",
			terminal_at: at,
		});
		// Queued messages in a shared Teammate/node Conversation are later Turns
		// that answer the user; they do not hold back this node's result.
		return publishNodeResultInTx(tx, {
			node_result_id: input.node_result_id,
			node_run_id: input.node_run_id,
			value: aiNodeResultNodeValue(input.result),
			created_at: at,
		});
	});
	if ("steer_continuation" in result) throw new TurnSteerContinuationRequiredError(input.turn_id);
	return result;
}

/** Finish a previously accepted completion after the final queued guidance is
 * removed. No model, tool, or Guard is run again; the latest completed Turn
 * and its exact successful completion result remain the only result source. */
export function reconcileCompletedAINodeQueues(
	db: SessionDbHandle,
	flowRunId: string,
	at = nowIso(),
	prepare?: (
		nodeRunId: string,
		graph: ReturnType<typeof parseStoredGraph>,
		node: ReturnType<typeof parseStoredGraph>["nodes"][number],
	) => { unbind(): void; afterCommit(): void },
): number {
	return graphExecutionImmediate(db, (tx) => {
		const candidates = tx.sqlite.prepare(`
			SELECT node.node_run_id, node.graph_node_id, latest.turn_id,
			       latest.conversation_id, snapshot.graph_json,
			       terminal.event_seq AS terminal_event_seq
			FROM node_runs node JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN turns latest ON latest.node_run_id=node.node_run_id
			JOIN events terminal ON terminal.subject_kind='turn' AND terminal.subject_id=latest.turn_id
			  AND terminal.event_type='turn.terminal'
			WHERE flow.flow_run_id=? AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  AND node.status='running' AND latest.status='completed'
			  AND NOT EXISTS (SELECT 1 FROM node_results result WHERE result.node_run_id=node.node_run_id)
			  AND NOT EXISTS (SELECT 1 FROM node_runs newer WHERE newer.flow_run_id=node.flow_run_id
			    AND newer.graph_node_id=node.graph_node_id AND newer.attempt>node.attempt)
			  AND NOT EXISTS (SELECT 1 FROM turns newer WHERE newer.conversation_id=latest.conversation_id
			    AND newer.turn_ordinal>latest.turn_ordinal)
		`).all(flowRunId) as Array<{
			node_run_id: string; graph_node_id: string; turn_id: string; conversation_id: string;
			graph_json: string; terminal_event_seq: number;
		}>;
		let published = 0;
		for (const row of candidates) {
			// Queued chat messages never hold back the node: they are answered in
			// the Teammate's Conversation after the node Turn, not by the node.
			const graph = parseStoredGraph(row);
			const node = graph.nodes.find((item) => item.graph_node_id === row.graph_node_id);
			if (node?.kind !== "AINode") continue;
			const completion = tx.sqlite.prepare(`
				SELECT tool.result_item_id, finished.event_seq AS finished_event_seq
				FROM tool_invocations tool JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
				JOIN operations model_operation ON model_operation.operation_id=model.model_call_id
				JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				JOIN events finished ON finished.operation_id=tool.tool_invocation_id
				  AND finished.event_type='operation.terminal'
				WHERE model.turn_id=? AND tool.tool_id='tool:ai_node.complete'
				  AND model.call_ordinal=(SELECT MAX(last_model.call_ordinal) FROM model_calls last_model WHERE last_model.turn_id=model.turn_id)
				  AND model_operation.operation_status='finished' AND model_operation.outcome='success'
				  AND operation.operation_status='finished' AND operation.outcome='success'
				  AND finished.event_seq<? AND tool.result_item_id IS NOT NULL
				ORDER BY finished.event_seq DESC LIMIT 1
			`).get(row.turn_id, row.terminal_event_seq) as { result_item_id: string; finished_event_seq: number } | undefined;
			// A plain reply completes its Turn while leaving the AINode waiting for
			// user input. An earlier completion superseded by Steer is not final.
			if (!completion) continue;
			if (node.output_guard) {
				const guard = tx.sqlite.prepare(`
					SELECT guard.outcome FROM guard_checks guard JOIN events event
					ON event.subject_kind='guard_check' AND event.subject_id=guard.guard_check_id
					AND event.event_type='guard_check.recorded'
					WHERE guard.node_run_id=? AND guard.guard_id='output_guard'
					AND event.event_seq>? AND event.event_seq<? ORDER BY event.event_seq DESC LIMIT 1
				`).get(row.node_run_id, completion.finished_event_seq, row.terminal_event_seq) as { outcome: string } | undefined;
				if (guard?.outcome !== "passed") throw new Error(`ainode_completion_guard_missing: ${row.turn_id}`);
			}
			const result = readNormalizedToolResultItemSync(tx, completion.result_item_id);
			const completed = result.ok ? aiNodeResultFromToolStructured(result.payload.structured) : undefined;
			if (!completed) throw new Error(`ainode_completion_result_invalid: ${row.turn_id}`);
			const view = prepare?.(row.node_run_id, graph, node);
			try {
				publishNodeResultInTx(tx, {
					node_run_id: row.node_run_id,
					value: aiNodeResultNodeValue(completed),
					created_at: at,
				});
				if (view) tx.registerTransactionHooks?.({ after_commit: view.afterCommit });
			} finally {
				view?.unbind();
			}
			published++;
		}
		return published;
	});
}

/** The node Turn must wait: another Turn (for example a direct chat) is active in the same Conversation. */
export class AINodeConversationBusyError extends Error {
	readonly code = "ai_node_conversation_busy";
	constructor(readonly turnId: string, readonly conversationId: string) {
		super(`ai_node_conversation_busy: ${turnId} waits for ${conversationId}`);
		this.name = "AINodeConversationBusyError";
	}
}

function conversationHasOtherActiveTurnInTx(
	tx: StorageReader,
	conversationId: string,
	turnId: string,
): boolean {
	return Boolean(
		tx.sqlite
			.prepare(`
				SELECT 1 FROM turns
				WHERE conversation_id=? AND turn_id<>?
				  AND status IN ('running','pausing','waiting_input','waiting_agent','waiting_tool')
				LIMIT 1
			`)
			.get(conversationId, turnId),
	);
}

/** Re-enters the same in-memory AINode attempt after a settled dependency. */
export function resumeAINodeTurnExecution(
	db: SessionDbHandle,
	input: { node_run_id: string; turn_id: string; resumed_at?: string },
): void {
	graphExecutionImmediate(db, (tx) => resumeAINodeTurnExecutionInTx(tx, input));
}

export function resumeAINodeTurnExecutionInTx(
	tx: StorageTransaction,
	input: { node_run_id: string; turn_id: string; resumed_at?: string },
): void {
	assertSessionExecutionAllowedInTx(tx);
	assertTurnInterruptStartAllowedInTx(tx, input.turn_id);
	const at = input.resumed_at ?? nowIso();
	const node = tx.sqlite
		.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
		.get(input.node_run_id) as { status: string } | undefined;
	if (node?.status === "ready") {
		const changed = tx.sqlite
			.prepare(
				"UPDATE node_runs SET status='running' WHERE node_run_id=? AND status='ready'",
			)
			.run(input.node_run_id);
		requireOne(changed.changes, `node_dispatch_fenced: ${input.node_run_id}`);
		insertEventInTx(tx, {
			event_type: "node_run.running",
			subject_kind: "node_run",
			subject_id: input.node_run_id,
			occurred_at: at,
			payload: {},
		});
	}
	const turn = tx.sqlite
		.prepare("SELECT status, conversation_id FROM turns WHERE turn_id=? AND node_run_id=?")
		.get(input.turn_id, input.node_run_id) as { status: string; conversation_id: string } | undefined;
	if (turn?.status === "queued") {
		if (conversationHasOtherActiveTurnInTx(tx, turn.conversation_id, input.turn_id)) {
			throw new AINodeConversationBusyError(input.turn_id, turn.conversation_id);
		}
		const changed = tx.sqlite
			.prepare(
				"UPDATE turns SET status='running', started_at=COALESCE(started_at, ?) WHERE turn_id=? AND status='queued'",
			)
			.run(at, input.turn_id);
		requireOne(changed.changes, `turn_dispatch_fenced: ${input.turn_id}`);
		insertEventInTx(tx, {
			event_type: "turn.running",
			subject_kind: "turn",
			subject_id: input.turn_id,
			occurred_at: at,
			payload: {},
		});
	}
}

/** Atomically rejects one AINode candidate without exposing its NodeResult. */
export function failAINodeGuardAttempt(
	db: SessionDbHandle,
	input: {
		turn_id: string;
		node_run_id: string;
		error: JsonValue;
		terminal_at?: string;
		record_guard_facts?: (tx: StorageTransaction, at: string) => void;
		continue_with_repair?: (tx: StorageTransaction, at: string) => void;
	},
): void {
	graphExecutionImmediate(db, (tx) => {
		const at = input.terminal_at ?? nowIso();
		const owner = tx.sqlite
			.prepare("SELECT node_run_id FROM turns WHERE turn_id=?")
			.get(input.turn_id) as { node_run_id: string | null } | undefined;
		if (owner?.node_run_id !== input.node_run_id) {
			throw new Error(`ainode_guard_owner_mismatch: ${input.turn_id}`);
		}
		input.record_guard_facts?.(tx, at);
		terminalizeAINodeGuardTurnInTx(tx, {
			turn_id: input.turn_id,
			terminal_at: at,
		});
		terminalizeNodeInTx(tx, input.node_run_id, "failed", input.error, at);
		input.continue_with_repair?.(tx, at);
	});
}
