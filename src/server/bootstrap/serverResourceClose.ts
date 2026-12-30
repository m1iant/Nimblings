import {
	type BackgroundFlowRunRuntimeDrainer,
	type FlowRunModelCancellationRegistry,
	ExecutionIntentionalYieldError,
	SESSION_RUNTIME_CLOSING_MESSAGE,
} from "../../execution";
import type { ModelCancellationToken } from "../../model";
import {
	beginSessionRuntimeClose,
	closeSessionDb,
	completeSessionRuntimeClose,
	shutdownSessionExecutionGate,
	type SessionDbHandle,
} from "../../storage";
import { toolInvocationIdForShellProcessRef } from "../../tools";
import { closePhase } from "./closePhases";
import type { AppServerContext } from "./contextTypes";
import type { AppServerNodeHttpListener } from "../http/nodeListener";
import { ReplayAppServerListenerCloseError } from "../http/replayRequestWork";
import { detachWorkspaceMcpContext } from "../runtime/workspaceMcpRuntime";

const PRODUCT_DRAINER_STOP_TIMEOUT_MS = 10_000;
const PRODUCT_AGENT_STOP_TIMEOUT_MS = 10_000;

/** These contexts were proved idle; never cancel live work or close the shared DB. */
export async function disposeReplacedProductSessionRuntime(runtime: ProductSessionRuntime): Promise<void> {
	detachWorkspaceMcpContext(runtime.context);
	const results = await Promise.allSettled([
		Promise.resolve().then(() => runtime.context.captainInteractionService?.dispose?.()),
		runtime.drainer?.stop(),
		runtime.agentRuntime.stop(),
		runtime.context.shellProcessExitObserver?.close(),
	]);
	if (results.some((result) => result.status === "rejected"))
		console.error("[nimblings] An idle replaced settings context reported a cleanup failure.");
}

export type ProductSessionRuntime = {
	startupWork?: Promise<void>;
	db: SessionDbHandle;
	context: AppServerContext;
	drainer?: BackgroundFlowRunRuntimeDrainer;
	agentRuntime: NonNullable<AppServerContext["agentRuntime"]>;
	modelCancellationRegistry: FlowRunModelCancellationRegistry;
	now(): string;
};


export async function closeProductSessionRuntime(
	runtime: ProductSessionRuntime,
	input: {
		sessionId: string;
		sessions: Map<string, ProductSessionRuntime>;
	},
): Promise<void> {
	const phase = (name: string, detail = "") => console.info(`[nimblings] close ${input.sessionId}: ${name}${detail ? ` ${detail}` : ""}`);
	phase("start");
	beginSessionRuntimeClose(runtime.db);
	shutdownProductSessionExecutionWaiters(runtime.context);
	// Flow nodes (model calls and foreground ShellNode/ToolNode commands) are cancelled before any join, as Replay close does.
	if (!runtime.modelCancellationRegistry.cancelAll) {
		throw new Error("Product Flow cancellation registry does not support structured shutdown.");
	}
	const flowRunExecutionsBefore = runtime.modelCancellationRegistry.activeCount();
	const cancelled = runtime.modelCancellationRegistry.cancelAll({ reason: "shutdown" });
	phase("flow cancellation sent", `active=${flowRunExecutionsBefore} cancelled=${cancelled}`);
	// Install rejection handlers on all writers immediately. One failing join
	// must not leave another writer unobserved or skip the last resource check.
	const stopping = Promise.allSettled([
		Promise.resolve().then(() => waitForCaptainShutdown(runtime.context, runtime.startupWork)),
		Promise.resolve().then(() => runtime.drainer?.stop({ timeoutMs: PRODUCT_DRAINER_STOP_TIMEOUT_MS }) ?? "stopped" as const),
		Promise.resolve().then(() => runtime.agentRuntime.stop({ timeoutMs: PRODUCT_AGENT_STOP_TIMEOUT_MS })),
	] as const);
	const cleanupErrors: unknown[] = [];
	await cleanupProductSessionShellProcesses(runtime.context).catch((error: unknown) => cleanupErrors.push(error));
	const [captainResult, drainerResult, agentResult] = await stopping;
	// Writers may have handed back a child or retained a result while stopping.
	// Only this pass, after every join, can prove that closing the DB is safe.
	await cleanupProductSessionShellProcesses(runtime.context).catch((error: unknown) => cleanupErrors.push(error));
	const captainStopped = captainResult.status === "fulfilled" && captainResult.value;
	const drainerStopResult = drainerResult.status === "fulfilled" ? drainerResult.value : "failed";
	const agentStopResult = agentResult.status === "fulfilled" ? agentResult.value : undefined;
	for (const result of [captainResult, drainerResult, agentResult]) if (result.status === "rejected") cleanupErrors.push(result.reason);
	phase("drainer and Captain settled", `drainer=${drainerStopResult} captain=${captainStopped ? "idle" : "busy"}`);
	if (drainerStopResult === "stopped" && agentStopResult?.status === "stopped" && captainStopped && cleanupErrors.length === 0) {
		await closePhase(`${input.sessionId} shell exit observer`, () => runtime.context.shellProcessExitObserver?.close());
		runtime.context.scratchManager?.disposeAll();
		detachWorkspaceMcpContext(runtime.context);
		completeSessionRuntimeClose(runtime.db);
		await closePhase(`${input.sessionId} database`, () => closeSessionDb(runtime.db));
		input.sessions.delete(input.sessionId);
		phase("database closed");
		return;
	}

	// The writer is still active: the database is not closed under it and the close does not report success. The Session stays registered, so a
	// later close can retry.
	const owners = [
		drainerStopResult === "stopped" ? undefined : `FlowRun drainer (${drainerStopResult}), Flow executions still registered: ${runtime.modelCancellationRegistry.activeCount()}`,
		agentStopResult?.status === "stopped" ? undefined : `Agent Turns: ${agentStopResult?.remainingTurnIds.join(", ") || "unknown"}`,
		captainStopped ? undefined : "Captain interaction or startup work",
		...cleanupErrors.map((error) => error instanceof Error ? error.message : String(error)),
	].filter((owner) => owner !== undefined);
	const message = `Timed out stopping runtime work for session ${input.sessionId}; the database stays open. Remaining owners: ${owners.join("; ")}.`;
	console.error(`[nimblings] ${message}`);
	throw new AggregateError(cleanupErrors, message);
}

async function closeReplayProductSessionRuntime(
	runtime: ProductSessionRuntime,
	input: {
		sessionId: string;
		sessions: Map<string, ProductSessionRuntime>;
	},
): Promise<void> {
	shutdownProductSessionExecutionWaiters(runtime.context);
	await settleReplaySessionCloseTasks({
		cancelFlowWork() {
			if (!runtime.modelCancellationRegistry.cancelAll) {
				throw new Error(
					"Replay Flow cancellation registry does not support structured shutdown.",
				);
			}
			runtime.modelCancellationRegistry.cancelAll({ reason: "shutdown" });
		},
		stopDrainer: () =>
			runtime.drainer?.stop() ?? Promise.resolve("stopped" as const),
		stopSubagents: () => runtime.agentRuntime.stop(),
		waitForSubagents: () => runtime.agentRuntime.waitForIdle(),
		cleanupShell: () => cleanupProductSessionShellProcesses(runtime.context),
		disposeScratch: () => runtime.context.scratchManager?.disposeAll(),
		async closeDatabase() {
			await runtime.context.captainInteractionService?.waitForIdle?.();
			await runtime.context.shellProcessExitObserver?.close();
			detachWorkspaceMcpContext(runtime.context);
			await closeSessionDb(runtime.db);
			input.sessions.delete(input.sessionId);
		},
	});
}

/** Releases current-process checkpoints while retaining the durable Pause for reopen. */
export function shutdownProductSessionExecutionWaiters(context: AppServerContext): void {
	context.agentRuntime?.beginHostClose?.();
	context.captainInteractionService?.dispose?.(new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE));
	shutdownSessionExecutionGate(context.db, new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE));
}

async function waitForCaptainShutdown(context: AppServerContext, startupWork?: Promise<void>): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.all([context.captainInteractionService?.waitForIdle?.(), startupWork]).then(() => true),
			new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), PRODUCT_DRAINER_STOP_TIMEOUT_MS); }),
		]);
	} finally { if (timer) clearTimeout(timer); }
}

async function cleanupProductSessionShellProcesses(
	context: AppServerContext,
): Promise<void> {
	const failures: unknown[] = [];
	try {
		if (!context.shellProcessCleanupService) throw new Error("Product runtime shell cleanup service is unavailable.");
		const result = await context.shellProcessCleanupService.cleanupManagedProcesses({ reason: "session_close" });
		if ((result.failures?.length ?? 0) > 0) failures.push(new Error(`Product runtime shell cleanup reported ${result.failures!.length} failure(s).`));
	} catch (error) { failures.push(error); }
	const controller = context.shellProcessController;
	let ownedRefs: readonly string[] = [];
	try { ownedRefs = controller?.heldProcessRefs?.() ?? []; }
	catch (error) { failures.push(error); }
	// Foreground failures have no ShellProcess row. Stop only refs that this
	// Session can trace to its own shell.exec, through the existing controller.
	for (const processRef of ownedRefs) {
		try {
			const toolId = toolInvocationIdForShellProcessRef(processRef);
			if (!toolId) continue;
			const tool = context.db.sqlite.prepare("SELECT tool_id FROM tool_invocations WHERE tool_invocation_id=?").get(toolId) as { tool_id: string } | undefined;
			if (tool?.tool_id !== "tool:shell.exec") continue;
			const result = await controller!.stop({ processRef, signal: "SIGTERM" });
			if (result.status === "kill_failed") failures.push(new Error(`Product runtime still holds shell ${processRef}; its exit is unconfirmed.`));
		} catch (error) { failures.push(error); }
	}
	try {
		const compensation = await context.toolInvocationService?.retryPendingTerminalPersistenceCleanups();
		if ((compensation?.pending.length ?? 0) > 0 || context.toolInvocationService?.hasPendingTerminalPersistenceCleanups?.()) {
			failures.push(new Error(`Product runtime retained terminal-persistence cleanup owners: ${compensation?.pending.map((item) => item.resource_id).join(", ") || "unknown"}.`));
		}
	} catch (error) { failures.push(error); }
	try {
		const held = controller?.heldProcessRefs?.() ?? [];
		if (held.length) failures.push(new Error(`Product runtime still holds shell processes: ${held.join(", ")}.`));
	} catch (error) { failures.push(error); }
	if (failures.length) throw new AggregateError(failures, failures.map((error) => error instanceof Error ? error.message : String(error)).join(" "));
}


export async function closeReplayProductServerResources(input: {
	listener?: AppServerNodeHttpListener;
	sessions: Map<string, ProductSessionRuntime>;
	cancelReplayWork(): void;
}): Promise<void> {
	await settleReplayAppServerCloseTasks(replayProductServerCloseTasks(input));
}

export function replayProductServerCloseTasks(input: {
	listener?: AppServerNodeHttpListener;
	sessions: Map<string, ProductSessionRuntime>;
	cancelReplayWork(): void;
}): ReplayProductServerCloseTasks {
	return {
		cancelReplayWork: input.cancelReplayWork,
		closeListener: () => input.listener?.close() ?? Promise.resolve(),
		sessionCloseTasks: () =>
			[...input.sessions.entries()].map(
				([sessionId, runtime]) =>
					() =>
						closeReplayProductSessionRuntime(runtime, {
							sessionId,
							sessions: input.sessions,
						}),
			),
	};
}

type ReplayProductServerCloseTasks = {
	cancelReplayWork(): void;
	closeListener(): Promise<unknown>;
	sessionCloseTasks(): readonly (() => Promise<unknown>)[];
};

export function createReplayProductServerClose(
	input: ReplayProductServerCloseTasks & {
		disposeReplayCancellation(): void;
	},
): () => Promise<void> {
	let closing: Promise<void> | undefined;
	return () => {
		closing ??= (async () => {
			try {
				await settleReplayAppServerCloseTasks(input);
			} finally {
				input.disposeReplayCancellation();
			}
		})();
		return closing;
	};
}

/**
 * Pure replay-close seam. Session tasks are enumerated and started only after
 * listener/request/Captain work positively joins.
 */
export async function settleReplayAppServerCloseTasks(tasks: {
	cancelReplayWork(): void;
	closeListener(): Promise<unknown>;
	sessionCloseTasks(): readonly (() => Promise<unknown>)[];
}): Promise<void> {
	const failures: unknown[] = [];
	try {
		tasks.cancelReplayWork();
	} catch (error) {
		failures.push(error);
	}
	const listener = await Promise.allSettled([
		Promise.resolve().then(tasks.closeListener),
	]);
	if (listener[0]?.status === "rejected") {
		const listenerFailure = listener[0].reason;
		if (listenerFailure instanceof ReplayAppServerListenerCloseError) {
			failures.push(...listenerFailure.errors);
			if (!listenerFailure.listenerAndRequestsQuiesced) {
				throwAggregateCloseFailure(failures);
				return;
			}
		} else {
			failures.push(listenerFailure);
			throwAggregateCloseFailure(failures);
			return;
		}
	}
	let sessionTasks: readonly (() => Promise<unknown>)[] = [];
	try {
		sessionTasks = tasks.sessionCloseTasks();
	} catch (error) {
		failures.push(error);
	}
	const sessions = await Promise.allSettled(
		sessionTasks.map((task) => Promise.resolve().then(task)),
	);
	failures.push(...rejectedReasons(sessions));
	throwAggregateCloseFailure(failures);
}

/**
 * Replay-only startup failure boundary. Cleanup succeeds by preserving the
 * exact startup error; cleanup failure produces startup-first ordered causes.
 */
async function settleReplayStartupCleanupFailure(input: {
	startupError: unknown;
	cleanup(): Promise<unknown>;
}): Promise<never> {
	const [cleanup] = await Promise.allSettled([
		Promise.resolve().then(input.cleanup),
	]);
	if (cleanup.status === "fulfilled") throw input.startupError;
	const cleanupFailures =
		cleanup.reason instanceof AggregateError && cleanup.reason.errors.length > 0
			? cleanup.reason.errors
			: [cleanup.reason];
	throw new AggregateError(
		[input.startupError, ...cleanupFailures],
		"Replay AppServer startup failed and cleanup also failed.",
	);
}

export function settleReplayPartialSessionConstructionFailure(input: {
	startupError: unknown;
	closeDatabase(): Promise<unknown>;
}): Promise<never> {
	return settleReplayStartupCleanupFailure({
		startupError: input.startupError,
		cleanup: input.closeDatabase,
	});
}

export async function settleReplayListenerStartupFailure(input: {
	startupError: unknown;
	cleanup(): Promise<unknown>;
	disposeReplayCancellation(): void;
}): Promise<never> {
	try {
		return await settleReplayStartupCleanupFailure({
			startupError: input.startupError,
			cleanup: input.cleanup,
		});
	} finally {
		input.disposeReplayCancellation();
	}
}

type ReplayAppServerCancellation = {
	signal: AbortSignal;
	cancel(): void;
	dispose(): void;
};

/** Close-owned replay cancellation combined with timeout/SIGINT cancellation. */
export function createReplayAppServerCancellation(
	externalSignal?: AbortSignal,
): ReplayAppServerCancellation {
	const closeController = new AbortController();
	const effectiveController = new AbortController();
	let disposed = false;
	const abortEffective = () => {
		if (!effectiveController.signal.aborted) {
			effectiveController.abort("shutdown");
		}
	};
	const onClose = () => abortEffective();
	const onExternal = () => abortEffective();
	closeController.signal.addEventListener("abort", onClose, { once: true });
	if (externalSignal?.aborted) onExternal();
	else externalSignal?.addEventListener("abort", onExternal, { once: true });
	return Object.freeze({
		signal: effectiveController.signal,
		cancel() {
			if (!closeController.signal.aborted) {
				closeController.abort("normal-close");
			}
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			closeController.signal.removeEventListener("abort", onClose);
			externalSignal?.removeEventListener("abort", onExternal);
		},
	});
}

export async function settleReplaySessionCloseTasks(tasks: {
	cancelFlowWork(): void;
	stopDrainer(): Promise<unknown>;
	stopSubagents(): Promise<unknown>;
	waitForSubagents(): Promise<unknown>;
	cleanupShell(): Promise<unknown>;
	disposeScratch?: () => void;
	closeDatabase(): Promise<unknown>;
}): Promise<void> {
	const failures: unknown[] = [];
	try {
		tasks.cancelFlowWork();
	} catch (error) {
		failures.push(error);
	}
	const runtimeWork = await Promise.allSettled([
		Promise.resolve().then(tasks.stopDrainer),
		Promise.resolve().then(tasks.stopSubagents),
		Promise.resolve().then(tasks.waitForSubagents),
	]);
	failures.push(...rejectedReasons(runtimeWork));
	const shell = await Promise.allSettled([
		Promise.resolve().then(tasks.cleanupShell),
	]);
	failures.push(...rejectedReasons(shell));
	if (failures.length === 0) {
		try {
			tasks.disposeScratch?.();
		} catch (error) {
			failures.push(error);
		}
	}
	const database = await Promise.allSettled([
		Promise.resolve().then(tasks.closeDatabase),
	]);
	failures.push(...rejectedReasons(database));
	throwAggregateCloseFailure(failures);
}

function rejectedReasons(
	results: readonly PromiseSettledResult<unknown>[],
): unknown[] {
	return results
		.filter(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		)
		.map((result) => result.reason);
}

function throwAggregateCloseFailure(failures: readonly unknown[]): void {
	if (failures.length > 0) {
		throw new AggregateError(
			[...failures],
			"One or more AppServer resources failed to close.",
		);
	}
}

export function replayModelCancellation(
	signal: AbortSignal | undefined,
): ModelCancellationToken | undefined {
	if (!signal) return undefined;
	return {
		get aborted() {
			return signal.aborted;
		},
		get reason() {
			return signal.aborted ? ("shutdown" as const) : undefined;
		},
		onAbort(listener) {
			if (signal.aborted) listener("shutdown");
			else
				signal.addEventListener("abort", () => listener("shutdown"), {
					once: true,
				});
		},
	};
}
