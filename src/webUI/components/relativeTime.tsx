import { useSyncExternalStore } from "react";
import { formatDateTime } from "./timeFormat";

const pad2 = (value: number) => String(value).padStart(2, "0");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Two units while the first is under 10, where the second still matters (`9m 40s`, `3d 10h`); from
 * 10 on the first alone (`12m`, `14h`), and a zero second unit is left out (`3d`).
 */
function twoUnits(big: number, bigUnit: string, small: number, smallUnit: string): string {
	return big < 10 && small > 0 ? `${big}${bigUnit} ${small}${smallUnit}` : `${big}${bigUnit}`;
}

/**
 * When something happened, as a short fuzzy time to two units while the second still matters
 *: `12s ago`, `1m 10s ago`, `32m ago`, `3h 5m ago` and `14h ago` today, `Yesterday 14:02`, `3d 10h ago`; from 100 days on the date,
 * `Mar 3`, with the year when it is not this year, `Mar 3, 2025`. Times a little in the future
 * (clock skew) read as `0s ago`.
 */
export function formatRelativeTime(value: string | undefined, now: number): string | undefined {
	if (!value) return undefined;
	const at = Date.parse(value);
	if (!Number.isFinite(at)) return undefined;
	const age = Math.max(0, now - at);
	const seconds = Math.floor(age / 1000);
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3600) return `${twoUnits(Math.floor(seconds / 60), "m", seconds % 60, "s")} ago`;
	const today = new Date(now);
	const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
	const minutes = Math.floor(seconds / 60);
	if (at >= startOfToday) return `${twoUnits(Math.floor(minutes / 60), "h", minutes % 60, "m")} ago`;
	const startOfYesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime();
	const date = new Date(at);
	if (at >= startOfYesterday) return `Yesterday ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
	// Days by the calendar, so a daylight-saving change never makes the day before yesterday `0d 23h`.
	const days = Math.round((startOfToday - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000);
	if (days < 100) {
		const hours = Math.max(0, Math.floor((age - days * 86_400_000) / 3_600_000) % 24);
		return `${twoUnits(days, "d", hours, "h")} ago`;
	}
	const day = `${MONTHS[date.getMonth()]} ${date.getDate()}`;
	return date.getFullYear() === today.getFullYear() ? day : `${day}, ${date.getFullYear()}`;
}

/** One shared clock for every relative time on the page, ticking every five seconds. */
const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;

function subscribeClock(listener: () => void): () => void {
	clockListeners.add(listener);
	if (!clockTimer) {
		clockNow = Date.now();
		clockTimer = setInterval(() => {
			clockNow = Date.now();
			for (const each of clockListeners) each();
		}, 5000);
	}
	return () => {
		clockListeners.delete(listener);
		if (clockListeners.size === 0 && clockTimer) {
			clearInterval(clockTimer);
			clockTimer = undefined;
		}
	};
}

export function useSharedClock(): number {
	return useSyncExternalStore(subscribeClock, () => clockNow, () => clockNow);
}

/** The reader's offset from UTC, for the full time on hover: `UTC+08:00`. */
function utcOffset(at: Date): string {
	const minutes = -at.getTimezoneOffset();
	const sign = minutes >= 0 ? "+" : "-";
	return `UTC${sign}${pad2(Math.floor(Math.abs(minutes) / 60))}:${pad2(Math.abs(minutes) % 60)}`;
}

/** The full local date and time with the reader's UTC offset, for hover text: `2026-10-31 14:02:17 UTC+08:00`. */
export function fullTimeText(value: string): string {
	const at = new Date(value);
	return Number.isNaN(at.getTime()) ? value : `${formatDateTime(value)} ${utcOffset(at)}`;
}

/** A fuzzy time that keeps itself current on the page's shared clock; hovering shows the full date and time. */
export function RelativeTime(props: { value: string; className?: string; title?: string }) {
	const now = useSharedClock();
	const full = fullTimeText(props.value);
	return <time className={props.className} dateTime={props.value} title={props.title ? `${props.title} (${full})` : full}>{formatRelativeTime(props.value, now) ?? full}</time>;
}
