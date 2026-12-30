import {
	readFlowRunNoticeReopenBlockSync,
	readNoticeCommandReopenBlockSync,
	readNoticeSourceReopenBlockSync,
} from "../conversations/conversationReopenPolicy";
import { agentSpawnBackgroundSql } from "../../core";
import { agentNoticeReportedSql } from "../agents/agentSpawnNoticeRule";
import { readTeammateNoticeTurnBudgetSync } from "../agents/teammateNoticeTurnBudget";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { readNoticeCommandInterruptBlockSync, readNoticeSourceInterruptBlockSync, readRuntimeNoticeInterruptBlockSync } from "../conversations/conversationInterruptNoticePolicy";
import { readConversationRoomSync } from "../conversations/conversationRoom";
import { readSessionExecutionStateSync } from "../sessions/sessionExecutionControl";
import { reminderStopHeldSql, shellEndReportedSql, shellStopHeldSql, spawnStopHeldSql } from "./noticeHandoverRules";
import { noticeCallerSql, reminderNoticeIdSql, shellNoticeIdSql, shellNoticeSourceSql } from "./runtimeNoticeSources";
import { conversationDeferredSql, readSessionKillInProgressSync } from "../sessions/sessionStopDeferral";
import { MAX_NOTICE_DELIVERIES, noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";
import { readUnresolvedRetryableTurnIdSync } from "../conversations/namedAgentTurn";
import { readReminderNoticeFlowRunBlockSync } from "./reminderFlowPolicy";
import { readUndeliveredRuntimeNoticesForTurnSync } from "./captainRuntimeNoticeFactOwner";
import { readUndeliveredAgentSpawnNoticesForTurnSync } from "../agents/agentSpawnDeliveryFactOwner";
import type { SessionDbHandle, StorageReader } from "../types";

export type BackgroundOwnerFact = { kind: "captain" | "teammate"; conversation_id: string; teammate_id?: string };
export type BackgroundOriginFact = { operation_id?: string; turn_id?: string; item_id?: string; conversation_id?: string };
export type BackgroundNoticeReason = {
	kind: "reopen" | "stop" | "kill" | "interrupt" | "flow" | "node_room" | "turn_limit" | "queue_held" | "session_paused" | "reply_running" | "queued" | "delivery_exhausted" | "waiting_delivery";
	epoch_id?: string; conversation_id?: string; waiting_for?: "message_or_resume";
	command_id?: string; flow_run_id?: string; used?: number; limit?: number;
	flow_status?: string;
	resume_turn_id?: string; room_state?: "working" | "questionnaire" | "waiting_reply" | "interrupting";
};
export type BackgroundNoticeFact = {
	id: string; source_kind: "shell" | "reminder" | "spawn" | "flow"; source_id: string;
	title: string; created_at: string; recipient: BackgroundOwnerFact; origin: BackgroundOriginFact;
	state: "owed" | "queued" | "exhausted"; reasons: BackgroundNoticeReason[];
	delivery_attempts: number; command_id?: string;
};
type Source = Pick<SessionDbHandle, "sqlite" | "session">;
type SourceRow = {
	source_kind: BackgroundNoticeFact["source_kind"]; source_id: string; notice_key: string; title: string;
	conversation_id: string; actor_kind: "captain" | "teammate"; teammate_id: string | null;
	created_at: string; operation_id: string | null; turn_id: string | null; item_id: string | null;
	established_event_seq: number; terminal_event_seq: number | null; stop_held: number;
	attempts: number; counted: number; command_id: string | null; input_item_id: string | null;
};

// Page inventory, not the delivery eligibility scan: keep held sources, failed
// carriers and counted carriers whose notification input has not started yet.
// The source and carrier predicates remain the same predicates the writers use.
const notSettledSql = (kind: "runtime" | "spawn" | "flow", key: string) =>
	`NOT EXISTS (SELECT 1 FROM settled WHERE settled.kind='${kind}' AND settled.notice_key=${key})`;
const SOURCES = `
	SELECT 'shell' AS source_kind, process.process_ref AS source_id, ${shellNoticeIdSql("tool")} AS notice_key,
	       process.command AS title, caller.conversation_id, actor.actor_kind, actor.teammate_id,
	       ending.terminal_at AS created_at, tool.tool_invocation_id AS operation_id, caller.turn_id,
	       tool.source_tool_call_item_id AS item_id, started.event_seq AS established_event_seq,
	       NULL AS terminal_event_seq, ${shellStopHeldSql("caller", "ending")} AS stop_held
	FROM shell_processes process JOIN operations ending ON ending.operation_id=process.process_ref
	JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
	JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns caller ON caller.turn_id=call.turn_id JOIN actors actor ON actor.actor_id=caller.actor_id
	JOIN events started ON started.operation_id=process.process_ref AND started.event_type='operation.starting'
	WHERE ending.operation_status IN ('finished','crashed') AND ${shellEndReportedSql("process")}
	  AND ${shellNoticeSourceSql({ tool: "tool", callItem: "call_item", callerTurn: "caller", callerActor: "actor" })}
	  AND ${notSettledSql("runtime", shellNoticeIdSql("tool"))}
	UNION ALL
	SELECT 'reminder', reminder.reminder_id, ${reminderNoticeIdSql("reminder")}, reminder.note,
	       caller.conversation_id, actor.actor_kind, actor.teammate_id, reminder.outcome_at,
	       tool.tool_invocation_id, caller.turn_id, tool.source_tool_call_item_id, started.event_seq,
	       NULL, ${reminderStopHeldSql("caller", "reminder")}
	FROM reminders reminder JOIN tool_invocations tool ON tool.tool_invocation_id=reminder.reminder_id
	JOIN turns caller ON caller.turn_id=reminder.created_turn_id JOIN actors actor ON actor.actor_id=caller.actor_id
	JOIN events started ON started.operation_id=reminder.reminder_id AND started.event_type='operation.starting'
	WHERE reminder.outcome='fired' AND ${noticeCallerSql("caller", "actor")}
	  AND ${notSettledSql("runtime", reminderNoticeIdSql("reminder"))}
	UNION ALL
	SELECT 'spawn', spawn.agent_spawn_id, spawn.agent_spawn_id, COALESCE(json_extract(task.json_body,'$.text'),'Background agent task'),
	       caller.conversation_id, actor.actor_kind, actor.teammate_id, child.terminal_at,
	       spawn.agent_spawn_id, caller.turn_id, tool.source_tool_call_item_id, started.event_seq,
	       NULL, ${spawnStopHeldSql("caller", "child")}
	FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
	JOIN conversation_items task ON task.item_id=child.input_item_id
	JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
	JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns caller ON caller.turn_id=call.turn_id JOIN actors actor ON actor.actor_id=caller.actor_id
	WHERE child.status IN ('completed','failed','cancelled','interrupted') AND ${agentSpawnBackgroundSql("spawn")}
	  AND ${agentNoticeReportedSql("child")} AND ${noticeCallerSql("caller", "actor")}
	  AND ${notSettledSql("spawn", "spawn.agent_spawn_id")}
	UNION ALL
	SELECT 'flow', flow.flow_run_id, flow.flow_run_id, COALESCE(json_extract(snapshot.graph_json,'$.name'),'Flow result'),
	       captain_conversation.conversation_id, actor.actor_kind, actor.teammate_id, terminal.occurred_at,
	       NULL, NULL, NULL, started.event_seq, terminal.event_seq,
	       ${conversationDeferredSql("captain_conversation.conversation_id", { createdAtExpr: "flow.created_at" })}
	FROM events terminal JOIN flow_runs flow ON flow.flow_run_id=terminal.subject_id
	JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
	JOIN events started ON started.subject_kind='flow_run' AND started.subject_id=flow.flow_run_id AND started.event_type='flow_run.created'
	JOIN actors actor ON actor.actor_kind='captain' JOIN conversations captain_conversation ON captain_conversation.owner_actor_id=actor.actor_id
	WHERE terminal.event_type='flow_run.terminal' AND terminal.subject_kind='flow_run'
	  AND ${notSettledSql("flow", "flow.flow_run_id")}
`;
const DELIVERIES = `
	SELECT 'runtime' AS kind, given.notice_id AS notice_key, given.item_id, given.delivery_id, ${noticeCarrierCountsSql("given.item_id")} AS counts FROM captain_runtime_notice_deliveries given
	UNION ALL SELECT 'spawn', given.agent_spawn_id, given.item_id, given.delivery_id, ${noticeCarrierCountsSql("given.item_id")} FROM agent_spawn_deliveries given
	UNION ALL SELECT 'flow', given.flow_run_id, given.item_id, given.delivery_id, ${noticeCarrierCountsSql("given.item_id")} FROM captain_flow_terminal_deliveries given
`;

export function readBackgroundNoticeFactsSync(source: StorageReader): BackgroundNoticeFact[] {
	const rows = source.sqlite.prepare(`
		WITH deliveries AS MATERIALIZED (${DELIVERIES}), settled AS MATERIALIZED (
		  SELECT DISTINCT delivered.kind, delivered.notice_key FROM deliveries delivered
		  WHERE delivered.counts AND NOT EXISTS (
		    SELECT 1 FROM deliveries pending JOIN commands command ON command.input_item_id=pending.item_id
		    WHERE pending.kind=delivered.kind AND pending.notice_key=delivered.notice_key
		      AND pending.counts AND command.status='queued'
		      AND NOT EXISTS (SELECT 1 FROM turns started WHERE started.input_item_id=command.input_item_id)
		  )
		), sources AS (${SOURCES}), inventory AS (
		  SELECT sources.*,
		    (SELECT COUNT(*) FROM deliveries delivery WHERE delivery.notice_key=sources.notice_key AND delivery.kind=CASE sources.source_kind WHEN 'spawn' THEN 'spawn' WHEN 'flow' THEN 'flow' ELSE 'runtime' END) AS attempts,
		    EXISTS (SELECT 1 FROM deliveries delivery WHERE delivery.notice_key=sources.notice_key AND delivery.kind=CASE sources.source_kind WHEN 'spawn' THEN 'spawn' WHEN 'flow' THEN 'flow' ELSE 'runtime' END AND delivery.counts) AS counted,
		    (SELECT command.command_id FROM deliveries delivery JOIN commands command ON command.input_item_id=delivery.item_id
		     WHERE delivery.notice_key=sources.notice_key AND delivery.kind=CASE sources.source_kind WHEN 'spawn' THEN 'spawn' WHEN 'flow' THEN 'flow' ELSE 'runtime' END
		       AND delivery.counts AND command.status='queued'
		       AND NOT EXISTS (SELECT 1 FROM turns started WHERE started.input_item_id=command.input_item_id)
		     ORDER BY command.queue_seq LIMIT 1) AS command_id
		  FROM sources
		)
		SELECT inventory.*, command.input_item_id FROM inventory LEFT JOIN commands command ON command.command_id=inventory.command_id
		WHERE NOT counted OR inventory.command_id IS NOT NULL ORDER BY created_at, source_kind, source_id
	`).all() as SourceRow[];
	if (!rows.length) return [];
	const killing = readSessionKillInProgressSync(source), execution = readSessionExecutionStateSync(source);
	const conversations = new Map<string, {
		room: ReturnType<typeof readConversationRoomSync>;
		held: boolean;
		budget?: ReturnType<typeof readTeammateNoticeTurnBudgetSync>;
		running: boolean;
		runningTurnId?: string;
		inTurnRuntimeKeys?: Set<string>;
		inTurnSpawnKeys?: Set<string>;
		resumeTurnId?: string;
	}>();
	return rows.map(row => {
		let current = conversations.get(row.conversation_id);
		if (!current) {
			const runningTurn = source.sqlite.prepare(
				"SELECT turn_id FROM turns WHERE conversation_id=? AND status NOT IN ('completed','failed','cancelled','interrupted') ORDER BY created_at DESC LIMIT 1",
			).get(row.conversation_id) as { turn_id: string } | undefined;
			current = {
				room: readConversationRoomSync(source, row.conversation_id),
				held: readCommandQueueStateSync(source, `conversation:${row.conversation_id}`).held,
				resumeTurnId: readUnresolvedRetryableTurnIdSync(source, row.conversation_id),
				...(row.actor_kind === "teammate" ? { budget: readTeammateNoticeTurnBudgetSync(source, row.conversation_id) } : {}),
				running: Boolean(runningTurn),
				...(runningTurn ? { runningTurnId: runningTurn.turn_id } : {}),
			}; conversations.set(row.conversation_id, current);
		}
		const isInTurnInjectable = (() => {
			if (row.command_id || !current.runningTurnId || row.source_kind === "flow") return false;
			if (row.source_kind === "spawn") {
				current.inTurnSpawnKeys ??= new Set(
					readUndeliveredAgentSpawnNoticesForTurnSync(source, current.runningTurnId).map((n) => n.agent_spawn_id),
				);
				return current.inTurnSpawnKeys.has(row.notice_key);
			}
			current.inTurnRuntimeKeys ??= new Set(
				readUndeliveredRuntimeNoticesForTurnSync(source, current.runningTurnId).map((n) => n.notice_id),
			);
			return current.inTurnRuntimeKeys.has(row.notice_key);
		})();
		const reasons: BackgroundNoticeReason[] = [], exhausted = !row.counted && row.attempts >= MAX_NOTICE_DELIVERIES;
		if (exhausted) reasons.push({ kind: "delivery_exhausted" });
		else {
			if (killing) reasons.push({ kind: "kill" });
			if (row.stop_held) reasons.push({ kind: "stop" });
			const reopen = row.command_id
				? readNoticeCommandReopenBlockSync(source, { input_item_id: row.input_item_id })
				: row.source_kind === "flow"
					? readFlowRunNoticeReopenBlockSync(source, row.source_id, row.conversation_id)
					: readNoticeSourceReopenBlockSync(source, {
						kind: row.source_kind,
						source_id: row.source_id,
						conversation_id: row.conversation_id,
						established_event_seq: row.established_event_seq,
					});
			if (reopen) reasons.push({ kind: "reopen", epoch_id: reopen.epoch_id, conversation_id: row.conversation_id, waiting_for: "message_or_resume" });
			const flowRun = row.source_kind === "reminder" ? readReminderNoticeFlowRunBlockSync(source, row.notice_key) : undefined;
			if (flowRun) reasons.push({ kind: "flow", ...flowRun });
			const interrupt = row.command_id
				? readNoticeCommandInterruptBlockSync(source, { input_item_id: row.input_item_id })
				: row.source_kind === "shell" || row.source_kind === "reminder"
					? readRuntimeNoticeInterruptBlockSync(source, row.notice_key)
					: readNoticeSourceInterruptBlockSync(source, { kind: row.source_kind, source_id: row.source_id, conversation_id: row.conversation_id, established_event_seq: row.established_event_seq });
			if (interrupt || current.resumeTurnId) reasons.push({ kind: "interrupt", ...(interrupt ? { command_id: interrupt.command_id } : {}), ...(current.resumeTurnId ? { resume_turn_id: current.resumeTurnId } : {}) });
			if (current.room.kind !== "none") reasons.push({ kind: "node_room", flow_run_id: current.room.flow_run_id, room_state: current.room.kind });
			if (!isInTurnInjectable && !row.command_id && current.budget?.reached) reasons.push({ kind: "turn_limit", used: current.budget.used, limit: current.budget.limit });
			if (!isInTurnInjectable && current.held) reasons.push({ kind: "queue_held" });
			if (execution.status === "paused") reasons.push({ kind: "session_paused" });
			if (!isInTurnInjectable && current.running) reasons.push({ kind: "reply_running" });
			if (!reasons.length) reasons.push({ kind: row.command_id ? "queued" : "waiting_delivery" });
		}
		return {
			id: `${row.source_kind}:${row.source_id}${row.terminal_event_seq === null ? "" : `:${row.terminal_event_seq}`}`,
			source_kind: row.source_kind, source_id: row.source_id, title: row.title, created_at: row.created_at,
			recipient: { kind: row.actor_kind, conversation_id: row.conversation_id, ...(row.teammate_id ? { teammate_id: row.teammate_id } : {}) },
			origin: { conversation_id: row.conversation_id, ...(row.operation_id ? { operation_id: row.operation_id } : {}), ...(row.turn_id ? { turn_id: row.turn_id } : {}), ...(row.item_id ? { item_id: row.item_id } : {}) },
			state: exhausted ? "exhausted" : row.command_id ? "queued" : "owed", reasons, delivery_attempts: row.attempts,
			...(row.command_id ? { command_id: row.command_id } : {}),
		};
	});
}
