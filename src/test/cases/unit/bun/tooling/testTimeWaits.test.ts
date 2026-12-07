import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_TIME_SCALE_ENV } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { waitForCondition } from "../../../../support/harnesses/toolsHarness";
import { until } from "../../../../support/fixtures/server/sessionKillCleanupSupport";

const original = process.env[TEST_TIME_SCALE_ENV];

function setScale(value: string | undefined): void {
	if (value === undefined) delete process.env[TEST_TIME_SCALE_ENV];
	else process.env[TEST_TIME_SCALE_ENV] = value;
}

beforeEach(() => {
	// Advance waitUntil's monotonic deadline together with the fake timers.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});

afterEach(() => {
	vi.useRealTimers();
	setScale(original);
});

/**
 * Starts a wait whose condition never holds and returns the fake-clock
 * millisecond at which it gives up: it is still pending one millisecond
 * before `expectedMs` and has rejected at `expectedMs`.
 */
async function expectGivesUpAt(start: () => Promise<void>, expectedMs: number): Promise<void> {
	let outcome: "pending" | "rejected" | "resolved" = "pending";
	let error: unknown;
	start().then(
		() => { outcome = "resolved"; },
		(caught: unknown) => { outcome = "rejected"; error = caught; },
	);
	await vi.advanceTimersByTimeAsync(expectedMs - 1);
	expect(outcome, `still waiting at ${expectedMs - 1} ms`).toBe("pending");
	await vi.advanceTimersByTimeAsync(1);
	expect(outcome, `gave up at ${expectedMs} ms`).toBe("rejected");
	expect(String(error)).toMatch(/Timed out waiting/u);
}

const never = () => false;

describe("shared test waits follow NIMBLINGS_TEST_TIME_SCALE", () => {
	for (const [scale, factor] of [[undefined, 1], ["1", 1], ["3", 3]] as const) {
		const name = scale === undefined ? "unset" : scale;

		it(`waitUntil gives up at its limit times ${factor} with the scale ${name}`, async () => {
			setScale(scale);
			await expectGivesUpAt(() => waitUntil(never, "never", { intervalMs: 1 }), 5_000 * factor);
		});

		it(`waitUntil scales a caller's own limit times ${factor} with the scale ${name}`, async () => {
			setScale(scale);
			await expectGivesUpAt(() => waitUntil(never, "never", { timeoutMs: 120, intervalMs: 1 }), 120 * factor);
		});

		it(`waitForCondition gives up at its limit times ${factor} with the scale ${name}`, async () => {
			setScale(scale);
			await expectGivesUpAt(() => waitForCondition(never), 1_000 * factor);
			await expectGivesUpAt(() => waitForCondition(never, 200), 200 * factor);
		});

		// `until` polls every 5 ms and gives up on the first poll after the deadline.
		it(`session kill until gives up after its limit times ${factor} with the scale ${name}`, async () => {
			setScale(scale);
			await expectGivesUpAt(() => until(never, "never"), 5_000 * factor + 5);
			await expectGivesUpAt(() => until(never, "never", 100), 100 * factor + 5);
		});
	}
});
