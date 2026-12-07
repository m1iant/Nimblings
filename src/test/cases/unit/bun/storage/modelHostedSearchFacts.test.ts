import { describe, expect, it } from "vitest";
import type { HostedSearchActivity } from "../../../../../core";
import {
	generateDurableModel,
	type ModelCallPersistence,
	type ModelCallPersistenceEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	materializeModelResponseSync,
	readModelHostedToolCallsSync,
	readTurnHostedSearchesSync,
	startTurn,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { stopExactTurnInTx } from "../../../../../storage/sessions/executionScopeStop";
import { readOperationStateAtEventSync } from "../../../../../storage/repositoryReaders/conversationHistoryAtEvent";
import {
	storageModelRequest,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const search: HostedSearchActivity = {
	provider_tool_call_id: "ws_same",
	tool_id: "tool:web.search",
	status: "in_progress",
};

describe("durable hosted search facts", () => {
	it("keeps partial search snapshots, model state and response anchors at the requested event boundary", async () => {
		let db = await openTempSessionDb();
		startOwner(db);
		const boundaries: number[] = [];
		const base = createStorageModelCallPersistence({ db });
		const persistence: ModelCallPersistence = {
			allocateIds: (input) => base.allocateIds(input),
			writeArtifact: (input) => base.writeArtifact(input),
			async appendEvent(event) {
				await base.appendEvent(event);
				if (event.event_type === "model.model_call.hosted_activity") {
					boundaries.push(
						required(readTurnHostedSearchesSync(db, ["turn_service"])[0])
							.latest_event_seq,
					);
				}
			},
		};
		const queried = {
			...search,
			action: { type: "search", query: "actual query" },
		};
		await generateDurableModel({
			request: storageModelRequest(),
			persistence,
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "snapshots",
						events: [
							{ kind: "hosted_tool_call", tool_call: search },
							{ kind: "hosted_tool_call", tool_call: queried },
							{ kind: "hosted_tool_call", tool_call: queried },
							{
								kind: "hosted_tool_call",
								tool_call: {
									...search,
									status: "completed",
									action: { sources: [] },
								},
							},
							{ kind: "text_delta", text: "Answer." },
						],
					},
				],
			}),
			execution: {
				model_call_id: "call_snapshots",
				operation_id: "call_snapshots",
				session_id: "session_test",
			},
		});
		expect(boundaries).toHaveLength(4);
		expect(boundaries[1]).toBe(boundaries[2]);
		expect(new Set(boundaries).size).toBe(3);
		const firstBoundary = required(boundaries[0]);
		const queryBoundary = required(boundaries[1]);
		expect(
			readTurnHostedSearchesSync(db, ["turn_service"], firstBoundary),
		).toEqual([
			{
				turn_id: "turn_service",
				model_call_id: "call_snapshots",
				model_call_ordinal: 1,
				first_event_seq: firstBoundary,
				latest_event_seq: firstBoundary,
				activity: search,
				model_status: "running",
			},
		]);
		expect(
			readModelHostedToolCallsSync(db, "call_snapshots", queryBoundary),
		).toEqual([queried]);
		expect(
			readOperationStateAtEventSync(db, "call_snapshots", queryBoundary),
		).toMatchObject({ operation_status: "running" });
		expect(
			readTurnHostedSearchesSync(db, ["turn_service"], firstBoundary - 1),
		).toEqual([]);
		const current = readTurnHostedSearchesSync(db, ["turn_service"]);
		expect(current).toEqual([
			expect.objectContaining({
				model_status: "finished",
				model_outcome: "success",
				// Ordinal 2 is the search's own history Item, stored just before the response.
				response_first_item_ordinal: 3,
				activity: {
					...queried,
					status: "completed",
					action: { ...queried.action, sources: [] },
				},
			}),
		]);
		expect(required(current[0]).latest_event_seq).toBe(boundaries[3]);
		expect(
			readTurnHostedSearchesSync(
				db,
				["turn_service"],
				required(current[0]).latest_event_seq,
			)[0],
		).not.toHaveProperty("response_first_item_ordinal");
		db = await reopenTempSessionDb(db);
		expect(readTurnHostedSearchesSync(db, ["turn_service"])).toEqual(current);
		expect(
			materializeModelResponseSync(db, "call_snapshots")?.hosted_tool_calls,
		).toEqual(current.map((row) => row.activity));
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM tool_invocations").get(),
		).toEqual({ count: 0 });
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='tool_call'",
				)
				.get(),
		).toEqual({ count: 0 });
	});

	it("separates reused provider IDs across ModelCalls and reads only the exact requested Turns", async () => {
		const db = await openTempSessionDb();
		startOwner(db);
		await finishSearch(db, "turn_service", "call_one", "query one");
		await finishSearch(db, "turn_service", "call_two", "query two");
		terminalizeTurn(db, { turn_id: "turn_service", status: "completed" });
		startOwner(db, "turn_second");
		await finishSearch(db, "turn_second", "call_three", "query three");
		const first = readTurnHostedSearchesSync(db, ["turn_service"]);
		expect(
			first.map((row) => [
				row.model_call_id,
				row.model_call_ordinal,
				row.activity.action?.query,
			]),
		).toEqual([
			["call_one", 1, "query one"],
			["call_two", 2, "query two"],
		]);
		expect(
			readTurnHostedSearchesSync(db, ["turn_second"]).map(
				(row) => row.model_call_id,
			),
		).toEqual(["call_three"]);
		expect(readTurnHostedSearchesSync(db, [])).toEqual([]);
		expect(readTurnHostedSearchesSync(db, ["missing_turn"])).toEqual([]);
	});

	it("anchors failed partial search before a later response without search and respects historical visibility", async () => {
		let db = await openTempSessionDb();
		startOwner(db);
		const persistence = createStorageModelCallPersistence({ db });
		await generateDurableModel({
			request: storageModelRequest(),
			persistence,
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "failed",
						events: [
							{ kind: "hosted_tool_call", tool_call: search },
							{
								kind: "failed",
								error: {
									code: "provider_unavailable",
									message: "Temporarily unavailable",
									retryable: true,
								},
							},
						],
					},
				],
			}),
			execution: { model_call_id: "call_failed", operation_id: "call_failed" },
		});
		const beforeRetry = required(
			readTurnHostedSearchesSync(db, ["turn_service"])[0],
		);
		expect(beforeRetry).not.toHaveProperty("next_response_first_item_ordinal");
		await generateDurableModel({
			request: storageModelRequest(),
			persistence,
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "answer",
						events: [{ kind: "text_delta", text: "Answer from retry." }],
					},
				],
			}),
			execution: { model_call_id: "call_retry", operation_id: "call_retry" },
		});
		db = await reopenTempSessionDb(db);
		expect(readTurnHostedSearchesSync(db, ["turn_service"])).toEqual([
			{ ...beforeRetry, next_response_first_item_ordinal: 2 },
		]);
		expect(
			readTurnHostedSearchesSync(
				db,
				["turn_service"],
				beforeRetry.latest_event_seq,
			)[0],
		).not.toHaveProperty("next_response_first_item_ordinal");
	});

	it("retains pre-stop facts and rejects late activity through the actual Turn stop fence", async () => {
		let db = await openTempSessionDb();
		startOwner(db);
		const persistence = createStorageModelCallPersistence({ db });
		const request = storageModelRequest();
		const identity = {
			operation_id: "call_stopped",
			model_call_id: "call_stopped",
			provenance: request.provenance,
		};
		await persistence.appendEvent({
			...identity,
			event_type: "model.model_call.started",
			request,
			payload: {},
		});
		const event: ModelCallPersistenceEvent = {
			...identity,
			event_type: "model.model_call.hosted_activity",
			payload: { activity: search },
		};
		await persistence.appendEvent(event);
		const beforeStop = required(
			readTurnHostedSearchesSync(db, ["turn_service"])[0],
		);
		db.transaction((tx) =>
			stopExactTurnInTx(
				tx,
				"turn_service",
				"cancelled",
				new Date().toISOString(),
				"this_turn_only",
			),
		);
		await persistence.appendEvent({
			...event,
			payload: {
				activity: {
					...search,
					status: "completed",
					action: { query: "too late" },
				},
			},
		});
		expect(readModelHostedToolCallsSync(db, "call_stopped")).toEqual([search]);
		expect(readTurnHostedSearchesSync(db, ["turn_service"])[0]).toMatchObject({
			latest_event_seq: beforeStop.latest_event_seq,
			model_status: "finished",
			model_outcome: "cancelled",
		});
		db = await reopenTempSessionDb(db);
		expect(materializeModelResponseSync(db, "call_stopped")).toMatchObject({
			status: "cancelled",
			hosted_tool_calls: [search],
		});
	});
});

function startOwner(db: SessionDbHandle, turnId = "turn_service"): void {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_service",
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `input_${turnId}`,
			conversation_id: "conversation_service",
			item_kind: "user_input",
			text_body: "Search.",
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: "conversation_service",
			input_item_id: item.item_id,
			actor_id: "actor_captain",
		});
	});
	startTurn(db, turnId);
}

async function finishSearch(
	db: SessionDbHandle,
	turnId: string,
	callId: string,
	query: string,
): Promise<void> {
	const request = storageModelRequest();
	await generateDurableModel({
		request: {
			...request,
			provenance: { ...request.provenance, turn_id: turnId },
		},
		persistence: createStorageModelCallPersistence({ db }),
		adapter: new FakeProviderAdapter({
			scripts: [
				{
					script_id: callId,
					events: [
						{
							kind: "completed",
							response_patch: {
								assistant_text: "Answer.",
								hosted_tool_calls: [
									{ ...search, status: "completed", action: { query } },
								],
							},
						},
					],
				},
			],
		}),
		execution: {
			model_call_id: callId,
			operation_id: callId,
			session_id: "session_test",
		},
	});
}

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Expected fixture value.");
	return value;
}
