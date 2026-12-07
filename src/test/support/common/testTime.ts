/**
 * Test time scale. `NIMBLINGS_TEST_TIME_SCALE` multiplies every "longest time
 * to wait for something to happen" in tests: vitest and Playwright timeouts
 * and the shared wait helpers. Unset or 1 keeps every value unchanged; set it
 * higher (for example 10) when many test runs share a busy machine.
 *
 * Shared by vitest and Playwright support code and by the test configs, so it
 * must not import vitest or Bun-only modules. Production code must not read
 * the variable or import this file.
 */
export const TEST_TIME_SCALE_ENV = "NIMBLINGS_TEST_TIME_SCALE";

const SCALE_PATTERN = /^\d+(?:\.\d+)?$/u;

/** Reads the scale on every call; an invalid value throws instead of falling back to 1. */
export function testTimeScale(): number {
	const raw = process.env[TEST_TIME_SCALE_ENV];
	if (raw === undefined) return 1;
	const text = raw.trim();
	if (text === "") return 1;
	const scale = Number(text);
	if (!SCALE_PATTERN.test(text) || !Number.isFinite(scale) || scale < 1) {
		throw new Error(
			`${TEST_TIME_SCALE_ENV} must be a decimal number of at least 1 (for example 1, 2.5 or 10); got ${JSON.stringify(raw)}.`,
		);
	}
	return scale;
}

/** Scales a time limit in milliseconds. With scale 1 the value is returned unchanged. */
export function testTime(ms: number): number {
	const scale = testTimeScale();
	if (scale === 1) return ms;
	return Math.ceil(ms * scale);
}
