import { describe, expect, it, vi } from "vitest";
import { runtimeWaiting } from "../../../support/replay/engine/runtimeHarness.support";
import { waitForFinalFlowRunState } from "../../../tooling/replay/engine/runtime";
import { ReplayAuthoringWaitRegistry } from "../../../tooling/replay/engine/replayModelProvider";

const sessionPath = "/sessions/session-settlement";
const flowPath = `${sessionPath}/flow-runs/flow-settlement`;
const identity = {
	session_id: "session-settlement",
	flow_run_id: "flow-settlement",
};
const sessionPage = {
	status: "ok",
	kind: "session",
	session_id: identity.session_id,
	active_flow_run_ids: [],
	active_flow_runs: [],
};

describe("normalized final settlement deadlines", () => {
	it("accepts an exact terminal page taking more than one second within the original deadline", async () => {
		let now = 0;
		const paths: string[] = [];
		const result = await waitForFinalFlowRunState({
			...identity,
			timeout_ms: 3_000,
			monotonic_now: () => now,
			async request(request) {
				paths.push(request.path);
				if (request.path === sessionPath) return sessionPage;
				now += 1_500;
				return { flow_status: "succeeded" };
			},
		});
		expect(result.status).toBe("succeeded");
		expect(result.deadline.expires_at).toBe(3_000);
		expect(paths).toEqual([sessionPath, flowPath]);
	});

	it("allows a slower Session after the initial bounded read fails without restarting the barrier", async () => {
		let now = 0;
		const paths: string[] = [];
		const result = await waitForFinalFlowRunState({
			...identity,
			timeout_ms: 4_000,
			monotonic_now: () => now,
			async request(request) {
				paths.push(request.path);
				if (request.path === sessionPath) {
					now += 1_500;
					return sessionPage;
				}
				return { flow_status: "succeeded" };
			},
		});
		expect(result.status).toBe("succeeded");
		expect(result.deadline.expires_at).toBe(4_000);
		expect(paths).toEqual([sessionPath, sessionPath, flowPath]);
	});

	it.each([3_000, 3_001])(
		"rejects a terminal page completing at elapsed %i ms",
		async (elapsed) => {
			let now = 0;
			let terminalSignal: AbortSignal | undefined;
			await expect(
				waitForFinalFlowRunState({
					...identity,
					timeout_ms: 3_000,
					monotonic_now: () => now,
					async request(request) {
						if (request.path === sessionPath) return sessionPage;
						terminalSignal = request.signal;
						now = elapsed;
						return { flow_status: "succeeded" };
					},
				}),
			).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
			expect(terminalSignal?.aborted).toBe(true);
		},
	);

	it("aborts a hung terminal request when the original barrier expires", async () => {
		let terminalSignal: AbortSignal | undefined;
		await expect(
			waitForFinalFlowRunState({
				...identity,
				timeout_ms: 100,
				async request(request) {
					if (request.path === sessionPath) return sessionPage;
					terminalSignal = request.signal;
					return new Promise<never>((ignoredResolve, reject) => {
						request.signal?.addEventListener(
							"abort",
							() => reject(new Error("aborted")),
							{ once: true },
						);
					});
				},
			}),
		).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
		expect(terminalSignal?.aborted).toBe(true);
	});

	it.each(["session", "terminal"] as const)(
		"aborts an in-flight %s read when the exact authoring wait arrives",
		async (readKind) => {
			vi.useFakeTimers();
			try {
				const waits = new ReplayAuthoringWaitRegistry();
				const waiting = runtimeWaiting();
				let sessionReads = 0;
				let interruptedSignal: AbortSignal | undefined;
				const boundary = waitForFinalFlowRunState({
					...identity,
					timeout_ms: 3_000,
					mode: "authoring",
					authoring_waits: waits,
					async request(request) {
						if (request.path === sessionPath && ++sessionReads === 1) {
							return { flow_status: "running" };
						}
						if (request.path === sessionPath && readKind === "terminal")
							return sessionPage;
						interruptedSignal = request.signal;
						// Deliberately ignore cancellation: the wrapper must still clear its timer.
						const pending = new Promise<never>(() => undefined);
						waits.record("model-call-settlement", waiting);
						return pending;
					},
				});
				await vi.advanceTimersByTimeAsync(300);
				const result = await boundary;
				expect(result.status).toBe("running");
				expect(result.waiting).toBe(waiting);
				expect(interruptedSignal?.aborted).toBe(true);
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		},
	);
});
