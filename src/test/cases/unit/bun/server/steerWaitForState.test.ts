import { describe, expect, it } from "vitest";

import { steerWaitForState } from "../../../../support/fixtures/steerRuntime.support";
import { testTime } from "../../../../support/common/testTime";

// The state wait of the steer runtime tests is bounded only by the test's own
// timeout, so it must fail at once, with what was seen, when the state can no longer become the expected one: the run it waits on has
// ended, or the state is already a terminal one that is not the expected one. Slow hosts still only slow it down.

const quickly = async (work: Promise<unknown>) => {
	const started = Date.now();
	const outcome = await work.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }));
	return { ...outcome, ms: Date.now() - started };
};

describe("steerWaitForState", () => {
	it("resolves when the state becomes the expected one, however late", async () => {
		let value = "running";
		setTimeout(() => { value = "succeeded"; }, 120);
		await expect(steerWaitForState(() => value, "succeeded")).resolves.toBeUndefined();
	}, testTime(5_000));

	it("fails at once, with the state it saw, when that state can never become the expected one", async () => {
		const result = await quickly(steerWaitForState(() => "failed", "succeeded", { impossible: (actual) => (actual === "failed" || actual === "cancelled" ? `the Flow is ${actual}` : undefined) }));
		expect(result.ok).toBe(false);
		expect(result.ms).toBeLessThan(2_000);
		if (!result.ok) {
			expect(result.message).toContain("the Flow is failed");
			expect(result.message).toContain('"failed"');
			expect(result.message).toContain('"succeeded"');
		}
	}, testTime(5_000));

	it("fails at once, with the outcome of the run, when the run it waits on has ended and the state is still not the expected one", async () => {
		const ended = Promise.resolve({ kind: "blocked", reason: "model_failed" });
		const result = await quickly(steerWaitForState(() => "running", "succeeded", { ended }));
		expect(result.ok).toBe(false);
		expect(result.ms).toBeLessThan(2_000);
		if (!result.ok) {
			expect(result.message).toContain("model_failed");
			expect(result.message).toContain('"running"');
		}
	}, testTime(5_000));

	it("does not fail when the run ended and the state is the expected one (the end of a run is how the state arrives)", async () => {
		await expect(steerWaitForState(() => "succeeded", "succeeded", { ended: Promise.resolve("done") })).resolves.toBeUndefined();
		// ...and a state that arrives only after the run's end was announced is still caught by the last look.
		let value = "running";
		const ended = new Promise<string>((resolve) => setTimeout(() => { value = "succeeded"; resolve("done"); }, 40));
		await expect(steerWaitForState(() => value, "succeeded", { ended })).resolves.toBeUndefined();
	}, testTime(5_000));
});
