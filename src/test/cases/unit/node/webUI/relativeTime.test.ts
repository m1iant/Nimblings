import { describe, expect, it } from "vitest";
import { formatRelativeTime } from "../../../../../webUI/components/relativeTime";

describe("short fuzzy times", () => {
	// Local wall-clock dates, so the day boundaries match the reader's.
	const now = new Date(2026, 9, 31, 14, 30, 0).getTime();
	const local = (month: number, day: number, hour: number, minute: number, year = 2026, second = 0) => new Date(year, month, day, hour, minute, second).toISOString();
	it("gives two units while the first is under 10, leaving out a zero second unit, and Yesterday with its clock", () => {
		expect(formatRelativeTime(new Date(now - (9 * 60 + 40) * 1000).toISOString(), now)).toBe("9m 40s ago");
		expect(formatRelativeTime(new Date(now - (32 * 60 + 15) * 1000).toISOString(), now)).toBe("32m ago");
		expect(formatRelativeTime(new Date(now - 59_000).toISOString(), now)).toBe("59s ago");
		expect(formatRelativeTime(new Date(now - 70_000).toISOString(), now)).toBe("1m 10s ago");
		expect(formatRelativeTime(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5m ago");
		expect(formatRelativeTime(local(9, 31, 0, 10), now)).toBe("14h ago");
		expect(formatRelativeTime(local(9, 31, 12, 30), now)).toBe("2h ago");
		expect(formatRelativeTime(local(9, 30, 23, 52), now)).toBe("Yesterday 23:52");
		expect(formatRelativeTime(local(9, 28, 4, 30), now)).toBe("3d 10h ago");
		expect(formatRelativeTime(local(9, 28, 14, 30), now)).toBe("3d ago");
		expect(formatRelativeTime(local(9, 19, 4, 30), now)).toBe("12d ago");
	});
	it("counts days by the calendar, across a daylight-saving change too", () => {
		// 2026-03-29 is Europe's change; the calendar keeps whole days in any zone.
		const afterChange = new Date(2026, 2, 31, 12, 0).getTime();
		expect(formatRelativeTime(new Date(2026, 2, 28, 12, 0).toISOString(), afterChange)).toBe("3d ago");
		expect(formatRelativeTime(new Date(2026, 2, 29, 23, 30).toISOString(), afterChange)).toBe("2d ago");
		expect(formatRelativeTime(local(6, 24, 0, 0), now)).toBe("99d ago");
	});
	it("writes the date from 100 days on, with the year when it is another year", () => {
		expect(formatRelativeTime(local(6, 23, 23, 59), now)).toBe("Jul 23");
		expect(formatRelativeTime(local(2, 3, 9, 0, 2025), now)).toBe("Mar 3, 2025");
	});
	it("prefers minutes just after midnight and reads a slightly future time or no time sensibly", () => {
		const justAfterMidnight = new Date(2026, 9, 31, 0, 5).getTime();
		expect(formatRelativeTime(local(9, 30, 23, 50), justAfterMidnight)).toBe("15m ago");
		expect(formatRelativeTime(local(9, 30, 22, 0), justAfterMidnight)).toBe("Yesterday 22:00");
		expect(formatRelativeTime(new Date(now + 3000).toISOString(), now)).toBe("0s ago");
		expect(formatRelativeTime(undefined, now)).toBeUndefined();
		expect(formatRelativeTime("not a time", now)).toBeUndefined();
	});
});
