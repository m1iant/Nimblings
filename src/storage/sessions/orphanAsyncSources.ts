import { shellBackgroundCallSql, agentSpawnBackgroundSql } from "../../core";
import { readFlowRunTerminalHandoverBlockerSync } from "../notices/captainFlowTerminalDeliveryFactOwner";
import { listOwedFlowRunTerminalNotices } from "../notices/captainFlowTerminalNoticeFactOwner";
import { readSessionKillInProgressSync } from "./sessionStopDeferral";
import type { SessionDbHandle } from "../types";

/**
 * The startup self-check of the async work (cleanup step S5a): which async sources have physically lost their owner. It only
 * reads and returns a list; the host writes it to its log. It writes no fact: a repair belongs to the owner of each fact (a lost
 * command stays "lost", a Flow is interrupted by its own path), and writing here would change the restart policy.
 *
 * It runs after the host's startup (recovery, the settlement of open calls, the startup deliveries, the Captain queue kick). Before
 * that, "not registered yet", "no timer yet" and "not told yet" are legal states, so `phase: "recovered"` judges nothing. What the
 * host's memory holds comes from the caller, as for `SessionStopHostFacts`: storage cannot see it. Each source falls in one cell:
 *  - to be taken over: recovery handed it back (`recovery.agentTurnIds`, `recovery.flowRunIds`), or its reminder is not due;
 *  - held by the host: the process is in the supervisor, the Flow scheduler runs, the reminder timer is armed, the child Turn is admitted;
 *  - an ending still owed: it has its end fact and its notice is not counted yet (the delivery path handles it, a Pause, a Queue Hold,
 *    a Stop summary or a Kill under way included);
 *  - read, suppressed or used up: its delivery still counts, or three were made;
 *  - physically lost: none of the above. Only this is listed.
 * A command or a child Turn made at or after `hostStartedAtMs` is this host's own and is never a leftover of an older one.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

type OrphanAsyncSourceKind = "background_command" | "background_agent_turn" | "flow_run" | "reminder" | "flow_end_notice";

export type OrphanAsyncSource = {
	kind: OrphanAsyncSourceKind;
	/** The process_ref, the child Turn id, the flow_run_id, the reminder_id or the flow_run_id of the end. */
	id: string;
	/** One English sentence for the log. */
	reason: string;
};

export type OrphanAsyncHostFacts = {
	/** `recovered`: the recovery transaction committed but the startup deliveries did not finish (judges nothing); `settled`: they did, and the Captain queue was kicked. */
	phase: "recovered" | "settled";
	/** What startup recovery handed back to this host. */
	recovery: { agentTurnIds: readonly string[]; flowRunIds: readonly string[] };
	/** Every process_ref the host's supervisor still holds. */
	heldProcessRefs: ReadonlySet<string>;
	/** The Flow scheduler (the background drainer) is running. */
	flowSchedulerRunning: boolean;
	/** The Agent runtime holds this child Turn: its admission is registered or a drain of it is active. */
	holdsChildTurn(turnId: string): boolean;
	/** The one reminder timer is armed. */
	reminderTimerArmed: boolean;
	/** When this host started (epoch ms). Left out, every open source counts as an older host's. */
	hostStartedAtMs?: number;
};

export function listOrphanAsyncSources(source: Source, host: OrphanAsyncHostFacts): OrphanAsyncSource[] {
	if (host.phase !== "settled") return [];
	return [
		...lostBackgroundCommands(source, host),
		...lostBackgroundAgentTurns(source, host),
		...unscheduledFlowRuns(source, host),
		...unarmedReminders(source, host),
		...unexplainedFlowRunEnds(source),
	];
}

/** Whether a row created at `createdAt` belongs to an older host than the one that asks. */
function olderThanHost(createdAt: string, host: OrphanAsyncHostFacts): boolean {
	if (host.hostStartedAtMs === undefined) return true;
	const at = Date.parse(createdAt);
	return !Number.isFinite(at) || at < host.hostStartedAtMs;
}

/** A background command with no end fact (the operation is still starting or running) whose process the host does not hold. */
function lostBackgroundCommands(source: Source, host: OrphanAsyncHostFacts): OrphanAsyncSource[] {
	const rows = source.sqlite.prepare(`
		SELECT process.process_ref, operation.created_at
		FROM shell_processes process
		JOIN operations operation ON operation.operation_id = process.process_ref
		JOIN tool_invocations origin_tool ON origin_tool.tool_invocation_id = process.origin_tool_invocation_id
		LEFT JOIN conversation_items origin_call ON origin_call.item_id = origin_tool.source_tool_call_item_id
		WHERE operation.operation_status IN ('starting', 'running') AND ${shellBackgroundCallSql("origin_call", "origin_tool")}
		ORDER BY process.process_ref
	`).all() as Array<{ process_ref: string; created_at: string }>;
	return rows
		.filter((row) => !host.heldProcessRefs.has(row.process_ref) && olderThanHost(row.created_at, host))
		.map((row) => ({
			kind: "background_command" as const,
			id: row.process_ref,
			reason: `Background command ${row.process_ref} has no end fact and this host's supervisor does not hold its process.`,
		}));
}

/** A background Nimbling Turn (notify) still queued or running that nobody admitted and recovery did not hand back. */
function lostBackgroundAgentTurns(source: Source, host: OrphanAsyncHostFacts): OrphanAsyncSource[] {
	const handedBack = new Set(host.recovery.agentTurnIds);
	const rows = source.sqlite.prepare(`
		SELECT child.turn_id, child.created_at
		FROM agent_spawns spawn
		JOIN turns child ON child.turn_id = spawn.child_turn_id
		WHERE ${agentSpawnBackgroundSql("spawn")} AND child.status IN ('queued', 'running')
		ORDER BY child.turn_id
	`).all() as Array<{ turn_id: string; created_at: string }>;
	return rows
		.filter((row) => !handedBack.has(row.turn_id) && !host.holdsChildTurn(row.turn_id) && olderThanHost(row.created_at, host))
		.map((row) => ({
			kind: "background_agent_turn" as const,
			id: row.turn_id,
			reason: `Background Agent Turn ${row.turn_id} is still open, no Agent runtime holds it and startup recovery did not hand it back.`,
		}));
}

/** A Flow the scheduler would run on its own (queued, running, waiting for an Agent) while no scheduler runs and recovery did not hand it back. */
function unscheduledFlowRuns(source: Source, host: OrphanAsyncHostFacts): OrphanAsyncSource[] {
	if (host.flowSchedulerRunning) return [];
	const handedBack = new Set(host.recovery.flowRunIds);
	const rows = source.sqlite.prepare(`
		SELECT flow_run_id FROM flow_runs WHERE status IN ('queued', 'running', 'waiting_agent') ORDER BY flow_run_id
	`).all() as Array<{ flow_run_id: string }>;
	return rows
		.filter((row) => !handedBack.has(row.flow_run_id))
		.map((row) => ({
			kind: "flow_run" as const,
			id: row.flow_run_id,
			reason: `Flow ${row.flow_run_id} is open, the Flow scheduler does not run and startup recovery did not hand it back.`,
		}));
}

/**
 * Reminders with no outcome while the timer is not armed. A Kill under way fences the timer on purpose (its cleanup removes the
 * reminders), so nothing is listed then. An armed timer fires a due reminder itself.
 */
function unarmedReminders(source: Source, host: OrphanAsyncHostFacts): OrphanAsyncSource[] {
	if (host.reminderTimerArmed || readSessionKillInProgressSync(source)) return [];
	const rows = source.sqlite.prepare(`
		SELECT reminder.reminder_id, reminder.due_at FROM reminders reminder
		WHERE reminder.outcome IS NULL
		ORDER BY reminder.due_at, reminder.reminder_id
	`).all() as Array<{ reminder_id: string; due_at: string }>;
	return rows.map((row) => ({
		kind: "reminder" as const,
		id: row.reminder_id,
		reason: `Reminder ${row.reminder_id} (due ${row.due_at}) has no outcome and the reminder timer is not armed.`,
	}));
}

/**
 * A Flow end that Captain is owed (no counted delivery, fewer than three made) with no reason in the facts why it was not handed
 * over: no waiting graph.run, no running Captain Turn, no Stop summary ahead of it, no Kill under way, a Captain that exists. A Pause or
 * a Queue Hold does not hold it back: the end was queued as a Captain input and its delivery row exists.
 */
function unexplainedFlowRunEnds(source: Source): OrphanAsyncSource[] {
	return listOwedFlowRunTerminalNotices(source)
		.filter((owed) => readFlowRunTerminalHandoverBlockerSync(source, owed.flow_run_id) === undefined)
		.map((owed) => ({
			kind: "flow_end_notice" as const,
			id: owed.flow_run_id,
			reason: `The end of Flow ${owed.flow_run_id} (${owed.flow_status}) is owed to Captain, nothing holds it back and no delivery was made.`,
		}));
}
