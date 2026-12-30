import { afterEach, describe, expect, it, vi } from "vitest";
import {
	collectModelRetryResult,
	createModelCancellationController,
	executeModelRetry,
	planModelRetryBackoff,
	wakeModelRetries,
	type ModelResponse,
} from "../../../../../model";

const failure = {
	code: "provider_unavailable" as const,
	message: "Disconnected",
	retryable: true,
};
const failed: ModelResponse = { status: "failed", error: failure };
const done: ModelResponse = {
	status: "completed",
	assistant_text: "Recovered",
};
const target = { session_id: "retry_wait_owned", turn_id: "turn_wait" };
afterEach(() => vi.useRealTimers());

describe("cancellable model reconnect wait", () => {
	it("reports a shortened wait while preserving the future provider floor", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		let attempts = 0;
		const due: number[] = [];
		const result = collectModelRetryResult(executeModelRetry({ target,
			onReschedule: (retryAt) => { due.push(retryAt); },
			runAttempt: async () => ++attempts === 1 ? { ...failed, error: { ...failure, retry_after_ms: 3000 } } : done,
		}));
		await vi.advanceTimersByTimeAsync(1000);
		wakeModelRetries(target, "manual");
		await vi.advanceTimersByTimeAsync(0);
		expect(due).toEqual([3000]);
		await vi.advanceTimersByTimeAsync(1999);
		expect(attempts).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await result).attempt).toBe(2);
	});
	it("retries beyond former limits with the bounded exponential schedule", async () => {
		let now = 0;
		const delays: number[] = [];
		const result = await collectModelRetryResult(
			executeModelRetry({
				retry: {
					now: () => now,
					sleep: ({ delay_ms: delayMs }) => {
						delays.push(delayMs);
						now += delayMs;
					},
				},
				runAttempt: async (attempt) => (attempt === 13 ? done : failed),
			}),
		);
		expect(result.attempt).toBe(13);
		expect(delays).toEqual([
			5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000, 300000,
			300000, 300000,
		]);
		expect(planModelRetryBackoff(failure, { attempt: 19 })).toMatchObject({ should_retry: true, max_attempts: 20, delay_ms: 300000 });
		expect(planModelRetryBackoff(failure, { attempt: 20 })).toMatchObject({ should_retry: false, max_attempts: 20, reason: "attempts_exhausted" });
		expect(planModelRetryBackoff(failure, { attempt: 100000, policy: { max_attempts: null } })).toMatchObject({
			should_retry: true,
			max_attempts: null,
			delay_ms: 300000,
		});
	});

	it("coalesces manual/online wakes and respects a Retry-After above the normal cap", async () => {
		vi.useFakeTimers();
		let attempts = 0;
		const result = collectModelRetryResult(
			executeModelRetry({
				target,
				runAttempt: async () =>
					++attempts === 1
						? { ...failed, error: { ...failure, retry_after_ms: 600000 } }
						: done,
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		for (let i = 0; i < 10; i++)
			wakeModelRetries(target, i % 2 ? "manual" : "online");
		await vi.advanceTimersByTimeAsync(599999);
		expect(attempts).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await result).attempt).toBe(2);
		expect(attempts).toBe(2);
		expect(wakeModelRetries(target, "manual")).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("aborts an exponential wait without another attempt or a retained timer", async () => {
		vi.useFakeTimers();
		const cancellation = createModelCancellationController();
		let attempts = 0;
		const result = collectModelRetryResult(
			executeModelRetry({
				target,
				cancellation,
				runAttempt: async () => {
					attempts++;
					return failed;
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		cancellation.abort();
		expect(await result).toMatchObject({
			attempt: 1,
			response: { status: "cancelled" },
		});
		expect(attempts).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(wakeModelRetries(target, "online")).toBe(0);
	});

	it("parks immediately on checkpoint wake and dispatches only after resume", async () => {
		vi.useFakeTimers();
		let paused = false;
		let release!: () => void;
		const resumed = new Promise<void>((resolve) => {
			release = resolve;
		});
		let attempts = 0;
		let parks = 0;
		const result = collectModelRetryResult(
			executeModelRetry({
				target,
				retry: {
					checkpoint: async () => {
						if (paused) {
							parks++;
							await resumed;
						}
					},
				},
				runAttempt: async () => (++attempts === 1 ? failed : done),
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		paused = true;
		expect(wakeModelRetries(target, "checkpoint")).toBe(1);
		await vi.advanceTimersByTimeAsync(10000);
		expect(parks).toBe(1);
		expect(attempts).toBe(1);
		paused = false;
		release();
		expect((await result).attempt).toBe(2);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("Stop releases a checkpoint parked during the wait", async () => {
		vi.useFakeTimers();
		const cancellation = createModelCancellationController();
		let paused = false;
		let attempts = 0;
		const result = collectModelRetryResult(
			executeModelRetry({
				target,
				cancellation,
				retry: {
					checkpoint: () =>
						paused ? new Promise<void>(() => {}) : Promise.resolve(),
				},
				runAttempt: async () => {
					attempts++;
					return failed;
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		paused = true;
		wakeModelRetries(target, "checkpoint");
		await vi.advanceTimersByTimeAsync(0);
		cancellation.abort();
		expect(await result).toMatchObject({ response: { status: "cancelled" } });
		expect(attempts).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});
