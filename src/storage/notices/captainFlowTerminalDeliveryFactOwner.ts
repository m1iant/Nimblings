import { readFlowRunNoticeReopenBlockSync } from "../conversations/conversationReopenPolicy";
import { captainFlowRunTerminalCommandId } from "../../core";
import { submitCommandOwned } from "../commands/commandStore";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import { readCaptainFlowRunWatchSync } from "../flowRuns/flowAttentionFactOwner";
import {
	listOwedFlowRunTerminalNotices,
	readFlowRunTerminalDeliveriesSync,
	recordFlowRunTerminalDeliveryInTx,
	type OwedFlowRunTerminalNotice,
} from "./captainFlowTerminalNoticeFactOwner";
import { isFlowRunTerminalDeferredSync, readSessionKillInProgressSync } from "../sessions/sessionStopDeferral";
import { flowRunEndHeldSync, flowRunEndInTurnEligibleSync } from "./noticeHandoverRules";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { nowIso } from "../utils";

/**
 * How a Flow's end is handed to Captain when no graph.run is waiting for it. Which Flow ends are owed is decided by listOwedFlowTerminalNotices; this module only does the handing
 * over, and each way writes the delivery row in the same transaction as the thing that carries the news:
 *  - into Captain's running Turn, as a system Item its next model request reads (channel in_turn);
 *  - as a queued Captain input that starts its own notice Turn (channel notice_turn): the ordinary Captain FIFO owns it, so it
 *    waits behind earlier inputs and obeys Pause and Queue Hold.
 * A Flow Captain's own graph.run is still waiting on is skipped by both: that call returns the end itself. The
 * text is built by the caller from the owed end, never taken from outside.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

const TERMINAL_TURN = "('completed','failed','cancelled','interrupted')";

type FlowTerminalRender = (notice: OwedFlowRunTerminalNotice) => string;

type FlowTerminalQueueResult =
	| { kind: "queued"; conversation_id: string; client_command_id: string }
	| { kind: "skipped"; reason: "not_owed" | "no_captain" | "captain_waiting" | "captain_turn_active" | "deferred" | "kill_in_progress" };

/** The Conversation of the Session's Captain: the oldest open one owned by the captain Actor. */
export function readCaptainConversationIdSync(source: Source): string | undefined {
	const row = source.sqlite.prepare(`
		SELECT conversation.conversation_id FROM actors actor
		JOIN conversations conversation ON conversation.owner_actor_id = actor.actor_id
		WHERE actor.actor_kind = 'captain' AND conversation.closed_at IS NULL
		ORDER BY conversation.created_at, conversation.conversation_id LIMIT 1
	`).get() as { conversation_id: string } | undefined;
	return row?.conversation_id;
}

function captainTurnIsRunning(source: Source, conversationId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 FROM turns WHERE conversation_id = ? AND status NOT IN ${TERMINAL_TURN} LIMIT 1`).get(conversationId));
}

/**
 * Hands every owed Flow end to the running Captain Turn as one system Item each, oldest end first, in one transaction with
 * their delivery rows. Does nothing when the Turn is not a running Captain Turn. Returns the Flows handed over.
 */
export function deliverFlowRunTerminalsIntoCaptainTurn(
	db: SessionDbHandle,
	input: { turn_id: string; render: FlowTerminalRender; at?: string },
): string[] {
	return db.transaction((tx: StorageTransaction) => {
		const turn = tx.sqlite.prepare(`
			SELECT turn.conversation_id FROM turns turn JOIN actors actor ON actor.actor_id = turn.actor_id
			WHERE turn.turn_id = ? AND actor.actor_kind = 'captain' AND turn.status NOT IN ${TERMINAL_TURN}
		`).get(input.turn_id) as { conversation_id: string } | undefined;
		if (!turn) return [];
		const at = input.at ?? nowIso();
		const delivered: string[] = [];
		for (const owed of listOwedFlowRunTerminalNotices(tx)) {
			// Not when Captain's own call waits on this Flow (it returns the end itself), nor before the summary of a Stop or Kill reached
			// Captain's Conversation, for a Flow that existed when it asked: the summary goes in first.
			if (!flowRunEndInTurnEligibleSync(tx, turn.conversation_id, owed.flow_run_id)) continue;
			const item = appendAcceptedItemInTx(tx, {
				conversation_id: turn.conversation_id,
				item_kind: "system",
				text_body: input.render(owed),
				producer_turn_id: input.turn_id,
				created_at: at,
			});
			recordFlowRunTerminalDeliveryInTx(tx, { flow_run_id: owed.flow_run_id, channel: "in_turn", item_id: item.item_id, at });
			delivered.push(owed.flow_run_id);
		}
		return delivered;
	});
}

/** How many Flow ends a Session-wide Stop or Kill holds back from Captain until its next real input, with the Conversation they wait in. */
export function countHeldBackFlowRunTerminalsSync(source: Source): { conversation_id: string; count: number } | undefined {
	const conversationId = readCaptainConversationIdSync(source);
	if (!conversationId) return undefined;
	// A Flow Captain's own call is still waiting on returns its end itself.
	const count = listOwedFlowRunTerminalNotices(source)
		.filter((owed) => flowRunEndHeldSync(source, conversationId, owed.flow_run_id)).length;
	return count > 0 ? { conversation_id: conversationId, count } : undefined;
}

/** Why a Flow end cannot be queued for Captain right now, or undefined when it can. Read again inside the queueing transaction. */
function queueBlockerInTx(source: Source, flowRunId: string): { reason: "not_owed" | "no_captain" | "captain_waiting" | "captain_turn_active" | "deferred" | "kill_in_progress"; conversation_id?: string } | undefined {
	if (!listOwedFlowRunTerminalNotices(source).some((owed) => owed.flow_run_id === flowRunId)) return { reason: "not_owed" };
	const conversationId = readCaptainConversationIdSync(source);
	if (!conversationId) return { reason: "no_captain" };
	// A Kill that has not finished its cleanup starts nothing new, a notice Turn included.
	if (readSessionKillInProgressSync(source)) return { reason: "kill_in_progress", conversation_id: conversationId };
	// A Session-wide Stop or Kill holds the end of a Flow that existed when it asked back until Captain's next real input (session-stop-deferral.ts).
	const reopenBlocked = Boolean(readFlowRunNoticeReopenBlockSync(source, flowRunId, conversationId));
	if (reopenBlocked || isFlowRunTerminalDeferredSync(source, conversationId, flowRunId)) return { reason: "deferred", conversation_id: conversationId };
	if (readCaptainFlowRunWatchSync(source, flowRunId).live) return { reason: "captain_waiting", conversation_id: conversationId };
	// A running Turn reads the news before its next request, or the hook after the Turn queues it.
	if (captainTurnIsRunning(source, conversationId)) return { reason: "captain_turn_active", conversation_id: conversationId };
	return undefined;
}

/** Why an owed Flow end cannot be handed to Captain right now (a read; the startup self-check asks it), or undefined when nothing holds it back. */
export function readFlowRunTerminalHandoverBlockerSync(source: Source, flowRunId: string): ReturnType<typeof queueBlockerInTx> {
	return queueBlockerInTx(source, flowRunId);
}

/**
 * Queues one owed Flow end as a Captain input (its own notice Turn): the command, its input Item and the delivery row commit
 * together. The command id is fixed per Flow and delivery, so a repeated call never queues it twice.
 */
export function deliverFlowRunTerminalAsCaptainInput(
	db: SessionDbHandle,
	input: { flow_run_id: string; render: FlowTerminalRender; now?: string },
): FlowTerminalQueueResult {
	const blocked = queueBlockerInTx(db, input.flow_run_id);
	if (blocked) return { kind: "skipped", reason: blocked.reason };
	const conversationId = readCaptainConversationIdSync(db) as string;
	const owed = listOwedFlowRunTerminalNotices(db).find((row) => row.flow_run_id === input.flow_run_id) as OwedFlowRunTerminalNotice;
	const clientCommandId = captainFlowRunTerminalCommandId(input.flow_run_id, readFlowRunTerminalDeliveriesSync(db, input.flow_run_id).length + 1);
	if (db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id = ?").get(clientCommandId))
		throw new Error(`captain_flow_terminal_inconsistent: ${clientCommandId} exists and its end has no delivery`);
	let stale: ReturnType<typeof queueBlockerInTx>;
	try {
		const admitted = submitCommandOwned(db, {
			command_type: "captain.send_message",
			client_command_id: clientCommandId,
			conversation_id: conversationId,
			input: { text: input.render(owed) },
			...(input.now ? { now: input.now } : {}),
		}, {
			afterAccepted: (tx, command) => {
				if (!command.input_item_id) throw new Error("Captain Flow terminal notice Command is missing its input Item.");
				stale = queueBlockerInTx(tx, input.flow_run_id);
				if (stale) throw new FlowTerminalNoticeStale();
				const delivered = recordFlowRunTerminalDeliveryInTx(tx, { flow_run_id: input.flow_run_id, channel: "notice_turn", item_id: command.input_item_id, at: command.created_at });
				if (delivered.kind !== "recorded") throw new FlowTerminalNoticeStale();
			},
		});
		if (admitted.kind === "rejected") throw new Error(`captain_flow_terminal_rejected: ${admitted.code}: ${admitted.message}`);
		if (admitted.kind === "conflict") throw new Error(`captain_flow_terminal_conflict: ${clientCommandId}`);
	} catch (error) {
		if (error instanceof FlowTerminalNoticeStale) return { kind: "skipped", reason: stale?.reason ?? "not_owed" };
		throw error;
	}
	return { kind: "queued", conversation_id: conversationId, client_command_id: clientCommandId };
}

class FlowTerminalNoticeStale extends Error {
	constructor() { super("flow_terminal_notice_stale"); }
}

/** What a notice Item reports, for the page: the Flow whose end it carries. */
type FlowTerminalNoticeOfItem = {
	flow_run_id: string;
	channel: "in_turn" | "notice_turn";
	graph_id: string;
	status: string;
};

export function readFlowRunTerminalNoticeByItemSync(source: Source, itemId: string): FlowTerminalNoticeOfItem | undefined {
	return source.sqlite.prepare(`
		SELECT delivery.flow_run_id, delivery.channel, snapshot.graph_id, flow.status
		FROM captain_flow_terminal_deliveries delivery
		JOIN flow_runs flow ON flow.flow_run_id = delivery.flow_run_id
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id = flow.graph_snapshot_id
		WHERE delivery.item_id = ? AND delivery.channel IN ('in_turn', 'notice_turn')
	`).get(itemId) as FlowTerminalNoticeOfItem | undefined;
}
