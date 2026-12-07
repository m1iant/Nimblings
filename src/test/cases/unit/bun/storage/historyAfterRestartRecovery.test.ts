import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	readAcceptedMessageDetailFactsSync,
	recoverSessionStartup,
	startModelCall,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { createDeterministicClock } from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("historical reads of a Session after startup recovery", () => {
	it("reads an accepted Captain message at every Event position, before and after the restart's interruption", async () => {
		let db = await openTempSessionDb("session_restart_history");
		const clock = createDeterministicClock({ now: "2030-02-01T00:00:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		const captainConversation = ensureCaptainActorConversation(db, { conversation_id: "conversation_captain", created_at: now() });
		const command = submitCommand(db, {
			client_command_id: "client_restart_history",
			command_type: "captain.send_message",
			conversation_id: captainConversation.conversation_id,
			input: { text: "Summarize the repository." },
			server_ids: { command_id: "command_restart_history", input_item_id: "item_restart_history" },
			now: now(),
		});
		expect(command.kind).toBe("accepted");
		applyQueuedCommand(db, "command_restart_history", { turn_id: "turn_restart_history" }, now());
		startTurn(db, "turn_restart_history", now());
		// The host stops while the Turn waits on its model call; the next start recovers the Session.
		startModelCall(db, {
			model_call_id: "model_restart_history",
			turn_id: "turn_restart_history",
			provider_id: "fake",
			model_id: "deterministic",
			created_at: now(),
		});
		db = await reopenTempSessionDb(db);
		recoverSessionStartup({ db, now });
		const terminal = db.sqlite
			.prepare("SELECT event_seq, payload_json FROM events WHERE event_type='turn.terminal' AND subject_id='turn_restart_history'")
			.get() as { event_seq: number; payload_json: string } | undefined;
		// Precondition: startup recovery really wrote the restart's interruption.
		expect(JSON.parse(terminal?.payload_json ?? "null")).toMatchObject({
			status: "interrupted",
			stopped_by: { kind: "system", reason: "host_restart" },
		});

		expect(readAcceptedMessageDetailFactsSync(db, "item_restart_history")).toMatchObject({
			item_id: "item_restart_history",
			turn: { turn_id: "turn_restart_history", status: "interrupted" },
		});
		const latest = (db.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events").get() as { seq: number }).seq;
		const published = (
			db.sqlite
				.prepare("SELECT event_seq FROM events WHERE event_type='conversation_item.published' AND subject_id='item_restart_history'")
				.get() as { event_seq: number }
		).event_seq;
		const outcomes: Record<number, string> = {};
		for (let seq = published; seq <= latest; seq += 1) {
			try {
				const read = readAcceptedMessageDetailFactsSync(db, "item_restart_history", { kind: "event_snapshot", event_seq: seq });
				outcomes[seq] = read ? `read:${read.turn?.status ?? "no-turn"}` : "null";
			} catch (error) {
				outcomes[seq] = `error:${error instanceof Error ? error.message : String(error)}`;
			}
		}
		// Before its Command is admitted the message reads as absent (null); from the first readable
		// position on, every later one must read.
		const firstRead = Number(Object.entries(outcomes).find(([, outcome]) => outcome.startsWith("read:"))?.[0]);
		const failures = Object.entries(outcomes).filter(
			([seq, outcome]) => Number(seq) >= firstRead && !outcome.startsWith("read:"),
		);
		expect(firstRead).toBeLessThan(terminal?.event_seq ?? 0);
		expect({ terminal_event_seq: terminal?.event_seq, failures }).toEqual({ terminal_event_seq: terminal?.event_seq, failures: [] });
		expect(outcomes[latest]).toBe("read:interrupted");
		expect(outcomes[(terminal?.event_seq ?? 0) - 1]).not.toBe("read:interrupted");

		// Still checked against the writer's type, not opened up: a key the writer never writes is refused.
		// (Events are append-only, so the bad payload is a raw event appended after the real one.)
		db.sqlite
			.prepare("INSERT INTO events(event_type, occurred_at, subject_kind, subject_id, payload_json) VALUES ('turn.terminal', ?, 'turn', 'turn_restart_history', ?)")
			.run(now(), JSON.stringify({ status: "interrupted", stopped_by: { kind: "system", reason: "host_restart" }, unknown_key: 1 }));
		const bogus = latest + 1;
		expect(() => readAcceptedMessageDetailFactsSync(db, "item_restart_history", { kind: "event_snapshot", event_seq: bogus })).toThrow(
			`historical_event_payload_invalid: ${bogus}`,
		);
	});

	it("reads an accepted Captain message whose Turn failed with diagnostics, at the failure and after it", async () => {
		const db = await openTempSessionDb("session_failed_history");
		const clock = createDeterministicClock({ now: "2030-02-02T00:00:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		const captainConversation = ensureCaptainActorConversation(db, { conversation_id: "conversation_captain", created_at: now() });
		submitCommand(db, {
			client_command_id: "client_failed_history",
			command_type: "captain.send_message",
			conversation_id: captainConversation.conversation_id,
			input: { text: "Summarize the repository." },
			server_ids: { command_id: "command_failed_history", input_item_id: "item_failed_history" },
			now: now(),
		});
		applyQueuedCommand(db, "command_failed_history", { turn_id: "turn_failed_history" }, now());
		startTurn(db, "turn_failed_history", now());
		// The way a Captain model failure ends its Turn: turn.terminal carries the failure diagnostics.
		terminalizeTurn(db, {
			turn_id: "turn_failed_history",
			status: "failed",
			diagnostics: { code: "model_call_failed", message: "The provider refused the request." },
			terminal_at: now(),
		});
		const terminal = db.sqlite
			.prepare("SELECT event_seq FROM events WHERE event_type='turn.terminal' AND subject_id='turn_failed_history'")
			.get() as { event_seq: number };
		expect(
			readAcceptedMessageDetailFactsSync(db, "item_failed_history", { kind: "event_snapshot", event_seq: terminal.event_seq })?.turn,
		).toMatchObject({ turn_id: "turn_failed_history", status: "failed" });
	});
});
