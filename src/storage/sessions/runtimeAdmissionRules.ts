import { assertCaptainReportBoundarySync } from "../notices/captainReportPending";
import {
	readAgentSpawnNoticeReopenBlockSync,
	readNoticeCommandReopenBlockSync,
	readRuntimeNoticeReopenBlockSync,
} from "../conversations/conversationReopenPolicy";
import { readConversationRoomSync } from "../conversations/conversationRoom";
import { readSnapshotFlowRunAdmissionBlock, FLOW_TEAMMATES_BUSY_CODE, type FlowRunAdmissionBlock } from "../agents/teammateRunAdmission";
import type { TeammateBusyKind, TeammateBusyReason, TeammateIdleRuntime } from "../agents/teammateIdleFactReader";
import { readSessionExecutionStateSync } from "./sessionExecutionControl";
import { readSessionKillInProgressSync } from "./sessionStopDeferral";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { listActiveFlowRunsSync } from "../repositoryReaders/flowRuns";
import type { StorageTransaction, StorageReader } from "../types";
import type { CommandRecord, CommandRequest } from "../commands/commandTypes";
import { readUnresolvedRetryableTurnIdSync } from "../conversations/namedAgentTurn";
import { isRuntimeNoticeCommand } from "../notices/noticeCommandFacts";
import { readNoticeCommandInterruptBlockSync } from "../conversations/conversationInterruptNoticePolicy";
import { readReminderCommandFlowRunBlockSync } from "../notices/reminderFlowPolicy";
import { noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";
import { isGraphAINodeActorConversationInTx } from "../flowRuns/aiNodeActorOwner";
import { assertSessionExecutionAllowedInTx } from "./sessionExecutionControl";
import { assertTurnInterruptStartAllowedInTx } from "../conversations/turnInterruptState";
import type { ToolInvocationSurface } from "../../tools";
import { readBackgroundCallerTurnFacts, readRuntimeActorKind, hasActiveFlowRun, readNamedToolCallerFacts, readCallerFlowRunId, runtimeCallerIdentity, type RuntimeFactSource, type ToolMoveCallerFacts } from "./runtimeCallerFacts";
import { readGraphTeammateSpawnCallerFacts, readSpawnTargetTeammateId, type RuntimeSpawnTarget } from "./runtimeCallerFacts";
import { readOpenFlowRuns, readSnapshotBoundTeammateIds } from "../agents/teammateRunAdmission";
export type BackgroundCallerDenialReason = "graph_node" | "nimbling" | "ordinary_actor" | "flow_running" | "unavailable";
const IN_GRAPH_SURFACES: ReadonlySet<ToolInvocationSurface> = new Set(["ai_node_tool_call", "tool_node", "shell_node"]);
/**
 * Who may start something in the background. A named Agent outside any graph (Captain, or a Teammate in its own chat with no Flow
 * running) may. Everything inside a graph node, every Nimbling, and a Teammate's direct chat while a Flow is running must stay in
 * the foreground (so does an Agent with no Teammate): the call is refused when it is made (nothing started), with an error that says what to do instead.
 */
function backgroundCallerDenialReason(
	db: RuntimeFactSource,
	caller: { surface?: ToolInvocationSurface; turnId?: string; actorId?: string },
	namedAgentsOnly = false,
): BackgroundCallerDenialReason | undefined {
	if (caller.surface && IN_GRAPH_SURFACES.has(caller.surface)) return "graph_node";
	// The Turn, or the Turn that spawned it (a sub-Agent of a node), belongs to a node visit.
	const turn = readBackgroundCallerTurnFacts(db, caller.turnId);
	if (turn && turn.in_node > 0) return "graph_node";
	const identity = runtimeCallerIdentity(turn
		? turn.actor_kind
		: caller.actorId
			? readRuntimeActorKind(db, caller.actorId)
			: null);
	if (identity.kind === "unknown") return namedAgentsOnly ? "unavailable" : undefined;
	const actorKind = identity.actorKind;
	if (actorKind === "captain") return undefined;
	if (actorKind === "nimbling") return "nimbling";
	if (actorKind === "teammate") return hasActiveFlowRun(db) ? "flow_running" : undefined;
	// An Agent without a Teammate (a graph node's ordinary Actor chatted with after the Flow): its background commands would end unannounced.
	if (actorKind === "ordinary") return namedAgentsOnly ? "unavailable" : "ordinary_actor";
	return namedAgentsOnly ? "unavailable" : undefined;
}
export function backgroundShellCallerDenialReason(db: RuntimeFactSource, caller: { surface?: ToolInvocationSurface; turnId?: string; actorId?: string }): BackgroundCallerDenialReason | undefined {
	return backgroundCallerDenialReason(db, caller);
}
export function backgroundSpawnCallerDenialReason(db: RuntimeFactSource, caller: { surface?: ToolInvocationSurface; turnId?: string; actorId?: string }): BackgroundCallerDenialReason | undefined {
	return backgroundCallerDenialReason(db, caller, true);
}
export function namedToolCallerAllowed(db: RuntimeFactSource, turnId: string | undefined): boolean {
	if (!turnId) return false;
	const row = readNamedToolCallerFacts(db, turnId);
	if (!row) return false;
	if (row.actor_kind === "captain") return true;
	return row.actor_kind === "teammate" && row.teammate_id !== null && row.node_run_id === null && readCallerFlowRunId(db, turnId) === undefined;
}
/** The target uses its Turn actor, not the Conversation owner that authorizes the caller. */
export function stopShellTargetAllowed(db: RuntimeFactSource, target: { owner_kind: string | null; owner_teammate_id: string | null; owner_node_run_id: string | null; owner_turn_id: string | null }): boolean {
	return (target.owner_kind === "captain" || (target.owner_kind === "teammate" && target.owner_teammate_id !== null))
		&& target.owner_node_run_id === null && readCallerFlowRunId(db, target.owner_turn_id ?? undefined) === undefined;
}
export const MOVABLE_TOOL_IDS: readonly string[] = ["tool:shell.exec", "tool:graph.run"];
/**
 * What the table's trigger requires, apart from running. The user's button: a foreground shell.exec or graph.run call of Captain outside any
 * graph node. A handback: a foreground shell.exec of Captain or of a named Teammate outside any graph node.
 */
export function toolMoveAllowed(row: ToolMoveCallerFacts, by: "user" | "handback"): boolean {
	if (row.node_run_id !== null || row.mode === "background") return false;
	if (by === "user") return MOVABLE_TOOL_IDS.includes(row.tool_id) && row.actor_kind === "captain";
	return row.tool_id === "tool:shell.exec" && (row.actor_kind === "captain" || (row.actor_kind === "teammate" && row.teammate_id !== null));
}
export function noticeReceiverKind(owner: { actor_kind: string; teammate_id: string | null } | null | undefined): "captain" | "teammate" | undefined {
	if (owner?.actor_kind === "captain") return "captain";
	if (owner?.actor_kind === "teammate" && owner.teammate_id) return "teammate";
	return undefined;
}

export const TEAMMATE_RESERVED_BY_FLOW = "teammate_reserved_by_flow";
export const TEAMMATE_NOT_BOUND_TO_GRAPH = "teammate_not_bound_to_graph";
export const TEAMMATE_SPAWN_FORBIDDEN_IN_GRAPH = "teammate_spawn_forbidden_in_graph";

/**
 * Flow exclusivity for Teammates, the dispatch side of the Run admission check.
 * While a FlowRun has not ended (paused and waiting ones included), the Teammates its graph binds belong to the Flow:
 * - someone outside the Flow (Captain, another Teammate's chat) cannot hand them a task with agent.spawn;
 * - only a node chain without a named Teammate may delegate to a Teammate its graph binds.
 * The caller is asked inside the spawn admission transaction, so the Run's write lock and this check are one order: a
 * Run that committed first is seen here, and a task that committed first is seen by the Run. The user's direct chat,
 * ended Flows and Nimbling targets are not affected.
 */
export function spawnTargetReservationDenial(
	source: RuntimeFactSource,
	input: { turnId: string | undefined; target: RuntimeSpawnTarget | undefined },
): { code: string; message: string } | undefined {
	const teammateId = readSpawnTargetTeammateId(source, input.target);
	if (!teammateId) return undefined;
	const open = readOpenFlowRuns(source);
	if (open.length === 0) return undefined;
	const callerFlowRunId = readCallerFlowRunId(source, input.turnId);
	const own = callerFlowRunId ? open.find((flowRun) => flowRun.flow_run_id === callerFlowRunId) : undefined;
	if (own) {
		const caller = readGraphTeammateSpawnCallerFacts(source, input.turnId);
		if (caller && caller.in_node > 0 && caller.teammate_in_chain > 0) {
			// The child resolver reports agent_spawn_teammate_self for either target spelling.
			if (caller.caller_teammate_id === teammateId) return undefined;
			return {
				code: TEAMMATE_SPAWN_FORBIDDEN_IN_GRAPH,
				message: `Cannot delegate to Teammate ${teammateId} because a Teammate is already in this Graph node's delegation chain. No child Agent was started. Do the work yourself or omit target to start a foreground Nimbling for a scoped subtask.`,
			};
		}
		const bound = readSnapshotBoundTeammateIds(source, own.graph_snapshot_id);
		if (bound.includes(teammateId)) return undefined;
		return {
			code: TEAMMATE_NOT_BOUND_TO_GRAPH,
			message: `Teammate ${teammateId} is not bound to this Flow's graph (${own.flow_run_id}), so a node cannot hand work to it. Nothing was started. Use a Teammate the graph binds (${bound.join(", ") || "none"}), start a Nimbling (omit target), or do the work in this node.`,
		};
	}
	// A node visit that outlived its Flow is outside any Flow now; only a chat outside the Flow reaches this point.
	for (const flowRun of open) {
		if (!readSnapshotBoundTeammateIds(source, flowRun.graph_snapshot_id).includes(teammateId)) continue;
		return {
			code: TEAMMATE_RESERVED_BY_FLOW,
			message: `Teammate ${teammateId} is taken by Flow ${flowRun.flow_run_id} (${flowRun.status}) until it ends, so it cannot take a new task. Nothing was started. Wait for the Flow to end, or Stop the Flow first, then spawn again; to do the work now, use another Teammate or start a Nimbling (omit target).`,
		};
	}
	return undefined;
}

/** Parent persistence/lineage gates stay with the spawn owner; only the repeated actor predicate is shared. */
export function spawnParentIsNimbling(actor: { actor_kind: string } | null | undefined): boolean {
	return actor?.actor_kind === "nimbling";
}

export type AINodeSendApplyTarget = {
	flow_run_id: string;
	node_run_id: string;
};

export type QueuedApplicationBlock =
	| { kind: "wait" }
	| { kind: "stale"; code: string; message: string }
	| null;

export function validateAINodeSendAdmissionTarget(
	tx: StorageReader,
	conversationId: string,
	target: AINodeSendApplyTarget | undefined,
): { ok: true } | { ok: false; code: string; message: string } {
	if (!target) return { ok: true };
	if (readConversationRoomSync(tx, conversationId).kind === "interrupting") return { ok: false, code: "interrupt_cleanup_pending", message: "The interrupted reply is still cleaning up." };
	const owner = tx.sqlite
		.prepare(`
			SELECT 1 FROM node_runs node
			WHERE node.node_run_id=? AND node.flow_run_id=?
			  AND EXISTS (
			    SELECT 1 FROM turns turn_row
			    WHERE turn_row.node_run_id=node.node_run_id
			      AND turn_row.conversation_id=?
			  )
		`)
		.get(target.node_run_id, target.flow_run_id, conversationId);
	if (!owner) {
		return {
			ok: false,
			code: "ainode_target_stale",
			message: "The named AINode NodeRun does not belong to this Conversation.",
		};
	}
	return { ok: true };
}

export function readQueuedApplicationBlock(
	tx: StorageReader,
	command: CommandRecord,
): QueuedApplicationBlock {
	if (command.target_conversation_id && readConversationRoomSync(tx, command.target_conversation_id).kind === "interrupting") return { kind: "wait" };
	if (
		command.command_type === "captain.send_message" ||
		command.command_type === "steer.retarget_as_queue" ||
		command.command_type === "ainode.send_message"
	) {
		const owner = tx.sqlite
			.prepare(`
				SELECT conversation.owner_actor_id, conversation.owner_discriminator
				FROM conversations conversation
				WHERE conversation.conversation_id=? AND conversation.closed_at IS NULL
			`)
			.get(command.target_conversation_id) as {
			owner_actor_id: string | null;
			owner_discriminator: string | null;
		} | null;
		if (!owner) {
			return {
				kind: "stale",
				code: "conversation_stale",
				message:
					"Conversation was closed or removed before queued application.",
			};
		}
		// An interrupted Turn of this named Agent waits for the user's Resume: nothing queued runs ahead of it.
		if (command.command_type === "captain.send_message" && command.captain_pending_choice === "resume_with_report") {
            try { assertCaptainReportBoundarySync(tx,command.target_conversation_id!,command.target_turn_id!,command.expected_retryable_event_seq!); }
            catch (error) { return {kind:"stale",code:"captain_pending_boundary_stale",message:error instanceof Error?error.message:String(error)}; }
        } else if (readUnresolvedRetryableTurnIdSync(tx, command.target_conversation_id as string)) return { kind: "wait" };
		// A paused AINode Turn has let go of the Teammate: chat may proceed
		// beside it; Continue brings the node Turn back once the chat settles.
		const idleStatuses =
			command.command_type === "ainode.send_message"
				? "('completed','failed','cancelled','interrupted','paused')"
				: "('completed','failed','cancelled','interrupted')";
		// The Turn queue and this message queue are one line, ordered by when the work was accepted: a task handed to the
		// Teammate (a spawned child Turn, queued the moment it was accepted) that was accepted AFTER this message does not
		// hold it back. Only such a Turn is passed: at most one other Turn of the Conversation is ever queued, and it still
		// holds the lane, so messages keep the order the queue gives them (Move included).
		const laneBusy = tx.sqlite
			.prepare(`
				SELECT 1 FROM turns turn_row
				WHERE turn_row.status NOT IN ${idleStatuses}
				  AND (
				    turn_row.conversation_id=?
				    OR (? IS NOT NULL AND turn_row.actor_id=?)
				    OR (? IS NOT NULL AND turn_row.actor_discriminator=?)
				  )
				  AND NOT (
				    turn_row.status='queued' AND turn_row.conversation_id=?
				    AND EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=turn_row.turn_id)
				    AND COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=turn_row.input_item_id), 0)
				      > COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=?), 0)
				  )
				LIMIT 1
			`)
			.get(
				command.target_conversation_id,
				owner.owner_actor_id,
				owner.owner_actor_id,
				owner.owner_discriminator,
				owner.owner_discriminator,
				command.target_conversation_id,
				command.input_item_id,
			);
		if (laneBusy) return { kind: "wait" };
		// A queued notice whose notices were meanwhile delivered by another input that counts (a notice Turn cut by a restart and
		// then resumed counts again) is not applied: the model would read them twice. Failed, not cancelled: a cancelled notice
		// counts as delivered, so the notices it carries that are still owed would never be sent again; a failed one does not, and
		// the next scan queues only those.
		const runtimeNotice = isRuntimeNoticeCommand(tx, command);
		if (
			runtimeNotice &&
			command.target_conversation_id &&
			readNoticeCommandReopenBlockSync(tx, command)
		)
			return { kind: "wait" };
		if (runtimeNotice && noticeDeliveredElsewhereInTx(tx, command.input_item_id)) {
			return {
				kind: "stale",
				code: "notice_already_delivered",
				message: "A notice this queued input carries was already delivered by another input.",
			};
		}
		if (runtimeNotice && readNoticeCommandInterruptBlockSync(tx, command)) return { kind: "wait" };
		if (runtimeNotice && readReminderCommandFlowRunBlockSync(tx, command)) return { kind: "wait" };
		return null;
	}
	if (command.command_type === "graph.run") {
		const graph = tx.sqlite
			.prepare(`
				SELECT 1 FROM graphs graph WHERE graph.graph_id=? AND (
				  ? IS NULL OR EXISTS (
				    SELECT 1 FROM graph_snapshots snapshot
				    WHERE snapshot.graph_id=graph.graph_id
				      AND snapshot.graph_snapshot_id=?
				  )
				)
			`)
			.get(
				command.target_graph_id,
				command.target_graph_snapshot_id,
				command.target_graph_snapshot_id,
			);
		if (!graph) {
			return {
				kind: "stale",
				code: "graph_stale",
				message:
					"Graph selector became permanently invalid before queued application.",
			};
		}
		const active = tx.sqlite
			.prepare(`
				SELECT 1 FROM flow_runs
				WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')
				LIMIT 1
			`)
			.get();
		return active ? { kind: "wait" } : null;
	}
	return null;
}

function noticeDeliveredElsewhereInTx(tx: StorageReader, itemId: string | null): boolean {
	if (!itemId) return false;
	return Boolean(tx.sqlite.prepare(`
		SELECT 1 FROM captain_runtime_notice_deliveries mine
		JOIN captain_runtime_notice_deliveries other ON other.notice_id = mine.notice_id AND other.item_id <> mine.item_id
		WHERE mine.item_id = @item AND ${noticeCarrierCountsSql("other.item_id")}
		UNION ALL
		SELECT 1 FROM agent_spawn_deliveries mine
		JOIN agent_spawn_deliveries other ON other.agent_spawn_id = mine.agent_spawn_id AND other.item_id <> mine.item_id
		WHERE mine.item_id = @item AND ${noticeCarrierCountsSql("other.item_id")}
		UNION ALL
		SELECT 1 FROM captain_flow_terminal_deliveries mine
		JOIN captain_flow_terminal_deliveries other ON other.terminal_event_seq = mine.terminal_event_seq AND other.item_id <> mine.item_id
		WHERE mine.item_id = @item AND ${noticeCarrierCountsSql("other.item_id")}
		LIMIT 1
	`).get({ item: itemId }));
}

/** Accepting a message is separate from applying it or starting its Turn. Session/K admission remains with the command owner. */
export function messageAdmissionRejection(tx: StorageReader, request: CommandRequest, aiNodeAdmissionTarget?: AINodeSendApplyTarget): { code: string; message: string } | undefined {
	if (request.command_type === "captain.send_message") {
		const captainConversationMatch = tx.sqlite
			.prepare(`
				SELECT 1 FROM conversations c JOIN actors a ON a.actor_id=c.owner_actor_id
				WHERE c.conversation_id=? AND c.closed_at IS NULL AND a.actor_kind='captain'
			`)
			.get(request.conversation_id);
		if (!captainConversationMatch)
			return { code: "conversation_stale", message: "Captain Conversation is missing or closed." };
		return;
	}
	if (request.command_type === "ainode.send_message") {
		const aiNode = tx.sqlite
			.prepare(`
				SELECT 1 FROM conversations c LEFT JOIN actors a ON a.actor_id=c.owner_actor_id
				WHERE c.conversation_id=? AND c.closed_at IS NULL
				  AND (a.actor_kind IN ('teammate','nimbling') OR c.owner_discriminator='actor_default_ai_node'
				    OR a.actor_kind='ordinary')
			`)
			.get(request.conversation_id);
		const actor = tx.sqlite.prepare(`SELECT actor.actor_kind FROM conversations conversation
			JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE conversation.conversation_id=?`).get(request.conversation_id) as { actor_kind: string } | undefined;
		if (!aiNode || (actor?.actor_kind === "ordinary" && !isGraphAINodeActorConversationInTx(tx, request.conversation_id)))
			return { code: "conversation_stale", message: "AINode Conversation is missing or closed." };
		const target = validateAINodeSendAdmissionTarget(
			tx,
			request.conversation_id,
			aiNodeAdmissionTarget,
		);
		if (!target.ok) {
			return { code: target.code, message: target.message };
		}
		return;
	}
}

/** Preserve Session-before-interrupt-cleanup priority immediately before the writer publishes a running Turn. */
export function assertTurnStartAdmissionInTx(tx: StorageReader, turnId: string): void {
	assertSessionExecutionAllowedInTx(tx);
	assertTurnInterruptStartAllowedInTx(tx, turnId);
}

const CLEAR_BY: Record<TeammateBusyKind, string> = {
	turn_running: "wait for that Turn to finish, or Stop it",
	turn_paused: "continue or Stop that Turn",
	turn_waiting_input: "answer the question, or Stop that Turn",
	queued_turn: "wait for that Turn to start and finish, or Stop it",
	queued_command: "wait for the message to be handled, or cancel it from the queue",
	background_shell: "wait for the process to exit, or Stop it on the Processes page",
	background_agent: "wait for that background agent to finish, or stop it with agent.stop",
	notice_owed: "wait for its result to be delivered, then Run again",
	process_unsettled: "retry Stop on Processes, or confirm after checking it ended; alternatively choose another Teammate",
	resume_pending: "click Resume on the Teammate's page for that Turn (messages to the Teammate wait behind it)",
	notice_turn_limit: "send the Teammate a new message",
};

/** A queued notice still waits for user input after reopening; an assignment cannot open its delivery gate. */
function teammateBusyClearBy(source: RuntimeFactSource, reason: TeammateBusyReason): string {
	let notice = reason.kind === "notice_owed";
	let reopenBlocked = false;
	if (reason.kind === "queued_command") {
		const command = source.sqlite.prepare("SELECT input_item_id FROM commands WHERE command_id=?")
			.get(reason.object_id) as { input_item_id: string | null } | undefined;
		notice = Boolean(command && isRuntimeNoticeCommand(source, command));
		reopenBlocked = Boolean(notice && command && readNoticeCommandReopenBlockSync(source, command));
	} else if (reason.kind === "notice_owed") {
		reopenBlocked = Boolean(
			reason.state === "agent_spawn"
				? readAgentSpawnNoticeReopenBlockSync(source, reason.object_id)
				: readRuntimeNoticeReopenBlockSync(source, reason.object_id),
		);
	}
	if (reopenBlocked)
		return "its results are delivered when the user messages this Teammate; a task from you does not deliver them. Ask the user, or use another Teammate";
	return notice ? CLEAR_BY.notice_owed : CLEAR_BY[reason.kind];
}

/** Format every blocker in the fact owner's order; never sort, discard or merge reasons. */
export function flowRunTeammateBlock(source: RuntimeFactSource, ids: readonly string[], busy: ReadonlyMap<string, readonly TeammateBusyReason[]>): FlowRunAdmissionBlock | undefined {
	const blocked = ids.filter((id) => (busy.get(id) ?? []).length > 0);
	if (blocked.length === 0) return undefined;
	const blockers: FlowRunAdmissionBlock["blockers"] = [];
	const lines: string[] = [];
	for (const teammateId of blocked) {
		for (const reason of busy.get(teammateId) as TeammateBusyReason[]) {
			const { description: ignoredDescription, ...coordinates } = reason;
			blockers.push({ teammate_id: teammateId, ...coordinates });
			lines.push(`- Teammate ${teammateId} | ${reason.kind} | ${reason.object_id} | ${reason.description} To clear it: ${teammateBusyClearBy(source, reason)}.`);
		}
	}
	const message = [
		`The Run was not started: ${blocked.length} Teammate${blocked.length === 1 ? "" : "s"} this Graph binds ${blocked.length === 1 ? "is" : "are"} not idle (${blocked.join(", ")}). No FlowRun was created.`,
		...lines,
		"Wait until they are idle or clear the listed objects, then Run again. To retry later without polling, set a reminder.",
	].join("\n");
	return { code: FLOW_TEAMMATES_BUSY_CODE, message, blockers };
}

function readCaptainFlowRunActiveFlowRun(
	source: StorageReader,
): { flowRunId: string; graphVersionId: string } | undefined {
	const [active] = listActiveFlowRunsSync(source);
	return active ? { flowRunId: active.flow_run_id, graphVersionId: active.graph_version_id } : undefined;
}

export function readCaptainFlowRunQueueBlock(
	source: StorageReader,
): { code: "session_paused" | "session_kill_in_progress" | "flow_queue_held" | "flow_queue_pending"; message: string } | undefined {
	const nothing = "nothing was started and nothing will start later.";
	if (readSessionExecutionStateSync(source).status !== "running")
		return { code: "session_paused", message: `The Session is paused, so this FlowRun was not accepted: ${nothing} Call graph.run again after the user has continued the Session.` };
	if (readSessionKillInProgressSync(source))
		return { code: "session_kill_in_progress", message: `A Session Kill is still cleaning up, so this FlowRun was not accepted: ${nothing} Call graph.run again after it has finished.` };
	const queue = readCommandQueueStateSync(source, "session:flow");
	if (queue.held)
		return { code: "flow_queue_held", message: `The Run queue is held (a Stop, a Kill or the user holds it), so this FlowRun was not accepted: ${nothing} The user has to Release the queue (or Continue) first; call graph.run again after that.` };
	if (queue.pending_count > 0)
		return { code: "flow_queue_pending", message: `Another FlowRun is already waiting in the Run queue ahead of this one, so this FlowRun was not accepted: ${nothing} Call graph.run again after that Run has started or been cancelled.` };
	return undefined;
}

export type CaptainFlowRunAdmissionBlock =
	| { code: typeof FLOW_TEAMMATES_BUSY_CODE | "session_paused" | "session_kill_in_progress" | "flow_queue_held" | "flow_queue_pending"; message: string }
	| { code: "active_flow_run_exists"; message: string; activeFlowRunId: string; activeGraphVersionId: string };

/** First-sight Captain tool admission: busy Teammates, then active Flow, then paused/K/Hold/pending. User Run queues instead. */
export function readCaptainFlowRunAdmissionBlock(
	source: StorageReader,
	snapshotId: string | undefined,
	teammateIdleRuntime: (() => TeammateIdleRuntime) | undefined,
): CaptainFlowRunAdmissionBlock | undefined {
	const busy = snapshotId ? readSnapshotFlowRunAdmissionBlock(source, snapshotId, teammateIdleRuntime) : undefined;
	if (busy) return { code: FLOW_TEAMMATES_BUSY_CODE, message: busy.message };
	const active = readCaptainFlowRunActiveFlowRun(source);
	if (active) return {
		code: "active_flow_run_exists", activeFlowRunId: active.flowRunId, activeGraphVersionId: active.graphVersionId,
		message: `Flow ${active.flowRunId} is still active, so this FlowRun was not accepted: nothing was started and nothing will start later. Call graph.run again after that Flow has ended (a reminder can wake you), or stop it first.`,
	};
	return readCaptainFlowRunQueueBlock(source);
}

/**
 * Whether a spawn may be stopped by the user from the page or by a named Agent outside any graph with agent.stop: the same reach for
 * all of them. What Captain started (any Turn of its Conversation) and what a named Teammate started outside a graph node; nothing a
 * Flow's node started, and nothing a Nimbling or an ordinary Agent started.
 */
export function stopSpawnTargetAllowed(spawn: { caller_actor_kind: string | null; caller_node_run_id: string | null }): boolean {
	return spawn.caller_actor_kind === "captain" || (spawn.caller_actor_kind === "teammate" && spawn.caller_node_run_id === null);
}
