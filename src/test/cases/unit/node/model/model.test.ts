import { describe, expect, it } from "vitest";
import * as modelResponse from "../../../../../model/response";
import type { ModelResponse } from "../../../../../model";

import {
	resolveDefaultProductModelRuntimeConfig,
	resolveModelRuntimeConfig,
} from "../../../../../config";
import { buildStaticAINodeModelRequest } from "../../../../../modelContext";
import {
	anthropicInputPayloads,
	openAiInputPayloads,
} from "../../../../../model/providers/http/inputItemPayloads";
import {
	HttpModelProviderAdapter,
	RecordedProviderAdapter,
	generateAuxiliaryModelResponse,
	generateDurableModel,
	hashModelRequest,
} from "../../../../../model/index";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import { finalizeModelStream } from "../../../../support/fakes/modelStreamFinalizer";
import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelCallPersistence,
	ModelContentDelta,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelStreamEvent,
} from "../../../../../model/index";

describe("model final text", () => {
	it.each<{ name: string; response: ModelResponse; expected: string | undefined }>([
		{ name: "legacy text keeps its whitespace", response: { status: "completed", assistant_text: " \tAnswer.\r\n" }, expected: " \tAnswer.\r\n" },
		{ name: "missing text", response: { status: "completed" }, expected: undefined },
		{ name: "empty text", response: { status: "completed", assistant_text: "" }, expected: undefined },
		{ name: "whitespace only", response: { status: "completed", assistant_text: " \n\r\t " }, expected: undefined },
		{ name: "unphased aggregate", response: { status: "completed", assistant_text: " Aggregate ", output_parts: [{ kind: "assistant_text", text: "Fallback" }] }, expected: " Aggregate " },
		{ name: "parts without an aggregate", response: { status: "completed", output_parts: [{ kind: "assistant_text", text: " One" }, { kind: "assistant_text", text: " two\n" }] }, expected: " One two\n" },
		{ name: "phases exclude commentary and preserve final order", response: { status: "completed", assistant_text: "Stale aggregate", output_parts: [
			{ kind: "assistant_text", message_phase: "commentary", text: "Private commentary" },
			{ kind: "assistant_text", message_phase: "final_answer", text: " \tFirst" },
			{ kind: "reasoning", text: "Reasoning" },
			{ kind: "assistant_text", text: " second" },
			{ kind: "assistant_text", message_phase: "final_answer", text: " third\n" },
		] }, expected: " \tFirst second third\n" },
		{ name: "commentary cannot become final text", response: { status: "completed", assistant_text: "Commentary aggregate", output_parts: [{ kind: "assistant_text", message_phase: "commentary", text: "Commentary aggregate" }] }, expected: undefined },
		{ name: "blank final cannot use the aggregate", response: { status: "completed", assistant_text: "Stale aggregate", output_parts: [{ kind: "assistant_text", message_phase: "final_answer", text: " \n " }] }, expected: undefined },
	])("$name", ({ response, expected }) => {
		const original = structuredClone(response);
		expect(modelResponse).toHaveProperty("modelFinalText", expect.any(Function));
		expect(modelResponse.modelFinalText(response)).toBe(expected);
		expect(response).toEqual(original);
	});
});

describe("model provider-neutral gateway", () => {
	it("keeps process-local normalization authority out of native provider payloads", () => {
		const item = modelRequest("Keep native prompt text unchanged.").input.find(
			(candidate) => candidate.title === "Role",
		)!;

		const openAi = openAiInputPayloads([item]);
		const anthropic = anthropicInputPayloads([item]);
		expect(JSON.stringify(item)).not.toContain("recording_normalization");
		expect(JSON.stringify({ openAi, anthropic })).not.toContain(
			"recording_normalization",
		);
		expect(openAi).toEqual([
			{
				role: "developer",
				content: `${item.title}\n\n${item.text}`,
			},
		]);
		expect(anthropic.systemItems).toEqual([`${item.title}\n\n${item.text}`]);
	});

	it("generates deterministic fake text responses and forwards ephemeral content deltas", async () => {
		const request = modelRequest("Summarize the plan.");
		const sinkDeltas: ModelContentDelta[] = [];
		const gatewayAdapters = [
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "summary",
						match: { contains_text: "Summarize" },
						events: [
							{ kind: "text_delta", text: "Plan " },
							{ kind: "text_delta", text: "accepted." },
							{
								kind: "usage",
								usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
							},
						],
					},
				],
			}),
		];

		const response = await generateAuxiliaryModelResponse(gatewayAdapters, {
			request,
			execution: { session_id: "session_1", model_call_id: "model_call_1" },
			sink: {
				contentDelta: (delta) => {
					sinkDeltas.push(delta);
				},
			},
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Plan accepted.",
			stop_reason: "stop",
			usage: { total_tokens: 13 },
		});
		expect(
			sinkDeltas.map((delta) => ({
				stream_id: delta.stream_id,
				content_kind: delta.content_kind,
				sequence: delta.sequence,
				text_delta: delta.text_delta,
				text: delta.text,
				model_call_id: delta.model_call_id,
			})),
		).toEqual([
			{
				stream_id: "model:model_call_1:text",
				content_kind: "model_text",
				sequence: 0,
				text_delta: "Plan ",
				text: "Plan ",
				model_call_id: "model_call_1",
			},
			{
				stream_id: "model:model_call_1:text",
				content_kind: "model_text",
				sequence: 1,
				text_delta: "accepted.",
				text: "accepted.",
				model_call_id: "model_call_1",
			},
		]);
		expect(sinkDeltas[0]?.target).toMatchObject({
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "agent",
		});
	});

	it("returns provider-neutral tool calls without executing Nimblings tools", async () => {
		const toolCall = {
			tool_call_id: "call_1",
			tool_id: "tool:ai_node.complete",
			arguments_json: { text: "done" },
		};
		const gatewayAdapters = [
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "tool_call",
						events: [{ kind: "tool_call_completed", tool_call: toolCall }],
					},
				],
			}),
		];

		const response = await generateAuxiliaryModelResponse(gatewayAdapters, {
			request: modelRequest("Complete through a tool."),
		});

		expect(response).toMatchObject({
			status: "completed",
			stop_reason: "tool_calls",
			tool_calls: [toolCall],
		});
		expect(response.output_parts).toEqual([
			{ kind: "tool_call", tool_call: toolCall },
		]);
		expect(JSON.stringify(response)).not.toContain("tool_result");
	});

	it("preserves failed fake-provider terminal behavior", async () => {
		const gatewayAdapters = [
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "failure",
						events: [
							{
								kind: "failed",
								error: {
									code: "provider_rate_limited",
									message: "rate limited",
									retryable: true,
									provider_id: "fake",
									model_id: "deterministic",
								},
							},
						],
					},
				],
			}),
		];

		await expect(
			generateAuxiliaryModelResponse(gatewayAdapters, { request: modelRequest("fail") }),
		).resolves.toMatchObject({
			status: "failed",
			error: { code: "provider_rate_limited", retryable: true },
		});
	});

	it("replays recorded normalized stream events by request hash", async () => {
		const request = modelRequest("Replay this request.");
		const streamEvents: ModelStreamEvent[] = [
			{ kind: "text_delta", text: "Recorded." },
			{
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			},
		];
		const gatewayAdapters = [
			new RecordedProviderAdapter({
				recordings: [
					{
						recording_schema_version: 1,
						recording_id: "recording_1",
						request_match: {
							provider_id: "recorded",
							model_id: "fixture",
							request_hash: hashModelRequest(request),
						},
						normalized_request: request,
						stream_events: streamEvents,
						final_response: {
							status: "completed",
							assistant_text: "Recorded.",
							stop_reason: "stop",
						},
					},
				],
			}),
		];

		const response = await generateAuxiliaryModelResponse(gatewayAdapters, { request });

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Recorded.",
		});
	});

	it("replays recorded normalized stream events by behavioral key", async () => {
		const request: ModelRequest = {
			...modelRequest("Replay the Java graph generator request."),
			recording: {
				request_match_key: "captain.graph_generator.java_http.initial",
			},
		};
		const gatewayAdapters = [
			new RecordedProviderAdapter({
				recordings: [
					{
						recording_schema_version: 1,
						recording_id: "recording_unrelated",
						request_match: {
							provider_id: "recorded",
							model_id: "fixture",
							request_match_key: "captain.graph_generator.other",
						},
						stream_events: [
							{
								kind: "completed",
								response: {
									status: "completed",
									assistant_text: "Wrong recording.",
									stop_reason: "stop",
								},
							},
						],
						final_response: {
							status: "completed",
							assistant_text: "Wrong recording.",
							stop_reason: "stop",
						},
					},
					{
						recording_schema_version: 1,
						recording_id: "recording_java_initial",
						request_match: {
							provider_id: "recorded",
							model_id: "fixture",
							request_match_key: "captain.graph_generator.java_http.initial",
						},
						stream_events: [
							{ kind: "text_delta", text: "Java graph preview." },
							{
								kind: "completed",
								response: { status: "completed", stop_reason: "stop" },
							},
						],
						final_response: {
							status: "completed",
							assistant_text: "Java graph preview.",
							stop_reason: "stop",
						},
					},
				],
			}),
		];

		await expect(generateAuxiliaryModelResponse(gatewayAdapters, { request })).resolves.toMatchObject({
			status: "completed",
			assistant_text: "Java graph preview.",
		});

		const missingKeyRequest: ModelRequest = {
			...request,
			recording: { request_match_key: "captain.graph_generator.missing" },
		};
		await expect(
			generateAuxiliaryModelResponse(gatewayAdapters, { request: missingKeyRequest }),
		).resolves.toMatchObject({
			status: "failed",
			error: { code: "adapter_configuration_error" },
		});
	});

	it("includes recording metadata in exact ModelRequest hashes", () => {
		const request = modelRequest("Replay hash behavior.");
		const keyedRequest: ModelRequest = {
			...request,
			recording: { request_match_key: "captain.graph_generator.java_http.initial" },
		};

		expect(hashModelRequest(keyedRequest)).not.toEqual(
			hashModelRequest(request),
		);
	});

	it("finalizer rejects missing or multiple terminal stream events", async () => {
		await expect(
			finalizeModelStream([{ kind: "text_delta", text: "unterminated" }]),
		).resolves.toMatchObject({
			status: "failed",
			error: { code: "fatal_adapter_error" },
		});

		await expect(
			finalizeModelStream([
				{ kind: "completed", response: { status: "completed" } },
				{ kind: "completed", response: { status: "completed" } },
			]),
		).resolves.toMatchObject({
			status: "failed",
			error: { code: "fatal_adapter_error" },
		});
	});

	it("persists hosted search activity before failure and keeps it out of client tool calls", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const activity = {provider_tool_call_id: "ws_1", tool_id: "tool:web.search" as const, status: "searching", action: {query: "actual query"}};
		const adapter: ModelProviderAdapter = {
			id: "fake", capabilities: new FakeProviderAdapter().capabilities,
			async *stream() {
				yield {kind: "hosted_tool_call", tool_call: activity};
				throw new Error("Connection lost after search began");
			},
		};
		const result = await generateDurableModel({request: modelRequest("Search."), adapter, persistence});
		expect(result).toMatchObject({status: "failed", hosted_tool_calls: [activity]});
		expect(result.tool_calls).toBeUndefined();
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress").map(event => event.event_type)).toEqual(["model.model_call.started", "model.model_call.hosted_activity", "model.model_call.failed"]);
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress")[1]).toMatchObject({payload: {activity}});
	});

	it("distinguishes a provider-public reasoning summary from hidden reasoning", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "test-only-key",
			fetch: async () =>
				new Response(
					[
						'data: {"type":"response.reasoning_text.delta","delta":"hidden chain"}',
						"",
						'data: {"type":"response.reasoning_summary_text.delta","delta":"Public summary"}',
						"",
						'data: {"type":"response.output_text.delta","delta":"Answer"}',
						"",
						'data: {"type":"response.completed","response":{"id":"resp_reasoning","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200 },
				),
		});
		const response = await generateAuxiliaryModelResponse([adapter], {
			request: {
				...modelRequest("Explain safely."),
				model: { provider_id: "openai", model_id: "gpt-test" },
			},
		});

		expect(response.output_parts).toEqual(
			expect.arrayContaining([
				{ kind: "reasoning", text: "hidden chain", encrypted_ref: undefined },
				{ kind: "reasoning_summary", text: "Public summary" },
			]),
		);
	});

	it("returns a normalized adapter error when no provider is registered", async () => {
		const response = await generateAuxiliaryModelResponse([], {
			request: modelRequest("No adapter."),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: { code: "fatal_adapter_error", provider_id: "fake" },
		});
	});

	it("durable service writes native sidecars, debug artifacts, and model boundary events", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const adapter = new DebugEchoAdapter();
		const runtimeConfig = resolveModelRuntimeConfig({
			providers: { openai: { model_id: "gpt-5.6" } },
			debug: { persist_raw_model_payloads: true },
		});
		if (!runtimeConfig.ok) throw new Error("Expected valid debug config.");
		const sinkDeltas: ModelContentDelta[] = [];
		const response = await generateDurableModel({
			request: modelRequest("Persist this request."),
			adapter,
			persistence,
			execution: {
				model_call_id: "model_call_persist",
				operation_id: "operation_persist",
			},
			sink: {
				contentDelta(delta) {
					sinkDeltas.push(delta);
					throw new Error("live sink is best-effort");
				},
			},
			persistProviderDebugPayloads:
				runtimeConfig.config.debug.persistRawModelPayloads,
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Debug response.",
		});
		expect(persistence.artifacts.map((content) => content.role)).toEqual([
			"model.provider.request",
			"model.provider.response",
		]);
		expect(JSON.stringify(persistence.artifacts[0]?.value)).toContain("Captain.");
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress").map((event) => event.event_type)).toEqual([
			"model.model_call.started",
			"model.model_call.completed",
		]);
		expect(sinkDeltas).toHaveLength(1);
		expect(sinkDeltas[0]).toMatchObject({
			session_id: "session_1",
			model_call_id: "model_call_persist",
			stream_id: "model:model_call_persist:text",
			content_kind: "model_text",
			sequence: 0,
			text_delta: "Debug response.",
		});
		expect(persistence.events[0]).toMatchObject({
			model_call_id: "model_call_persist",
			operation_id: "operation_persist",
			payload: {
				model_call_id: "model_call_persist",
				operation_id: "operation_persist",
			},
		});
		expect(persistence.events[0]?.request).toEqual(adapter.requests[0]);
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress")[1]).toMatchObject({
			payload: {
				provider_request_artifact_id: "artifact_1",
				provider_response_artifact_id: "artifact_2",
				outcome: "success",
			},
			response,
			artifact_links: [
				{ artifact_id: "artifact_1", role: "model.provider.request" },
				{ artifact_id: "artifact_2", role: "model.provider.response" },
			],
		});
	});

	it("keeps ordinary durable adapter exceptions on the failed terminal path", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const response = await generateDurableModel({
			request: modelRequest("Persist an ordinary adapter failure."),
			adapter: new ThrowingAdapter(),
			persistence,
			execution: {
				model_call_id: "model_call_adapter_failure",
				operation_id: "operation_adapter_failure",
			},
			persistProviderDebugPayloads: false,
		});

		expect(response).toMatchObject({
			status: "failed",
			error: { code: "fatal_adapter_error", provider_id: "fake" },
		});
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress").map((event) => event.event_type)).toEqual([
			"model.model_call.started",
			"model.model_call.failed",
		]);
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress")[1]).toMatchObject({
			payload: {
				model_call_id: "model_call_adapter_failure",
				operation_id: "operation_adapter_failure",
				outcome: "failure",
			},
		});
	});

	it("passes only durable allocated ModelCall identity to adapters after the started event", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const adapter = new DebugEchoAdapter();
		adapter.beforeStream = () => {
			expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress").map((event) => event.event_type)).toEqual([
				"model.model_call.started",
			]);
		};

		await generateDurableModel({
			request: modelRequest("Expose durable identity."),
			adapter,
			persistence,
			execution: {
				model_call_id: "model_call_adapter_context",
				operation_id: "operation_adapter_context",
			},
		});

		expect(adapter.inputs).toHaveLength(1);
		expect(adapter.inputs[0]?.call_context).toEqual({
			model_call_id: "model_call_adapter_context",
			operation_id: "operation_adapter_context",
		});
		expect(Object.isFrozen(adapter.inputs[0]?.call_context)).toBe(true);
	});

	it("uses allocated IDs instead of unverified caller-requested IDs in adapter context", async () => {
		const adapter = new DebugEchoAdapter();
		const events: Parameters<ModelCallPersistence["appendEvent"]>[0][] = [];
		let contentIndex = 0;
		const persistence: ModelCallPersistence = {
			allocateIds: () => ({
				model_call_id: "model_call_allocated",
				operation_id: "operation_allocated",
			}),
			writeArtifact: () => `content_allocated_${++contentIndex}`,
			appendEvent: (event) => {
				events.push(event);
			},
		};

		await generateDurableModel({
			request: modelRequest("Use allocator authority."),
			adapter,
			persistence,
			execution: {
				model_call_id: "model_call_requested",
				operation_id: "operation_requested",
			},
			persistProviderDebugPayloads: false,
		});

		expect(adapter.inputs[0]?.call_context).toEqual({
			model_call_id: "model_call_allocated",
			operation_id: "operation_allocated",
		});
		expect(events[0]).toMatchObject({
			event_type: "model.model_call.started",
			model_call_id: "model_call_allocated",
			operation_id: "operation_allocated",
		});
	});

	it("omits durable ModelCall identity for direct gateway calls", async () => {
		const adapter = new DebugEchoAdapter();
		const gatewayAdapters = [adapter];

		await generateAuxiliaryModelResponse(gatewayAdapters, {
			request: modelRequest("Keep direct calls unchanged."),
			execution: {
				model_call_id: "caller_supplied_direct_model_call",
				operation_id: "caller_supplied_direct_operation",
			},
		});

		expect(adapter.inputs).toHaveLength(1);
		expect(adapter.inputs[0]?.call_context).toBeUndefined();
	});

	it("does not invoke the adapter when started ModelCall persistence fails", async () => {
		const adapter = new DebugEchoAdapter();
		const persistence: ModelCallPersistence = {
			allocateIds: () => ({
				model_call_id: "model_call_start_failure",
				operation_id: "operation_start_failure",
			}),
			writeArtifact: () => "content_start_failure",
			appendEvent: () => {
				throw new Error("started persistence failed");
			},
		};

		await expect(
			generateDurableModel({
				request: modelRequest("Never dispatch this request."),
				adapter,
				persistence,
			}),
		).rejects.toThrow("started persistence failed");
		expect(adapter.inputs).toHaveLength(0);
	});

	it("does not invoke the adapter when durable identity allocation fails", async () => {
		const adapter = new DebugEchoAdapter();
		const persistence: ModelCallPersistence = {
			allocateIds: () => {
				throw new Error("allocation failed");
			},
			writeArtifact: () => "unreachable",
			appendEvent: () => undefined,
		};

		await expect(
			generateDurableModel({
				request: modelRequest("Never dispatch a partial durable call."),
				adapter,
				persistence,
			}),
		).rejects.toThrow("allocation failed");
		expect(adapter.inputs).toHaveLength(0);
	});

	it("does not send or persist builder-owned normalization authority", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const adapter = new DebugEchoAdapter();
		const request = modelRequest("Preserve provider-visible text.");
		const actor = request.input.find((item) => item.title === "Role")!;
		const originalText = actor.text;

		await generateDurableModel({ request, adapter, persistence });

		const received = adapter.requests[0]!;
		expect(
			received.input.find((item) => item.title === "Role")?.text,
		).toBe(originalText);
		expect(JSON.stringify(received)).not.toContain("recording_normalization");
		const persistedRequest = persistence.events[0]?.request;
		expect(JSON.stringify(persistedRequest)).not.toContain(
			"recording_normalization",
		);
	});

	it("keeps a RegExp.prototype.exec replacement inert before durable effects and lets the following exact request consume once", async () => {
		// Built with the recording key, so each request keeps the builder's whole-request authority.
		const exactRequest = modelRequest("Replay RegExp exec closure.", undefined, { request_match_key: "model.regexp-exec-closure" });
		const mutatedRequest = modelRequest("Replay RegExp exec closure.", undefined, { request_match_key: "model.regexp-exec-closure" });
		const mutatedActor = mutatedRequest.input.find(
			(item) => item.title === "Role",
		)!;
		const originalActorText = mutatedActor.text;
		mutatedActor.text = mutatedActor.text.replace("actor_1", "actor_2");
		expect(mutatedActor.text).toHaveLength(originalActorText.length);

		const recorded = new RecordedProviderAdapter({
			strictConsumption: true,
			recordings: [
				{
					recording_schema_version: 1,
					recording_id: "regexp_exec_closure_exact",
					request_match: {
						provider_id: "recorded",
						model_id: "fixture",
						request_hash: hashModelRequest(exactRequest),
						request_match_key: "model.regexp-exec-closure",
					},
					stream_events: [
						{
							kind: "completed",
							response: { status: "completed", stop_reason: "stop" },
						},
					],
					final_response: {
						status: "completed",
						stop_reason: "stop",
					},
				},
			],
		});
		let adapterCalls = 0;
		const adapter: ModelProviderAdapter = {
			id: recorded.id,
			capabilities: (selection) => recorded.capabilities(selection),
			async *stream(input) {
				adapterCalls += 1;
				yield* recorded.stream(input);
			},
		};
		const counts = { allocate: 0, content: 0, event: 0 };
		const persistence: ModelCallPersistence = {
			allocateIds() {
				counts.allocate += 1;
				return {
					model_call_id: "model_call_regexp_exec_closure",
					operation_id: "operation_regexp_exec_closure",
				};
			},
			writeArtifact() {
				counts.content += 1;
				return `content_regexp_exec_closure_${counts.content}`;
			},
			appendEvent() {
				counts.event += 1;
			},
		};
		const originalExecDescriptor = Object.getOwnPropertyDescriptor(
			RegExp.prototype,
			"exec",
		);
		const originalExec = RegExp.prototype.exec;
		const apply = Reflect.apply;
		let execCalls = 0;
		let mutationError: unknown;
		try {
			Object.defineProperty(RegExp.prototype, "exec", {
				configurable: true,
				enumerable: false,
				value: function countingExec(this: RegExp, value: string) {
					execCalls += 1;
					return apply(originalExec, this, [value]);
				},
				writable: true,
			});
			try {
				await generateDurableModel({
					request: mutatedRequest,
					adapter,
					persistence,
					persistProviderDebugPayloads: false,
				});
			} catch (error) {
				mutationError = error;
			}
		} finally {
			if (originalExecDescriptor) {
				Object.defineProperty(
					RegExp.prototype,
					"exec",
					originalExecDescriptor,
				);
			} else {
				Reflect.deleteProperty(RegExp.prototype, "exec");
			}
		}

		expect({
			exec_calls: execCalls,
			error:
				mutationError instanceof Error
					? mutationError.message
					: String(mutationError),
			allocation_calls: counts.allocate,
			content_write_calls: counts.content,
			event_append_calls: counts.event,
			adapter_calls: adapterCalls,
			consumed_count: recorded.getConsumptionReport()[0]?.consumed_count,
		}).toEqual({
			exec_calls: 0,
			error: expect.stringMatching(/mutation during dispatch/i),
			allocation_calls: 0,
			content_write_calls: 0,
			event_append_calls: 0,
			adapter_calls: 0,
			consumed_count: 0,
		});

		await expect(
			generateDurableModel({
				request: exactRequest,
				adapter,
				persistence,
				persistProviderDebugPayloads: false,
			}),
		).resolves.toMatchObject({ status: "completed" });
		expect({
			allocation_calls: counts.allocate,
			content_write_calls: counts.content,
			event_append_calls: counts.event,
			adapter_calls: adapterCalls,
			consumed_count: recorded.getConsumptionReport()[0]?.consumed_count,
		}).toEqual({
			allocation_calls: 1,
			content_write_calls: 0,
			event_append_calls: 3,
			adapter_calls: 1,
			consumed_count: 1,
		});
		expect(() => recorded.assertAllRecordingsConsumed()).not.toThrow();
	});

	it("built-in product config omits raw provider artifacts for a Teammate request", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const adapter = new DebugEchoAdapter();
		const runtimeConfig = resolveDefaultProductModelRuntimeConfig();
		const teammatePrompt = "TEAMMATE_DEFAULT_RAW_CAPTURE_MUST_BE_ABSENT";
		const response = await generateDurableModel({
			request: modelRequest(
				"Persist this request without raw provider refs.",
				{ actorKind: "teammate", text: teammatePrompt },
			),
			adapter,
			persistence,
			execution: {
				model_call_id: "model_call_no_debug_refs",
				operation_id: "operation_no_debug_refs",
			},
			persistProviderDebugPayloads:
				runtimeConfig.debug.persistRawModelPayloads,
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Debug response.",
		});
		expect(persistence.artifacts).toEqual([]);
		expect(adapter.inputs[0]?.debug).toBeUndefined();
		expect(JSON.stringify(adapter.requests[0])).toContain(teammatePrompt);
		expect(persistence.events[0]?.request).toEqual(adapter.requests[0]);
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress")[1]).toMatchObject({
			payload: {
				model_call_id: "model_call_no_debug_refs",
				operation_id: "operation_no_debug_refs",
				outcome: "success",
			},
			response,
			artifact_links: [],
		});
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress")[1]?.payload).not.toHaveProperty(
			"provider_request_artifact_id",
		);
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress")[1]?.payload).not.toHaveProperty(
			"provider_response_artifact_id",
		);
	});
});

class DebugEchoAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	readonly inputs: AdapterStreamInput[] = [];
	beforeStream?: () => void;

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.inputs.push(input);
		this.requests.push(input.request);
		this.beforeStream?.();
		await input.debug?.onProviderRequest?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "request",
			mime: "application/json",
			body: {
				provider: "debug-request",
				actor_definition:
					input.request.input.find(
						(item) => item.title === "Role",
					)?.text ?? null,
			},
		});
		yield { kind: "text_delta", text: "Debug response." };
		await input.debug?.onProviderResponse?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "response",
			mime: "application/json",
			body: { provider: "debug-response" },
		});
		yield { kind: "completed", response: { status: "completed" } };
	}
}

class ThrowingAdapter extends DebugEchoAdapter {
	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		this.inputs.push(input);
		yield await Promise.reject(new Error("ordinary adapter failure"));
	}
}

function modelRequest(
	text: string,
	actorDefinition: {
		actorKind: "captain_agent" | "ordinary_agent" | "teammate" | "nimbling_agent";
		text: string;
	} = { actorKind: "captain_agent", text: "Captain. Actor id: actor_1." },
	recording?: ModelRequest["recording"],
): ModelRequest {
	const providerId = text.startsWith("Replay") ? "recorded" : "fake";
	const modelId = text.startsWith("Replay") ? "fixture" : "deterministic";
	return buildStaticAINodeModelRequest({
		model: { provider_id: providerId, model_id: modelId },
		requestProvenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "agent",
		},
		baseInstructions: "Base.",
		...(recording ? { recording } : {}),
		actorDefinition,
		sessionProjectContext: "Project.",
		visit: { graphNodeId: "agent" },
		nodeTasks: { title: "Node tasks", text: text },
		abilities: {
			effectivePolicy: {
				id: "policy_test",
				profile: "full_auto",
				sourcePolicyIds: [],
				computedAt: "2026-05-16T02:30:00.000Z",
				nodeKindCapsApplied: [],
				tools: {
					toolIds: { allow: "*" },
					toolTags: { allow: "*" },
					mutating: "allow",
				},
				files: {
					read: { allow: "*" },
					write: { allow: "*" },
					delete: { allow: "*" },
				},
				shell: {
					enabled: true,
					cwd: { allow: "*" },
					commands: { allow: "*" },
					pty: "deny",
				},
				web: { search: "allow", fetch: "allow", domains: { allow: "*" } },
				mcp: {
					servers: { allow: "*" },
					tools: { allow: "*" },
					resources: { allow: "*" },
				},
				skills: { skillNames: { allow: "*" }, load: "allow" },
				agents: { spawn: "allow", agentKinds: { allow: "*" } },
				typescript: { execute: "allow", bindings: { allow: "*" } },
				variables: { read: { allow: "*" }, write: { allow: "*" } },
			},
			nodeKind: "AINode",
			toolCatalog: { specs: [] },
		},
		output: {},
	}).request;
}
