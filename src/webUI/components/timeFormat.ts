function formatDuration(startedAt?: string, finishedAt?: string): string {
	if (!startedAt || !finishedAt) return "";
	const duration = Date.parse(finishedAt) - Date.parse(startedAt);
	if (!Number.isFinite(duration) || duration < 0) return "";
	const seconds = Math.round(duration / 1000);
	if (seconds >= 60) {
		const units = [[86400, "d"], [3600, "h"], [60, "m"], [1, "s"]] as const;
		const first = units.findIndex(([size]) => seconds >= size);
		return units.slice(first, first + 2).map(([size, unit], index) => {
			const value = Math.floor((index === 0 ? seconds : seconds % units[first]![0]) / size);
			return value ? `${value}${unit}` : "";
		}).filter(Boolean).join(" ");
	}
	if (duration >= 1000)
		return `${(duration / 1000).toFixed(duration >= 10000 ? 0 : 1)}s`;
	return `${duration}ms`;
}

/** Local wall-clock date and time to the second: `2026-09-14 21:49:09`. */
function formatDateTime(value?: string): string | undefined {
	if (!value) return undefined;
	const timestamp = Date.parse(value);
	if (!Number.isFinite(timestamp)) return value;
	const date = new Date(timestamp);
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(
		date.getDate(),
	)} ${formatLocalTime(value)}`;
}

/** Local wall-clock time to the second: `21:49:09`; for inline rows. */
function formatLocalTime(value?: string): string | undefined {
	if (!value) return undefined;
	const timestamp = Date.parse(value);
	if (!Number.isFinite(timestamp)) return value;
	const date = new Date(timestamp);
	return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(
		date.getSeconds(),
	)}`;
}

/**
 * Elapsed wall time: `41s` under a minute, `3:12` under an hour, then
 * `1:03:12`. Negative or unknown spans render as an empty string.
 */
function formatElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const totalSeconds = Math.floor(ms / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours === 0) return `${minutes}:${pad2(seconds)}`;
	return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

export {
	formatDateTime,
	formatDuration,
	formatElapsed,
	formatLocalTime,
};
