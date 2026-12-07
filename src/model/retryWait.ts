import type { ModelCancellationToken } from "./providers/adapter";
import type { ModelRetrySleep, ModelRetrySleepInput } from "./retryExecution";

export type ModelRetryWakeTarget = {
	session_id?: string;
	flow_run_id?: string;
	turn_id?: string;
};
export type ModelRetryWakeReason = "manual" | "online" | "checkpoint";
const waits = new Set<{
	target: ModelRetryWakeTarget;
	wake(reason: ModelRetryWakeReason): void;
}>();

/** Only existing waits can be woken; repeated signals cannot admit concurrent attempts. */
export function wakeModelRetries(
	target: ModelRetryWakeTarget,
	reason: ModelRetryWakeReason,
): number {
	const keys = ["session_id", "flow_run_id", "turn_id"] as const;
	if (!keys.some((key) => target[key] !== undefined)) return 0;
	let count = 0;
	for (const wait of waits) {
		if (
			keys.every(
				(key) => target[key] === undefined || target[key] === wait.target[key],
			)
		) {
			wait.wake(reason);
			count += 1;
		}
	}
	return count;
}

export async function waitForModelRetry(input: {
	sleepInput: ModelRetrySleepInput;
	target?: ModelRetryWakeTarget;
	cancellation?: ModelCancellationToken;
	checkpoint?: () => Promise<void>;
	sleep?: ModelRetrySleep;
	now?: () => number;
	startedAt: number;
	onReschedule?: (retryAt: number) => Promise<void> | void;
}): Promise<boolean> {
	const now = input.now ?? Date.now;
	let due = input.startedAt + input.sleepInput.delay_ms;
	const floor = input.startedAt + (input.sleepInput.plan.not_before_ms ?? 0);
	let pending: ModelRetryWakeReason | undefined;
	let notify: (() => void) | undefined;
	const registration = {
		target: input.target ?? {},
		wake(reason: ModelRetryWakeReason) {
			if (pending !== "manual" && pending !== "online") pending = reason;
			notify?.();
		},
	};
	waits.add(registration);
	const dispose = input.cancellation?.onAbort(() => notify?.());
	try {
		while (!input.cancellation?.aborted) {
			if (!(await modelRetryCheckpoint(input.checkpoint, input.cancellation)))
				return false;
			const wakeReason = pending;
			pending = undefined;
			if (wakeReason === "manual" || wakeReason === "online") {
				const nextDue = Math.min(due, Math.max(now(), floor));
				if (nextDue !== due) {
					due = nextDue;
					await input.onReschedule?.(due);
				}
			}
			if (pending) continue;
			const delay = Math.max(0, due - now());
			if (delay === 0) return true;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let elapsed = false;
			await new Promise<void>((resolve, reject) => {
				notify = resolve;
				if (input.cancellation?.aborted || pending) {
					resolve();
					return;
				}
				if (input.sleep) {
					Promise.resolve(
						input.sleep({ ...input.sleepInput, delay_ms: delay }),
					).then(() => {
						elapsed = true;
						resolve();
					}, reject);
				} else
					timer = setTimeout(() => {
						elapsed = true;
						resolve();
					}, delay);
			}).finally(() => {
				if (timer !== undefined) clearTimeout(timer);
				notify = undefined;
			});
			// Injected sleep owns its clock. Real timers recheck the provider floor.
			if (elapsed && input.sleep && !pending && !input.cancellation?.aborted)
				return true;
		}
		return false;
	} finally {
		waits.delete(registration);
		if (typeof dispose === "function") dispose();
	}
}

/** Stop must also release an owner currently parked at Pause's checkpoint. */
export async function modelRetryCheckpoint(
	checkpoint: (() => Promise<void>) | undefined,
	cancellation?: ModelCancellationToken,
): Promise<boolean> {
	if (cancellation?.aborted) return false;
	if (!checkpoint) return true;
	let dispose: (() => void) | undefined;
	try {
		return await Promise.race([
			checkpoint().then(() => !cancellation?.aborted),
			new Promise<boolean>((resolve) => {
				const unsubscribe = cancellation?.onAbort(() => resolve(false));
				if (typeof unsubscribe === "function") dispose = unsubscribe;
				if (cancellation?.aborted) resolve(false);
			}),
		]);
	} finally {
		if (typeof dispose === "function") dispose();
	}
}
