import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import {
	cutCaptainContinuationHistory,
	readCaptainCausalHistory,
} from "../../../../../server/captain/captainCausalHistory";
import { readCaptainTurnProducedHistory } from "../../../../../server/captain/captainToolHistory";
import { contextToolResultBatch, estimateModelRequestInputTokens, fitModelRequestToBudget, modelRequestInputBudget } from "../../../../../modelContext";
import {
	buildCaptainModelRequest,
} from "../../../../../turnLoop";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import type { JsonObject, JsonValue } from "../../../../../core";
import {
	type ModelProviderAdapter,
	type ModelRequest,
	type ModelToolCall,
} from "../../../../../model";
import {
	FakeProviderAdapter,
	type FakeProviderEvent,
} from "../../../../support/fakes/modelProviderFake";
import {
	anthropicInputPayloads,
	openAiInputPayloads,
} from "../../../../../model/providers/http/inputItemPayloads";
import {
	completeModelCall,
	createActorConversation,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	publishArtifact,
	publishContextCheckpoint,
	startModelCall,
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
	createFileSystemToolHandlers,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
	type ToolHandler,
	type ToolResult,
} from "../../../../../tools";
import { createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const OBSERVATION = "tool:test.observation";
const MODEL = { provider_id: "fake", model_id: "captain-history-fixture" };

describe("Captain full tool history", () => {
	it("settles an interrupted stalled local read and keeps a late result out of Captain history", async () => {
		// The 60 s deadline is parked; the cancel/interrupt race must still release a read that never returns.
		const db = await fixtureDb("read_interrupt");
		const owner = newTurn(db, "read_interrupt");
		const call = toolCall("read_interrupt", "tool:file.read", { path: "source.txt" });
		const modelCallId = "model_read_interrupt";
		startModelCall(db, { model_call_id: modelCallId, turn_id: owner.turn_id, ...MODEL });
		completeModelCall(db, { model_call_id: modelCallId, responses: [callResponse(call)], stop_reason: "tool_calls" });
		let resolveLate!: (result: ToolResult) => void;
		const handler: ToolHandler = {
			spec: { tool_id: call.tool_id, kind: "file", description: "Stalled read fixture", input_schema: { type: "object" }, annotations: { read_only: true, mutating: false } },
			execute: () => new Promise((resolve) => { resolveLate = resolve; }),
		};
		const service = createToolInvocationService({ registry: createToolRegistry([handler]), persistence: createStorageToolInvocationPersistence({ db }) });
		const cancellation = createToolCancellationController();
		const execution = service.execute({
			tool_id: call.tool_id, input: call.arguments_json, surface: "captain_agent_tool_call", cancellation,
			tool_invocation_id: "tool_read_interrupt", operation_id: "tool_read_interrupt", model_tool_call_id: call.tool_call_id,
			provenance: { session_id: owner.session_id, actor_id: owner.actor_id, conversation_id: owner.conversation_id, turn_id: owner.turn_id, model_call_id: modelCallId },
		});
		const status = () => db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(owner.turn_id);
		await expect.poll(status).toEqual({ status: "waiting_tool" });
		cancellation.abort("interrupted");
		expect((await execution).result.error?.code).toBe("tool_interrupted");
		expect(status()).not.toEqual({ status: "waiting_tool" });
		expect(db.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get("tool_read_interrupt"))
			.toEqual({ operation_status: "crashed", outcome: "interrupted" });
		expect(await service.waitForInvocationsToSettle!({ toolInvocationIds: ["tool_read_interrupt"], timeoutMs: 1 })).toEqual({ pending: [], unavailable: [] });
		resolveLate({ ok: true, summary: "late success must not overwrite the interruption" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const history = readCaptainTurnProducedHistory(db, owner.turn_id, owner.ready_event_seq);
		// An interrupted call is not continued in this Turn and its late success is not published into it. Later requests still show that
		// the call was made and stopped, as a result that says there is none (P11), never the late success.
		const results = history.filter((item) => item.kind === "tool_result");
		expect(results).toHaveLength(1);
		expect(results[0]?.toolResult).toMatchObject({ toolId: "tool:file.read", ok: false });
		expect(results[0]?.toolResult?.modelText).toContain("was stopped, so there is no result");
		expect(JSON.stringify(results)).not.toContain("late success");
		expect(db.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get("tool_read_interrupt"))
			.toEqual({ operation_status: "crashed", outcome: "interrupted" });
	});

	it("delivers an oversized latest file batch intact through Captain continuation and physical reload", async () => {
		let db = await fixtureDb("fresh_batch");
		const calls = Array.from({ length: 7 }, (_, index) => toolCall(`page_${index}`, "tool:file.read", { max_bytes: 50_000, path: `page_${index}.txt` }));
		for (let index = 0; index < calls.length; index++)
			await writeFile(join(db.session.project_root, `page_${index}.txt`), `PAGE_${index}\n${"x".repeat(60_000)}`, "utf8");
		const provider = scriptedAdapter([
			calls.map((toolCall) => ({ kind: "tool_call_completed" as const, tool_call: toolCall })),
			[{ kind: "text_delta", text: "All pages received." }],
		]);
		const context = await captainContext(db, provider.adapter, "batch");
		try {
			expect((await submit(context, "batch", "Inspect all seven pages once.")).body).toMatchObject({ status: "completed" });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const next = required(provider.requests[1]);
		assertNativePairs(next, calls);
		expect(estimateModelRequestInputTokens(next)).toBeLessThanOrEqual(modelRequestInputBudget(next));
		const latest = next.input.filter((item) => item.tool_result);
		expect(latest).toHaveLength(7);
		const batch = db.sqlite.prepare("SELECT DISTINCT source_model_call_id FROM tool_invocations").all() as Array<{ source_model_call_id: string }>;
		expect(batch).toHaveLength(1);
		const batchId = required(batch[0]).source_model_call_id;
		// Gateway materialization intentionally strips in-memory projection hints.
		expect(latest.map(contextToolResultBatch)).toEqual(Array(7).fill(undefined));
		for (const item of latest) expect(item.tool_result?.structured).toMatchObject({ model_projection: { omitted: true }, continuation: { expected_sha256: expect.any(String) } });
		db = await reopenTempSessionDb(db);
		const turn = db.sqlite.prepare("SELECT turn_id,ready_event_seq FROM turns ORDER BY created_at DESC LIMIT 1").get() as { turn_id: string; ready_event_seq: number };
		const history = readCaptainTurnProducedHistory(db, turn.turn_id, turn.ready_event_seq);
		const restored = buildCaptainModelRequest({ model: MODEL }, {
			sessionId: db.session.session_id, projectRoot: db.session.project_root, messageText: "Inspect all seven pages once.",
			continuationHistory: history, tools: [], requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain", turnId: turn.turn_id },
		});
		const compacted = fitModelRequestToBudget(restored);
		assertNativePairs(compacted, calls);
		expect(compacted.input.filter((item) => item.tool_result).map(contextToolResultBatch)).toEqual(Array(7).fill(batchId));
		expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM tool_invocations").get()).toEqual({ total: 7 });
	});

	it("carries eight real File results through continuation and reload exactly once, including failure", async () => {
		let db = await fixtureDb("route");
		const calls = Array.from({ length: 8 }, (_, index) =>
			toolCall(`read_${index}`, "tool:file.read", {
				path: `observation_${index}.txt`,
			}),
		);
		for (let index = 0; index < 8; index += 1) {
			if (index !== 3)
				await writeFile(
					join(db.session.project_root, `observation_${index}.txt`),
					`ORIGINAL_RESULT_${index}`,
					"utf8",
				);
		}
		const first = scriptedAdapter([
			[
				{ kind: "text_delta", text: "READING_ORIGINAL_FILES" },
				...calls.map((toolCall) => ({
					kind: "tool_call_completed" as const,
					tool_call: toolCall,
				})),
			],
			[{ kind: "text_delta", text: "OBSERVATIONS_RECORDED" }],
		]);
		const context = await captainContext(db, first.adapter, "first");
		try {
			expect(
				(await submit(context, "read", "Read the eight files once.")).body,
			).toMatchObject({ status: "completed" });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(first.requests).toHaveLength(2);
		const continuation = required(first.requests[1]);
		expect(
			continuation.input.filter(
				(item) => item.text === "READING_ORIGINAL_FILES",
			),
		).toHaveLength(1);
		const continuationResults = continuation.input.filter(
			(item) => item.kind === "tool_result",
		);
		expect(
			continuationResults.map((item) => item.tool_result?.toolCallId),
		).toEqual(calls.map((call) => call.tool_call_id));
		expect(continuationResults.map((item) => item.tool_result?.ok)).toEqual([
			true,
			true,
			true,
			false,
			true,
			true,
			true,
			true,
		]);
		assertNativePairs(continuation, calls);
		const beforeToolCount = db.sqlite
			.prepare("SELECT COUNT(*) AS total FROM tool_invocations")
			.get();
		expect(beforeToolCount).toEqual({ total: 8 });
		await writeFile(
			join(db.session.project_root, "observation_0.txt"),
			"CHANGED_AFTER_READ",
			"utf8",
		);
		db = await reopenTempSessionDb(db);
		const second = scriptedAdapter([
			[{ kind: "text_delta", text: "RECALL_COMPLETE" }],
		]);
		// Removing this handler changes the available catalog; prior observations
		// remain conversation facts even though this tool cannot now be selected.
		const reopened = await captainContext(db, second.adapter, "reopened", false);
		try {
			expect(
				(await submit(reopened, "recall", "Recall the earlier observations."))
					.body,
			).toMatchObject({ status: "completed" });
		} finally {
			await reopened.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const next = required(second.requests[0]);
		expect(next.tools?.some((tool) => tool.id === "tool:file.read")).toBe(
			false,
		);
		expect(
			next.input
				.filter((item) => item.kind === "tool_result")
				.map((item) => item.tool_result),
		).toEqual(continuationResults.map((item) => item.tool_result));
		assertNativePairs(next, calls);
		const wire = openAiInputPayloads(next.input).filter(isRecord);
		const outputs = wire.filter((item) => item.type === "function_call_output");
		for (const index of [0, 1, 2, 4, 5, 6, 7]) {
			expect(
				JSON.stringify(outputs).split(`ORIGINAL_RESULT_${index}`).length - 1,
			).toBe(1);
		}
		expect(JSON.stringify(wire)).not.toContain("CHANGED_AFTER_READ");
		expect(
			wire.filter((item) => item.content === "Read the eight files once."),
		).toHaveLength(1);
		const observedOrder = wire.flatMap((item) =>
			item.type === "function_call"
				? [item.call_id]
				: typeof item.content === "string" &&
						[
							"Read the eight files once.",
							"READING_ORIGINAL_FILES",
							"OBSERVATIONS_RECORDED",
							"Recall the earlier observations.",
						].includes(item.content)
					? [item.content]
					: [],
		);
		expect(observedOrder).toEqual([
			"Read the eight files once.",
			"READING_ORIGINAL_FILES",
			...calls.map((call) => call.provider_metadata?.provider_call_id),
			"OBSERVATIONS_RECORDED",
			"Recall the earlier observations.",
		]);
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS total FROM tool_invocations").get(),
		).toEqual(beforeToolCount);
	});

	it("retains complete results beyond six observations and 24 earlier Turns", async () => {
		const db = await fixtureDb("full");
		const prior = newTurn(db, "large");
		const expected: ToolResult[] = [];
		for (let index = 0; index < 10; index += 1) {
			const result = {
				ok: true,
				summary: `RESULT_${index}`,
				modelText: `LONG_RESULT_${index} ${"😀".repeat(8_000)} END_${index}`,
				structured: { index, extra: `STRUCTURED_${index}` },
				contentRefs: [`artifact_reference_${index}`],
			};
			expected.push(result);
			await observation(db, prior, `large_${index}`, result);
		}
		terminalizeTurn(db, { turn_id: prior.turn_id, status: "completed" });
		for (let index = 0; index < 25; index += 1) {
			const quiet = newTurn(db, `quiet_${index}`);
			terminalizeTurn(db, { turn_id: quiet.turn_id, status: "completed" });
		}
		const current = newTurn(db, "after_quiet");
		const history = readCaptainCausalHistory(
			db,
			current.conversation_id,
			current.turn_id,
		);
		const results = history.filter((item) => item.kind === "tool_result");
		expect(results).toHaveLength(10);
		for (const [index, item] of results.entries()) {
			expect(item.toolResult).toMatchObject({
				...expected[index],
				toolCallId: `call_large_${index}`,
				toolId: OBSERVATION,
				toolArguments: { target: `large_${index}.txt` },
			});
			expect(item.toolResult?.modelText?.isWellFormed()).toBe(true);
			expect(item.toolResult?.modelText).not.toContain("[truncated]");
		}
		expect(history.filter((item) => item.role === "user")).toHaveLength(26);
	});

	it("retains facts from started terminal Turns and excludes unapplied, queued, current, future and foreign history", async () => {
		const db = await fixtureDb("boundaries");
		for (const status of [
			"completed",
			"failed",
			"cancelled",
			"interrupted",
		] as const) {
			const turn = newTurn(db, status);
			await observation(db, turn, status, {
				ok: status === "completed",
				summary: `ACTUAL_${status}`,
				modelText: `OBSERVED_${status}`,
			});
			terminalizeTurn(db, { turn_id: turn.turn_id, status });
		}
		const owner = ensureCaptainActorConversation(db);
		db.transaction((tx) =>
			appendAcceptedItemInTx(tx, {
				conversation_id: owner.conversation_id,
				item_kind: "user_input",
				text_body: "UNAPPLIED_INPUT",
			}),
		);
		const queued = newTurn(
			db,
			"QUEUED_INPUT_CANCELLED_BEFORE_START",
			owner,
			false,
		);
		expect(
			JSON.stringify(
				readCaptainCausalHistory(db, queued.conversation_id, queued.turn_id),
			),
		).not.toContain("QUEUED_INPUT");
		// One Actor cannot own two active Turns. Cancel this queued Turn through
		// the normalized owner before admitting the later running Turn.
		terminalizeTurn(db, { turn_id: queued.turn_id, status: "cancelled" });
		const otherOwner = createActorConversation(db, {
			actor_id: "actor_other",
			actor_kind: "ordinary",
			parent_actor_id: owner.actor_id,
			conversation_id: "conversation_other",
		});
		const other = newTurn(db, "OTHER_CONVERSATION", otherOwner);
		await observation(db, other, "other", {
			ok: true,
			summary: "OTHER_OBSERVATION",
		});
		terminalizeTurn(db, { turn_id: other.turn_id, status: "completed" });
		const current = newTurn(db, "CURRENT_INPUT");
		await observation(db, current, "current", {
			ok: true,
			summary: "CURRENT_OBSERVATION",
		});
		const read = () =>
			readCaptainCausalHistory(db, current.conversation_id, current.turn_id);
		const first = read();
		expect(
			first
				.filter((item) => item.kind === "tool_result")
				.map((item) => [item.toolResult?.summary, item.toolResult?.ok]),
		).toEqual([
			["ACTUAL_completed", true],
			["ACTUAL_failed", false],
			["ACTUAL_cancelled", false],
			["ACTUAL_interrupted", false],
		]);
		for (const omitted of [
			"UNAPPLIED_INPUT",
			"QUEUED_INPUT",
			"CANCELLED_BEFORE_START",
			"OTHER_CONVERSATION",
			"OTHER_OBSERVATION",
			"CURRENT_INPUT",
			"CURRENT_OBSERVATION",
		])
			expect(JSON.stringify(first)).not.toContain(omitted);
		terminalizeTurn(db, { turn_id: current.turn_id, status: "completed" });
		const future = newTurn(db, "FUTURE_INPUT");
		await observation(db, future, "future", {
			ok: true,
			summary: "FUTURE_OBSERVATION",
		});
		terminalizeTurn(db, { turn_id: future.turn_id, status: "completed" });
		expect(read()).toEqual(first);
		expect(
			readCaptainCausalHistory(
				db,
				current.conversation_id,
				current.turn_id,
				new Set(["turn_failed"]),
			).some((item) => item.turnId === "turn_failed"),
		).toBe(false);
		expect(() =>
			readCaptainCausalHistory(db, other.conversation_id, current.turn_id),
		).toThrow("authority is invalid");
		const isolated = await fixtureDb("other_session");
		const isolatedCurrent = newTurn(isolated, "isolated");
		expect(
			readCaptainCausalHistory(
				isolated,
				isolatedCurrent.conversation_id,
				isolatedCurrent.turn_id,
			),
		).toEqual([]);
		expect(() =>
			readCaptainCausalHistory(isolated, current.conversation_id, current.turn_id),
		).toThrow("authority is invalid");
	});

	it("reconstructs current continuation in source call order even when actual results settle in reverse", async () => {
		const db = await fixtureDb("order");
		const turn = newTurn(db, "ordered");
		const calls = [
			toolCall("first", OBSERVATION, { target: "first.txt" }),
			toolCall("second", OBSERVATION, { target: "second.txt" }),
		];
		const modelCallId = "model_ordered";
		startModelCall(db, {
			model_call_id: modelCallId,
			turn_id: turn.turn_id,
			...MODEL,
		});
		completeModelCall(db, {
			model_call_id: modelCallId,
			responses: [
				{ item_kind: "assistant_output", text_body: "BEFORE_PAIR" },
				...calls.map(callResponse),
			],
			stop_reason: "tool_calls",
		});
		await executeObservation(db, turn, modelCallId, required(calls[1]), {
			ok: true,
			summary: "SECOND_RESULT",
		});
		await executeObservation(db, turn, modelCallId, required(calls[0]), {
			ok: true,
			summary: "FIRST_RESULT",
		});
		assistantResponse(db, turn, "after_pair", "AFTER_PAIR");
		const produced = readCaptainTurnProducedHistory(
			db,
			turn.turn_id,
			turn.ready_event_seq,
		);
		expect(
			produced.map((item) => item.toolResult?.summary ?? item.text),
		).toEqual(["BEFORE_PAIR", "FIRST_RESULT", "SECOND_RESULT", "AFTER_PAIR"]);
		const resultOrdinals = produced
			.filter((item) => item.kind === "tool_result")
			.map((item) => item.itemOrdinal);
		expect(required(resultOrdinals[0])).toBeGreaterThan(
			required(resultOrdinals[1]),
		);
		expect(
			readCaptainCausalHistory(db, turn.conversation_id, turn.turn_id),
		).toEqual([]);
		const request = buildCaptainModelRequest(
			{ model: MODEL },
			{
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				messageText: "Current request",
				continuationHistory: produced,
				tools: [],
				requestedBy: {
					actorId: turn.actor_id,
					conversationId: turn.conversation_id,
					turnId: turn.turn_id,
				},
			},
		);
		assertNativePairs(request, calls);
		expect(
			request.input.filter((item) => item.text === "BEFORE_PAIR"),
		).toHaveLength(1);
		expect(
			request.input.filter((item) => item.text === "AFTER_PAIR"),
		).toHaveLength(1);
	});

	it("summarises full call/result facts and starts later requests from the checkpoint without its response", async () => {
		const db = await fixtureDb("compaction");
		const prior = newTurn(db, "to_compact");
		await observation(db, prior, "compact", {
			ok: false,
			summary: "CHECK_FAILED",
			modelText: "COMPLETE_FAILURE_DETAIL",
			structured: { observed: "EXTRA_STRUCTURED_FACT" },
		});
		terminalizeTurn(db, { turn_id: prior.turn_id, status: "failed" });
		const current = newTurn(db, "compactor");
		assistantResponse(db, current, "early", "EARLIER_IN_THIS_TURN");
		const requestedBy = { actorId: current.actor_id, conversationId: current.conversation_id, turnId: current.turn_id };
		const source = readCaptainCausalHistory(db, current.conversation_id, current.turn_id);
		const continuation = readCaptainTurnProducedHistory(db, current.turn_id, current.ready_event_seq);
		const request = buildCaptainModelRequest({ model: MODEL }, {
			sessionId: db.session.session_id, projectRoot: db.session.project_root, messageText: "Fixture compactor",
			history: source, continuationHistory: continuation, tools: [], requestedBy,
		});
		// The summariser reads the full results the normal request carries.
		const compaction = buildContextCompactionRequestFrom(request);
		expect(compaction.input.filter((item) => item.kind === "tool_result")).toHaveLength(1);
		expect(JSON.stringify(compaction.input)).toContain("COMPLETE_FAILURE_DETAIL");
		expect(JSON.stringify(compaction.input)).toContain("EXTRA_STRUCTURED_FACT");
		assertNativePairs(compaction, [
			toolCall("compact", OBSERVATION, { target: "compact.txt" }),
		]);
		const modelCallId = assistantResponse(db, current, "captain_context_compaction_1", "CHECKPOINT_BODY");
		publishContextCheckpoint(db, {
			conversation_id: current.conversation_id,
			turn_id: current.turn_id,
			model_call_id: modelCallId,
			checkpoint_text: "CHECKPOINT_BODY",
			source_item_ids: [...source, ...continuation].map((item) => item.itemId),
		});
		assistantResponse(db, current, "after_compaction", "NORMAL_POST_COMPACTION_REPLY");
		// The compaction response is never an ordinary reply.
		const produced = readCaptainTurnProducedHistory(db, current.turn_id, current.ready_event_seq);
		expect(produced.map((item) => item.text)).toEqual(["EARLIER_IN_THIS_TURN", "NORMAL_POST_COMPACTION_REPLY"]);
		// Within the compacting Turn: earlier Turns become the checkpoint, and its own summarised work is cut too.
		const within = readCaptainCausalHistory(db, current.conversation_id, current.turn_id);
		expect(within.map((item) => item.kind)).toEqual(["context_checkpoint"]);
		expect(within[0]?.text).toContain("CHECKPOINT_BODY");
		expect(cutCaptainContinuationHistory(db, current.conversation_id, current.turn_id, produced).map((item) => item.text))
			.toEqual(["NORMAL_POST_COMPACTION_REPLY"]);
		terminalizeTurn(db, { turn_id: current.turn_id, status: "completed" });
		// A later Turn: the checkpoint stands for the earlier Turn and the compacting Turn's summarised work; that Turn's
		// own message stays verbatim (it was its current message, so the request prefix is unchanged), and so does what came after.
		const next = newTurn(db, "after_compaction");
		const history = readCaptainCausalHistory(db, next.conversation_id, next.turn_id);
		expect(history.map((item) => item.kind)).toEqual(["context_checkpoint", "message", "message"]);
		expect(history.slice(1).map((item) => item.text)).toEqual(["Fixture compactor", "NORMAL_POST_COMPACTION_REPLY"]);
		expect(JSON.stringify(history)).not.toContain("COMPLETE_FAILURE_DETAIL");
		expect(JSON.stringify(history)).not.toContain("EARLIER_IN_THIS_TURN");
	});

	it("keeps a queued message whose Turn ran after the checkpoint even though it was accepted earlier", async () => {
		const db = await fixtureDb("queued_after_checkpoint");
		const first = newTurn(db, "first");
		// Accepted while the first Turn runs, so its Item sits before the first Turn's output.
		const queued = newTurn(db, "queued", ensureCaptainActorConversation(db), false);
		assistantResponse(db, first, "first_reply", "FIRST_REPLY");
		const modelCallId = assistantResponse(db, first, "captain_context_compaction_1", "SUMMARY");
		publishContextCheckpoint(db, {
			conversation_id: first.conversation_id,
			turn_id: first.turn_id,
			model_call_id: modelCallId,
			checkpoint_text: "SUMMARY",
			source_item_ids: readCaptainTurnProducedHistory(db, first.turn_id, first.ready_event_seq).map((item) => item.itemId),
		});
		terminalizeTurn(db, { turn_id: first.turn_id, status: "completed" });
		startTurn(db, queued.turn_id);
		assistantResponse(db, queued, "queued_reply", "QUEUED_REPLY");
		terminalizeTurn(db, { turn_id: queued.turn_id, status: "completed" });
		const next = newTurn(db, "next");
		const history = readCaptainCausalHistory(db, next.conversation_id, next.turn_id);
		expect(history.map((item) => item.text)).toEqual([expect.stringContaining("SUMMARY"), "Fixture first", "Fixture queued", "QUEUED_REPLY"]);
	});
});

async function fixtureDb(suffix: string) {
	const db = await openTempSessionDb(`session_captain_tool_history_${suffix}`);
	console.info(
		`Captain history fixture PID=${process.pid} DB=${db.session.db_path}`,
	);
	return db;
}

function newTurn(
	db: SessionDbHandle,
	suffix: string,
	owner: {
		actor_id: string;
		conversation_id: string;
	} = ensureCaptainActorConversation(db),
	started = true,
) {
	const created = db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: `Fixture ${suffix}`,
		});
		return createTurnInTx(tx, {
			turn_id: `turn_${suffix}`,
			conversation_id: owner.conversation_id,
			input_item_id: input.item_id,
			actor_id: owner.actor_id,
		});
	});
	if (started) startTurn(db, created.turn_id);
	return {
		session_id: db.session.session_id,
		actor_id: owner.actor_id,
		conversation_id: owner.conversation_id,
		...created,
	};
}

function toolCall(
	suffix: string,
	toolId: string,
	args: JsonObject,
): ModelToolCall {
	return {
		tool_call_id: `call_${suffix}`,
		tool_id: toolId,
		arguments_json: args,
		provider_metadata: {
			provider_call_id: `native_${suffix}`,
			provider_item_id: `item_${suffix}`,
			provider_tool_name: "observation",
			provider_response_id: `response_${suffix}`,
		},
	};
}

function callResponse(call: ModelToolCall) {
	return {
		item_kind: "tool_call" as const,
		json_body: {
			model_tool_call_id: call.tool_call_id,
			tool_id: call.tool_id,
			arguments_json: call.arguments_json,
			provider_metadata: call.provider_metadata ?? {},
		},
	};
}

async function observation(
	db: SessionDbHandle,
	owner: ReturnType<typeof newTurn>,
	suffix: string,
	result: ToolResult,
) {
	const modelCallId = `model_${suffix}`;
	const call = toolCall(suffix, OBSERVATION, { target: `${suffix}.txt` });
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turn_id,
		...MODEL,
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [callResponse(call)],
		stop_reason: "tool_calls",
	});
	await executeObservation(db, owner, modelCallId, call, result);
}

async function executeObservation(
	db: SessionDbHandle,
	owner: ReturnType<typeof newTurn>,
	modelCallId: string,
	call: ModelToolCall,
	result: ToolResult,
) {
	const handler: ToolHandler = {
		spec: {
			tool_id: call.tool_id,
			display_name: "Observation",
			description: "Fixture observation",
			input_schema: { type: "object" },
			kind: "builtin",
			spec_hash: "captain-history-fixture",
			source: { component: "tools" },
		},
		execute: () => {
			for (const artifactId of result.contentRefs ?? []) {
				publishArtifact(db, {
					artifact_id: artifactId,
					artifact_kind: "observation",
					mime: "text/plain",
					bytes: new TextEncoder().encode(`Evidence for ${call.tool_call_id}`),
					links: [
						{
							operation_id: `tool_${call.tool_call_id}`,
							role: "output",
							ordinal: 0,
						},
					],
				});
			}
			return result;
		},
	};
	const service = createToolInvocationService({
		registry: createToolRegistry([handler]),
		persistence: createStorageToolInvocationPersistence({ db }),
	});
	await service.execute({
		tool_id: call.tool_id,
		input: call.arguments_json,
		surface:
			owner.actor_id === "actor_captain"
				? "captain_agent_tool_call"
				: "ai_node_tool_call",
		tool_invocation_id: `tool_${call.tool_call_id}`,
		operation_id: `tool_${call.tool_call_id}`,
		model_tool_call_id: call.tool_call_id,
		provenance: {
			session_id: owner.session_id,
			actor_id: owner.actor_id,
			conversation_id: owner.conversation_id,
			turn_id: owner.turn_id,
			model_call_id: modelCallId,
		},
	});
	startTurn(db, owner.turn_id);
}

function assistantResponse(
	db: SessionDbHandle,
	turn: ReturnType<typeof newTurn>,
	suffix: string,
	text: string,
) {
	const modelCallId = `model_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turn.turn_id,
		...MODEL,
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [{ item_kind: "assistant_output", text_body: text }],
		stop_reason: "stop",
	});
	return modelCallId;
}

function scriptedAdapter(scripts: FakeProviderEvent[][]) {
	const requests: ModelRequest[] = [];
	const fake = new FakeProviderAdapter();
	const adapter: ModelProviderAdapter = {
		id: "fake",
		capabilities: (model) => fake.capabilities(model),
		async *stream(input) {
			requests.push(input.request);
			const events = required(scripts[requests.length - 1]);
			yield* new FakeProviderAdapter({
				scripts: [{ script_id: "captain-history", events }],
			}).stream(input);
		},
	};
	return { adapter, requests };
}

async function captainContext(
	db: SessionDbHandle,
	adapter: ModelProviderAdapter,
	suffix: string,
	fileTools = true,
) {
	await ensureCaptainSessionFacts(db, undefined, () => new Date().toISOString());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-history-${suffix}`),
		model: MODEL,
		graphGeneratorModel: MODEL,
		modelAdapters: [adapter],
		shellRuntime: "disabled",
		captainContextCompactionThresholdTokens: 1_000_000,
		extraHandlers: fileTools
			? createFileSystemToolHandlers({ defaultCwd: db.session.project_root })
			: [],
	});
}

function submit(
	context: Awaited<ReturnType<typeof captainContext>>,
	suffix: string,
	message: string,
) {
	return postCaptainUserMessageRoute(
		context,
		{ sessionId: context.sessionId },
		{
			client_command_id: `captain_history_${suffix}`,
			payload: {
				message_text: message,
				conversation_id: "conversation_captain",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		},
	);
}

function assertNativePairs(request: ModelRequest, calls: ModelToolCall[]) {
	const wire = openAiInputPayloads(request.input).filter(isRecord);
	const pairs = wire.filter(
		(item) =>
			item.type === "function_call" || item.type === "function_call_output",
	);
	const expected = calls.flatMap((call) => [
		{
			type: "function_call",
			id: call.provider_metadata?.provider_item_id,
			call_id: call.provider_metadata?.provider_call_id,
			name: call.provider_metadata?.provider_tool_name,
			arguments: JSON.stringify(call.arguments_json),
		},
		expect.objectContaining({
			type: "function_call_output",
			call_id: call.provider_metadata?.provider_call_id,
		}),
	]);
	expect(pairs).toEqual(expected);
	const anthropic = anthropicInputPayloads(request.input)
		.messages.flatMap((message) =>
			Array.isArray(message.content) ? message.content : [],
		)
		.filter(isRecord);
	const uses = anthropic.filter((item) => item.type === "tool_use");
	const results = anthropic.filter((item) => item.type === "tool_result");
	expect(uses.map((item) => [item.id, item.name, item.input])).toEqual(
		calls.map((call) => [
			call.provider_metadata?.provider_call_id,
			call.provider_metadata?.provider_tool_name,
			call.arguments_json,
		]),
	);
	expect(results.map((item) => item.tool_use_id)).toEqual(
		calls.map((call) => call.provider_metadata?.provider_call_id),
	);
	const snapshots = request.input.filter((item) => item.kind === "tool_result");
	expect(results.map((item) => item.is_error ?? false)).toEqual(
		snapshots.map((item) => !item.tool_result?.ok),
	);
}

function isRecord(value: JsonValue): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function required<T>(value: T | undefined): T {
	if (value === undefined)
		throw new Error("Missing Captain history fixture value");
	return value;
}
