import { describe, expect, it } from "vitest";

import { createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	ensureCaptainSessionFacts,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { createStorageCaptainInteractionService } from "../../../../support/fakes/captainInteractionServiceStorage";
import {
	listConversationTurns,
	listConversations,
	readConversation,
	readConversationTurn,
	readStoredEventsSync,
} from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { listConversationItems } from "../../../../support/harnesses/storageHarness";

const MESSAGE_SECRET = "HTTP_CAPTAIN_USER_MESSAGE_SECRET";
const CONFLICT_MESSAGE_SECRET = "HTTP_CAPTAIN_USER_MESSAGE_CONFLICT_SECRET";

describe("server Node HTTP Captain user-message mutation route", () => {
	it("persists Captain messages through the real listener without starting FlowRuns or echoing message text", async () => {
		const db = await openTempSessionDb("session_app_server");
		await ensureCaptainSessionFacts(
			db,
			undefined,
			() => "2026-05-23T14:59:59.000Z",
		);
		let flowStartCalls = 0;
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			now: () => "2026-05-23T15:00:00.000Z",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					flowStartCalls += 1;
					throw new Error("Captain user message must not start FlowRun");
				},
			},
			captainInteractionService: createStorageCaptainInteractionService({
				db,
				ids: createDeterministicIdSource("http-captain-user-message"),
				now: () => "2026-05-23T15:00:00.000Z",
			}),
		} as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);
		const messageText = `Create a deployment workflow. ${MESSAGE_SECRET}`;

		try {
			const wrongSession = await postJson(
				`${listener.url}/sessions/session_other/captain-turns`,
				commandBody("client_http_captain_user_message_wrong_session", {
					message_text: messageText,
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				}),
			);
			const submitted = await postJson(
				`${listener.url}/sessions/session_app_server/captain-turns`,
				commandBody("client_http_captain_user_message", {
					message_text: messageText,
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				}),
			);

			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});
			expect(submitted).toMatchObject({
				statusCode: 200,
				body: {
					status: "accepted",
					command_type: "captain_turn.submit",
					target_ref: {
						kind: "conversation",
						session_id: "session_app_server",
						conversation_id: "conversation_captain",
					},
					read_model_hint: {
						kind: "session_timeline",
						session_id: "session_app_server",
					},
				},
			});
			const commandId = commandIdFrom(submitted.body);
			await context.captainInteractionService!.waitForIdle!();
			const command = db.sqlite.prepare(
				"SELECT command_id, status, input_item_id, applied_turn_id FROM commands WHERE command_id=?",
			).get(commandId) as { command_id: string; status: string; input_item_id: string; applied_turn_id: string | null };
			expect(command).toEqual({
				command_id: commandId,
				status: "applied",
				input_item_id: expect.any(String),
				applied_turn_id: expect.any(String),
			});
			const turnId = command.applied_turn_id!;
			await expect(readConversationTurn(db, turnId)).resolves.toMatchObject({
				turn_id: turnId,
				conversation_id: "conversation_captain",
				status: "completed",
			});

			await expect(
				readConversation(db, "conversation_captain"),
			).resolves.toMatchObject({
				conversation_id: "conversation_captain",
				owner_actor_id: "actor_captain",
			});
			expect(
				listConversationItems(db, {
					conversation_id: "conversation_captain",
				}),
			).toEqual([
				expect.objectContaining({
					item_id: command.input_item_id,
					item_kind: "user_input",
					text_body: messageText,
					turn_id: turnId,
				}),
			]);
			await expect(
				listConversations(db, { owner_actor_id: "actor_captain" }),
			).resolves.toHaveLength(1);
			await expect(
				listConversationTurns(db, {
					conversation_id: "conversation_captain",
				}),
			).resolves.toHaveLength(1);
			expect(
				readStoredEventsSync(db).filter(
					(event) => event.subject_kind === "flow_run",
				),
			).toHaveLength(0);
			expect(flowStartCalls).toBe(0);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });

			const duplicate = await postJson(
				`${listener.url}/sessions/session_app_server/captain-turns`,
				commandBody("client_http_captain_user_message", {
					message_text: messageText,
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				}),
			);
			expect(duplicate).toMatchObject({
				statusCode: 200,
				body: {
					status: "already_applied",
					current_ref: {
						kind: "conversation",
						conversation_id: "conversation_captain",
					},
				},
			});
			expect(
				listConversationItems(db, {
					conversation_id: "conversation_captain",
				}),
			).toHaveLength(1);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands").get()).toEqual({ count: 1 });

			const conflictText = `Create a different workflow. ${CONFLICT_MESSAGE_SECRET}`;
			const conflict = await postJson(
				`${listener.url}/sessions/session_app_server/captain-turns`,
				commandBody("client_http_captain_user_message", {
					message_text: conflictText,
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				}),
			);
			expect(conflict).toMatchObject({
				statusCode: 200,
				body: {
					status: "command_conflict",
					reason: "request_hash_mismatch",
				},
			});
			expect(
				listConversationItems(db, {
					conversation_id: "conversation_captain",
				}),
			).toHaveLength(1);

			for (const body of [
				wrongSession.body,
				submitted.body,
				duplicate.body,
				conflict.body,
			]) {
				const serialized = JSON.stringify(body);
				expect(serialized).not.toContain(messageText);
				expect(serialized).not.toContain(conflictText);
				expect(serialized).not.toContain(MESSAGE_SECRET);
				expect(serialized).not.toContain(CONFLICT_MESSAGE_SECRET);
				expect(serialized).not.toContain("message_text");
				expect(serialized).not.toContain("content_text");
				expect(serialized).not.toContain("payload_json");
				expect(serialized).not.toContain("diagnostics_json");
				expect(serialized).not.toContain(db.session.project_root);
				expect(serialized).not.toContain(db.session.db_path);
			}
		} finally {
			await listener.close();
			await context.captainInteractionService?.waitForIdle?.();
			context.captainInteractionService?.dispose?.();
			process.stdout.write(`${JSON.stringify({ kind: "http_captain_fixture_cleanup", pid: process.pid, url: listener.url, listener_closed: true })}\n`);
		}
	});
});

function commandBody(
	clientCommandId: string,
	payload: Record<string, unknown>,
): Record<string, unknown> {
	return {
		client_command_id: clientCommandId,
		payload,
	};
}

async function postJson(
	url: string,
	body: Record<string, unknown>,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, {
		method: "POST",
		body: JSON.stringify(body),
	});
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function commandIdFrom(body: unknown): string {
	const value = body as { command_id?: unknown };
	if (typeof value.command_id !== "string") {
		throw new Error("Expected command_id in command response.");
	}
	return value.command_id;
}
