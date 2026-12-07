import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	TEST_TIME_SCALE_ENV,
	testTime,
	testTimeScale,
} from "../../../../support/common/testTime";

const original = process.env[TEST_TIME_SCALE_ENV];

function setScale(value: string | undefined): void {
	if (value === undefined) delete process.env[TEST_TIME_SCALE_ENV];
	else process.env[TEST_TIME_SCALE_ENV] = value;
}

afterEach(() => setScale(original));

const configDirectory = resolve(process.cwd(), "src/test/tooling/config");

// The configs read the scale when they load, so each scale needs a fresh process.
const CONFIG_LOADER = `
const dir = process.argv[1];
const vitest = (await import(dir + "/vitest.config.ts")).default.test;
const coverage = (await import(dir + "/vitest.coverage.config.ts")).default.test;
const playwright = (await import(dir + "/playwright.config.ts")).default;
console.log(JSON.stringify({
	vitest: { testTimeout: vitest.testTimeout, hookTimeout: vitest.hookTimeout, teardownTimeout: vitest.teardownTimeout, pollTimeout: vitest.expect.poll.timeout },
	coverage: { testTimeout: coverage.testTimeout },
	playwright: { timeout: playwright.timeout, expectTimeout: playwright.expect.timeout },
}));
`;

function runConfigLoader(scale: string | undefined) {
	const env = { ...process.env };
	if (scale === undefined) delete env[TEST_TIME_SCALE_ENV];
	else env[TEST_TIME_SCALE_ENV] = scale;
	return spawnSync(process.execPath, ["-e", CONFIG_LOADER, configDirectory], { encoding: "utf8", env });
}

function loadConfigTimeouts(scale: string | undefined): unknown {
	const child = runConfigLoader(scale);
	expect(child.status, child.stderr).toBe(0);
	return JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "");
}

describe("test time scale", () => {
	it("keeps every time value unchanged when the scale is unset, empty or 1", () => {
		for (const value of [undefined, "", "  ", "1", "1.0", " 1 "]) {
			setScale(value);
			expect(testTimeScale(), String(value)).toBe(1);
			for (const ms of [0, 1, 5, 150, 999.5, 30_000, Number.POSITIVE_INFINITY]) {
				expect(testTime(ms), `${String(value)} ${ms}`).toBe(ms);
			}
		}
	});

	it("multiplies time values by the scale and rounds up to whole milliseconds", () => {
		setScale("3");
		expect(testTimeScale()).toBe(3);
		expect(testTime(5_000)).toBe(15_000);
		expect(testTime(150)).toBe(450);
		expect(testTime(0)).toBe(0);
		expect(testTime(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
		setScale("2.5");
		expect(testTime(5)).toBe(13);
		expect(testTime(1_000)).toBe(2_500);
		setScale("10");
		expect(testTime(30_000)).toBe(300_000);
	});

	it("rejects a scale that is not a decimal number of at least 1 instead of treating it as 1", () => {
		for (const value of ["abc", "0", "0.5", "-1", "1e3", "Infinity", "NaN", "10ms", "1,5", "+2", ".5", "2."]) {
			setScale(value);
			expect(() => testTimeScale(), value).toThrow(
				`NIMBLINGS_TEST_TIME_SCALE must be a decimal number of at least 1 (for example 1, 2.5 or 10); got ${JSON.stringify(value)}.`,
			);
			expect(() => testTime(1_000), value).toThrow(TEST_TIME_SCALE_ENV);
		}
	});

	it("multiplies the vitest and Playwright config timeouts and leaves them unchanged at scale 1", () => {
		const unset = loadConfigTimeouts(undefined);
		expect(unset).toEqual({
			vitest: { testTimeout: 30_000, hookTimeout: 60_000, teardownTimeout: 10_000, pollTimeout: 1_000 },
			coverage: { testTimeout: 15_000 },
			playwright: { timeout: 30_000, expectTimeout: 5_000 },
		});
		expect(loadConfigTimeouts("1")).toEqual(unset);
		expect(loadConfigTimeouts("3")).toEqual({
			vitest: { testTimeout: 90_000, hookTimeout: 180_000, teardownTimeout: 30_000, pollTimeout: 3_000 },
			coverage: { testTimeout: 45_000 },
			playwright: { timeout: 90_000, expectTimeout: 15_000 },
		});
	});

	it("fails loading the configs on an invalid scale", () => {
		const child = runConfigLoader("0.5");
		expect(child.status).not.toBe(0);
		expect(child.stderr).toContain('NIMBLINGS_TEST_TIME_SCALE must be a decimal number of at least 1 (for example 1, 2.5 or 10); got "0.5".');
	});

	it("reads the variable on every call", () => {
		setScale("2");
		expect(testTime(100)).toBe(200);
		setScale("4");
		expect(testTime(100)).toBe(400);
		setScale(undefined);
		expect(testTime(100)).toBe(100);
	});
});
