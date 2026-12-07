import { describe, expect, it } from "vitest";
import {
	generateDurableModel,
	type AdapterStreamInput,
	type ModelStreamEvent,
	type ModelCallPersistence,
	type ModelCallPersistenceEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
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
import {
	readModelRequestProgressSync,
	type ModelRequestProgressSnapshot,
} from "../../../../../storage/operations/modelRequestProgress";
import {
	storageModelRequest,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("durable model request progress", () => {
	it("stores only behavioral changes, preserves HTTP evidence timing, and reconstructs active history after terminal/reopen", async () => {
		let db = await openTempSessionDb();
		startOwner(db);
		let tick = 0;
		const base = createStorageModelCallPersistence({
			db,
			now: () => new Date(Date.UTC(2026, 8, 23, 0, 0, tick++)).toISOString(),
		});
		const snapshots: ModelRequestProgressSnapshot[] = [];
		const persistence: ModelCallPersistence = {
			...forward(base),
			async appendEvent(event) {
				await base.appendEvent(event);
				if (event.event_type === "model.model_call.progress") {
					const snapshot = readModelRequestProgressSync(
						db,
						event.model_call_id,
					);
					if (snapshot) snapshots.push(snapshot);
				}
			},
		};
		const response = await generateDurableModel({
			request: storageModelRequest(),
			persistence,
			execution: { model_call_id: "progress_call" },
			adapter: streamAdapter(async function* () {
				yield {
					kind: "request_progress",
					progress: { phase: "requesting", evidence: "model_fetch_started" },
				};
				yield {
					kind: "request_progress",
					progress: {
						phase: "awaiting_output",
						evidence: "http_success_headers",
					},
				};
				yield {
					kind: "request_progress",
					progress: {
						phase: "awaiting_output",
						evidence: "provider_acknowledgement",
					},
				};
				for (let i = 0; i < 50; i++) {
					yield { kind: "reasoning_delta", text: "private reasoning" };
					yield { kind: "reasoning_summary_delta", text: "private summary" };
				}
				yield { kind: "reasoning_item_completed", item_id: "reason_1", summary: ["private summary"] };
				yield {
					kind: "hosted_tool_call",
					tool_call: {
						provider_tool_call_id: "hosted_search",
						tool_id: "tool:web.search",
						status: "searching",
					},
				};
				yield {
					kind: "tool_call_started",
					tool_call_id: "hosted_search",
					tool_id: "tool:web.search",
				};
				yield {
					kind: "tool_call_started",
					tool_call_id: "call_tool",
					tool_id: "tool:file.read",
				};
				for (let i = 0; i < 50; i++)
					yield {
						kind: "tool_call_delta",
						tool_call_id: "call_tool",
						delta: "private argument",
					};
				yield { kind: "tool_call_completed", tool_call: {
					tool_call_id: "call_tool", tool_id: "tool:file.read", arguments_json: { path: "README.md" },
				} };
				for (let i = 0; i < 50; i++)
					yield { kind: "text_delta", text: "public body" };
				yield { kind: "completed", response: { status: "completed" } };
			}),
		});
		expect(response.status).toBe("completed");
		expect(snapshots.map((v) => v.progress.phase)).toEqual([
			"preparing_provider_request",
			"requesting",
			"awaiting_output",
			"awaiting_output",
			"reasoning",
			"reasoning_complete",
			"tool_arguments",
			"tool_call_received",
			"body",
		]);
		expect(snapshots[3]?.phase_since).toBe(snapshots[2]?.phase_since);
		expect(snapshots[3]?.last_observed_at).not.toBe(
			snapshots[2]?.last_observed_at,
		);
		expect(snapshots[5]?.progress).toEqual({ phase: "reasoning_complete", evidence: "reasoning_item_completed" });
		expect(snapshots[6]?.progress).toEqual({
			phase: "tool_arguments",
			evidence: "tool_call_event",
			tool_call_id: "call_tool",
			tool_id: "tool:file.read",
		});
		expect(snapshots[7]?.progress).toEqual({
			phase: "tool_call_received", evidence: "tool_call_completed",
			tool_call_id: "call_tool", tool_id: "tool:file.read",
		});
		expect(JSON.stringify(snapshots)).not.toMatch(/private|public body/);
		expect(readModelRequestProgressSync(db, "progress_call")).toBeUndefined();
		db = await reopenTempSessionDb(db);
		for (const snapshot of snapshots)
			expect(
				readModelRequestProgressSync(db, "progress_call", snapshot.event_seq),
			).toEqual(snapshot);
		const firstSnapshot = snapshots[0];
		if (!firstSnapshot) throw new Error("Missing first progress snapshot");
		expect(
			readModelRequestProgressSync(
				db,
				"progress_call",
				firstSnapshot.event_seq - 1,
			)?.progress.phase,
		).toBe("preparing_provider_request");
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM events WHERE event_type='model_call.progress'",
				)
				.get(),
		).toEqual({ count: 9 });
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM tool_invocations").get(),
		).toEqual({ count: 0 });
	});
	it("clears old calls, supports ordinary streams without new events, and fences late stopped-owner progress", async () => {
		const db = await openTempSessionDb();
		startOwner(db);
		const base = createStorageModelCallPersistence({ db });
		let oldSnapshot: ModelRequestProgressSnapshot | undefined;
		await generateDurableModel({
			request: storageModelRequest(),
			persistence: base,
			execution: { model_call_id: "first_call" },
			adapter: streamAdapter(async function* () {
				expect(
					readModelRequestProgressSync(db, "first_call")?.progress,
				).toEqual({
					phase: "preparing_provider_request",
					evidence: "model_call_started",
				});
				yield { kind: "text_delta", text: "first" };
				oldSnapshot = readModelRequestProgressSync(db, "first_call");
				yield { kind: "completed", response: { status: "completed" } };
			}),
		});
		let beforeStop = 0;
		await generateDurableModel({
			request: storageModelRequest(),
			persistence: base,
			execution: { model_call_id: "second_call" },
			adapter: streamAdapter(async function* () {
				expect(readModelRequestProgressSync(db, "first_call")).toBeUndefined();
				expect(
					readModelRequestProgressSync(db, "second_call")?.progress.phase,
				).toBe("preparing_provider_request");
				if (!oldSnapshot) throw new Error("Missing first call snapshot");
				expect(
					readModelRequestProgressSync(db, "first_call", oldSnapshot.event_seq),
				).toEqual(oldSnapshot);
				beforeStop = countProgress(db);
				yield {
					kind: "failed",
					error: { code: "cancelled", message: "Stopped", retryable: false },
				};
			}),
		});
		terminalizeTurn(db, { turn_id: "turn_service", status: "cancelled" });
		await base.appendEvent({
			event_type: "model.model_call.progress",
			model_call_id: "second_call",
			operation_id: "second_call",
			provenance: storageModelRequest().provenance,
			payload: {
				progress: { phase: "reasoning", evidence: "reasoning_event" },
			},
		});
		expect(countProgress(db)).toBe(beforeStop);
		expect(readModelRequestProgressSync(db, "second_call")).toBeUndefined();
	});
	it("deduplicates direct persistence updates and ignores post-terminal observations", async () => {
		const db = await openTempSessionDb();
		startOwner(db);
		const base = createStorageModelCallPersistence({ db });
		let progress: ModelCallPersistenceEvent | undefined;
		const persistence: ModelCallPersistence = {
			...forward(base),
			async appendEvent(event) {
				await base.appendEvent(event);
				if (event.event_type === "model.model_call.progress") {
					progress = event;
					await base.appendEvent(event);
				}
			},
		};
		await generateDurableModel({
			request: storageModelRequest(),
			persistence,
			adapter: new FakeProviderAdapter(),
		});
		const count = countProgress(db);
		expect(count).toBeGreaterThan(0);
		if (!progress) throw new Error("Missing progress event");
		await base.appendEvent(progress);
		expect(countProgress(db)).toBe(count);
	});
});
function forward(base: ModelCallPersistence) {
	return {
		allocateIds: (input: Parameters<ModelCallPersistence["allocateIds"]>[0]) =>
			base.allocateIds(input),
		writeArtifact: (
			input: Parameters<ModelCallPersistence["writeArtifact"]>[0],
		) => base.writeArtifact(input),
	};
}
function streamAdapter(stream: () => AsyncIterable<ModelStreamEvent>) {
	return new (class extends FakeProviderAdapter {
		override stream(ignoredInput: AdapterStreamInput) {
			return stream();
		}
	})();
}
function countProgress(db: SessionDbHandle) {
	return (
		db.sqlite
			.prepare(
				"SELECT COUNT(*) AS count FROM events WHERE event_type='model_call.progress'",
			)
			.get() as { count: number }
	).count;
}
function startOwner(db: SessionDbHandle) {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_service",
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "progress_input",
			conversation_id: "conversation_service",
			item_kind: "user_input",
			text_body: "Observe actual progress",
		});
		createTurnInTx(tx, {
			turn_id: "turn_service",
			conversation_id: "conversation_service",
			input_item_id: item.item_id,
			actor_id: "actor_captain",
		});
	});
	startTurn(db, "turn_service");
}
