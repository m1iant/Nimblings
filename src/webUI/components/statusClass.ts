import { displayRunStatus } from "../../core";

/**
 * The colour of a status. Whatever reads as running is green, never the ✓ of success, so a work wait never turns a "running" label yellow; only waiting
 * for the user, pauses and recovery are yellow.
 */
export function statusClass(status: string): string {
	const normalized = status.toLowerCase();
	if (displayRunStatus(normalized) === "running") return "is-running";
	if (normalized === "not_run" || normalized === "ran") return "neutral";
	// Stopped on purpose (cancelled, interrupted, stopped) is purple everywhere, like the status markers; only failure is red.
	if (/cancel|interrupt|^stopped/.test(normalized)) return "stopped";
	if (/fail|error/.test(normalized)) return "danger";
	if (/wait|recover|stale|queued|partial/.test(normalized))
		return "warning";
	if (/run|active|refresh/.test(normalized)) return "info";
	if (/success|succeed|passed|done|complete|loaded|created/.test(normalized))
		return "success";
	return "neutral";
}
