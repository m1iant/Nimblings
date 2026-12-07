import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	closeSessionDb,
	ensureCaptainActorConversation,
	openSessionDb,
	readStoredEventsSync,
	startTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	eventTypes,
	parseEventDraft,
} from "../../../../../storage/eventWriter";

const roots: string[] = [];
const handles: SessionDbHandle[] = [];

afterEach(async () => {
	for (const db of handles.splice(0)) await closeSessionDb(db);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Fresh Conversation and Agent Event contracts", () => {
	it("writes one normalized subject Event for each accepted owner transition", async () => {
		const db = await openFixture();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			title: "Captain",
			created_at: "2026-09-07T00:00:00.000Z",
		});
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: "item_user_1",
				conversation_id: "conversation_captain",
				item_kind: "user_input",
				text_body: "Hello",
				created_at: "2026-09-07T00:00:01.000Z",
			});
			createTurnInTx(tx, {
				turn_id: "turn_captain_1",
				conversation_id: "conversation_captain",
				input_item_id: item.item_id,
				actor_id: "actor_captain",
				created_at: "2026-09-07T00:00:02.000Z",
			});
		});
		startTurn(db, "turn_captain_1", "2026-09-07T00:00:03.000Z");

		expect(
			readStoredEventsSync(db).map((event) => ({
				type: event.event_type,
				subject_kind: event.subject_kind,
				subject_id: event.subject_id,
			})),
		).toEqual([
			{ type: "actor.created", subject_kind: "actor", subject_id: "actor_captain" },
			{
				type: "conversation.created",
				subject_kind: "conversation",
				subject_id: "conversation_captain",
			},
			{
				type: "conversation_item.published",
				subject_kind: "conversation_item",
				subject_id: "item_user_1",
			},
			{ type: "turn.ready", subject_kind: "turn", subject_id: "turn_captain_1" },
			{
				type: "turn.running",
				subject_kind: "turn",
				subject_id: "turn_captain_1",
			},
		]);
	});

	it("registers explicit Queue effects but no retired lease, wait, or component-prefixed Event", () => {
		expect(
			eventTypes.filter((type) =>
				/(?:^|\.)(?:lease|turn_wait)|^(?:agents|conversations|model|tools|flow)\./u.test(
					type,
				),
			),
		).toEqual([]);
		expect(eventTypes.filter((type) => type.startsWith("queue."))).toEqual([
			"queue.item.cancelled", "queue.cleared", "queue.item.edited",
			"queue.item.moved", "queue.held", "queue.released",
		]);
		for (const retiredType of [
			"agents.child_turn.started",
			"conversations.turn_wait.started",
			"model.model_call.started",
			"tools.tool_invocation.completed",
		]) {
			expect(() =>
				parseEventDraft({
					event_type: retiredType,
					subject_kind: "turn",
					subject_id: "turn_1",
					payload: {},
				}),
			).toThrow(`unregistered_event_type: ${retiredType}`);
		}
	});

	it("rejects a valid Event type with the wrong subject or extra envelope key", () => {
		expect(() =>
			parseEventDraft({
				event_type: "turn.ready",
				subject_kind: "conversation",
				subject_id: "turn_1",
				payload: {},
			}),
		).toThrow("turn.ready requires subject_kind=turn");
		expect(() =>
			parseEventDraft({
				event_type: "turn.ready",
				subject_kind: "turn",
				subject_id: "turn_1",
				payload: {},
				actor_id: "actor_legacy",
			}),
		).toThrow("unexpected_event_field: actor_id");
	});
});

async function openFixture(): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-event-contracts-"));
	roots.push(root);
	const { db } = await openSessionDb({
		session_id: "session_event_contracts",
		project_root: root,
		state_dir: join(root, "state"),
	});
	handles.push(db);
	return db;
}
