import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { readExcludedReopenHandBackItems, readReopenHandBackRestartItems } from "./reopenHandbackRecovery";
import { readCurrentRuntimeEpochSync, type RuntimeBoundarySnapshot } from "../sessions/sessionRuntimeLifecycle";
import { readOpenDetachedShellCalls } from "../operations/toolDetachmentFactOwner";
import { readReopenFlowRunItem, readReopenHoldItem, readReopenKillStepItem, readReopenReminderItem,
	readReopenNodeItem, readReopenOwedNoticeItems, readReopenTurnItem, readReopenUnknownItem } from "./reopenReportFacts";
import { reopenReportItemKey, reopenReportPayloadSchema, type FrozenReopenReportItem } from "./reopenReportSchemas";
import type { StorageReader } from "../types";

export type ReopenReportSample = {
	ended_epoch_id: string; opened_epoch_id: string; cut_event_seq: number; sampled_at: string;
	items: FrozenReopenReportItem[];
	due_reminder_ids: Set<string>; detached_call_ids: Set<string>; questionnaire_ids: Set<string>;
	covered: Set<string>;
};

/** Called synchronously after the epoch opens, before Kill or any recovered work starts. No clock or mutation. */
export function sampleSessionReopenReportSync(source: StorageReader): ReopenReportSample | undefined {
	const opened = readCurrentRuntimeEpochSync(source);
	if (!opened) return undefined;
	const ended = source.sqlite.prepare(`SELECT epoch.epoch_id,COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq) AS cut_event_seq
	 FROM session_runtime_epochs epoch WHERE epoch.ended_event_seq IS NOT NULL ORDER BY epoch.opened_event_seq DESC LIMIT 1`).get() as { epoch_id: string; cut_event_seq: number } | null;
	if (!ended) return undefined;
	const sampledAt = (source.sqlite.prepare("SELECT occurred_at FROM events WHERE event_seq=?").get(opened.opened_event_seq) as { occurred_at: string }).occurred_at;
	const covered = new Set<string>();
	for (const row of source.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='runtime_epoch.reopen_reported' ORDER BY event_seq").all() as { payload_json: string }[]) {
		for (const item of reopenReportPayloadSchema.parse(JSON.parse(row.payload_json)).items) covered.add(reopenReportItemKey(item));
	}
	const sample: ReopenReportSample = {
		ended_epoch_id: ended.epoch_id, opened_epoch_id: opened.epoch_id, cut_event_seq: ended.cut_event_seq, sampled_at: sampledAt,
		items: [], covered,
		due_reminder_ids: new Set((source.sqlite.prepare("SELECT reminder_id FROM reminders WHERE outcome IS NULL AND due_at<=? ORDER BY due_at,reminder_id").all(sampledAt) as { reminder_id: string }[]).map(row => row.reminder_id)),
		detached_call_ids: new Set(readOpenDetachedShellCalls(source).map(row => row.tool_invocation_id)),
		questionnaire_ids: new Set((source.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending' ORDER BY input_request_id").all() as { input_request_id: string }[]).map(row => row.input_request_id)),
	};
	// An interrupted startup wrote ordinary recovery facts but no report. Follow those
	// original cuts as well as the adjacent epoch; a new idle epoch must not erase them.
	const cuts = source.sqlite.prepare(`SELECT epoch.epoch_id,cut.payload_json FROM session_runtime_epochs epoch
	 JOIN events cut ON cut.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq)
	 WHERE epoch.ended_event_seq IS NOT NULL AND NOT EXISTS(SELECT 1 FROM events report
	 WHERE report.event_type='runtime_epoch.reopen_reported' AND report.subject_id=epoch.epoch_id)
	 ORDER BY epoch.opened_event_seq`).all() as { epoch_id: string; payload_json: string }[];
	const unsealed = new Set(cuts.map(row => row.epoch_id));
	for (const row of cuts) {
		const cut = JSON.parse(row.payload_json) as Partial<RuntimeBoundarySnapshot>;
		for (const turn of cut.turns ?? []) {
			if (!source.sqlite.prepare(`SELECT 1 FROM events resolved JOIN events boundary ON boundary.event_seq=resolved.caused_by_event_seq
			 WHERE boundary.subject_id=? AND boundary.event_type='turn.interrupted_retryable'
			 AND resolved.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')`).get(turn.turn_id))
				addReopenReportItems(sample, [readReopenTurnItem(source, turn.turn_id)]);
		}
		for (const nodeId of cut.node_run_ids ?? []) {
			if (!source.sqlite.prepare(`SELECT 1 FROM events WHERE event_type='node_run.attempt_linked' AND json_extract(payload_json,'$.previous_node_run_id')=?`).get(nodeId))
				addReopenReportItems(sample, [readReopenNodeItem(source, nodeId)]);
		}
		for (const operationId of cut.operation_ids ?? []) addReopenReportItems(sample, [readReopenUnknownItem(source, operationId)]);
	}
	for (const row of source.sqlite.prepare(`SELECT event.subject_id,event.payload_json FROM events event JOIN flow_runs flow ON flow.flow_run_id=event.subject_id
	 WHERE event.event_type='flow_run.paused' AND json_extract(event.payload_json,'$.reason')='host_reopen'
	 AND flow.status IN ('paused','pausing') ORDER BY event.event_seq`).all() as { subject_id: string; payload_json: string }[]) {
		if (unsealed.has(JSON.parse(row.payload_json).epoch_id)) addReopenReportItems(sample, [readReopenFlowRunItem(source, row.subject_id)]);
	}
	for (const row of source.sqlite.prepare(`SELECT subject_id,payload_json FROM events WHERE event_type='queue.held'
	 AND json_extract(payload_json,'$.hold_reason.kind')='reopen' ORDER BY event_seq`).all() as { subject_id: string; payload_json: string }[]) {
		const payload = JSON.parse(row.payload_json) as { queue_scope: string; hold_reason: { epoch_id: string } };
		if (unsealed.has(payload.hold_reason.epoch_id) && readCommandQueueStateSync(source, payload.queue_scope).hold?.command_id === row.subject_id)
			addReopenReportItems(sample, [readReopenHoldItem(source, row.subject_id)]);
	}
	// A fired row is immutable. Its stored due time and the earlier unsealed open
	// fact establish that it was already due on that reopen, rather than new work.
	for (const row of source.sqlite.prepare(`SELECT DISTINCT reminder.reminder_id FROM reminders reminder
	 JOIN events started ON started.operation_id=reminder.reminder_id AND started.event_type='operation.starting'
	 JOIN session_runtime_epochs epoch ON epoch.ended_event_seq IS NOT NULL
	 JOIN events opened ON opened.event_seq=epoch.opened_event_seq
	 WHERE reminder.outcome='fired' AND reminder.due_at<=opened.occurred_at AND started.event_seq<opened.event_seq
	 AND NOT EXISTS(SELECT 1 FROM events report WHERE report.event_type='runtime_epoch.reopen_reported'
	 AND json_extract(report.payload_json,'$.opened_epoch_id')=epoch.epoch_id)
	 ORDER BY reminder.due_at,reminder.reminder_id`).all() as { reminder_id: string }[])
		addReopenReportItems(sample, [readReopenReminderItem(source, row.reminder_id)]);
	for (const row of source.sqlite.prepare(`SELECT step_id FROM session_stop_action_steps step
	 WHERE json_extract(step.detail_json,'$.reason')='host_restarted' AND step.result='unknown_after_restart'
	 AND NOT EXISTS(SELECT 1 FROM events confirmed WHERE confirmed.event_type='shell_process.end_confirmed'
	 AND confirmed.operation_id=substr(step.step_key,9)) ORDER BY step_id`).all() as { step_id: number }[])
		addReopenReportItems(sample, [readReopenKillStepItem(source, row.step_id)]);
	addReopenReportItems(sample, readReopenOwedNoticeItems(source));
	addReopenReportItems(sample, readReopenHandBackRestartItems(source));
	// Only an explicit earlier exclusion may re-list an already reported, still-open boundary.
	// Preserve the original target identity; ordinary recovery facts keep their global deduplication.
	for (const item of readExcludedReopenHandBackItems(source)) {
		sample.covered.delete(reopenReportItemKey(item));
		addReopenReportItems(sample, [item]);
	}
	return sample;
}

/** Only call with the successful writer's returned identities, never a post-startup global scan. */
export function addReopenReportItems(sample: ReopenReportSample | undefined, items: readonly (FrozenReopenReportItem | undefined)[]): void {
	if (!sample) return;
	const existing = new Set(sample.items.map(reopenReportItemKey));
	for (const item of items) {
		if (!item) continue;
		const key = reopenReportItemKey(item);
		if (sample.covered.has(key) || existing.has(key)) continue;
		existing.add(key); sample.items.push(item);
	}
}

export function collectReopenReminderResultsSync(source: StorageReader, sample: ReopenReportSample | undefined, firedIds: readonly string[]): void {
	if (!sample) return;
	const offline = new Set(firedIds.filter(id => sample.due_reminder_ids.has(id)));
	addReopenReportItems(sample, [...offline].map(id => readReopenReminderItem(source, id)));
	addReopenReportItems(sample, readReopenOwedNoticeItems(source).filter(item => item.ids.reminder_id && offline.has(item.ids.reminder_id)));
}

export function collectReopenDetachedResultSync(source: StorageReader, sample: ReopenReportSample | undefined, invocationId: string): void {
	if (sample?.detached_call_ids.has(invocationId)) addReopenReportItems(sample, [readReopenUnknownItem(source, invocationId)]);
}

export function collectReopenKillResultsSync(source: StorageReader, sample: ReopenReportSample | undefined, stepIds: readonly number[]): void {
	if (sample) addReopenReportItems(sample, stepIds.map(id => readReopenKillStepItem(source, id)));
}

export function collectReopenRecoveryResults(sample: ReopenReportSample | undefined, items: readonly FrozenReopenReportItem[] = []): void {
	addReopenReportItems(sample, items.filter(item => item.kind !== "pending_questionnaire" || Boolean(sample?.questionnaire_ids.has(item.object_id))));
}
