import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readConversationPage,
} from "../../../../../server";
import { createStorageCaptainInteractionService } from "../../../../support/fakes/captainInteractionServiceStorage";
import { createCaptainMessageQueue } from "../../../../../server/captain/captainMessageQueue";
import { admitCaptainUserMessageCommand } from "../../../../../server/captain/captainQueueAuthority";
import { readCommandByClientIdSync } from "../../../../../storage";
import { createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const CAPTAIN_ACTOR_ID = "actor_captain";
const CAPTAIN_CONVERSATION_ID = "conversation_captain";

describe("server command boundary: normalized Captain queue authority", () => {
	it("applies one normalized Command and Turn, then makes an exact retry effect-free", async () => {
		const db = await openTempSessionDb();
		const context = await storageContext(db, "exact_retry");
		const body = captainBody("client_captain_exact_retry", "Build the graph.");

		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				body,
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "captain_turn.submit",
				result_ref: {
					kind: "message",
					conversation_id: CAPTAIN_CONVERSATION_ID,
				},
			},
		});
		const beforeRetry = factCounts(db);
		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				body,
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "already_applied",
				current_ref: {
					kind: "conversation",
					conversation_id: CAPTAIN_CONVERSATION_ID,
				},
			},
		});
		expect(factCounts(db)).toEqual(beforeRetry);

		const command = readCommandByClientIdSync(db, "client_captain_exact_retry");
		expect(command).toMatchObject({
			command_type: "captain.send_message",
			status: "applied",
			target_conversation_id: CAPTAIN_CONVERSATION_ID,
			failure_code: null,
			failure_json: null,
		});
		expect(readFreshTurnStatus(db, command?.applied_turn_id)).toBe("completed");
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("rejects a reused client id with different input without mutating facts", async () => {
		const db = await openTempSessionDb();
		const context = await storageContext(db, "conflict");
		await postCaptainUserMessageRoute(
			context,
			{ sessionId: db.session.session_id },
			captainBody("client_captain_conflict", "First request."),
		);
		const beforeConflict = factCounts(db);

		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				captainBody("client_captain_conflict", "Different request."),
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "command_conflict",
				reason: "request_hash_mismatch",
			},
		});
		expect(factCounts(db)).toEqual(beforeConflict);
	});

	it("drains two current-process Captain Commands in durable FIFO order without a claim or generation", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const ids = createDeterministicIdSource("captain-fifo");
		const authority = {
			db,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			ids,
		};
		const first = accepted(
			admitCaptainUserMessageCommand(authority, captainInput("client_fifo_a", "A")),
		);
		const second = accepted(
			admitCaptainUserMessageCommand(authority, captainInput("client_fifo_b", "B")),
		);
		const queue = createCaptainMessageQueue({
			db,
			projectRoot: db.session.project_root,
			ids,
		});
		expect(queue.readState(CAPTAIN_CONVERSATION_ID)).toEqual({
			status: "queued",
			pendingCount: 2,
			held: false,
		});
		const observed: string[] = [];
		const service = createStorageCaptainInteractionService({
			db,
			ids,
			onUserMessagePersisted(result) {
				const command = db.sqlite
					.prepare(
						"SELECT client_command_id FROM commands WHERE applied_turn_id=?",
					)
					.get(result.turnId) as { client_command_id: string } | undefined;
				if (command) observed.push(command.client_command_id);
			},
		});
		await service.submitUserMessage(first.input, first.persisted);
		await service.waitForIdle?.();
		expect(observed).toEqual(["client_fifo_a", "client_fifo_b"]);
		expect(readFreshTurns(db)).toEqual([
			[first.persisted.turnId, "completed"],
			[second.persisted.turnId, "completed"],
		]);
		expect(queue.readState(CAPTAIN_CONVERSATION_ID)).toEqual({
			status: "idle",
			pendingCount: 0,
			held: false,
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'captain_queue%'",
				)
				.all(),
		).toEqual([]);
	});

	it("exposes exact accepted client identities while the submitting request is still running", async () => {
		const db = await openTempSessionDb();
		let release!: () => void;
		let started!: () => void;
		const boundary = new Promise<void>((resolve) => { release = resolve; });
		const entered = new Promise<void>((resolve) => { started = resolve; });
		const context = await storageContext(db, "pending_ack", async () => {
			started();
			await boundary;
		});
		let responseReturned = false;
		const response = postCaptainUserMessageRoute(context, { sessionId: context.sessionId },
			captainBody("client_pending_ack", "Identical text"))
			.then((result) => { responseReturned = true; return result; });
		try {
			await entered;
			const second = accepted(admitCaptainUserMessageCommand({
				db, sessionId: context.sessionId, projectRoot: db.session.project_root,
			}, captainInput("client_other_ack", "Identical text")));
			const page = await readConversationPage(context, CAPTAIN_CONVERSATION_ID);
			if (page?.status !== "ok") throw new Error("Expected Conversation page");
			expect(responseReturned).toBe(false);
			expect(page.recent_turns).toHaveLength(1);
			expect(page.recent_turns[0]?.input_item).toMatchObject({
				accepted_client_command_id: "client_pending_ack",
			});
			expect(page.queued_inputs).toHaveLength(1);
			expect(page.queued_inputs[0]?.item).toMatchObject({
				item_id: second.persisted.userMessageId,
				accepted_client_command_id: "client_other_ack",
			});
		} finally {
			release();
			await response;
		}
	});

	it("keeps a failed Captain Turn terminal and does not re-execute it on retry", async () => {
		const db = await openTempSessionDb();
		let attemptCount = 0;
		const context = await storageContext(db, "failed_turn", () => {
			attemptCount += 1;
			throw new Error("bounded_captain_fixture_failure");
		});
		const body = captainBody("client_captain_failed", "Fail this fixture.");

		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				body,
			),
		).resolves.toMatchObject({
			body: {
				status: "failed",
				error: { code: "captain_user_message_failed" },
			},
		});
		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				body,
			),
		).resolves.toMatchObject({
			body: {
				status: "failed",
				error: { code: "captain_user_message_failed" },
			},
		});
		expect(attemptCount).toBe(1);
		const command = readCommandByClientIdSync(db, "client_captain_failed");
		expect(command).toMatchObject({
			command_type: "captain.send_message",
			status: "applied",
		});
		expect(readFreshTurnStatus(db, command?.applied_turn_id)).toBe("failed");
	});
});

async function storageContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	suffix: string,
	onUserMessagePersisted?: Parameters<
		typeof createStorageCaptainInteractionService
	>[0]["onUserMessagePersisted"],
): Promise<AppServerContext> {
	await ensureCaptainSessionFacts(db, undefined, undefined);
	return {
		sessionId: db.session.session_id,
		db,
		flowRunService: {
			startGraphVersionRun() {
				throw new Error("Captain message tests must not start FlowRuns.");
			},
		},
		captainInteractionService: createStorageCaptainInteractionService({
			db,
			ids: createDeterministicIdSource(`captain-${suffix}`),
			onUserMessagePersisted,
		}),
	};
}

function captainBody(clientCommandId: string, messageText: string) {
	return {
		client_command_id: clientCommandId,
		payload: {
			message_text: messageText,
			conversation_id: CAPTAIN_CONVERSATION_ID,
			requested_by: {
				actor_id: CAPTAIN_ACTOR_ID,
				conversation_id: CAPTAIN_CONVERSATION_ID,
			},
		},
	};
}

function captainInput(clientCommandId: string, messageText: string) {
	return {
		clientCommandId,
		messageText,
		conversationId: CAPTAIN_CONVERSATION_ID,
		requestedBy: {
			actorId: CAPTAIN_ACTOR_ID,
			conversationId: CAPTAIN_CONVERSATION_ID,
		},
	};
}

function accepted(admission: ReturnType<typeof admitCaptainUserMessageCommand>) {
	if (admission.kind !== "accepted") {
		throw new Error(`Expected accepted Captain admission, got ${admission.kind}.`);
	}
	return admission;
}

function factCounts(db: Awaited<ReturnType<typeof openTempSessionDb>>) {
	return Object.fromEntries(
		["commands", "conversation_items", "turns", "events"].map((table) => [
			table,
			(
				db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
					count: number;
				}
			).count,
		]),
	);
}

function readFreshTurnStatus(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	turnId: string | null | undefined,
): string | undefined {
	if (!turnId) return undefined;
	return (
		db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as
			| { status: string }
			| undefined
	)?.status;
}

function readFreshTurns(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): Array<[string, string]> {
	return (
		db.sqlite
			.prepare(
				"SELECT turn_id, status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal",
			)
			.all(CAPTAIN_CONVERSATION_ID) as Array<{
			turn_id: string;
			status: string;
		}>
	).map((turn) => [turn.turn_id, turn.status]);
}
