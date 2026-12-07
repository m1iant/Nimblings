import { describe, expect, it } from "vitest";

import { formatDateTime, formatDuration, formatElapsed, formatLocalTime } from "../../../../../webUI/components/timeFormat";

describe("FlowRun time display", () => {
 it.each([[45,"45s"],[200,"3m 20s"],[8100,"2h 15m"],[97200,"1d 3h"],[15000353,"173d 14h"]])("formats %s seconds with at most two units",(seconds,label)=>{
  expect(formatDuration("2026-01-01T00:00:00.000Z",new Date(Date.parse("2026-01-01T00:00:00.000Z")+Number(seconds)*1000).toISOString())).toBe(label);
 });
 it("does not invent duration for missing, reversed or invalid timestamps",()=>{
  expect(formatDuration(undefined,"2026-01-01")).toBe("");expect(formatDuration("bad","2026-01-01")).toBe("");expect(formatDuration("2026-01-02","2026-01-01")).toBe("");
 });
	it("formats elapsed spans as seconds, minutes or hours", () => {
		expect(formatElapsed(0)).toBe("0s");
		expect(formatElapsed(999)).toBe("0s");
		expect(formatElapsed(41_000)).toBe("41s");
		expect(formatElapsed(59_999)).toBe("59s");
		expect(formatElapsed(60_000)).toBe("1:00");
		expect(formatElapsed(192_000)).toBe("3:12");
		expect(formatElapsed(3_599_000)).toBe("59:59");
		expect(formatElapsed(3_792_000)).toBe("1:03:12");
		expect(formatElapsed(36_000_000)).toBe("10:00:00");
		expect(formatElapsed(-1)).toBe("");
		expect(formatElapsed(Number.NaN)).toBe("");
	});

	it("renders local wall-clock time to the second without UTC or milliseconds", () => {
		const iso = "2026-09-14T13:49:09.644Z";
		const date = new Date(iso);
		const pad = (value: number) => String(value).padStart(2, "0");
		const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
		expect(formatLocalTime(iso)).toBe(time);
		expect(formatDateTime(iso)).toBe(
			`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`,
		);
		expect(formatDateTime(iso)).not.toContain("UTC");
		expect(formatDateTime(iso)).not.toContain(".644");
		expect(formatDateTime(iso)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
		expect(formatLocalTime(undefined)).toBeUndefined();
		expect(formatDateTime(undefined)).toBeUndefined();
		expect(formatLocalTime("not a date")).toBe("not a date");
	});

	it("keeps the Operation duration format unchanged", () => {
		expect(
			formatDuration("2026-09-14T00:00:00.000Z", "2026-09-14T00:00:12.500Z"),
		).toBe("13s");
		expect(
			formatDuration("2026-09-14T00:00:00.000Z", "2026-09-14T00:00:00.250Z"),
		).toBe("250ms");
	});
});
