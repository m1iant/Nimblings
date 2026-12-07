import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getCommandDetailRoute,
	getMessageDetailRoute,
	readCommandDetail,
	readElementPage,
	readMessageDetail,
} from "../../../../../server";
import {
	applyQueuedCommand,
	cancelQueuedCommand,
	ensureCaptainActorConversation,
	submitCommand,
} from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const at = (second: number) =>
	`2026-09-05T09:00:${String(second).padStart(2, "0")}.000Z`;

describe("server normalized accepted Message and Command detail", () => {
	it("presents queued and applied state from the normalized Item, Command, and Turn", async () => {
		const context = await createContext();
		seedMessage(context, "state", "Hello from normalized facts");

		expect(readMessageDetail(context, "state_item")).toMatchObject({
			status: "ok",
			kind: "accepted_message",
			message_id: "state_item",
			body: { kind: "text", text: "Hello from normalized facts" },
			command: {
				command_id: "state_command",
				command_status: "queued",
				queue: { position: 1 },
			},
		});
		expect(readMessageDetail(context, "state_item")).not.toHaveProperty("turn");
		expect(readCommandDetail(context, "state_command")).toMatchObject({
			status: "ok",
			kind: "command",
			command_type: "captain.send_message",
			command_status: "queued",
		});

		applyQueuedCommand(
			context.db,
			"state_command",
			{ turn_id: "state_turn" },
			at(3),
		);
		expect(readMessageDetail(context, "state_item")).toMatchObject({
			command: {
				command_status: "applied",
				effect: { kind: "turn", turn_id: "state_turn" },
			},
			turn: { turn_id: "state_turn", status: "queued" },
		});

		const messageElement = await readElementPage(context, "message:state_item");
		expect(messageElement).toMatchObject({
			page_kind: "message",
			page_status: "applied",
			body: { kind: "accepted_message", message_id: "state_item" },
		});
		const commandElement = await readElementPage(
			context,
			"command:state_command",
		);
		expect(commandElement).toMatchObject({
			page_kind: "command",
			page_status: "applied",
			body: { kind: "command", command_id: "state_command" },
		});
	});

	it("keeps a fixed Event boundary stable across later apply and cancel writes", async () => {
		const context = await createContext();
		seedMessage(context, "fixed", "fixed");
		const acceptedSeq = eventSeq(context, "fixed_command", "command.accepted");
		const fixedMessage = readMessageDetail(context, "fixed_item", {
			snapshotEventSeq: acceptedSeq,
		});
		const fixedCommand = readCommandDetail(context, "fixed_command", {
			snapshotEventSeq: acceptedSeq,
		});
		expect(fixedMessage).toMatchObject({
			target_ref: { kind: "message", snapshot_event_seq: acceptedSeq },
			command: {
				target_ref: { kind: "command", snapshot_event_seq: acceptedSeq },
			},
		});
		expect(fixedCommand).toMatchObject({
			target_ref: { kind: "command", snapshot_event_seq: acceptedSeq },
		});
		if (fixedCommand.status !== "ok") throw new Error("Expected fixed Command.");
		expect(fixedCommand.related_refs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "message",
					snapshot_event_seq: acceptedSeq,
				}),
			]),
		);
		cancelQueuedCommand(context.db, "fixed_command", at(4));

		expect(
			readMessageDetail(context, "fixed_item", {
				snapshotEventSeq: acceptedSeq,
			}),
		).toEqual(fixedMessage);
		expect(
			readCommandDetail(context, "fixed_command", {
				snapshotEventSeq: acceptedSeq,
			}),
		).toEqual(fixedCommand);
		expect(readCommandDetail(context, "fixed_command")).toMatchObject({
			command_status: "cancelled",
		});
	});

	it("returns exact 400/404/500 route states and fixed redacted errors", async () => {
		const context = await createContext();
		seedMessage(context, "error", "body");

		expect(
			getMessageDetailRoute(context, {
				sessionId: "session_other",
				messageId: "error_item",
			}),
		).toMatchObject({ http_status: 404, body: { status: "not_found" } });
		expect(
			getMessageDetailRoute(context, {
				sessionId: context.sessionId,
				messageId: "bad id",
			}),
		).toMatchObject({ http_status: 400, body: { status: "invalid_request" } });
		expect(
			getCommandDetailRoute(context, {
				sessionId: context.sessionId,
				commandId: "missing_command",
			}),
		).toMatchObject({ http_status: 404, body: { status: "not_found" } });
		expect(
			getCommandDetailRoute(context, {
				sessionId: context.sessionId,
				commandId: "error_command",
				snapshotEventSeq: Number.NaN,
			}),
		).toMatchObject({ http_status: 400, body: { status: "invalid_request" } });

		context.db.sqlite
			.prepare(`
				INSERT INTO events (
				  event_type, occurred_at, subject_kind, subject_id, payload_json
				) VALUES ('command.accepted', ?, 'command', 'error_command', ?)
			`)
			.run(at(5), JSON.stringify({ command_type: "graph.run" }));
		const commandError = getCommandDetailRoute(context, {
			sessionId: context.sessionId,
			commandId: "error_command",
		});
		expect(commandError).toEqual({
			http_status: 500,
			body: {
				status: "stored_fact_error",
				session_id: context.sessionId,
				command_id: "error_command",
				error: {
					code: "command_stored_fact_invalid",
					message: "Stored Command facts could not be materialized.",
				},
			},
		});
		expect(
			getMessageDetailRoute(context, {
				sessionId: context.sessionId,
				messageId: "error_item",
			}),
		).toEqual({
			http_status: 500,
			body: {
				status: "stored_fact_error",
				session_id: context.sessionId,
				message_id: "error_item",
				error: {
					code: "message_stored_fact_invalid",
					message: "Stored accepted Message facts could not be materialized.",
				},
			},
		});
		const serialized = JSON.stringify(commandError);
		expect(serialized).not.toContain("payload_json");
		expect(serialized).not.toContain("graph.run");
		expect(serialized).not.toContain(context.db.session.db_path);
	});

	it("bounds Tool-origin-looking Message text without rewriting it", async () => {
		const context = await createContext();
		const secret = "super-secret-value";
		const privatePath = "/Users/private-person/project/credential.txt";
		seedMessage(
			context,
			"privacy",
			`token=${secret}\npath=${privatePath}\n${"🙂".repeat(20_000)}`,
		);
		const detail = readMessageDetail(context, "privacy_item");
		expect(detail).toMatchObject({
			status: "ok",
			body: { kind: "text", truncated: true, max_chars: 16_000 },
		});
		const serialized = JSON.stringify(detail);
		expect(serialized).toContain(`token=${secret}\\npath=${privatePath}`);
		expect(serialized.length).toBeLessThan(40_000);
	});
});

async function createContext(): Promise<AppServerContext> {
	const db = await openTempSessionDb();
	return {
		sessionId: db.session.session_id,
		db,
	} as AppServerContext;
}

function seedMessage(
	context: AppServerContext,
	suffix: string,
	text: string,
): void {
	ensureCaptainActorConversation(context.db, {
		actor_id: `${suffix}_actor`,
		conversation_id: `${suffix}_conversation`,
		created_at: at(1),
	});
	expect(
		submitCommand(context.db, {
			client_command_id: `${suffix}_client`,
			command_type: "captain.send_message",
			conversation_id: `${suffix}_conversation`,
			input: { text },
			server_ids: {
				command_id: `${suffix}_command`,
				input_item_id: `${suffix}_item`,
			},
			now: at(2),
		}),
	).toMatchObject({ kind: "accepted" });
}

function eventSeq(
	context: AppServerContext,
	subjectId: string,
	eventType: string,
): number {
	const row = context.db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE subject_kind='command' AND subject_id=? AND event_type=?
		`)
		.get(subjectId, eventType) as { event_seq: number };
	return row.event_seq;
}
