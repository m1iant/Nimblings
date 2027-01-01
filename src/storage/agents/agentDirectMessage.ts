import type { TransportConversationInput } from "../../core";
import { submitConversationInputCommand } from "../conversations/conversationInputAdmission";
import { createHash } from "node:crypto";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import { createTurnInTx } from "../conversations/turnWriter";
import { readUnresolvedRetryableTurnIdSync } from "../conversations/namedAgentTurn";
import { applyIdleConversationQueueHead, readCommandByIdSync } from "../commands/commandStore";
import { readSessionExecutionStateSync } from "../sessions/sessionExecutionControl";
import { readSessionKillInProgressSync } from "../sessions/sessionStopDeferral";

/**
 * Whether a chat Item may become a Turn now: not while the Session is paused, a Kill is cleaning up, or the Conversation's queue is
 * held. Teammate/Nimbling chat is a queued command and meets these in the queue; the Conversations that still keep chat as Items (a
 * node's own Agent without a Teammate and an ordinary spawned Agent) meet them here.
 */
function chatItemMayStartInTx(tx: Pick<StorageTransaction, "sqlite">, conversationId: string): boolean {
	if (readSessionExecutionStateSync(tx as StorageTransaction).status !== "running") return false;
	if (readSessionKillInProgressSync(tx as StorageTransaction)) return false;
	return !readCommandQueueStateSync(tx as StorageTransaction, `conversation:${conversationId}`).held;
}

export class AgentDirectMessageError extends Error {
	constructor(readonly code: string, message: string) {
		super(message);
	}
}

export const AGENT_TASK_FINISHED_MESSAGE = "This delegated Agent finished its task and returned the result to the Agent that spawned it; it no longer accepts messages. Message the Captain agent or a Teammate instead.";

const TERMINAL_TURN_STATUSES = ["completed", "failed", "cancelled", "interrupted"];

/**
 * The delegated Turn behind a spawned Agent's Conversation (the Turn an agent_spawns row
 * created), and whether it has ended. Direct-chat Turns are never that Turn, so answering
 * a queued message after the task ended does not make the Agent accept new ones.
 */
export function readSpawnedAgentDelegationSync(
	tx: Pick<StorageTransaction, "sqlite">,
	conversationId: string,
): { originTurnId?: string; finished: boolean } {
	const origin = tx.sqlite.prepare(`
		SELECT origin.turn_id, origin.status FROM turns origin
		JOIN agent_spawns spawn ON spawn.child_turn_id=origin.turn_id
		WHERE origin.conversation_id=? ORDER BY origin.turn_ordinal LIMIT 1
	`).get(conversationId) as { turn_id: string; status: string } | undefined;
	if (!origin) return { finished: false };
	return { originTurnId: origin.turn_id, finished: TERMINAL_TURN_STATUSES.includes(origin.status) };
}

/** The Item a direct message with this request id is stored as: its retry key. */
export function agentDirectMessageItemId(db: SessionDbHandle, conversationId: string, clientCommandId: string): string {
	return `item_agent_direct_${agentDirectMessageDigest(db, conversationId, clientCommandId)}`;
}

function agentDirectMessageDigest(db: SessionDbHandle, conversationId: string, clientCommandId: string): string {
	return createHash("sha256").update(`${db.session.session_id}\0${conversationId}\0${clientCommandId}`).digest("hex");
}

/** A direct reply is a normal Turn in the spawned Agent's Conversation. */
export function submitAgentDirectMessage(input: {
	db: SessionDbHandle;
	conversationId: string;
	clientCommandId: string;
	text: string;
	inputContent?: TransportConversationInput;
	reportTeammateNames?: ReadonlyMap<string, string>;
	at?: string;
}): { turnId?: string; itemId: string; commandId?: string; alreadyAccepted: boolean; queued: boolean } {
	const ownerKind = input.db.sqlite.prepare("SELECT actor.actor_kind FROM conversations c JOIN actors actor ON actor.actor_id=c.owner_actor_id WHERE c.conversation_id=?").get(input.conversationId) as { actor_kind: string } | undefined;
	if (ownerKind?.actor_kind === "teammate" || ownerKind?.actor_kind === "nimbling")
		return submitQueuedAgentDirectMessage(input, ownerKind.actor_kind);
	if (input.inputContent?.parts.some(part => part.type === "restart_report") && ownerKind?.actor_kind !== "teammate") throw new AgentDirectMessageError("restart_report_recipient", "Send a reopen report to Captain or a Teammate.");
	if (input.inputContent?.parts.some(part => part.type === "image" || part.type === "file")) throw new AgentDirectMessageError("input_images_unsupported", "Images and files can be sent to Captain, Teammates, or AI Nodes.");
	const text = input.text.trim();
	if ((!text && !input.inputContent) || text.length > 100_000) throw new AgentDirectMessageError("invalid_message", "Message must contain 1–100,000 characters.");
	if (!input.clientCommandId || input.clientCommandId.length > 200) throw new AgentDirectMessageError("invalid_client_command_id", "A valid client command ID is required.");
	// A deterministic Item ID is both the retry key and the durable FIFO marker.
	// A Turn is added only when the Conversation's previous Turn has settled.
	const digest = agentDirectMessageDigest(input.db, input.conversationId, input.clientCommandId);
	const itemId = `item_agent_direct_${digest}`;
	const turnId = `turn_agent_direct_${digest}`;
	return input.db.transaction((tx) => {
		const existing = tx.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?").get(itemId) as { text_body: string | null } | undefined;
		if (existing) {
			if (existing.text_body !== text) throw new AgentDirectMessageError("idempotency_conflict", "This request ID already has a different message.");
			const materialized = tx.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=?").get(turnId);
			return { turnId: materialized ? turnId : undefined, itemId, alreadyAccepted: true, queued: !materialized };
		}
		const owner = tx.sqlite.prepare(`
			SELECT conversation.owner_actor_id AS actor_id, conversation.closed_at,
			       actor.actor_kind, actor.lifecycle
			FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE conversation.conversation_id=?
		`).get(input.conversationId) as { actor_id: string; closed_at: string | null; actor_kind: string; lifecycle: string } | undefined;
		if (!owner || owner.actor_kind !== "ordinary") throw new AgentDirectMessageError("not_agent_conversation", "This is not an Agent conversation.");
		if (owner.closed_at || owner.lifecycle !== "active") throw new AgentDirectMessageError("agent_closed", "This Agent conversation is closed.");
		// An ordinary spawned Agent keeps its origin Turn as the parent of direct chat.
		const origin = tx.sqlite.prepare(`
			SELECT origin.turn_id FROM turns origin
			JOIN agent_spawns spawn ON spawn.child_turn_id=origin.turn_id
			WHERE origin.conversation_id=? AND origin.actor_id=?
			ORDER BY origin.turn_ordinal LIMIT 1
		`).get(input.conversationId, owner.actor_id) as { turn_id: string } | undefined;
		const nodeOwner = tx.sqlite.prepare("SELECT 1 FROM ai_node_owners WHERE conversation_id=?").get(input.conversationId);
		// A node's ordinary Agent is addressed directly; a spawned Agent needs its origin Turn.
		if (!origin && !nodeOwner) throw new AgentDirectMessageError("agent_origin_missing", "This Agent has no spawned Turn.");
		// A spawned ordinary Agent exists for one delegated task: once that spawned Turn has
		// ended and its result went back to the parent, it takes no more messages.
		// The check reads the delegated Turn itself, not whatever Turn happens to be latest:
		// a message queued while the task ran may still be answered, but cannot reopen chat.
		if (origin && !nodeOwner && readSpawnedAgentDelegationSync(tx, input.conversationId).finished)
			throw new AgentDirectMessageError("agent_task_finished", AGENT_TASK_FINISHED_MESSAGE);
		const busy = tx.sqlite.prepare(`
			SELECT 1 FROM turns WHERE conversation_id=?
			AND status IN ('queued','running','pausing','waiting_input','waiting_agent','waiting_tool') LIMIT 1
		`).get(input.conversationId) || readUnresolvedRetryableTurnIdSync(tx, input.conversationId);
		// Messages to one Conversation are answered in the order they were accepted,
		// whichever page they came from: a message queued from an AINode page (a
		// queued Command) or an earlier pending chat message goes first.
		const olderPending = tx.sqlite.prepare(`SELECT 1 FROM conversation_items item
			WHERE item.conversation_id=? AND item.item_id GLOB 'item_agent_direct_*'
			AND NOT EXISTS (SELECT 1 FROM turns turn_row WHERE turn_row.input_item_id=item.item_id)
			UNION ALL
			SELECT 1 FROM commands command WHERE command.queue_scope='conversation:' || ?
			  AND command.status='queued' AND command.command_type IN ('ainode.send_message','steer.retarget_as_queue')
			LIMIT 1`).get(input.conversationId, input.conversationId);
		const at = input.at ?? new Date().toISOString();
		appendAcceptedItemInTx(tx, { item_id: itemId, conversation_id: input.conversationId, item_kind: "user_input", text_body: text, created_at: at });
		if (busy || olderPending || !chatItemMayStartInTx(tx, input.conversationId)) return { itemId, alreadyAccepted: false, queued: true };
		createTurnInTx(tx, { turn_id: turnId, conversation_id: input.conversationId, input_item_id: itemId, actor_id: owner.actor_id,
			...(origin ? { parent_turn_id: origin.turn_id } : {}), created_at: at });
		return { turnId, itemId, alreadyAccepted: false, queued: false };
	});
}

/** The input Item a Teammate chat message is queued with: unlike `item_agent_direct_*`, the old chat collectors never take it. */
export function teammateDirectMessageItemId(db: SessionDbHandle, conversationId: string, clientCommandId: string): string {
	return `${TEAMMATE_DIRECT_ITEM_PREFIX}${agentDirectMessageDigest(db, conversationId, clientCommandId)}`;
}

export const TEAMMATE_DIRECT_ITEM_PREFIX = "item_teammate_direct_";

/**
 * A chat message to a named Teammate, sent from its page: queued as the Conversation's `ainode.send_message` command, like a message
 * from an AINode page or a notice, so the queue's pause, Hold, Kill and order rules all hold for it and the person can see, edit,
 * move or cancel it in the queue. Right after it is queued the Conversation's queue is applied once (its head, which may be an older
 * command); the receipt is read from this request's own command afterwards.
 */
export function submitTeammateDirectMessage(input: Parameters<typeof submitAgentDirectMessage>[0]): ReturnType<typeof submitAgentDirectMessage> {
	return submitQueuedAgentDirectMessage(input, "teammate");
}

function submitQueuedAgentDirectMessage(input: {
	db: SessionDbHandle;
	conversationId: string;
	clientCommandId: string;
	text: string;
	inputContent?: TransportConversationInput;
	reportTeammateNames?: ReadonlyMap<string, string>;
	at?: string;
}, kind: "teammate" | "nimbling"): ReturnType<typeof submitAgentDirectMessage> {
	const text = input.text.trim();
	if ((!text && !input.inputContent) || text.length > 100_000) throw new AgentDirectMessageError("invalid_message", "Message must contain 1–100,000 characters.");
	if (!input.clientCommandId || input.clientCommandId.length > 200) throw new AgentDirectMessageError("invalid_client_command_id", "A valid client command ID is required.");
	const owner = input.db.sqlite.prepare(`
		SELECT conversation.closed_at, actor.actor_kind, actor.lifecycle
		FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE conversation.conversation_id=?
	`).get(input.conversationId) as { closed_at: string | null; actor_kind: string; lifecycle: string } | undefined;
	if (!owner || owner.actor_kind !== kind) throw new AgentDirectMessageError("not_agent_conversation", kind === "teammate" ? "This is not a Teammate conversation." : "This is not a Nimbling conversation.");
	if (owner.closed_at || owner.lifecycle !== "active") throw new AgentDirectMessageError("agent_closed", "This Agent conversation is closed.");
	// Keep the existing queued-direct-chat marker: routing recognizes it on retries, independent of actor kind.
	const itemId = teammateDirectMessageItemId(input.db, input.conversationId, input.clientCommandId);
	const request = {
		client_command_id: input.clientCommandId,
		command_type: "ainode.send_message" as const,
		conversation_id: input.conversationId,
		input: { text },
		server_ids: { input_item_id: itemId },
		...(input.at ? { now: input.at } : {}),
	};
	const submitted = submitConversationInputCommand(input.db, request, input.inputContent, { reportTeammateNames: input.reportTeammateNames });
	if (submitted.kind === "conflict") throw new AgentDirectMessageError("idempotency_conflict", "This request ID already has a different message.");
	if (submitted.kind === "rejected") throw new AgentDirectMessageError(submitted.code, submitted.message);
	const commandId = submitted.command.command_id;
	if (submitted.kind === "accepted") applyIdleConversationQueueHead(input.db, `conversation:${input.conversationId}`, input.at ? { now: input.at } : {});
	// The receipt is this request's own command as it is now: the head applied above may have been another one.
	const command = readCommandByIdSync(input.db, commandId);
	const turnId = command?.status === "applied" ? command.applied_turn_id ?? undefined : undefined;
	return {
		...(turnId ? { turnId } : {}),
		itemId: command?.input_item_id ?? itemId,
		commandId,
		alreadyAccepted: submitted.kind === "idempotent",
		queued: command?.status === "queued",
	};
}

/** Converts the oldest durable pending message in each idle Agent Conversation into a Turn. */
export function materializeQueuedAgentDirectMessages(db: SessionDbHandle, at = new Date().toISOString()): number {
	return db.transaction((tx) => {
		const rows = tx.sqlite.prepare(`
			SELECT item.item_id, item.conversation_id, actor.actor_id,
			       (SELECT origin.turn_id FROM turns origin JOIN agent_spawns spawn ON spawn.child_turn_id=origin.turn_id
			        WHERE origin.conversation_id=item.conversation_id AND origin.actor_id=actor.actor_id
			        ORDER BY origin.turn_ordinal LIMIT 1) AS origin_turn_id,
			       EXISTS (SELECT 1 FROM ai_node_owners owner WHERE owner.conversation_id=item.conversation_id) AS node_owned
			FROM conversation_items item
			JOIN conversations conversation ON conversation.conversation_id=item.conversation_id
			JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE item.item_kind='user_input' AND item.item_id GLOB 'item_agent_direct_*'
			  AND conversation.closed_at IS NULL AND actor.lifecycle='active' AND actor.actor_kind='ordinary'
			  AND NOT EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=item.item_id)
			  AND NOT EXISTS (SELECT 1 FROM turns active WHERE active.conversation_id=item.conversation_id
			    AND active.status IN ('queued','running','pausing','waiting_input','waiting_agent','waiting_tool'))
			  AND item.item_ordinal=(SELECT MIN(prior.item_ordinal) FROM conversation_items prior
			    WHERE prior.conversation_id=item.conversation_id AND prior.item_id GLOB 'item_agent_direct_*'
			      AND NOT EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=prior.item_id))
			ORDER BY item.created_at, item.item_id
		`).all() as Array<{ item_id: string; conversation_id: string; actor_id: string; origin_turn_id: string | null; node_owned: number }>;
		let count = 0;
		for (const row of rows) {
			if (!row.origin_turn_id && !row.node_owned) continue;
			// An interrupted Turn that waits for the user's Resume goes before any message that came after it.
			if (readUnresolvedRetryableTurnIdSync(tx, row.conversation_id)) continue;
			if (!chatItemMayStartInTx(tx, row.conversation_id)) continue;
			if (queueHeadAcceptedBeforeInTx(tx, row.conversation_id, row.item_id)) continue;
			createTurnInTx(tx, { turn_id: row.item_id.replace(/^item_/, "turn_"), conversation_id: row.conversation_id,
				input_item_id: row.item_id, actor_id: row.actor_id,
				...(row.origin_turn_id ? { parent_turn_id: row.origin_turn_id } : {}), created_at: at });
			count += 1;
		}
		return count;
	});
}

/**
 * Ordinary Agent chat Items and messages queued from an AINode page
 * share one order: the queue's head (in its current order, Hold or not) and the
 * oldest pending chat message are compared by when they were accepted, and the
 * earlier one goes first. The queue dispatcher makes the same comparison from
 * its side, so exactly one of the two can proceed.
 */
function queueHeadAcceptedBeforeInTx(tx: StorageReader, conversationId: string, chatItemId: string): boolean {
	const head = readCommandQueueStateSync(tx, `conversation:${conversationId}`).head_command_id;
	if (!head) return false;
	return Boolean(tx.sqlite.prepare(`SELECT 1 FROM commands command
		JOIN conversation_items head_item ON head_item.item_id=command.input_item_id
		JOIN conversation_items chat ON chat.item_id=?
		WHERE command.command_id=? AND command.command_type IN ('ainode.send_message','steer.retarget_as_queue')
		  AND head_item.item_ordinal < chat.item_ordinal`).get(chatItemId, head));
}
