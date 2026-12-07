import { SHELL_EXIT_LIVE_MESSAGE_ID_PREFIX } from "../../core";
import { shellStopFacts } from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { shellProcessLaunchingOperationId } from "../readModel/detailDtos";
import {
	observeManagedShellProcessNaturalExits,
	publishShellProcessUpdated,
} from "./operationShell";
import {
	createTargetUpdatedPush,
	runtimeRefsFromReadModelHint,
} from "../live/pushEvents";

/** Session-owned, event-driven delivery; the normalized writer decides fence order. */
export function createShellProcessExitObserver(
	context: AppServerContext,
): NonNullable<AppServerContext["shellProcessExitObserver"]> | undefined {
	const source = context.shellProcessNaturalExitSource;
	if (!source?.subscribeNaturalExits || !context.shellProcessCleanupService)
		return;
	let closed = false;
	let pending = false;
	// A lifecycle cleanup (Flow end, Turn interrupt, Session close, recovery) changes a process's stop facts in
	// memory: a stop begins, fails, is retried, lets go. Each change goes straight to open pages.
	const unsubscribeStopFacts = shellStopFacts.subscribe((processRef) => {
		if (closed) return;
		const launching = shellProcessLaunchingOperationId(context, processRef);
		if (launching) void publishShellProcessUpdated(context, launching);
	});
	let running: Promise<void> | undefined;
	let failure: unknown;

	async function consume(): Promise<void> {
		while (pending) {
			pending = false;
			try {
				const result = await observeManagedShellProcessNaturalExits(context);
				if (result.status !== "completed")
					throw new Error(result.error.message);
				failure = undefined;
				// A process whose ending was already stored (a Stop that wrote it first) changes nothing in
				// the database when the host finally lets go, so no event sequence marks it: announce it here.
				const launching = [
					...result.observed_process_refs,
					...result.skipped_process_refs,
				].flatMap((ref) => {
					const id = shellProcessLaunchingOperationId(context, ref);
					return id ? [id] : [];
				});
				if (launching.length > 0) await publishShellProcessUpdated(context, launching);
				if (result.latest_event_seq !== undefined && context.serverPushBus) {
					try {
						context.serverPushBus.publish(
							createTargetUpdatedPush({
								sessionId: context.sessionId,
								serverMessageId: `${SHELL_EXIT_LIVE_MESSAGE_ID_PREFIX}${context.sessionId}_${result.latest_event_seq}`,
								sentAt: context.now?.(),
								latestEventSeq: result.latest_event_seq,
								affectedTargets: result.read_model_hints.flatMap(
									runtimeRefsFromReadModelHint,
								),
								readModelHints: result.read_model_hints,
							}),
						);
					} catch (error) {
						console.error("[nimblings] Shell exit live update failed:", error);
					}
				}
			} catch (error) {
				// Snapshots remain owned for the next notification/retry. Never turn
				// a successfully committed launcher into a failed ToolInvocation.
				failure = error;
				console.error(
					`[nimblings] Shell exit persistence failed for session ${context.sessionId}:`,
					error,
				);
			}
		}
	}

	function wake(): void {
		if (closed) return;
		pending = true;
		if (running) return;
		schedule();
	}

	function schedule(): void {
		running = Promise.resolve()
			.then(consume)
			.finally(() => {
				running = undefined;
				// An already admitted notification must drain even if close detached
				// the source between consume finishing and this promise settling.
				if (pending) schedule();
			});
	}

	async function waitForIdle(): Promise<void> {
		while (running) await running;
		if (failure !== undefined) throw failure;
	}

	const unsubscribe = source.subscribeNaturalExits(wake);
	return {
		wake,
		waitForIdle,
		async close() {
			closed = true;
			unsubscribe();
			unsubscribeStopFacts();
			await waitForIdle();
		},
	};
}
