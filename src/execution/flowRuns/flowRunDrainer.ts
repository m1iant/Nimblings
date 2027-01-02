import { readFlowRunRuntimeBoundary, type SessionDbHandle, type StorageReader } from "../../storage";
import { readSessionExecutionStateSync } from "../../storage";
import { isExecutionIntentionalYieldError } from "../types";
import { TERMINAL_RUN_STATUSES_SQL } from "../terminalStatusSets";
import type {
	FlowRunScheduler,
	KickFlowRunRuntimeResult,
	SchedulerStepResult,
} from "../types";

type BackgroundFlowRunRuntimeDrainerError = {
	phase: "list_active_flow_runs" | "kick" | "progress_check" | "notify_update";
	error: unknown;
	flowRunId?: string;
};

type BackgroundFlowRunRuntimeDrainerInput = {
	db: SessionDbHandle;
	flowRuntimeService: FlowRunScheduler;
	/** Delay after a pass that made no progress. */
	pollIntervalMs?: number;
	/** Delay used to yield after a pass that consumed its progress burst. */
	progressIntervalMs?: number;
	/** Fairness boundary before the worker yields to other FlowRuns/the event loop. */
	maxStepsPerFlowRunPerPass?: number;
	/**
	 * Called only when this exact successful kick carries a durable Flow append.
	 * Product hosts can use that evidence for timeline invalidation/update.
	 */
	onFlowRunUpdated?: (
		update: BackgroundFlowRunRuntimeDrainerUpdate,
	) => Promise<void> | void;
	onError?: (
		diagnostic: BackgroundFlowRunRuntimeDrainerError,
	) => Promise<void> | void;
};

type BackgroundFlowRunRuntimeDrainerUpdate = {
	flowRunId: string;
	latestEventSeq: number;
	result: KickFlowRunRuntimeResult;
};

type CurrentFlowRun = {
	flow_run_id: string;
	status: string;
};

export type BackgroundFlowRunRuntimeDrainer = {
	/** Idempotently starts the background loop and performs an immediate scan. */
	start(): void;
	/**
	 * Wakes a sleeping loop. Supplying a FlowRun id also wakes the active
	 * scheduler pass and prioritizes the named FlowRun at the next scan.
	 */
	wake(flowRunId?: string): void;
	/**
	 * Stops scheduling new kicks. By default it waits for an in-flight kick;
	 * product shutdown can set a timeout so close is not held forever by an
	 * unresponsive provider/tool.
	 */
	stop(input?: { timeoutMs?: number }): Promise<"stopped" | "timed_out">;
	isRunning(): boolean;
};

type DrainPassResult = {
	madeProgress: boolean;
	hadError: boolean;
};

type FlowRunRuntimeProgress = {
	token: string;
	latestEventSeq: number;
};

const AUTO_RUNNABLE_FLOW_STATUSES = new Set([
	"queued",
	"running",
	// A child turn can finish independently. A low-frequency kick lets the
	// scheduler observe that completion and resume the parent FlowRun.
	"waiting_agent",
]);

/**
 * Not polled while a person is asked, but checked once when explicitly woken
 * (startup recovery, Session Continue): another branch may still have a node
 * to start, and only the scheduler can see that.
 */
const WAKE_CHECKED_FLOW_STATUSES = new Set(["waiting_input"]);

export function createBackgroundFlowRunRuntimeDrainer(
	input: BackgroundFlowRunRuntimeDrainerInput,
): BackgroundFlowRunRuntimeDrainer {
	const pollIntervalMs = positiveInteger(
		input.pollIntervalMs,
		1_000,
		"pollIntervalMs",
	);
	const progressIntervalMs = positiveInteger(
		input.progressIntervalMs,
		25,
		"progressIntervalMs",
	);
	const maxStepsPerFlowRunPerPass = positiveInteger(
		input.maxStepsPerFlowRunPerPass,
		25,
		"maxStepsPerFlowRunPerPass",
	);

	let running = false;
	let loopPromise: Promise<void> | undefined;
	let waitTimer: ReturnType<typeof setTimeout> | undefined;
	let wakeWaiter: (() => void) | undefined;
	const priorityFlowRunIds = new Set<string>();

	function start(): void {
		if (running) return;
		running = true;
		loopPromise = runLoop();
	}

	function wake(flowRunId?: string): void {
		if (flowRunId) {
			priorityFlowRunIds.add(flowRunId);
			// The drainer can be awaiting a kick while a parallel branch is still running.
			if (running) input.flowRuntimeService.wakeActivePass?.();
		}
		wakeSleepingLoop();
	}

	async function stop(
		stopInput: { timeoutMs?: number } = {},
	): Promise<"stopped" | "timed_out"> {
		if (stopInput.timeoutMs !== undefined) {
			positiveInteger(stopInput.timeoutMs, 1, "timeoutMs");
		}
		if (running) {
			running = false;
			wakeSleepingLoop();
		}
		const stoppingLoop = loopPromise;
		if (!stoppingLoop) return "stopped";

		const result = stopInput.timeoutMs
			? await settleWithTimeout(stoppingLoop, stopInput.timeoutMs)
			: await stoppingLoop.then(() => "stopped" as const);
		if (result === "stopped" && loopPromise === stoppingLoop) {
			loopPromise = undefined;
		}
		return result;
	}

	async function runLoop(): Promise<void> {
		while (running) {
			const pass = await drainPass();
			if (!running) break;
			const delayMs =
				pass.madeProgress && !pass.hadError
					? progressIntervalMs
					: pollIntervalMs;
			await waitForWake(delayMs);
		}
	}

	async function drainPass(): Promise<DrainPassResult> {
		let activeFlowRuns: CurrentFlowRun[];
		try {
			if (readSessionExecutionStateSync(input.db).status !== "running") {
				return { madeProgress: false, hadError: false };
			}
			activeFlowRuns = listCurrentActiveFlowRuns(input.db);
		} catch (error) {
			await notifyError({ phase: "list_active_flow_runs", error });
			return { madeProgress: false, hadError: true };
		}

		const orderedFlowRuns = prioritizeFlowRuns(
			activeFlowRuns,
			priorityFlowRunIds,
		);
		const woken = new Set(priorityFlowRunIds);
		priorityFlowRunIds.clear();
		let madeProgress = false;
		let hadError = false;

		for (const flowRun of orderedFlowRuns) {
			if (!running) break;
			if (!AUTO_RUNNABLE_FLOW_STATUSES.has(flowRun.status) &&
				!(woken.has(flowRun.flow_run_id) && WAKE_CHECKED_FLOW_STATUSES.has(flowRun.status))) continue;
			let durableProgress: FlowRunRuntimeProgress;
			try {
				durableProgress = flowRunRuntimeProgress(input.db, flowRun);
			} catch (error) {
				hadError = true;
				await notifyError({
					phase: "progress_check",
					error,
					flowRunId: flowRun.flow_run_id,
				});
				continue;
			}
			for (
				let stepIndex = 0;
				stepIndex < maxStepsPerFlowRunPerPass && running;
				stepIndex += 1
			) {
				let step: KickFlowRunRuntimeResult;
				try {
					step = await input.flowRuntimeService.kick({
						flowRunId: flowRun.flow_run_id,
					});
				} catch (error) {
					if (isExecutionIntentionalYieldError(error)) {
						// The caller owns this coherent pending boundary. A polling
						// retry could admit a second call over its unresolved ModelCall.
						running = false;
						priorityFlowRunIds.clear();
						return { madeProgress, hadError };
					}
					hadError = true;
					await notifyError({
						phase: "kick",
						error,
						flowRunId: flowRun.flow_run_id,
					});
					break;
				}

				let nextFlowRun: CurrentFlowRun | null;
				let nextDurableProgressValue: FlowRunRuntimeProgress | undefined;
				try {
					nextFlowRun = readCurrentFlowRun(input.db, flowRun.flow_run_id);
					nextDurableProgressValue = nextFlowRun
						? flowRunRuntimeProgress(input.db, nextFlowRun)
						: undefined;
				} catch (error) {
					hadError = true;
					await notifyError({
						phase: "progress_check",
						error,
						flowRunId: flowRun.flow_run_id,
					});
					break;
				}
				const nextDurableProgress = nextDurableProgressValue;
				const durablyAdvanced =
					nextDurableProgress !== undefined &&
					nextDurableProgress.token !== durableProgress.token;
				if (durablyAdvanced) {
					madeProgress = true;
					durableProgress = nextDurableProgress;
				}
				if (
					step.result.kind === "made_progress" &&
					!durablyAdvanced &&
					nextFlowRun !== null &&
					AUTO_RUNNABLE_FLOW_STATUSES.has(nextFlowRun.status)
				) {
					hadError = true;
					await notifyError({
						phase: "progress_check",
						flowRunId: flowRun.flow_run_id,
						error: new Error(
							`Flow runtime reported progress for ${flowRun.flow_run_id} without advancing its durable Flow/runtime boundary.`,
						),
					});
				}
				if (input.onFlowRunUpdated && durablyAdvanced) {
					try {
						await input.onFlowRunUpdated({
							flowRunId: flowRun.flow_run_id,
							latestEventSeq: nextDurableProgress.latestEventSeq,
							result: step,
						});
					} catch (error) {
						hadError = true;
						await notifyError({
							phase: "notify_update",
							error,
							flowRunId: flowRun.flow_run_id,
						});
					}
				}

				if (!shouldContinueImmediately(step.result, durablyAdvanced)) break;
			}
		}

		return { madeProgress, hadError };
	}

	async function notifyError(
		diagnostic: BackgroundFlowRunRuntimeDrainerError,
	): Promise<void> {
		try {
			await input.onError?.(diagnostic);
		} catch {
			// Diagnostics must never terminate the product worker.
		}
	}

	function waitForWake(delayMs: number): Promise<void> {
		return new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (waitTimer) clearTimeout(waitTimer);
				waitTimer = undefined;
				if (wakeWaiter === finish) wakeWaiter = undefined;
				resolve();
			};
			wakeWaiter = finish;
			waitTimer = setTimeout(finish, delayMs);
			waitTimer.unref?.();
		});
	}

	function wakeSleepingLoop(): void {
		const waiter = wakeWaiter;
		if (!waiter) return;
		wakeWaiter = undefined;
		waiter();
	}

	return {
		start,
		wake,
		stop,
		isRunning: () => running,
	};
}

async function settleWithTimeout(
	promise: Promise<void>,
	timeoutMs: number,
): Promise<"stopped" | "timed_out"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then(() => "stopped" as const),
			new Promise<"timed_out">((resolve) => {
				timer = setTimeout(() => resolve("timed_out"), timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function shouldContinueImmediately(
	result: SchedulerStepResult,
	durablyAdvanced: boolean,
): boolean {
	return result.kind === "made_progress" && durablyAdvanced;
}

function flowRunRuntimeProgress(
	db: StorageReader,
	flowRun: CurrentFlowRun,
): FlowRunRuntimeProgress {
	const boundary = readFlowRunRuntimeBoundary(db, flowRun.flow_run_id);
	if (!boundary) {
		throw new Error(`FlowRun not found: ${flowRun.flow_run_id}`);
	}
	return {
		token: JSON.stringify({
			flow: [boundary.flowRunId, boundary.status],
			latest_event_seq: boundary.latestEventSeq,
		}),
		latestEventSeq: boundary.latestEventSeq,
	};
}

function listCurrentActiveFlowRuns(db: StorageReader): CurrentFlowRun[] {
	return db.sqlite
		.prepare(`
			SELECT flow_run_id, status FROM flow_runs
			WHERE status NOT IN ${TERMINAL_RUN_STATUSES_SQL}
			ORDER BY created_at, flow_run_id
		`)
		.all() as CurrentFlowRun[];
}

function readCurrentFlowRun(
	db: StorageReader,
	flowRunId: string,
): CurrentFlowRun | null {
	return (
		(db.sqlite
			.prepare("SELECT flow_run_id, status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as CurrentFlowRun | undefined) ?? null
	);
}

function prioritizeFlowRuns(
	activeFlowRuns: CurrentFlowRun[],
	priorityFlowRunIds: ReadonlySet<string>,
): CurrentFlowRun[] {
	if (priorityFlowRunIds.size === 0) return activeFlowRuns;
	return [...activeFlowRuns].sort((left, right) => {
		const leftPriority = priorityFlowRunIds.has(left.flow_run_id) ? 0 : 1;
		const rightPriority = priorityFlowRunIds.has(right.flow_run_id) ? 0 : 1;
		return leftPriority - rightPriority;
	});
}

function positiveInteger(
	value: number | undefined,
	fallback: number,
	name: string,
): number {
	const resolved = value ?? fallback;
	if (!Number.isInteger(resolved) || resolved < 1) {
		throw new Error(`${name} must be a positive integer`);
	}
	return resolved;
}
