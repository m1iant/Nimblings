import { parseEventDraft } from "../eventWriter";
import { shellStopFenceSql } from "./shellStopFence";
import type { SessionDbHandle } from "../types";
import { nowIso } from "../utils";

/**
 * A person's statement that an unsettled Shell process (its ending was never confirmed: unknown, or a Stop the host
 * could not finish) is gone. It is one `shell_process.end_confirmed` event on the process's Operation: nothing is
 * signalled, no process table row changes, and a second statement changes nothing. Which states may be confirmed is
 * the caller's decision (it knows what the host holds); this only keeps the fact.
 */
export type ShellProcessEndConfirmation = {
	confirmed_at: string;
	/** A person said so (`user_confirmed_ended`), or the host's own Stop succeeded (`stop_succeeded`, the system's). */
	confirmed_by: "user" | "system";
	/** Which statement it is: a person's (`user_confirmed_ended`) or the host's own Stop that succeeded (`stop_succeeded`). */
	reason: ShellProcessEndConfirmationReason;
};

type ShellProcessEndConfirmationReason = "user_confirmed_ended" | "stop_succeeded";

type Source = { sqlite: Pick<SessionDbHandle["sqlite"], "prepare"> };

export function readShellProcessEndConfirmationSync(
	source: Source,
	processRef: string,
): ShellProcessEndConfirmation | undefined {
	const row = source.sqlite
		.prepare("SELECT occurred_at, json_extract(payload_json,'$.stopped_by') AS confirmed_by, json_extract(payload_json,'$.reason') AS reason FROM events WHERE operation_id=? AND event_type='shell_process.end_confirmed' ORDER BY event_seq LIMIT 1")
		.get(processRef) as { occurred_at: string; confirmed_by: string; reason: string | null } | null | undefined;
	if (!row) return undefined;
	const confirmedBy = row.confirmed_by === "system" ? "system" : "user";
	const reason: ShellProcessEndConfirmationReason = row.reason === "stop_succeeded" || row.reason === "user_confirmed_ended"
		? row.reason
		: confirmedBy === "user" ? "user_confirmed_ended" : "stop_succeeded";
	return { confirmed_at: row.occurred_at, confirmed_by: confirmedBy, reason };
}

function insertEndConfirmation(
	tx: { sqlite: Pick<SessionDbHandle["sqlite"], "prepare"> },
	processRef: string,
	at: string,
	payload: { stopped_by: "user"; reason: "user_confirmed_ended" } | { stopped_by: "system"; reason: "stop_succeeded" },
): void {
	const event = parseEventDraft({
		event_type: "shell_process.end_confirmed",
		operation_id: processRef,
		occurred_at: at,
		payload,
	});
	tx.sqlite
		.prepare("INSERT INTO events(event_type,occurred_at,operation_id,caused_by_event_seq,payload_json) VALUES(?,?,?,?,?)")
		.run(event.event_type, event.occurred_at, event.operation_id, null, JSON.stringify(event.payload));
}

/**
 * The host's Stop of a process succeeded (it let go of the process): record it, so a later host restart does not turn a process that
 * was really stopped into "unknown". Only a process whose stored ending is a Stop fence (see shell-stop-fence.ts) gets one, and only
 * once; a Stop that failed writes nothing, so that process still reads unknown after a restart. Every path that ends a process by
 * Stop calls this on success (the page's Stop, lifecycle cleanup, an Interrupt, a stopped Agent's processes).
 */
export function recordShellProcessStopSucceeded(
	db: SessionDbHandle,
	input: { process_ref: string; at?: string },
): { kind: "recorded" | "not_applicable" | "already_confirmed" } {
	return db.transaction((tx) => {
		if (readShellProcessEndConfirmationSync(tx, input.process_ref)) return { kind: "already_confirmed" as const };
		const fenced = tx.sqlite.prepare(`
			SELECT 1 FROM shell_processes process JOIN operations operation ON operation.operation_id=process.process_ref
			WHERE process.process_ref=? AND operation.operation_status IN ('finished','crashed') AND ${shellStopFenceSql("process")}
		`).get(input.process_ref);
		if (!fenced) return { kind: "not_applicable" as const };
		insertEndConfirmation(tx, input.process_ref, input.at ?? nowIso(), { stopped_by: "system", reason: "stop_succeeded" });
		return { kind: "recorded" as const };
	});
}

export function confirmShellProcessEnded(
	db: SessionDbHandle,
	input: { process_ref: string; at?: string },
): { kind: "confirmed" | "already_confirmed"; confirmed_at: string } {
	return db.transaction((tx) => {
		const existing = readShellProcessEndConfirmationSync(tx, input.process_ref);
		if (existing) return { kind: "already_confirmed" as const, confirmed_at: existing.confirmed_at };
		const at = input.at ?? nowIso();
		insertEndConfirmation(tx, input.process_ref, at, { stopped_by: "user", reason: "user_confirmed_ended" });
		return { kind: "confirmed" as const, confirmed_at: at };
	});
}
