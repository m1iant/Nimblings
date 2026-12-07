import {
	parseQueueManagementEffect,
	type QueueManagementEffect,
} from "../../core";
import { parseEventDraft } from "../eventWriter";
import type { StorageTransaction, StorageReader } from "../types";
import { isGraphAINodeActorConversationInTx } from "../flowRuns/aiNodeActorOwner";

export type QueueHoldReason =
	| { kind: "reopen"; epoch_id: string }
	| { kind: "stop" | "kill"; stop_action_id: string }
	| { kind: "user" };

type CommandQueueState = {
	queue_scope: string;
	snapshot_event_seq: number;
	held: boolean;
	hold?: { command_id: string; event_seq: number; reason?: QueueHoldReason };
	ordered_command_ids: string[];
	pending_count: number;
	head_command_id?: string;
	automatic_head_command_id?: string;
};
type QueueScopeOwner = {
	kind: "captain" | "ainode" | "graph";
	conversation_id?: string;
	actor_id?: string;
};
export type SessionHeldQueueFact = {
	queue_scope: string;
	snapshot_event_seq: number;
	owner: QueueScopeOwner | null;
	hold: NonNullable<CommandQueueState["hold"]>;
	pending_count: number;
};

export function readQueueManagementEffectSync(
	tx: StorageReader,
	commandId: string,
	throughEventSeq = Number.MAX_SAFE_INTEGER,
): { event_seq: number; effect: QueueManagementEffect } | null {
	const rows = tx.sqlite
		.prepare(`
		SELECT e.event_seq,e.event_type,e.payload_json,e.caused_by_event_seq,c.command_type,c.queue_scope,
		 applied.event_seq AS application_event_seq
		FROM events e JOIN commands c ON c.command_id=e.subject_id
		LEFT JOIN events applied ON applied.subject_kind='command' AND applied.subject_id=c.command_id AND applied.event_type='command.applied'
		WHERE e.subject_kind='command' AND e.subject_id=? AND e.event_type IN
		 ('queue.item.cancelled','queue.cleared','queue.item.edited','queue.item.moved','queue.held','queue.released')
		 AND e.event_seq<=? ORDER BY e.event_seq LIMIT 2
	`)
		.all(commandId, throughEventSeq) as {
		event_seq: number;
		event_type: string;
		payload_json: string;
		caused_by_event_seq: number | null;
		application_event_seq: number | null;
		command_type: string;
		queue_scope: string;
	}[];
	if (!rows.length) return null;
	if (rows.length !== 1) throw new Error("queue_management_effect_cardinality");
	const row = rows[0];
	if (!row) return null;
	const effect = parseQueueManagementEffect({
		...JSON.parse(row.payload_json),
		event_type: row.event_type,
	});
	const commandTypes = {
		"queue.item.cancelled": "queue.item.cancel",
		"queue.cleared": "queue.clear",
		"queue.item.edited": "queue.item.edit",
		"queue.item.moved": "queue.item.move",
		"queue.held": "queue.hold",
		"queue.released": "queue.release",
	};
	if (
		row.command_type !== commandTypes[effect.event_type] ||
		row.queue_scope !== effect.queue_scope ||
		!row.application_event_seq ||
		row.caused_by_event_seq !== row.application_event_seq ||
		row.application_event_seq >= row.event_seq
	)
		throw new Error("queue_management_effect_lineage");
	return { event_seq: row.event_seq, effect };
}

/** Exact current business owner; no recovery/input/control scopes or child mailboxes. */
export function readQueueScopeOwnerSync(
	tx: StorageReader,
	scope: string,
): QueueScopeOwner | null {
	if (scope === "session:flow")
		return tx.sqlite.prepare("SELECT 1 FROM graphs LIMIT 1").get()
			? { kind: "graph" }
			: null;
	if (!scope.startsWith("conversation:")) return null;
	const conversationId = scope.slice("conversation:".length);
	const owner = tx.sqlite
		.prepare(`
		SELECT c.owner_actor_id, c.owner_discriminator, a.actor_kind, a.parent_actor_id
		FROM conversations c LEFT JOIN actors a ON a.actor_id=c.owner_actor_id
		WHERE c.conversation_id=? AND c.closed_at IS NULL
	`)
		.get(conversationId) as {
		owner_actor_id: string | null;
		owner_discriminator: string | null;
		actor_kind: string | null;
		parent_actor_id: string | null;
	} | null;
	if (!owner) return null;
	const identity = {
		conversation_id: conversationId,
		...(owner.owner_actor_id ? { actor_id: owner.owner_actor_id } : {}),
	};
	if (owner.actor_kind === "captain") return { kind: "captain", ...identity };
	if (
		!(
			owner.owner_discriminator === "actor_default_ai_node" ||
			owner.actor_kind === "teammate" || owner.actor_kind === "nimbling" ||
			isGraphAINodeActorConversationInTx(tx, conversationId)
		)
	)
		return null;
	// A Teammate, nimbling or anonymous-node Conversation outlives any Flow:
	// its queue stays manageable after the node and the Run have ended.
	return { kind: "ainode", ...identity };
}

type QueueEvent = {
	event_seq: number;
	event_type: string;
	subject_id: string;
	occurred_at: string;
	payload_json: string;
	caused_by_event_seq: number | null;
	command_type: string;
};

/** One chronological fold serves dispatch, CAS and current/historical display. */
export function readCommandQueueStateSync(
	tx: StorageReader,
	queueScope: string,
	options: { throughEventSeq?: number } = {},
): CommandQueueState {
	const boundary = options.throughEventSeq ?? Number.MAX_SAFE_INTEGER;
	if (!Number.isSafeInteger(boundary) || boundary < 0)
		throw new Error("queue_event_boundary_invalid");
	const events = tx.sqlite
		.prepare(`
		SELECT e.event_seq,e.event_type,e.subject_id,e.occurred_at,e.payload_json,e.caused_by_event_seq,
		 c.command_type
		FROM events e JOIN commands c ON c.command_id=e.subject_id
		WHERE e.subject_kind='command' AND c.queue_scope=? AND e.event_seq<=?
		 AND (e.event_type IN ('command.accepted','command.applied','command.cancelled','command.failed',
		 'queue.item.cancelled','queue.cleared','queue.item.edited','queue.item.moved','queue.held','queue.released'))
		ORDER BY e.event_seq
	`)
		.all(queueScope, boundary) as QueueEvent[];
	let order: string[] = [];
	let held = false;
	let hold: CommandQueueState["hold"];
	let revision = 0;
	for (const event of events) {
		const manageable =
			event.command_type === "captain.send_message" ||
			event.command_type === "steer.retarget_as_queue" ||
			event.command_type === "graph.run" ||
			event.command_type === "ainode.send_message";
		if (event.event_type.startsWith("command.")) {
			if (!manageable) continue;
			parseEventDraft({
				event_type: event.event_type,
				subject_kind: "command",
				subject_id: event.subject_id,
				occurred_at: event.occurred_at,
				payload: JSON.parse(event.payload_json),
			});
			if (event.event_type === "command.accepted") order.push(event.subject_id);
			else order = order.filter((id) => id !== event.subject_id);
		} else {
			const effect = parseQueueManagementEffect({
				...JSON.parse(event.payload_json),
				event_type: event.event_type,
			});
			if (effect.queue_scope !== queueScope)
				throw new Error("queue_effect_scope_mismatch");
			order = foldQueueEffect(order, effect);
			if (effect.event_type === "queue.held") {
				held = true;
				hold = { command_id: event.subject_id, event_seq: event.event_seq,
					reason: effect.hold_reason ?? { kind: "user" } };
			}
			if (effect.event_type === "queue.released") {
				held = false;
				hold = undefined;
			}
		}
		revision = event.event_seq;
	}
	const head = order[0];
	if (hold && hold.reason?.kind === "user") {
		// Stop/Kill records retain the exact Hold command, independently of its client ID.
		const action = tx.sqlite.prepare(`SELECT action.stop_action_id, action.kind
			FROM session_stop_actions action, json_each(action.scope_json, '$.held_queues') member
			WHERE json_extract(member.value, '$.hold_command_id')=?
			 AND json_extract(member.value, '$.queue_scope')=?
			ORDER BY action.rowid DESC LIMIT 1`).get(hold.command_id, queueScope) as
			{ stop_action_id: string; kind: "stop" | "kill" } | null;
		if (action) hold.reason = { kind: action.kind, stop_action_id: action.stop_action_id };
	}
	return {
		queue_scope: queueScope,
		snapshot_event_seq: revision,
		held,
		...(hold ? { hold } : {}),
		ordered_command_ids: order,
		pending_count: order.length,
		...(head
			? {
					head_command_id: head,
					...(!held ? { automatic_head_command_id: head } : {}),
				}
			: {}),
	};
}

/** All effective Holds, including empty/unopened queues, in Hold-event order.
 * owner=null keeps an unavailable scope visible; actual Release still checks its current owner and snapshot.
 */
export function readSessionHeldQueuesSync(tx: StorageReader): SessionHeldQueueFact[] {
	const scopes = tx.sqlite.prepare(`SELECT DISTINCT c.queue_scope
		FROM events e JOIN commands c ON c.command_id=e.subject_id
		WHERE e.subject_kind='command' AND e.event_type IN ('queue.held','queue.released')
		ORDER BY c.queue_scope`).all() as { queue_scope: string }[];
	return scopes.flatMap(({ queue_scope: queueScope }) => {
		const state = readCommandQueueStateSync(tx, queueScope);
		return state.hold ? [{ queue_scope: queueScope, snapshot_event_seq: state.snapshot_event_seq,
			owner: readQueueScopeOwnerSync(tx, queueScope), hold: state.hold, pending_count: state.pending_count }] : [];
	}).sort((left, right) => left.hold.event_seq - right.hold.event_seq);
}

function foldQueueEffect(
	order: string[],
	effect: QueueManagementEffect,
): string[] {
	if (effect.event_type === "queue.item.edited") {
		const next = order.filter(
			(id) =>
				id !== effect.old_command_id && id !== effect.replacement_command_id,
		);
		next.splice(
			effect.effective_position - 1,
			0,
			effect.replacement_command_id,
		);
		return next;
	}
	if (effect.event_type === "queue.item.moved") {
		const next = order.filter((id) => id !== effect.target_command_id);
		const neighbor = effect.before_command_id ?? effect.after_command_id;
		const at = next.indexOf(neighbor);
		if (at < 0 || !order.includes(effect.target_command_id))
			throw new Error("queue_move_member_missing");
		next.splice(
			at + (effect.after_command_id ? 1 : 0),
			0,
			effect.target_command_id,
		);
		return next;
	}
	return order;
}
