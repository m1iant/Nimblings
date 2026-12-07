import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { ensureCaptainActorConversation, submitCommand } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP Message read route", () => {
	it("serves accepted Item and Command facts without a second Message authority", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_http_detail",
			conversation_id: "conversation_http_detail",
			created_at: "2026-09-05T10:00:00.000Z",
		});
		const accepted = submitCommand(db, {
			client_command_id: "client_http_detail",
			command_type: "captain.send_message",
			conversation_id: "conversation_http_detail",
			input: { text: "Normalized HTTP detail." },
			server_ids: {
				command_id: "command_http_detail",
				input_item_id: "message_http_detail",
			},
			now: "2026-09-05T10:00:01.000Z",
		});
		if (accepted.kind !== "accepted") {
			throw new Error(`HTTP Message Command admission was ${accepted.kind}.`);
		}
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext);

		try {
			const detail = await fetchJson(
				`${listener.url}/sessions/session_app_server/messages/message_http_detail`,
			);

			expect(detail.statusCode).toBe(200);
			expect(detail.body).toMatchObject({
				status: "ok",
				kind: "accepted_message",
				session_id: "session_app_server",
				message_id: "message_http_detail",
				item_id: "message_http_detail",
				conversation_id: "conversation_http_detail",
				body: {
					kind: "text",
					text: "Normalized HTTP detail.",
					truncated: false,
				},
				command: {
					command_id: "command_http_detail",
					command_type: "captain.send_message",
					command_status: "queued",
				},
			});
			const command = await fetchJson(
				`${listener.url}/sessions/session_app_server/commands/command_http_detail`,
			);
			expect(command).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					kind: "command",
					command_id: "command_http_detail",
					command_type: "captain.send_message",
					command_status: "queued",
				},
			});
			const serialized = JSON.stringify(detail.body);
			expect(serialized).not.toContain("content_text");
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain("request_hash");
			expect(serialized).not.toContain("client_command_id");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);

			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/messages/message_http_missing`,
			);
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					message_id: "message_http_missing",
				},
			});

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/messages/message_http_detail`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				message_id: "message_http_detail",
			});
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain("content_text");
			expect(wrongSessionSerialized).not.toContain("payload_json");
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}
