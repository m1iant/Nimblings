import { firstLineWithin } from "../../core";
import { deliverAgentSpawnNoticesForTurn } from "./agentSpawnNotices";
import {
	SHELL_NOTICE_HOST_CLOSED_TEXT,
	SHELL_NOTICE_STOP_UNCONFIRMED_TEXT,
	SHELL_NOTICE_LOST_TEXT,
	deliverRuntimeNoticesIntoTurn,
	readUndeliveredRuntimeNoticesForTurnSync,
	type SessionDbHandle,
	type UndeliveredRuntimeNotice,
	type UndeliveredShellExitNotice,
	type UndeliveredReminderNotice,
} from "../../storage";

/**
 * The end of a background Shell command Captain started, and a reminder Captain scheduled coming due, reach Captain as
 * runtime notices. Like the notice of a background spawn each says it comes from the runtime, never from the user, and names what
 * it reports: the command and how it ended, or the reminder and the note Captain wrote.
 */

/** How much of each output tail a notice repeats: the end of the output, which is where a failure shows. */
const NOTICE_OUTPUT_TAIL_BYTES = 6 * 1024;

export function SHELL_EXIT_NOTICE_TEXT(input: {
	processRef: string;
	modelToolCallId?: string;
	command: string;
	/** What happened to the process; `unknown` when the host restarted and its end was not seen. */
	end: { kind: "exited"; exitCode: number } | { kind: "signal"; signal: string } | { kind: "timed_out" } | { kind: "stopped"; by?: string } | { kind: "unknown" } | { kind: "host_closed" };
	stdoutTail?: string;
	stderrTail?: string;
}): string {
	const how = {
		host_closed: SHELL_NOTICE_HOST_CLOSED_TEXT,
		exited: input.end.kind === "exited" ? `ended with exit code ${input.end.exitCode}` : "",
		signal: input.end.kind === "signal" ? `was ended by signal ${input.end.signal}` : "",
		timed_out: "timed out",
		stopped: `was asked to stop${input.end.kind === "stopped" && input.end.by ? ` by ${input.end.by}` : ""} before it ended by itself; the stop was requested, and ${SHELL_NOTICE_STOP_UNCONFIRMED_TEXT}, so do not start a replacement on its ports or files until you have checked`,
		unknown: `${SHELL_NOTICE_LOST_TEXT} (for example after a host restart), so it is not known whether it finished, how it ended, or whether the process is still running. Look at what it wrote and check for the process before relying on it; nothing was rerun`,
	}[input.end.kind];
	const lines = [
		`[Runtime notice, not a user message] Your background command ${input.processRef}${input.modelToolCallId ? ` (your tool call ${input.modelToolCallId})` : ""} ${how}.`,
		`Command: ${firstLineWithin(input.command, 300)}`,
	];
	const stdout = tailText(input.stdoutTail);
	const stderr = tailText(input.stderrTail);
	if (stdout) lines.push("Last of stdout:", stdout);
	if (stderr) lines.push("Last of stderr:", stderr);
	if (!stdout && !stderr && input.end.kind !== "unknown") {
		// A stop notice may precede the process's final stderr and exit confirmation.
		lines.push(input.end.kind === "stopped"
			? "No output was captured in this notice. Check the process for final output."
			: input.end.kind === "host_closed" ? "No output was captured." : "It wrote no output.");
	}
	return lines.join("\n");
}

/** The last NOTICE_OUTPUT_TAIL_BYTES of an output tail, cut at a UTF-8 character boundary, marked when shortened. */
function tailText(text: string | null | undefined): string {
	const trimmed = (text ?? "").replace(/\s+$/u, "");
	if (!trimmed) return "";
	const bytes = Buffer.from(trimmed, "utf8");
	if (bytes.length <= NOTICE_OUTPUT_TAIL_BYTES) return trimmed;
	const kept = bytes.subarray(bytes.length - NOTICE_OUTPUT_TAIL_BYTES).toString("utf8").replace(/^�+/u, "");
	return `[… ${bytes.length - NOTICE_OUTPUT_TAIL_BYTES} earlier bytes omitted …]\n${kept}`;
}

export function shellExitNoticeText(notice: UndeliveredShellExitNotice): string {
	const end = ((): Parameters<typeof SHELL_EXIT_NOTICE_TEXT>[0]["end"] => {
		if (notice.operation_status === "crashed" || notice.operation_outcome === "unknown" || notice.operation_outcome === "interrupted") return { kind: "unknown" };
		// End-confirmation owner verifies a close stop in the actual delivery transaction.
		if (notice.operation_outcome === "cancelled") {
			const by = notice.stopped_by_agent_kind === "captain" ? "Captain" : notice.stopped_by_agent_kind === "teammate" && notice.stopped_by_teammate_id ? `Teammate ${notice.stopped_by_teammate_id}` : undefined;
			return by ? { kind: "stopped", by } : { kind: "stopped" };
		}
		if (notice.timed_out === 1) return { kind: "timed_out" };
		if (notice.signal) return { kind: "signal", signal: notice.signal };
		return notice.exit_code === null ? { kind: "unknown" } : { kind: "exited", exitCode: notice.exit_code };
	})();
	return SHELL_EXIT_NOTICE_TEXT({
		processRef: notice.process_ref,
		...(notice.model_tool_call_id ? { modelToolCallId: notice.model_tool_call_id } : {}),
		command: notice.command,
		end,
		...(notice.stdout_tail ? { stdoutTail: notice.stdout_tail } : {}),
		...(notice.stderr_tail ? { stderrTail: notice.stderr_tail } : {}),
	});
}

/** A reminder delivered this long after it was due says so. */
const REMINDER_LATE_AFTER_MS = 60_000;

/**
 * Why a reminder reaches Captain late, only when that can be told from the facts: it fired late (the runtime was not watching at
 * its time, for example the host was stopped or the machine slept). A reminder that fired on time and waited for Captain's Turn or
 * for a pause to end is late too, but its cause is not recorded, so none is named.
 */
export function reminderLateness(row: Pick<UndeliveredReminderNotice, "due_at" | "fired_at">, deliveredAt: string): { late: boolean; reason?: string } {
	const late = Date.parse(deliveredAt) - Date.parse(row.due_at) >= REMINDER_LATE_AFTER_MS;
	if (!late) return { late: false };
	return Date.parse(row.fired_at) - Date.parse(row.due_at) >= REMINDER_LATE_AFTER_MS ? { late: true, reason: "the runtime was not watching this session at that time (for example the host was stopped)" } : { late: true };
}

export function scheduledReminderNoticeText(notice: UndeliveredReminderNotice, deliveredAt: string): string {
	const delaySeconds = Math.round((Date.parse(notice.due_at) - Date.parse(notice.created_at)) / 1000);
	const lines = [`[Runtime notice, not a user message] Reminder ${notice.reminder_id} (set at ${notice.created_at} for ${delaySeconds} s): ${notice.note}`];
	const lateness = reminderLateness(notice, deliveredAt);
	if (lateness.late) lines.push(`It was due at ${notice.due_at} and is delivered late${lateness.reason ? ` (${lateness.reason})` : ""}.`);
	return lines.join("\n");
}

/** The text of a due notice of either kind, built only from its own row. */
export function renderRuntimeNotice(notice: UndeliveredRuntimeNotice, deliveredAt: string): string {
	return notice.source_kind === "reminder" ? scheduledReminderNoticeText(notice, deliveredAt) : shellExitNoticeText(notice);
}

/** Hands every due notice (ended command, fired reminder) of the running Captain Turn to it, before its next model request. Returns how many. */
export function deliverRuntimeNoticesForTurn(db: SessionDbHandle, turnId: string, at?: string): number {
	const notices = readUndeliveredRuntimeNoticesForTurnSync(db, turnId);
	return deliverRuntimeNoticesIntoTurn(db, {
		turn_id: turnId,
		notice_ids: notices.map((notice) => notice.notice_id),
		render: renderRuntimeNotice,
		...(at ? { at } : {}),
	}).length;
}

/** Preserve the common pre-request order and one clock sample per delivery; Captain's Flow step follows at its caller. */
export function deliverTurnNotices(db: SessionDbHandle, turnId: string, now: () => string | undefined): void {
	deliverAgentSpawnNoticesForTurn(db, turnId, now());
	deliverRuntimeNoticesForTurn(db, turnId, now());
}
