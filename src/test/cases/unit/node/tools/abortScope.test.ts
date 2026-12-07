import { afterEach, describe, expect, it, vi } from "vitest";

import { createToolCancellationController } from "../../../../../tools/cancellation";
import { createToolAbortScope, raceWithAbort } from "../../../../../tools/abortScope";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("createToolAbortScope", () => {
	it.each(["cancelled", "interrupted"] as const)("keeps initial %s before its timer", async reason => {
		vi.useFakeTimers();
		const cancellation = createToolCancellationController(reason);
		const scope = createToolAbortScope(cancellation, 100);
		try {
			expect(scope.signal.aborted).toBe(true);
			expect(scope.reason()).toBe(reason);
			await vi.advanceTimersByTimeAsync(100);
			expect(scope.reason()).toBe(reason);
		} finally { scope.finish(); }
	});

	it.each(["cancelled", "interrupted"] as const)("keeps subscribed %s as the first reason", async reason => {
		vi.useFakeTimers();
		const cancellation = createToolCancellationController();
		const scope = createToolAbortScope(cancellation, 100);
		try {
			expect(scope.signal.aborted).toBe(false);
			expect(scope.reason()).toBeUndefined();
			cancellation.abort(reason);
			expect(scope.signal.aborted).toBe(true);
			await vi.advanceTimersByTimeAsync(100);
			expect(scope.reason()).toBe(reason);
		} finally { scope.finish(); }
	});

	it.each(["cancelled", "interrupted"] as const)("keeps timeout before later %s", async reason => {
		vi.useFakeTimers();
		const cancellation = createToolCancellationController();
		const scope = createToolAbortScope(cancellation, 100);
		try {
			await vi.advanceTimersByTimeAsync(100);
			expect(scope.signal.aborted).toBe(true);
			expect(scope.reason()).toBe("timeout");
			cancellation.abort(reason);
			expect(scope.reason()).toBe("timeout");
		} finally { scope.finish(); }
	});

	it("finish only clears the deadline and retains the cancellation subscription", async () => {
		vi.useFakeTimers();
		const cancellation = createToolCancellationController();
		const scope = createToolAbortScope(cancellation, 100);
		scope.finish();
		scope.finish();
		await vi.advanceTimersByTimeAsync(100);
		expect(scope.signal.aborted).toBe(false);
		expect(scope.reason()).toBeUndefined();
		cancellation.abort("interrupted");
		expect(scope.signal.aborted).toBe(true);
		expect(scope.reason()).toBe("interrupted");
	});
});

describe("raceWithAbort", () => {
	it("starts in a microtask and removes its listener after success", async () => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		const abortError = vi.fn(() => new Error("abort"));
		const start = vi.fn(async () => "value");
		const result = raceWithAbort(start, controller.signal, { abortError });
		expect(start).not.toHaveBeenCalled();
		expect(await result).toBe("value");
		expect(start).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledTimes(1);
		controller.abort();
		expect(abortError).not.toHaveBeenCalled();
	});

	it.each(["throw", "reject"] as const)("forwards start %s without changing its error", async mode => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		const failure = new Error("start failure");
		const result = raceWithAbort(() => {
			if (mode === "throw") throw failure;
			return Promise.reject(failure);
		}, controller.signal, { abortError: () => new Error("abort") });
		await expect(result).rejects.toBe(failure);
		expect(remove).toHaveBeenCalledTimes(1);
	});

	it("does not start already-aborted work and uses the caller's error", async () => {
		const controller = new AbortController();
		controller.abort();
		const start = vi.fn(async () => "unused");
		const onAbort = vi.fn();
		const failure = { code: "caller_abort" };
		const abortError = vi.fn(() => failure);
		await expect(raceWithAbort(start, controller.signal, { abortError, onAbort })).rejects.toBe(failure);
		expect(start).not.toHaveBeenCalled();
		expect(onAbort).toHaveBeenCalledTimes(1);
		expect(abortError).toHaveBeenCalledTimes(1);
	});

	it("keeps a start already scheduled before an abort", async () => {
		const controller = new AbortController();
		const start = vi.fn(async () => "late");
		const failure = new Error("abort");
		const onLateResolve = vi.fn();
		const result = raceWithAbort(start, controller.signal, { abortError: () => failure, onLateResolve });
		controller.abort();
		await expect(result).rejects.toBe(failure);
		await Promise.resolve();
		expect(start).toHaveBeenCalledTimes(1);
		expect(onLateResolve).toHaveBeenCalledExactlyOnceWith("late");
	});

	it("settles abort without waiting and closes a late result once", async () => {
		const controller = new AbortController();
		const work = deferred<{ close(): void }>();
		const close = vi.fn();
		const onAbort = vi.fn();
		const failure = new Error("custom abort");
		const onLateResolve = vi.fn((value: { close(): void }) => value.close());
		const result = raceWithAbort(() => work.promise, controller.signal, { abortError: () => failure, onAbort, onLateResolve });
		const observed = expect(result).rejects.toBe(failure);
		await Promise.resolve();
		controller.abort();
		await observed;
		expect(onAbort).toHaveBeenCalledTimes(1);
		expect(close).not.toHaveBeenCalled();
		work.resolve({ close });
		await work.promise;
		await Promise.resolve();
		await Promise.resolve();
		expect(onLateResolve).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("consumes a late rejected start after abort", async () => {
		const controller = new AbortController();
		const work = deferred<never>();
		const failure = new Error("abort");
		const onLateResolve = vi.fn();
		const result = raceWithAbort(() => work.promise, controller.signal, { abortError: () => failure, onLateResolve });
		await Promise.resolve();
		controller.abort();
		await expect(result).rejects.toBe(failure);
		work.reject(new Error("late rejection"));
		await Promise.resolve();
		await Promise.resolve();
		expect(onLateResolve).not.toHaveBeenCalled();
	});

	it("keeps abort and late cleanup best effort without changing settlement", async () => {
		const controller = new AbortController();
		const work = deferred<string>();
		const failure = new Error("abort");
		const onAbort = vi.fn(() => { throw new Error("abort cleanup"); });
		const onLateResolve = vi.fn(() => { throw new Error("late cleanup"); });
		const result = raceWithAbort(() => work.promise, controller.signal, { abortError: () => failure, onAbort, onLateResolve });
		await Promise.resolve();
		controller.abort();
		await expect(result).rejects.toBe(failure);
		work.resolve("late");
		await work.promise;
		await Promise.resolve();
		await Promise.resolve();
		expect(onAbort).toHaveBeenCalledTimes(1);
		expect(onLateResolve).toHaveBeenCalledExactlyOnceWith("late");
	});
});
