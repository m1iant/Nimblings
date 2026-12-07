import type { JsonObject } from "../../core";
import { submitCommandOwned } from "../commands/commandStore";
import { reopenConversationReminderSnapshotInTx } from "../conversations/conversationReopenPolicy";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { submitQueueManagementCommand } from "../commands/queueManagementFactOwner";
import { planReopenHandBackSync, type HandBackStep, type ReopenHandBackPlan, type ReopenHandBackSelection } from "./reopenHandbackPlan";
import { readSessionExecutionStateSync, notifySessionExecutionChanged } from "../sessions/sessionExecutionControl";
import { readSessionKillInProgressSync } from "../sessions/sessionStopDeferral";
import type { SessionDbHandle, StorageReader, StorageTransaction } from "../types";
import { newStorageId, nowIso, sha256Hex, stableJson } from "../utils";

export type HandBackStepResult = { step_id: number; step_key: string; attempt: number; result: "done" | "already_resolved" | "failed" | "not_attempted_host_reopened"; detail: JsonObject; recorded_at: string; resolved: boolean; retryable: boolean };
export type ReopenHandBackAction = {
	action_id: string; execution_epoch_id: string; client_command_id: string; requested_by: JsonObject; note: string | null;
	requested_at: string; scope: ReopenHandBackPlan; steps: HandBackStepResult[];
	phase: "recorded" | "completed" | "completed_with_failures" | "host_reopened";
};
export type HandBackRequest = ReopenHandBackSelection & { client_command_id: string; requested_by: JsonObject; note?: string; now?: string };
export type HandBackResult = { kind: "applied" | "already_applied"; action: ReopenHandBackAction }
	| { kind: "rejected"; code: string; message: string } | { kind: "conflict"; action_id: string };

export function readReopenHandBackSync(source: StorageReader, actionId: string): ReopenHandBackAction | null {
	const row = source.sqlite.prepare("SELECT * FROM reopen_handback_actions WHERE action_id=?").get(actionId) as {
		action_id: string; execution_epoch_id: string; client_command_id: string; requested_by_json: string; note: string | null; scope_json: string; requested_at: string;
	} | null;
	if (!row) return null;
	const scope = JSON.parse(row.scope_json) as ReopenHandBackPlan;
	const steps = (source.sqlite.prepare(`SELECT step_id,step_key,attempt,result,detail_json,recorded_at FROM reopen_handback_steps
	 WHERE action_id=? AND step_id IN (SELECT MAX(step_id) FROM reopen_handback_steps WHERE action_id=? GROUP BY step_key) ORDER BY step_id`).all(actionId, actionId) as Array<{
		step_id: number; step_key: string; attempt: number; result: HandBackStepResult["result"]; detail_json: string; recorded_at: string;
	}>).map(step => ({ step_id: step.step_id, step_key: step.step_key, attempt: step.attempt, result: step.result, recorded_at: step.recorded_at,
		detail: JSON.parse(step.detail_json) as JsonObject, resolved: step.result === "done" || step.result === "already_resolved", retryable: step.result === "failed" }));
	const current = source.sqlite.prepare("SELECT epoch_id FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get() as { epoch_id: string } | null;
	const phase = current?.epoch_id !== row.execution_epoch_id ? "host_reopened" : steps.length < scope.steps.length ? "recorded" : steps.some(step => step.result === "failed") ? "completed_with_failures" : "completed";
	if (phase === "host_reopened") for (const step of steps) step.retryable = false;
	return { action_id: row.action_id, execution_epoch_id: row.execution_epoch_id, client_command_id: row.client_command_id,
		note: row.note, requested_at: row.requested_at, requested_by: JSON.parse(row.requested_by_json), scope, steps, phase };
}

export function handBackAdmissionBlock(source: StorageReader, expectedEpoch?: string): string | undefined {
	const epoch = source.sqlite.prepare("SELECT epoch_id,close_started_event_seq FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get() as { epoch_id: string; close_started_event_seq: number | null } | null;
	if (!epoch || (expectedEpoch && epoch.epoch_id !== expectedEpoch)) return "handback_host_reopened";
	if (epoch.close_started_event_seq !== null) return "host_closing";
	if (readSessionExecutionStateSync(source).status !== "running") return "session_paused";
	if (readSessionKillInProgressSync(source)) return "session_kill_in_progress";
	return undefined;
}

/** Durable admission, separate from advancement so a reopened host can report the unfinished action without running it. */
export function recordReopenHandBackAction(db: SessionDbHandle, request: HandBackRequest): HandBackResult {
	return immediate(db, tx => {
		const { now: ignoredNow, ...identity } = request;
		const hash = sha256Hex(new TextEncoder().encode(stableJson(identity as unknown as JsonObject)));
		const old = tx.sqlite.prepare("SELECT action_id,request_hash FROM reopen_handback_actions WHERE client_command_id=?").get(request.client_command_id) as { action_id: string; request_hash: string } | null;
		if (old) return old.request_hash === hash ? { kind: "already_applied", action: readReopenHandBackSync(tx, old.action_id)! } : { kind: "conflict", action_id: old.action_id };
		const block = handBackAdmissionBlock(tx);
		if (block) return rejected(block);
		const scope = planReopenHandBackSync(tx, request);
		const id = newStorageId("handback");
		tx.sqlite.prepare(`INSERT INTO reopen_handback_actions(action_id,client_command_id,request_hash,execution_epoch_id,requested_by_json,note,scope_json,requested_at)
		 VALUES(?,?,?,?,?,?,?,?)`).run(id, request.client_command_id, hash, scope.execution_epoch_id!, stableJson(request.requested_by), request.note ?? null, JSON.stringify(scope), request.now ?? nowIso());
		return { kind: "applied", action: readReopenHandBackSync(tx, id)! };
	});
}

export function submitReopenHandBack(db: SessionDbHandle, request: HandBackRequest): HandBackResult {
	const admitted = recordReopenHandBackAction(db, request);
	if (admitted.kind !== "applied") return admitted;
	return runReopenHandBackAction(db, admitted.action.action_id, { now: request.now });
}

/** Only an explicit new action or Retry enters here. Startup never calls the executor. */
export function runReopenHandBackAction(db: SessionDbHandle, actionId: string, options: { retry?: boolean; now?: string } = {}): HandBackResult {
	const action = readReopenHandBackSync(db, actionId);
	if (!action) return rejected("handback_action_not_found");
	const block = handBackAdmissionBlock(db, action.execution_epoch_id);
	if (block) return rejected(block);
	for (const step of action.scope.steps) {
		const latest = readReopenHandBackSync(db, actionId)!.steps.find(result => result.step_key === step.step_key);
		if (latest && (!options.retry || latest.result !== "failed")) continue;
		advanceReopenHandBackStep(db, action, step, options.now ?? nowIso());
	}
	notifySessionExecutionChanged(db);
	return { kind: "applied", action: readReopenHandBackSync(db, actionId)! };
}

/** Each effect and its result share the identity check's write transaction. No await or kick between stages. */
export function advanceReopenHandBackStep(db: SessionDbHandle, action: ReopenHandBackAction, step: HandBackStep, at: string): void {
	try {
		immediate(db, tx => {
			const latest = latestStep(tx, action.action_id, step.step_key);
			if (latest && latest.result !== "failed") return;
			const block = handBackAdmissionBlock(tx, action.execution_epoch_id);
			if (block) throw new Error(block);
			if (step.stage === "handoff") {
				if (tx.sqlite.prepare("SELECT 1 FROM reopen_report_handoffs WHERE report_id=? AND conversation_id=?").get(step.report_id, step.conversation_id)) {
					recordStep(tx, action.action_id, step.step_key, "already_resolved", {}, at); return;
				}
				const reminderSnapshot = reopenConversationReminderSnapshotInTx(tx, step.conversation_id);
				tx.sqlite.prepare(`INSERT INTO reopen_report_handoffs(report_id,conversation_id,action_id,execution_epoch_id,after_event_seq,created_at)
				 VALUES(?,?,?,?,?,?)`).run(step.report_id, step.conversation_id, action.action_id, action.execution_epoch_id, action.scope.snapshot_event_seq, at);
				recordStep(tx, action.action_id, step.step_key, "done", reminderSnapshot, at); return;
			}
			if (!sameTarget(tx, step)) { recordStep(tx, action.action_id, step.step_key, "already_resolved", { reason: "The original boundary is no longer pending; a later pause or Hold is untouched." }, at); return; }
			const client = `handback:${action.action_id}:${step.step_key}:${(latest?.attempt ?? 0) + 1}`;
			const result = step.stage === "release"
				? submitQueueManagementCommand(db, { command_type: "queue.release", client_command_id: client, queue_scope: step.ids.queue_scope!, expected_snapshot_event_seq: readCommandQueueStateSync(tx, step.ids.queue_scope!).snapshot_event_seq, now: at })
				: submitCommandOwned(db, step.stage === "resume"
					? { command_type: "turn.retry_interrupted", client_command_id: client, conversation_id: step.conversation_id, turn_id: step.object_id, now: at }
					: { command_type: "flow.continue", client_command_id: client, flow_run_id: step.object_id, now: at });
			if (result.kind === "accepted" || result.kind === "idempotent") {
				if (result.command.status !== "applied") throw new Error(`Hand-back command was ${result.command.status}`);
				recordStep(tx, action.action_id, step.step_key, "done", { command_id: result.command.command_id, ...(result.command.applied_turn_id ? { turn_id: result.command.applied_turn_id } : {}) }, at);
			} else throw new Error(result.kind === "rejected" ? `${result.code}: ${result.message}` : "handback_command_conflict");
		});
	} catch (error) {
		// Rolling back the step rolls back its command too. A failed attempt can be retried independently.
		immediate(db, tx => recordStep(tx, action.action_id, step.step_key, "failed", { message: error instanceof Error ? error.message : String(error) }, at));
	}
}

function sameTarget(source: StorageReader, step: HandBackStep): boolean {
	if (step.stage === "release") {
		const hold = readCommandQueueStateSync(source, step.ids.queue_scope!).hold;
		return hold?.reason?.kind === "reopen" && hold.command_id === step.ids.command_id && hold.event_seq === step.boundary_ref.event_seq && hold.reason.epoch_id === step.boundary_ref.epoch_id;
	}
	if (step.stage === "resume") {
		const boundary = source.sqlite.prepare(`SELECT event_seq FROM events WHERE subject_id=? AND event_type='turn.interrupted_retryable' ORDER BY event_seq DESC LIMIT 1`).get(step.object_id) as { event_seq: number } | null;
		return boundary?.event_seq === step.boundary_ref.event_seq && !source.sqlite.prepare("SELECT 1 FROM events WHERE caused_by_event_seq=? AND event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')").get(step.boundary_ref.event_seq!);
	}
	const pause = source.sqlite.prepare(`SELECT event_seq FROM events WHERE subject_id=? AND event_type='flow_run.paused' ORDER BY event_seq DESC LIMIT 1`).get(step.object_id) as { event_seq: number } | null;
	const flowRun = source.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(step.object_id) as { status: string } | null;
	return pause?.event_seq === step.boundary_ref.event_seq && ["paused", "pausing"].includes(flowRun?.status ?? "") && !source.sqlite.prepare("SELECT 1 FROM events WHERE subject_id=? AND event_seq>? AND event_type IN ('flow_run.continued','flow_run.terminal')").get(step.object_id, step.boundary_ref.event_seq!);
}

const latestStep = (source: StorageReader, actionId: string, key: string) => source.sqlite.prepare("SELECT attempt,result FROM reopen_handback_steps WHERE action_id=? AND step_key=? ORDER BY attempt DESC LIMIT 1").get(actionId, key) as { attempt: number; result: string } | null;
function recordStep(tx: StorageTransaction, actionId: string, key: string, result: HandBackStepResult["result"], detail: JsonObject, at: string) {
	tx.sqlite.prepare("INSERT INTO reopen_handback_steps(action_id,step_key,attempt,result,detail_json,recorded_at) VALUES(?,?,?,?,?,?)").run(actionId, key, (latestStep(tx, actionId, key)?.attempt ?? 0) + 1, result, JSON.stringify(detail), at);
}
function immediate<T>(db: SessionDbHandle, run: (tx: StorageTransaction) => T): T {
	if (!db.transactionImmediate) throw new Error("Hand-back requires BEGIN IMMEDIATE");
	return db.transactionImmediate(run);
}
const rejected = (code: string): Extract<HandBackResult, { kind: "rejected" }> => ({ kind: "rejected", code,
	message: code === "handback_host_reopened" ? "This hand-back belongs to a previous host opening. Its unfinished steps were not resumed; use the new report." : code === "session_paused" ? "The Session is paused; continue it before handing work back." : code === "session_kill_in_progress" ? "A Session Kill is still cleaning up; wait before handing work back." : code });
