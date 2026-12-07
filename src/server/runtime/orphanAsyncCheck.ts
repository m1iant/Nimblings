import { listOrphanAsyncSources, type StartupRecoveryResult, type OrphanAsyncSource } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { isCaptainReminderTimerArmed } from "./reminderWatch";
import { shellProcessHostStartedAtMs } from "../operations/shellProcessRuntimeState";

/**
 * The startup self-check of the async work (cleanup step S5a). It runs once, after `runCaptainStartupDeliveries` finished and the Captain
 * queues were kicked: before that "not registered yet" and "not told yet" are legal states. It gathers what this host's memory holds,
 * asks storage which async sources have lost their owner (`listOrphanAsyncSources`) and writes the answer to the log. It changes
 * nothing and never throws: a diagnosis must not stop a Session from starting.
 */
export function checkOrphanAsyncSourcesAfterStartup(
	context: AppServerContext,
	input: { recovery: Pick<StartupRecoveryResult, "agentTurnIds" | "flowRunIds"> | undefined; flowSchedulerRunning: boolean },
): OrphanAsyncSource[] {
	let found: OrphanAsyncSource[];
	try {
		const agents = context.agentRuntime;
		found = listOrphanAsyncSources(context.db, {
			phase: "settled",
			recovery: input.recovery ?? { agentTurnIds: [], flowRunIds: [] },
			heldProcessRefs: new Set(context.shellProcessController?.heldProcessRefs?.() ?? []),
			flowSchedulerRunning: input.flowSchedulerRunning,
			// A runtime that cannot tell is taken to hold the Turn: the check lists only what it can show is lost.
			holdsChildTurn: (turnId) => agents?.holdsChildTurn?.(turnId) ?? true,
			reminderTimerArmed: isCaptainReminderTimerArmed(context),
			hostStartedAtMs: shellProcessHostStartedAtMs(),
		});
	} catch (error) {
		console.error(`[nimblings] Session ${context.sessionId}: the startup check for async sources without an owner failed:`, error instanceof Error ? error.message : String(error));
		return [];
	}
	if (found.length > 0) {
		console.warn(`[nimblings] Session ${context.sessionId}: ${found.length} async source(s) have no owner after startup (diagnosis only, nothing was changed):\n${found.map((source) => `  ${source.kind} ${source.id}: ${source.reason}`).join("\n")}`);
	}
	return found;
}
