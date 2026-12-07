import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	closeConversation,
	completeModelCall,
	createActorConversation,
	createDefaultAINodeConversation,
	ensureCaptainActorConversation,
	publishArtifact,
	readConversationSync,
	readConversationTranscriptPageSync,
	startModelCall,
	startToolInvocation,
	startTurn,
	terminalizeTurn,
	submitCommand,
	transitionActorLifecycle,
	updateConversationTitle,
} from "../../../../../storage";
import {
	readIntrospectionConversationTurnsExactSync,
	readIntrospectionConversationsExactSync,
} from "../../../../../storage/repositoryReaders/introspectionHistoryListReadPlans";
import {
	readConversationAtEventSync,
	readConversationTurnAtEventSync,
} from "../../../../../storage/repositoryReaders/conversationHistoryAtEvent";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../../storage/operations/operationWriter";
import {
	continueTurnFromPauseInTx,
	pauseTurnAtSafeBoundaryInTx,
} from "../../../../../storage/sessions/executionDependencyFactOwner";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Conversation history Events", () => {
	it("reconstructs creation, title, closure and Actor lifecycle at exact Event coordinates", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "history_captain",
			conversation_id: "history_conversation",
			title: "Title A",
			created_at: at(1),
		});
		const createdSeq = eventSeq(
			db,
			"conversation.created",
			"history_conversation",
		);
		const afterFirstEnsure = maxEventSeq(db);
		ensureCaptainActorConversation(db, {
			actor_id: "history_captain",
			conversation_id: "history_conversation",
			title: "Title A",
			created_at: at(1),
		});
		expect(maxEventSeq(db)).toBe(afterFirstEnsure);

		expect(updateConversationTitle(db, "history_conversation", "Title B", at(2))).toBe(
			true,
		);
		const titleBSeq = eventSeq(
			db,
			"conversation.title_updated",
			"history_conversation",
		);
		const beforeNoop = maxEventSeq(db);
		expect(updateConversationTitle(db, "history_conversation", "Title B", at(3))).toBe(
			false,
		);
		expect(maxEventSeq(db)).toBe(beforeNoop);
		expect(updateConversationTitle(db, "history_conversation", "", at(4))).toBe(true);
		const emptyTitleSeq = latestEventSeq(
			db,
			"conversation.title_updated",
			"history_conversation",
		);
		transitionActorLifecycle(db, {
			actor_id: "history_captain",
			lifecycle: "closed",
			terminal_at: at(5),
		});
		const actorClosedSeq = eventSeq(db, "actor.lifecycle_changed", "history_captain");
		closeConversation(db, "history_conversation", at(6));
		const closedSeq = eventSeq(
			db,
			"conversation.closed",
			"history_conversation",
		);

		expect(readConversationSync(db, "history_conversation", createdSeq)).toMatchObject({
			title: "Title A",
			created_at: at(1),
			owner: { lifecycle: "active" },
		});
		expect(
			readConversationSync(db, "history_conversation", createdSeq),
		).not.toHaveProperty("closed_at");
		expect(readConversationSync(db, "history_conversation", titleBSeq)).toMatchObject({
			title: "Title B",
			owner: { lifecycle: "active" },
		});
		expect(
			readConversationSync(db, "history_conversation", emptyTitleSeq),
		).toMatchObject({ title: "", owner: { lifecycle: "active" } });
		expect(
			readConversationSync(db, "history_conversation", actorClosedSeq),
		).toMatchObject({ title: "", owner: { lifecycle: "closed" } });
		expect(readConversationSync(db, "history_conversation", closedSeq)).toMatchObject({
			title: "",
			closed_at: at(6),
			owner: { lifecycle: "closed" },
		});

		createDefaultAINodeConversation(db, {
			conversation_id: "history_default",
			title: "Default",
			created_at: at(7),
		});
		for (const actorKind of ["ordinary", "nimbling", "teammate"] as const) {
			createActorConversation(db, {
				actor_id: `history_${actorKind}`,
				actor_kind: actorKind,
				parent_actor_id: "history_captain",
				...(actorKind === "teammate"
					? { teammate_id: "teammate:history" }
					: {}),
				conversation_id: `history_${actorKind}_conversation`,
				title: actorKind,
				created_at: at(7),
			});
		}
		const creationRows = db.sqlite
			.prepare(`
				SELECT subject_id, payload_json FROM events
				WHERE event_type='conversation.created'
				ORDER BY event_seq
			`)
			.all() as Array<{ subject_id: string; payload_json: string }>;
		expect(creationRows).toHaveLength(5);
		expect(new Set(creationRows.map((row) => row.subject_id))).toEqual(
			new Set([
				"history_conversation",
				"history_default",
				"history_ordinary_conversation",
				"history_nimbling_conversation",
				"history_teammate_conversation",
			]),
		);
		for (const row of creationRows) {
			expect(Object.keys(JSON.parse(row.payload_json))).toEqual(["title"]);
		}
		expect(
			eventsFor(db, "conversation.title_updated", "history_conversation"),
		).toMatchObject([
			{ occurred_at: at(2), payload_json: JSON.stringify({ title: "Title B" }) },
			{ occurred_at: at(4), payload_json: JSON.stringify({ title: "" }) },
		]);
		expect(eventsFor(db, "conversation.closed", "history_conversation")).toEqual([
			expect.objectContaining({ occurred_at: at(6), payload_json: "{}" }),
		]);
	});

	it("dates every Item publication and a reused Artifact association without copying content", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "item_command",
			itemId: "item_input",
			turnId: "item_turn",
			text: "Input content must stay out of Events",
			createdAt: at(2),
		});
		startTurn(db, turnId, at(3));
		startModelCall(db, {
			model_call_id: "item_model",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});
		completeModelCall(db, {
			model_call_id: "item_model",
			responses: [
				{
					item_id: "item_tool_call",
					item_kind: "tool_call",
					json_body: { secret_body: "TOOL_BODY_MUST_NOT_BE_IN_EVENT" },
				},
			],
			terminal_at: at(5),
		});
		startToolInvocation(db, {
			tool_invocation_id: "item_tool",
			tool_id: "tool:file.read",
			source: {
				model_call_id: "item_model",
				tool_call_item_id: "item_tool_call",
			},
			created_at: at(6),
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "item_tool", at(6)),
		);
		publishArtifact(db, {
			artifact_id: "history_artifact",
			artifact_kind: "file",
			mime: "text/plain",
			bytes: new TextEncoder().encode("ARTIFACT_BYTES_MUST_NOT_BE_IN_EVENT"),
			links: [{ operation_id: "item_tool", role: "output", ordinal: 0 }],
			created_at: at(7),
		});
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "item_system",
				conversation_id: "item_conversation",
				item_kind: "system",
				text_body: "SYSTEM_BODY_MUST_NOT_BE_IN_EVENT",
				producer_turn_id: turnId,
				created_at: at(8),
			});
			appendAcceptedItemInTx(tx, {
				item_id: "item_handoff",
				conversation_id: "item_conversation",
				item_kind: "result_handoff",
				text_body: "HANDOFF_BODY_MUST_NOT_BE_IN_EVENT",
				producer_turn_id: turnId,
				created_at: at(8),
			});
		});
		const beforeLink = maxEventSeq(db);

		publishArtifact(db, {
			artifact_id: "history_artifact",
			artifact_kind: "file",
			mime: "text/plain",
			bytes: new TextEncoder().encode("ARTIFACT_BYTES_MUST_NOT_BE_IN_EVENT"),
			links: [
				{ conversation_item_id: "item_system", role: "attachment", ordinal: 0 },
			],
			created_at: at(9),
		});
		const afterLink = maxEventSeq(db);
		expect(afterLink).toBe(beforeLink + 1);

		const beforePage = readConversationTranscriptPageSync(
			db,
			"item_conversation",
			{ through_event_seq: beforeLink },
		);
		const afterPage = readConversationTranscriptPageSync(
			db,
			"item_conversation",
			{ through_event_seq: afterLink },
		);
		expect(
			beforePage?.turns[0]?.produced_items.find(
				(item) => item.item_id === "item_system",
			)?.artifact_refs,
		).toEqual([]);
		expect(
			afterPage?.turns[0]?.produced_items.find(
				(item) => item.item_id === "item_system",
			)?.artifact_refs,
		).toEqual([
			{
				artifact_id: "history_artifact",
				role: "attachment",
				ordinal: 0,
			},
		]);

		const publicationEvents = db.sqlite
			.prepare(`
				SELECT subject_id, payload_json FROM events
				WHERE event_type='conversation_item.published'
				ORDER BY event_seq
			`)
			.all() as Array<{ subject_id: string; payload_json: string }>;
		expect(publicationEvents.map((row) => row.subject_id)).toEqual([
			"item_input",
			"item_tool_call",
			"item_system",
			"item_handoff",
		]);
		expect(publicationEvents.every((row) => row.payload_json === "{}")).toBe(true);
		const linkEvents = eventsFor(
			db,
			"conversation_item.artifact_linked",
			"item_system",
		);
		expect(linkEvents).toHaveLength(1);
		expect(JSON.parse(linkEvents[0]?.payload_json ?? "null")).toEqual({
			artifact_link_id: expect.any(Number),
		});
		const allEventPayloads = JSON.stringify(
			db.sqlite.prepare("SELECT payload_json FROM events ORDER BY event_seq").all(),
		);
		for (const forbidden of [
			"Input content must stay out of Events",
			"TOOL_BODY_MUST_NOT_BE_IN_EVENT",
			"SYSTEM_BODY_MUST_NOT_BE_IN_EVENT",
			"HANDOFF_BODY_MUST_NOT_BE_IN_EVENT",
			"ARTIFACT_BYTES_MUST_NOT_BE_IN_EVENT",
		]) {
			expect(allEventPayloads).not.toContain(forbidden);
		}
	});

	it("reads an assistant Item's registered phase and refusal at an Event coordinate", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "phase_command",
			itemId: "phase_input",
			turnId: "phase_turn",
			text: "Say something",
			createdAt: at(2),
		});
		startTurn(db, turnId, at(3));
		startModelCall(db, {
			model_call_id: "phase_model",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});
		completeModelCall(db, {
			model_call_id: "phase_model",
			responses: [
				{
					item_id: "phase_commentary",
					item_kind: "assistant_output",
					text_body: "Thinking aloud",
					message_phase: "commentary",
				},
				{
					item_id: "phase_refusal",
					item_kind: "assistant_output",
					text_body: "I cannot help with that",
					message_phase: "final_answer",
					refusal: true,
				},
			],
			terminal_at: at(5),
		});
		expect(
			JSON.parse(eventsFor(db, "conversation_item.published", "phase_commentary")[0]?.payload_json ?? "null"),
		).toEqual({ phase: "commentary" });
		expect(
			JSON.parse(eventsFor(db, "conversation_item.published", "phase_refusal")[0]?.payload_json ?? "null"),
		).toEqual({ phase: "final_answer", refusal: true });

		const page = readConversationTranscriptPageSync(db, "item_conversation", {
			through_event_seq: maxEventSeq(db),
		});
		const produced = page?.turns.find((turn) => turn.turn.turn_id === turnId)?.produced_items;
		const commentary = produced?.find((item) => item.item_id === "phase_commentary");
		const refusal = produced?.find((item) => item.item_id === "phase_refusal");
		expect(commentary).toMatchObject({ message_phase: "commentary", text_body: "Thinking aloud" });
		expect(commentary?.refusal).toBeUndefined();
		expect(refusal).toMatchObject({
			message_phase: "final_answer",
			refusal: true,
			text_body: "I cannot help with that",
		});
	});

	it("reads a tool call whose starting Event carries a registered work_count at an Event coordinate", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "work_command",
			itemId: "work_input",
			turnId: "work_turn",
			text: "Run a counted tool",
			createdAt: at(2),
		});
		startTurn(db, turnId, at(3));
		startModelCall(db, {
			model_call_id: "work_model",
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(4),
		});
		completeModelCall(db, {
			model_call_id: "work_model",
			responses: [
				{ item_id: "work_tool_call", item_kind: "tool_call", json_body: { path: "a.txt" } },
			],
			terminal_at: at(5),
		});
		startToolInvocation(db, {
			tool_invocation_id: "work_tool",
			tool_id: "tool:file.read",
			source: { model_call_id: "work_model", tool_call_item_id: "work_tool_call" },
			created_at: at(6),
			work_count: {
				policy_version: 1,
				scope_key: "work_scope",
				targets: [{ key: "a.txt", label: "a.txt" }],
			},
		});
		const starting = db.sqlite
			.prepare("SELECT payload_json FROM events WHERE operation_id=? AND event_type='operation.starting'")
			.all("work_tool") as Array<{ payload_json: string }>;
		expect(starting).toHaveLength(1);
		expect(JSON.parse(starting[0]?.payload_json ?? "null")).toMatchObject({
			work_count: { scope_key: "work_scope" },
		});
		db.transaction((tx) => transitionOperationRunningInTx(tx, "work_tool", at(7)));

		const page = readConversationTranscriptPageSync(db, "item_conversation", {
			through_event_seq: maxEventSeq(db),
		});
		const toolCall = page?.turns
			.find((turn) => turn.turn.turn_id === turnId)
			?.produced_items.find((item) => item.item_id === "work_tool_call");
		expect(toolCall?.tool).toMatchObject({
			tool_invocation_id: "work_tool",
			tool_id: "tool:file.read",
			operation_status: "running",
		});
	});

	it("excludes an S+1 close from historical Conversation facts", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "capture_captain",
			conversation_id: "capture_conversation",
			title: "Capture before read",
			created_at: at(1),
		});
		const snapshot = maxEventSeq(db);
		closeConversation(db, "capture_conversation", at(2));
		// This proves historical filtering; it does not exercise public-entry snapshot capture.
		const historical = db.transaction((tx) =>
			readIntrospectionConversationsExactSync(tx, {
				filter: { conversation_id: "capture_conversation" },
				limit: 20,
				through_event_seq: snapshot,
			}),
		);
		expect(historical).toHaveLength(1);
		expect(historical[0]).toMatchObject({
			conversation_id: "capture_conversation",
		});
		expect(historical[0]).not.toHaveProperty("closed_at");
		expect(readConversationSync(db, "capture_conversation")).toMatchObject({
			closed_at: at(2),
		});
		expect(snapshot).toBeLessThan(maxEventSeq(db));
	});

	it("reads a Turn at an Event coordinate after model retry Events, and rejects unregistered Turn Events", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "retry_command",
			itemId: "retry_input",
			turnId: "retry_turn",
			text: "retry history",
			createdAt: at(2),
		});
		startTurn(db, turnId, at(3));
		const beforeRetry = maxEventSeq(db);
		const stateBefore = db.transaction((tx) =>
			readConversationTurnAtEventSync(tx, turnId, beforeRetry),
		);
		insertRawEvent(db, "turn.model_retry_updated", "turn", turnId, {});
		const afterRetry = maxEventSeq(db);
		const stateAfter = db.transaction((tx) =>
			readConversationTurnAtEventSync(tx, turnId, afterRetry),
		);
		expect(stateAfter).toEqual(stateBefore);
		expect(stateAfter?.status).toBe("running");

		// The replay reader and the "latest state event" list reader agree.
		const listed = db.transaction((tx) =>
			readIntrospectionConversationTurnsExactSync(tx, {
				filter: { turn_id: turnId },
				limit: 5,
				through_event_seq: afterRetry,
			}),
		);
		expect(listed).toHaveLength(1);
		expect(listed[0]?.status).toBe(stateAfter?.status);
		expect(listed[0]?.ready_event_seq).toBe(stateAfter?.ready_event_seq);
		expect(
			db.transaction((tx) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					filter: { turn_id: turnId },
					limit: 5,
					through_event_seq: (stateAfter?.ready_event_seq ?? 0) - 1,
				}),
			),
		).toEqual([]);

		terminalizeTurn(db, {
			turn_id: turnId,
			status: "completed",
			terminal_at: at(4),
		});
		expect(
			db.transaction((tx) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					filter: { turn_id: turnId },
					limit: 5,
					through_event_seq: maxEventSeq(db),
				}),
			)[0]?.status,
		).toBe("completed");

		// Historical state at S is also covered on the event reader; the older-S status read through
		// ExactSync is the next test.
		expect(
			db.transaction((tx) =>
				readConversationTurnAtEventSync(tx, turnId, afterRetry),
			),
		).toEqual(stateAfter);

		insertRawEvent(db, "turn.not_a_registered_event", "turn", turnId, {});
		const afterBogus = maxEventSeq(db);
		expect(() =>
			db.transaction((tx) =>
				readConversationTurnAtEventSync(tx, turnId, afterBogus),
			),
		).toThrow(/conversation_turn_history_event_kind_invalid/);
	});

	it("reads a Turn's status as it was at an older S", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "known_turn_command",
			itemId: "known_turn_input",
			turnId: "known_turn",
			text: "known Turn history defect",
			createdAt: at(2),
		});
		startTurn(db, turnId, at(3));
		const snapshot = maxEventSeq(db);
		terminalizeTurn(db, {
			turn_id: turnId,
			status: "completed",
			terminal_at: at(4),
		});
		expect(
			db.transaction((tx) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					filter: { turn_id: turnId },
					limit: 1,
					through_event_seq: snapshot,
				}),
			),
		).toEqual([
			expect.objectContaining({ turn_id: turnId, status: "running" }),
		]);
		const latest = maxEventSeq(db);
		expect(
			db.transaction((tx) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					filter: { turn_id: turnId },
					limit: 1,
					through_event_seq: latest,
				}),
			),
		).toEqual([
			expect.objectContaining({ turn_id: turnId, status: "completed" }),
		]);
	});

	it("filters Turns by status and ready range as they were at an older S", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const earlier = admitCaptainTurn(db, {
			commandId: "filter_earlier_command",
			itemId: "filter_earlier_input",
			turnId: "filter_earlier",
			text: "earlier",
			createdAt: at(2),
		});
		startTurn(db, earlier, at(3));
		terminalizeTurn(db, { turn_id: earlier, status: "completed", terminal_at: at(4) });
		const later = admitCaptainTurn(db, {
			commandId: "filter_later_command",
			itemId: "filter_later_input",
			turnId: "filter_later",
			text: "later",
			createdAt: at(5),
		});
		startTurn(db, later, at(6));
		const snapshot = maxEventSeq(db);
		terminalizeTurn(db, { turn_id: later, status: "completed", terminal_at: at(7) });
		const afterS = admitCaptainTurn(db, {
			commandId: "filter_after_command",
			itemId: "filter_after_input",
			turnId: "filter_after",
			text: "after S",
			createdAt: at(8),
		});
		const latest = maxEventSeq(db);
		const ids = (
			throughEventSeq: number,
			filter: Record<string, unknown>,
			limit = 10,
		) =>
			db
				.transaction((tx) =>
					readIntrospectionConversationTurnsExactSync(tx, {
						filter,
						limit,
						through_event_seq: throughEventSeq,
					}),
				)
				.map((turn) => turn.turn_id);

		// The later Turn exists at S and every filter below can see it at another S first.
		expect(ids(latest, { status: "completed" })).toEqual([earlier, later]);
		expect(ids(latest, { status: "queued" })).toEqual([afterS]);
		// Status at S, not the current status; an earlier non-matching Turn does not use up limit=1.
		expect(ids(snapshot, { status: "running" }, 1)).toEqual([later]);
		expect(ids(snapshot, { status: "completed" })).toEqual([earlier]);
		// limit=1 with two matches returns the sentinel row in order.
		expect(ids(latest, { status: "completed" }, 1)).toEqual([earlier, later]);
		// Exact ID and status intersect.
		expect(ids(snapshot, { turn_id: later, status: "completed" })).toEqual([]);
		expect(ids(latest, { turn_id: later, status: "completed" })).toEqual([later]);
		// A Turn admitted after S is not a candidate at S, through status or ready range.
		expect(ids(snapshot, { status: "queued" })).toEqual([]);
		expect(ids(snapshot, { after_event_seq: 0 })).toEqual([earlier, later]);
		// An unknown status matches nothing; it is not treated as "no filter".
		expect(ids(latest, { status: "not_a_status" })).toEqual([]);
	});

	it("reads a Turn's ready Event and ready-range filter as they were at an older S after a later Continue", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const turnId = admitCaptainTurn(db, {
			commandId: "ready_turn_command",
			itemId: "ready_turn_input",
			turnId: "ready_turn",
			text: "ready history",
			createdAt: at(2),
		});
		const firstReady = eventSeq(db, "turn.ready", turnId);
		const snapshot = maxEventSeq(db);
		db.transaction((tx) => {
			expect(pauseTurnAtSafeBoundaryInTx(tx, turnId, at(3))).toEqual({ status: "paused" });
			continueTurnFromPauseInTx(tx, turnId, at(4));
		});
		const secondReady = latestEventSeq(db, "turn.ready", turnId);
		expect(secondReady).toBeGreaterThan(snapshot);
		const read = (throughEventSeq: number, filter: Record<string, unknown> = {}) =>
			db.transaction((tx) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					filter: { turn_id: turnId, ...filter },
					limit: 1,
					through_event_seq: throughEventSeq,
				}),
			);
		expect(read(maxEventSeq(db))).toEqual([
			expect.objectContaining({ turn_id: turnId, ready_event_seq: secondReady }),
		]);
		expect(read(snapshot)).toEqual([
			expect.objectContaining({ turn_id: turnId, ready_event_seq: firstReady }),
		]);
		expect(read(snapshot, { before_event_seq: firstReady + 1 })).toEqual([
			expect.objectContaining({ turn_id: turnId }),
		]);
		expect(read(snapshot, { after_event_seq: firstReady })).toEqual([]);
	});

	it("returns a Turn with several ready Events once under a ready-range filter", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "item_captain",
			conversation_id: "item_conversation",
			created_at: at(1),
		});
		const resumed = admitCaptainTurn(db, {
			commandId: "range_resumed_command",
			itemId: "range_resumed_input",
			turnId: "range_resumed",
			text: "ready twice",
			createdAt: at(2),
		});
		db.transaction((tx) => {
			expect(pauseTurnAtSafeBoundaryInTx(tx, resumed, at(3))).toEqual({ status: "paused" });
			continueTurnFromPauseInTx(tx, resumed, at(4));
		});
		expect(eventsFor(db, "turn.ready", resumed)).toHaveLength(2);
		startTurn(db, resumed, at(5));
		terminalizeTurn(db, { turn_id: resumed, status: "completed", terminal_at: at(6) });
		const other = admitCaptainTurn(db, {
			commandId: "range_other_command",
			itemId: "range_other_input",
			turnId: "range_other",
			text: "ready once",
			createdAt: at(7),
		});
		const latest = maxEventSeq(db);
		const ids = (limit: number) =>
			db
				.transaction((tx) =>
					readIntrospectionConversationTurnsExactSync(tx, {
						filter: { after_event_seq: 0 },
						limit,
						through_event_seq: latest,
					}),
				)
				.map((turn) => turn.turn_id);
		// Both Turns match; with limit=1 the second one is the sentinel row.
		expect(ids(10)).toEqual([resumed, other]);
		expect(ids(1)).toEqual([resumed, other]);
	});

	it("reads a Conversation at an Event coordinate after an input delivery cancellation, and rejects unregistered Conversation Events", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "cancel_captain",
			conversation_id: "cancel_conversation",
			title: "Cancel",
			created_at: at(1),
		});
		const beforeCancel = maxEventSeq(db);
		insertRawEvent(
			db,
			"conversation.input_delivery_cancelled",
			"conversation",
			"cancel_conversation",
			{ client_command_id: "client_cancelled" },
		);
		const afterCancel = maxEventSeq(db);
		const before = db.transaction((tx) =>
			readConversationAtEventSync(tx, "cancel_conversation", beforeCancel),
		);
		const after = db.transaction((tx) =>
			readConversationAtEventSync(tx, "cancel_conversation", afterCancel),
		);
		expect(after).toEqual(before);
		expect(after?.title).toBe("Cancel");

		insertRawEvent(
			db,
			"conversation.not_a_registered_event",
			"conversation",
			"cancel_conversation",
			{},
		);
		const afterBogus = maxEventSeq(db);
		expect(() =>
			db.transaction((tx) =>
				readConversationAtEventSync(tx, "cancel_conversation", afterBogus),
			),
		).toThrow(/conversation_history_event_kind_invalid/);
	});
});

function admitCaptainTurn(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	input: {
		commandId: string;
		itemId: string;
		turnId: string;
		text: string;
		createdAt: string;
	},
): string {
	const accepted = submitCommand(db, {
		client_command_id: `client_${input.commandId}`,
		command_type: "captain.send_message",
		conversation_id: "item_conversation",
		input: { text: input.text },
		server_ids: {
			command_id: input.commandId,
			input_item_id: input.itemId,
		},
		now: input.createdAt,
	});
	if (accepted.kind !== "accepted")
		throw new Error("expected accepted Command");
	const applied = applyQueuedCommand(
		db,
		input.commandId,
		{ turn_id: input.turnId },
		input.createdAt,
	);
	if (applied.status !== "applied") throw new Error("expected applied Command");
	return input.turnId;
}

function insertRawEvent(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	eventType: string,
	subjectKind: string,
	subjectId: string,
	payload: Record<string, unknown>,
): void {
	db.sqlite
		.prepare(
			"INSERT INTO events(event_type, occurred_at, subject_kind, subject_id, payload_json) VALUES (?,?,?,?,?)",
		)
		.run(eventType, at(30), subjectKind, subjectId, JSON.stringify(payload));
}

function eventsFor(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	eventType: string,
	subjectId: string,
): Array<{ event_seq: number; occurred_at: string; payload_json: string }> {
	return db.sqlite
		.prepare(`
			SELECT event_seq, occurred_at, payload_json FROM events
			WHERE event_type=? AND subject_id=? ORDER BY event_seq
		`)
		.all(eventType, subjectId) as Array<{
		event_seq: number;
		occurred_at: string;
		payload_json: string;
	}>;
}

function eventSeq(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	eventType: string,
	subjectId: string,
): number {
	const rows = eventsFor(db, eventType, subjectId);
	if (rows.length !== 1) {
		throw new Error(`expected one ${eventType} Event for ${subjectId}`);
	}
	return rows[0]?.event_seq ?? 0;
}

function latestEventSeq(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	eventType: string,
	subjectId: string,
): number {
	return eventsFor(db, eventType, subjectId).at(-1)?.event_seq ?? 0;
}

function maxEventSeq(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): number {
	return (
		db.sqlite
			.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
			.get() as { event_seq: number }
	).event_seq;
}

function at(second: number): string {
	return `2026-09-02T04:00:${String(second).padStart(2, "0")}.000Z`;
}
