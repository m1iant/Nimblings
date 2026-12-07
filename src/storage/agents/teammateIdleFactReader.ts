import { shellBackgroundCallSql, agentSpawnBackgroundSql, type TeammateRunBlocker } from "../../core";
import { readNoticeCommandInterruptBlockSync, readNoticeSourceInterruptBlockSync, readRuntimeNoticeInterruptBlockSync } from "../conversations/conversationInterruptNoticePolicy";
import { readReminderCommandFlowRunBlockSync, readReminderNoticeFlowRunBlockSync } from "../notices/reminderFlowPolicy";
import { agentNoticeReportedSql } from "./agentSpawnNoticeRule";
import { TEAMMATE_NOTICE_TURN_LIMIT, readTeammateNoticeTurnBudgetSync } from "./teammateNoticeTurnBudget";
import { AGENT_SPAWN_DELIVERIES, noticeOwedSql, RUNTIME_NOTICE_DELIVERIES } from "../notices/noticeDeliveryOwedSql";
import { noticeCallerSql, shellNoticeIdSql, shellNoticeSourceSql, reminderNoticeIdSql } from "../notices/runtimeNoticeSources";
import { KILL_IN_PROGRESS_SQL } from "../sessions/sessionStopDeferral";
import { reminderStopHeldSql, shellEndReportedSql, shellHeldSql, spawnHeldSql } from "../notices/noticeHandoverRules";
import { shellStopFenceSql } from "../operations/shellStopFence";
import type { SessionDbHandle } from "../types";

/**
 * Read-only "is this Teammate idle" facts.
 *
 * A Session Teammate is idle when nothing it started or was given is still open: no Turn that is
 * running, waiting or paused, no accepted input that has not become a Turn yet, no background Shell command or
 * background agent round it launched that is still going, no ended one whose ordinary notice has not been handled, and
 * no stopped process the host still holds. Restart-loss and host-close notices inform the caller without reserving the Teammate.
 * This reader lists EVERY busy thing (it never stops at the first),
 * each with the id one can use to look at it or stop it. It writes nothing, so a caller that is inside its own
 * write transaction reads exactly the state that transaction will commit on.
 *
 * Only Session Teammates are asked about. An anonymous Teammate (an ordinary Actor) and a Nimbling have no
 * Teammate id; what a Nimbling does is counted against the Teammate that launched it (a background agent round).
 *
 * Whether the host still holds a process (stop_failed) lives only in the host's memory, so the caller passes it in.
 * Notices held by a Session Stop/Kill or a direct Interrupt are not busy work; the source's actual live work still is.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

export type TeammateBusyKind =
	| "turn_running"
	| "turn_paused"
	| "turn_waiting_input"
	| "queued_turn"
	| "queued_command"
	| "background_shell"
	| "background_agent"
	| "notice_owed"
	| "process_unsettled"
	/**
	 * A direct chat Turn of the Teammate that a restart cut off waits for the user's Resume (object: that Turn). The Teammate takes no
	 * new work, a Run included, until the Resume's Turn has ended: a message to it queues behind the Resume.
	 */
	| "resume_pending"
	/**
	 * A Teammate that has used up its automatic notice Turns keeps owing its notices: its conversation is the
	 * object. It appears next to the notice_owed reasons it holds back, and goes with the next real input to the Teammate.
	 */
	| "notice_turn_limit";

export type TeammateBusyReason = Omit<TeammateRunBlocker, "teammate_id"> & {
	kind: TeammateBusyKind;
	/** The thing that keeps the Teammate busy: a turn_id, command_id, process_ref, agent_spawn_id or notice_id. */
	object_id: string;
	/** One English sentence naming the thing and its state, with the ids needed to look at or stop it. */
	description: string;
	/** The Turn's status, stop_failed or the kind of notice source, where there is one. */
	state?: string;
};

/** What only the host's memory knows. */
export type TeammateIdleRuntime = {
	/** Every process_ref the host still holds (its supervisor still has the process). */
	heldProcessRefs: ReadonlySet<string>;
};

const TERMINAL = "('completed','failed','cancelled','interrupted')";
const KIND_ORDER: readonly TeammateBusyKind[] = [
	"turn_running", "turn_paused", "turn_waiting_input", "queued_turn", "queued_command",
	"background_shell", "background_agent", "notice_owed", "process_unsettled", "resume_pending", "notice_turn_limit",
];

/** A Turn the Teammate runs: its own Actor's, or one that executes as it inside a node. */
const OWNED_TURN = "(turn.actor_id = @actor OR turn.execution_teammate_id = @teammate)";

/** The Turn that made a tool call, for a tool_invocations row named `tool`. */
const CALLER_JOIN = `
	JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns turn ON turn.turn_id=call.turn_id`;

/**
 * The Turn that started a Shell command: the one whose model call asked for it, or the one a direct invocation ran in
 * (a node's own Shell node has neither and belongs to no Teammate Turn).
 */
const SHELL_CALLER_JOIN = `
	LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns turn ON turn.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)`;

/** The command was asked to run as a background Shell, as the call recorded it. */
const ASYNC_MODE = shellBackgroundCallSql("call_item", "tool");

/** An ending the runtime caused as a side effect of stopping something larger is never reported (as in captainRuntimeNoticeFactOwner). */
const SHELL_NOTICE_REPORTED = shellEndReportedSql("process");

/** A round stopped together with its failed, stopped or interrupted caller has nothing to report (as in agent-spawn-delivery-fact-owner). */
const AGENT_NOTICE_REPORTED = agentNoticeReportedSql("child");

/**
 * The busy reasons of each given Teammate; a Teammate with none is idle and is not in the result.
 * The reasons of one Teammate are ordered by kind, then by object id.
 */
export function readTeammateBusyReasonsSync(
	source: Source,
	teammateIds: readonly string[],
	runtime: TeammateIdleRuntime,
): Map<string, TeammateBusyReason[]> {
	const result = new Map<string, TeammateBusyReason[]>();
	for (const teammateId of new Set(teammateIds)) {
		const reasons = readOne(source, teammateId, runtime);
		if (reasons.length > 0) result.set(teammateId, reasons);
	}
	return result;
}

function readOne(source: Source, teammateId: string, runtime: TeammateIdleRuntime): TeammateBusyReason[] {
	const actor = source.sqlite.prepare("SELECT actor_id FROM actors WHERE actor_kind='teammate' AND teammate_id=?")
		.get(teammateId) as { actor_id: string } | null;
	const params = { actor: actor?.actor_id ?? null, teammate: teammateId };
	const owed = [...readOwedAgentNotices(source, params), ...readOwedShellNotices(source, params), ...readOwedReminderNotices(source, params)];
	const reasons: TeammateBusyReason[] = [
		...readTurns(source, params),
		...readQueuedCommands(source, params),
		...readAsyncShells(source, params),
		...readAsyncAgents(source, params),
		...owed,
		...readNoticeTurnLimits(source, owed),
		...readUnsettledProcesses(source, params, runtime),
		...readResumePending(source, params),
	];
	return reasons.sort((a, b) =>
		KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (a.object_id < b.object_id ? -1 : a.object_id > b.object_id ? 1 : 0));
}

type Params = { actor: string | null; teammate: string };

function readTurns(source: Source, params: Params): TeammateBusyReason[] {
	const rows = source.sqlite.prepare(`
		SELECT turn.turn_id, turn.status, turn.conversation_id FROM turns turn
		WHERE ${OWNED_TURN} AND turn.status NOT IN ${TERMINAL}
		ORDER BY turn.created_at, turn.turn_ordinal, turn.turn_id
	`).all(params) as Array<{ turn_id: string; status: string; conversation_id: string }>;
	return rows.map((row) => {
		const where = `Turn ${row.turn_id} (conversation ${row.conversation_id})`;
		switch (row.status) {
			case "queued":
				return { kind: "queued_turn", object_id: row.turn_id, turn_id: row.turn_id, conversation_id: row.conversation_id, state: row.status, description: `${where} was accepted and is queued, not started yet.` };
			case "paused":
				return { kind: "turn_paused", object_id: row.turn_id, turn_id: row.turn_id, conversation_id: row.conversation_id, state: row.status, description: `${where} is paused.` };
			case "waiting_input":
				return { kind: "turn_waiting_input", object_id: row.turn_id, turn_id: row.turn_id, conversation_id: row.conversation_id, state: row.status, description: `${where} is waiting for an answer to its question.` };
			default:
				return { kind: "turn_running", object_id: row.turn_id, turn_id: row.turn_id, conversation_id: row.conversation_id, state: row.status, description: `${where} is ${describeRunning(row.status)}.` };
		}
	});
}

/** Interrupted direct chat Turns of this Teammate that are marked retryable and have not been retried (a Resume is waiting). */
function readResumePending(source: Source, params: Params): TeammateBusyReason[] {
	if (!params.actor) return [];
	const rows = source.sqlite.prepare(`
		SELECT retryable.subject_id AS turn_id, interrupted.conversation_id
		FROM events retryable JOIN turns interrupted ON interrupted.turn_id = retryable.subject_id
		JOIN conversations conversation ON conversation.conversation_id = interrupted.conversation_id AND conversation.owner_actor_id = @actor
		WHERE retryable.event_type = 'turn.interrupted_retryable' AND retryable.subject_kind = 'turn' AND interrupted.status = 'interrupted'
		  AND NOT EXISTS (
		    SELECT 1 FROM events retried
		    WHERE retried.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned') AND retried.subject_kind = 'turn'
		      AND retried.subject_id = retryable.subject_id AND retried.caused_by_event_seq = retryable.event_seq
		  )
		ORDER BY retryable.subject_id
	`).all({ actor: params.actor }) as Array<{ turn_id: string; conversation_id: string }>;
	return rows.map((row) => ({
		kind: "resume_pending",
		object_id: row.turn_id, turn_id: row.turn_id, conversation_id: row.conversation_id,
		state: "interrupted",
		description: `Turn ${row.turn_id} (conversation ${row.conversation_id}) was cut off by a restart and waits for the user's Resume on the Teammate's page (POST /agent-turns/${row.turn_id}/resume).`,
	}));
}

function describeRunning(status: string): string {
	if (status === "pausing") return "pausing";
	if (status === "waiting_agent") return "running and waiting for an agent";
	if (status === "waiting_tool") return "running and waiting for a tool";
	return "running";
}

/** Accepted messages in the Teammate's own queue that no Turn has been made from yet. */
function readQueuedCommands(source: Source, params: Params): TeammateBusyReason[] {
	if (!params.actor) return [];
	const rows = source.sqlite.prepare(`
		SELECT command.command_id, command.command_type, command.input_item_id, command.queue_scope, conversation.conversation_id FROM commands command
		JOIN conversations conversation ON conversation.owner_actor_id=@actor
		WHERE command.queue_scope = 'conversation:' || conversation.conversation_id
		  AND command.status='queued' AND command.command_type IN ('ainode.send_message','steer.retarget_as_queue')
		ORDER BY command.queue_seq, command.command_id
	`).all({ actor: params.actor }) as Array<{ command_id: string; command_type: string; input_item_id: string | null; queue_scope: string; conversation_id: string }>;
	return rows.filter(row => !readNoticeCommandInterruptBlockSync(source, row) && !readReminderCommandFlowRunBlockSync(source, row)).map((row) => ({
		kind: "queued_command",
		object_id: row.command_id,
		conversation_id: row.conversation_id, queue_scope: row.queue_scope,
		state: row.command_type,
		description: `Command ${row.command_id} (${row.command_type}) is accepted and queued; no Turn has been made from it yet.`,
	}));
}

function readAsyncShells(source: Source, params: Params): TeammateBusyReason[] {
	const rows = source.sqlite.prepare(`
		SELECT process.process_ref, tool.tool_invocation_id, operation.operation_status
		FROM shell_processes process
		JOIN operations operation ON operation.operation_id=process.process_ref
		JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		${SHELL_CALLER_JOIN}
		WHERE ${OWNED_TURN} AND operation.operation_status IN ('starting','running') AND ${ASYNC_MODE}
		ORDER BY process.process_ref
	`).all(params) as Array<{ process_ref: string; tool_invocation_id: string; operation_status: string }>;
	return rows.map((row) => ({
		kind: "background_shell",
		object_id: row.process_ref, operation_id: row.tool_invocation_id,
		state: row.operation_status,
		description: `Background shell process ${row.process_ref} (started by call ${row.tool_invocation_id}) is still ${row.operation_status}.`,
	}));
}

/** A notify-mode agent.spawn round of this Teammate whose child Turn has not ended. */
function readAsyncAgents(source: Source, params: Params): TeammateBusyReason[] {
	const rows = source.sqlite.prepare(`
		SELECT spawn.agent_spawn_id, child.turn_id AS child_turn_id, child.status AS child_status, child_actor.actor_kind AS child_actor_kind
		FROM agent_spawns spawn
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		${CALLER_JOIN}
		JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN actors child_actor ON child_actor.actor_id=child.actor_id
		WHERE ${OWNED_TURN} AND ${agentSpawnBackgroundSql("spawn")} AND child.status NOT IN ${TERMINAL}
		ORDER BY spawn.agent_spawn_id
	`).all(params) as Array<{ agent_spawn_id: string; child_turn_id: string; child_status: string; child_actor_kind: string }>;
	return rows.map((row) => ({
		kind: "background_agent",
		object_id: row.agent_spawn_id,
		state: row.child_status,
		description: `Background ${row.child_actor_kind === "nimbling" ? "Nimbling" : "agent"} round ${row.agent_spawn_id} (child Turn ${row.child_turn_id}) is still ${row.child_status}.`,
	}));
}

/** A notice that is owed, with the conversation it will be queued in. */
type OwedNotice = TeammateBusyReason & { conversation_id: string };

/** A Teammate that has used its notice Turns holds back every notice it is owed: one reason per conversation, naming the count. */
function readNoticeTurnLimits(source: Source, owed: readonly OwedNotice[]): TeammateBusyReason[] {
	const reasons: TeammateBusyReason[] = [];
	for (const conversationId of [...new Set(owed.map((notice) => notice.conversation_id))].sort()) {
		const budget = readTeammateNoticeTurnBudgetSync(source, conversationId);
		if (!budget.reached) continue;
		reasons.push({
			kind: "notice_turn_limit",
			object_id: conversationId, conversation_id: conversationId, notice_budget: {used:budget.used,limit:budget.limit},
			state: `${budget.used}/${budget.limit}`,
			description: `Conversation ${conversationId} has used its ${TEAMMATE_NOTICE_TURN_LIMIT} notice Turns since the last message to the Teammate, so the ${owed.filter((notice) => notice.conversation_id === conversationId).length} notice(s) it is owed wait for the next message.`,
		});
	}
	return reasons;
}

/**
 * An ended background round whose result has not been delivered to this Teammate (no delivery still counts, fewer than three made). A
 * Conversation a Session-wide Stop or Kill holds back until its next real input does not owe anything yet, and nothing is owed while a
 * Kill is cleaning up, since no notice Turn is queued then (both in session-stop-deferral.ts; the writers use the same conditions).
 * A child interrupted by startup recovery still owes its notice, but that debt does not reserve the Teammate.
 */
function readOwedAgentNotices(source: Source, params: Params): OwedNotice[] {
	const rows = source.sqlite.prepare(`
		SELECT spawn.agent_spawn_id, child.turn_id AS child_turn_id, child.status AS child_status, started.event_seq AS established_event_seq, turn.conversation_id
		FROM agent_spawns spawn
		JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		${CALLER_JOIN}
		JOIN turns child ON child.turn_id=spawn.child_turn_id
		WHERE ${OWNED_TURN} AND ${agentSpawnBackgroundSql("spawn")} AND child.status IN ${TERMINAL}
		  AND NOT EXISTS (SELECT 1 FROM events ended WHERE ended.subject_kind='turn' AND ended.subject_id=child.turn_id
		    AND ended.event_type='turn.terminal' AND json_extract(ended.payload_json,'$.status')='interrupted'
		    AND json_extract(ended.payload_json,'$.stopped_by.kind')='system'
		    AND json_extract(ended.payload_json,'$.stopped_by.reason')='host_restart')
		  AND ${noticeOwedSql(AGENT_SPAWN_DELIVERIES, "spawn.agent_spawn_id")}
		  AND ${AGENT_NOTICE_REPORTED}
		  AND NOT ${spawnHeldSql("turn", "child")}
		  AND NOT ${KILL_IN_PROGRESS_SQL}
		ORDER BY spawn.agent_spawn_id
	`).all(params) as Array<{ agent_spawn_id: string; child_turn_id: string; child_status: string; established_event_seq: number; conversation_id: string }>;
	return rows.filter(row => !readNoticeSourceInterruptBlockSync(source, { kind: "spawn", source_id: row.agent_spawn_id,
		conversation_id: row.conversation_id, established_event_seq: row.established_event_seq })).map((row) => ({
		conversation_id: row.conversation_id,
		kind: "notice_owed",
		object_id: row.agent_spawn_id,
		state: "agent_spawn",
		description: `Background agent round ${row.agent_spawn_id} ended (${row.child_status}) and its result has not been delivered yet.`,
	}));
}

/** Ordinary undelivered Shell results reserve the Teammate; recovery loss and host-close notices only inform it. */
function readOwedShellNotices(source: Source, params: Params): OwedNotice[] {
	const rows = source.sqlite.prepare(`
		SELECT ${shellNoticeIdSql("tool")} AS notice_id, process.process_ref, turn.conversation_id
		FROM tool_invocations tool
		${CALLER_JOIN}
		JOIN actors turn_actor ON turn_actor.actor_id=turn.actor_id
		JOIN shell_processes process ON process.origin_tool_invocation_id=tool.tool_invocation_id
		JOIN operations operation ON operation.operation_id=process.process_ref
		WHERE ${OWNED_TURN} AND ${shellNoticeSourceSql({ tool: "tool", callItem: "call_item", callerTurn: "turn", callerActor: "turn_actor" })}
		  AND operation.operation_status IN ('finished','crashed')
		  AND COALESCE(json_extract(process.diagnostics_json,'$.code'),'') <> 'process_loss_unknown'
		  AND COALESCE(json_extract(process.diagnostics_json,'$.cleanup_reason'),'') <> 'session_close'
		  AND ${noticeOwedSql(RUNTIME_NOTICE_DELIVERIES, shellNoticeIdSql("tool"))}
		  AND ${SHELL_NOTICE_REPORTED}
		  AND NOT ${shellHeldSql("turn", "operation")}
		  AND NOT ${KILL_IN_PROGRESS_SQL}
		ORDER BY notice_id
	`).all(params) as Array<{ notice_id: string; process_ref: string; conversation_id: string }>;
	return rows.filter(row => !readRuntimeNoticeInterruptBlockSync(source, row.notice_id)).map((row) => ({
		conversation_id: row.conversation_id,
		kind: "notice_owed",
		object_id: row.notice_id,
		state: "shell_exit",
		description: `Background shell process ${row.process_ref} ended and its exit notice ${row.notice_id} has not been delivered yet.`,
	}));
}

/**
 * A reminder (reminder) of this Teammate that came due and whose notice has not been delivered (the same rule). One that has not come
 * due is not busy work: it is what brings the Teammate back to try again later.
 * Reopen's delivery gate still reserves the Teammate until its user opens the conversation.
 */
function readOwedReminderNotices(source: Source, params: Params): OwedNotice[] {
	const rows = source.sqlite.prepare(`
		SELECT ${reminderNoticeIdSql("reminder")} AS notice_id, reminder.reminder_id, turn.conversation_id
		FROM reminders reminder
		JOIN tool_invocations tool ON tool.tool_invocation_id=reminder.reminder_id
		${CALLER_JOIN}
		JOIN actors turn_actor ON turn_actor.actor_id=turn.actor_id
		WHERE reminder.outcome='fired' AND ${OWNED_TURN} AND ${noticeCallerSql("turn", "turn_actor")} AND ${noticeOwedSql(RUNTIME_NOTICE_DELIVERIES, reminderNoticeIdSql("reminder"))}
		  AND NOT ${reminderStopHeldSql("turn", "reminder")}
		  AND NOT ${KILL_IN_PROGRESS_SQL}
		ORDER BY notice_id
	`).all(params) as Array<{ notice_id: string; reminder_id: string; conversation_id: string }>;
	return rows.filter(row => !readRuntimeNoticeInterruptBlockSync(source, row.notice_id) && !readReminderNoticeFlowRunBlockSync(source, row.notice_id)).map((row) => ({
		conversation_id: row.conversation_id,
		kind: "notice_owed",
		object_id: row.notice_id,
		state: "reminder",
		description: `Reminder ${row.reminder_id} came due and its notice ${row.notice_id} has not been delivered yet.`,
	}));
}

/**
 * Only a Stop-fenced process this host still holds reserves the Teammate. A process lost across a restart remains
 * unknown on Processes but does not need a person's acknowledgement before the Teammate can work again.
 */
function readUnsettledProcesses(source: Source, params: Params, runtime: TeammateIdleRuntime): TeammateBusyReason[] {
	const rows = source.sqlite.prepare(`
		SELECT process.process_ref, process.origin_tool_invocation_id
		FROM shell_processes process
		JOIN operations operation ON operation.operation_id=process.process_ref
		JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		${SHELL_CALLER_JOIN}
		WHERE ${OWNED_TURN} AND operation.operation_status IN ('finished','crashed')
		  AND ${shellStopFenceSql("process")}
		  AND NOT EXISTS (SELECT 1 FROM events confirmed WHERE confirmed.operation_id=process.process_ref AND confirmed.event_type='shell_process.end_confirmed')
		ORDER BY process.process_ref
	`).all(params) as Array<{ process_ref: string; origin_tool_invocation_id: string }>;
	const reasons: TeammateBusyReason[] = [];
	for (const row of rows) {
		if (!runtime.heldProcessRefs.has(row.process_ref)) continue;
		reasons.push({
			kind: "process_unsettled",
			object_id: row.process_ref, operation_id: row.origin_tool_invocation_id,
			state: "stop_failed",
			description: `Shell process ${row.process_ref} was asked to stop but the host still holds it (stop_failed).`,
		});
	}
	return reasons;
}
