import { describe, expect, it, vi } from "vitest";
import type { AppServerContext, ConversationTurnSummaryDTO } from "../../../../../server";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { createLiveModelCallPersistenceDecorator } from "../../../../../server/live/modelCallUpdates";
import { createInMemoryServerPushBus } from "../../../../../server/live/serverPushBus";
import type { ModelRequestProgress } from "../../../../../core/contracts/modelRequestProgress";
import { generateDurableModelWithRetry, type AdapterStreamInput, type ModelRequest, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createStorageModelCallPersistence, terminalizeTurn } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";

describe("current model request progress in the actual Conversation read model", () => {
	it("publishes changed phases, suppresses duplicates and resets between model calls and terminal Turns", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningTestTurnOwner(db, "progress_captain");
		const context = { db, sessionId: db.session.session_id, projectRoot: db.session.project_root } as AppServerContext;
		const bus = createInMemoryServerPushBus();
		const published = vi.spyOn(bus, "publish");
		const persistence = createLiveModelCallPersistenceDecorator({ sessionId: context.sessionId, db, bus })(createStorageModelCallPersistence({ db }));
		const request: ModelRequest = { model: { provider_id: "fake", model_id: "deterministic" }, input: [], provenance: owner };
		const readTurn = async (): Promise<ConversationTurnSummaryDTO> => {
			const page = await readConversationPage(context, owner.conversation_id);
			if (page?.status !== "ok") throw new Error("Missing Conversation");
			const turn = page.recent_turns.find(row => row.turn_id === owner.turn_id);
			if (!turn) throw new Error("Missing Turn");
			return turn;
		};
		const phases: ModelRequestProgress[] = [
			{ phase: "requesting", evidence: "model_fetch_started" },
			{ phase: "awaiting_output", evidence: "http_success_headers" },
			{ phase: "reasoning", evidence: "reasoning_event" },
		];
		let firstCall: string | undefined;
		const adapter = new class extends FakeProviderAdapter {
			override async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
				for (const progress of phases) {
					yield { kind: "request_progress", progress };
					const current = await readTurn();
					firstCall ??= current.active_model_call_id;
					expect(current.model_progress).toMatchObject({ model_call_id: current.active_model_call_id, progress });
					const count = published.mock.calls.length;
					yield { kind: "request_progress", progress };
					expect(published.mock.calls).toHaveLength(count);
				}
				yield { kind: "text_delta", text: "Visible answer" };
				expect((await readTurn()).model_progress?.progress.phase).toBe("body");
				yield { kind: "completed", response: { status: "completed", assistant_text: "Visible answer" } };
			}
		}();
		await generateDurableModelWithRetry({ request, adapter, persistence });
		expect((await readTurn()).model_progress).toBeUndefined();
		const next = new class extends FakeProviderAdapter {
			override async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
				const current = await readTurn();
				expect(current.active_model_call_id).not.toBe(firstCall);
				expect(current.model_progress?.progress.phase).toBe("preparing_provider_request");
				yield { kind: "completed", response: { status: "completed", assistant_text: "Done" } };
			}
		}();
		await generateDurableModelWithRetry({ request, adapter: next, persistence });
		terminalizeTurn(db, { turn_id: owner.turn_id, status: "completed" });
		expect((await readTurn()).model_progress).toBeUndefined();
		const pushes = published.mock.calls.map(([push]) => push);
		expect(new Set(pushes.map(push => push.server_message_id)).size).toBe(pushes.length);
		expect(pushes.at(-1)).toMatchObject({ kind: "target_updated", read_model_hints: expect.arrayContaining([{ kind: "conversation_page", session_id: context.sessionId, conversation_id: owner.conversation_id }]) });
	});
});
