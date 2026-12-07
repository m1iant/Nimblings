import { describe, expect, it } from "vitest";
import { prepareAINodeModelRequest } from "../../../../../execution/flowRuns/nodes/aiNodeModelHistory";
import {
	generateDurableModel,
	type ModelRequest,
	type ModelProviderAdapter,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	materializeModelResponseSync,
	readModelCallSync,
	readConversationTranscriptPageSync,
	readLatestDurableModelResponse,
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
	sortedJsonByteLength,
	MAX_TOOL_INPUT_BYTES,
} from "../../../../../storage/storagePolicy";
import {
	StorageDebugAdapter,
	storageModelRequest,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("storage public API: normalized ModelCall service", () => {
	it("persists separate commentary and final Items with phase provenance", async () => {
		const db = await openTempSessionDb();
		startStorageModelOwner(db);
		const adapter: ModelProviderAdapter = {
			id: "phase-fixture",
			capabilities: () => ({}),
			async *stream() {
				yield { kind: "text_delta", text: "Checking.", message_id: "msg_progress", message_phase: "commentary" } as const;
				yield { kind: "message_completed", text: "Checking.", message_id: "msg_progress", message_phase: "commentary" } as const;
				yield { kind: "text_delta", text: "Done.", message_id: "msg_final", message_phase: "final_answer" } as const;
				yield { kind: "message_completed", text: "Done.", message_id: "msg_final", message_phase: "final_answer" } as const;
				yield { kind: "completed", response: { status: "completed", assistant_text: "Done." } } as const;
			},
		};
		await generateDurableModel({ request: storageModelRequest(), adapter,
			persistence: createStorageModelCallPersistence({ db }),
			execution: { model_call_id: "model_call_service", operation_id: "model_call_service", session_id: "session_test" } });
		const rows = db.sqlite.prepare(`
			SELECT item.text_body, json_extract(event.payload_json, '$.phase') AS phase
			FROM model_calls call
			JOIN conversation_items first_item ON first_item.item_id=call.response_first_item_id
			JOIN conversation_items last_item ON last_item.item_id=call.response_last_item_id
			JOIN conversation_items item ON item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
			JOIN events event ON event.subject_kind='conversation_item' AND event.subject_id=item.item_id
			 AND event.event_type='conversation_item.published'
			WHERE call.model_call_id='model_call_service' ORDER BY item.item_ordinal
		`).all() as Array<{ text_body: string; phase: string }>;
		expect(rows).toEqual([{ text_body: "Checking.", phase: "commentary" }, { text_body: "Done.", phase: "final_answer" }]);
		expect(materializeModelResponseSync(db, "model_call_service")).toMatchObject({
			assistant_text: "Done.", output_parts: [
				{ kind: "assistant_text", text: "Checking.", message_phase: "commentary" },
				{ kind: "assistant_text", text: "Done.", message_phase: "final_answer" },
			],
		});
		expect(readConversationTranscriptPageSync(db, "conversation_service")?.turns[0]?.produced_items
			.filter((item) => item.item_kind === "assistant_output")
			.map((item) => ({ text: item.text_body, phase: item.message_phase }))).toEqual([
			{ text: "Checking.", phase: "commentary" },
			{ text: "Done.", phase: "final_answer" },
		]);
		expect(readLatestDurableModelResponse(db, "turn_service")?.response).toMatchObject({
			assistant_text: "Done.", output_parts: [
				{ kind: "assistant_text", text: "Checking.", message_phase: "commentary" },
				{ kind: "assistant_text", text: "Done.", message_phase: "final_answer" },
			],
		});
		const nextRequest = prepareAINodeModelRequest(db, "turn_service", storageModelRequest());
		expect(nextRequest.input.filter((item) => item.message_phase).map((item) => ({ text: item.text, phase: item.message_phase })))
			.toEqual([{ text: "Checking.", phase: "commentary" }, { text: "Done.", phase: "final_answer" }]);
	});
	it("runs ModelCall service through storage persistence", async () => {
		const db = await openTempSessionDb();
		startStorageModelOwner(db);
		const response = await generateDurableModel({
			request: storageModelRequest(),
			adapter: new StorageDebugAdapter(),
			persistence: createStorageModelCallPersistence({ db }),
			execution: {
				model_call_id: "model_call_service",
				operation_id: "model_call_service",
				session_id: "session_test",
			},
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Storage response.",
			stop_reason: "stop",
			usage: { input_tokens: 13, output_tokens: 4, total_tokens: 17 },
		});

		const modelCall = readModelCallSync(db, "model_call_service");
		expect(modelCall).toMatchObject({
			model_call_id: "model_call_service",
			operation_id: "model_call_service",
			provider_id: "fake",
			model_id: "deterministic",
			operation_status: "finished",
			outcome: "success",
			stop_reason: "stop",
			usage_json: { total_tokens: 17 },
		});
		const nativeRow = db.sqlite
			.prepare(`
				SELECT response_first_item_id, response_last_item_id
				FROM model_calls WHERE model_call_id = ?
			`)
			.get("model_call_service") as {
			response_first_item_id: string;
			response_last_item_id: string;
		};
		expect(nativeRow.response_first_item_id).toMatch(/^item_/);
		expect(nativeRow.response_last_item_id).toBe(
			nativeRow.response_first_item_id,
		);
		expect(materializeModelResponseSync(db, "model_call_service")).toEqual(
			response,
		);
		expect(
			db.sqlite.prepare("SELECT * FROM operations WHERE operation_id=?").get(
				"model_call_service",
			),
		).toMatchObject({
			operation_kind: "model",
			operation_status: "finished",
			outcome: "success",
		});

	});

	it("round-trips hosted Web-search metadata and preserves rendered citation links", async () => {
		const db = await openTempSessionDb();
		startStorageModelOwner(db);
		const hostedToolCalls = [
			{
				provider_tool_call_id: "ws_storage_1",
				tool_id: "tool:web.search",
				status: "completed",
				action: {
					type: "search",
					query: "storage provenance",
					sources: [{ url: "https://example.com/storage" }],
				},
			},
		];
		const citations = [
			{
				type: "url_citation" as const,
				url: "https://example.com/storage",
				title: "Storage source",
				start_index: 0,
				end_index: 6,
			},
		];
		const response = await generateDurableModel({
			request: storageModelRequest(),
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "hosted_web_storage",
						events: [
							{
								kind: "text_delta",
								text: "[Source](<https://example.com/storage>)",
							},
							{
								kind: "completed",
								response_patch: {
									hosted_tool_calls: hostedToolCalls,
									citations,
								},
							},
						],
					},
				],
			}),
			persistence: createStorageModelCallPersistence({ db }),
			execution: {
				model_call_id: "model_call_hosted_web",
				operation_id: "model_call_hosted_web",
				session_id: "session_test",
			},
		});

		expect(response).toMatchObject({
			hosted_tool_calls: hostedToolCalls,
			citations,
		});
		const storedResponse = materializeModelResponseSync(
			db,
			"model_call_hosted_web",
		);
		expect(storedResponse).toMatchObject({
			assistant_text: "[Source](<https://example.com/storage>)",
			hosted_tool_calls: hostedToolCalls,
		});
		expect(storedResponse).not.toHaveProperty("citations");
	});

	it("persists exact-1 MiB model Tool arguments and fails +1 without a stranded call", async () => {
		let db = await openTempSessionDb();
		startStorageModelOwner(db);
		const exactArguments = exactNormalizedToolArguments(MAX_TOOL_INPUT_BYTES);
		const oversizedArguments = exactNormalizedToolArguments(
			MAX_TOOL_INPUT_BYTES + 1,
		);
		expect(sortedJsonByteLength(exactArguments)).toBe(MAX_TOOL_INPUT_BYTES);
		expect(sortedJsonByteLength(oversizedArguments)).toBe(
			MAX_TOOL_INPUT_BYTES + 1,
		);
		const request: ModelRequest = {
			...storageModelRequest(),
			tools: [
				{
					id: "tool:fake.echo",
					display_name: "Echo",
					description: "Echo exact boundary input.",
					kind: "builtin",
					input_schema: {
						type: "object",
						required: ["text"],
						properties: { text: { type: "string" } },
						additionalProperties: false,
					},
				},
			],
		};
		const exactResponse = await generateDurableModel({
			request,
			adapter: boundaryToolAdapter("exact", exactArguments),
			persistence: createStorageModelCallPersistence({ db }),
			execution: {
				model_call_id: "model_call_tool_input_exact",
				operation_id: "model_call_tool_input_exact",
				session_id: "session_test",
			},
		});
		expect(exactResponse.status).toBe("completed");

		const oversizedResponse = await generateDurableModel({
			request,
			adapter: boundaryToolAdapter("oversized", oversizedArguments),
			persistence: createStorageModelCallPersistence({ db }),
			execution: {
				model_call_id: "model_call_tool_input_oversized",
				operation_id: "model_call_tool_input_oversized",
				session_id: "session_test",
			},
		});
		expect(oversizedResponse.status).toBe("failed");
		assertModelToolBoundaryState(db, exactArguments);

		db = await reopenTempSessionDb(db);
		assertModelToolBoundaryState(db, exactArguments);
	});
});

function exactNormalizedToolArguments(bytes: number): { text: string } {
	const emptyBytes = sortedJsonByteLength({ text: "" });
	return { text: "x".repeat(bytes - emptyBytes) };
}

function startStorageModelOwner(db: SessionDbHandle): void {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_service",
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: "item_service_input",
			conversation_id: "conversation_service",
			item_kind: "user_input",
			text_body: "Persist this model call through storage.",
		});
		createTurnInTx(tx, {
			turn_id: "turn_service",
			conversation_id: "conversation_service",
			input_item_id: input.item_id,
			actor_id: "actor_captain",
		});
	});
	startTurn(db, "turn_service");
}

function boundaryToolAdapter(
	label: string,
	argumentsJson: { text: string },
): FakeProviderAdapter {
	return new FakeProviderAdapter({
		scripts: [
			{
				script_id: `boundary_${label}`,
				events: [
					{
						kind: "tool_call_started",
						tool_call_id: `model_tool_call_${label}`,
						tool_id: "tool:fake.echo",
					},
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: `model_tool_call_${label}`,
							tool_id: "tool:fake.echo",
							arguments_json: argumentsJson,
						},
					},
				],
			},
		],
	});
}

function assertModelToolBoundaryState(
	db: SessionDbHandle,
	exactArguments: { text: string },
): void {
	expect(tableCount(db, "model_calls")).toBe(2);
	expect(tableCount(db, "conversation_items")).toBe(2);
	expect(tableCount(db, "tool_invocations")).toBe(0);
	expect(tableCount(db, "artifacts")).toBe(0);
	expect(
		(
			db.sqlite
				.prepare(`
					SELECT COUNT(*) AS count FROM events
					WHERE operation_id IN (
					  'model_call_tool_input_exact',
					  'model_call_tool_input_oversized'
					)
				`)
				.get() as { count: number }
		).count,
		// Each ModelCall now also records the tool_call_received progress phase.
	).toBe(12);
	expect(
		db.sqlite
			.prepare(
				`SELECT call.model_call_id, operation.operation_status,
				        operation.outcome, call.response_first_item_id
				 FROM model_calls call
				 JOIN operations operation ON operation.operation_id=call.model_call_id
				 ORDER BY call.model_call_id`,
			)
			.all(),
	).toEqual([
		{
			model_call_id: "model_call_tool_input_exact",
			operation_status: "finished",
			outcome: "success",
			response_first_item_id: expect.stringMatching(/^item_/),
		},
		{
			model_call_id: "model_call_tool_input_oversized",
			operation_status: "crashed",
			outcome: "failure",
			response_first_item_id: null,
		},
	]);
	const materialized = materializeModelResponseSync(
		db,
		"model_call_tool_input_exact",
	);
	expect(materialized?.tool_calls).toHaveLength(1);
	expect(materialized?.tool_calls?.[0]?.arguments_json).toEqual(exactArguments);
	expect(
		sortedJsonByteLength(
			materialized?.tool_calls?.[0]?.arguments_json ?? null,
		),
	).toBe(MAX_TOOL_INPUT_BYTES);
}

function tableCount(db: SessionDbHandle, table: string): number {
	return (
		db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
			count: number;
		}
	).count;
}
