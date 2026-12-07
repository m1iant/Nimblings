import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
} from "../../../../../server";
import {
	admitCaptainUserMessageCommand,
	startCaptainPromptExecution,
} from "../../../../../server/captain/captainQueueAuthority";
import { readCaptainCausalHistory } from "../../../../../server/captain/captainCausalHistory";
import { buildCaptainModelRequest } from "../../../../../turnLoop";
import {
	type ModelProviderAdapter,
	type ModelRequest,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";
import {
	completeModelCall,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	interruptSettledTurnForRecovery,
	publishContextCheckpoint,
	type SessionDbHandle,
	startModelCall,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	createFileSystemToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const MODEL = { provider_id: "fake", model_id: "captain-retry-history" };

describe("Captain retry history identity", () => {
	it.each([
		{ marker: true, retry: false },
		{ marker: false, retry: false },
		{ marker: false, retry: true },
	])(
		"resumes after a compaction call with checkpoint stored=$marker retry=$retry",
		async ({ marker, retry }) => {
			let db = await openTempSessionDb("captain_checkpoint_reload");
			console.info(
				`Captain checkpoint fixture PID=${process.pid} DB=${db.session.db_path}`,
			);
			await ensureCaptainSessionFacts(db, undefined, () =>
				new Date().toISOString(),
			);
			const prior = newTurn(db, "prior", "EARLIER_ASSIGNMENT");
			answer(db, prior.turn_id, "prior", "EARLIER_ANSWER");
			terminalizeTurn(db, { turn_id: prior.turn_id, status: "completed" });
			const owner = ensureCaptainActorConversation(db);
			const config = {
				db,
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
			};
			const admission = admitCaptainUserMessageCommand(config, {
				clientCommandId: "checkpoint_current_command",
				messageText: "ACTUAL_CURRENT_ASSIGNMENT",
				conversationId: owner.conversation_id,
				requestedBy: {
					actorId: owner.actor_id,
					conversationId: owner.conversation_id,
				},
			});
			if (admission.kind !== "accepted")
				throw new Error("Fixture Captain command was not accepted");
			startCaptainPromptExecution(config, {
				messageInput: admission.input,
				persisted: admission.persisted,
			});
			const turnId = admission.input.turnId;
			const sourceHistory = readCaptainCausalHistory(
				db,
				owner.conversation_id,
				turnId,
			);
			const compactionSuffix =
				"call_for_captain_checkpoint_current_command_context_compaction_1";
			if (retry) {
				startModelCall(db, {
					model_call_id: `model_${compactionSuffix}`,
					turn_id: turnId,
					...MODEL,
				});
				completeModelCall(db, {
					model_call_id: `model_${compactionSuffix}`,
					outcome: "failure",
				});
			}
			const modelCallId = answer(
				db,
				turnId,
				retry ? `${compactionSuffix}.retry_2` : compactionSuffix,
				"PRIOR_HISTORY_CHECKPOINT",
			);
			if (marker)
				publishContextCheckpoint(db, {
					conversation_id: owner.conversation_id,
					turn_id: turnId,
					model_call_id: modelCallId,
					checkpoint_text: "PRIOR_HISTORY_CHECKPOINT",
					source_item_ids: sourceHistory.map((item) => item.itemId),
				});
			db = await reopenTempSessionDb(db);
			const requests: ModelRequest[] = [];
			const fake = new FakeProviderAdapter();
			const adapter: ModelProviderAdapter = {
				id: "fake",
				capabilities: (model) => fake.capabilities(model),
				async *stream(input) {
					requests.push(input.request);
					yield* new FakeProviderAdapter({
						scripts: [
							{
								script_id: "recovered-current",
								events: [{ kind: "text_delta", text: input.request.tool_choice === "none" ? "RECOMPACTED_CHECKPOINT" : "ACTUAL_CURRENT_ANSWER" }],
							},
						],
					}).stream(input);
				},
			};
			const context =
				await createProviderBackedCaptainGraphGeneratorAppServerContext({
					sessionId: db.session.session_id,
					projectRoot: db.session.project_root,
					db,
					model: MODEL,
					graphGeneratorModel: MODEL,
					modelAdapters: [adapter],
					shellRuntime: "disabled",
					captainContextCompactionThresholdTokens: 1,
				});
			try {
				expect(
					await context.captainInteractionService?.recoverTurn?.(turnId),
				).toMatchObject({ kind: "terminal", status: "completed" });
			} finally {
				await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			}
			// A stored checkpoint is used as it is; a compaction whose checkpoint was never stored is made again,
			// and its earlier output is never shown to the model.
			expect(requests.map((request) => request.tool_choice ?? "work")).toEqual(marker ? ["work"] : ["none", "work"]);
			const serialized = JSON.stringify(
				openAiInputPayloads(requests.at(-1)?.input ?? []),
			);
			const checkpoint = marker ? "PRIOR_HISTORY_CHECKPOINT" : "RECOMPACTED_CHECKPOINT";
			expect(serialized.split(checkpoint).length - 1).toBe(1);
			if (!marker) expect(serialized).not.toContain("PRIOR_HISTORY_CHECKPOINT");
			expect(serialized.split("ACTUAL_CURRENT_ASSIGNMENT").length - 1).toBe(1);
			expect(serialized).not.toContain("EARLIER_ASSIGNMENT");
			expect(serialized).not.toContain("EARLIER_ANSWER");
			expect(
				db.sqlite
					.prepare(
						"SELECT COUNT(*) AS count FROM conversation_items WHERE producer_turn_id=? AND item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'",
					)
					.get(turnId),
			).toEqual({ count: 1 });
			expect(
				db.sqlite
					.prepare(
						"SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output' ORDER BY item_ordinal DESC LIMIT 1",
					)
					.get(turnId),
			).toEqual({ text_body: "ACTUAL_CURRENT_ANSWER" });
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		},
	);

	it.each([false, true])(
		"keeps retry results and the retried input once, checkpoint=%s",
		async (compacted) => {
			let db = await openTempSessionDb(`captain_retry_history_${compacted}`);
			console.info(
				`Captain retry fixture PID=${process.pid} DB=${db.session.db_path}`,
			);
			const source = newTurn(db, "source", "ORIGINAL_REQUEST");
			await readFile(db, source.turn_id, "source", "SOURCE_RESULT");
			answer(db, source.turn_id, "source_text", "SOURCE_ASSISTANT");
			startModelCall(db, {
				model_call_id: "lost_model",
				turn_id: source.turn_id,
				...MODEL,
			});
			completeModelCall(db, {
				model_call_id: "lost_model",
				outcome: "unknown",
				operation_status: "crashed",
			});
			interruptSettledTurnForRecovery(db, { turn_id: source.turn_id });

			if (compacted) {
				const compactor = newTurn(db, "compactor", "ANOTHER_REQUEST");
				const sourceHistory = readCaptainCausalHistory(
					db,
					compactor.conversation_id,
					compactor.turn_id,
				);
				expect(
					sourceHistory.filter(
						(item) => item.toolResult?.toolCallId === "call_source",
					),
				).toHaveLength(1);
				const modelCallId = answer(
					db,
					compactor.turn_id,
					"captain_context_compaction_1",
					"CHECKPOINT_WITH_SOURCE_RESULT",
				);
				publishContextCheckpoint(db, {
					conversation_id: compactor.conversation_id,
					turn_id: compactor.turn_id,
					model_call_id: modelCallId,
					checkpoint_text: "CHECKPOINT_WITH_SOURCE_RESULT",
					source_item_ids: sourceHistory.map((item) => item.itemId),
				});
				answer(db, compactor.turn_id, "compactor_answer", "COMPACTOR_ANSWER");
				terminalizeTurn(db, {
					turn_id: compactor.turn_id,
					status: "completed",
				});
			}
			const owner = ensureCaptainActorConversation(db);
			expect(
				submitCommand(db, {
					client_command_id: "retry_command",
					command_type: "turn.retry_interrupted",
					conversation_id: owner.conversation_id,
					turn_id: source.turn_id,
					server_ids: { command_id: "retry_command", turn_id: "retry" },
				}),
			).toMatchObject({
				kind: "accepted",
				command: { status: "applied", applied_turn_id: "retry" },
			});
			startTurn(db, "retry");
			await readFile(db, "retry", "retry", "RETRY_RESULT");
			answer(db, "retry", "retry_text", "RETRY_ASSISTANT");
			terminalizeTurn(db, { turn_id: "retry", status: "completed" });
			db = await reopenTempSessionDb(db);
			const next = newTurn(db, "next", "CURRENT_REQUEST");
			const history = readCaptainCausalHistory(
				db,
				next.conversation_id,
				next.turn_id,
			);
			const request = buildCaptainModelRequest(
				{ model: MODEL },
				{
					sessionId: db.session.session_id,
					projectRoot: db.session.project_root,
					messageText: "CURRENT_REQUEST",
					messageItemId: next.input_item_id,
					history,
					tools: [],
					requestedBy: {
						actorId: next.actor_id,
						conversationId: next.conversation_id,
						turnId: next.turn_id,
					},
				},
			);
			const wire = openAiInputPayloads(request.input);
			const serialized = JSON.stringify(wire);
			const count = (text: string) => serialized.split(text).length - 1;
			// The retry ran the message again after the checkpoint, so it stays beside the retry's work, in the
			// order the retry saw it: after the Turn that made the checkpoint, before the retry's own results.
			expect(count("ORIGINAL_REQUEST")).toBe(1);
			if (compacted) {
				const at = (text: string) => serialized.indexOf(text);
				expect(at("CHECKPOINT_WITH_SOURCE_RESULT")).toBeLessThan(at("ANOTHER_REQUEST"));
				expect(at("ANOTHER_REQUEST")).toBeLessThan(at("COMPACTOR_ANSWER"));
				expect(at("COMPACTOR_ANSWER")).toBeLessThan(at("ORIGINAL_REQUEST"));
				expect(at("ORIGINAL_REQUEST")).toBeLessThan(at("RETRY_RESULT"));
				expect(at("RETRY_RESULT")).toBeLessThan(at("RETRY_ASSISTANT"));
			}
			expect(count("SOURCE_ASSISTANT")).toBe(compacted ? 0 : 1);
			expect(count("SOURCE_RESULT")).toBe(1);
			expect(count("RETRY_RESULT")).toBe(1);
			expect(count("RETRY_ASSISTANT")).toBe(1);
			expect(count("CURRENT_REQUEST")).toBe(1);
			expect(count("CHECKPOINT_WITH_SOURCE_RESULT")).toBe(compacted ? 1 : 0);
			const historicalToolIds = history.flatMap((item) =>
				item.toolResult ? [item.toolResult.toolCallId] : [],
			);
			expect(historicalToolIds).toEqual(
				compacted ? ["call_retry"] : ["call_source", "call_retry"],
			);
			const turns = db.sqlite
				.prepare(
					"SELECT turn_id,input_item_id FROM turns WHERE turn_id IN ('source','retry') ORDER BY turn_ordinal",
				)
				.all() as Array<{ turn_id: string; input_item_id: string }>;
			expect(turns).toHaveLength(2);
			expect(turns[0]?.input_item_id).toBe(turns[1]?.input_item_id);
			expect(
				db.sqlite
					.prepare("SELECT COUNT(*) AS count FROM tool_invocations")
					.get(),
			).toEqual({ count: 2 });
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		},
	);

	it("keeps the message of a retry that made a checkpoint, until a later Turn's checkpoint covers it", async () => {
		const db = await openTempSessionDb("captain_retry_checkpoint_message");
		const earlier = newTurn(db, "earlier", "EARLIER_ASSIGNMENT");
		answer(db, earlier.turn_id, "earlier", "EARLIER_ANSWER");
		terminalizeTurn(db, { turn_id: earlier.turn_id, status: "completed" });
		const source = newTurn(db, "source", "ORIGINAL_REQUEST");
		startModelCall(db, { model_call_id: "lost_source_model", turn_id: source.turn_id, ...MODEL });
		completeModelCall(db, { model_call_id: "lost_source_model", outcome: "unknown", operation_status: "crashed" });
		interruptSettledTurnForRecovery(db, { turn_id: source.turn_id });
		const owner = ensureCaptainActorConversation(db);
		expect(submitCommand(db, {
			client_command_id: "retry_checkpoint_command",
			command_type: "turn.retry_interrupted",
			conversation_id: owner.conversation_id,
			turn_id: source.turn_id,
			server_ids: { command_id: "retry_checkpoint_command", turn_id: "retry" },
		})).toMatchObject({ kind: "accepted" });
		startTurn(db, "retry");
		// The retry runs the same message and summarises the earlier Turn before its reply.
		const summarised = readCaptainCausalHistory(db, owner.conversation_id, "retry", new Set([source.turn_id]));
		const retryCompaction = answer(db, "retry", "retry_context_compaction_1", "RETRY_CHECKPOINT");
		publishContextCheckpoint(db, { conversation_id: owner.conversation_id, turn_id: "retry", model_call_id: retryCompaction,
			checkpoint_text: "RETRY_CHECKPOINT", source_item_ids: [...summarised.map((item) => item.itemId), source.input_item_id] });
		answer(db, "retry", "retry_reply", "RETRY_FINISHED");
		terminalizeTurn(db, { turn_id: "retry", status: "completed" });
		const next = newTurn(db, "next", "NEXT_REQUEST");
		const texts = (turnId: string) => readCaptainCausalHistory(db, owner.conversation_id, turnId).map((item) => item.text);
		// The shared message belongs to the retry that made the checkpoint, so it stays, once.
		expect(texts(next.turn_id)).toEqual([expect.stringContaining("RETRY_CHECKPOINT"), "ORIGINAL_REQUEST", "RETRY_FINISHED"]);
		// A later Turn's checkpoint then stands for it.
		const nextCompaction = answer(db, next.turn_id, "next_context_compaction_1", "NEXT_CHECKPOINT");
		publishContextCheckpoint(db, { conversation_id: owner.conversation_id, turn_id: next.turn_id, model_call_id: nextCompaction,
			checkpoint_text: "NEXT_CHECKPOINT", source_item_ids: readCaptainCausalHistory(db, owner.conversation_id, next.turn_id).map((item) => item.itemId) });
		answer(db, next.turn_id, "next_reply", "NEXT_FINISHED");
		terminalizeTurn(db, { turn_id: next.turn_id, status: "completed" });
		const last = newTurn(db, "last", "LAST_REQUEST");
		expect(texts(last.turn_id)).toEqual([expect.stringContaining("NEXT_CHECKPOINT"), "NEXT_REQUEST", "NEXT_FINISHED"]);
	});
});

function newTurn(db: SessionDbHandle, id: string, text: string) {
	const owner = ensureCaptainActorConversation(db);
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: text,
		});
		return {
			...createTurnInTx(tx, {
				turn_id: id,
				conversation_id: owner.conversation_id,
				actor_id: owner.actor_id,
				input_item_id: item.item_id,
			}),
			input_item_id: item.item_id,
		};
	});
	startTurn(db, turn.turn_id);
	return { ...owner, ...turn };
}

function answer(
	db: SessionDbHandle,
	turnId: string,
	suffix: string,
	text: string,
) {
	const modelCallId = `model_${suffix}`;
	startModelCall(db, { model_call_id: modelCallId, turn_id: turnId, ...MODEL });
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [{ item_kind: "assistant_output", text_body: text }],
		stop_reason: "stop",
	});
	return modelCallId;
}

async function readFile(
	db: SessionDbHandle,
	turnId: string,
	suffix: string,
	text: string,
) {
	const path = `${suffix}.txt`;
	await writeFile(join(db.session.project_root, path), text, "utf8");
	const owner = ensureCaptainActorConversation(db);
	const modelCallId = `read_model_${suffix}`;
	const toolCallId = `call_${suffix}`;
	startModelCall(db, { model_call_id: modelCallId, turn_id: turnId, ...MODEL });
	completeModelCall(db, {
		model_call_id: modelCallId,
		stop_reason: "tool_calls",
		responses: [
			{
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: toolCallId,
					tool_id: "tool:file.read",
					arguments_json: { path },
					provider_metadata: {
						provider_call_id: toolCallId,
						provider_tool_name: "file_read",
					},
				},
			},
		],
	});
	const service = createToolInvocationService({
		registry: createToolRegistry(
			createFileSystemToolHandlers({ defaultCwd: db.session.project_root }),
		),
		persistence: createStorageToolInvocationPersistence({ db }),
	});
	const execution = await service.execute({
		tool_id: "tool:file.read",
		input: { path },
		surface: "captain_agent_tool_call",
		tool_invocation_id: `tool_${suffix}`,
		operation_id: `tool_${suffix}`,
		model_tool_call_id: toolCallId,
		provenance: {
			session_id: db.session.session_id,
			actor_id: owner.actor_id,
			conversation_id: owner.conversation_id,
			turn_id: turnId,
			model_call_id: modelCallId,
		},
	});
	expect(execution.result.ok).toBe(true);
	startTurn(db, turnId);
}
