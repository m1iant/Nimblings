import { readSessionReopenReportsSync, type ReopenReportItem, type SessionReopenReport } from "./reopenReportReader";
import { readSessionExecutionStateSync } from "../sessions/sessionExecutionControl";
import { readSessionKillInProgressSync } from "../sessions/sessionStopDeferral";
import type { StorageReader } from "../types";

export type ReopenHandBackSelection = {
	report_ids?: number[];
	excluded_conversation_ids?: string[];
	excluded_items?: Array<{ report_id: number; kind: string; object_id: string; boundary_ref: ReopenReportItem["boundary_ref"] }>;
};
export type HandBackSection = SessionReopenReport["sections"][number] & {
	report_id: number; reopened_at: string; exit_kind: SessionReopenReport["exit_kind"]; excluded_item_keys: string[];
};
export type HandBackStep = {
	step_key: string; stage: "handoff" | "resume" | "continue" | "release";
	report_id: number; conversation_id: string; object_id: string;
	boundary_ref: ReopenReportItem["boundary_ref"]; ids: ReopenReportItem["object_ids"];
};
export type ReopenHandBackPlan = {
	snapshot_event_seq: number; execution_epoch_id: string | null;
	sections: HandBackSection[]; steps: HandBackStep[];
	turns: { captain: number; teammate: number; nimbling: number; total: number };
	flow_run_ids: string[]; reopen_held_queues: string[]; notice_conversation_ids: string[];
	estimated_parallel_turns: number; blockers: string[]; numbers_may_differ: true;
};
export const handBackItemKey = (item: { kind: string; object_id: string; boundary_ref: ReopenReportItem["boundary_ref"] }) =>
	JSON.stringify([item.kind, item.object_id, item.boundary_ref.epoch_id, item.boundary_ref.event_seq]);

/** A reopened step retains the exact target frozen by its original action. */
export function readOriginalHandBackStepSync(source: StorageReader, item: Pick<ReopenReportItem, "kind" | "object_ids">): HandBackStep | undefined {
	if (item.kind !== "handback_step") return undefined;
	const row = source.sqlite.prepare("SELECT scope_json FROM reopen_handback_actions WHERE action_id=?").get(item.object_ids.handback_action_id!) as { scope_json: string } | null;
	return row ? (JSON.parse(row.scope_json) as ReopenHandBackPlan).steps.find(step => step.step_key === item.object_ids.step_key) : undefined;
}

/** One read snapshot; the command freezes this same plan rather than maintaining another selection algorithm. */
export function planReopenHandBackSync(source: StorageReader, selection: ReopenHandBackSelection = {}): ReopenHandBackPlan {
	source.sqlite.exec("SAVEPOINT reopen_handback_plan");
	try { return plan(source, selection); }
	finally { source.sqlite.exec("RELEASE reopen_handback_plan"); }
}

function plan(source: StorageReader, selection: ReopenHandBackSelection): ReopenHandBackPlan {
	const read = readSessionReopenReportsSync(source, { include_resolved: true });
	const epoch = source.sqlite.prepare("SELECT epoch_id,close_started_event_seq FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get() as { epoch_id: string; close_started_event_seq: number | null } | null;
	if (selection.report_ids?.some(id => !read.reports.some(report => report.report_id === id))) throw new Error("handback_report_not_found");
	for (const id of selection.excluded_conversation_ids ?? []) {
		if (!read.reports.some(report => report.sections.some(section => section.conversation_id === id))) throw new Error("handback_conversation_not_found");
	}
	for (const excluded of selection.excluded_items ?? []) {
		if (!read.reports.find(report => report.report_id === excluded.report_id)?.sections.some(section => section.items.some(item => handBackItemKey(item) === handBackItemKey(excluded))))
			throw new Error("handback_item_not_found");
	}
	const sections: HandBackSection[] = [];
	for (const report of read.reports) {
		if (selection.report_ids && !selection.report_ids.includes(report.report_id)) continue;
		for (const section of report.sections) {
			if (selection.excluded_conversation_ids?.includes(section.conversation_id)) continue;
			const handed = source.sqlite.prepare("SELECT execution_epoch_id FROM reopen_report_handoffs WHERE report_id=? AND conversation_id=?").get(report.report_id, section.conversation_id) as { execution_epoch_id: string } | null;
			if (section.items.every(item => item.current.state === "resolved")) continue;
			const excluded = new Set((selection.excluded_items ?? []).filter(item => item.report_id === report.report_id).map(handBackItemKey));
			// A node cannot bypass an excluded Flow: both facts name the same Continue authority.
			const flowRuns = new Set(section.items.filter(item => excluded.has(handBackItemKey(item)) && item.kind === "paused_flow").map(item => item.object_ids.flow_run_id));
			for (const item of section.items) if (item.kind === "interrupted_node" && flowRuns.has(item.object_ids.flow_run_id)) excluded.add(handBackItemKey(item));
			// Handing over the paragraph once must not permanently omit an item the user excluded from that action.
			// Across openings, unfinished actions belong to their new report instead of borrowing the old handoff.
			if (handed && (handed.execution_epoch_id !== epoch?.epoch_id || !section.items.some(item => item.current.state !== "resolved"
				&& !excluded.has(handBackItemKey(item)) && ["interrupted_turn", "paused_flow", "held_queue", "handback_step"].includes(item.kind)))) continue;
			sections.push({ ...section, report_id: report.report_id, reopened_at: report.reopened_at, exit_kind: report.exit_kind, excluded_item_keys: [...excluded] });
		}
	}
	const role = (section: HandBackSection) => ["captain", "teammate", "nimbling"].indexOf(section.actor.actor_kind);
	sections.sort((a, b) => role(a) - role(b) || a.conversation_id.localeCompare(b.conversation_id) || a.report_id - b.report_id);
	const steps: HandBackStep[] = sections.map(section => ({ step_key: `handoff:${section.report_id}:${section.conversation_id}`, stage: "handoff", report_id: section.report_id,
		conversation_id: section.conversation_id, object_id: section.conversation_id, boundary_ref: { epoch_id: epoch?.epoch_id ?? null, event_seq: read.snapshot_event_seq }, ids: {} }));
	const resumes: HandBackStep[] = [], continues: HandBackStep[] = [], releases: HandBackStep[] = [];
	const noticeConversations = new Set<string>();
	for (const section of sections) for (const item of section.items) {
		if (section.excluded_item_keys.includes(handBackItemKey(item))) continue;
		if (item.current.state === "resolved") continue;
		const base = { report_id: section.report_id, conversation_id: section.conversation_id, object_id: item.object_id, boundary_ref: item.boundary_ref, ids: item.object_ids };
		if (item.kind === "interrupted_turn") resumes.push({ ...base, stage: "resume", step_key: `resume:${item.object_id}:${item.boundary_ref.event_seq}` });
		else if (item.kind === "paused_flow") continues.push({ ...base, stage: "continue", step_key: `continue:${item.object_id}:${item.boundary_ref.event_seq}` });
		else if (item.kind === "held_queue") {
			const reason = source.sqlite.prepare("SELECT payload_json FROM events WHERE event_seq=? AND event_type='queue.held'").get(item.boundary_ref.event_seq ?? -1) as { payload_json: string } | null;
			if (reason && JSON.parse(reason.payload_json).hold_reason?.kind === "reopen") releases.push({ ...base, stage: "release", step_key: `release:${item.object_ids.queue_scope}:${item.object_ids.command_id}` });
		} else if (item.kind === "handback_step") {
			const previous = readOriginalHandBackStepSync(source, item);
			if (previous && previous.stage !== "handoff") ({ resume: resumes, continue: continues, release: releases })[previous.stage].push({ ...previous, report_id: section.report_id });
		}
		if (item.kind === "owed_notice") noticeConversations.add(section.conversation_id);
	}
	for (const step of [...resumes, ...continues, ...releases]) if (!steps.some(prior => prior.step_key === step.step_key)) steps.push(step);
	const turns = { captain: 0, teammate: 0, nimbling: 0, total: 0 };
	for (const step of steps.filter(step => step.stage === "resume")) {
		const kind = sections.find(section => section.conversation_id === step.conversation_id)!.actor.actor_kind;
		if (kind === "captain" || kind === "teammate" || kind === "nimbling") turns[kind]++;
		turns.total++;
	}
	const blockers: string[] = [];
	if (!epoch || epoch.close_started_event_seq !== null) blockers.push("host_closing");
	if (readSessionExecutionStateSync(source).status !== "running") blockers.push("session_paused");
	if (readSessionKillInProgressSync(source)) blockers.push("session_kill_in_progress");
	return { snapshot_event_seq: read.snapshot_event_seq, execution_epoch_id: epoch?.epoch_id ?? null, sections, steps, turns,
		flow_run_ids: steps.filter(step => step.stage === "continue").map(step => step.object_id),
		reopen_held_queues: steps.filter(step => step.stage === "release").map(step => step.ids.queue_scope!), notice_conversation_ids: [...noticeConversations],
		estimated_parallel_turns: new Set([...steps.filter(step => step.stage === "resume").map(step => step.conversation_id), ...noticeConversations]).size,
		blockers, numbers_may_differ: true };
}
