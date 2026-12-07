import { describe, expect, it } from "vitest";
import {
	createModelCancellationController,
	generateDurableModelWithRetry,
	type ModelCallPersistence,
	type ModelCallPersistenceEvent,
	type AdapterStreamInput,
	type ModelStreamEvent,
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
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import {
	storageModelRequest,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("durable model reconnect episodes", () => {
	it("counts only actual calls, keeps one episode, and reads its exact historical boundary after reopen", async () => {
		let db = await openTempSessionDb();
		startOwner(db);
		const base = createStorageModelCallPersistence({ db });
		const snapshots: ReturnType<typeof readTurnModelRetryStateSync>[] = [];
		const persistence: ModelCallPersistence = {
			allocateIds: (v) => base.allocateIds(v),
			writeArtifact: (v) => base.writeArtifact(v),
			async appendEvent(event) {
				await base.appendEvent(event);
				if (
					event.event_type === "model.model_call.started" ||
					event.event_type === "model.model_call.retry_state"
				)
					snapshots.push(readTurnModelRetryStateSync(db, "turn_service"));
			},
		};
		const sleeps: number[] = [];
		let clock = Date.parse("2026-09-23T00:00:00.000Z");
		const response = await generateDurableModelWithRetry({
			request: storageModelRequest(),
			persistence,
			adapter: adapter(3),
			execution: { model_call_id: "retry_first", operation_id: "retry_first" },
			retry: {
				now: () => clock,
				sleep: ({ delay_ms: delayMs }) => {
					sleeps.push(delayMs);
					clock += delayMs;
					expect(
						db.sqlite
							.prepare("SELECT status FROM turns WHERE turn_id='turn_service'")
							.get(),
					).toEqual({ status: "running" });
					expect(readTurnModelRetryStateSync(db, "turn_service")).toMatchObject(
						{ phase: "waiting", attempts_started: sleeps.length },
					);
				},
			},
		});
		expect(response.status).toBe("completed");
		expect(sleeps).toEqual([5000, 10000, 20000]);
		expect(
			snapshots.flatMap((state) =>
				state ? [[state.phase, state.attempts_started]] : [],
			),
		).toEqual([
			["waiting", 1],
			["retrying", 2],
			["waiting", 2],
			["retrying", 3],
			["waiting", 3],
			["retrying", 4],
			["closed", 4],
		]);
		const first = snapshots.find(Boolean);
		if (!first) throw new Error("Missing retry fact");
		expect(
			readTurnModelRetryStateSync(db, "turn_service", first.event_seq),
		).toEqual(first);
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls").get(),
		).toEqual({ count: 4 });
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM tool_invocations").get(),
		).toEqual({ count: 0 });
		db = await reopenTempSessionDb(db);
		expect(readTurnModelRetryStateSync(db, "turn_service")).toMatchObject({
			episode_id: "retry_first",
			first_failed_at: "2026-09-23T00:00:00.000Z",
			attempts_started: 4,
			phase: "closed",
			close_reason: "succeeded",
		});
		expect(
			readTurnModelRetryStateSync(db, "turn_service", first.event_seq),
		).toEqual(first);
	});
	it("cancels a waiting episode without a new ModelCall and rejects late owner updates", async () => {
		const db = await openTempSessionDb();
		startOwner(db);
		const cancellation = createModelCancellationController();
		const base = createStorageModelCallPersistence({ db });
		let waiting: ModelCallPersistenceEvent | undefined;
		const persistence: ModelCallPersistence = {
			allocateIds: (v) => base.allocateIds(v),
			writeArtifact: (v) => base.writeArtifact(v),
			async appendEvent(event) {
				await base.appendEvent(event);
				if (event.event_type === "model.model_call.retry_state")
					waiting = event;
			},
		};
		const response = await generateDurableModelWithRetry({
			request: storageModelRequest(),
			adapter: adapter(2),
			persistence,
			cancellation,
			retry: {
				sleep: () => {
					cancellation.abort();
				},
			},
		});
		expect(response.status).toBe("cancelled");
		expect(readTurnModelRetryStateSync(db, "turn_service")).toMatchObject({
			phase: "closed",
			close_reason: "cancelled",
			attempts_started: 1,
		});
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls").get(),
		).toEqual({ count: 1 });
		terminalizeTurn(db, { turn_id: "turn_service", status: "cancelled" });
		const before = readTurnModelRetryStateSync(db, "turn_service");
		if (!waiting) throw new Error("Missing retry event");
		await base.appendEvent(waiting);
		expect(readTurnModelRetryStateSync(db, "turn_service")).toEqual(before);
	});
});

function adapter(failures: number) {
	let calls = 0;
	return new (class extends FakeProviderAdapter {
		override async *stream(
			ignoredInput: AdapterStreamInput,
		): AsyncIterable<ModelStreamEvent> {
			if (calls++ < failures)
				yield {
					kind: "failed",
					error: {
						code: "provider_unavailable",
						message: "Connection interrupted",
						retryable: true,
					},
				};
			else {
				yield { kind: "text_delta", text: "Recovered" };
				yield { kind: "completed", response: { status: "completed" } };
			}
		}
	})();
}
function startOwner(db: SessionDbHandle) {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_service",
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "retry_input",
			conversation_id: "conversation_service",
			item_kind: "user_input",
			text_body: "Continue this accepted task",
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
