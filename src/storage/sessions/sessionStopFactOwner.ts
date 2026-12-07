import { shellBackgroundCallSql, agentSpawnBackgroundSql, type JsonValue } from "../../core";
import { notifyCommandProgress } from "../commands/commandProgressSignal";
import { readCommandQueueStateSync, readQueueScopeOwnerSync } from "../commands/commandQueueState";
import { applyFlowRunStop, cancelQueuedCommandInTx } from "../commands/commandStore";
import { realInputTurnSql } from "../conversations/conversationInputBudget";
import { isRuntimeNoticeCommand } from "../notices/noticeCommandFacts";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import { settleManagedShellInTx } from "../operations/executionArtifactFactOwner";
import { stopExactTurnInTx } from "./executionScopeStop";
import { readHeldBackAgentSpawnNoticeConversationsSync } from "../agents/agentSpawnDeliveryFactOwner";
import { describeBackgroundRoundsOfAction } from "./sessionStopBackgroundTurns";
import { holdQueueInTx } from "../commands/queueManagementFactOwner";
import { readHeldBackRuntimeNoticeConversationsSync } from "../notices/captainRuntimeNoticeFactOwner";
import { countHeldBackFlowRunTerminalsSync } from "../notices/captainFlowTerminalDeliveryFactOwner";
import { readSessionExecutionStateSync } from "./sessionExecutionControl";
import { isConversationDeferredSync, pendingStopSummaryActionIdsSync, readSessionKillInProgressSync } from "./sessionStopDeferral";
import { noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";
import { noticeDeliveriesExhausted } from "../notices/noticeDeliveryOwedSql";
import { shellStopFenceSql } from "../operations/shellStopFence";
import type { TurnStoppedBy } from "../conversations/turnTerminalDiagnostics";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { newStorageId, nowIso, sha256Hex, stableJson } from "../utils";

/**
 * The Session-wide Stop and Kill: the storage transaction, the facts it
 * writes and the reads of them. No route, no process killing, no page: the transaction only records and fences, and says exactly
 * what the later physical cleanup (step 5) and the page (step 6) are to do.
 *
 *  - Stop ends every Agent's current Turn (a background Nimbling's too) and every Flow. It does not stop a background command that
 *    no Flow owns, and it does not remove a reminder.
 *  - Kill does the same and also fences every background command, plans the removal of every reminder and cancels the recovery of
 *    an interrupted Flow.
 * Both are one IMMEDIATE transaction, in this order: look the client command id up; refuse while a Kill is under way; plan the
 * scope (the one function the confirmation box also reads); end the Flows, then the Turns; Kill fences the background commands;
 * cancel the notice commands queued and not started in the receiving Conversations (the summary tells their content); hold each
 * queue with a person's input waiting; then write the action, its receivers and, for a Stop, its completion step. A Kill is left
 * `recorded`: its cleanup writes the steps and finally the completion step, which ends the Kill's hold on new starts.
 *
 * Reminders: a Kill's first transaction only fences the timer (a Kill under way stops recordDueRemindersFiredSync from firing), the
 * reminders named in its scope are removed by the cleanup phase (`cancelSessionKillRemindersInTx`), each outcome written once by
 * `UPDATE ... WHERE outcome IS NULL`, whose changed-row count decides a reminder that comes due at the same time.
 *
 * The Session's pause is never touched: nothing here goes through the `session:execution-control` queue.
 */

type Source = StorageTransaction;

export { isConversationDeferredSync, pendingStopSummaryActionIdsSync, readSessionKillInProgressSync };

export type SessionStopKind = "stop" | "kill";
type SessionStopRequester = { kind: "user" };
export type SessionStopRequest = { kind: SessionStopKind; client_command_id: string; requested_by: SessionStopRequester; now?: string; host?: SessionStopHostFacts };

const TERMINAL = "('completed','failed','cancelled','interrupted')";
const TERMINAL_FLOW = "('succeeded','failed','cancelled','interrupted')";

// ---------------------------------------------------------------------------------------------------------------------------------
// The scope plan: one function for the confirmation box and for the transaction.
// ---------------------------------------------------------------------------------------------------------------------------------

type PlannedTurn = {
	turn_id: string;
	conversation_id: string;
	status: string;
	/** Whose Turn: Captain, a named Teammate, a Nimbling, a graph node's Turn, or something else. */
	role: "captain" | "teammate" | "nimbling" | "node" | "other";
	/** A notify round: a Nimbling or Teammate working in the background for a caller. */
	background: boolean;
};

type FoldedNoticeCommand = {
	command_id: string;
	queue_scope: string;
	conversation_id: string;
	kind: "runtime_notice" | "agent_spawn_result" | "flow_terminal";
	/** The notice id, the agent spawn id or the Flow run id. One command may carry several. */
	source_id: string;
};

type PlannedHold = { queue_scope: string; queued_count: number };

type SessionStopScopePlan = {
	kind: SessionStopKind;
	/** Every open Turn the action ends, the ones below another Turn and a Flow's node Turns included. */
	turns: PlannedTurn[];
	/** Flows that are not over: they are cancelled. */
	flow_run_ids: string[];
	/** Interrupted Flows that could still be recovered: their eligibility is cancelled, their end stays as it was. */
	recovery_flow_run_ids: string[];
	/** Kill: every background or foreground command that is still alive, to be fenced and then stopped for real. */
	process_refs: string[];
	/** Kill: every reminder without an outcome. */
	reminder_ids: string[];
	/** Queues with a person's input waiting that no hold covers yet: each gets a hold. */
	held_queues: PlannedHold[];
	/** Notice commands queued but not started in a receiving Conversation: cancelled, their content goes into the summary. */
	folded_notice_commands: FoldedNoticeCommand[];
	/** The Conversations whose notices wait for their next real input. */
	receivers: string[];
	/** What a Stop leaves alone (a Kill leaves nothing). */
	retained: { background_shells: number; reminders: number };
	counts: {
		turns: number;
		captain_turns: number;
		teammate_turns: number;
		nimbling_turns: number;
		flows: number;
		recovery_flows: number;
		processes: number;
		reminders: number;
		held_queues: number;
		queued_inputs: number;
		folded_notices: number;
	};
};

type TurnRow = { turn_id: string; conversation_id: string; status: string; node_run_id: string | null; actor_kind: string | null; background: number };

/** What the action would do now; read only. The confirmation box and the transaction both call it. */
export type SessionStopHostFacts = {
	/** The commands this host's memory still holds; only the host knows them. A restart empties it, and an unknown command is never signalled. */
	heldProcessRefs: ReadonlySet<string>;
	/** When this host started (ms): a failure recorded before it belongs to an older host, which this one cannot speak for. */
	hostStartedAtMs?: number;
};

export function planSessionStopScopeSync(source: StorageReader, kind: SessionStopKind, host?: SessionStopHostFacts): SessionStopScopePlan {
	const turnRows = source.sqlite.prepare(`
		SELECT turn.turn_id, turn.conversation_id, turn.status, turn.node_run_id, actor.actor_kind,
		       EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id = turn.turn_id AND ${agentSpawnBackgroundSql("spawn")}) AS background
		FROM turns turn LEFT JOIN actors actor ON actor.actor_id = turn.actor_id
		WHERE turn.status NOT IN ${TERMINAL}
		ORDER BY turn.created_at, turn.turn_id
	`).all() as TurnRow[];
	const turns: PlannedTurn[] = turnRows.map((row) => ({
		turn_id: row.turn_id,
		conversation_id: row.conversation_id,
		status: row.status,
		role: row.node_run_id !== null ? "node"
			: row.actor_kind === "captain" ? "captain"
				: row.actor_kind === "teammate" ? "teammate"
					: row.actor_kind === "nimbling" ? "nimbling" : "other",
		background: row.background === 1,
	}));
	const flowRunIds = (source.sqlite.prepare(`SELECT flow_run_id FROM flow_runs WHERE status NOT IN ${TERMINAL_FLOW} ORDER BY created_at, flow_run_id`).all() as Array<{ flow_run_id: string }>)
		.map((row) => row.flow_run_id);
	// No Flow can be recovered within its own Run any more (the schema rejects the recovery Events), so this list is always
	// empty. It stays in the plan because the stored scope and the page still carry it.
	const recoveryFlowRunIds: string[] = [];
	const aliveProcessRefs = (source.sqlite.prepare(`
		SELECT process.process_ref FROM shell_processes process JOIN operations operation ON operation.operation_id = process.process_ref
		WHERE operation.operation_status IN ('starting', 'running') ORDER BY process.process_ref
	`).all() as Array<{ process_ref: string }>).map((row) => row.process_ref);
	const reminderRows = source.sqlite.prepare(`
		SELECT reminder.reminder_id, reminder.conversation_id FROM reminders reminder
		WHERE reminder.outcome IS NULL
		ORDER BY reminder.due_at, reminder.reminder_id
	`).all() as Array<{ reminder_id: string; conversation_id: string }>;
	// A Kill also takes a command that ended logically (its stop mark is written) while this host still holds it: that is stop_failed.
	const processRefs = kind === "kill" ? [...new Set([...aliveProcessRefs, ...readStopFailedProcessRefs(source, host)])].sort() : [];
	const reminderIds = kind === "kill" ? reminderRows.map((row) => row.reminder_id) : [];
	const { held, folded, queuedInputs } = planQueues(source);
	// A Conversation with a notice queued and not started is a receiver too: the notice is cancelled, so its summary must reach it.
	const receivers = mergeStopReceivers(readReceivers(source, kind, turns, processRefs, reminderRows), folded);
	const retained = kind === "stop"
		? { background_shells: countBackgroundShellsOutsideFlowRuns(source), reminders: reminderRows.length }
		: { background_shells: 0, reminders: 0 };
	return {
		kind,
		turns,
		flow_run_ids: flowRunIds,
		recovery_flow_run_ids: recoveryFlowRunIds,
		process_refs: processRefs,
		reminder_ids: reminderIds,
		held_queues: held,
		folded_notice_commands: folded,
		receivers,
		retained,
		counts: {
			turns: turns.length,
			captain_turns: turns.filter((turn) => turn.role === "captain").length,
			teammate_turns: turns.filter((turn) => turn.role === "teammate").length,
			nimbling_turns: turns.filter((turn) => turn.role === "nimbling").length,
			flows: flowRunIds.length,
			recovery_flows: recoveryFlowRunIds.length,
			processes: processRefs.length,
			reminders: reminderIds.length,
			held_queues: held.length,
			queued_inputs: queuedInputs,
			folded_notices: new Set(folded.map((entry) => entry.command_id)).size,
		},
	};
}

/** Commands whose Stop was written but that this host still holds, and nobody confirmed as ended (the idle reader's stop_failed). */
function readStopFailedProcessRefs(source: StorageReader, host: SessionStopHostFacts | undefined): string[] {
	if (!host || host.heldProcessRefs.size === 0) return [];
	const rows = source.sqlite.prepare(`
		SELECT process.process_ref FROM shell_processes process JOIN operations operation ON operation.operation_id = process.process_ref
		WHERE operation.operation_status IN ('finished', 'crashed') AND ${shellStopFenceSql("process")}
		  AND NOT EXISTS (SELECT 1 FROM events confirmed WHERE confirmed.operation_id = process.process_ref AND confirmed.event_type = 'shell_process.end_confirmed')
		ORDER BY process.process_ref
	`).all() as Array<{ process_ref: string }>;
	return rows.map((row) => row.process_ref).filter((ref) => host.heldProcessRefs.has(ref));
}

/** The receivers a plan names plus the Conversation of every notice command that is folded: its notice is cancelled, so its summary must reach it. Sorted, each once. */
export function mergeStopReceivers(receivers: readonly string[], folded: readonly Pick<FoldedNoticeCommand, "conversation_id">[]): string[] {
	return [...new Set([...receivers, ...folded.map((entry) => entry.conversation_id)])].sort();
}

function isPlanEmpty(plan: SessionStopScopePlan): boolean {
	return plan.turns.length + plan.flow_run_ids.length + plan.recovery_flow_run_ids.length + plan.process_refs.length + plan.reminder_ids.length
		+ plan.held_queues.length + plan.folded_notice_commands.length === 0;
}

/**
 * The Conversations whose notices the action holds back: those of the Turns it ends, the Conversation of whoever started a
 * background round it ends (its result is owed there), every open Captain Conversation (Captain is owed every Flow end), and the owners
 * of the background commands and reminders a Stop retains (even when their Turns ended). A Kill includes the owners of all commands
 * it fences and reminders it removes. Closed Conversations never get another input.
 */
function readReceivers(
	source: StorageReader,
	kind: SessionStopKind,
	turns: readonly PlannedTurn[],
	processRefs: readonly string[],
	reminders: ReadonlyArray<{ reminder_id: string; conversation_id: string }>,
): string[] {
	// A Nimbling's own Conversation never gets another input: its caller's does (below).
	const found = new Set<string>(turns.filter((turn) => turn.role !== "nimbling").map((turn) => turn.conversation_id));
	for (const turn of turns) {
		if (!turn.background) continue;
		const caller = source.sqlite.prepare(`
			SELECT caller.conversation_id FROM agent_spawns spawn
			JOIN tool_invocations tool ON tool.tool_invocation_id = spawn.agent_spawn_id
			JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
			JOIN turns caller ON caller.turn_id = call.turn_id
			WHERE spawn.child_turn_id = ?
		`).get(turn.turn_id) as { conversation_id: string } | null;
		if (caller) found.add(caller.conversation_id);
	}
	for (const row of source.sqlite.prepare(`
		SELECT conversation.conversation_id FROM conversations conversation JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
		WHERE actor.actor_kind = 'captain' AND conversation.closed_at IS NULL
	`).all() as Array<{ conversation_id: string }>) found.add(row.conversation_id);
	if (kind === "stop") {
		// processRefs names only commands a Kill fences, so it is empty for a Stop that retains these commands.
		for (const row of source.sqlite.prepare(`
			SELECT DISTINCT turn.conversation_id FROM shell_processes process
			JOIN operations operation ON operation.operation_id = process.process_ref
			JOIN tool_invocations tool ON tool.tool_invocation_id = process.origin_tool_invocation_id
			LEFT JOIN conversation_items call_item ON call_item.item_id = tool.source_tool_call_item_id
			LEFT JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
			JOIN turns turn ON turn.turn_id = COALESCE(call.turn_id, tool.direct_turn_id)
			WHERE operation.operation_status IN ('starting', 'running') AND ${shellBackgroundCallSql("call_item", "tool")} AND turn.node_run_id IS NULL
		`).all() as Array<{ conversation_id: string }>) found.add(row.conversation_id);
	}
	if (kind === "kill") {
		for (const processRef of processRefs) {
			const origin = source.sqlite.prepare(`
				SELECT turn.conversation_id FROM shell_processes process
				JOIN tool_invocations tool ON tool.tool_invocation_id = process.origin_tool_invocation_id
				LEFT JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
				JOIN turns turn ON turn.turn_id = COALESCE(call.turn_id, tool.direct_turn_id)
				WHERE process.process_ref = ?
			`).get(processRef) as { conversation_id: string } | null;
			if (origin) found.add(origin.conversation_id);
		}
	}
	for (const reminder of reminders) found.add(reminder.conversation_id);
	return [...found]
		.filter((conversationId) => Boolean(source.sqlite.prepare("SELECT 1 FROM conversations WHERE conversation_id = ? AND closed_at IS NULL").get(conversationId)))
		.sort();
}

/** Background commands that no Flow owns and that are still alive: what a Stop leaves running; with a Conversation, only those a Turn of it started. */
function countBackgroundShellsOutsideFlowRuns(source: StorageReader, conversationId?: string): number {
	const row = source.sqlite.prepare(`
		SELECT COUNT(*) AS n FROM shell_processes process
		JOIN operations operation ON operation.operation_id = process.process_ref
		JOIN tool_invocations tool ON tool.tool_invocation_id = process.origin_tool_invocation_id
		LEFT JOIN conversation_items call_item ON call_item.item_id = tool.source_tool_call_item_id
		LEFT JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
		JOIN turns turn ON turn.turn_id = COALESCE(call.turn_id, tool.direct_turn_id)
		WHERE operation.operation_status IN ('starting', 'running') AND ${shellBackgroundCallSql("call_item", "tool")} AND turn.node_run_id IS NULL
		  AND (@conversation IS NULL OR turn.conversation_id = @conversation)
	`).get({ conversation: conversationId ?? null }) as { n: number };
	return row.n;
}

/** What a Stop leaves running, per receiver, as it is when the Stop is applied. */
function readRetainedByConversation(source: StorageReader, receivers: readonly string[]): Record<string, { background_shells: number; reminders: number }> {
	const retained: Record<string, { background_shells: number; reminders: number }> = {};
	for (const conversationId of receivers) {
		const reminders = (source.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders WHERE outcome IS NULL AND conversation_id = ?").get(conversationId) as { n: number }).n;
		retained[conversationId] = { background_shells: countBackgroundShellsOutsideFlowRuns(source, conversationId), reminders: reminders };
	}
	return retained;
}

/** The Conversation of the Turn that started a command (its model call's Turn, or the Turn a direct call belongs to). */
function readProcessConversation(source: StorageReader, processRef: string): string | undefined {
	const row = source.sqlite.prepare(`
		SELECT turn.conversation_id FROM shell_processes process
		JOIN tool_invocations tool ON tool.tool_invocation_id = process.origin_tool_invocation_id
		LEFT JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
		JOIN turns turn ON turn.turn_id = COALESCE(call.turn_id, tool.direct_turn_id)
		WHERE process.process_ref = ?
	`).get(processRef) as { conversation_id: string } | null;
	return row?.conversation_id;
}

function isCaptainConversation(source: StorageReader, conversationId: string): boolean {
	return Boolean(source.sqlite.prepare(`
		SELECT 1 FROM conversations conversation JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
		WHERE conversation.conversation_id = ? AND actor.actor_kind = 'captain'
	`).get(conversationId));
}

/**
 * What of one action belongs to one receiver: the Turns of its Conversation the action ended, the commands a Turn of it started, its
 * reminders, the notices folded in its queue, and for Captain the Flows. A summary or reminder tells a receiver only these.
 */
function ownPartOfAction(source: StorageReader, action: SessionStopActionDto, conversationId: string) {
	const scope = action.scope;
	const isCaptain = isCaptainConversation(source, conversationId);
	const ownStopped = scope.stopped_turns.filter((turn) => turn.conversation_id === conversationId);
	const ownIds = new Set(ownStopped.map((turn) => turn.turn_id));
	const ownReminders = new Set((scope.reminder_ids.length === 0 ? [] : source.sqlite
		.prepare(`SELECT reminder_id FROM reminders WHERE conversation_id = ? AND reminder_id IN (${scope.reminder_ids.map(() => "?").join(", ")})`)
		.all(conversationId, ...scope.reminder_ids) as Array<{ reminder_id: string }>).map((row) => row.reminder_id));
	return {
		turn_ids: scope.turn_ids.filter((turnId) => ownIds.has(turnId)),
		stopped_turns: ownStopped,
		flow_run_ids: isCaptain ? scope.flow_run_ids : [],
		recovery_flow_run_ids: isCaptain ? scope.recovery_flow_run_ids : [],
		process_refs: scope.process_refs.filter((ref) => readProcessConversation(source, ref) === conversationId),
		reminder_ids: scope.reminder_ids.filter((reminderId) => ownReminders.has(reminderId)),
		folded_notice_commands: scope.folded_notice_commands.filter((entry) => entry.conversation_id === conversationId),
		retained: scope.retained_by_conversation?.[conversationId],
		// The queues the action held that are this receiver's: its own Conversation's queue, and for Captain the Run queue too.
		held_queues: scope.held_queues.filter((held) => held.queue_scope === `conversation:${conversationId}` || (isCaptain && held.queue_scope === "session:flow")),
		isCaptain,
	};
}

type QueueRow = { command_id: string; client_command_id: string; status: string; input_item_id: string | null };

/** Every business queue: which need a hold (a person's input waits, nobody holds it) and which notice commands wait in an open Conversation's. */
function planQueues(source: StorageReader): { held: PlannedHold[]; folded: FoldedNoticeCommand[]; queuedInputs: number } {
	const scopes = (source.sqlite.prepare(`
		SELECT DISTINCT queue_scope FROM commands
		WHERE status = 'queued' AND (queue_scope = 'session:flow' OR queue_scope LIKE 'conversation:%') ORDER BY queue_scope
	`).all() as Array<{ queue_scope: string }>).map((row) => row.queue_scope);
	const held: PlannedHold[] = [];
	const folded: FoldedNoticeCommand[] = [];
	let queuedInputs = 0;
	for (const scope of scopes) {
		if (!readQueueScopeOwnerSync(source, scope)) continue;
		const state = readCommandQueueStateSync(source, scope);
		const conversationId = scope.startsWith("conversation:") ? scope.slice("conversation:".length) : undefined;
		let real = 0;
		for (const commandId of state.ordered_command_ids) {
			const row = source.sqlite.prepare("SELECT command_id, client_command_id, status, input_item_id FROM commands WHERE command_id = ?").get(commandId) as QueueRow | null;
			if (!row || row.status !== "queued") continue;
			if (!isRuntimeNoticeCommand(source, row)) {
				real += 1;
				continue;
			}
			if (conversationId !== undefined && isOpenConversation(source, conversationId)) folded.push(...describeNoticeCommand(source, row, scope, conversationId));
		}
		queuedInputs += real;
		if (!state.held && real > 0) held.push({ queue_scope: scope, queued_count: real });
	}
	return { held, folded, queuedInputs };
}

function isOpenConversation(source: StorageReader, conversationId: string): boolean {
	return Boolean(source.sqlite.prepare("SELECT 1 FROM conversations WHERE conversation_id = ? AND closed_at IS NULL").get(conversationId));
}

/** What a queued notice command carries: one entry for each notice it reports (a batch carries several). */
function describeNoticeCommand(source: StorageReader, row: QueueRow, queueScope: string, conversationId: string): FoldedNoticeCommand[] {
	const base = { command_id: row.command_id, queue_scope: queueScope, conversation_id: conversationId };
	const item = row.input_item_id;
	const entries: FoldedNoticeCommand[] = [];
	if (item !== null) {
		const runtime = source.sqlite.prepare("SELECT notice_id AS id FROM captain_runtime_notice_deliveries WHERE item_id = ? ORDER BY delivery_id").all(item) as Array<{ id: string }>;
		const spawn = source.sqlite.prepare("SELECT agent_spawn_id AS id FROM agent_spawn_deliveries WHERE item_id = ? ORDER BY delivery_id").all(item) as Array<{ id: string }>;
		const flowRun = source.sqlite.prepare("SELECT flow_run_id AS id FROM captain_flow_terminal_deliveries WHERE item_id = ? ORDER BY delivery_id").all(item) as Array<{ id: string }>;
		entries.push(...runtime.map((entry) => ({ ...base, kind: "runtime_notice" as const, source_id: entry.id })));
		entries.push(...spawn.map((entry) => ({ ...base, kind: "agent_spawn_result" as const, source_id: entry.id })));
		entries.push(...flowRun.map((entry) => ({ ...base, kind: "flow_terminal" as const, source_id: entry.id })));
	}
	return entries;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The action as it is stored and as the page reads it.
// ---------------------------------------------------------------------------------------------------------------------------------

/** What `scope_json` keeps: the facts as the transaction found and changed them. */
type SessionStopScopeRecord = {
	/** Event boundary read before this action changes facts, in its acceptance transaction. Absent on older actions. */
	source_event_seq_watermark?: number;
	/** Every Turn the action ended (the ones below another Turn included). */
	turn_ids: string[];
	stopped_turns: Array<{ turn_id: string; role: PlannedTurn["role"]; background: boolean; conversation_id: string }>;
	flow_run_ids: string[];
	recovery_flow_run_ids: string[];
	process_refs: string[];
	reminder_ids: string[];
	folded_notice_commands: FoldedNoticeCommand[];
	/** The holds the action wrote; a person's own hold on a queue is not listed here. */
	held_queues: Array<{ queue_scope: string; hold_command_id: string; queued_count: number }>;
	receivers: string[];
	retained: { background_shells: number; reminders: number };
	/**
	 * A Stop only: what it left running for each receiver, counted when it was applied (the background commands no Flow owns that a Turn of
	 * that Conversation started, and that Conversation's reminders). Each receiver's summary and reminder tell its own. Absent on actions
	 * stored before it existed: their summaries then leave the line out rather than guess.
	 */
	retained_by_conversation?: Record<string, { background_shells: number; reminders: number }>;
	counts: SessionStopScopePlan["counts"];
};

/**
 * One step's newest attempt, plus where it stands NOW (the written result is history and never changes). `resolved`: nothing is left
 * to do for it (it ended, or a person confirmed the command ended since). `retryable`: a Retry would take it up (a failed command this
 * host still holds, or one that failed after this host started and ended since). `confirm_ended_available`: it is unresolved and no Retry
 * can help, so the way out is "confirm it ended" on the Processes page.
 */
type SessionStopStepDto = {
	step_key: string; attempt: number; result: string; detail: JsonValue | null; recorded_at: string;
	resolved: boolean; retryable: boolean; confirm_ended_available: boolean;
};

type SessionStopReceiverDto = {
	conversation_id: string;
	/** pending: the summary has not reached it (it waits for its next real input); delivered: a carrier still counts; exhausted: three carriers never counted. */
	summary: "pending" | "delivered" | "exhausted";
	attempts: number;
	item_id?: string;
};

type SessionStopHeldQueueDto = {
	queue_scope: string;
	hold_command_id: string;
	queued_count: number;
	/** The newest hold or release of the queue is this action's hold. */
	hold_in_effect: boolean;
	/** The queue is held now, by this action's hold or by a person's. */
	queue_held_now: boolean;
};

export type SessionStopActionDto = {
	stop_action_id: string;
	client_command_id: string;
	kind: SessionStopKind;
	requested_by: SessionStopRequester;
	session_paused: boolean;
	requested_at: string;
	/** recorded: a Kill whose cleanup has not finished; completed or completed_with_failures once its completion step is written. */
	phase: "recorded" | "completed" | "completed_with_failures";
	scope: SessionStopScopeRecord;
	/** The newest attempt of each step, in the order the steps were first written. */
	steps: SessionStopStepDto[];
	/** How many steps are unresolved now, how many of those a Retry would take up, and how many need "confirm it ended". */
	resolution: { unresolved: number; retryable: number; needs_confirmation: number };
	/**
	 * Only for a Kill still `recorded`, and only when the host that reads it can tell (the app server sets it, the storage does not know):
	 * `running` = this host's cleanup is working on it now (do not retry); `stalled` = the record is unfinished and no cleanup of this host is
	 * running it (its writes kept failing), so Retry resumes it.
	 */
	cleanup_state?: "running" | "stalled";
	receivers: SessionStopReceiverDto[];
	held_queues: SessionStopHeldQueueDto[];
};

type ActionRow = { stop_action_id: string; client_command_id: string; kind: SessionStopKind; requested_by_json: string; session_paused: number; scope_json: string; requested_at: string };

/** One action in the form the page reads, or undefined when there is none with that id. */
export function readSessionStopActionSync(source: StorageReader, stopActionId: string, host?: SessionStopHostFacts): SessionStopActionDto | undefined {
	const row = source.sqlite.prepare("SELECT stop_action_id, client_command_id, kind, requested_by_json, session_paused, scope_json, requested_at FROM session_stop_actions WHERE stop_action_id = ?")
		.get(stopActionId) as ActionRow | null;
	return row ? actionDto(source, row, host) : undefined;
}

/** Every action, newest first. */
export function listSessionStopActionsSync(source: StorageReader, host?: SessionStopHostFacts): SessionStopActionDto[] {
	return (source.sqlite.prepare("SELECT stop_action_id, client_command_id, kind, requested_by_json, session_paused, scope_json, requested_at FROM session_stop_actions ORDER BY rowid DESC").all() as ActionRow[])
		.map((row) => actionDto(source, row, host));
}

/** Where a step stands now (see SessionStopStepDto). Without the host's facts nothing can be called retryable, so the way out is the confirmation. */
function stepStanding(source: StorageReader, step: { step_key: string; result: string; recorded_at: string }, host: SessionStopHostFacts | undefined): Pick<SessionStopStepDto, "resolved" | "retryable" | "confirm_ended_available"> {
	const open = step.step_key.startsWith("process:") && (step.result === "failed" || step.result === "unknown_after_restart");
	if (!open) return { resolved: true, retryable: false, confirm_ended_available: false };
	const ref = step.step_key.slice("process:".length);
	if (source.sqlite.prepare("SELECT 1 FROM events WHERE operation_id = ? AND event_type = 'shell_process.end_confirmed' LIMIT 1").get(ref))
		return { resolved: true, retryable: false, confirm_ended_available: false };
	// Only a failed step is taken up again by a Retry (an unknown one is for the confirmation): while this host holds the command,
	// or when it failed after this host started and the command is gone (the cleanup then records that this host saw it end).
	const held = host?.heldProcessRefs.has(ref) === true;
	const ownFailure = host?.hostStartedAtMs !== undefined && Date.parse(step.recorded_at) >= host.hostStartedAtMs;
	const retryable = step.result === "failed" && (held || ownFailure);
	return { resolved: false, retryable, confirm_ended_available: !retryable };
}

function actionDto(source: StorageReader, row: ActionRow, host?: SessionStopHostFacts): SessionStopActionDto {
	const scope = JSON.parse(row.scope_json) as SessionStopScopeRecord;
	const stepRows = source.sqlite.prepare("SELECT step_id, step_key, attempt, result, detail_json, recorded_at FROM session_stop_action_steps WHERE stop_action_id = ? ORDER BY step_id")
		.all(row.stop_action_id) as Array<{ step_id: number; step_key: string; attempt: number; result: string; detail_json: string | null; recorded_at: string }>;
	const latest = new Map<string, (typeof stepRows)[number]>();
	for (const step of stepRows) {
		const current = latest.get(step.step_key);
		if (!current || step.attempt > current.attempt) latest.set(step.step_key, step);
	}
	const first = new Map<string, number>();
	for (const step of stepRows) if (!first.has(step.step_key)) first.set(step.step_key, step.step_id);
	const steps = [...latest.values()]
		.sort((a, b) => (first.get(a.step_key) as number) - (first.get(b.step_key) as number))
		.map((step) => ({
			step_key: step.step_key, attempt: step.attempt, result: step.result, detail: step.detail_json === null ? null : (JSON.parse(step.detail_json) as JsonValue), recorded_at: step.recorded_at,
			...stepStanding(source, step, host),
		}));
	const complete = steps.find((step) => step.step_key === "complete");
	const receivers = (source.sqlite.prepare("SELECT conversation_id FROM session_stop_action_receivers WHERE stop_action_id = ? ORDER BY conversation_id").all(row.stop_action_id) as Array<{ conversation_id: string }>)
		.map((receiver) => receiverDto(source, row.stop_action_id, receiver.conversation_id));
	return {
		stop_action_id: row.stop_action_id,
		client_command_id: row.client_command_id,
		kind: row.kind,
		requested_by: JSON.parse(row.requested_by_json) as SessionStopRequester,
		session_paused: row.session_paused === 1,
		requested_at: row.requested_at,
		phase: complete ? (complete.result as "completed" | "completed_with_failures") : "recorded",
		scope,
		steps,
		resolution: {
			unresolved: steps.filter((step) => !step.resolved).length,
			retryable: steps.filter((step) => step.retryable).length,
			needs_confirmation: steps.filter((step) => step.confirm_ended_available).length,
		},
		receivers,
		held_queues: scope.held_queues.map((held) => heldQueueDto(source, held)),
	};
}

function receiverDto(source: StorageReader, stopActionId: string, conversationId: string): SessionStopReceiverDto {
	const row = source.sqlite.prepare(`
		SELECT (SELECT COUNT(*) FROM session_stop_summary_deliveries given WHERE given.stop_action_id = @action AND given.conversation_id = @conversation) AS attempts,
		       (SELECT counted.item_id FROM session_stop_summary_deliveries counted
		        WHERE counted.stop_action_id = @action AND counted.conversation_id = @conversation AND ${noticeCarrierCountsSql("counted.item_id")}
		        ORDER BY counted.delivery_id DESC LIMIT 1) AS counted_item_id
	`).get({ action: stopActionId, conversation: conversationId }) as { attempts: number; counted_item_id: string | null };
	const summary = row.counted_item_id !== null ? "delivered" : noticeDeliveriesExhausted(false, row.attempts) ? "exhausted" : "pending";
	return { conversation_id: conversationId, summary, attempts: row.attempts, ...(row.counted_item_id !== null ? { item_id: row.counted_item_id } : {}) };
}

function heldQueueDto(source: StorageReader, held: SessionStopScopeRecord["held_queues"][number]): SessionStopHeldQueueDto {
	const newest = source.sqlite.prepare(`
		SELECT event.event_type, event.subject_id FROM events event JOIN commands command ON command.command_id = event.subject_id
		WHERE event.subject_kind = 'command' AND command.queue_scope = ? AND event.event_type IN ('queue.held', 'queue.released')
		ORDER BY event.event_seq DESC LIMIT 1
	`).get(held.queue_scope) as { event_type: string; subject_id: string } | null;
	return {
		...held,
		hold_in_effect: newest?.event_type === "queue.held" && newest.subject_id === held.hold_command_id,
		queue_held_now: readCommandQueueStateSync(source, held.queue_scope).held,
	};
}

/**
 * How many notices wait for a held-back Conversation's next real input ("N notices will reach you with your next message"): a
 * command's end, a due reminder, an ended background agent, a Flow's end, per Conversation, and the sum. Empty when nothing is held back.
 */
export function countNoticesAwaitingNextMessageSync(source: StorageReader): { total: number; conversations: Record<string, number> } {
	const conversations: Record<string, number> = {};
	const add = (conversationId: string, n = 1) => { conversations[conversationId] = (conversations[conversationId] ?? 0) + n; };
	for (const conversationId of readHeldBackRuntimeNoticeConversationsSync(source)) add(conversationId);
	for (const conversationId of readHeldBackAgentSpawnNoticeConversationsSync(source)) add(conversationId);
	const flowRun = countHeldBackFlowRunTerminalsSync(source);
	if (flowRun) add(flowRun.conversation_id, flowRun.count);
	return { total: Object.values(conversations).reduce((sum, n) => sum + n, 0), conversations };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The transaction.
// ---------------------------------------------------------------------------------------------------------------------------------

type SessionStopResult =
	| { kind: "applied"; action: SessionStopActionDto }
	| { kind: "already_applied"; action: SessionStopActionDto }
	/** The client command id was used for another request. */
	| { kind: "conflict"; existing_stop_action_id: string }
	/** A Kill is under way: nothing else is accepted until its completion step is written. */
	| { kind: "rejected"; code: "session_kill_in_progress"; stop_action_id: string }
	| { kind: "nothing_to_stop"; code: "nothing_to_stop" | "nothing_to_kill" };

/** Applies a Stop or a Kill in its own IMMEDIATE transaction. */
export function submitSessionStop(db: SessionDbHandle, request: SessionStopRequest): SessionStopResult {
	if (!db.transactionImmediate) throw new Error("A Session Stop or Kill requires BEGIN IMMEDIATE.");
	const result = db.transactionImmediate((tx) => applySessionStopRequestInTx(tx, request));
	// Holds changed the queues: tell whoever waits on queue progress, after the commit.
	if (result.kind === "applied") notifyCommandProgress(db);
	return result;
}

function applySessionStopRequestInTx(tx: StorageTransaction, request: SessionStopRequest): SessionStopResult {
	const at = request.now ?? nowIso();
	// 1. The same client command id gives the record that already exists.
	const requestHash = sha256Hex(new TextEncoder().encode(stableJson({ kind: request.kind, requested_by: request.requested_by })));
	const existing = tx.sqlite.prepare("SELECT stop_action_id, request_hash FROM session_stop_actions WHERE client_command_id = ?")
		.get(request.client_command_id) as { stop_action_id: string; request_hash: string } | null;
	if (existing) {
		if (existing.request_hash !== requestHash) return { kind: "conflict", existing_stop_action_id: existing.stop_action_id };
		return { kind: "already_applied", action: readSessionStopActionSync(tx, existing.stop_action_id) as SessionStopActionDto };
	}
	// 2. A Kill under way refuses everything else and names itself.
	const running = readSessionKillInProgressSync(tx);
	if (running) return { kind: "rejected", code: "session_kill_in_progress", stop_action_id: running.stop_action_id };
	// 3. The scope, as it is now.
	const plan = planSessionStopScopeSync(tx, request.kind, request.host);
	if (isPlanEmpty(plan)) return { kind: "nothing_to_stop", code: request.kind === "stop" ? "nothing_to_stop" : "nothing_to_kill" };
	const sourceEventSeqWatermark = (tx.sqlite.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events").get() as { event_seq: number }).event_seq;
	const stopActionId = newStorageId("stop_action");
	const stoppedBy: TurnStoppedBy = { kind: request.requested_by.kind, reason: request.kind === "stop" ? "session_stop" : "session_kill", stop_action_id: stopActionId };
	const sessionPaused = readSessionExecutionStateSync(tx).status !== "running";
	// 4. The Flows first (a node's Turn stopped on its own would pause its Flow instead), then the Turns.
	// The Turns this action ends: those a Flow's cancellation ended (its node Turns and what they waited for), then the rest.
	const endedTurnIds: string[] = [];
	for (const flowRunId of plan.flow_run_ids) endedTurnIds.push(...(applyFlowRunStop(tx, flowRunId, at, "cancelled").ended_turn_ids ?? []));
	endedTurnIds.push(...stopOpenTurns(tx, at, stoppedBy));
	// A Kill fences every command still alive, so nothing new starts from what the Turns left behind.
	if (request.kind === "kill") fenceAliveProcesses(tx, at);
	// 5. What waits in the queues, as it is after the stops: notices in a receiver's queue are cancelled, people's input is held.
	const queues = planQueues(tx);
	for (const commandId of new Set(queues.folded.map((entry) => entry.command_id))) cancelQueuedCommandInTx(tx, commandId, at);
	// The queues are read again after the stops, so a Conversation that gained a notice since the plan (the plan's receivers are older)
	// is a receiver too, not only one of the plan's.
	const receivers = mergeStopReceivers(plan.receivers, queues.folded);
	const heldQueues = planQueues(tx).held.map((hold) => ({
		queue_scope: hold.queue_scope,
		queued_count: hold.queued_count,
		hold_command_id: holdQueueInTx(tx, { queue_scope: hold.queue_scope, client_command_id: `session_stop_hold_${stopActionId}_${hold.queue_scope}`, at }).command_id,
	}));
	const scope: SessionStopScopeRecord = {
		source_event_seq_watermark: sourceEventSeqWatermark,
		turn_ids: endedTurnIds,
		stopped_turns: plan.turns.filter((turn) => endedTurnIds.includes(turn.turn_id)).map((turn) => ({ turn_id: turn.turn_id, role: turn.role, background: turn.background, conversation_id: turn.conversation_id })),
		flow_run_ids: plan.flow_run_ids,
		recovery_flow_run_ids: plan.recovery_flow_run_ids,
		process_refs: plan.process_refs,
		reminder_ids: plan.reminder_ids,
		folded_notice_commands: queues.folded,
		held_queues: heldQueues,
		receivers,
		retained: plan.retained,
		...(request.kind === "stop" ? { retained_by_conversation: readRetainedByConversation(tx, receivers) } : {}),
		counts: { ...plan.counts, held_queues: heldQueues.length, folded_notices: new Set(queues.folded.map((entry) => entry.command_id)).size },
	};
	// 6. The record: the action, who it holds back, and for a Stop its completion (a Kill's cleanup writes its own).
	tx.sqlite.prepare(`
		INSERT INTO session_stop_actions (stop_action_id, client_command_id, request_hash, kind, requested_by_json, session_paused, scope_json, requested_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`).run(stopActionId, request.client_command_id, requestHash, request.kind, stableJson(request.requested_by), sessionPaused ? 1 : 0, stableJson(scope as unknown as JsonValue), at);
	for (const conversationId of receivers)
		tx.sqlite.prepare("INSERT INTO session_stop_action_receivers (stop_action_id, conversation_id) VALUES (?, ?)").run(stopActionId, conversationId);
	if (request.kind === "stop") recordSessionStopStepInTx(tx, { stop_action_id: stopActionId, step_key: "complete", result: "completed", at });
	return { kind: "applied", action: readSessionStopActionSync(tx, stopActionId) as SessionStopActionDto };
}

/** Ends every open Turn that is not under a Turn being ended (each one's foreground work with it), in the order they were made. */
function stopOpenTurns(tx: StorageTransaction, at: string, stoppedBy: TurnStoppedBy): string[] {
	const ended: string[] = [];
	for (;;) {
		const next = tx.sqlite.prepare(`
			SELECT turn_id FROM turns WHERE status NOT IN ${TERMINAL}
			ORDER BY (parent_turn_id IS NOT NULL), created_at, turn_id LIMIT 1
		`).get() as { turn_id: string } | null;
		if (!next) return ended;
		// A Turn and what it waits for; a notify round it started is a Turn of its own and comes up next.
		ended.push(...stopExactTurnInTx(tx, next.turn_id, "cancelled", at, "this_turn_only", undefined, stoppedBy).ended_turn_ids);
	}
}

/** Writes the stop mark of a Kill on every command still alive (the same mark a Flow's end or an interrupt writes), once, in the transaction. */
function fenceAliveProcesses(tx: StorageTransaction, at: string): void {
	const alive = tx.sqlite.prepare(`
		SELECT process.process_ref FROM shell_processes process JOIN operations operation ON operation.operation_id = process.process_ref
		WHERE operation.operation_status IN ('starting', 'running') ORDER BY process.process_ref
	`).all() as Array<{ process_ref: string }>;
	for (const process of alive) {
		settleManagedShellInTx(tx, {
			process_ref: process.process_ref,
			outcome: "cancelled",
			diagnostics: { observation_kind: "stop_fence", status: "stop_requested", stop_signal: "SIGTERM", cleanup_reason: "session_kill" },
			terminal_at: at,
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------------------------
// What the Kill's cleanup phase (step 5) writes.
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * One step's result: the next attempt of the step (1 the first time). The tables only accept a retry of a failed step and a
 * completion once; this does not repeat those rules.
 */
export function recordSessionStopStepInTx(
	tx: StorageTransaction,
	input: { stop_action_id: string; step_key: string; result: string; detail?: JsonValue; at?: string },
): { attempt: number } {
	const previous = tx.sqlite.prepare("SELECT COALESCE(MAX(attempt), 0) AS attempt FROM session_stop_action_steps WHERE stop_action_id = ? AND step_key = ?")
		.get(input.stop_action_id, input.step_key) as { attempt: number };
	const attempt = previous.attempt + 1;
	tx.sqlite.prepare("INSERT INTO session_stop_action_steps (stop_action_id, step_key, attempt, result, detail_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(input.stop_action_id, input.step_key, attempt, input.result, input.detail === undefined ? null : stableJson(input.detail), input.at ?? nowIso());
	return { attempt };
}

/** The Kill's completion step: `completed`, or `completed_with_failures` while a step's newest attempt failed or is unknown after a restart. It lifts the hold on new starts. */
export function completeSessionKillInTx(tx: StorageTransaction, stopActionId: string, at: string = nowIso()): "completed" | "completed_with_failures" {
	const failed = tx.sqlite.prepare(`
		SELECT 1 FROM session_stop_action_steps step
		WHERE step.stop_action_id = ? AND step.result IN ('failed', 'unknown_after_restart')
		  AND step.attempt = (SELECT MAX(latest.attempt) FROM session_stop_action_steps latest WHERE latest.stop_action_id = step.stop_action_id AND latest.step_key = step.step_key)
		LIMIT 1
	`).get(stopActionId);
	const result = failed ? "completed_with_failures" : "completed";
	recordSessionStopStepInTx(tx, { stop_action_id: stopActionId, step_key: "complete", result, at });
	return result;
}

/**
 * Removes the reminders the Kill's scope names, in the cleanup phase: each outcome is written once, `cancelled` with the action's
 * id. A reminder that came due first keeps its `fired` outcome (counted in `already_decided`); one this action already cancelled is
 * left alone, so asking twice writes nothing the second time.
 */
export function cancelSessionKillRemindersInTx(tx: StorageTransaction, stopActionId: string, at: string = nowIso()): { cancelled: number; already_decided: number } {
	const row = tx.sqlite.prepare("SELECT kind, scope_json FROM session_stop_actions WHERE stop_action_id = ?").get(stopActionId) as { kind: SessionStopKind; scope_json: string } | null;
	if (!row || row.kind !== "kill") throw new Error(`session_kill_unknown: ${stopActionId}`);
	const reminderIds = (JSON.parse(row.scope_json) as SessionStopScopeRecord).reminder_ids;
	let cancelled = 0;
	let alreadyDecided = 0;
	for (const reminderId of reminderIds) {
		// One changed row means this Kill won the reminder against the timer and a cancelling Turn.
		const won = tx.sqlite.prepare("UPDATE reminders SET outcome='cancelled', outcome_at=?, cancelled_by_stop_action_id=? WHERE reminder_id=? AND outcome IS NULL")
			.run(at, stopActionId, reminderId).changes === 1;
		if (won) {
			cancelled += 1;
			continue;
		}
		const decided = tx.sqlite.prepare("SELECT cancelled_by_stop_action_id FROM reminders WHERE reminder_id = ?")
			.get(reminderId) as { cancelled_by_stop_action_id: string | null } | null;
		if (decided && decided.cancelled_by_stop_action_id !== stopActionId) alreadyDecided += 1;
	}
	return { cancelled, already_decided: alreadyDecided };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The summary a held-back Conversation reads first.
// ---------------------------------------------------------------------------------------------------------------------------------

/** The `json_body.kind` of the summary Item. */
export const SESSION_STOP_SUMMARY_KIND = "session_stop_summary";

/** The text a model reads for a summary Item, from its stored body; undefined when the body is not a summary. */
export function sessionStopSummaryItemText(jsonBody: unknown): string | undefined {
	let value: unknown = jsonBody;
	if (typeof jsonBody === "string") {
		try { value = JSON.parse(jsonBody); } catch { return undefined; }
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const body = value as { kind?: unknown; text?: unknown };
	return body.kind === SESSION_STOP_SUMMARY_KIND && typeof body.text === "string" ? body.text : undefined;
}

type AttachStopSummaryResult =
	| { kind: "attached"; item_id: string; stop_action_ids: string[] }
	/** A notice Turn read the summary as a Reminder: no delivery was written, so the Stop still holds the Conversation back. */
	| { kind: "reminded"; item_id: string; stop_action_ids: string[] }
	| { kind: "none"; reason: "turn_not_open" | "nothing_pending" | "node_turn" | "already_reminded" };

/**
 * The body of the summary Item (its `json_body`, the item_kind is `system`): which actions it reports, the text the model reads and
 * the facts the page shows as a card. One Item may report several actions of one Conversation, oldest first.
 */
export type StopSummaryBody = {
	kind: "session_stop_summary";
	stop_action_ids: string[];
	text: string;
	/** True for the copy a notice Turn reads: a short reminder of the action (no folded notice text), not a delivery (no delivery row); the next real input carries the full report. */
	reminder?: true;
	actions: Array<{
		stop_action_id: string;
		kind: SessionStopKind;
		requested_at: string;
		requested_by: SessionStopRequester;
		session_paused: boolean;
		counts: SessionStopScopeRecord["counts"];
		phase: SessionStopActionDto["phase"];
		failed_steps: string[];
	}>;
};

/**
 * Writes the summary into the first Turn of a Conversation that owes one, before its first model request. A real input (a message
 * of a person or of Captain), or the user's explicit Resume, DELIVERS it: a system Item of that Turn and one delivery row per action (a second Stop after a first shares the
 * Item). A Conversation a Stop or Kill held back is held back until a delivery reaches it and still counts; if the Turn that carried it
 * fails before the model answered, the next real input carries it again (at most three times, the delivery triggers' limit).
 *
 * A notice Turn (a runtime notice whose source is newer than the Stop, such as the end of a Flow the person started afterwards; Captain or
 * a Teammate alike) reads a short Reminder Item instead (the action, its counts, "not a new Stop"; no folded notice text) and writes no
 * delivery row: it neither lifts the hold (older notices and reminders still wait for the next real input) nor uses one of the three
 * deliveries. Only the actions that have no valid Reminder yet get one, each at most once while it still counts. Resume counts as
 * the user speaking even when the earlier Turn's input was a notice; its own summary carrier obeys the same history and retry limit. A node
 * visit carries neither: the visit is the Flow's.
 */
export function attachStopSummaryInTx(tx: StorageTransaction, turnId: string, at: string = nowIso()): AttachStopSummaryResult {
	const turn = tx.sqlite.prepare(`SELECT turn.conversation_id, turn.status, (turn.node_run_id IS NOT NULL) AS node_visit, (turn.retry_of_turn_id IS NOT NULL) AS retry, ${realInputTurnSql("turn")} AS real_input FROM turns turn WHERE turn.turn_id = ?`)
		.get(turnId) as { conversation_id: string; status: string; node_visit: number; retry: number; real_input: number } | null;
	if (!turn || ["completed", "failed", "cancelled", "interrupted"].includes(turn.status)) return { kind: "none", reason: "turn_not_open" };
	const pending = pendingStopSummaryActionIdsSync(tx, turn.conversation_id);
	if (pending.length === 0) return { kind: "none", reason: "nothing_pending" };
	if (turn.node_visit === 1) return { kind: "none", reason: "node_turn" };
	// Explicit Resume is the user speaking, regardless of the reused input's kind. Keep this local: realInputTurnSql also owns notice budgets.
	const delivers = turn.real_input === 1 || turn.retry === 1;
	// A real input or Resume delivers the whole set; a notice Turn reminds only actions with no valid Reminder (or earlier full report).
	const toReport = delivers ? pending : pending.filter((id) => !reminderStillCounts(tx, turn.conversation_id, id));
	if (toReport.length === 0) return { kind: "none", reason: "already_reminded" };
	const actions = toReport.map((id) => readSessionStopActionSync(tx, id) as SessionStopActionDto);
	const body = delivers ? buildStopSummaryBody(tx, actions, turn.conversation_id) : buildStopReminderBody(tx, actions, turn.conversation_id);
	const item = appendAcceptedItemInTx(tx, {
		conversation_id: turn.conversation_id,
		item_kind: "system",
		json_body: body as unknown as JsonValue,
		producer_turn_id: turnId,
		created_at: at,
	});
	if (!delivers) return { kind: "reminded", item_id: item.item_id, stop_action_ids: toReport };
	for (const id of pending)
		tx.sqlite.prepare("INSERT INTO session_stop_summary_deliveries (stop_action_id, conversation_id, item_id, created_at) VALUES (?, ?, ?, ?)").run(id, turn.conversation_id, item.item_id, at);
	return { kind: "attached", item_id: item.item_id, stop_action_ids: pending };
}

/** Whether a summary or reminder Item naming the action is already in the Conversation and still counts (its Turn keeps its history). */
function reminderStillCounts(tx: StorageReader, conversationId: string, stopActionId: string): boolean {
	return Boolean(tx.sqlite.prepare(`SELECT 1 FROM conversation_items item
		WHERE item.conversation_id = ? AND item.item_kind = 'system' AND json_extract(item.json_body, '$.kind') = '${SESSION_STOP_SUMMARY_KIND}'
		  AND EXISTS (SELECT 1 FROM json_each(item.json_body, '$.stop_action_ids') named WHERE named.value = ?)
		  AND ${noticeCarrierCountsSql("item.item_id")}
		LIMIT 1`).get(conversationId, stopActionId));
}

/**
 * `attachStopSummaryInTx` in its own transaction, for the runtime that is about to make a Turn's model request. Cheap when nothing is
 * pending (it only reads); a node visit, or a Turn whose Conversation no action holds back, gets `none`.
 */
export function attachStopSummaryForTurn(db: SessionDbHandle, turnId: string, at?: string): AttachStopSummaryResult {
	return db.transaction((tx) => attachStopSummaryInTx(tx, turnId, at));
}

function summaryActionFacts(actions: readonly SessionStopActionDto[]): StopSummaryBody["actions"] {
	return actions.map((action) => ({
		stop_action_id: action.stop_action_id,
		kind: action.kind,
		requested_at: action.requested_at,
		requested_by: action.requested_by,
		session_paused: action.session_paused,
		counts: action.scope.counts,
		phase: action.phase,
		failed_steps: action.steps.filter((step) => (step.result === "failed" || step.result === "unknown_after_restart") && !step.resolved).map((step) => step.step_key),
	}));
}

function buildStopSummaryBody(source: StorageReader, actions: readonly SessionStopActionDto[], conversationId: string): StopSummaryBody {
	// One summary Item has one total for the notice text it carries, however many actions it reports.
	const budget = { remaining: FOLDED_NOTICES_TOTAL_LIMIT };
	return {
		kind: SESSION_STOP_SUMMARY_KIND,
		stop_action_ids: actions.map((action) => action.stop_action_id),
		text: [...actions.map((action) => describeAction(source, action, budget, conversationId)), "This is what happened after you were stopped. It is a report, not a new instruction."].join("\n\n"),
		actions: summaryActionFacts(actions),
	};
}

/**
 * What a notice Turn reads instead of the report: the action (Stop or Kill as it really was), its counts, and that it is the same earlier
 * action, not a new one. It carries no folded notice text (the full report comes with the next real input, once) and names no storage
 * concept. `reminder: true` tells the page to show it as a reminder.
 */
function buildStopReminderBody(source: StorageReader, actions: readonly SessionStopActionDto[], conversationId: string): StopSummaryBody {
	const kinds = new Set(actions.map((action) => action.kind));
	const label = kinds.size > 1 ? "Stop or Kill" : kinds.has("kill") ? "Kill" : "Stop";
	const lines = actions.map((action) => describeActionCounts(source, action, conversationId));
	lines.push(`This is a reminder of that same earlier ${label}, not a new ${label}. The full report comes with the next real input (from the person or, for a Teammate, from Captain). Until then, do not continue by yourself the work it interrupted.`);
	return {
		kind: SESSION_STOP_SUMMARY_KIND,
		stop_action_ids: actions.map((action) => action.stop_action_id),
		text: lines.join("\n\n"),
		reminder: true,
		actions: summaryActionFacts(actions),
	};
}

/** The reminder's counts for one receiver: the same parts of the action its full summary tells it. */
function describeActionCounts(source: StorageReader, action: SessionStopActionDto, conversationId: string): string {
	const own = ownPartOfAction(source, action, conversationId);
	const label = action.kind === "kill" ? "Kill" : "Stop";
	const parts = [`turns ended: ${own.turn_ids.length}`];
	// No Flow count for a Teammate: Flows are not reported to it, which is not the same as none having been cancelled.
	if (own.isCaptain) parts.push(`flows cancelled: ${own.flow_run_ids.length}`);
	if (action.kind === "kill") parts.push(`background commands stopped: ${own.process_refs.length}`, `reminders removed: ${own.reminder_ids.length}`);
	else if (own.retained) parts.push(`background commands still running: ${own.retained.background_shells}`, `reminders still running: ${own.retained.reminders}`);
	const folded = new Set(own.folded_notice_commands.map((entry) => entry.command_id)).size;
	if (folded > 0) parts.push(`${folded} queued notice(s) cancelled before they started`);
	return `Reminder of an earlier Session ${label} (action ${action.stop_action_id}, requested by ${action.requested_by.kind} at ${action.requested_at}). For your conversation: ${parts.join("; ")}.`;
}

const NOTICE_LABEL: Record<FoldedNoticeCommand["kind"], string> = {
	runtime_notice: "background command or reminder notice",
	agent_spawn_result: "background agent result",
	flow_terminal: "Flow end",
};

/** The most of one folded notice's text the summary carries, and the most of all of them together. The rest is said to be cut, never dropped silently. */
export const FOLDED_NOTICE_TEXT_LIMIT = 8_000;
export const FOLDED_NOTICES_TOTAL_LIMIT = 24_000;

/**
 * The notices the action cancelled before they started (`budget` is what is left of the Item's one total), told with the text each one carried (the Item the command was queued with,
 * as the model would have read it), so nothing they said is lost. A command that reports several notices is told once. A long
 * text keeps its head and says how much was cut; once the total is used up the rest are listed by name with the reason.
 */
function describeFoldedNotices(source: StorageReader, folded: readonly FoldedNoticeCommand[], budget: { remaining: number }): string {
	const byCommand = new Map<string, FoldedNoticeCommand[]>();
	for (const entry of folded) byCommand.set(entry.command_id, [...(byCommand.get(entry.command_id) ?? []), entry]);
	const lines = ["Notices that were queued and had not started were cancelled and will not be sent again; what each one said follows, as it would have been delivered:"];
	for (const [commandId, entries] of byCommand) {
		const label = entries.map((entry) => `${NOTICE_LABEL[entry.kind]} ${entry.source_id}`).join("; ");
		const row = source.sqlite.prepare("SELECT item.text_body AS text_body FROM commands command JOIN conversation_items item ON item.item_id = command.input_item_id WHERE command.command_id = ?")
			.get(commandId) as { text_body: string | null } | null;
		const body = row?.text_body ?? "";
		if (body === "") { lines.push(`--- ${label}: no text was stored for it.`); continue; }
		if (budget.remaining <= 0) { lines.push(`--- ${label}: text left out, the summary reached its size limit (${body.length} characters).`); continue; }
		const allowed = Math.min(FOLDED_NOTICE_TEXT_LIMIT, budget.remaining);
		const shown = body.length > allowed ? cutHead(body, allowed) : body;
		budget.remaining -= shown.length;
		lines.push(`--- ${label}:`, shown);
		if (shown.length < body.length) lines.push(`[truncated: ${body.length - shown.length} more characters of this notice are not shown]`);
	}
	return lines.join("\n");
}

/** The first `max` UTF-16 code units, not ending in half of a surrogate pair. */
function cutHead(value: string, max: number): string {
	const end = max > 0 && value.charCodeAt(max - 1) >= 0xd800 && value.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
	return value.slice(0, end);
}

function describeAction(source: StorageReader, action: SessionStopActionDto, budget: { remaining: number }, conversationId: string): string {
	const scope = action.scope;
	// Each receiver is told only its own part of the action: its Turns, commands, reminders and folded notices; the Flows only to Captain.
	const own = ownPartOfAction(source, action, conversationId);
	const label = action.kind === "kill" ? "Kill" : "Stop";
	const lines = [`Session ${label} requested by ${action.requested_by.kind} at ${action.requested_at} (action ${action.stop_action_id}).`, "This report covers your conversation only."];
	const roles = (role: PlannedTurn["role"]) => own.stopped_turns.filter((turn) => turn.role === role).length;
	lines.push(own.turn_ids.length === 0
		? "No Turn of yours was running."
		: `Turns ended: ${own.turn_ids.length} (Captain ${roles("captain")}, Teammate ${roles("teammate")}, Nimbling ${roles("nimbling")}, graph node ${roles("node")}): ${own.turn_ids.join(", ")}.`);
	if (own.flow_run_ids.length > 0) lines.push(`Flows cancelled: ${own.flow_run_ids.join(", ")}.`);
	if (own.recovery_flow_run_ids.length > 0) lines.push(`Flows that could have been recovered, recovery cancelled (their end is unchanged): ${own.recovery_flow_run_ids.join(", ")}.`);
	if (action.kind === "kill") {
		const ownRefs = new Set(own.process_refs);
		// A command the person has since confirmed as ended is resolved: it is no longer "not confirmed".
		const failed = action.steps.filter((step) => step.step_key.startsWith("process:") && ownRefs.has(step.step_key.slice("process:".length)) && (step.result === "failed" || step.result === "unknown_after_restart") && !step.resolved);
		lines.push(own.process_refs.length === 0
			? "No background command of yours was running."
			: `Background commands stopped: ${own.process_refs.join(", ")}${action.phase === "recorded" ? " (the cleanup was still running when this was written)" : ""}.`);
		if (failed.length > 0) lines.push(`Not confirmed stopped: ${failed.map((step) => `${step.step_key.slice("process:".length)} (${step.result})`).join(", ")}.`);
		lines.push(`Reminders removed: ${own.reminder_ids.length}.`);
	} else if (own.retained) {
		lines.push(`Still running, because a Stop leaves them alone: ${own.retained.background_shells} background command(s), ${own.retained.reminders} reminder(s). A reminder that comes due waits for your next message.`);
	}
	// The background Agents this Conversation started: told here, not again as notices.
	lines.push(...describeBackgroundRoundsOfAction(source, action.stop_action_id, conversationId, budget));
	if (own.folded_notice_commands.length > 0) lines.push(describeFoldedNotices(source, own.folded_notice_commands, budget));
	if (own.held_queues.length > 0) lines.push(`Queues held until the person releases them: ${own.held_queues.map((held) => held.queue_scope).join(", ")}.`);
	if (action.session_paused) lines.push("The Session was paused and stays paused.");
	return lines.join("\n");
}
