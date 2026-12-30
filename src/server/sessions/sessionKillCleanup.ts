import type { JsonObject } from "../../core";
import { reconcileTerminalScratchScopes, stopShellProcessRecordingFacts } from "../../execution";
import {
	cancelSessionKillRemindersInTx,
	completeSessionKillInTx,
	readSessionExecutionStateSync,
	readSessionKillInProgressSync,
	readSessionStopActionSync,
	readShellProcessEndConfirmationSync,
	recordSessionStopStepInTx,
	recordShellProcessStopSucceeded,
	type SessionDbHandle,
	type SessionStopActionDto,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { shellProcessLaunchingOperationId } from "../readModel/detailDtos";
import { publishShellProcessUpdated } from "../operations/operationShell";
import { deliverAgentSpawnNoticesAndKick, deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "../captain/captainRuntimeNotices";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../captain/captainFlowTerminalNotices";
import { checkCaptainReminders } from "../runtime/reminderWatch";
import { wakeSessionExecution } from "./sessionExecutionCommands";
import { abortCancelledFlowRuns, hostFacts } from "./sessionStopCommands";
import { shellProcessHostStartedAtMs } from "../operations/shellProcessRuntimeState";

/**
 * The physical half of a Session Kill. The Kill's transaction (session-stop-fact-owner.ts)
 * already fenced everything: the Flows are cancelled, the Turns ended, every command carries its stop mark, new starts and the notice
 * scans are held off. What is left is to make that true in the world, in a fixed order:
 *
 *   1. the Agents: every Turn the Kill ended is told to stop in memory (Captain's execution control, the Agents' model cancellation),
 *      each written as a `turn:<id>` step, `done` when this host still ran it, `not_running` when it did not;
 *   2. the commands, one by one, only after every Agent was told (so an Agent's end does not owe anyone a notice): `process:<ref>`,
 *      `done`, `already_ended` (the host no longer holds it: it ended by itself after the fence), or `failed`
 *      (`shell_process_kill_failed`, the same failure facts as every other Stop, so the Processes page shows it stop_failed and
 *      askable again);
 *   3. the reminders, whose outcome is written once (`cancelled` by this action; one that fired first keeps its `fired`);
 *   4. the completion step: `completed`, or `completed_with_failures` while a command is failed or unknown. It lifts the hold, even
 *      when a command could not be killed, so one stuck process does not lock the Session.
 *
 * Because the hold only made the entries answer "nothing" (no retry of their own), the cleanup kicks them once it has finished: the
 * Captain queue and the Agents' queues, the notice scans and the reminder timer. A paused Session is not kicked into running.
 * After a host restart the same Kill is finished without touching any process (`recoverSessionKillAtStartup`).
 */

/**
 * What a Retry of a Kill did and where the Kill stands afterwards, read after the work (never guessed from how many commands were asked):
 * `completed` (the Kill is complete and nothing is unresolved), `still_stalled` (the record is still unfinished and nothing runs it: a
 * write kept failing), `still_failed` (finished, but a command is still unresolved), `nothing_to_retry` (nothing was done and nothing is
 * unresolved), `still_running` (this host's cleanup is working on it).
 */
export type SessionKillRetryOutcome = {
	/** Commands asked to stop again, or taken up where the cleanup had stopped. */
	retried: number;
	/** The step keys this call wrote a new attempt of (commands, reminders, completion), in order. */
	steps_attempted: string[];
	phase: SessionStopActionDto["phase"];
	/** Commands still unresolved after the work. */
	unresolved: number;
	outcome: "completed" | "still_stalled" | "still_failed" | "nothing_to_retry" | "still_running";
};

/** What the Kill route needs from the cleanup phase; a replaceable interface, the route never reaches inside. */
export type SessionKillCleanupService = {
	/** Does the cleanup of a Kill that was just recorded (stop Agent runs, kill commands, remove reminders) and finishes it. */
	run(stopActionId: string): Promise<void>;
	/** Redoes the failed steps of a finished Kill, or runs again a Kill still recorded that nothing runs; answers how many commands it took up. */
	retry(stopActionId: string): Promise<SessionKillRetryOutcome>;
	/** Whether this process is running that Kill's cleanup right now. Left out: assumed running. */
	isRunning?(stopActionId: string): boolean;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type StepOutcome = { result: "done" | "not_running" | "already_ended" | "failed" | "unknown_after_restart"; detail?: JsonObject };

export function createSessionKillCleanupService(context: AppServerContext): SessionKillCleanupService {
	const running = new Map<string, Promise<void>>();
	const retrying = new Map<string, Promise<SessionKillRetryOutcome>>();
	const service: SessionKillCleanupService = {
		isRunning: (stopActionId) => running.has(stopActionId),
		run(stopActionId) {
			const existing = running.get(stopActionId);
			if (existing) return existing;
			// The first stretch (every Agent told to stop) runs before the first await, so it is done when the route returns.
			const work = runCleanup(context, stopActionId).finally(() => { running.delete(stopActionId); });
			running.set(stopActionId, work);
			return work;
		},
		retry(stopActionId) {
			const existing = retrying.get(stopActionId);
			if (existing) return existing;
			const work = retryOrResume(service, context, stopActionId).finally(() => { retrying.delete(stopActionId); });
			retrying.set(stopActionId, work);
			return work;
		},
	};
	return service;
}

/**
 * A Retry of a Kill that finished takes up its failed commands. A Kill still `recorded` that nothing in this process is running (its
 * cleanup stopped on a write that kept failing) is run again: it takes up where its steps stop, so nothing is done twice. The answer
 * is read from the record afterwards (what stands now), not from how many commands were asked: a Retry that could not write anything
 * says `still_stalled`, one that only had the reminders and the completion left says what it wrote.
 */
async function retryOrResume(service: SessionKillCleanupService, context: AppServerContext, stopActionId: string): Promise<SessionKillRetryOutcome> {
	const before = readSessionStopActionSync(context.db, stopActionId, hostFacts(context));
	if (before?.kind === "kill" && before.phase === "recorded" && service.isRunning?.(stopActionId))
		return retryOutcome(context, stopActionId, before, 0);
	let retried = 0;
	if (before?.kind === "kill" && before.phase === "recorded") {
		const processSteps = (steps: readonly { step_key: string }[]) => steps.filter((step) => step.step_key.startsWith("process:")).length;
		await service.run(stopActionId);
		const after = readSessionStopActionSync(context.db, stopActionId);
		retried = Math.max(0, processSteps(after?.steps ?? []) - processSteps(before.steps));
	} else {
		retried = (await retryFailedProcesses(context, stopActionId)).retried;
	}
	return retryOutcome(context, stopActionId, before, retried, service);
}

function retryOutcome(context: AppServerContext, stopActionId: string, before: SessionStopActionDto | undefined, retried: number, service?: SessionKillCleanupService): SessionKillRetryOutcome {
	const after = readSessionStopActionSync(context.db, stopActionId, hostFacts(context));
	if (!after) return { retried, steps_attempted: [], phase: "recorded", unresolved: 0, outcome: "still_stalled" };
	const attemptBefore = new Map((before?.steps ?? []).map((step) => [step.step_key, step.attempt]));
	const stepsAttempted = after.steps.filter((step) => (attemptBefore.get(step.step_key) ?? 0) < step.attempt).map((step) => step.step_key);
	const unresolved = after.resolution.unresolved;
	const outcome: SessionKillRetryOutcome["outcome"] = after.phase === "recorded"
		? (service ? (service.isRunning?.(stopActionId) ? "still_running" : "still_stalled") : "still_running")
		: unresolved > 0 ? "still_failed"
		: stepsAttempted.length === 0 ? "nothing_to_retry" : "completed";
	return { retried, steps_attempted: stepsAttempted, phase: after.phase, unresolved, outcome };
}

async function runCleanup(context: AppServerContext, stopActionId: string): Promise<void> {
	const action = readSessionStopActionSync(context.db, stopActionId);
	if (!action || action.kind !== "kill" || action.phase !== "recorded") return;
	const recorded = new Set(action.steps.map((step) => step.step_key));
	const at = () => context.now?.() ?? new Date().toISOString();
	const touched: string[] = [];
	// What the memory already did to each Turn: kept, so a failed write is not recorded as "this Turn was not running".
	const turnOutcomes = new Map<string, StepOutcome>();
	// Each command the cleanup asked to stop: kept, so a step whose write failed afterwards is recorded with what the stop really did.
	// A command not in the map was never asked.
	const processOutcomes = new Map<string, StepOutcome>();
	try {
		// 1. The Agents.
		const turnSteps = action.scope.turn_ids.filter((turnId) => !recorded.has(`turn:${turnId}`)).map((turnId) => ({ key: `turn:${turnId}`, outcome: abortTurn(context, turnId) }));
		for (const step of turnSteps) turnOutcomes.set(step.key, step.outcome);
		if (turnSteps.length > 0)
			context.db.transaction((tx) => { for (const step of turnSteps) recordStep(tx, stopActionId, step.key, step.outcome, at()); });
		// 2. The Flows' node commands, through the Flow runtime's own cancellation: only now that every Agent was told.
		await abortCancelledFlowRuns(context, action.scope.flow_run_ids, "Session Kill");
		// 3. The other commands, one at a time.
		for (const ref of action.scope.process_refs) {
			if (recorded.has(`process:${ref}`)) continue;
			const outcome = await killProcess(context, ref);
			processOutcomes.set(ref, outcome);
			context.db.transaction((tx) => recordStep(tx, stopActionId, `process:${ref}`, outcome, at()));
			touched.push(ref);
		}
		// 4 and 5. The reminders and the completion, in one transaction: the hold lifts together with the reminders' fate being decided.
		context.db.transaction((tx) => {
			if (!recorded.has("reminders")) {
				const reminders = cancelSessionKillRemindersInTx(tx, stopActionId, at());
				recordStep(tx, stopActionId, "reminders", { result: "done", detail: reminders }, at());
			}
			completeSessionKillInTx(tx, stopActionId, at());
		});
	} catch (error) {
		// The durable record stays the truth; a Kill that could not be finished is finished by the next start (or stays visible).
		console.error(`[nimblings] Session Kill cleanup ${stopActionId} did not finish:`, error);
		// A write failed (a full disk, a busy file) with the Session held: finish the Kill the way a restart would, so the Session is let
		// go. What was not reached is `failed` (this host still holds those commands, so Retry can ask them); if even this write fails the
		// Kill stays recorded and Retry runs the cleanup again.
		try {
			finishUnfinishedKill(context.db, stopActionId, at(), {
				// A command the cleanup asked to stop keeps what the stop really did (only the record of it failed); one it never reached was not tried.
				process: (ref): StepOutcome => {
					const asked = processOutcomes.get(ref);
					return asked
						? { ...asked, detail: { ...(asked.detail ?? {}), reason: "cleanup_write_failed", write_failed: true } }
						: { result: "failed", detail: { code: "cleanup_write_failed", message: message(error), not_attempted: true } };
				},
				// A Turn the memory really aborted says so (its end was done, only the record of it failed); one the host did not run is
				// `not_running` as it was; one not reached was not asked.
				turn: (turnId): StepOutcome => {
					const asked = turnOutcomes.get(`turn:${turnId}`);
					return asked
						? { ...asked, detail: { ...(asked.detail ?? {}), reason: "cleanup_write_failed", ...(asked.result === "done" ? { aborted_in_memory: true } : {}) } }
						: { result: "not_running", detail: { reason: "cleanup_write_failed" } };
				},
			});
		} catch (second) {
			console.error(`[nimblings] Session Kill ${stopActionId} could not be finished after the failure either:`, second);
			return;
		}
	}
	await afterCleanup(context, touched);
}

function recordStep(tx: Parameters<typeof recordSessionStopStepInTx>[0], stopActionId: string, stepKey: string, outcome: StepOutcome, at: string): void {
	recordSessionStopStepInTx(tx, { stop_action_id: stopActionId, step_key: stepKey, result: outcome.result, ...(outcome.detail ? { detail: outcome.detail } : {}), at });
}

/** Tells one Turn the Kill ended to stop in memory. `done` when this host still ran it. A Turn nobody runs is `not_running`, not a failure: its end is already durable. */
function abortTurn(context: AppServerContext, turnId: string): StepOutcome {
	let active = false;
	let error: string | undefined;
	try {
		if (context.captainInteractionService?.abortFencedTurn?.(turnId) === true) active = true;
	} catch (caught) { error = message(caught); }
	try {
		if ((context.agentRuntime?.abortFencedTurns([turnId]) ?? 0) > 0) active = true;
	} catch (caught) { error ??= message(caught); }
	if (active) return { result: "done" };
	return { result: "not_running", ...(error ? { detail: { error } } : {}) };
}

/**
 * Kills one command through the host. The failure facts are the ones every Stop keeps, so the Processes page shows a failure and may ask again.
 * What the host did (it stopped the command, or no longer holds it) and whether the record of its end was written are kept apart: a
 * confirmation that could not be written is `end_confirmation_not_written`, never a failed stop, and is not a reason to signal again (Retry
 * writes the confirmation when the host no longer holds the command). `stop_called` says whether the host was really asked to stop it.
 */
async function killProcess(context: AppServerContext, processRef: string): Promise<StepOutcome> {
	const controller = context.shellProcessController;
	if (!controller)
		return { result: "failed", detail: { code: "shell_process_controller_unavailable", stop_called: false, message: "This host has no process controller, so the command could not be asked to stop." } };
	try {
		// The host no longer holds it: it ended by itself after the Kill's fence, nothing is left to stop.
		// This host watched it end, the same fact as a Stop that succeeded: written down, so a later restart does not read it as unknown.
		if (controller.snapshot && controller.snapshot(processRef) === undefined) {
			const unwritten = tryRecordEnd(context, processRef);
			if (unwritten) return { result: "failed", detail: { code: "end_confirmation_not_written", stop_called: false, host_stopped: true, message: unwritten } };
			return { result: "already_ended", detail: { reason: "host_no_longer_holds", stop_called: false } };
		}
		const stopped = await stopShellProcessRecordingFacts(controller, processRef, "session_kill", context.now?.() ?? new Date().toISOString(), context.db);
		if (stopped.kind === "terminal") {
			if (stopped.confirmation_write_failed !== undefined)
				return { result: "failed", detail: { code: "end_confirmation_not_written", stop_called: true, host_stopped: true, status: stopped.stopResult.status, message: stopped.confirmation_write_failed } };
			return { result: "done", detail: { status: stopped.stopResult.status, escalated: stopped.stopResult.escalated, stop_called: true } };
		}
		return { result: "failed", detail: { code: "shell_process_kill_failed", stop_called: true, last_attempt: stopped.last_attempt } };
	} catch (error) {
		return { result: "failed", detail: { code: "shell_process_kill_failed", stop_called: true, last_attempt: "threw", message: message(error) } };
	}
}

/** Writes that this host saw the command end; the error text when the write failed, undefined when it is down. */
function tryRecordEnd(context: AppServerContext, processRef: string): string | undefined {
	try {
		recordShellProcessStopSucceeded(context.db, { process_ref: processRef, at: context.now?.() ?? new Date().toISOString() });
		return undefined;
	} catch (error) {
		return message(error);
	}
}

/**
 * Redoes the failed commands of a finished Kill, each as the next attempt of its own step. A command that is done or already ended is
 * never asked again (so a reused pid is never hit). A failed one the host no longer holds: ended by itself since (already_ended), or
 * the failure is older than this host, which then cannot say what became of it: it is left to "confirm it ended". An unknown step is
 * not retried here either.
 */
async function retryFailedProcesses(context: AppServerContext, stopActionId: string): Promise<{ retried: number }> {
	const action = readSessionStopActionSync(context.db, stopActionId);
	if (!action || action.kind !== "kill" || action.phase === "recorded") return { retried: 0 };
	const hostStartedAtMs = shellProcessHostStartedAtMs();
	const at = () => context.now?.() ?? new Date().toISOString();
	const touched: string[] = [];
	for (const step of action.steps) {
		if (!step.step_key.startsWith("process:") || step.result !== "failed") continue;
		const ref = step.step_key.slice("process:".length);
		const held = context.shellProcessController?.snapshot ? context.shellProcessController.snapshot(ref) !== undefined : true;
		let outcome: StepOutcome;
		if (held) outcome = await killProcess(context, ref);
		else {
			const confirmation = readShellProcessEndConfirmationSync(context.db, ref);
			if (!confirmation && Date.parse(step.recorded_at) < hostStartedAtMs) continue;
			if (!confirmation) recordShellProcessStopSucceeded(context.db, { process_ref: ref, at: at() });
			outcome = { result: "already_ended", detail: { reason: confirmation ? `end_confirmed_by_${confirmation.confirmed_by}` : "host_no_longer_holds" } };
		}
		context.db.transaction((tx) => recordStep(tx, stopActionId, step.step_key, outcome, at()));
		touched.push(ref);
	}
	if (touched.length > 0) await afterCleanup(context, touched);
	return { retried: touched.length };
}

/**
 * After a step's result is on record. The Processes page is told. Once the Kill is complete the entries that only answered
 * "nothing" while it was under way are kicked: the notice scans, the reminder timer, and (unless the Session is paused) the Captain queue,
 * the Agents' queues and the Flows. Each is its own try: one that fails must not stop the others.
 */
async function afterCleanup(context: AppServerContext, processRefs: readonly string[]): Promise<void> {
	const guard = (label: string, work: () => unknown) => {
		try {
			const result = work();
			if (result && typeof (result as Promise<unknown>).catch === "function") void (result as Promise<unknown>).catch((error: unknown) => console.error(`[nimblings] ${label} after Session Kill failed:`, error));
		} catch (error) {
			console.error(`[nimblings] ${label} after Session Kill failed:`, error);
		}
	};
	if (processRefs.length > 0)
		guard("Processes update", () => publishShellProcessUpdated(context, processRefs.map((ref) => shellProcessLaunchingOperationId(context, ref) ?? ref)));
	guard("Scratch cleanup", () => reconcileTerminalScratchScopes(context.db, context.scratchManager));
	if (readSessionKillInProgressSync(context.db)) return;
	guard("Notice scan", () => {
		deliverAgentSpawnNoticesAndKick(context);
		deliverCaptainRuntimeNoticesAndKick(context);
		deliverTeammateRuntimeNoticesAndKick(context);
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
	});
	guard("Reminder check", () => checkCaptainReminders(context));
	if (readSessionExecutionStateSync(context.db).status === "running") guard("Session wake", () => wakeSessionExecution(context));
}

/**
 * Finishes a Kill whose cleanup never finished because the host went down: called first in the startup sequence, before any queue,
 * notice scan, reminder timer or Flow recovery. This host holds none of the old processes, so the commands the Kill never reached are
 * `unknown_after_restart` (never killed by an old pid; the Processes page offers "confirm it ended"), the Turns it never wrote are
 * `not_running` (their end is already durable, nothing resumes them), the reminders are removed as always, and the completion step is
 * written, `completed_with_failures` when anything is unknown or failed. One transaction, idempotent: with no unfinished Kill it writes
 * nothing.
 */
export function recoverSessionKillAtStartup(db: SessionDbHandle, now?: () => string): number[] {
	const unfinished = readSessionKillInProgressSync(db);
	if (!unfinished) return [];
	return finishUnfinishedKill(db, unfinished.stop_action_id, now?.() ?? new Date().toISOString(), {
		process: { result: "unknown_after_restart", detail: { reason: "host_restarted" } },
		turn: { result: "not_running", detail: { reason: "host_restarted" } },
	});
}

/** Writes what a Kill never reached (the given result for each Turn and command), removes the reminders, and completes it. One transaction, idempotent. */
function finishUnfinishedKill(db: SessionDbHandle, stopActionId: string, at: string, remainder: { process: StepOutcome | ((ref: string) => StepOutcome); turn: StepOutcome | ((turnId: string) => StepOutcome) }): number[] {
	return db.transaction((tx) => {
		const action = readSessionStopActionSync(tx, stopActionId) as SessionStopActionDto;
		const recorded = new Set(action.steps.map((step) => step.step_key));
		if (action.phase !== "recorded") return [];
		const before = tx.sqlite.prepare("SELECT COALESCE(MAX(step_id),0) AS step_id FROM session_stop_action_steps WHERE stop_action_id=?").get(stopActionId) as { step_id: number };
		for (const turnId of action.scope.turn_ids)
			if (!recorded.has(`turn:${turnId}`)) recordStep(tx, action.stop_action_id, `turn:${turnId}`, typeof remainder.turn === "function" ? remainder.turn(turnId) : remainder.turn, at);
		for (const ref of action.scope.process_refs)
			if (!recorded.has(`process:${ref}`)) recordStep(tx, action.stop_action_id, `process:${ref}`, typeof remainder.process === "function" ? remainder.process(ref) : remainder.process, at);
		if (!recorded.has("reminders"))
			recordStep(tx, action.stop_action_id, "reminders", { result: "done", detail: cancelSessionKillRemindersInTx(tx, action.stop_action_id, at) }, at);
		completeSessionKillInTx(tx, action.stop_action_id, at);
		return (tx.sqlite.prepare("SELECT step_id FROM session_stop_action_steps WHERE stop_action_id=? AND step_id>? ORDER BY step_id").all(stopActionId, before.step_id) as { step_id: number }[]).map(row => row.step_id);
	});
}
