import { TurnInterruptCleanupPendingError, turnInterruptTransitionSchema, turnInterruptRequiredSchema, turnInterruptCleanupStepSchema, turnInterruptCleanupProgressSchema, turnInterruptCleanupRetrySchema, type InterruptExecutionTarget, type TurnInterruptSummary, type TurnInterruptCleanupScope } from "../../core";
import { assertBoundNodeKindInTx } from "../graphs/boundGraphSnapshotPolicy";
import { classifyTurnOwnerSync } from "./turnOwner";
import { readSessionExecutionStateSync } from "../sessions/sessionExecutionControl";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";
export type {
	TurnInterruptSummary,
	TurnInterruptCleanupScope,
	InterruptExecutionTarget,
} from "../../core";

/**
 * `localStop` is the Interrupt beside a Send box (it stops this Conversation's current Turn and nothing else). It stays
 * available while the Session is paused for Captain and direct chat; inside a node room, where Interrupt retains the task, a
 * Session pause still refuses it. Replacing a Turn ("Send now") reads the target without it.
 */
type InterruptTargetOptions = { localStop?: boolean };

type ConversationLocalStop =
	| { available: true; expected_turn_id: string }
	| { available: false; reason: string };

/** What the Interrupt button may do right now: the exact Turn it would stop, or the plain reason it cannot. */
export function readConversationLocalStopSync(tx: StorageReader, conversationId: string): ConversationLocalStop {
	const target = readConversationInterruptTargetSync(tx, conversationId, { localStop: true });
	if (!target.available) return { available: false, reason: target.reason };
	if (!target.expected_turn_id) return { available: false, reason: "interrupt_turn_unavailable" };
	return { available: true, expected_turn_id: target.expected_turn_id };
}

export function readConversationInterruptTargetSync(
	tx: StorageReader,
	conversationId: string,
	options: InterruptTargetOptions = {},
): InterruptExecutionTarget {
	const unavailable = (reason: string): InterruptExecutionTarget => ({
		available: false,
		reason,
	});
	const sessionPaused = readSessionExecutionStateSync(tx).status !== "running";
	if (sessionPaused && !options.localStop) return unavailable("interrupt_session_paused");
	const latest = tx.sqlite
		.prepare(`SELECT t.turn_id,t.status,t.started_at,t.node_run_id,n.flow_run_id,n.status AS node_status,n.graph_node_id,n.attempt,f.status AS flow_status,f.graph_snapshot_id
	 FROM turns t LEFT JOIN node_runs n ON n.node_run_id=t.node_run_id LEFT JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
	 WHERE t.conversation_id=?
	 -- The Turn working in this Conversation right now (an older node Turn that
	 -- Continue brought back may sit behind a later finished chat); without one,
	 -- the latest Turn (for example a node waiting after a plain reply).
	 ORDER BY CASE WHEN t.status IN (${options.localStop ? "'running','pausing','paused','waiting_input','waiting_agent','waiting_tool'" : "'running','pausing','waiting_input','waiting_agent','waiting_tool'"}) THEN 0 ELSE 1 END,
	   t.turn_ordinal DESC LIMIT 1`)
		.get(conversationId) as
		| {
				turn_id: string;
				status: string;
				started_at: string | null;
				node_run_id: string | null;
				flow_run_id: string | null;
				node_status: string | null;
				graph_node_id: string | null;
				attempt: number | null;
				flow_status: string | null;
				graph_snapshot_id: string | null;
		  }
		| undefined;
	const terminal = !latest || ["completed", "failed", "cancelled", "interrupted"].includes(latest.status);
	// The local Interrupt has no target once work ends, regardless of who owned it.
	// Send now retains its separate node/recovery admission below.
	if (options.localStop && terminal) return unavailable("interrupt_turn_unavailable");
	const owner = classifyTurnOwnerSync(tx, latest?.turn_id, conversationId);
	if (!owner || owner.closedAt || !owner.interruptOwnerKind) return unavailable("interrupt_owner_unavailable");
	const kind = owner.interruptOwnerKind;
	if (sessionPaused && latest?.node_run_id) return unavailable("interrupt_session_paused");
	// A round spawned for a caller that waits for it is part of that caller's Turn. A notify round is background work with
	// its own page: its Interrupt ends that exact round, and its caller hears how it ended.
	// A named direct-chat Turn may retain a delegation parent as provenance.
	if (!owner.independent) return unavailable("interrupt_owner_unavailable");
	if (
		!terminal &&
		(!latest.started_at ||
			![
				"queued",
				"running",
				"waiting_input",
				"waiting_tool",
				"waiting_agent",
				...(options.localStop ? ["pausing", "paused"] : []),
			].includes(latest.status))
	)
		return unavailable("interrupt_turn_unavailable");
	const previous = latest
		? readTurnInterruptByReplacementTurnSync(tx, latest.turn_id)
		: null;
	if (
		previous &&
		!["not_required", "prepared"].includes(previous.cleanup.status)
	)
		return unavailable("interrupt_cleanup_pending");
	if (kind === "captain") {
		const primary = tx.sqlite
			.prepare(
				"SELECT conversation_id FROM conversations WHERE owner_actor_id=? ORDER BY created_at DESC,conversation_id DESC LIMIT 1",
			)
			.get(owner.actorId) as { conversation_id: string } | undefined;
		if (primary?.conversation_id !== conversationId)
			return unavailable("interrupt_primary_captain_required");
		if (latest?.node_run_id) return unavailable("interrupt_owner_unavailable");
		const recovery = tx.sqlite
			.prepare(`SELECT 1 FROM turns t JOIN events e ON e.subject_kind='turn' AND e.subject_id=t.turn_id AND e.event_type='turn.interrupted_retryable'
		 WHERE t.conversation_id=? AND t.status='interrupted' AND NOT EXISTS(SELECT 1 FROM turns retry WHERE retry.retry_of_turn_id=t.turn_id) LIMIT 1`)
			.get(conversationId);
		if (recovery) return unavailable("interrupt_recovery_required");
	} else if (!latest?.node_run_id) {
		// Direct chat: only a Turn that is working right now can be interrupted;
		// the interruption stops that reply and leaves the Conversation open.
		if (terminal) return unavailable("interrupt_turn_unavailable");
	} else {
		if (terminal && options.localStop) return unavailable("interrupt_turn_unavailable");
		if (
			!latest.flow_run_id ||
			!["running", "waiting_input", "waiting_agent", "waiting_tool"].includes(
				latest.flow_status ?? "",
			) ||
			![
				"running",
				"waiting_input",
				"waiting_agent",
				"waiting_tool",
				"ready",
			].includes(latest.node_status ?? "")
		)
			return unavailable("interrupt_ainode_unavailable");
		// A node that ended its reply in plain text waits for the user; its Flow
		// reads waiting_input while nothing else can run.
		if (
			terminal &&
			(latest.status !== "completed" ||
				latest.node_status !== "running" ||
				!["running", "waiting_input", "waiting_agent", "waiting_tool"].includes(latest.flow_status ?? ""))
		)
			return unavailable("interrupt_recovery_required");
		if (
			tx.sqlite
				.prepare("SELECT 1 FROM node_results WHERE node_run_id=?")
				.get(latest.node_run_id)
		)
			return unavailable("interrupt_ainode_unavailable");
		if (
			tx.sqlite
				.prepare(
					"SELECT 1 FROM node_runs WHERE flow_run_id=? AND graph_node_id=? AND attempt>?",
				)
				.get(latest.flow_run_id, latest.graph_node_id, latest.attempt)
		)
			return unavailable("interrupt_ainode_unavailable");
		assertBoundNodeKindInTx(tx, latest.node_run_id, "AINode");
	}
	const lane = tx.sqlite
		.prepare(`SELECT 1 FROM turns WHERE turn_id<>? AND status IN ('running','pausing') AND
	 ((? IS NOT NULL AND execution_teammate_id=?) OR (? IS NOT NULL AND actor_id=?) OR (? IS NOT NULL AND actor_discriminator=?)) LIMIT 1`)
		.get(
			latest?.turn_id ?? "",
			owner.teammateId,
			owner.teammateId,
			owner.actorId,
			owner.actorId,
			owner.actorDiscriminator,
			owner.actorDiscriminator,
		);
	if (lane) return unavailable("interrupt_lane_busy");
	return {
		available: true,
		kind,
		conversation_id: conversationId,
		expected_turn_id: terminal ? null : (latest?.turn_id ?? null),
		...(owner.actorId ? { actor_id: owner.actorId } : {}),
		...(owner.actorDiscriminator
			? { actor_discriminator: owner.actorDiscriminator }
			: {}),
		...(owner.teammateId
			? { execution_teammate_id: owner.teammateId }
			: {}),
		...(kind === "ainode" && latest?.node_run_id
			? {
					node_run_id: latest.node_run_id!,
					flow_run_id: latest.flow_run_id!,
					graph_snapshot_id: latest.graph_snapshot_id!,
					graph_node_id: latest.graph_node_id!,
					attempt: latest.attempt!,
				}
			: {}),
	};
}

type Boundary = { throughEventSeq?: number };
export function readTurnInterruptSummarySync(
	tx: StorageReader,
	commandId: string,
	options: Boundary = {},
): TurnInterruptSummary | null {
	const boundary = options.throughEventSeq ?? Number.MAX_SAFE_INTEGER;
	if (!Number.isSafeInteger(boundary) || boundary < 0)
		throw new Error("interrupt_event_boundary_invalid");
	const transition = tx.sqlite
		.prepare(
			"SELECT event_seq,payload_json FROM events WHERE subject_kind='command' AND subject_id=? AND event_type='interrupt.transitioned' AND event_seq<=?",
		)
		.get(commandId, boundary) as
		| { event_seq: number; payload_json: string }
		| undefined;
	if (!transition) return null;
	const payload = turnInterruptTransitionSchema.parse(
		JSON.parse(transition.payload_json),
	);
	const summary: TurnInterruptSummary = {
		...payload,
		interrupt_command_id: commandId,
		transition_event_seq: transition.event_seq,
		cleanup: { status: "not_required", completed_keys: [] },
	};
	if (!payload.old_turn_id) return summary;
	const required = tx.sqlite
		.prepare(
			"SELECT event_seq,caused_by_event_seq,payload_json FROM events WHERE subject_kind='command' AND subject_id=? AND event_type='interrupt.cleanup_required' AND event_seq<=?",
		)
		.get(commandId, boundary) as
		| { event_seq: number; caused_by_event_seq: number; payload_json: string }
		| undefined;
	if (!required) {
		summary.cleanup.status = "pending";
		return summary;
	}
	const requiredBody = turnInterruptRequiredSchema.parse(
		JSON.parse(required.payload_json),
	);
	if (
		required.caused_by_event_seq !== transition.event_seq ||
		requiredBody.transition_event_seq !== transition.event_seq
	)
		throw new Error("interrupt_cleanup_cause_invalid");
	summary.cleanup = {
		status: "pending",
		required_event_seq: required.event_seq,
		scope: requiredBody.scope,
		completed_keys: [],
	};
	const steps = tx.sqlite
		.prepare(
			"SELECT event_seq,event_type,payload_json FROM events WHERE subject_kind='command' AND subject_id=? AND caused_by_event_seq=? AND event_seq<=? ORDER BY event_seq",
		)
		.all(commandId, required.event_seq, boundary) as {
		event_seq: number;
		event_type: string;
		payload_json: string;
	}[];
	const keys = new Set<string>();
	const allowed = new Set(turnInterruptCleanupKeys(requiredBody.scope));
	for (const step of steps) {
		const schema =
			step.event_type === "interrupt.cleanup_progress"
				? turnInterruptCleanupProgressSchema
				: step.event_type === "interrupt.cleanup_retry_required"
					? turnInterruptCleanupRetrySchema
					: turnInterruptCleanupStepSchema;
		const body = schema.parse(JSON.parse(step.payload_json));
		if (
			body.required_event_seq !== required.event_seq ||
			stableJson(body.scope) !== stableJson(requiredBody.scope)
		)
			throw new Error("interrupt_cleanup_scope_invalid");
		if (step.event_type === "interrupt.cleanup_progress")
			for (const key of turnInterruptCleanupProgressSchema.parse(
				JSON.parse(step.payload_json),
			).completed_keys) {
				if (!allowed.has(key)) throw new Error("interrupt_cleanup_key_invalid");
				keys.add(key);
			}
		if (step.event_type === "interrupt.cleanup_prepared") {
			summary.cleanup.status = "prepared";
			summary.cleanup.prepared_event_seq = step.event_seq;
			delete summary.cleanup.failure_codes;
		} else if (step.event_type === "interrupt.cleanup_retry_required") {
			summary.cleanup.status = "retry_required";
			summary.cleanup.failure_codes = turnInterruptCleanupRetrySchema.parse(
				JSON.parse(step.payload_json),
			).failure_codes;
		}
	}
	summary.cleanup.completed_keys = [...keys].sort();
	return summary;
}
function byTurn(
	tx: StorageReader,
	turnId: string,
	field: "replacement_turn_id" | "old_turn_id" | "input_item_id",
	options: Boundary,
): TurnInterruptSummary | null {
	const row = tx.sqlite
		.prepare(
			`SELECT subject_id FROM events WHERE event_type='interrupt.transitioned' AND json_extract(payload_json,'$.${field}')=? AND event_seq<=? ORDER BY event_seq DESC LIMIT 1`,
		)
		.get(turnId, options.throughEventSeq ?? Number.MAX_SAFE_INTEGER) as
		| { subject_id: string }
		| undefined;
	return row ? readTurnInterruptSummarySync(tx, row.subject_id, options) : null;
}
export function readTurnInterruptByReplacementTurnSync(
	tx: StorageReader,
	turnId: string,
	options: Boundary = {},
) {
	return byTurn(tx, turnId, "replacement_turn_id", options);
}
export function readTurnInterruptByOldTurnSync(
	tx: StorageReader,
	turnId: string,
	options: Boundary = {},
) {
	return byTurn(tx, turnId, "old_turn_id", options);
}
export function turnInterruptCleanupKeys(
	scope: TurnInterruptCleanupScope,
): string[] {
	return [
		...scope.turn_ids.map((id) => `turn:${id}`),
		...scope.operations
			.filter((row) => row.operation_kind === "shell")
			.map((row) => `shell:${row.operation_id}`),
	].sort();
}
export function assertTurnInterruptStartAllowedInTx(
	tx: StorageReader,
	turnId: string,
): void {
	const summary = readTurnInterruptByReplacementTurnSync(tx, turnId);
	if (summary && !["not_required", "prepared"].includes(summary.cleanup.status))
		throw new TurnInterruptCleanupPendingError(
			summary.interrupt_command_id,
			turnId,
		);
}
export function assertInterruptOperationStartAllowedInTx(
	tx: StorageReader,
	operationId: string,
): void {
	const row = tx.sqlite
		.prepare(`SELECT turn_id FROM model_calls WHERE model_call_id=? UNION
	 SELECT COALESCE(tool.direct_turn_id,model.turn_id,(SELECT t.turn_id FROM turns t WHERE t.node_run_id=tool.direct_node_run_id ORDER BY t.turn_ordinal DESC LIMIT 1)) AS turn_id
	 FROM tool_invocations tool LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id WHERE tool.tool_invocation_id=? OR tool.tool_invocation_id=(SELECT origin_tool_invocation_id FROM shell_processes WHERE process_ref=?)`)
		.get(operationId, operationId, operationId) as
		| { turn_id: string | null }
		| undefined;
	if (row?.turn_id) assertTurnInterruptStartAllowedInTx(tx, row.turn_id);
}

export function readTurnInterruptForInputSync(
	tx: StorageReader,
	itemId: string,
	options: Boundary = {},
) {
	return byTurn(tx, itemId, "input_item_id", options);
}
