import { environmentRequestObserver } from "../../../../tooling/turnRuntime/requestCaptureEnvironment";
import { interruptConversationCommand } from "../../../../../server";
import { buildSourceLinearDraftGraph, graphSourceArgs } from "../../../../support/builders/graphSource";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { shutdownProductSessionExecutionWaiters, resumeRecoveredCaptainAndAgentWork } from "../../../../../server/bootstrap/start";
import { readSessionExecutionStateSync } from "../../../../../storage/sessions/sessionExecutionControl";
import { writeConversationModelOverride } from "../../../../../config/conversationModelOverride";
import { createInMemoryTeammateRegistry } from "../../../../support/harnesses/appServerHarness";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { readContextChanges, recoverSessionStartup } from "../../../../../storage";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	getConversationPageRoute,
	getConversationTurnPageRoute,
	postCaptainUserMessageRoute,
	readGraphPreview,
	type ServerPushBus,
} from "../../../../../server";
import { estimateCaptainHistoryTokens } from "../../../../../server/captain/captainExecution";
import { openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";
import { estimateContextItemTokens, estimateModelRequestInputTokens, modelRequestInputBudget } from "../../../../../modelContext";
import {
	CONTEXT_CHECKPOINT_PREAMBLE,
	CAPTAIN_GRAPH_CREATE_TOOL_ID,
	CAPTAIN_GRAPH_LIST_TOOL_ID,
	CAPTAIN_GRAPH_RESTORE_TOOL_ID,
	CAPTAIN_GRAPH_UPDATE_TOOL_ID,
	type CaptainProjectContextProvider,
} from "../../../../../turnLoop";
import {
	type JsonValue,
	type ServerPush,
	USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
} from "../../../../../core";
import type { ExecutionLimits } from "../../../../../execution";
import type { DraftGraph, GraphExecutionProfile } from "../../../../../graph";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelRequest,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	readCommandByClientIdSync,
	readConversationContextLedger,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	materializeToolResult,
} from "../../../../../storage/operations/toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "../../../../../storage/operations/toolResultItemReader";
import type { ToolResult, ToolRuntimeCapabilityInput } from "../../../../../tools";
import { ConversationTurnFailureRow } from "../../../../../webUI/conversations/conversationTurnLifecycleRow";
import {
	buildLinearDraftGraph,
	createDeterministicClock,
	createDeterministicIdSource,
} from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	assertValidUtf16,
	expectPublicFailureTextAsRecorded,
	expectPublicRuntimeValueAsRecorded,
	publicFailureTextAdversary,
} from "../../../../support/fixtures/publicFailureTextFixture.support";
import { testTime } from "../../../../support/common/testTime";

const PROFILE: GraphExecutionProfile = {
	rerun: "safe",
	recovery: "restart",
	reason: "The synthetic workflow is deterministic.",
};

describe("Captain conversation Agent", () => {
	it("host close releases a parked Captain without Continue or terminal failure and reopen retains Pause", async () => {
		let db = await openTempSessionDb();
		const adapter = new SequentialControllableCaptainAdapter();
		const context = await captainContext(db, adapter, "session-pause-close");
		const submitted = submit(context, "close_captain", "A");
		const first = await adapter.waitForAttempt(0);
		await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" }, { client_command_id: "close_pause", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } } });
		first.release.resolve(undefined);
		await expect.poll(() => readSessionExecutionStateSync(db).status).toBe("paused");
		const before = db.sqlite.prepare("SELECT turn_id,status,ready_event_seq FROM turns").all();
		shutdownProductSessionExecutionWaiters(context);
		await context.captainInteractionService?.waitForIdle?.();
		await submitted;
		expect(db.sqlite.prepare("SELECT turn_id,status,ready_event_seq FROM turns").all()).toEqual(before);
		expect(adapter.messages).toHaveLength(1);
		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db });
		const reopened = await captainContext(db, adapter, "session-reopen-close");
		await resumeRecoveredCaptainAndAgentWork(reopened, recovery);
		expect(readSessionExecutionStateSync(db)).toMatchObject({ status: "paused", control_sequence: 1 });
		expect(adapter.messages).toHaveLength(1);
	});

	it("Session control rejects stale scope and requester without mutating the durable fence", async () => {
		const db = await openTempSessionDb();
		const context = await captainContext(db, new SequentialControllableCaptainAdapter(), "session-auth");
		const body = { client_command_id: "auth_pause", payload: { expected_control_sequence: 0, requested_by: { actor_id: "foreign" } } };
		expect(await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" }, body)).toMatchObject({ http_status: 200, body: { status: "failed", error: { code: "session_control_not_authorized" } } });
		body.payload.requested_by.actor_id = "actor_captain";
		expect(await postSessionExecutionControlRoute(context, { sessionId: "foreign_session", action: "pause" }, body)).toMatchObject({ http_status: 200, body: { status: "failed", error: { code: "session_not_found" } } });
		expect(readSessionExecutionStateSync(db)).toMatchObject({ status: "running", control_sequence: 0 });
	});
	it("Session Pause parks the same Captain Turn and preserves queued B/C until Continue", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequentialControllableCaptainAdapter();
		const context = await captainContext(db, adapter, "session-pause-fifo");
		const first = submit(context, "session_a", "A");
		const attemptA = await adapter.waitForAttempt(0);
		const second = submit(context, "session_b", "B");
		const third = submit(context, "session_c", "C");
		const original = db.sqlite.prepare("SELECT turn_id,ready_event_seq FROM turns ORDER BY turn_ordinal").all();
		expect(await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" }, { client_command_id: "session_pause", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } } })).toMatchObject({ http_status: 200, body: { status: "completed" } });
		expect(readSessionExecutionStateSync(db).status).toBe("pausing");
		attemptA.release.resolve(undefined);
		await expect.poll(() => readSessionExecutionStateSync(db).status).toBe("paused");
		expect(adapter.messages).toEqual(["A"]);
		expect(db.sqlite.prepare("SELECT turn_id,ready_event_seq FROM turns ORDER BY turn_ordinal").all()).toEqual(original);
		expect(await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "continue" }, { client_command_id: "session_continue", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } } })).toMatchObject({ http_status: 200 });
		const attemptB = await adapter.waitForAttempt(1);
		attemptB.release.resolve(undefined);
		const attemptC = await adapter.waitForAttempt(2);
		attemptC.release.resolve(undefined);
		await Promise.all([first, second, third]);
		expect(adapter.messages).toEqual(["A", "B", "C"]);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns").get()).toEqual({ count: 3 });
	});

	it("Continue during Session pausing and exact Interrupt remain usable with an unsettled model", async () => {
		const db = await openTempSessionDb();
		const adapter = new ControllableCaptainAdapter("stop");
		const context = await captainContext(db, adapter, "session-pause-stop");
		const submitted = submit(context, "session_stop_input", "Stop while pausing");
		await adapter.entered.promise;
		const pause = (id: string, seq: number, action: "pause" | "continue") => postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action }, { client_command_id: id, payload: { expected_control_sequence: seq, requested_by: { actor_id: "actor_captain" } } });
		expect(await pause("pause_0", 0, "pause")).toMatchObject({ body: { status: "completed" } });
		expect(readSessionExecutionStateSync(db).status).toBe("pausing");
		expect(await pause("continue_1", 1, "continue")).toMatchObject({ body: { status: "completed" } });
		expect(readSessionExecutionStateSync(db).status).toBe("running");
		await pause("pause_2", 2, "pause");
		const state = await context.captainInteractionService?.getMessageQueueState?.("conversation_captain");
		expect(await interruptConversationCommand(context, {
			conversationId: "conversation_captain",
			expectedTurnId: required(state?.activeTurnId, "turn"),
			clientCommandId: "stop_pausing",
			requestedBy: { actorId: "actor_captain" }
		})).toMatchObject({ status: "completed" });
		await submitted;
		expect(readSessionExecutionStateSync(db)).toMatchObject({ status: "paused", control_sequence: 3 });
		expect(adapter.requestCount).toBe(1);
	});

	it("estimates non-ASCII Captain history without an English-token undercount", () => {
		const text = "アイウエオカキクケコサシスセソタチツテト";
		expect(estimateCaptainHistoryTokens([{ text }])).toBeGreaterThanOrEqual(
			[...text].length,
		);
	});

	it("persists the Captain provider failure as recorded across route, reopen, and visible transcript", async () => {
		let db = await openTempSessionDb();
		const adversary = publicFailureTextAdversary({
			prefix: "CAPTAIN_PROVIDER_FAILURE",
			projectRoot: db.session.project_root,
			dbPath: db.session.db_path,
		});
		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "captain_provider_network_failure",
					events: [
						{
							kind: "failed",
								error: {
									code: "provider_unavailable",
									message: adversary.text,
									retryable: false,
							},
						},
					],
				},
			],
		});
		const context = await captainContext(db, adapter, "provider-failure");

		const submitted = await submit(
			context,
			"client_captain_failure",
			"Try once.",
		);
		expect(submitted).toMatchObject({ body: { status: "failed" } });
		expectPublicRuntimeValueAsRecorded(submitted.body, adversary);

		// The provider's own message, bounded for the notice.
		const expectedFailure = `Failure ${adversary.safeMarker}`;
		const persistedMessages = await listMessages(db, {
			conversation_id: "conversation_captain",
		});
		expect(
			persistedMessages.map((message) => [message.kind, message.content_text]),
		).toEqual([
			["user_input", "Try once."],
		]);
		const modelFailure = db.sqlite
			.prepare(`
				SELECT operation.outcome,
				       json_extract(call.error_json, '$.code') AS error_code,
				       json_extract(call.error_json, '$.retryable') AS retryable
				FROM model_calls call
				JOIN operations operation ON operation.operation_id=call.model_call_id
				ORDER BY call.call_ordinal DESC LIMIT 1
			`)
			.get() as {
			outcome: string;
			error_code: string;
			retryable: number;
		};
		expect(modelFailure).toEqual({
			outcome: "failure",
			error_code: "provider_unavailable",
			retryable: 0,
		});

		const currentRoute = await getConversationPageRoute(context, {
			sessionId: context.sessionId,
			conversationId: "conversation_captain",
		});
		expect(currentRoute.http_status).toBe(200);
		if (currentRoute.body.status !== "ok") {
			throw new Error("Expected the current Captain Conversation page.");
		}
		const currentTurn = currentRoute.body.recent_turns[0];
		if (!currentTurn?.failure) {
			throw new Error("Expected the Captain failure notice.");
		}
		expect(currentTurn.items).toEqual([]);
		expect(currentTurn.failure).toMatchObject({
			category: "provider_unavailable",
			message: expect.stringContaining(expectedFailure),
			// The provider returned the error: the request was sent, but no call answered it.
			recovery_hint: expect.stringContaining("No model call answered this message, so later requests leave it out."),
		});
		expect(currentTurn.failure.message.length).toBeLessThanOrEqual(1_200);
		expectPublicRuntimeValueAsRecorded(currentRoute.body, adversary);

		const html = renderToStaticMarkup(
			createElement(ConversationTurnFailureRow, {
				turn: currentTurn,
			}),
		);
		expect(html).toContain(expectedFailure);
		expect(html).toContain("configured proxy or VPN");
		expect(html).not.toContain("No final assistant response");
		expectPublicFailureTextAsRecorded(html, adversary);
		assertValidUtf16(html);

		db = await reopenTempSessionDb(db);
		// Services close over their context: a reopened host must rebuild them for the new DB.
		const reopenedStream = vi.spyOn(adapter, "stream");
		const reopenedContext = await captainContext(db, adapter, "provider-failure");
		const reopenedRoute = await getConversationPageRoute(
			reopenedContext,
			{
				sessionId: context.sessionId,
				conversationId: "conversation_captain",
			},
		);
		expect(reopenedStream).not.toHaveBeenCalled();
		reopenedStream.mockRestore();
		expect(reopenedRoute).toEqual(currentRoute);
		expectPublicRuntimeValueAsRecorded(reopenedRoute.body, adversary);
	});

	it("replies without mutating Graph state when no Graph tool is selected", async () => {
		const db = await openTempSessionDb();
		const context = await captainContext(
			db,
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "captain_plain_reply",
						events: [{ kind: "text_delta", text: "I can help directly." }],
					},
				],
			}),
			"plain-reply",
		);

		await expect(
			submit(context, "client_captain_plain", "What can you do?"),
		).resolves.toMatchObject({
			body: { status: "completed", result_ref: { kind: "message" } },
		});
		expect(
			db.transaction((tx) =>
				tx.sqlite.prepare("SELECT graph_id FROM graphs").all(),
			),
		).toEqual([]);
		expect(await listToolInvocations(db)).toEqual([]);
	});

	it("keeps Captain's catalog baseline stable and delivers only routing changes", async () => {
		const db = await openTempSessionDb();
		const adapter = new CompactingCaptainAdapter();
		const context = await captainContext(db, adapter, "catalog");
		const { registry } = createInMemoryTeammateRegistry();
		context.teammateRegistry = registry;
		const reader = teammateDefinition("reader", "Private.");
		const reviewer = teammateDefinition("reviewer", "Review.");
		const edits = [
			[reader],
			[{ ...reader, prompt: "Changed.", ui: { color: "red" }, model: "ignored" }],
			[reader, reviewer],
			[{ ...reader, description: "New specialty" }, reviewer],
			[reviewer],
			[],
		];
		for (const [index, entries] of edits.entries()) {
			registry.list = async () => entries;
			await expect(submit(context, "catalog_" + index, "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
			const request = adapter.requests[index]!;
			const catalog = request.input.filter(item => item.title === "Project Teammate catalog");
			expect(catalog.map(item => item.text)).toEqual(['- reader ("Teammate reader"): Fixture reader']);
			const changes = readContextChanges(db, "conversation_captain", 0);
			expect(changes).toHaveLength(Math.max(0, index - 1));
			if (index >= 2) {
				const latest = changes.at(-1)!;
				expect(latest.text).toContain("The project Teammate catalog");
				expect(latest.text).toContain(["Fixture reviewer", "New specialty", "Fixture reviewer", "removed"][index - 2]!);
				expect(request.input.some(item => item.text === latest.text)).toBe(true);
			}
		}
	});

	it("delivers the first peer after an empty baseline and keeps it across a registry read error", async () => {
		const db = await openTempSessionDb();
		const adapter = new CompactingCaptainAdapter();
		const context = await captainContext(db, adapter, "catalog-first");
		const { registry } = createInMemoryTeammateRegistry();
		context.teammateRegistry = registry;
		await expect(submit(context, "empty", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		registry.list = async () => [teammateDefinition("reader", "Read.")];
		await expect(submit(context, "first", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		registry.list = async () => { throw Object.assign(new Error("unreadable"), { code: "EACCES" }); };
		await expect(submit(context, "unreadable", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(readContextChanges(db, "conversation_captain", 0)).toHaveLength(1);
		for (const request of adapter.requests) expect(request.input.some(item => item.title === "Project Teammate catalog")).toBe(false);
		for (const request of adapter.requests.slice(1)) expect(request.input.some(item => item.text?.includes("Fixture reader"))).toBe(true);
	});

	it("rebases the Captain catalog immediately when an edit is followed by compaction", async () => {
		const db = await openTempSessionDb();
		const adapter = new CompactingCaptainAdapter();
		const context = await captainContext(db, adapter, "catalog-rebase", "app_server", undefined, undefined, 1);
		const entries = [teammateDefinition("reader", "Read.")];
		const { registry } = createInMemoryTeammateRegistry();
		context.teammateRegistry = registry;
		registry.list = async () => entries;
		await expect(submit(context, "catalog_a", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		entries.push(teammateDefinition("reviewer", "Review."));
		await expect(submit(context, "catalog_b", "What do you remember?")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requestKinds).toEqual(["turn", "compaction", "turn"]);
		const catalogs = adapter.requests.map(request => request.input.find(item => item.title === "Project Teammate catalog")?.text);
		expect(catalogs[0]).toContain("Fixture reader");
		expect(catalogs[1]).toBe(catalogs[0]);
		expect(catalogs[2]).toBe(catalogs[0] + '\n- reviewer ("Teammate reviewer"): Fixture reviewer');
		expect(adapter.requests[2]!.input.some(item => item.text?.includes("The project Teammate catalog"))).toBe(false);
	});

	it("creates and reuses a durable Captain context checkpoint at the token threshold", async () => {
		const db = await openTempSessionDb();
		const adapter = new CompactingCaptainAdapter();
		const context = await captainContext(
			db,
			adapter,
			"context-compaction",
			"app_server",
			undefined,
			undefined,
			1,
		);

		let observedWhileCompacting = false;
		adapter.onCompaction = async (phase) => {
			const page = await getConversationPageRoute(context, {
				sessionId: context.sessionId, conversationId: "conversation_captain",
			});
			if (page.body.status !== "ok") throw new Error("Expected active Captain page");
			const activeTurn = page.body.recent_turns.find((turn) => turn.status === "running");
			if (!activeTurn) throw new Error("Expected running Captain turn");
			expect(activeTurn?.active_model_call_id).toBeUndefined();
			expect(activeTurn?.context_compaction).toEqual({
				model_call_id: "model_call_for_captain_client_captain_compaction_b_context_compaction_1",
			});
			expect(activeTurn?.model_progress).toMatchObject({
				model_call_id: activeTurn?.context_compaction?.model_call_id,
				progress: { phase },
			});
			expect(JSON.stringify(page.body)).not.toContain("The user asked Captain to remember alpha");
			const detail = await getConversationTurnPageRoute(context, {
				sessionId: context.sessionId, conversationId: "conversation_captain", turnId: activeTurn.turn_id,
			});
			expect(detail.body).toMatchObject({ status: "ok", turn: { turn_id: activeTurn.turn_id } });
			if (detail.body.status !== "ok") throw new Error("Expected active Captain turn");
			expect(detail.body.turn.active_model_call_id).toBeUndefined();
			expect(detail.body.turn.context_compaction).toEqual(activeTurn?.context_compaction);
			expect(detail.body.turn.model_progress).toEqual(activeTurn?.model_progress);
			observedWhileCompacting = true;
		};

		await expect(
			submit(context, "client_captain_compaction_a", "Remember alpha."),
		).resolves.toMatchObject({ body: { status: "completed" } });
		await expect(
			submit(context, "client_captain_compaction_b", "What do you remember?"),
		).resolves.toMatchObject({ body: { status: "completed" } });

		expect(adapter.requestKinds).toEqual(["turn", "compaction", "turn"]);
		expect(observedWhileCompacting).toBe(true);
		const publicPage = await getConversationPageRoute(context, {
			sessionId: context.sessionId, conversationId: "conversation_captain",
		});
		if (publicPage.body.status !== "ok") throw new Error("Expected completed Captain page");
		expect(publicPage.body.recent_turns.flatMap((turn) => turn.items)
			.filter((item) => item.item_kind === "assistant_output")
			.map((item) => item.body.kind === "text" ? item.body.text : null)).toEqual([
			"I will remember alpha.", "You asked me to remember alpha.",
		]);
		// The checkpoint shows in place as one compacted row: sizes only, never the summary text.
		const compactedRows = publicPage.body.recent_turns.flatMap((turn) => turn.items).filter((item) => item.compaction);
		expect(compactedRows).toHaveLength(1);
		expect(compactedRows[0]).toMatchObject({
			item_kind: "system", body: { kind: "none" },
			compaction: { model_call_id: "model_call_for_captain_client_captain_compaction_b_context_compaction_1", source_tokens: expect.any(Number), checkpoint_tokens: expect.any(Number) },
		});
		expect(compactedRows[0]?.compaction?.checkpoint_tokens).toBeGreaterThan(0);
		// The summarised history: the earlier Turn and the current message, not the instructions and tools.
		expect(compactedRows[0]?.compaction?.source_tokens).toBeGreaterThan(0);
		expect(compactedRows[0]?.compaction?.source_tokens).toBeLessThan(estimateModelRequestInputTokens(adapter.requests[1] as ModelRequest));
		for (const turn of publicPage.body.recent_turns) {
			expect(turn.context_compaction).toBeUndefined();
			expect(turn.model_progress).toBeUndefined();
			const detail = await getConversationTurnPageRoute(context, {
				sessionId: context.sessionId, conversationId: "conversation_captain", turnId: turn.turn_id,
			});
			expect(detail.body).toMatchObject({ status: "ok", turn });
			expect(JSON.stringify(detail.body)).not.toContain("contextCheckpoint");
			expect(JSON.stringify(detail.body)).not.toContain("The user asked Captain to remember alpha");
		}
		expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='system' AND json_extract(json_body, '$.checkpoint_kind')='contextCheckpoint'").all()).toHaveLength(1);
		const calls = await listModelCalls(db);
		expect(calls.map((call) => call.model_call_id)).toEqual([
			"model_call_for_captain_client_captain_compaction_a",
			"model_call_for_captain_client_captain_compaction_b_context_compaction_1",
			"model_call_for_captain_client_captain_compaction_b",
		]);
		const materialized = adapter.requests.at(-1);
		expect(
			materialized?.input
				.filter((item) => item.layer === "owning_actor_history")
				.map((item) => [item.title, item.text]),
		).toEqual([
			[
				"Earlier context checkpoint",
				`${CONTEXT_CHECKPOINT_PREAMBLE}\n\nThe user asked Captain to remember alpha, and Captain accepted that request.`,
			],
			["Current user message", "What do you remember?"],
		]);
		expect(
			(await listMessages(db, { conversation_id: "conversation_captain" }))
				.filter((message) => message.kind !== "system_note")
				.map((message) => [message.kind, message.content_text]),
		).toEqual([
			["user_input", "Remember alpha."],
			["assistant_output", "I will remember alpha."],
			["user_input", "What do you remember?"],
			["assistant_output", "You asked me to remember alpha."],
		]);
	});

	it("measures project-instruction growth against the size recorded with the previous Turn's usage", async () => {
		const db = await openTempSessionDb();
		let projectText = "Project rule: keep results verified.";
		const adapter = new ProjectGrowthCaptainAdapter({ usage: { input_tokens: 1_400, output_tokens: 100, total_tokens: 1_500 } });
		const context = await captainContext(db, adapter, "project-growth-ledger", "app_server", undefined, undefined, 2_000, undefined, undefined,
			() => ({ title: "AGENTS.md", text: projectText }));
		await expect(submit(context, "project_growth_a", LONG_ALPHA)).resolves.toMatchObject({ body: { status: "completed" } });
		// Unchanged instructions: the recorded 1,500 tokens plus one short message stay under the 2,000-token threshold.
		await expect(submit(context, "project_growth_b", "Anything new?")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requestKinds).toEqual(["turn", "turn"]);
		const recorded = db.sqlite.prepare("SELECT usage_json FROM model_calls WHERE model_call_id='model_call_for_captain_project_growth_b'").get() as { usage_json: string };
		const usage = JSON.parse(recorded.usage_json) as { total_tokens: number; estimated_project_context_tokens: number };
		expect(usage.total_tokens).toBe(1_500);
		expect(usage.estimated_project_context_tokens).toBeGreaterThan(0);
		expect(usage.estimated_project_context_tokens).toBeLessThan(100);
		expect(adapter.requests[0]!.input.some(item => item.title === "Project Teammate catalog")).toBe(false);
		// The instructions grow by about 6,000 tokens between Turns. The ledger still says 1,500, so the growth
		// measured against the recorded size pushes the next Turn over the threshold before its first work call.
		// (The fake usage is far below the request estimate, so the calibration scale sits at its 1/3 floor; the
		// growth is sized so the decision holds at every allowed scale.)
		projectText = `${projectText}\n${"Extra project rule line.\n".repeat(1_000)}`;
		await expect(submit(context, "project_growth_c", "And now?")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requestKinds).toEqual(["turn", "turn", "compaction", "turn"]);
		expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").all()).toHaveLength(1);
		const work = adapter.requests.at(-1);
		expect(work?.input.find((item) => item.layer === "session_project_context")?.text).toContain("Extra project rule line.");
		expect(work?.input.filter((item) => item.layer === "owning_actor_history").map((item) => item.title)).toEqual([
			"Earlier context checkpoint", "Current user message",
		]);
		expect(readConversationContextLedger(db, "conversation_captain")?.model_call_id).toBe("model_call_for_captain_project_growth_c");
	});

	// These Turns must not reach compaction: the window leaves room for the Captain prompt as it grows.
	it("keeps a Turn's project instructions while it runs and opens the next Turn with the change", async () => {
		const db = await openTempSessionDb();
		let projectText = "Project rule: keep results verified.";
		const adapter = new ProjectGrowthCaptainAdapter({ toolCallOnWorkRequests: [2, 3] });
		let executed = 0;
		const context = await captainContext(db, adapter, "project-growth-estimate", "app_server", undefined, undefined, 60_000, [contextReadCapability(() => {
			executed++;
			// The project document grows while this Turn is running.
			projectText = `${projectText}\n${"Long project rule line.\n".repeat(executed === 1 ? 20 : 10)}`;
			return { ok: true, modelText: "Result read.", summary: `Result ${executed}` };
		})], undefined, () => ({ title: "AGENTS.md", text: projectText }));
		await expect(submit(context, "project_estimate_a", LONG_ALPHA)).resolves.toMatchObject({ body: { status: "completed" } });
		await expect(submit(context, "project_estimate_b", "Inspect the result and finish.")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(executed).toBe(2);
		// The instructions changed while the Turn ran: every request of the Turn keeps the ones it started with.
		expect(adapter.requestKinds).toEqual(["turn", "turn", "turn", "turn"]);
		for (const request of adapter.requests) {
			expect(request.input.find((item) => item.layer === "session_project_context")?.text).not.toContain("Long project rule line.");
			expect(request.input.some((item) => item.title === "Context update")).toBe(false);
		}
		// The next Turn opens with one change message, right before its own message; earlier requests stay a prefix.
		await expect(submit(context, "project_estimate_c", "What changed?")).resolves.toMatchObject({ body: { status: "completed" } });
		const work = adapter.requests.at(-1)!;
		expect(work.input.find((item) => item.layer === "session_project_context")?.text).not.toContain("Long project rule line.");
		const history = work.input.filter((item) => item.layer === "owning_actor_history");
		const change = history.findIndex((item) => item.title === "Context update");
		expect(history[change]).toMatchObject({ role_hint: "developer" });
		expect(history[change]?.text).toContain("The project instructions changed");
		// Mostly new text: the whole new version is shorter than a diff, so it is sent whole.
		expect(history[change]?.text).toContain("It now reads as follows and replaces the earlier version:\nProject rule: keep results verified.\nLong project rule line.");
		expect(history[change + 1]?.title).toBe("Current user message");
		expect(history.filter((item) => item.title === "Context update")).toHaveLength(1);
	});

	it("tells Captain once, at the next Turn, which AINode the user changed on the Graph page", async () => {
		const db = await openTempSessionDb();
		const adapter = new ProjectGrowthCaptainAdapter({});
		const context = await captainContext(db, adapter, "graph-web-edit", "app_server", undefined, undefined, 60_000);
		const service = context.graphRevisionService!;
		const created = await service.create({
			revision: { name: "Edited workflow", execution_profile: { rerun: "safe", recovery: "restart", reason: "The fixture is deterministic." }, draft_graph: buildLinearDraftGraph() },
			coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
			requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "turn_graph_web_edit", tool_invocation_id: "tool_graph_web_edit" },
			actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
		});
		const edit = (id: string, base: string, prompt: string) => service.updateAINodeWebCommand({
			client_command_id: id, graph_id: created.graph.graph_id, base_snapshot_id: base, graph_node_id: "ai_complete",
			edit: { initial_prompt: prompt }, requested_by: { actor_id: "actor_user" },
		});
		const first = await edit("edit_graph_web_edit", created.preview.graph_snapshot_id, "Return the shorter deterministic completion.");
		// The conversation has no context baseline yet: its first Turn takes one and still carries the notice.
		await expect(submit(context, "graph_web_edit_a", "Anything new?")).resolves.toMatchObject({ body: { status: "completed" } });
		const told = adapter.requests.at(-1)!.input.filter((item) => item.layer === "owning_actor_history" && item.title === "Context update");
		expect(told).toHaveLength(1);
		expect(told[0]?.text).toContain(`The user changed Graph "Edited workflow" (${created.graph.graph_id}) on the Graph page: revision 1 → 2`);
		expect(told[0]?.text).toContain("- AINode ai_complete \"Fake complete\": task changed (unified diff):");
		expect(told[0]?.text).toContain("-Return the deterministic testing completion.\n+Return the shorter deterministic completion.");
		expect(told[0]?.text).toContain("This is the latest revision; change the Graph from this one.");
		// The next Turn keeps that message where it was and does not repeat it.
		await expect(submit(context, "graph_web_edit_b", "And now?")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requests.at(-1)!.input.filter((item) => item.title === "Context update").map((item) => item.text)).toEqual([told[0]?.text]);
		// A save from before Captain's last Turn began is not told again, even without a record of telling it: an older
		// Session's restores have none. That record is removed here, around the immutability trigger, to stand in for one.
		db.sqlite.exec("DROP TRIGGER conversation_items_no_update");
		db.sqlite.prepare("UPDATE conversation_items SET json_body=json_remove(json_body,'$.graph_snapshot_ids') WHERE json_extract(json_body,'$.context_kind')='contextChange'").run();
		db.sqlite.exec("CREATE TRIGGER conversation_items_no_update BEFORE UPDATE ON conversation_items BEGIN SELECT RAISE(ABORT, 'ConversationItem is immutable'); END;");
		await edit("edit_graph_web_edit_2", first.preview.graph_snapshot_id, "Return the third deterministic completion.");
		await expect(submit(context, "graph_web_edit_c", "And after that?")).resolves.toMatchObject({ body: { status: "completed" } });
		const latest = adapter.requests.at(-1)!.input.filter((item) => item.title === "Context update").map((item) => item.text);
		expect(latest).toHaveLength(2);
		expect(latest[1]).toContain("revision 2 → 3");
		expect(latest[1]).not.toContain("revision 1 → 2");
	});

	it("sends a project change again on the next Captain Turn when the Turn that carried it failed", async () => {
		const db = await openTempSessionDb();
		let projectText = "Project rule: keep results verified.";
		const adapter = new ProjectGrowthCaptainAdapter({ providerFailureOnWorkRequests: [2] });
		const context = await captainContext(db, adapter, "project-change-failed", "app_server", undefined, undefined, 40_000, undefined, undefined,
			() => ({ title: "AGENTS.md", text: projectText }));
		await expect(submit(context, "project_change_a", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		projectText = `${projectText}\nProject rule: date every result.`;
		await submit(context, "project_change_b", "Anything new?");
		const failed = db.sqlite.prepare("SELECT turn_id, status FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal DESC LIMIT 1").get() as { turn_id: string; status: string };
		expect(failed.status).toBe("failed");
		// The change was stored under the failed Turn, which never reached the model.
		expect(db.sqlite.prepare("SELECT producer_turn_id AS turn_id FROM conversation_items WHERE json_extract(json_body,'$.context_kind')='contextChange'").all()).toEqual([{ turn_id: failed.turn_id }]);
		await expect(submit(context, "project_change_c", "And now?")).resolves.toMatchObject({ body: { status: "completed" } });
		const work = adapter.requests.at(-1)!;
		expect(work.input.find((item) => item.layer === "session_project_context")?.text).not.toContain("date every result");
		const changes = work.input.filter((item) => item.layer === "owning_actor_history" && item.title === "Context update");
		expect(changes).toHaveLength(1);
		expect(changes[0]?.text).toContain("Project rule: date every result.");
	});

	it.each([
		{ label: "without real usage", usage: undefined },
		// A provider that reports only a total leaves no request estimate beside the usage, so the row carries no
		// recorded instruction size, exactly like rows written before that field existed.
		{ label: "with usage that reports no input count", usage: { output_tokens: 100, total_tokens: 1_500 } },
	])("keeps a resumed Turn's project instructions when they grew while the product was down ($label)", async ({ usage }) => {
		let db = await openTempSessionDb();
		let projectText = "Project rule: keep results verified.";
		const provider = () => ({ title: "AGENTS.md", text: projectText });
		const adapter = new ProjectGrowthCaptainAdapter({ usage, toolCallOnWorkRequests: [2], controlled: true });
		let executed = 0;
		const capability = contextReadCapability(() => { executed++; return { ok: true, modelText: "Result read.", summary: `Result ${executed}` }; });
		const context = await captainContext(db, adapter, "project-growth-resume", "app_server", undefined, undefined, 60_000, [capability], undefined, provider);
		const first = submit(context, "project_resume_a", LONG_ALPHA);
		(await adapter.waitForAttempt(0)).release.resolve(undefined);
		await expect(first).resolves.toMatchObject({ body: { status: "completed" } });
		const second = submit(context, "project_resume_b", "Inspect the result and finish.");
		const held = await adapter.waitForAttempt(1);
		await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" },
			{ client_command_id: "project_resume_pause", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } } });
		held.release.resolve(undefined);
		await expect.poll(() => readSessionExecutionStateSync(db).status).toBe("paused");
		shutdownProductSessionExecutionWaiters(context);
		await context.captainInteractionService?.waitForIdle?.();
		await second;
		expect(adapter.requestKinds).toEqual(["turn", "turn"]);
		// While the product is down the instructions grow by roughly 60,000 tokens.
		projectText = `${projectText}\n${"Long project rule line.\n".repeat(10_000)}`;
		const recorded = db.sqlite.prepare("SELECT usage_json FROM model_calls WHERE model_call_id='model_call_for_captain_project_resume_b'").get() as { usage_json: string | null };
		if (usage) {
			expect(JSON.parse(recorded.usage_json ?? "{}")).toMatchObject({ total_tokens: 1_500 });
			expect(JSON.parse(recorded.usage_json ?? "{}")).not.toHaveProperty("estimated_project_context_tokens");
		} else {
			expect(recorded.usage_json).toBeNull();
		}
		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db });
		const reopened = await captainContext(db, adapter, "project-growth-resume-2", "app_server", undefined, undefined, 60_000, [capability], undefined, provider);
		await resumeRecoveredCaptainAndAgentWork(reopened, recovery);
		expect(readSessionExecutionStateSync(db)).toMatchObject({ status: "paused", control_sequence: 1 });
		await postSessionExecutionControlRoute(reopened, { sessionId: reopened.sessionId, action: "continue" },
			{ client_command_id: "project_resume_continue", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } } });
		// The resumed Turn keeps the instructions it started with; the change reaches the next Turn.
		(await adapter.waitForAttempt(2)).release.resolve(undefined);
		await expect.poll(() => (db.sqlite.prepare("SELECT status FROM turns ORDER BY turn_ordinal DESC LIMIT 1").get() as { status: string }).status).toBe("completed");
		expect(executed).toBe(1);
		expect(adapter.requestKinds).toEqual(["turn", "turn", "turn"]);
		const work = adapter.requests.at(-1);
		expect(work?.input.find((item) => item.layer === "session_project_context")?.text).not.toContain("Long project rule line.");
		expect(work?.input.some((item) => item.title === "Context update")).toBe(false);
	});

	it("compacts a resumed Turn when the provider refuses its context, then retries the step once", async () => {
		let db = await openTempSessionDb();
		const provider = () => ({ title: "AGENTS.md", text: "Project rule: keep results verified." });
		const adapter = new ProjectGrowthCaptainAdapter({ toolCallOnWorkRequests: [2, 3], contextLengthFailureOnWorkRequests: [4], controlled: true });
		let executed = 0;
		const capability = contextReadCapability(() => { executed++; return { ok: true, modelText: executed === 1 ? "earlier result line\n".repeat(2_000) : "Result read.", summary: `Result ${executed}` }; });
		// A threshold the estimate never reaches: only the provider refusal asks for a checkpoint.
		const context = await captainContext(db, adapter, "project-resume-overflow", "app_server", undefined, undefined, 1_000_000, [capability], undefined, provider);
		const first = submit(context, "project_overflow_a", "Remember alpha.");
		(await adapter.waitForAttempt(0)).release.resolve(undefined);
		await expect(first).resolves.toMatchObject({ body: { status: "completed" } });
		const second = submit(context, "project_overflow_b", "Inspect the result and finish.");
		(await adapter.waitForAttempt(1)).release.resolve(undefined);
		const held = await adapter.waitForAttempt(2);
		await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" },
			{ client_command_id: "project_overflow_pause", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } } });
		held.release.resolve(undefined);
		await expect.poll(() => readSessionExecutionStateSync(db).status).toBe("paused");
		shutdownProductSessionExecutionWaiters(context);
		await context.captainInteractionService?.waitForIdle?.();
		await second;
		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db });
		const reopened = await captainContext(db, adapter, "project-resume-overflow-2", "app_server", undefined, undefined, 1_000_000, [capability], undefined, provider);
		await resumeRecoveredCaptainAndAgentWork(reopened, recovery);
		await postSessionExecutionControlRoute(reopened, { sessionId: reopened.sessionId, action: "continue" },
			{ client_command_id: "project_overflow_continue", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } } });
		// The resumed execution runs the pending tool; the provider then refuses the next work request. The Turn
		// summarises the conversation without the refused size and retries the step once.
		(await adapter.waitForAttempt(3)).release.resolve(undefined);
		(await adapter.waitForAttempt(4)).release.resolve(undefined);
		await expect.poll(() => (db.sqlite.prepare("SELECT status FROM turns ORDER BY turn_ordinal DESC LIMIT 1").get() as { status: string }).status).toBe("completed");
		expect(executed).toBe(2);
		expect(adapter.requestKinds).toEqual(["turn", "turn", "turn", "turn", "compaction", "turn"]);
		expect((db.sqlite.prepare("SELECT model_call_id FROM model_calls ORDER BY rowid DESC LIMIT 1").get() as { model_call_id: string }).model_call_id).toContain("_after_compaction_1");
		expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").all()).toHaveLength(1);
		// After a refusal the full request is not tried again: the newest step (the last call and its result) is left
		// out of the checkpoint request and stays verbatim beside the checkpoint.
		const compaction = adapter.requests[4] as ModelRequest;
		expect(compaction.input.filter((item) => item.kind === "tool_result")).toHaveLength(1);
		expect(JSON.stringify(compaction.input)).toContain("earlier result line");
		const work = adapter.requests.at(-1) as ModelRequest;
		const history = work.input.filter((item) => item.layer === "owning_actor_history");
		expect(history[0]?.title).toBe("Earlier context checkpoint");
		expect(history.filter((item) => item.kind === "tool_result").map((item) => item.tool_result?.summary)).toEqual(["Result 2"]);
		expect(JSON.stringify(work.input)).not.toContain("earlier result line");
		expect(estimateModelRequestInputTokens(work)).toBeLessThan(estimateModelRequestInputTokens(adapter.requests[3] as ModelRequest));
	});

	it("keeps the compacting Turn's message, so the next Turn's request starts with the previous request", async () => {
		const db = await openTempSessionDb();
		const adapter = new ProjectGrowthCaptainAdapter();
		const context = await captainContext(db, adapter, "compaction-prefix", "app_server", undefined, undefined, 1);
		for (const [id, text] of [["prefix_a", "Remember alpha."], ["prefix_b", "Remember beta."], ["prefix_c", "What do you remember?"]] as const)
			await expect(submit(context, id, text)).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requestKinds).toEqual(["turn", "compaction", "turn", "compaction", "turn"]);
		// What the provider receives: B's last request (checkpoint, B's message) is the start of C's next request.
		const wire = (request: ModelRequest) => openAiInputPayloads(request.input.filter((item) => item.layer === "owning_actor_history"));
		const lastOfB = wire(adapter.requests[2] as ModelRequest);
		const nextOfC = wire(adapter.requests[3] as ModelRequest);
		expect(nextOfC.slice(0, lastOfB.length)).toEqual(lastOfB);
		expect(JSON.stringify(nextOfC)).toContain("Remember beta.");
		expect(JSON.stringify(nextOfC)).not.toContain("Remember alpha.");
	});

	it.each([
		{ label: "same model", switchModel: false },
		{ label: "switched model", switchModel: true },
	])("summarises earlier Turns whose history carries reasoning items ($label)", async ({ switchModel }) => {
		const db = await openTempSessionDb();
		const adapter = new ProjectGrowthCaptainAdapter({ reasoningEncryptedChars: 2_000 });
		const context = await captainContext(db, adapter, `reasoning-compaction-${switchModel ? "switch" : "same"}`, "app_server", undefined, undefined, 1);
		await expect(submit(context, "reasoning_compaction_a", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.kind')='reasoning'").get()).toEqual({ count: 1 });
		if (switchModel) {
			expect(writeConversationModelOverride(db.session.db_path, "conversation_captain", { expected_revision: 0, model_id: "other-model", reasoning_effort: null }).status).toBe("ok");
		}
		// The earlier Turn's reasoning item is history too. It never enters the summary request, and the checkpoint's
		// source set is computed the same way, so the checkpoint persists and the Turn completes.
		await expect(submit(context, "reasoning_compaction_b", "What do you remember?")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requestKinds).toEqual(["turn", "compaction", "turn"]);
		expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").all()).toHaveLength(1);
		// The compaction request is the normal request plus the checkpoint ask, reasoning items included: the final
		// selection drops a reasoning item only for a model that did not produce it.
		const compaction = adapter.requests[1] as ModelRequest;
		expect(compaction.input.some((item) => item.kind === "reasoning")).toBe(!switchModel);
		expect(compaction.input.filter((item) => item.layer === "owning_actor_history" && item.kind !== "reasoning").map((item) => item.text))
			.toEqual(["Remember alpha.", "Noted.", "What do you remember?", expect.stringContaining("continuation checkpoint")]);
		const work = adapter.requests[2] as ModelRequest;
		expect(work.model.model_id).toBe(switchModel ? "other-model" : "captain-agent");
		expect(work.input.filter((item) => item.layer === "owning_actor_history").map((item) => item.title)).toEqual(["Earlier context checkpoint", "Current user message"]);
	});

	it("leaves reasoning the final model will not receive out of the full estimate", async () => {
		let db = await openTempSessionDb();
		// 40,000 encrypted chars: about 10,000 tokens that only the producing model would receive.
		const adapter = new ProjectGrowthCaptainAdapter({ reasoningEncryptedChars: 40_000 });
		const warmup = await captainContext(db, adapter, "reasoning-estimate-a", "app_server", undefined, undefined, 1_000_000);
		await expect(submit(warmup, "reasoning_estimate_a", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		const firstRequestTokens = estimateModelRequestInputTokens(adapter.requests[0] as ModelRequest);
		// Above the real second request to another model (first request + Turn A's reply + new message), below the
		// same request with the foreign reasoning item counted.
		const threshold = firstRequestTokens + 5_000;
		expect(writeConversationModelOverride(db.session.db_path, "conversation_captain", { expected_revision: 0, model_id: "other-model", reasoning_effort: null }).status).toBe("ok");
		db = await reopenTempSessionDb(db);
		const context = await captainContext(db, adapter, "reasoning-estimate-b", "app_server", undefined, undefined, threshold);
		await expect(submit(context, "reasoning_estimate_b", "What do you remember?")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requestKinds).toEqual(["turn", "turn"]);
		expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").all()).toEqual([]);
		const work = adapter.requests[1] as ModelRequest;
		expect(work.model.model_id).toBe("other-model");
		expect(work.input.some((item) => item.kind === "reasoning")).toBe(false);
		const actual = estimateModelRequestInputTokens(work);
		expect(actual).toBeLessThan(threshold);
		expect(actual + 24 + 10_000).toBeGreaterThanOrEqual(threshold);
	});

	it("estimates the request it will send, so a request below the threshold is not summarised", async () => {
		let db = await openTempSessionDb();
		let projectText = "Project rule: keep results verified.";
		const provider = () => ({ title: "AGENTS.md", text: projectText });
		const resultText = "tool result line\n".repeat(6_000); // 102,000 chars raw; the request carries a bounded projection
		const adapter = new ProjectGrowthCaptainAdapter({ toolCallOnWorkRequests: [2] });
		let executed = 0;
		const capability = contextReadCapability(() => {
			executed++;
			// A modest instruction change (about 1,250 tokens) makes the estimate decide the next call.
			projectText = `${projectText}\n${"Extra project rule line.\n".repeat(200)}`;
			return { ok: true, modelText: resultText, summary: `Result ${executed}` };
		});
		const warmup = await captainContext(db, adapter, "project-estimate-once-a", "app_server", undefined, undefined, 1_000_000, [capability], undefined, provider);
		await expect(submit(warmup, "project_once_a", "Remember alpha.")).resolves.toMatchObject({ body: { status: "completed" } });
		const firstRequestTokens = estimateModelRequestInputTokens(adapter.requests[0] as ModelRequest);
		// The threshold sits above the real second request (first request + Turn A's reply + grown instructions + the
		// projected tool call and result + margin) but below an estimate that counted the raw result body.
		const threshold = firstRequestTokens + 1_300 + 15_000;
		db = await reopenTempSessionDb(db);
		const context = await captainContext(db, adapter, "project-estimate-once-b", "app_server", undefined, undefined, threshold, [capability], undefined, provider);
		await expect(submit(context, "project_once_b", "Inspect the result and finish.")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(executed).toBe(1);
		expect(adapter.requestKinds).toEqual(["turn", "turn", "turn"]);
		expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").all()).toEqual([]);
		const work = adapter.requests.at(-1) as ModelRequest;
		const actual = estimateModelRequestInputTokens(work);
		const projectedResult = work.input.find((item) => item.kind === "tool_result");
		if (!projectedResult) throw new Error("Expected the tool result in the work request");
		// Estimating the raw body instead of the projection the request carries would have crossed the threshold.
		const rawResultTokens = 24 + Math.ceil(Buffer.byteLength(resultText, "utf8") / 4) + 1;
		expect(actual).toBeLessThan(threshold);
		expect(actual - estimateContextItemTokens(projectedResult) + rawResultTokens).toBeGreaterThanOrEqual(threshold);
	});

	it.each([true, false])("uses the estimated mid-Turn request without usage (crosses threshold=%s)", async (crosses) => {
		const db = await openTempSessionDb();
		const adapter = new ProjectGrowthCaptainAdapter({ toolCallOnWorkRequests: [2] });
		const resultText = "MIDTURN_DETAIL tool result line.\n".repeat(1_000);
		let executed = 0;
		const capability = contextReadCapability(() => {
			executed++;
			return { ok: true, modelText: resultText, summary: "Estimated mid-Turn result" };
		});
		const warmup = await captainContext(db, adapter, "estimated-midturn-seed", "app_server", undefined, undefined, 1_000_000, [capability]);
		await expect(submit(warmup, "estimated_midturn_seed", LONG_ALPHA)).resolves.toMatchObject({ body: { status: "completed" } });
		// Same model and unchanged project context. The old Turn supplies real history worth summarising;
		// the new tool result crosses the smaller threshold while the complete request still fits its budget.
		const threshold = estimateModelRequestInputTokens(adapter.requests[0]!) + (crosses ? 2_000 : 30_000);
		const context = await captainContext(db, adapter, "estimated-midturn-work", "app_server", undefined, undefined, threshold, [capability]);
		await expect(submit(context, "estimated_midturn_work", "Inspect the result and finish.")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(db.sqlite.prepare("SELECT usage_json FROM model_calls ORDER BY rowid LIMIT 2").all()).toEqual([{ usage_json: null }, { usage_json: null }]);
		expect(estimateModelRequestInputTokens(adapter.requests[1]!)).toBeLessThan(threshold);
		const next = adapter.requests[2]!;
		const nextTokens = estimateModelRequestInputTokens(next);
		if (crosses) expect(nextTokens).toBeGreaterThanOrEqual(threshold);
		else expect(nextTokens).toBeLessThan(threshold);
		expect(nextTokens).toBeLessThanOrEqual(modelRequestInputBudget(next));
		expect(adapter.requestKinds).toEqual(crosses ? ["turn", "turn", "compaction", "turn"] : ["turn", "turn", "turn"]);
		const last = adapter.requests.at(-1)!;
		expect(last.provenance.turn_id).toBe(adapter.requests[1]!.provenance.turn_id);
		expect(last.input.some(item => item.title === "Earlier context checkpoint")).toBe(crosses);
		expect(JSON.stringify(last.input)).toContain("MIDTURN_DETAIL");
		expect(executed).toBe(1);
	});

	it("compacts same-Turn Captain tool growth as often as needed without dropping history or replaying tools", async () => {
		const db = await openTempSessionDb();
		const adapter = new ContextBudgetCaptainAdapter("growth");
		let executed = 0;
		// Report measured usage so repeated growth exercises proactive compaction, independent of prompt-size alignment.
		const rawText = "historical result ".repeat(8000);
		const context = await captainContext(db, adapter, "context-growth", "app_server", undefined, undefined, undefined, [{
			capability_id: "runtime.context.read", phase: "phase2", handlers: [{
				spec: { tool_id: CONTEXT_TEST_TOOL, display_name: "Context read", description: "Read one test-owned result.", kind: "introspection", mutating: false,
					input_schema: { type: "object", additionalProperties: false }, spec_hash: "context_read_v1", annotations: { read_only: true, mutating: false } },
				execute() { executed++; return { ok: true, modelText: rawText, summary: `Result ${executed}` }; },
			}],
		}], { "captain-agent": { context_window: 60_000, max_output_tokens: 8_192 } });
		const outcome = await submit(context, "context_growth", "Inspect the results and finish.");
		expect(outcome, JSON.stringify({outcome, requests: adapter.requests.map(r => ({tokens: estimateModelRequestInputTokens(r), budget: modelRequestInputBudget(r), results: r.input.filter(i => i.kind === "tool_result").length, checkpoint: r.input.at(-1)?.title}))})).toMatchObject({ body: { status: "completed" } });
		expect(executed).toBe(16);
		const compactions = adapter.requests.flatMap((request, index) => request.input.at(-1)?.title === "Context checkpoint request" ? [index] : []);
		expect(compactions.length, JSON.stringify(adapter.requests.map(r => ({tokens: estimateModelRequestInputTokens(r), budget: modelRequestInputBudget(r), results: r.input.filter(i => i.kind === "tool_result").length})))).toBeGreaterThanOrEqual(1);
		expect(adapter.requests).toHaveLength(17 + compactions.length);
		expect(await listModelCalls(db)).toHaveLength(17 + compactions.length);
		expect(await listToolInvocations(db)).toHaveLength(16);
		for (const request of adapter.requests) {
			expect(estimateModelRequestInputTokens(request)).toBeLessThanOrEqual(modelRequestInputBudget(request));
			expect(request.input.some((item) => item.text === "Inspect the results and finish.")).toBe(true);
		}
		// Each request after a checkpoint starts from it; between checkpoints every request holds every result since.
		for (const at of compactions) {
			const history = (adapter.requests[at + 1] as ModelRequest).input.filter((item) => item.layer === "owning_actor_history");
			expect(history[0]?.text).toContain(`CHECKPOINT_${at + 1}`);
		}
		expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").all()).toHaveLength(compactions.length);
		const result = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id=? ORDER BY rowid LIMIT 1").get(CONTEXT_TEST_TOOL) as { result_item_id: string };
		expect(materializeToolResult(db, readNormalizedToolResultItemSync(db, result.result_item_id)).modelText).toBe(rawText);
	}, testTime(30_000));

	it("records oversized required Captain input before dispatch and can accept a smaller correction", async () => {
		const db = await openTempSessionDb();
		const adapter = new ContextBudgetCaptainAdapter("plain");
		// A deliberately small window override: the required message alone must not fit.
		const context = await captainContext(db, adapter, "context-required", undefined, undefined, undefined, undefined, undefined,
			{ "captain-agent": { context_window: 60_000, max_output_tokens: 8_192 } });
		await expect(submit(context, "context_required", "ア".repeat(80_000))).resolves.toMatchObject({ body: { status: "failed" } });
		expect(adapter.requests).toEqual([]);
		expect(await listModelCalls(db)).toEqual([]);
		const turn = readCommandByClientIdSync(db, "context_required")?.applied_turn_id;
		expect(turn).toBeTruthy();
		const event = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turn) as { payload_json: string };
		expect(JSON.parse(event.payload_json)).toMatchObject({ status: "failed", diagnostics: { code: "MODEL_CONTEXT_FIXED_INPUT_TOO_LARGE", details: { reason: "fixed_input_exceeds_window", context_window_tokens: 60_000, fixed_input_fingerprint: expect.any(String) } } });
		await expect(submit(context, "context_required_corrected", "Use this short replacement instruction.")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requests.every((request) => estimateModelRequestInputTokens(request) <= modelRequestInputBudget(request))).toBe(true);
		// The refused message never reached a model; later requests leave it out entirely.
		const corrected = JSON.stringify(adapter.requests.at(-1));
		expect(corrected).not.toContain("アアア");
		expect(corrected).not.toContain("Earlier message not shown");
		expect(corrected).toContain("Use this short replacement instruction.");
		expect(db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turn)).toEqual(event);
	});

	it("persists the actual Captain context request estimate across reopen and preserves failed history on correction", async () => {
		let db = await openTempSessionDb();
		const adapter = new ContextBudgetCaptainAdapter("context_failure");
		let context = await captainContext(db, adapter, "context-error");
		await expect(submit(context, "context_error", "Summarize the required evidence.")).resolves.toMatchObject({ body: { status: "failed" } });
		expect(adapter.requests).toHaveLength(1);
		const turn = required(readCommandByClientIdSync(db, "context_error")?.applied_turn_id ?? undefined, "failed Captain Turn");
		const event = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turn) as { payload_json: string };
		expect(JSON.parse(event.payload_json)).toMatchObject({ status: "failed", diagnostics: { code: "CAPTAIN_CONTEXT_LIMIT_EXCEEDED", details: { context_input_tokens: estimateModelRequestInputTokens(required(adapter.requests[0], "actual request")) } } });
		db = await reopenTempSessionDb(db);
		context = await captainContext(db, adapter, "context-error-reopened");
		expect((await getConversationTurnPageRoute(context, { sessionId: context.sessionId, conversationId: "conversation_captain", turnId: turn })).body).toMatchObject({ turn: { failure: { category: "provider_context_length" } } });
		await expect(submit(context, "context_error_corrected", "Only summarize the final result.")).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requests).toHaveLength(2);
		expect(db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turn)).toEqual(event);
	});

	it.each([9, 35])("completes %i successful Captain tool rounds without a default cumulative cutoff", async (count) => {
		const db = await openTempSessionDb();
		const adapter = new RepeatedGraphListAdapter(count);
		const context = await captainContext(db, adapter, "past-eight-tool-rounds");

		await expect(
			submit(context, "client_captain_past_eight", "Inspect before answering."),
		).resolves.toMatchObject({ body: { status: "completed" } });
		expect(adapter.requestCount).toBe(count + 1);
		expect(await listModelCalls(db)).toHaveLength(count + 1);
		expect(await listToolInvocations(db)).toHaveLength(count);
		expect(
			(await listMessages(db, { conversation_id: "conversation_captain" })).map(
				(message) => [message.kind, message.content_text],
			),
		).toEqual([
			["user_input", "Inspect before answering."],
			["assistant_output", `Finished after ${count} successful tool calls.`],
		]);
	});

	it("fails with bounded diagnostics at the configured Captain ModelCall limit", async () => {
		const db = await openTempSessionDb();
		const adapter = new RepeatedGraphListAdapter(Number.POSITIVE_INFINITY);
		const context = await captainContext(
			db,
			adapter,
			"configured-model-call-limit",
			"app_server",
			undefined,
			{ maxModelCallsPerTurn: 3, maxToolInvocationsPerTurn: 10 },
		);

		const response = await submit(
			context,
			"client_captain_model_limit",
			"Keep inspecting forever.",
		);
		expect(response.body).toMatchObject({ status: "failed" });
		expect(response.body).toHaveProperty(
			"error.message",
			"Captain Agent reached runtime_limits.max_captain_model_calls_per_turn=3 after 3 ModelCalls and 3 ToolInvocations; last_stop_reason=tool_calls; last_tools=tool:graph.list; last_graph_action=list.",
		);
		expect(adapter.requestCount).toBe(3);
		expect(await listModelCalls(db)).toHaveLength(3);
		expect(await listToolInvocations(db)).toHaveLength(3);
		const command = readCommandByClientIdSync(db, "client_captain_model_limit");
		expect(command).toMatchObject({
			command_type: "captain.send_message",
			status: "applied",
			failure_code: null,
			failure_json: null,
		});
		expect(
			listConversationTurnsSync(db).find(
				(turn) => turn.turn_id === command?.applied_turn_id,
			),
		).toMatchObject({ status: "failed" });
		const page = await getConversationTurnPageRoute(context, {
			sessionId: context.sessionId, conversationId: "conversation_captain", turnId: required(command?.applied_turn_id ?? undefined, "Turn"),
		});
		expect(page.body).toMatchObject({ turn: { failure: {
			category: "runtime_limit", message: "The configured model-call limit (3) was reached after 3 model calls and 3 tool calls.",
		} } });
	});

	it("does not execute a tool beyond the configured Captain ToolInvocation limit", async () => {
		const db = await openTempSessionDb();
		const adapter = new RepeatedGraphListAdapter(Number.POSITIVE_INFINITY);
		const context = await captainContext(
			db,
			adapter,
			"configured-tool-limit",
			"app_server",
			undefined,
			{ maxModelCallsPerTurn: 10, maxToolInvocationsPerTurn: 2 },
		);

		const response = await submit(
			context,
			"client_captain_tool_limit",
			"Keep inspecting forever.",
		);
		expect(response.body).toHaveProperty(
			"error.message",
			"Captain Agent reached runtime_limits.max_captain_tool_invocations_per_turn=2 after 3 ModelCalls and 2 ToolInvocations; current_requested_tools=1; last_stop_reason=tool_calls; last_tools=tool:graph.list; last_graph_action=list.",
		);
		expect(adapter.requestCount).toBe(3);
		expect(await listToolInvocations(db)).toHaveLength(2);
		const command = readCommandByClientIdSync(db, "client_captain_tool_limit");
		const turnId = required(command?.applied_turn_id ?? undefined, "Turn");
		const page = await getConversationTurnPageRoute(context, { sessionId: context.sessionId, conversationId: "conversation_captain", turnId });
		expect(page.body).toMatchObject({ turn: { failure: {
			category: "runtime_limit", message: expect.stringContaining("those tools were not executed"), recovery_hint: expect.stringContaining("Unlimited"),
		} } });
		const terminal = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turnId) as { payload_json: string };
		expect(JSON.parse(terminal.payload_json)).toMatchObject({ status: "failed", diagnostics: {
			code: "CAPTAIN_AGENT_RUNTIME_LIMIT_EXCEEDED", details: { limit_name: "max_captain_tool_invocations_per_turn", limit: 2, model_call_count: 3, tool_invocation_count: 2, requested_tool_count: 1 },
		} });
		const reopened = await reopenTempSessionDb(db);
		expect((await getConversationTurnPageRoute({ ...context, db: reopened }, { sessionId: context.sessionId, conversationId: "conversation_captain", turnId })).body).toEqual(page.body);
	});

	it("projects actual ten-failure protection and accepts a corrected instruction without replaying completed tools", async () => {
		const db = await openTempSessionDb();
		const toolId = "tool:diagnostic.read";
		const adapter = new RepeatedGraphListAdapter(12, toolId);
		let calls = 0;
		let repaired = false;
		const context = await captainContext(db, adapter, "tool-protection", "app_server", undefined, undefined, undefined, [{
			capability_id: "runtime.diagnostic.read", phase: "phase2", handlers: [{
				spec: { tool_id: toolId, display_name: "Diagnostic read", description: "Read a target.", kind: "introspection", mutating: false,
					input_schema: { type: "object", additionalProperties: false }, spec_hash: "diagnostic_read_v1", annotations: { read_only: true, mutating: false } },
				execute() { calls++; return repaired ? { ok: true, summary: "Recovered." } : { ok: false, summary: "Read failed.", error: { code: "read_failed", message: "Target unavailable." } }; },
			}],
		}]);
		await submit(context, "protect_captain", "Read the target.");
		expect(calls).toBe(10);
		expect(await listToolInvocations(db)).toHaveLength(10);
		const command = readCommandByClientIdSync(db, "protect_captain");
		const target = { sessionId: context.sessionId, conversationId: "conversation_captain", turnId: required(command?.applied_turn_id ?? undefined, "Turn") };
		const page = await getConversationTurnPageRoute(context, target);
		expect(page.body).toMatchObject({ turn: { failure: { category: "work_protection", message: expect.stringContaining("10 consecutive"), recovery_hint: expect.stringContaining("one new attempt") } } });
		repaired = true;
		await submit(context, "protect_captain_corrected", "The target is corrected; try once.");
		expect(calls).toBe(11);
		expect(await listToolInvocations(db)).toHaveLength(11);
		expect((await getConversationTurnPageRoute(context, target)).body).toEqual(page.body);
		expect(listConversationTurnsSync(db).at(-1)?.status).toBe("completed");
	});

	it("owner-drains a same-process follow-up into exactly one new ModelCall", async () => {
		const db = await openTempSessionDb();
		const ownerAdapter = new CrossContextDrainAdapter("A");
		const contextA = await captainContext(db, ownerAdapter, "cross-model-owner");
		const submitA = submit(contextA, "client_captain_cross_model_a", "A");
		await ownerAdapter.entered.promise;
		const submitD = submit(contextA, "client_captain_cross_model_d", "D");
		await waitForCaptainPendingCount(contextA, 1);
		ownerAdapter.release.resolve(undefined);
		await expect(submitA).resolves.toMatchObject({
			body: { status: "completed" },
		});
		await expect(submitD).resolves.toMatchObject({
			body: { status: expect.stringMatching(/accepted|completed/) },
		});
		expect(ownerAdapter.requests).toEqual(["A", "D"]);
		expect(
			(await listModelCalls(db)).map((call) => call.model_call_id),
		).toEqual([
			"model_call_for_captain_client_captain_cross_model_a",
			"model_call_for_captain_client_captain_cross_model_d",
		]);
		expect(
			(await listMessages(db, { conversation_id: "conversation_captain" })).map(
				(message) => [message.kind, message.content_text],
			),
		).toEqual([
			["user_input", "A"],
			["user_input", "D"],
			["assistant_output", "Reply A"],
			["assistant_output", "Reply D"],
		]);
		expect(
			db.sqlite
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'captain_queue%'",
				)
				.all(),
		).toEqual([]);
		expect(
			await contextA.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			),
		).toMatchObject({ status: "idle", pendingCount: 0 });
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("pauses after the active ModelCall and continues the same Captain Turn", async () => {
		const db = await openTempSessionDb();
		const adapter = new ControllableCaptainAdapter("pause");
		const context = await captainContext(db, adapter, "pause-continue");
		const submitted = submit(
			context,
			"client_captain_pause_continue",
			"Pause this exact turn.",
		);
		await adapter.entered.promise;
		const running =
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			);
		const turnId = required(running?.activeTurnId, "active Captain Turn");

		await expect(
			context.captainInteractionService?.controlTurn?.({
				conversationId: "conversation_captain",
				turnId,
				clientCommandId: "client_captain_pause",
				action: "pause",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				},
			}),
		).resolves.toMatchObject({ status: "completed" });
		expect(
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			),
		).toMatchObject({ status: "pausing", activeTurnId: turnId });

		adapter.release.resolve(undefined);
		await waitForCaptainQueueStatus(context, "paused");
		await expect(
			context.captainInteractionService?.controlTurn?.({
				conversationId: "conversation_captain",
				turnId,
				clientCommandId: "client_captain_continue",
				action: "continue",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				},
			}),
		).resolves.toMatchObject({ status: "completed" });
		await expect(submitted).resolves.toMatchObject({
			body: { status: "completed" },
		});
		expect(adapter.requestCount).toBe(1);
	});

	it("cancels a held model after Introspection while preserving all prior results", async () => {
		const db = await openTempSessionDb();
		const adapter = new StopAfterIntrospectionAdapter(db);
		const context = await captainContext(db, adapter, "stop-locators");
		const submitted = submit(context, "stop_locators_input", "Inspect current runtime evidence nine times, then wait.");
		await Promise.race([
			adapter.entered.promise,
			submitted.then(() => { throw new Error("Captain ended before the held tenth ModelCall."); }),
		]);
		const state = await context.captainInteractionService?.getMessageQueueState?.("conversation_captain");
		const turnId = required(state?.activeTurnId, "held Captain Turn");
		const readResults = () => db.sqlite.prepare(`
			SELECT item.item_id, item.json_body FROM tool_invocations tool
			JOIN conversation_items item ON item.item_id=tool.result_item_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			WHERE call.turn_id=? ORDER BY item.item_ordinal
		`).all(turnId) as Array<{ item_id: string; json_body: string }>;
		const historical = readResults();
		expect(historical).toHaveLength(9);
		for (const item of historical) expect(JSON.parse(item.json_body)).toMatchObject({
			ok: true, payload: { codec: "boundedStructured" },
		});
		const stopped = interruptConversationCommand(context, {
			conversationId: "conversation_captain",
			expectedTurnId: turnId,
			clientCommandId: "stop_locators_control",
			requestedBy: { actorId: "actor_captain" }
		});
		await expect(stopped).resolves.toMatchObject({ status: "completed" });
		await adapter.cancelled.promise;
		await submitted;
		expect(adapter.introspectionCalls).toBe(9);
		expect(adapter.stateAtAbort).toEqual({ turn_status: "interrupted", outcome: "interrupted" });
		expect(readResults()).toEqual(historical);
	});

	it("settles Interrupt durably before aborting the active Captain ModelCall", async () => {
		const db = await openTempSessionDb();
		const adapter = new ControllableCaptainAdapter("stop");
		const context = await captainContext(db, adapter, "stop");
		const submitted = submit(context, "client_captain_stop_turn", "Stop now.");
		await adapter.entered.promise;
		const running =
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			);
		const turnId = required(running?.activeTurnId, "active Captain Turn");

		await expect(
			interruptConversationCommand(context, {
				conversationId: "conversation_captain",
				expectedTurnId: turnId,
				clientCommandId: "client_captain_stop",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				}
			}),
		).resolves.toMatchObject({ status: "completed" });
		await adapter.cancelled.promise;
		await expect(submitted).resolves.toMatchObject({
			body: { status: "failed" },
		});
		expect(adapter.cancellationReason).toBe("cancelled");
		await expect(
			context.captainInteractionService?.controlTurn?.({
				conversationId: "conversation_captain",
				turnId,
				clientCommandId: "client_captain_continue_stopped",
				action: "continue",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				},
			}),
		).resolves.toMatchObject({ status: "failed" });
	});

	it("fences a interrupted Captain Turn until each queued FIFO successor is runtime-controllable", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequentialControllableCaptainAdapter();
		const context = await captainContext(db, adapter, "stop-fifo-successors");
		const submittedA = submit(context, "client_captain_stop_fifo_a", "A");
		const attemptA = await adapter.waitForAttempt(0);
		const stateA = required(
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			),
			"Captain A queue state",
		);
		const turnA = required(stateA.activeTurnId, "Captain A Turn");
		expect(stateA).toMatchObject({
			status: "running",
			controllableTurnId: turnA,
		});

		const submittedB = submit(context, "client_captain_stop_fifo_b", "B");
		const submittedC = submit(context, "client_captain_stop_fifo_c", "C");
		await waitForCaptainPendingCount(context, 2);

		await expect(
			interruptConversationCommand(context, {
				conversationId: "conversation_captain",
				expectedTurnId: turnA,
				clientCommandId: "client_captain_stop_fifo_a_control",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				}
			}),
		).resolves.toMatchObject({ status: "completed" });
		await attemptA.cancelled.promise;
		const attemptB = await adapter.waitForAttempt(1);

		const startingB = required(
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			),
			"Captain B starting queue state",
		);
		const turnB = required(startingB.activeTurnId, "Captain B Turn");
		expect(startingB).toMatchObject({
			status: "running",
			pendingCount: 1,
			activeTurnId: turnB,
		});
		expect(turnB).not.toBe(turnA);
		const duplicateStop = await interruptConversationCommand(context, {
			conversationId: "conversation_captain",
			expectedTurnId: turnA,
			clientCommandId: "client_captain_stop_fifo_a_duplicate",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_captain",
			}
		});
		expect(["completed", "failed"]).toContain(duplicateStop?.status);
		expect(
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			),
		).toMatchObject({ activeTurnId: turnB, pendingCount: 1 });

		await waitForCaptainControllableTurn(context, turnB);
		attemptA.release.resolve(undefined);
		await expect(
			interruptConversationCommand(context, {
				conversationId: "conversation_captain",
				expectedTurnId: turnB,
				clientCommandId: "client_captain_stop_fifo_b_control",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				}
			}),
		).resolves.toMatchObject({ status: "completed" });
		await attemptB.cancelled.promise;
		const attemptC = await adapter.waitForAttempt(2);

		const startingC = required(
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			),
			"Captain C starting queue state",
		);
		const turnC = required(startingC.activeTurnId, "Captain C Turn");
		expect(startingC).toMatchObject({ pendingCount: 0, activeTurnId: turnC });

		await waitForCaptainControllableTurn(context, turnC);
		attemptB.release.resolve(undefined);
		attemptC.release.resolve(undefined);
		const [resultA, resultB, resultC] = await Promise.all([
			submittedA,
			submittedB,
			submittedC,
		]);
		expect(resultA.body).toMatchObject({ status: "failed" });
		expect(["accepted", "failed"]).toContain(resultB.body.status);
		expect(["accepted", "completed"]).toContain(resultC.body.status);
		expect(adapter.messages).toEqual(["A", "B", "C"]);
		expect(
			db.sqlite
				.prepare(
					"SELECT turn_id, status FROM turns WHERE turn_id IN (?, ?, ?) ORDER BY turn_id",
				)
				.all(turnA, turnB, turnC),
		).toEqual(
			[
				{ turn_id: turnA, status: "interrupted" },
				{ turn_id: turnB, status: "interrupted" },
				{ turn_id: turnC, status: "completed" },
			].sort((left, right) => left.turn_id.localeCompare(right.turn_id)),
		);
		expect(
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			),
		).toMatchObject({ status: "idle", pendingCount: 0 });
	});

	it.each(["resolve", "reject"] as const)(
		"releases a interrupted Captain tool that ignores cancellation, drains B/C FIFO, and absorbs a late %s",
		async (lateSettlement) => {
			const db = await openTempSessionDb();
			const tool = new UncooperativeCaptainTool();
			const adapter = new CaptainToolStopFifoAdapter();
			const context = await captainContext(
				db,
				adapter,
				`stop-tool-${lateSettlement}`,
				"app_server",
				undefined,
				undefined,
				undefined,
				[tool.capability],
			);
			const submittedA = submit(
				context,
				`client_captain_stop_tool_${lateSettlement}_a`,
				"A",
			);
			await tool.entered.promise;
			const stateA = required(
				await context.captainInteractionService?.getMessageQueueState?.(
					"conversation_captain",
				),
				"Captain tool A queue state",
			);
			const turnA = required(stateA.controllableTurnId, "Captain tool A Turn");
			const submittedB = submit(
				context,
				`client_captain_stop_tool_${lateSettlement}_b`,
				"B",
			);
			const submittedC = submit(
				context,
				`client_captain_stop_tool_${lateSettlement}_c`,
				"C",
			);
			await waitForCaptainPendingCount(context, 2);

			await expect(
				interruptConversationCommand(context, {
					conversationId: "conversation_captain",
					expectedTurnId: turnA,
					clientCommandId: `client_captain_stop_tool_${lateSettlement}_control`,
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
					}
				}),
			).resolves.toMatchObject({ status: "completed" });
			await tool.cancelled.promise;
			const [resultA, resultB, resultC] = await Promise.all([
				submittedA,
				submittedB,
				submittedC,
			]);

			expect(resultA.body).toMatchObject({ status: "failed" });
			expect(["accepted", "completed"]).toContain(resultB.body.status);
			expect(["accepted", "completed"]).toContain(resultC.body.status);
			expect(tool.settled).toBe(false);
			expect(adapter.messages).toEqual(["A", "B", "C"]);
			const turns = listConversationTurnsSync(db, {
				conversation_id: "conversation_captain",
			});
			expect(turns.map((turn) => turn.status)).toEqual([
				"interrupted",
				"completed",
				"completed",
			]);
			expect(turns[0]?.turn_id).toBe(turnA);
			expect(new Set(turns.map((turn) => turn.turn_id)).size).toBe(3);
			expect(
				db.sqlite
					.prepare(
						`SELECT COUNT(*) AS count
						 FROM tool_invocations tool
						 JOIN operations operation
						   ON operation.operation_id=tool.tool_invocation_id
						 LEFT JOIN model_calls model
						   ON model.model_call_id=tool.source_model_call_id
						 WHERE COALESCE(model.turn_id, tool.direct_turn_id)=?
						   AND operation.operation_status='running'`,
					)
					.get(turnA),
			).toEqual({ count: 0 });
			expect(
				db.sqlite
					.prepare(
						`SELECT COUNT(*) AS count
						 FROM operations operation
						 JOIN tool_invocations tool
						   ON tool.tool_invocation_id=operation.operation_id
						 LEFT JOIN model_calls model
						   ON model.model_call_id=tool.source_model_call_id
						 WHERE COALESCE(model.turn_id, tool.direct_turn_id)=?
						   AND operation.operation_status='running'`,
					)
					.get(turnA),
			).toEqual({ count: 0 });
			expect((await listToolInvocations(db))[0]?.outcome).toBe("interrupted");
			expect(
				await context.captainInteractionService?.getMessageQueueState?.(
					"conversation_captain",
				),
			).toMatchObject({
				status: "idle",
				pendingCount: 0,
			});
			expect(
				await interruptConversationCommand(context, {
					conversationId: "conversation_captain",
					expectedTurnId: turnA,
					clientCommandId: `client_captain_stop_tool_${lateSettlement}_duplicate`,
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
					}
				}),
			).toMatchObject({ status: "failed" });

			if (lateSettlement === "resolve") tool.resolveLate();
			else tool.rejectLate();
			await tool.lateObserved.promise;
			await flushDetachedCaptainExecution();
			expect(adapter.messages).toEqual(["A", "B", "C"]);
			expect(await listModelCalls(db)).toHaveLength(3);
			expect((await listToolInvocations(db))[0]?.outcome).toBe("interrupted");
			expect(
				(await listMessages(db, { conversation_id: "conversation_captain" })).map(
					(message) => [message.kind, message.content_text],
				),
			).toEqual([
				["user_input", "A"],
				["user_input", "B"],
				["user_input", "C"],
				["assistant_output", "Reply B"],
				["assistant_output", "Reply C"],
			]);
			expect(countTurnTerminalEvents(db, turnA)).toBe(1);
			expect(terminalOperationOutcomesForTurn(db, turnA, "tool")).toEqual([
				"interrupted",
			]);
		},
	);

	it.each(["resolve", "reject"] as const)(
		"releases a interrupted Captain ModelCall that ignores cancellation, drains B/C FIFO, and fences a late %s",
		async (lateSettlement) => {
			const db = await openTempSessionDb();
			const adapter = new UncooperativeCaptainModelAdapter();
			const context = await captainContext(
				db,
				adapter,
				`stop-model-${lateSettlement}`,
			);
			const submittedA = submit(
				context,
				`client_captain_stop_model_${lateSettlement}_a`,
				"A",
			);
			await adapter.entered.promise;
			const stateA = required(
				await context.captainInteractionService?.getMessageQueueState?.(
					"conversation_captain",
				),
				"Captain model A queue state",
			);
			const turnA = required(stateA.controllableTurnId, "Captain model A Turn");
			const submittedB = submit(
				context,
				`client_captain_stop_model_${lateSettlement}_b`,
				"B",
			);
			const submittedC = submit(
				context,
				`client_captain_stop_model_${lateSettlement}_c`,
				"C",
			);
			await waitForCaptainPendingCount(context, 2);

			await expect(
				interruptConversationCommand(context, {
					conversationId: "conversation_captain",
					expectedTurnId: turnA,
					clientCommandId: `client_captain_stop_model_${lateSettlement}_control`,
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
					}
				}),
			).resolves.toMatchObject({ status: "completed" });
			const [resultA, resultB, resultC] = await Promise.all([
				submittedA,
				submittedB,
				submittedC,
			]);

			expect(resultA.body).toMatchObject({ status: "failed" });
			expect(["accepted", "completed"]).toContain(resultB.body.status);
			expect(["accepted", "completed"]).toContain(resultC.body.status);
			expect(adapter.settled).toBe(false);
			expect(adapter.messages).toEqual(["A", "B", "C"]);
			expect(
				db.sqlite
					.prepare(
						`SELECT COUNT(*) AS count
						 FROM model_calls call JOIN operations operation
						   ON operation.operation_id=call.model_call_id
						 WHERE call.turn_id=? AND operation.operation_status='running'`,
					)
					.get(turnA),
			).toEqual({ count: 0 });
			expect(
				db.sqlite
					.prepare(
						`SELECT COUNT(*) AS count
						 FROM operations operation JOIN model_calls call
						   ON call.model_call_id=operation.operation_id
						 WHERE call.turn_id=? AND operation.operation_status='running'`,
					)
					.get(turnA),
			).toEqual({ count: 0 });
			expect(
				(await listModelCalls(db)).find((call) => call.turn_id === turnA)
					?.outcome,
			).toBe("interrupted");
			expect(
				await context.captainInteractionService?.getMessageQueueState?.(
					"conversation_captain",
				),
			).toMatchObject({ status: "idle", pendingCount: 0 });

			adapter.settleLate(lateSettlement);
			await adapter.lateObserved.promise;
			await flushDetachedCaptainExecution();
			expect(adapter.messages).toEqual(["A", "B", "C"]);
			expect(await listModelCalls(db)).toHaveLength(3);
			expect(
				(await listMessages(db, { conversation_id: "conversation_captain" })).map(
					(message) => [message.kind, message.content_text],
				),
			).toEqual([
				["user_input", "A"],
				["user_input", "B"],
				["user_input", "C"],
				["assistant_output", "Reply B"],
				["assistant_output", "Reply C"],
			]);
			expect(terminalOperationOutcomesForTurn(db, turnA, "model")).toEqual([
				"interrupted",
			]);
		},
	);

	it.each(["resolve", "reject"] as const)(
		"releases interrupted Captain context compaction, drains B/C FIFO, and fences a late %s",
		async (lateSettlement) => {
			const db = await openTempSessionDb();
			const adapter = new UncooperativeCaptainCompactionAdapter();
			const context = await captainContext(
				db,
				adapter,
				`stop-compaction-${lateSettlement}`,
				"app_server",
				undefined,
				undefined,
				1,
			);
			await expect(
				submit(
					context,
					`client_captain_stop_compaction_${lateSettlement}_seed`,
					"Seed",
				),
			).resolves.toMatchObject({ body: { status: "completed" } });

			const submittedA = submit(
				context,
				`client_captain_stop_compaction_${lateSettlement}_a`,
				"A",
			);
			await adapter.entered.promise;
			const stateA = required(
				await context.captainInteractionService?.getMessageQueueState?.(
					"conversation_captain",
				),
				"Captain compaction A queue state",
			);
			const turnA = required(
				stateA.controllableTurnId,
				"Captain compaction A Turn",
			);
			const submittedB = submit(
				context,
				`client_captain_stop_compaction_${lateSettlement}_b`,
				"B",
			);
			const submittedC = submit(
				context,
				`client_captain_stop_compaction_${lateSettlement}_c`,
				"C",
			);
			await waitForCaptainPendingCount(context, 2);

			await expect(
				interruptConversationCommand(context, {
					conversationId: "conversation_captain",
					expectedTurnId: turnA,
					clientCommandId: `client_captain_stop_compaction_${lateSettlement}_control`,
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
					}
				}),
			).resolves.toMatchObject({ status: "completed" });
			const [resultA, resultB, resultC] = await Promise.all([
				submittedA,
				submittedB,
				submittedC,
			]);

			expect(resultA.body).toMatchObject({ status: "failed" });
			expect(["accepted", "completed"]).toContain(resultB.body.status);
			expect(["accepted", "completed"]).toContain(resultC.body.status);
			expect(adapter.settled).toBe(false);
			expect(adapter.turnMessages).toEqual(["Seed", "B", "C"]);
			const callsBeforeLate = await listModelCalls(db);
			expect(callsBeforeLate).toHaveLength(6);
			expect(
				callsBeforeLate.find((call) => call.turn_id === turnA)?.outcome,
			).toBe("interrupted");
			expect(captainContextCheckpointCountForTurn(db, turnA)).toBe(0);
			expect(
				await context.captainInteractionService?.getMessageQueueState?.(
					"conversation_captain",
				),
			).toMatchObject({ status: "idle", pendingCount: 0 });

			adapter.settleLate(lateSettlement);
			await adapter.lateObserved.promise;
			await flushDetachedCaptainExecution();
			expect(await listModelCalls(db)).toHaveLength(6);
			expect(terminalOperationOutcomesForTurn(db, turnA, "model")).toEqual([
				"interrupted",
			]);
			expect(captainContextCheckpointCountForTurn(db, turnA)).toBe(0);
		},
	);

	it("creates, updates, and restores one exact Graph through real durable ToolResults", async () => {
		const db = await openTempSessionDb();
		const livePushes: ServerPush[] = [];
		const initialDraft = buildSourceLinearDraftGraph();
		const updatedDraft = structuredClone(initialDraft);
		const ai = updatedDraft.nodes.find(
			(node) => node.graph_node_id === "ai_complete_1",
		);
		if (ai?.kind !== "AINode") throw new Error("AINode fixture missing.");
		ai.config.initial_prompt = "Return the updated deterministic completion.";
		const adapter = new CaptainGraphSequenceAdapter(initialDraft, updatedDraft);
		const context = await captainContext(
			db,
			adapter,
			"graph-sequence",
			"app_server",
			recordingServerPushBus(livePushes),
		);

		const created = await submit(
			context,
			"client_captain_create",
			"Create the first Graph.",
		);
		expect(created.body, JSON.stringify(created.body)).toMatchObject({ status: "completed" });
		const createdCoordinate = graphPreviewCoordinateFromNormalizedToolResult(
			db,
			CAPTAIN_GRAPH_CREATE_TOOL_ID,
		);
		const createdPreviewId = createdCoordinate.graphPreviewId;
		const createdPreview = await readGraphPreview(context, createdPreviewId);
		if (createdPreview.status !== "ok")
			throw new Error("Create Preview missing.");
		expect(createdPreview).toMatchObject({
			graph_preview_id: createdPreviewId,
			revision_ordinal: 1,
			name: "Initial workflow",
			is_latest_revision: true,
		});
		adapter.setUpdateAuthority({
			graphId: createdPreview.graph_id,
			basePreviewId: createdPreview.graph_preview_id,
			basePreviewHash: createdPreview.preview_hash,
		});

		const updated = await submit(
			context,
			"client_captain_update",
			"Update that exact Graph.",
		);
		expect(updated.body).toMatchObject({ status: "completed" });
		const updatedPreviewId = graphPreviewCoordinateFromNormalizedToolResult(
			db,
			CAPTAIN_GRAPH_UPDATE_TOOL_ID,
		).graphPreviewId;
		const updatedPreview = await readGraphPreview(context, updatedPreviewId);
		if (updatedPreview.status !== "ok")
			throw new Error("Update Preview missing.");
		expect(updatedPreview).toMatchObject({
			graph_id: createdPreview.graph_id,
			parent_preview_id: createdPreviewId,
			revision_ordinal: 2,
			name: "Updated workflow",
		});
		adapter.setRestoreAuthority({
			graphId: createdPreview.graph_id,
			basePreviewId: updatedPreview.graph_preview_id,
			basePreviewHash: updatedPreview.preview_hash,
			sourcePreviewId: createdPreview.graph_preview_id,
			sourcePreviewHash: createdPreview.preview_hash,
		});

		const restored = await submit(
			context,
			"client_captain_restore",
			"Restore the first revision of that exact Graph.",
		);
		expect(restored.body).toMatchObject({ status: "completed" });
		const restoredPreviewId = graphPreviewCoordinateFromNormalizedToolResult(
			db,
			CAPTAIN_GRAPH_RESTORE_TOOL_ID,
		).graphPreviewId;
		await expect(
			readGraphPreview(context, restoredPreviewId),
		).resolves.toMatchObject({
			status: "ok",
			graph_id: createdPreview.graph_id,
			parent_preview_id: updatedPreviewId,
			restored_from_preview_id: createdPreviewId,
			restored_from_revision_ordinal: 1,
			revision_ordinal: 3,
			name: "Initial workflow",
			is_latest_revision: true,
		});
		const previewStore = context.graphPreviewStore;
		if (!previewStore) throw new Error("Graph Preview store is missing.");
		expect(
			(await previewStore.listByGraph(createdPreview.graph_id)).map(
				(preview) => preview.graph_preview_id,
			),
		).toEqual([createdPreviewId, updatedPreviewId, restoredPreviewId]);
		expect(
			(await listToolInvocations(db)).map((invocation) => [
				invocation.tool_id,
				invocation.outcome,
			]),
		).toEqual([
			[CAPTAIN_GRAPH_CREATE_TOOL_ID, "success"],
			[CAPTAIN_GRAPH_UPDATE_TOOL_ID, "success"],
			[CAPTAIN_GRAPH_RESTORE_TOOL_ID, "success"],
		]);
		expect((await listModelCalls(db)).length).toBe(6);
		expect(
			livePushes
				.filter(
					(push) =>
						push.kind === "target_updated" &&
						push.server_message_id.startsWith("model_call_update:") &&
						/:model\.model_call\.started(?::|$)/.test(push.server_message_id),
				)
				.map(
					(push) =>
						push.kind === "target_updated" &&
						push.read_model_hints.some(
							(hint) =>
								hint.kind === "conversation_page" &&
								hint.conversation_id === "conversation_captain",
						),
				),
		).toEqual([true, true, true, true, true, true]);
		for (const push of livePushes) {
			if (
				push.kind !== "target_updated" ||
				!push.server_message_id.startsWith("model_call_update:") ||
				!/:model\.model_call\.started(?::|$)/.test(push.server_message_id)
			) continue;
			expect(
				push.read_model_hints.filter(
					(hint) =>
						hint.kind === "flow_run_page" || hint.kind === "flow_run_timeline",
				),
			).toEqual([]);
			expect(push.affected_targets).toEqual([
				{
					kind: "conversation",
					session_id: context.sessionId,
					conversation_id: "conversation_captain",
				},
			]);
		}
		expect(
			(await listMessages(db, { conversation_id: "conversation_captain" })).map(
				(message) => [message.kind, message.content_text],
			),
		).toEqual([
			["user_input", "Create the first Graph."],
			["assistant_output", "Created the first Graph."],
			["user_input", "Update that exact Graph."],
			["assistant_output", "Updated the exact Graph."],
			["user_input", "Restore the first revision of that exact Graph."],
			["assistant_output", "Restored the first Graph revision."],
		]);
	});
});

async function captainContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	adapter: ModelProviderAdapter,
	suffix: string,
	runtimeKind = "app_server",
	serverPushBus?: ServerPushBus,
	runtimeLimits?: Partial<ExecutionLimits>,
	contextCompactionThresholdTokens?: number,
	extraCapabilities?: readonly ToolRuntimeCapabilityInput[],
	modelLimits?: Record<string, { context_window?: number; max_output_tokens?: number }>,
	projectContextProvider?: CaptainProjectContextProvider,
) {
	const clock = createDeterministicClock({
		now: "2026-08-13T00:00:00.000Z",
		step_ms: 1,
	});
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	void runtimeKind;
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-agent-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: adapter.id, model_id: "flow-unused" },
		graphGeneratorModel: { provider_id: adapter.id, model_id: "captain-agent" },
		modelAdapters: [adapter],
		runtimeLimits,
		captainRuntimeLimits: runtimeLimits,
		captainContextCompactionThresholdTokens: contextCompactionThresholdTokens,
		extraCapabilities,
		modelLimits,
		projectContextProvider,
		serverPushBus,
	});
}

async function listMessages(
	db: SessionDbHandle,
	input: { conversation_id: string },
): Promise<Array<{ kind: string; content_text: string | null }>> {
	return db.sqlite
		.prepare(`
			SELECT CASE item_kind WHEN 'system' THEN 'system_note' ELSE item_kind END AS kind,
			       text_body AS content_text
			FROM conversation_items item
			WHERE conversation_id=?
			  AND item_kind IN ('user_input','assistant_output','system')
			  AND json_extract(item.json_body, '$.context_kind') IS NULL
			  AND NOT EXISTS (
			    SELECT 1 FROM conversation_items checkpoint
			    JOIN model_calls call
			      ON call.model_call_id=json_extract(checkpoint.json_body, '$.model_call_id')
			    JOIN conversation_items first_response
			      ON first_response.item_id=call.response_first_item_id
			    JOIN conversation_items last_response
			      ON last_response.item_id=call.response_last_item_id
			    WHERE checkpoint.conversation_id=item.conversation_id
			      AND checkpoint.item_kind='system'
			      AND json_extract(checkpoint.json_body, '$.checkpoint_kind')='contextCheckpoint'
			      AND item.item_ordinal BETWEEN first_response.item_ordinal AND last_response.item_ordinal
			  )
			ORDER BY item_ordinal
		`)
		.all(input.conversation_id) as Array<{
		kind: string;
		content_text: string | null;
	}>;
}

async function listModelCalls(
	db: SessionDbHandle,
): Promise<
	Array<{ model_call_id: string; turn_id: string; outcome: string | null }>
> {
	return db.sqlite
		.prepare(`
			SELECT call.model_call_id, call.turn_id, operation.outcome
			FROM model_calls call
			JOIN operations operation ON operation.operation_id=call.model_call_id
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			ORDER BY turn_row.turn_ordinal, call.call_ordinal
		`)
		.all() as Array<{
		model_call_id: string;
		turn_id: string;
		outcome: string | null;
	}>;
}

async function listToolInvocations(db: SessionDbHandle): Promise<
	Array<{
		tool_invocation_id: string;
		tool_id: string;
		turn_id: string | null;
		outcome: string | null;
	}>
> {
	return db.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id, tool.tool_id,
			       COALESCE(model.turn_id, tool.direct_turn_id) AS turn_id,
			       operation.outcome
			FROM tool_invocations tool
			JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			LEFT JOIN model_calls model
			  ON model.model_call_id=tool.source_model_call_id
			LEFT JOIN turns turn_row
			  ON turn_row.turn_id=COALESCE(model.turn_id, tool.direct_turn_id)
			ORDER BY turn_row.turn_ordinal, operation.created_at, tool.tool_invocation_id
		`)
		.all() as Array<{
		tool_invocation_id: string;
		tool_id: string;
		turn_id: string | null;
		outcome: string | null;
	}>;
}

function graphPreviewCoordinateFromNormalizedToolResult(
	db: SessionDbHandle,
	toolId: string,
): { graphId: string; graphPreviewId: string } {
	const item = db.sqlite
		.prepare(`
			SELECT result.item_id
			FROM tool_invocations tool
			JOIN conversation_items result ON result.item_id=tool.result_item_id
			WHERE tool.tool_id=?
			ORDER BY result.item_ordinal DESC LIMIT 1
		`)
		.get(toolId) as { item_id: string } | undefined;
	const result = item
		? materializeToolResult(db, readNormalizedToolResultItemSync(db, item.item_id))
		: undefined;
	const parsed = result?.structured as Record<string, unknown> | undefined;
	if (
		typeof parsed?.graph_id !== "string" ||
		typeof parsed.graph_preview_id !== "string"
	) {
		throw new Error(`Normalized ${toolId} ToolResult has no Graph coordinate.`);
	}
	return {
		graphId: parsed.graph_id,
		graphPreviewId: parsed.graph_preview_id,
	};
}

function listConversationTurnsSync(
	db: SessionDbHandle,
	input: { conversation_id?: string } = {},
): Array<{ turn_id: string; status: string }> {
	return input.conversation_id
		? (db.sqlite
				.prepare(
					"SELECT turn_id, status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal",
				)
				.all(input.conversation_id) as Array<{
				turn_id: string;
				status: string;
			}>)
		: (db.sqlite
				.prepare(
					"SELECT turn_id, status FROM turns ORDER BY created_at, turn_id",
				)
				.all() as Array<{ turn_id: string; status: string }>);
}

function countTurnTerminalEvents(db: SessionDbHandle, turnId: string): number {
	return (
		db.sqlite
			.prepare(`
				SELECT COUNT(*) AS count FROM events
				WHERE event_type='turn.terminal'
				  AND subject_kind='turn' AND subject_id=?
			`)
			.get(turnId) as { count: number }
	).count;
}

function terminalOperationOutcomesForTurn(
	db: SessionDbHandle,
	turnId: string,
	kind: "model" | "tool",
): string[] {
	const ownership =
		kind === "model"
			? "JOIN model_calls owner ON owner.model_call_id=operation.operation_id WHERE owner.turn_id=?"
			: `JOIN tool_invocations owner ON owner.tool_invocation_id=operation.operation_id
			   LEFT JOIN model_calls source ON source.model_call_id=owner.source_model_call_id
			   WHERE COALESCE(source.turn_id, owner.direct_turn_id)=?`;
	return (
		db.sqlite
			.prepare(`
				SELECT operation.outcome
				FROM operations operation
				${ownership}
				  AND operation.operation_kind=?
				  AND operation.operation_status IN ('finished','crashed')
				ORDER BY operation.created_at, operation.operation_id
			`)
			.all(turnId, kind) as Array<{ outcome: string }>
	).map((row) => row.outcome);
}

function captainContextCheckpointCountForTurn(
	db: SessionDbHandle,
	turnId: string,
): number {
	return (
		db.sqlite
			.prepare(`
				SELECT COUNT(*) AS count FROM conversation_items
				WHERE producer_turn_id=? AND item_kind='system'
				  AND json_extract(json_body, '$.checkpoint_kind')='contextCheckpoint'
			`)
			.get(turnId) as { count: number }
	).count;
}

function recordingServerPushBus(pushes: ServerPush[]): ServerPushBus {
	return {
		publish(push) {
			pushes.push(push);
		},
		subscribe() {
			throw new Error(
				"The recording ServerPush bus does not support subscriptions.",
			);
		},
		closeSession() {},
		getSubscriberCount() {
			return 0;
		},
	};
}

function submit(
	context: Awaited<ReturnType<typeof captainContext>>,
	clientCommandId: string,
	messageText: string,
) {
	return postCaptainUserMessageRoute(
		context,
		{ sessionId: context.sessionId },
		{
			client_command_id: clientCommandId,
			payload: {
				message_text: messageText,
				conversation_id: "conversation_captain",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		},
	);
}

class CompactingCaptainAdapter implements ModelProviderAdapter {
	onCompaction?: (phase: "preparing_provider_request" | "requesting" | "awaiting_output" | "reasoning" | "body") => Promise<void>;
	readonly id = "fake";
	readonly requestKinds: Array<"turn" | "compaction"> = [];
	readonly requests: ModelRequest[] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		this.requests.push(input.request);
		const isCompaction = input.request.input.at(-1)?.title === "Context checkpoint request";
		this.requestKinds.push(isCompaction ? "compaction" : "turn");
		if (isCompaction) {
			expect(input.request.tool_choice).toBe("none");
			await this.onCompaction?.("preparing_provider_request");
			for (const progress of [
				{ phase: "requesting", evidence: "model_fetch_started" },
				{ phase: "awaiting_output", evidence: "http_success_headers" },
				{ phase: "reasoning", evidence: "reasoning_event" },
			] as const) {
				yield { kind: "request_progress", progress };
				await this.onCompaction?.(progress.phase);
			}
			yield {
				kind: "text_delta",
				text: "The user asked Captain to remember alpha, and Captain accepted that request.",
			};
			await this.onCompaction?.("body");
			yield completed();
			return;
		}
		const currentMessage = input.request.input.find(
			(item) => item.title === "Current user message",
		)?.text;
		yield {
			kind: "text_delta",
			text:
				currentMessage === "Remember alpha."
					? "I will remember alpha."
					: "You asked me to remember alpha.",
		};
		yield completed();
	}
}

const CONTEXT_TEST_TOOL = "tool:context.read";

/** A first message long enough (about 6,000 tokens) that summarising it is worth a compaction call at these thresholds. */
const LONG_ALPHA = `Remember alpha.\n${"Background detail line.\n".repeat(1_000)}`;

/**
 * Replies to every work request; optionally reports fixed usage, asks for a test tool call on chosen work requests,
 * and (controlled) holds each work request until the test releases it so a Session pause can park the Turn.
 */
class ProjectGrowthCaptainAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requestKinds: Array<"turn" | "compaction"> = [];
	readonly requests: ModelRequest[] = [];
	private readonly attempts: Array<{ release: ReturnType<typeof deferred<void>> }> = [];
	private readonly attemptChanged = new Set<() => void>();
	constructor(private readonly options: {
		usage?: { input_tokens?: number; output_tokens: number; total_tokens: number };
		/** 1-based indexes among work (non-compaction) requests that answer with a test tool call. */
		toolCallOnWorkRequests?: readonly number[];
		/** 1-based indexes among work requests that fail with provider_context_length. */
		contextLengthFailureOnWorkRequests?: readonly number[];
		/** 1-based indexes among work requests that fail with a provider error that is not retried. */
		providerFailureOnWorkRequests?: readonly number[];
		/** Emit one reasoning item (with encrypted content of this many chars) before every reply. */
		reasoningEncryptedChars?: number;
		controlled?: boolean;
	} = {}) {}
	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}
	/** Work request `index` (0-based, compaction requests excluded) once the adapter is holding it. */
	async waitForAttempt(index: number): Promise<{ release: ReturnType<typeof deferred<void>> }> {
		for (let poll = 0; poll < 400; poll += 1) {
			const attempt = this.attempts[index];
			if (attempt) return attempt;
			await new Promise<void>((resolve) => {
				const wake = () => { this.attemptChanged.delete(wake); resolve(); };
				this.attemptChanged.add(wake);
				setTimeout(wake, 10);
			});
		}
		throw new Error(`Captain work request ${index} did not start.`);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		this.requests.push(input.request);
		const isCompaction = input.request.input.at(-1)?.title === "Context checkpoint request";
		this.requestKinds.push(isCompaction ? "compaction" : "turn");
		const usage = this.options.usage ? { usage: this.options.usage } : {};
		if (isCompaction) {
			expect(input.request.tool_choice).toBe("none");
			yield { kind: "text_delta", text: "Earlier Turns: the user asked Captain to remember alpha." };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop", ...usage } };
			return;
		}
		const workRequests = this.requestKinds.filter((kind) => kind === "turn").length;
		if (this.options.controlled) {
			const attempt = { release: deferred<void>() };
			this.attempts.push(attempt);
			for (const wake of this.attemptChanged) wake();
			let aborted = false;
			input.cancellation?.onAbort(() => { aborted = true; attempt.release.resolve(undefined); });
			await attempt.release.promise;
			if (aborted) return;
		}
		if (this.options.contextLengthFailureOnWorkRequests?.includes(workRequests)) {
			yield { kind: "failed", error: { code: "provider_context_length", message: "Your input exceeds the context window.", retryable: false } };
			return;
		}
		if (this.options.providerFailureOnWorkRequests?.includes(workRequests)) {
			yield { kind: "failed", error: { code: "provider_unavailable", message: "The provider is unavailable.", retryable: false } };
			return;
		}
		if (this.options.toolCallOnWorkRequests?.includes(workRequests)) {
			yield { kind: "tool_call_completed", tool_call: { tool_call_id: `project_growth_call_${workRequests}`, tool_id: CONTEXT_TEST_TOOL, arguments_json: {} } };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", ...usage } };
			return;
		}
		if (this.options.reasoningEncryptedChars !== undefined) {
			yield { kind: "reasoning_item_completed", item_id: `rs_${workRequests}`, summary: ["Plan the reply."], encrypted_content: "e".repeat(this.options.reasoningEncryptedChars) };
		}
		yield { kind: "text_delta", text: "Noted." };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop", ...usage } };
	}
}

/** One test-owned read tool whose handler the test supplies (it may grow the project instructions as a side effect). */
function contextReadCapability(execute: () => ToolResult): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.context.read", phase: "phase2", handlers: [{
			spec: { tool_id: CONTEXT_TEST_TOOL, display_name: "Context read", description: "Read one test-owned result.", kind: "introspection", mutating: false,
				input_schema: { type: "object", additionalProperties: false }, spec_hash: "context_read_v1", annotations: { read_only: true, mutating: false } },
			execute,
		}],
	};
}

class ContextBudgetCaptainAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(private readonly mode: "growth" | "plain" | "context_failure") { super({ scripts: [] }); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		this.requests.push(input.request);
		const inputTokens = estimateModelRequestInputTokens(input.request);
		const finish = (stopReason: "stop" | "tool_calls" = "stop"): ModelStreamEvent => ({
			kind: "completed", response: { status: "completed", stop_reason: stopReason,
				...(this.mode === "growth" ? { usage: { input_tokens: inputTokens, output_tokens: 0, total_tokens: inputTokens } } : {}),
			},
		});
		if (input.request.input.at(-1)?.title === "Context checkpoint request") {
			yield { kind: "text_delta", text: `CHECKPOINT_${this.requests.length}: the earlier results were read.` };
			yield finish();
			return;
		}
		const work = this.requests.filter((request) => request.input.at(-1)?.title !== "Context checkpoint request").length;
		if (this.mode === "growth" && work <= 16) {
			yield { kind: "tool_call_completed", tool_call: { tool_call_id: `context_call_${work}`, tool_id: CONTEXT_TEST_TOOL, arguments_json: {} } };
			yield finish("tool_calls");
			return;
		}
		if (this.mode === "context_failure" && this.requests.length === 1) {
			yield { kind: "failed", error: { code: "provider_context_length", message: "Your input exceeds the context window.", retryable: false } };
			return;
		}
		yield { kind: "text_delta", text: "Required evidence summarized." };
		yield finish();
	}
}

class RepeatedGraphListAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	requestCount = 0;

	constructor(private readonly toolCallCount: number, private readonly toolId: string = CAPTAIN_GRAPH_LIST_TOOL_ID) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requestCount += 1;
		if (this.requestCount <= this.toolCallCount) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: `call_captain_graph_list_${this.requestCount}`,
					tool_id: this.toolId,
					arguments_json: {},
				},
			};
			yield completed("tool_calls");
			return;
		}
		yield {
			kind: "text_delta",
			text: `Finished after ${this.toolCallCount} successful tool calls.`,
		};
		yield completed();
	}
}

type UpdateAuthority = {
	graphId: string;
	basePreviewId: string;
	basePreviewHash: string;
};

type RestoreAuthority = UpdateAuthority & {
	sourcePreviewId: string;
	sourcePreviewHash: string;
};

class CrossContextDrainAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: string[] = [];
	readonly entered = deferred<void>();
	readonly release = deferred<void>();

	constructor(private readonly blockedMessage?: string) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		const message = input.request.input.find(
			(item) =>
				item.kind === "history" && item.title === "Current user message",
		)?.text;
		if (!message)
			throw new Error("Cross-context Captain current Message is missing.");
		this.requests.push(message);
		if (message === this.blockedMessage) {
			this.entered.resolve(undefined);
			await this.release.promise;
		}
		yield { kind: "text_delta", text: `Reply ${message}` };
		yield completed();
	}
}

class ControllableCaptainAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly entered = deferred<void>();
	readonly release = deferred<void>();
	readonly cancelled = deferred<void>();
	requestCount = 0;
	cancellationReason?: string;

	constructor(private readonly mode: "pause" | "stop") {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		this.requestCount += 1;
		this.entered.resolve(undefined);
		if (this.mode === "stop") {
			await new Promise<void>((resolve) => {
				input.cancellation?.onAbort((reason) => {
					this.cancellationReason = reason;
					this.cancelled.resolve(undefined);
					resolve();
				});
			});
			return;
		}
		await this.release.promise;
		yield { kind: "text_delta", text: "Continued the same Captain Turn." };
		yield completed();
	}
}

class StopAfterIntrospectionAdapter extends ControllableCaptainAdapter {
	introspectionCalls = 0;
	stateAtAbort?: unknown;
	constructor(private readonly db: SessionDbHandle) { super("stop"); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		if (this.introspectionCalls < 9) {
			this.introspectionCalls += 1;
			yield { kind: "tool_call_completed", tool_call: {
				tool_call_id: `stop_locator_${this.introspectionCalls}`,
				tool_id: "tool:introspection.query",
				arguments_json: { view: "operations" },
			} };
			yield completed("tool_calls");
			return;
		}
		input.cancellation?.onAbort(() => {
			this.stateAtAbort = this.db.sqlite.prepare(`
				SELECT turn_row.status AS turn_status, operation.outcome
				FROM turns turn_row JOIN model_calls call ON call.turn_id=turn_row.turn_id
				JOIN operations operation ON operation.operation_id=call.model_call_id
				WHERE turn_row.turn_id=? ORDER BY call.call_ordinal DESC LIMIT 1
			`).get(input.request.provenance.turn_id);
		});
		yield* super.stream(input);
	}
}

type SequentialCaptainAttempt = {
	message: string;
	release: ReturnType<typeof deferred<void>>;
	cancelled: ReturnType<typeof deferred<void>>;
};

class SequentialControllableCaptainAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly messages: string[] = [];
	private readonly attempts: SequentialCaptainAttempt[] = [];
	private readonly attemptChanged = new Set<() => void>();

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async waitForAttempt(index: number): Promise<SequentialCaptainAttempt> {
		for (let poll = 0; poll < 400; poll += 1) {
			const attempt = this.attempts[index];
			if (attempt) return attempt;
			await new Promise<void>((resolve) => {
				const wake = () => {
					this.attemptChanged.delete(wake);
					resolve();
				};
				this.attemptChanged.add(wake);
				setTimeout(wake, 10);
			});
		}
		throw new Error(`Captain provider attempt ${index} did not start.`);
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		const message = input.request.input.find(
			(item) =>
				item.kind === "history" && item.title === "Current user message",
		)?.text;
		if (!message) throw new Error("Captain current Message is missing.");
		const attempt: SequentialCaptainAttempt = {
			message,
			release: deferred<void>(),
			cancelled: deferred<void>(),
		};
		this.messages.push(message);
		this.attempts.push(attempt);
		for (const wake of this.attemptChanged) wake();
		let aborted = false;
		input.cancellation?.onAbort(() => {
			aborted = true;
			attempt.cancelled.resolve(undefined);
		});
		await attempt.release.promise;
		if (aborted) return;
		yield { kind: "text_delta", text: `Reply ${message}` };
		yield completed();
	}
}

const UNCOOPERATIVE_CAPTAIN_TOOL_ID = "tool:test.uncooperative";

class UncooperativeCaptainTool {
	readonly entered = deferred<void>();
	readonly cancelled = deferred<void>();
	readonly lateObserved = deferred<void>();
	readonly capability: ToolRuntimeCapabilityInput;
	private readonly completion = deferred<ToolResult>();
	settled = false;

	constructor() {
		this.capability = {
			capability_id: "runtime.test.uncooperative_captain_tool",
			display_name: "Uncooperative Captain tool test fixture",
			phase: "phase2",
			handlers: [
				{
					spec: {
						tool_id: UNCOOPERATIVE_CAPTAIN_TOOL_ID,
						display_name: "Uncooperative Captain tool",
						description:
							"Deterministic test tool that deliberately ignores cancellation.",
						input_schema: {
							type: "object",
							additionalProperties: false,
						},
						kind: "introspection",
						mutating: false,
						annotations: { read_only: true, parallel_safe: false },
						source: { component: "introspection", ref: "test" },
					},
					execute: async (ignoredInput, context) => {
						context.cancellation?.onAbort?.(() => {
							this.cancelled.resolve(undefined);
						});
						this.entered.resolve(undefined);
						try {
							return await this.completion.promise;
						} finally {
							this.lateObserved.resolve(undefined);
						}
					},
				},
			],
		};
	}

	resolveLate(): void {
		this.settled = true;
		this.completion.resolve({
			ok: true,
			summary: "Late success that must not become a Captain follow-up.",
		});
	}

	rejectLate(): void {
		this.settled = true;
		this.completion.reject(
			new Error("Late rejection that must remain observed."),
		);
	}
}

class CaptainToolStopFifoAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly messages: string[] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		const message = input.request.input.find(
			(item) =>
				item.kind === "history" && item.title === "Current user message",
		)?.text;
		if (!message) throw new Error("Captain current Message is missing.");
		this.messages.push(message);
		if (message === "A") {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: "call_captain_uncooperative_a",
					tool_id: UNCOOPERATIVE_CAPTAIN_TOOL_ID,
					arguments_json: {},
				},
			};
			yield completed("tool_calls");
			return;
		}
		yield { kind: "text_delta", text: `Reply ${message}` };
		yield completed();
	}
}

class UncooperativeCaptainModelAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly entered = deferred<void>();
	readonly lateObserved = deferred<void>();
	readonly messages: string[] = [];
	private readonly completion = deferred<"resolve" | "reject">();
	settled = false;

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		const message = input.request.input.find(
			(item) =>
				item.kind === "history" && item.title === "Current user message",
		)?.text;
		if (!message) throw new Error("Captain current Message is missing.");
		this.messages.push(message);
		if (message === "A") {
			this.entered.resolve(undefined);
			const settlement = await this.completion.promise;
			this.lateObserved.resolve(undefined);
			if (settlement === "reject") {
				throw new Error("Late provider rejection after durable Captain Stop.");
			}
			yield { kind: "text_delta", text: "Late reply A" };
			yield completed();
			return;
		}
		yield { kind: "text_delta", text: `Reply ${message}` };
		yield completed();
	}

	settleLate(settlement: "resolve" | "reject"): void {
		this.settled = true;
		this.completion.resolve(settlement);
	}
}

class UncooperativeCaptainCompactionAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly entered = deferred<void>();
	readonly lateObserved = deferred<void>();
	readonly turnMessages: string[] = [];
	private readonly completion = deferred<"resolve" | "reject">();
	private compactionCount = 0;
	settled = false;

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		const isCompaction = input.request.input.at(-1)?.title === "Context checkpoint request";
		if (isCompaction) {
			this.compactionCount += 1;
			if (this.compactionCount === 1) {
				this.entered.resolve(undefined);
				const settlement = await this.completion.promise;
				this.lateObserved.resolve(undefined);
				if (settlement === "reject") {
					throw new Error("Late Captain compaction rejection after durable Stop.");
				}
			}
			yield { kind: "text_delta", text: `Checkpoint ${this.compactionCount}` };
			yield completed();
			return;
		}
		const message = input.request.input.find(
			(item) =>
				item.kind === "history" && item.title === "Current user message",
		)?.text;
		if (!message) throw new Error("Captain current Message is missing.");
		this.turnMessages.push(message);
		yield { kind: "text_delta", text: `Reply ${message}` };
		yield completed();
	}

	settleLate(settlement: "resolve" | "reject"): void {
		this.settled = true;
		this.completion.resolve(settlement);
	}
}

class CaptainGraphSequenceAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private updateAuthority?: UpdateAuthority;
	private restoreAuthority?: RestoreAuthority;

	constructor(
		private readonly initialDraft: DraftGraph,
		private readonly updatedDraft: DraftGraph,
	) {}

	setUpdateAuthority(authority: UpdateAuthority): void {
		this.updateAuthority = authority;
	}

	setRestoreAuthority(authority: RestoreAuthority): void {
		this.restoreAuthority = authority;
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-conversation-agent.test.ts")?.(input);
		const currentMessage = input.request.input.find(
			(item) =>
				item.kind === "history" && item.title === "Current user message",
		)?.text;
		const action = currentMessage?.startsWith("Create")
			? "create"
			: currentMessage?.startsWith("Update")
				? "update"
				: "restore";
		const currentIndex = input.request.input.findIndex((item) => item.kind === "history" && item.title === "Current user message");
		const hasToolResult = input.request.input.slice(currentIndex + 1).some((item) => item.kind === "tool_result");
		if (hasToolResult) {
			yield {
				kind: "text_delta",
				text:
					action === "create"
						? "Created the first Graph."
						: action === "update"
							? "Updated the exact Graph."
							: "Restored the first Graph revision.",
			};
			yield completed();
			return;
		}
		let toolCall: ModelToolCall;
		if (action === "create") {
			toolCall = {
				tool_call_id: "call_captain_graph_create",
				tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
				arguments_json: graphSourceArgs(revision("Initial workflow", this.initialDraft)),
			};
		} else if (action === "update") {
			const authority = required(this.updateAuthority, "update authority");
			toolCall = {
				tool_call_id: "call_captain_graph_update",
				tool_id: CAPTAIN_GRAPH_UPDATE_TOOL_ID,
				arguments_json: jsonValue({
					base: authority.basePreviewId,
					...graphSourceArgs(revision("Updated workflow", this.updatedDraft)),
				}),
			};
		} else {
			const authority = required(this.restoreAuthority, "restore authority");
			toolCall = {
				tool_call_id: "call_captain_graph_restore",
				tool_id: CAPTAIN_GRAPH_RESTORE_TOOL_ID,
				arguments_json: jsonValue({
					graph_id: authority.graphId,
					base_preview_id: authority.basePreviewId,
					base_preview_hash: authority.basePreviewHash,
					source_preview_id: authority.sourcePreviewId,
					source_preview_hash: authority.sourcePreviewHash,
				}),
			};
		}
		yield { kind: "tool_call_completed", tool_call: toolCall };
		yield completed("tool_calls");
	}
}

function revision(name: string, draftGraph: DraftGraph) {
	return { name, execution_profile: PROFILE, draft_graph: draftGraph };
}

function completed(
	stopReason: "stop" | "tool_calls" = "stop",
): ModelStreamEvent {
	return {
		kind: "completed",
		response: { status: "completed", stop_reason: stopReason },
	};
}

function jsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function required<T>(value: T | undefined, label: string): T {
	if (value !== undefined) return value;
	throw new Error(`Missing ${label}.`);
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

async function waitForCaptainQueueStatus(
	context: Awaited<ReturnType<typeof captainContext>>,
	status: "paused",
): Promise<void> {
	let lastState: unknown;
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const state =
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			);
		lastState = state;
		if (state?.status === status) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(
		`Captain queue did not reach ${status}; last state ${JSON.stringify(lastState)}.`,
	);
}

async function waitForCaptainPendingCount(
	context: Awaited<ReturnType<typeof captainContext>>,
	pendingCount: number,
): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		const state =
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			);
		if (state?.pendingCount === pendingCount) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Captain queue did not reach pendingCount=${pendingCount}.`);
}

async function waitForCaptainControllableTurn(
	context: Awaited<ReturnType<typeof captainContext>>,
	turnId: string,
): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		const state =
			await context.captainInteractionService?.getMessageQueueState?.(
				"conversation_captain",
			);
		if (state?.controllableTurnId === turnId) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Captain Turn ${turnId} did not become controllable.`);
}

async function flushDetachedCaptainExecution(): Promise<void> {
	for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
	await new Promise((resolve) => setTimeout(resolve, 20));
}
