import {
	createActorConversationInTx,
	type ActorKind,
} from "./actorWriter";
import {
	appendAcceptedItemInTx,
} from "../conversations/conversationItemWriter";
import {
	createTurnInTx,
	terminalizeTurnInTx,
} from "../conversations/turnWriter";
import {
	completeModelCallInTx,
} from "../operations/modelCallWriter";
import {
	completeToolInvocationInTx,
} from "../operations/toolInvocationWriter";
import { recomposeExecutionDependenciesInTx } from "../sessions/executionDependencyFactOwner";
import { prepareToolResultItemInTx } from "../operations/toolResultItemWriter";
import { TurnSteerContinuationRequiredError, type JsonValue } from "../../core";
import { readPendingTurnSteersSync } from "../conversations/turnSteerState";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { newStorageId, nowIso } from "../utils";

export type SpawnAgentChildInput = {
	agent_spawn_id: string;
	child_actor_id: string;
	input: JsonValue;
	child_turn_id?: string;
	child_input_item_id?: string;
	/** background: the spawn Tool call ends at admission and the child reports through a notice; default foreground. */
	mode?: "foreground" | "background";
	created_at?: string;
};

export type SpawnAgentChildResult =
	| { kind: "spawned"; child_turn_id: string }
	| {
			kind: "invalid";
			code: "child_busy" | "cross_parent";
			result_item_id: string;
			error: { code: string; message: string; retryable: false };
	  };

export type AdmitAgentChildRoundInput = {
	actor?: {
		actor_id: string;
		actor_kind: ActorKind;
		parent_actor_id: string;
		teammate_id?: string;
		conversation_id: string;
		title?: string;
		created_at: string;
	};
	spawn: SpawnAgentChildInput;
};

/**
 * Owns the atomic Actor/Conversation creation and child-round admission used by
 * the Agent-spawn runtime. Raw ordered transaction primitives stay private to
 * storage.
 */
export function admitAgentChildRound(
	tx: StorageTransaction,
	input: AdmitAgentChildRoundInput,
): {
	actor?: { actor_id: string; conversation_id: string };
	spawn: SpawnAgentChildResult;
} {
	const actor = input.actor
		? createActorConversationInTx(tx, input.actor)
		: undefined;
	return { actor, spawn: spawnAgentChildInTx(tx, input.spawn) };
}

export function spawnAgentChild(
	db: SessionDbHandle,
	input: SpawnAgentChildInput,
): SpawnAgentChildResult {
	return db.transaction((tx) => spawnAgentChildInTx(tx, input));
}

export function spawnAgentChildInTx(
	tx: StorageTransaction,
	input: SpawnAgentChildInput,
): SpawnAgentChildResult {
	const at = input.created_at ?? nowIso();
	const source = tx.sqlite
		.prepare(`
			SELECT parent.turn_id AS parent_turn_id, parent.actor_id AS parent_actor_id,
			  child.parent_actor_id AS child_parent_actor_id,
			  child_conversation.conversation_id AS child_conversation_id,
			  child.teammate_id
			FROM tool_invocations spawn_tool
			JOIN model_calls source_call ON source_call.model_call_id=spawn_tool.source_model_call_id
			JOIN turns parent ON parent.turn_id=source_call.turn_id
			JOIN actors child ON child.actor_id=?
			JOIN conversations child_conversation ON child_conversation.owner_actor_id=child.actor_id
			JOIN operations spawn_operation ON spawn_operation.operation_id=spawn_tool.tool_invocation_id
			WHERE spawn_tool.tool_invocation_id=? AND spawn_tool.tool_id='tool:agent.spawn'
			  AND parent.status NOT IN ('completed','failed','cancelled','interrupted')
			  AND spawn_operation.operation_status NOT IN ('finished','crashed')
		`)
		.get(input.child_actor_id, input.agent_spawn_id) as SpawnSource | null;
	if (!source)
		throw new Error(`agent_spawn_source_fenced: ${input.agent_spawn_id}`);
	if (!source.parent_actor_id) {
		return rejectSpawn(tx, input.agent_spawn_id, "cross_parent", input.child_actor_id, at);
	}
	// A Teammate's single Conversation is shared across parents; an ordinary or
	// nimbling child stays addressable only by its exact parent.
	if (!source.teammate_id && source.child_parent_actor_id !== source.parent_actor_id) {
		return rejectSpawn(tx, input.agent_spawn_id, "cross_parent", input.child_actor_id, at);
	}
	const busy = source.teammate_id ? undefined : tx.sqlite
		.prepare(`
			SELECT 1 FROM agent_spawns prior
			JOIN turns child_turn ON child_turn.turn_id=prior.child_turn_id
			JOIN operations spawn_operation ON spawn_operation.operation_id=prior.agent_spawn_id
			WHERE child_turn.actor_id=? AND (
			  child_turn.status NOT IN ('completed','failed','cancelled','interrupted')
			  OR spawn_operation.operation_status NOT IN ('finished','crashed')
			) LIMIT 1
		`)
		.get(input.child_actor_id);
	if (busy) return rejectSpawn(tx, input.agent_spawn_id, "child_busy", input.child_actor_id, at);

	const childInput = appendAcceptedItemInTx(tx, {
		item_id: input.child_input_item_id,
		conversation_id: source.child_conversation_id,
		item_kind: "user_input",
		json_body: input.input,
		created_at: at,
	});
	const childTurn = createTurnInTx(tx, {
		turn_id: input.child_turn_id,
		conversation_id: source.child_conversation_id,
		input_item_id: childInput.item_id,
		actor_id: input.child_actor_id,
		parent_turn_id: source.parent_turn_id,
		execution_teammate_id: source.teammate_id ?? undefined,
		created_at: at,
	});
	tx.sqlite
		.prepare(
			"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id, mode) VALUES (?, ?, ?)",
		)
		.run(input.agent_spawn_id, childTurn.turn_id, input.mode ?? "foreground");
	recomposeExecutionDependenciesInTx(
		tx,
		{ turn_id: source.parent_turn_id },
		at,
	);
	return { kind: "spawned", child_turn_id: childTurn.turn_id };
}

export function completeAgentChildRound(
	db: SessionDbHandle,
	input: {
		agent_spawn_id: string;
		child_turn_id: string;
		result: JsonValue;
		/** Return the existing answer; pending Guide becomes needs_retarget on terminalization. */
		steer_budget_exhausted?: true;
		result_item_id?: string;
		terminal_at?: string;
	},
): { result_item_id: string } {
	return settleAgentChildRound(db, {
		...input,
		child_status: "completed",
		tool_outcome: "success",
	});
}

export function failAgentChildRound(
	db: SessionDbHandle,
	input: {
		agent_spawn_id: string;
		child_turn_id: string;
		error: JsonValue;
		result_item_id?: string;
		terminal_at?: string;
	},
): { result_item_id: string } {
	return settleAgentChildRound(db, {
		agent_spawn_id: input.agent_spawn_id,
		child_turn_id: input.child_turn_id,
		result: input.error,
		result_item_id: input.result_item_id,
		terminal_at: input.terminal_at,
		child_status: "failed",
		tool_outcome: "failure",
	});
}

type CancelAgentChildRoundInput = {
	agent_spawn_id: string;
	child_turn_id: string;
	terminal_at?: string;
	reason?: string;
	/** Only the trusted normal-host-close fence supplies this cause. Ordinary cancellation stays cancellation. */
	host_closing?: true;
};

/** Cancels a foreground child and fences late output. Normal host close also hands its parent a definite failure result. */
export function cancelAgentChildRound(
	db: SessionDbHandle,
	input: CancelAgentChildRoundInput,
): { kind: "cancelled" | "already_terminal" } {
	return db.transaction((tx) => cancelAgentChildRoundInTx(tx, input));
}

function cancelAgentChildRoundInTx(
	tx: StorageTransaction,
	input: CancelAgentChildRoundInput,
): { kind: "cancelled" | "already_terminal" } {
	const at = input.terminal_at ?? nowIso();
	const round = tx.sqlite
		.prepare(`
			SELECT child.status
			FROM agent_spawns spawn
			JOIN turns child ON child.turn_id=spawn.child_turn_id
			JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
			WHERE spawn.agent_spawn_id=? AND child.turn_id=?
			  AND child.status NOT IN ('completed','failed','cancelled','interrupted')
			  AND operation.operation_status NOT IN ('finished','crashed')
		`)
		.get(input.agent_spawn_id, input.child_turn_id) as
		| { status: string }
		| undefined;
	if (!round) return { kind: "already_terminal" };

	if (input.host_closing) {
		// A child's own foreground delegations must hand back before that child
		// can be terminal. Keep the whole leaf-to-parent fence in one transaction.
		const descendants = tx.sqlite.prepare(
			"SELECT spawn.agent_spawn_id, spawn.child_turn_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id WHERE child.parent_turn_id=? AND spawn.mode='foreground' ORDER BY child.turn_ordinal",
		).all(input.child_turn_id) as Array<{ agent_spawn_id: string; child_turn_id: string }>;
		for (const descendant of descendants) cancelAgentChildRoundInTx(tx, { ...input, ...descendant, terminal_at: at });
	}

	const activeCalls = tx.sqlite
		.prepare(`
			SELECT call.model_call_id
			FROM model_calls call
			JOIN operations operation ON operation.operation_id=call.model_call_id
			WHERE call.turn_id=?
			  AND operation.operation_status NOT IN ('finished','crashed')
			ORDER BY call.call_ordinal
		`)
		.all(input.child_turn_id) as Array<{ model_call_id: string }>;
	for (const call of activeCalls) {
		completeModelCallInTx(tx, {
			model_call_id: call.model_call_id,
			outcome: "cancelled",
			operation_status: "finished",
			stop_reason: "cancelled",
			error: {
				code: "cancelled",
				message:
					input.reason ??
					"Normalized Agent shutdown cancelled the active ModelCall.",
				retryable: false,
			},
			terminal_at: at,
		});
	}

	terminalizeTurnInTx(tx, {
		turn_id: input.child_turn_id,
		status: "cancelled",
		terminal_at: at,
	});
	const error = input.host_closing ? {
		code: "agent_spawn_host_closing",
		message: "The host stopped this child Agent while it was shutting down, before the child's task was complete. The task was not started again. You can decide whether to delegate it again.",
		retryable: false,
	} : {
		code: "cancelled",
		message: input.reason ?? "Normalized Agent shutdown cancelled the child round.",
		retryable: false,
	};
	completeToolInvocationInTx(tx, {
		tool_invocation_id: input.agent_spawn_id,
		outcome: input.host_closing ? "failure" : "cancelled",
		...(input.host_closing ? { prepared_result_item: prepareAgentToolResultItemInTx(tx, {
			tool_invocation_id: input.agent_spawn_id,
			result: error,
			outcome: "failure",
			created_at: at,
		}) } : {}),
		error,
		terminal_at: at,
	});
	return { kind: "cancelled" };
}

function settleAgentChildRound(
	db: SessionDbHandle,
	input: {
		agent_spawn_id: string;
		child_turn_id: string;
		result: JsonValue;
		steer_budget_exhausted?: true;
		result_item_id?: string;
		terminal_at?: string;
		child_status: "completed" | "failed";
		tool_outcome: "success" | "failure";
	},
): { result_item_id: string } {
	return db.transaction((tx) => {
		const at = input.terminal_at ?? nowIso();
		const toolError =
			input.tool_outcome === "failure"
				? agentToolError(input.result, "failure")
				: undefined;
		const round = tx.sqlite
			.prepare(`
				SELECT child.status, child.parent_turn_id
				FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
				JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
				WHERE spawn.agent_spawn_id=? AND child.turn_id=?
				  AND child.status NOT IN ('completed','failed','cancelled','interrupted')
				  AND operation.operation_status NOT IN ('finished','crashed')
			`)
			.get(input.agent_spawn_id, input.child_turn_id) as {
			status: string;
			parent_turn_id: string;
		} | null;
		if (!round) throw new Error(`agent_round_fenced: ${input.agent_spawn_id}`);
		// Success and the parent-facing Tool result commit together. A Guide accepted
		// before that boundary must be answered before either becomes visible.
		if (input.child_status === "completed" && !input.steer_budget_exhausted && readPendingTurnSteersSync(tx, input.child_turn_id).length)
			throw new TurnSteerContinuationRequiredError(input.child_turn_id);
		// The normalized Tool result below is the parent-facing handoff fact. A
		// child Conversation must not receive a duplicate result_handoff Item:
		// it would be replayed as a new child user message on a later round.
		terminalizeTurnInTx(tx, {
			turn_id: input.child_turn_id,
			status: input.child_status,
			terminal_at: at,
		});
		const completed = completeToolInvocationInTx(tx, {
			tool_invocation_id: input.agent_spawn_id,
			outcome: input.tool_outcome,
			result: input.tool_outcome === "success" ? input.result : undefined,
			prepared_result_item: prepareAgentToolResultItemInTx(tx, {
				tool_invocation_id: input.agent_spawn_id,
				item_id: input.result_item_id,
				result: input.result,
				outcome: input.tool_outcome,
				created_at: at,
			}),
			error: toolError,
			result_item_id: input.result_item_id,
			terminal_at: at,
		});
		if (!completed.result_item_id)
			throw new Error("Agent spawn result requires a Tool-result Item.");
		return { result_item_id: completed.result_item_id };
	});
}

function agentResultText(result: JsonValue): string | undefined {
	if (!result || typeof result !== "object" || Array.isArray(result))
		return undefined;
	const text = result.text;
	return typeof text === "string" && text.length > 0 ? text : undefined;
}

function agentResultSummary(result: JsonValue): string {
	return agentResultText(result) ?? "Agent child round completed.";
}

function prepareAgentToolResultItemInTx(
	tx: StorageTransaction,
	input: {
		tool_invocation_id: string;
		item_id?: string;
		result: JsonValue;
		outcome: "success" | "failure" | "invalid";
		created_at: string;
	},
) {
	const failed = input.outcome !== "success";
	const error =
		input.outcome === "success"
			? undefined
			: agentToolError(input.result, input.outcome);
	const summary = error?.message ?? agentResultSummary(input.result);
	return prepareToolResultItemInTx(tx, {
		tool_invocation_id: input.tool_invocation_id,
		item_id: input.item_id,
		result: {
			ok: !failed,
			summary,
			modelText: agentResultText(input.result) ?? summary,
			structured: input.result,
			...(error ? { error } : {}),
		},
		created_at: input.created_at,
	});
}

function agentToolError(
	value: JsonValue,
	fallbackCode: "failure" | "invalid",
): {
	code: string;
	message: string;
	retryable: boolean;
	detail_json?: JsonValue;
} {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const code = typeof value.code === "string" ? value.code : fallbackCode;
		const message =
			typeof value.message === "string"
				? value.message
				: `Agent child round ended with ${fallbackCode}.`;
		const detail = value.detail_json ?? value.detail;
		const retryable =
			fallbackCode === "invalid"
				? false
				: typeof value.retryable === "boolean"
					? value.retryable
					: false;
		return {
			code,
			message,
			retryable,
			...(detail !== undefined ? { detail_json: detail } : {}),
		};
	}
	return {
		code: fallbackCode,
		message: `Agent child round ended with ${fallbackCode}.`,
		retryable: false,
	};
}

function rejectSpawn(
	tx: StorageTransaction,
	toolInvocationId: string,
	code: "child_busy" | "cross_parent",
	childActorId: string,
	at: string,
): SpawnAgentChildResult {
	const resultItemId = newStorageId("item");
	const error = spawnRejectionError(code, childActorId);
	const completed = completeToolInvocationInTx(tx, {
		tool_invocation_id: toolInvocationId,
		outcome: "invalid",
		error,
		result_item_id: resultItemId,
		prepared_result_item: prepareAgentToolResultItemInTx(tx, {
			tool_invocation_id: toolInvocationId,
			item_id: resultItemId,
			result: error,
			outcome: "invalid",
			created_at: at,
		}),
		terminal_at: at,
	});
	return {
		kind: "invalid",
		code,
		result_item_id: completed.result_item_id ?? resultItemId,
		error,
	};
}

function spawnRejectionError(code: "child_busy" | "cross_parent", childActorId: string): {
	code: string;
	message: string;
	retryable: false;
} {
	return code === "child_busy"
		? {
				code: "agent_spawn_child_busy",
				message:
					`The requested child Actor ${childActorId} still has an unfinished Turn or spawn Tool. Wait for its result to come back, or start a new Nimbling (omit target).`,
				retryable: false,
			}
		: {
				code: "agent_spawn_cross_parent",
				message:
					`The requested child Actor ${childActorId} belongs to a different parent Actor and cannot be reused here. Start your own Nimbling (omit target), or address a Session Teammate by teammate_id.`,
				retryable: false,
			};
}

type SpawnSource = {
	parent_turn_id: string;
	parent_actor_id: string | null;
	child_parent_actor_id: string | null;
	child_conversation_id: string;
	teammate_id: string | null;
};
