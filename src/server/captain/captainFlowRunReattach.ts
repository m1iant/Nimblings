import {
	completeReattachedToolInvocation,
	readOpenDetachedShellCalls,
	readReattachableCaptainFlowRuns,
	readSessionExecutionStateSync,
} from "../../storage";
import type { ToolResult } from "../../tools";
import { isSessionRuntimeClosingYield } from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { waitForCaptainFlowRun } from "./captainFlowRunWait";

const attached = new WeakMap<AppServerContext, Set<string>>();

/**
 * After a restart, a Captain graph.run whose Command was admitted keeps waiting
 * on that exact Command and Flow. Its result (the terminal result, or the
 * early return a runtime notice causes while the Flow still runs) is stored
 * once on the original ToolInvocation, then the Captain Turn continues from that
 * result. No Flow is created or restarted here.
 */
export function reattachCaptainFlowRunWaiters(context: AppServerContext, isClosing: () => boolean = () => false): Promise<void>[] {
	if (isClosing()) return [];
	let owned = attached.get(context);
	if (!owned) { owned = new Set(); attached.set(context, owned); }
	const waits: Promise<void>[] = [];
	for (const run of readReattachableCaptainFlowRuns(context.db)) {
		if (isClosing()) break;
		if (owned.has(run.tool_invocation_id)) continue;
		owned.add(run.tool_invocation_id);
		const ownedRuns = owned;
		waits.push((async () => {
			let result: ToolResult;
			try {
				result = await waitForCaptainFlowRun({ context, commandId: run.command_id, graphId: run.graph_id, turnId: run.turn_id, toolInvocationId: run.tool_invocation_id });
			} catch (error) {
				if (isClosing() || isSessionRuntimeClosingYield(error)) return;
				console.error("[nimblings] Captain FlowRun re-attach wait failed:", error);
				result = failedReattachedWait(context, run.command_id, run.graph_id);
			}
			// Closing releases this process only; the next host owns the same wait.
			if (result.completion === "deferred" || isClosing()) return;
			try {
				storeAndResume(context, run.tool_invocation_id, run.turn_id, result, "captain", isClosing);
			} catch (error) {
				// A failed result write is not a second, failed wait. Keep the call
				// open for retry, without replacing a successful wait's result.
				console.error("[nimblings] Captain FlowRun re-attach result could not be stored:", error);
			}
		})().finally(() => ownedRuns.delete(run.tool_invocation_id)));
	}
	return waits;
}

function failedReattachedWait(context: AppServerContext, commandId: string, graphId: string): ToolResult {
	let flowRunId: string | undefined;
	let status: string | undefined;
	try {
		const command = context.db.sqlite.prepare("SELECT applied_flow_run_id FROM commands WHERE command_id=? AND target_graph_id=?").get(commandId, graphId) as { applied_flow_run_id: string | null } | undefined;
		flowRunId = command?.applied_flow_run_id ?? undefined;
		if (flowRunId) {
			const flowRun = context.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=? /* reattached wait status */").get(flowRunId) as { status: string } | undefined;
			status = flowRun?.status;
		}
	} catch (error) { console.error("[nimblings] Captain FlowRun re-attach status could not be read:", error); }
	const text = `Waiting for ${flowRunId ? `Flow ${flowRunId}` : "the requested Flow"} failed after the host restarted because its stored state could not be read. ${status ? `The Flow's current status is ${status}.` : "The Flow's current status could not be read."} This wait has ended; the Flow itself was not stopped by this error. Its end will be reported to you separately.`;
	return { ok: false, summary: text, modelText: text,
		error: { code: "graph_run_wait_failed", message: text, retryable: false },
		structured: { command_id: commandId, graph_id: graphId, ...(flowRunId ? { flow_run_id: flowRunId } : {}), ...(status ? { status } : {}) } };
}

/**
 * Stores the one result of an open call and, when that put its Turn back in the queue, continues the Turn from it, in the runtime of
 * whoever the Turn belongs to: Captain's executor for Captain, the Agent runtime (the Teammate's own context and tools) for a Teammate.
 */
function storeAndResume(context: AppServerContext, toolInvocationId: string, turnId: string, result: ToolResult, caller: "captain" | "teammate" = "captain", isClosing: () => boolean = () => false): boolean {
	if (isClosing()) return false;
	const stored = completeReattachedToolInvocation(context.db, { tool_invocation_id: toolInvocationId, result, now: context.now?.() });
	if (!stored) return false;
	const turn = context.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string } | null | undefined;
	if (!isClosing() && turn?.status === "queued" && readSessionExecutionStateSync(context.db).status === "running") {
		if (caller === "teammate") {
			void context.agentRuntime?.drainTurn(turnId).catch((error: unknown) => console.error("[nimblings] Teammate Turn did not continue after its moved call was settled:", error));
		} else {
			context.captainInteractionService?.resumeAnsweredTurn?.(turnId);
		}
	}
	return true;
}

/**
 * A foreground shell.exec the user moved to the background, or the host handed back (Captain's or a Teammate's), whose result was never
 * stored (the host stopped between the moment and the result): recovery left it open instead of crashing it, and each such call gets
 * exactly one result here and its Turn goes on from it, in the runtime of the Turn's own agent. The end of the command is another
 * matter: it is a notice delivered by its own rules, and none comes for a command that was never tracked. The command itself died with the host or runs on untracked: no process was recorded for it, so the result says so honestly. A
 * call that has a result is no longer open, so a second run finds nothing. Returns how many calls it settled.
 */
export function settleDetachedShellCalls(context: AppServerContext, onSettled?: (toolInvocationId: string) => void): number {
	let settled = 0;
	for (const call of readOpenDetachedShellCalls(context.db)) {
		const handback = call.detached_by === "handback";
		const summary = handback
			? "Handed back to the background after handback_seconds, but the host restarted before the command was tracked."
			: "Moved to the background by the user, but the host restarted before the command was tracked.";
		const result: ToolResult = {
			ok: true,
			summary,
			structured: { moved_to_background: true, process_tracked: false, ...(handback ? { handed_back: true } : {}) },
			modelText: `${handback
				? "You set handback_seconds; the command was handed back to the background, but the host restarted before it was tracked."
				: "The user moved this command to the background (not a failure), but the host restarted before the command was recorded as a background process."} It is no longer tracked: it may still be running or may have ended with the host, and no end notice will come. Nothing was rerun. Check its effects (files, output) before relying on it or running it again.`,
		};
		if (storeAndResume(context, call.tool_invocation_id, call.turn_id, result, call.actor_kind)) { settled++; onSettled?.(call.tool_invocation_id); }
	}
	return settled;
}
