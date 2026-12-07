import { captainScheduledReminderNoticeId, captainShellExitNoticeId } from "../../core";
import { readBackgroundNoticeFactsSync } from "../notices/backgroundNoticeFacts";
import { readNoticeDeliveryStatusSync } from "../notices/noticeDeliveryOwedSql";
import { readFlowRunTerminalDeliveryStatusSync } from "../notices/captainFlowTerminalNoticeFactOwner";
import { readRuntimeTurnCutSync } from "../sessions/sessionRuntimeLifecycle";
import type { FrozenReopenReportItem } from "./reopenReportSchemas";
import type { StorageReader } from "../types";

type Item = FrozenReopenReportItem;
type Event = { event_seq: number; subject_id: string; payload_json: string };
export function captainReportConversation(source: StorageReader): string {
	const row = source.sqlite.prepare(`SELECT c.conversation_id FROM conversations c JOIN actors a ON a.actor_id=c.owner_actor_id
	 WHERE a.actor_kind='captain' ORDER BY c.conversation_id LIMIT 1`).get() as { conversation_id: string };
	return row.conversation_id;
}

export function makeReopenReportItem(source: StorageReader, kind: Item["kind"], objectId: string,
	ids: Item["ids"], origin: { turn_id?: string | null; tool_id?: string | null; conversation_id?: string } = {},
	boundary: Item["boundary_ref"] = { epoch_id: null, event_seq: null }): Item {
	const turn = origin.turn_id ? source.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(origin.turn_id) as { conversation_id: string } | null : null;
	return {
		kind, object_id: objectId, ids, conversation_id: origin.conversation_id ?? turn?.conversation_id ?? captainReportConversation(source),
		origin_turn_id: origin.turn_id ?? null, origin_tool_invocation_id: origin.tool_id ?? null,
		boundary_ref: boundary,
		snapshot: { boundary_kind: origin.turn_id ? readRuntimeTurnCutSync(source, origin.turn_id)?.boundary_kind ?? null : null,
			runtime_fact: kind, external_outcome: "not_applicable" },
	};
}

export function readReopenTurnItem(source: StorageReader, turnId: string): Item | undefined {
	const child = source.sqlite.prepare(`SELECT s.agent_spawn_id,e.event_seq FROM agent_spawns s JOIN events e
	 ON e.subject_kind='turn' AND e.subject_id=s.child_turn_id AND e.event_type='turn.terminal'
	 WHERE s.child_turn_id=? AND s.mode='background' AND json_extract(e.payload_json,'$.stopped_by.reason')='host_restart'
	 ORDER BY e.event_seq DESC LIMIT 1`).get(turnId) as { agent_spawn_id: string; event_seq: number } | null;
	if (child) {
		const item = makeReopenReportItem(source, "interrupted_background_turn", turnId,
			{ turn_id: turnId, agent_spawn_id: child.agent_spawn_id }, { turn_id: turnId }, { epoch_id: readRuntimeTurnCutSync(source, turnId)?.epoch_id ?? null, event_seq: child.event_seq });
		const caller = source.sqlite.prepare(`SELECT COALESCE(tool.direct_turn_id,model.turn_id) AS turn_id FROM tool_invocations tool
		 LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id WHERE tool.tool_invocation_id=?`).get(child.agent_spawn_id) as {turn_id:string|null}|null;
		item.origin_turn_id = caller?.turn_id ?? null; item.origin_tool_invocation_id = child.agent_spawn_id;
		item.snapshot.external_outcome = "unknown"; item.snapshot.unknown_reason = "child_effects_unobserved_after_restart";
		item.snapshot.runtime_fact = "interrupted";
		return item;
	}
	const boundary = source.sqlite.prepare(`SELECT event_seq,subject_id,payload_json FROM events
	 WHERE event_type='turn.interrupted_retryable' AND subject_kind='turn' AND subject_id=?
	 AND json_extract(payload_json,'$.epoch_id') IS NOT NULL ORDER BY event_seq DESC LIMIT 1`).get(turnId) as Event | null;
	if (!boundary) return undefined;
	const payload = JSON.parse(boundary.payload_json) as { epoch_id: string; boundary_kind: Item["snapshot"]["boundary_kind"] };
	const item = makeReopenReportItem(source, "interrupted_turn", turnId, { turn_id: turnId }, { turn_id: turnId },
		{ epoch_id: payload.epoch_id, event_seq: boundary.event_seq });
	item.snapshot = { boundary_kind: payload.boundary_kind, runtime_fact: "interrupted", external_outcome: "not_applicable" };
	return item;
}

export function readReopenFlowRunItem(source: StorageReader, flowRunId: string): Item | undefined {
	const pause = source.sqlite.prepare(`SELECT event_seq,subject_id,payload_json FROM events
	 WHERE event_type='flow_run.paused' AND subject_kind='flow_run' AND subject_id=?
	 AND json_extract(payload_json,'$.reason')='host_reopen' ORDER BY event_seq DESC LIMIT 1`).get(flowRunId) as Event | null;
	if (!pause) return undefined;
	const payload = JSON.parse(pause.payload_json) as { epoch_id: string };
	const item = makeReopenReportItem(source, "paused_flow", flowRunId, { flow_run_id: flowRunId }, {},
		{ epoch_id: payload.epoch_id, event_seq: pause.event_seq });
	item.snapshot.runtime_fact = "paused";
	return item;
}

export function readReopenNodeItem(source: StorageReader, nodeId: string): Item | undefined {
	const row = source.sqlite.prepare(`SELECT node.flow_run_id,turn.turn_id FROM node_runs node LEFT JOIN turns turn ON turn.node_run_id=node.node_run_id
	 WHERE node.node_run_id=? ORDER BY turn.turn_ordinal DESC LIMIT 1`).get(nodeId) as { flow_run_id: string; turn_id: string | null } | null;
	if (!row) return undefined;
	const pause = source.sqlite.prepare(`SELECT event.event_seq,event.subject_id,event.payload_json FROM events event,json_each(event.payload_json,'$.retry_node_run_ids') member
	 WHERE event.event_type='flow_run.paused' AND event.subject_kind='flow_run' AND event.subject_id=?
	 AND json_extract(event.payload_json,'$.reason')='host_reopen' AND member.value=? ORDER BY event.event_seq DESC LIMIT 1`).get(row.flow_run_id, nodeId) as Event | null;
	if (!pause) return undefined;
	const item = makeReopenReportItem(source, "interrupted_node", nodeId, { node_run_id: nodeId, flow_run_id: row.flow_run_id },
		{ turn_id: row.turn_id }, { epoch_id: JSON.parse(pause.payload_json).epoch_id, event_seq: pause.event_seq });
	item.conversation_id = captainReportConversation(source);
	item.snapshot.runtime_fact = "interrupted";
	return item;
}

export function readReopenHoldItem(source: StorageReader, commandId: string): Item | undefined {
	const row = source.sqlite.prepare(`SELECT e.event_seq,e.payload_json,c.target_conversation_id FROM events e
	 JOIN commands c ON c.command_id=e.subject_id WHERE e.subject_kind='command' AND e.subject_id=? AND e.event_type='queue.held'
	 AND json_extract(e.payload_json,'$.hold_reason.kind')='reopen'`).get(commandId) as { event_seq: number; payload_json: string; target_conversation_id: string | null } | null;
	if (!row) return undefined;
	const payload = JSON.parse(row.payload_json) as { queue_scope: string; hold_reason: { epoch_id: string } };
	const queued = source.sqlite.prepare(`SELECT command_id,input_item_id,target_conversation_id FROM commands WHERE queue_scope=? AND status='queued' ORDER BY queue_seq LIMIT 1`).get(payload.queue_scope) as {command_id:string;input_item_id:string|null;target_conversation_id:string|null} | null;
	const item = makeReopenReportItem(source, "held_queue", commandId, { command_id: commandId, queue_scope: payload.queue_scope,
		...(queued ? {source_command_id:queued.command_id,...(queued.input_item_id ? {input_item_id:queued.input_item_id}: {})} : {}) },
		{ conversation_id: row.target_conversation_id ?? queued?.target_conversation_id ?? undefined }, { epoch_id: payload.hold_reason.epoch_id, event_seq: row.event_seq });
	item.snapshot.runtime_fact = "held";
	return item;
}

export function readReopenUnknownItem(source: StorageReader, operationId: string): Item | undefined {
	const row = source.sqlite.prepare(`SELECT o.outcome,s.process_ref,t.tool_invocation_id,COALESCE(t.direct_turn_id,m.turn_id) AS turn_id,
	 ended.event_seq,ended.payload_json,detached.tool_invocation_id AS detached
	 FROM operations o LEFT JOIN shell_processes s ON s.process_ref=o.operation_id
	 LEFT JOIN tool_invocations t ON t.tool_invocation_id=COALESCE(s.origin_tool_invocation_id,o.operation_id)
	 LEFT JOIN model_calls m ON m.model_call_id=t.source_model_call_id
	 LEFT JOIN tool_invocation_detachments detached ON detached.tool_invocation_id=t.tool_invocation_id
	 JOIN events ended ON ended.operation_id=o.operation_id AND ended.event_type='operation.terminal'
	 WHERE o.operation_id=? AND (s.process_ref IS NOT NULL OR (detached.tool_invocation_id IS NOT NULL AND t.tool_id='tool:shell.exec'))
	 ORDER BY ended.event_seq DESC LIMIT 1`).get(operationId) as {
		outcome: string; process_ref: string | null; tool_invocation_id: string | null; turn_id: string | null;
		event_seq: number; payload_json: string; detached: string | null;
	} | null;
	if (!row || (row.process_ref && row.outcome !== "unknown" && !source.sqlite.prepare(`SELECT 1 FROM shell_processes
	 WHERE process_ref=? AND json_extract(diagnostics_json,'$.status')='stop_requested'
	 AND NOT EXISTS(SELECT 1 FROM events WHERE operation_id=? AND event_type='shell_process.end_confirmed')`).get(operationId, operationId))) return undefined;
	const operationCut = source.sqlite.prepare(`SELECT epoch.epoch_id FROM session_runtime_epochs epoch
	 JOIN events cut ON cut.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq)
	 JOIN json_each(cut.payload_json,'$.operation_ids') member ON member.value=?
	 WHERE epoch.ended_event_seq IS NOT NULL ORDER BY epoch.opened_event_seq DESC LIMIT 1`).get(operationId) as {epoch_id:string}|null;
	const item = makeReopenReportItem(source, "unknown_operation", operationId, { operation_id: operationId },
		{ turn_id: row.turn_id, tool_id: row.tool_invocation_id },
		{ epoch_id: operationCut?.epoch_id ?? null, event_seq: row.event_seq });
	// RuntimeBoundaryKind belongs to an actual Turn cut. A background process
	// has its own Operation identity but cannot invent a Turn's Shell boundary.
	item.snapshot = { boundary_kind: item.snapshot.boundary_kind, runtime_fact: row.process_ref ? "process_outcome_unknown" : "detached_untracked",
		external_outcome: "unknown", unknown_reason: row.process_ref ? "host_lost_process" : "host_lost_untracked_call" };
	return item;
}

export function readReopenReminderItem(source: StorageReader, reminderId: string): Item | undefined {
	const row = source.sqlite.prepare(`SELECT created_turn_id,conversation_id,due_at,outcome_at FROM reminders
	 WHERE reminder_id=? AND outcome='fired'`).get(reminderId) as { created_turn_id: string; conversation_id: string; due_at: string; outcome_at: string } | null;
	if (!row) return undefined;
	const item = makeReopenReportItem(source, "due_reminder", reminderId, { reminder_id: reminderId },
		{ turn_id: row.created_turn_id, tool_id: reminderId, conversation_id: row.conversation_id });
	item.snapshot = { boundary_kind: null, runtime_fact: "fired", external_outcome: "not_applicable", due_at: row.due_at, fired_at: row.outcome_at };
	return item;
}

export function readReopenQuestionItem(source: StorageReader, requestId: string): Item | undefined {
	const row = source.sqlite.prepare(`SELECT COALESCE(t.direct_turn_id,m.turn_id) AS turn_id FROM input_requests q
	 JOIN tool_invocations t ON t.tool_invocation_id=q.input_request_id LEFT JOIN model_calls m ON m.model_call_id=t.source_model_call_id
	 WHERE q.input_request_id=? AND q.status='pending'`).get(requestId) as { turn_id: string | null } | null;
	if (!row) return undefined;
	return makeReopenReportItem(source, "pending_questionnaire", requestId, { input_request_id: requestId }, { turn_id: row.turn_id, tool_id: requestId });
}

export function readReopenKillStepItem(source: StorageReader, stepId: number): Item | undefined {
	const row = source.sqlite.prepare(`SELECT stop_action_id,step_key,attempt,result FROM session_stop_action_steps WHERE step_id=?`).get(stepId) as {
		stop_action_id: string; step_key: string; attempt: number; result: string;
	} | null;
	if (!row) return undefined;
	const item = makeReopenReportItem(source, "kill_step", String(stepId), { stop_action_id: row.stop_action_id, step_key: row.step_key, step_id: stepId, attempt: row.attempt });
	item.snapshot.runtime_fact = row.result;
	item.snapshot.external_outcome = row.result === "unknown_after_restart" ? "unknown" : "not_applicable";
	return item;
}

/** Existing page inventory retains held sources; counting is still the delivery owner's rule. */
export function readReopenOwedNoticeItems(source: StorageReader): Item[] {
	return readBackgroundNoticeFactsSync(source).flatMap(notice => {
		const kind = notice.source_kind === "spawn" ? "agent_spawn" : notice.source_kind === "flow" ? "flow" : "runtime_notice";
		// The shell inventory joins its originating tool; that branch always has an operation_id.
		const key = notice.source_kind === "shell" ? captainShellExitNoticeId(notice.origin.operation_id!) : notice.source_kind === "reminder" ? captainScheduledReminderNoticeId(notice.source_id) : notice.source_id;
		const status = kind === "flow" ? readFlowRunTerminalDeliveryStatusSync(source, notice.source_id) : readNoticeDeliveryStatusSync(source, { kind, id: key });
		if (status.counted) return [];
		const item = makeReopenReportItem(source, "owed_notice", `${kind}:${key}`, { notice_kind: kind, notice_id: key,
			...(kind === "flow" ? { flow_run_id: notice.source_id } : {}),
			...(kind === "agent_spawn" ? { agent_spawn_id: notice.source_id } : {}),
			...(notice.source_kind === "reminder" ? { reminder_id: notice.source_id } : {}),
			...(notice.source_kind === "shell" ? { operation_id: notice.source_id } : {}),
		}, { turn_id: notice.origin.turn_id, tool_id: notice.origin.operation_id, conversation_id: notice.recipient.conversation_id });
		if (notice.source_kind === "shell") {
			const operation = source.sqlite.prepare("SELECT outcome FROM operations WHERE operation_id=?").get(notice.source_id) as {outcome:string|null};
			item.snapshot.external_outcome = operation.outcome === "unknown" ? "unknown" : "confirmed";
		}
		if (kind === "flow") item.ids.terminal_event_seq = (source.sqlite.prepare(`SELECT event_seq FROM events WHERE subject_kind='flow_run'
		 AND subject_id=? AND event_type='flow_run.terminal' ORDER BY event_seq DESC LIMIT 1`).get(notice.source_id) as {event_seq:number}|null)?.event_seq;
		item.snapshot.runtime_fact = status.exhausted ? "delivery_exhausted" : "notice_owed";
		return [item];
	});
}
