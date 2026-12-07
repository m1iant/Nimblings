import { captainScheduledReminderNoticeId, type JsonObject } from "../../core";
import { noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";
import type { CommandRequest } from "../commands/commandTypes";
import { assertCommandAdmissionInTx, CommandAdmissionRejectedError } from "../commands/commandStore";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { assertQueueManagementAdmissionInTx } from "../commands/queueManagementFactOwner";
import { readConversationRecoveryFactsSync } from "../conversations/conversationRecovery";
import { readFlowRunWorkProtectionSync } from "../flowRuns/nodeWorkCountPolicy";
import { readNoticeDeliveryStatusSync } from "../notices/noticeDeliveryOwedSql";
import { readFlowRunTerminalDeliveryStatusSync } from "../notices/captainFlowTerminalNoticeFactOwner";
import { readSessionStopActionSync } from "../sessions/sessionStopFactOwner";
import type { FrozenReopenReportItem } from "./reopenReportSchemas";
import type { StorageReader } from "../types";

export type ReopenReportAction = {
	action: "resume" | "abandon" | "continue" | "stop_run" | "release" | "confirm_ended" | "answer" | "retry_kill" | "open_conversation";
	command_type?: string; route_id?: "session_kill_retry";
	available: boolean; reason?: string;
	target: FrozenReopenReportItem["ids"] & { conversation_id: string };
	boundary_ref: FrozenReopenReportItem["boundary_ref"];
	expected_snapshot_event_seq?: number; expected_retryable_event_seq?: number;
};
type HandBackSource = { action_id: string; requested_by: JsonObject; at: string };
export type ReopenReportCurrent = {
	state: "open" | "resolved" | "informational"; code: string;
	evidence_refs: { event_seq?: number; step_id?: number; command_id?: string; item_id?: string }[];
	resolved_by?: { action: string; at: string; event_seq?: number; command_id?: string; actor: string | null; handed_back?: HandBackSource }
		| { handed_back: HandBackSource; action?: never; at?: never; actor?: never; event_seq?: never; command_id?: never };
};
type Event = { event_seq: number; event_type: string; occurred_at: string; payload_json: string; subject_id: string };
type View = { current: ReopenReportCurrent; actions: ReopenReportAction[] };

function afterBoundary(source: StorageReader, item: FrozenReopenReportItem, types: readonly string[]): Event | null {
	return source.sqlite.prepare(`SELECT event_seq,event_type,occurred_at,payload_json,subject_id FROM events
	 WHERE subject_id=? AND event_seq>? AND event_type IN (SELECT value FROM json_each(?)) ORDER BY event_seq LIMIT 1`)
		.get(item.ids.flow_run_id ?? item.object_id, item.boundary_ref.event_seq ?? 0, JSON.stringify(types)) as Event | null;
}

export function readReopenReportItemState(source: StorageReader, item: FrozenReopenReportItem,
	maxNodeRunsPerFlowRun?: number | null): View {
	const view: View = { current: { state: "informational", code: item.snapshot.runtime_fact, evidence_refs: [] }, actions: [] };
	const action = (name: ReopenReportAction["action"], commandType?: string): ReopenReportAction => ({
		action: name, ...(commandType ? { command_type: commandType } : {}), available: true,
		target: { ...item.ids, conversation_id: item.conversation_id }, boundary_ref: item.boundary_ref,
	});
	const navigate = action("open_conversation");
	const resolved = (code: string, event?: Event | null) => {
		view.current = { state: "resolved", code, evidence_refs: event ? [{ event_seq: event.event_seq }] : [] };
		if (event) {
			const stoppedBy = (JSON.parse(event.payload_json) as {stopped_by?:string|{kind?:string}}).stopped_by;
			view.current.resolved_by = {action:code,at:event.occurred_at,event_seq:event.event_seq,
			 actor:typeof stoppedBy === "string" ? stoppedBy : stoppedBy?.kind ?? null};
		}
	};
	const admit = (candidate: ReopenReportAction, request: CommandRequest) => {
		try { assertCommandAdmissionInTx(source, request); }
		catch (error) { if (!(error instanceof CommandAdmissionRejectedError)) throw error; candidate.available = false; candidate.reason = error.code; }
		return candidate;
	};
	const open = (code: string) => { view.current.state = "open"; view.current.code = code; };
	const base = { client_command_id: "read_only_reopen_report_capability" };
	switch (item.kind) {
		case "handback_step": {
			const old = source.sqlite.prepare("SELECT scope_json FROM reopen_handback_actions WHERE action_id=?").get(item.ids.handback_action_id!) as { scope_json: string } | null;
			const step = old ? (JSON.parse(old.scope_json) as import("./reopenHandbackPlan").ReopenHandBackPlan).steps.find(step => step.step_key === item.ids.step_key) : undefined;
			if (!step) { open("handback_step_missing"); break; }
			if (step.stage !== "handoff") return readReopenReportItemState(source, { ...item,
				kind: ({ resume: "interrupted_turn", continue: "paused_flow", release: "held_queue" } as const)[step.stage],
				object_id: step.object_id, boundary_ref: step.boundary_ref, ids: step.ids }, maxNodeRunsPerFlowRun);
			const handed = source.sqlite.prepare(`SELECT handoff.created_at FROM reopen_report_handoffs handoff JOIN events report ON report.event_seq=handoff.report_id,
			 json_each(report.payload_json,'$.items') member WHERE handoff.conversation_id=? AND json_extract(member.value,'$.object_id')=?`).get(item.conversation_id, item.object_id);
			if (handed) resolved("report_handed_back"); else open("not_attempted_host_reopened");
			break;
		}
		case "interrupted_turn": {
			const event = source.sqlite.prepare(`SELECT event_seq,event_type,occurred_at,payload_json,subject_id FROM events
			 WHERE caused_by_event_seq=? AND subject_id=? AND event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned') ORDER BY event_seq LIMIT 1`)
				.get(item.boundary_ref.event_seq, item.object_id) as Event | null;
			if (event) {
				const commandType=event.event_type === "turn.interrupted_retried" ? "turn.retry_interrupted" : "turn.abandon_interrupted";
				resolved(commandType,event);
				const command=source.sqlite.prepare(`SELECT command_id FROM commands WHERE status='applied' AND command_type=? AND target_turn_id=?
				 AND (command_type='turn.retry_interrupted' OR expected_retryable_event_seq=?) ORDER BY queue_seq LIMIT 1`).get(commandType,item.object_id,item.boundary_ref.event_seq) as {command_id:string}|null;
				if (command) {view.current.evidence_refs.push({command_id:command.command_id});view.current.resolved_by!.command_id=command.command_id;}
				break;
			}
			open("resume_pending");
			const facts = readConversationRecoveryFactsSync(source, item.conversation_id).pending_resume;
			const resume = action("resume", "turn.retry_interrupted");
			resume.available = facts?.source_turn_id === item.object_id && facts.retryable_event_seq === item.boundary_ref.event_seq && facts.can_resume;
			if (!resume.available) resume.reason = facts?.blockers[0]?.code ?? "turn_recovery_stale";
			const abandon = action("abandon", "turn.abandon_interrupted");
			abandon.expected_retryable_event_seq = item.boundary_ref.event_seq ?? undefined;
			view.actions.push(resume, admit(abandon, { ...base, command_type: "turn.abandon_interrupted", conversation_id: item.conversation_id,
				turn_id: item.object_id, expected_retryable_event_seq: item.boundary_ref.event_seq! }));
			break;
		}
		case "interrupted_node":
		case "paused_flow": {
			if (item.kind==="interrupted_node") {
				const link=source.sqlite.prepare(`SELECT event_seq,event_type,occurred_at,payload_json,subject_id FROM events
				 WHERE event_type='node_run.attempt_linked' AND caused_by_event_seq=? AND json_extract(payload_json,'$.previous_node_run_id')=? ORDER BY event_seq LIMIT 1`)
				 .get(item.boundary_ref.event_seq,item.object_id) as Event|null;
				if (link) {resolved("node_attempt_linked",link);break;}
			}
			const event = afterBoundary(source, item, ["flow_run.continued", "flow_run.terminal"]);
			if (event) { resolved(event.event_type === "flow_run.continued" ? "flow.continue" : "flow_terminal", event); break; }
			open(item.kind === "paused_flow" ? "flow_paused" : "attempt_interrupted");
			const protection = readFlowRunWorkProtectionSync(source, item.ids.flow_run_id!, maxNodeRunsPerFlowRun);
			const resume = admit(action("continue", "flow.continue"), { ...base, command_type: "flow.continue", flow_run_id: item.ids.flow_run_id! });
			if (protection?.can_resume === false) { resume.available = false; resume.reason = "flow_execution_limit"; }
			view.actions.push(resume, admit(action("stop_run", "flow.stop"), { ...base, command_type: "flow.stop", flow_run_id: item.ids.flow_run_id! }));
			break;
		}
		case "held_queue": {
			const queue = readCommandQueueStateSync(source, item.ids.queue_scope!);
			if (queue.hold?.command_id !== item.ids.command_id || queue.hold?.event_seq !== item.boundary_ref.event_seq) {
				const event = source.sqlite.prepare(`SELECT e.event_seq,e.event_type,e.occurred_at,e.payload_json,e.subject_id FROM events e
				 WHERE e.event_seq>? AND e.event_type='queue.released' AND json_extract(e.payload_json,'$.queue_scope')=? ORDER BY e.event_seq LIMIT 1`)
					.get(item.boundary_ref.event_seq, item.ids.queue_scope) as Event | null;
				resolved("queue.release", event);
				if (event && view.current.resolved_by) view.current.resolved_by.command_id = event.subject_id;
				break;
			}
			open("queue_held");
			const release = action("release", "queue.release");
			release.expected_snapshot_event_seq = queue.snapshot_event_seq;
			try { assertQueueManagementAdmissionInTx(source, { ...base, command_type: "queue.release", queue_scope: item.ids.queue_scope!, expected_snapshot_event_seq: queue.snapshot_event_seq }); }
			catch (error) { if (!(error instanceof CommandAdmissionRejectedError)) throw error; release.available = false; release.reason = error.code; }
			view.actions.push(release);
			break;
		}
		case "unknown_operation": {
			const process = source.sqlite.prepare("SELECT process_ref FROM shell_processes WHERE process_ref=?").get(item.object_id);
			if (!process) { view.current.code = "untracked_external_outcome_unknown"; break; }
			const ended = source.sqlite.prepare(`SELECT event_seq,event_type,occurred_at,payload_json,operation_id AS subject_id FROM events
			 WHERE event_type='shell_process.end_confirmed' AND operation_id=? ORDER BY event_seq LIMIT 1`).get(item.object_id) as Event | null;
			if (ended) { resolved("shell_process.confirm_ended", ended); break; }
			view.current.code = "process_outcome_unknown";
			break;
		}
		case "owed_notice":
		case "due_reminder": {
			const status = item.kind === "due_reminder" ? readNoticeDeliveryStatusSync(source, { kind: "runtime_notice", id: captainScheduledReminderNoticeId(item.object_id) })
				: item.ids.notice_kind === "flow" ? readFlowRunTerminalDeliveryStatusSync(source, item.ids.flow_run_id!)
					: readNoticeDeliveryStatusSync(source, { kind: item.ids.notice_kind as "runtime_notice" | "agent_spawn", id: item.ids.notice_id! });
			if (status.counted) {
				resolved("counting_delivery");
				const kind=item.ids.notice_kind ?? "runtime_notice";
				const table=kind==="flow"?"captain_flow_terminal_deliveries":kind==="agent_spawn"?"agent_spawn_deliveries":"captain_runtime_notice_deliveries";
				const key=kind==="flow"?"flow_run_id":kind==="agent_spawn"?"agent_spawn_id":"notice_id";
				const id=item.kind==="due_reminder"?captainScheduledReminderNoticeId(item.object_id):kind==="flow"?item.ids.flow_run_id:item.ids.notice_id;
				const carrier=source.sqlite.prepare(`SELECT delivery.item_id,delivery.created_at FROM ${table} delivery WHERE delivery.${key}=?
				 AND ${noticeCarrierCountsSql("delivery.item_id")} ORDER BY delivery.delivery_id LIMIT 1`).get(id!) as {item_id:string;created_at:string};
				view.current.evidence_refs=[{item_id:carrier.item_id}];
				view.current.resolved_by={action:"counting_delivery",at:carrier.created_at,actor:null};
			}
			else view.current.code = status.exhausted ? "delivery_exhausted" : "notice_owed";
			// No existing delivery command exists. An opening is a person's message or
			// an independently permitted Resume; navigation is not an action/ack.
			break;
		}
		case "pending_questionnaire": {
			const row = source.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(item.object_id) as { status: string };
			if (row.status !== "pending") {
				const event = source.sqlite.prepare(`SELECT event_seq,event_type,occurred_at,payload_json,subject_id FROM events
				 WHERE subject_kind='input_request' AND subject_id=? AND event_type IN ('input_request.answered','input_request.cancelled') ORDER BY event_seq LIMIT 1`).get(item.object_id) as Event | null;
				resolved(row.status === "answered" ? "input.answer" : "input_request.cancelled", event);
			} else { open("questionnaire_pending"); view.actions.push(admit(action("answer", "input.answer"), { ...base, command_type: "input.answer", input_request_id: item.object_id, answer: "" })); }
			break;
		}
		case "kill_step": {
			const step = readSessionStopActionSync(source, item.ids.stop_action_id!)?.steps.find(candidate => candidate.step_key === item.ids.step_key);
			if (step?.resolved) {
				resolved("kill_step_resolved");
				const latest=source.sqlite.prepare(`SELECT step_id,recorded_at FROM session_stop_action_steps WHERE stop_action_id=? AND step_key=? ORDER BY attempt DESC LIMIT 1`)
				 .get(item.ids.stop_action_id!,item.ids.step_key!) as {step_id:number;recorded_at:string};
				view.current.evidence_refs=[{step_id:latest.step_id}];
				view.current.resolved_by={action:"kill_step_resolved",at:latest.recorded_at,actor:null};
				break;
			}
			if (step?.confirm_ended_available && item.ids.step_key?.startsWith("process:")) {
				open("kill_process_unconfirmed");
				const confirm = action("confirm_ended", "shell_process.confirm_ended");
				confirm.target.operation_id = item.ids.step_key.slice(8); view.actions.push(confirm);
			} else if (step?.retryable) {
				open("kill_retry_available"); const retry = action("retry_kill"); retry.route_id = "session_kill_retry"; view.actions.push(retry);
			}
			break;
		}
		case "interrupted_background_turn": break;
	}
	view.actions.push(navigate);
	return view;
}
