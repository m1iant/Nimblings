import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveModelRuntimeConfig } from "../../../../../config";
import { buildCaptainModelRequest } from "../../../../../turnLoop";
import { NIMBLINGS_BASE_PROMPT } from "../../../../../prompts";
import { type JsonValue } from "../../../../../core";
import { buildStaticAINodeModelRequest } from "../../../../../modelContext";
import type {
	ModelInputItem,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelRetryExecutionEvent,
	ModelRetryExecutionOptions,
	ModelToolSpec,
	RuntimeModelAdapterFactoryInput,
	StreamModelCallInput,
} from "../../../../../model";
import {
	collectModelRetryResponse,
	HttpModelProviderAdapter,
	generateAuxiliaryModelResponse,
	createRuntimeModelProviderAdapters,
	executeModelRetry,
	modelRetryExecutionContextForAttempt,
	selectModelProviderAdapter,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { finalizeModelStream } from "../../../../support/fakes/modelStreamFinalizer";

type ProviderRequestBody = {
	input?: unknown[];
	messages?: unknown[];
	tools?: unknown[];
	previous_response_id?: unknown;
};

describe("real model provider adapters", () => {
	it("publishes phased commentary before final output and replays assistant phase", async () => {
		let requestBody: ProviderRequestBody | undefined;
		const output = [
			{ id: "msg_comment", type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Checking the files." }] },
			{ id: "msg_final", type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Done." }] },
		];
		const events = [
			{ type: "response.output_item.added", item: { id: "msg_comment", type: "message", phase: "commentary" } },
			{ type: "response.output_text.delta", item_id: "msg_comment", delta: "Checking the files." },
			{ type: "response.output_item.done", item: output[0] },
			{ type: "response.output_item.added", item: { id: "msg_final", type: "message", phase: "final_answer" } },
			{ type: "response.output_text.delta", item_id: "msg_final", delta: "Done." },
			{ type: "response.output_item.done", item: output[1] },
			{ type: "response.completed", response: { id: "resp_phases", status: "completed", output } },
		];
		const adapter = new HttpModelProviderAdapter({ provider_id: "openai", api_key_env: "FIXTURE_MODEL_KEY",
			liveProviderCalls: true, readEnv: () => "fixture-key",
			fetch: async (ignoredInput, init) => {
				requestBody = JSON.parse(String(init?.body)) as ProviderRequestBody;
				return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 });
			} });
		const request = modelRequestFor({ provider_id: "openai", model_id: "phase-fixture" }, "Continue.");
		request.input.push({ kind: "history", role_hint: "assistant", message_phase: "commentary",
			layer: "owning_actor_history", priority: 7, text: "Earlier progress." });
		const streamed = [];
		for await (const event of adapter.stream({ request })) streamed.push(event);
		expect(streamed.findIndex((event) => event.kind === "text_delta" && event.message_phase === "commentary"))
			.toBeLessThan(streamed.findIndex((event) => event.kind === "text_delta" && event.message_phase === "final_answer"));
		expect(streamed.findIndex((event) => event.kind === "text_delta" && event.message_phase === "commentary"))
			.toBeLessThan(streamed.findIndex((event) => event.kind === "completed"));
		const response = await finalizeModelStream(streamed);
		expect(response.assistant_text).toBe("Done.");
		expect(response.output_parts).toEqual([
			{ kind: "assistant_text", text: "Checking the files.", message_phase: "commentary" },
			{ kind: "assistant_text", text: "Done.", message_phase: "final_answer" },
		]);
		expect(requestBody?.input).toEqual(expect.arrayContaining([
			expect.objectContaining({ role: "assistant", phase: "commentary", content: "Earlier progress." }),
		]));
	});

	it("waits for a late message phase and still keeps commentary out of final text", async () => {
		const events = [
			{ type: "response.output_item.added", item: { id: "late_comment", type: "message" } },
			{ type: "response.output_text.delta", item_id: "late_comment", delta: "Progress." },
			{ type: "response.output_item.done", item: { id: "late_comment", type: "message", phase: "commentary", content: [{ type: "output_text", text: "Progress." }] } },
			{ type: "response.output_item.added", item: { id: "late_final", type: "message" } },
			{ type: "response.output_text.delta", item_id: "late_final", delta: "Result." },
			{ type: "response.output_item.done", item: { id: "late_final", type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Result." }] } },
			{ type: "response.completed", response: { id: "resp_late", status: "completed" } },
		];
		const adapter = new HttpModelProviderAdapter({ provider_id: "openai", api_key_env: "FIXTURE_MODEL_KEY",
			liveProviderCalls: true, readEnv: () => "fixture-key",
			fetch: async () => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 }) });
		const streamed = [];
		for await (const event of adapter.stream({ request: modelRequestFor({ provider_id: "openai", model_id: "phase-fixture" }, "Continue.") })) streamed.push(event);
		expect(streamed.filter((event) => event.kind === "text_delta")).toEqual([
			{ kind: "text_delta", text: "Progress.", message_id: "late_comment" },
			{ kind: "text_delta", text: "", message_id: "late_comment", message_phase: "commentary" },
			{ kind: "text_delta", text: "Result.", message_id: "late_final" },
			{ kind: "text_delta", text: "", message_id: "late_final", message_phase: "final_answer" },
		]);
		expect((await finalizeModelStream(streamed)).assistant_text).toBe("Result.");
	});
	it("uses streamed final text when the terminal OpenAI output array is empty", async () => {
		const events = [
			{ type: "response.output_item.added", item: { id: "progress", type: "message", phase: "commentary" } },
			{ type: "response.output_text.delta", item_id: "progress", delta: "Reading." },
			{ type: "response.output_item.done", item: { id: "progress", type: "message", phase: "commentary", content: [{ type: "output_text", text: "Reading." }] } },
			{ type: "response.output_item.added", item: { id: "answer", type: "message", phase: "final_answer" } },
			{ type: "response.output_text.delta", item_id: "answer", delta: "Done." },
			{ type: "response.output_item.done", item: { id: "answer", type: "message", phase: "final_answer", content: [{ type: "output_text", text: "Done." }] } },
			{ type: "response.completed", response: { id: "resp_empty_output", status: "completed", output: [] } },
		];
		const adapter = new HttpModelProviderAdapter({ provider_id: "openai", api_key_env: "FIXTURE_MODEL_KEY",
			liveProviderCalls: true, readEnv: () => "fixture-key",
			fetch: async () => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 }) });
		const streamed = [];
		for await (const event of adapter.stream({ request: modelRequestFor({ provider_id: "openai", model_id: "phase-fixture" }, "Continue.") })) streamed.push(event);
		const response = await finalizeModelStream(streamed);
		expect(response.assistant_text).toBe("Done.");
		expect(response.output_parts).toEqual([
			{ kind: "assistant_text", text: "Reading.", message_phase: "commentary" },
			{ kind: "assistant_text", text: "Done.", message_phase: "final_answer" },
		]);
	});
	it.each([
		{ provider: "openai", status: 400, error: { type: "invalid_request_error", code: "context_length_exceeded", message: "Input too large." }, expected: "provider_context_length" },
		{ provider: "openai", status: 400, error: { type: "invalid_request_error", message: "Your input exceeds the context window of this model." }, expected: "provider_context_length" },
		{ provider: "anthropic", status: 413, error: { type: "invalid_request_error", message: "prompt is too long: 200001 tokens > 200000 maximum" }, expected: "provider_context_length" },
		{ provider: "openai", status: 400, error: { type: "invalid_request_error", message: "The context window parameter is invalid." }, expected: "provider_bad_request" },
		{ provider: "openai", status: 413, error: { type: "invalid_request_error", message: "Uploaded image exceeds the file size limit." }, expected: "provider_bad_request" },
		{ provider: "openai", status: 401, error: { code: "context_length_exceeded", message: "Authorization rejected." }, expected: "provider_auth_failed" },
		{ provider: "openai", status: 200, error: { type: "invalid_request_error", code: "context_length_exceeded", message: "Input too large." }, expected: "provider_context_length" },
		{ provider: "anthropic", status: 200, error: { type: "invalid_request_error", message: "prompt is too long: 200001 tokens > 200000 maximum" }, expected: "provider_context_length" },
	] as const)("classifies $provider context errors at HTTP $status without retrying an unchanged request ($expected)", async ({ provider, status, error, expected }) => {
		let calls = 0;
		const adapter = new HttpModelProviderAdapter({
			provider_id: provider, api_key_env: "FIXTURE_MODEL_KEY", liveProviderCalls: true, readEnv: () => "fixture-key",
			fetch: async () => {
				calls++;
				const body = status === 200
					? `data: ${JSON.stringify(provider === "openai" ? { type: "response.failed", response: { error } } : { type: "error", error })}\n\n`
					: JSON.stringify({ error });
				return new Response(body, { status });
			},
		});
		const response = await collectModelRetryResponse(auxiliaryRetryEvents([adapter], {
			request: modelRequestFor({ provider_id: provider, model_id: "context-fixture" }, "Classify the provider failure."),
			retry: { policy: { max_attempts: 3, base_delay_ms: 1, max_delay_ms: 1 }, sleep: () => undefined },
		}));
		expect(response).toMatchObject({ status: "failed", error: { code: expected, retryable: false } });
		expect(calls).toBe(1);
	});

	it("creates runtime-configured real provider adapters and selects by provider id", () => {
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: modelRuntimeConfig(),
		});

		expect(
			adapters.map((adapter) => ({
				id: adapter.id,
			})),
		).toEqual([
			{ id: "openai" },
			{ id: "anthropic" },
		]);

		const selected = selectModelProviderAdapter(adapters, {
			provider_id: "anthropic",
			model_id: "claude-captain",
		});
		expect(selected).toMatchObject({
			ok: true,
			adapter: { id: "anthropic" },
		});
	});

	it("fails closed for real providers without reading credentials unless live calls are explicit", async () => {
		let credentialReads = 0;
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: modelRuntimeConfig(),
			readEnv() {
				credentialReads += 1;
				throw new Error("credentials should not be read");
			},
		});

		const response = await generateAuxiliaryModelResponse(adapters, {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-flow" },
				"Real provider should fail closed.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "adapter_configuration_error",
				provider_id: "openai",
				model_id: "gpt-5.5-flow",
				message: "Live openai model calls are disabled.",
			},
		});
		expect(response.error?.recovery_hint).toContain("liveProviderCalls: true");
		expect(credentialReads).toBe(0);
	});

	it("requires configured credentials before live real-provider protocol work", async () => {
		const credentialReads: string[] = [];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv(envName) {
				credentialReads.push(envName);
				return undefined;
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-flow" },
				"Real provider requires credentials.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "adapter_configuration_error",
				provider_id: "openai",
				model_id: "gpt-5.5-flow",
				message:
					"Live openai model calls require an API Key.",
			},
		});
		expect(credentialReads).toEqual(["NIMBLINGS_OPENAI_API_KEY"]);
	});

	it("fails closed in test runtime when live real-provider calls do not inject fetch", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-flow" },
				"Real provider tests require mocked fetch.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "adapter_configuration_error",
				message:
					"Live openai model calls in test runtime require an injected fetch.",
			},
		});
		expect(response.error?.recovery_hint).toContain("mocked fetch");
	});

	it("streams OpenAI Responses API text through a mocked live fetch", async () => {
		const fetchCalls: Array<{ input: string | URL; init?: RequestInit }> = [];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (input, init) => {
				fetchCalls.push({ input, init });
				return new Response(
					[
						'data: {"type":"response.output_text.delta","delta":"Hello "}',
						"",
						'data: {"type":"response.output_text.delta","delta":"world"}',
						"",
						'data: {"type":"response.completed","response":{"id":"resp_1","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12,"input_tokens_details":{"cached_tokens":4},"output_tokens_details":{"reasoning_tokens":1}}}}',
						"",
						"data: [DONE]",
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: {
				...modelRequestFor(
					{ provider_id: "openai", model_id: "gpt-5.5-captain" },
					"Call OpenAI.",
				),
				inference: { temperature: 0.2, max_tokens: 256 },
			},
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Hello world",
			stop_reason: "length",
			usage: {
				input_tokens: 10,
				output_tokens: 2,
				reasoning_tokens: 1,
				cached_input_tokens: 4,
				total_tokens: 12,
			},
			provider_metadata: {
				provider_response_id: "resp_1",
				provider_status: "incomplete",
				provider_incomplete_reason: "max_output_tokens",
			},
		});
		expect(fetchCalls).toHaveLength(1);
		expect(String(fetchCalls[0]?.input)).toBe(
			"https://api.openai.com/v1/responses",
		);
		expect(fetchCalls[0]?.init?.headers).toMatchObject({
			authorization: "Bearer sk-test",
			"content-type": "application/json",
			accept: "text/event-stream",
		});
		// Codex sticky-routing headers belong to the ChatGPT backend only.
		expect(fetchCalls[0]?.init?.headers).not.toHaveProperty("session-id");
		expect(JSON.parse(String(fetchCalls[0]?.init?.body))).toMatchObject({
			model: "gpt-5.5-captain",
			temperature: 0.2,
			max_output_tokens: 256,
			stream: true,
			input: expect.arrayContaining([
				expect.objectContaining({
					role: "user",
					content: expect.stringContaining("Call OpenAI."),
				}),
			]),
		});
		expect(
			(JSON.parse(String(fetchCalls[0]?.init?.body)) as ProviderRequestBody)
				.input,
		).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "system" }),
				expect.objectContaining({ role: "developer" }),
			]),
		);
	});

	it("serializes Captain OpenAI and Anthropic payloads with singleton instructions and exact continuation order", async () => {
		const bodies: Record<"openai" | "anthropic", Record<string, JsonValue>> = {
			openai: {},
			anthropic: {},
		};
		for (const providerId of ["openai", "anthropic"] as const) {
			const adapter = new HttpModelProviderAdapter({
				provider_id: providerId,
				api_key_env:
					providerId === "openai"
						? "NIMBLINGS_OPENAI_API_KEY"
						: "NIMBLINGS_ANTHROPIC_API_KEY",
				liveProviderCalls: true,
				readEnv: () => "offline-fake-key",
				fetch: async (ignoredInput, init) => {
					bodies[providerId] = JSON.parse(String(init?.body)) as Record<
						string,
						JsonValue
					>;
					return providerId === "openai"
						? new Response(
								[
									'data: {"type":"response.completed","response":{"id":"resp_captain_payload","status":"completed"}}',
									"",
								].join("\n"),
								{ status: 200, statusText: "OK" },
							)
						: new Response(
								[
									'data: {"type":"message_start","message":{"id":"msg_captain_payload","usage":{"input_tokens":1,"output_tokens":0}}}',
									"",
									'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
									"",
									'data: {"type":"message_stop"}',
									"",
								].join("\n"),
								{ status: 200, statusText: "OK" },
							);
				},
			});
			const request = captainProviderPayloadRequest(providerId);
			const response = await generateAuxiliaryModelResponse([adapter], {
				request,
			});
			expect(response.status).toBe("completed");
			const overlayText = request.input.find(
				(item) => item.title === "Captain role overlay",
			)?.text;
			expect(overlayText).toBeTruthy();
			expect(countExactText(bodies[providerId], NIMBLINGS_BASE_PROMPT)).toBe(1);
			expect(countExactText(bodies[providerId], overlayText ?? "")).toBe(1);
		}

		expect(providerPayloadSnapshot(bodies)).toEqual({
			openai: {
				top_level_keys: ["include", "input", "instructions", "max_output_tokens", "model", "prompt_cache_key", "store", "stream"],
				input: [
					// Session/project context is a user message, like Codex's AGENTS.md; instructions keep only policy.
					{
						role: "user",
						content: "Session and project context\n\nSession: session_captain_payload\nProject root: /project",
					},
					{
						role: "user",
						content: "Earlier user payload message.",
					},
					{
						role: "assistant",
						content: "Earlier Captain payload reply.",
					},
					{
						role: "user",
						content: "Current user payload message.",
					},
					{
						type: "function_call",
						id: "item_payload",
						call_id: "call_payload",
						name: "m0_tool_file_read_payload",
						arguments: '{"path":"payload.txt"}',
					},
					{
						type: "function_call_output",
						call_id: "call_payload",
						output: "Payload tool result text.",
					},
				],
			},
			anthropic: {
				top_level_keys: ["max_tokens", "messages", "model", "stream", "system"],
				messages: [
					// Anthropic merges consecutive user turns: project context precedes the earlier user text.
					{
						role: "user",
						content: "Session and project context\n\nSession: session_captain_payload\nProject root: /project\n\nEarlier user payload message.",
					},
					{
						role: "assistant",
						content: "Earlier Captain payload reply.",
					},
					{
						role: "user",
						content: "Current user payload message.",
					},
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_payload",
								name: "m0_tool_file_read_payload",
								input: { path: "payload.txt" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_payload",
								content: "Payload tool result text.",
							},
						],
					},
				],
			},
		});
	});

	it("executes hosted Web search inside the current OpenAI Responses call and preserves citations", async () => {
		let requestBody: ProviderRequestBody | undefined;
		const liveActivities: Array<{ tool_call_id: string; tool_id: string }> = [];
		const completedEvent = {
			type: "response.completed",
			response: {
				id: "resp_hosted_web",
				status: "completed",
				output: [
					{
						type: "web_search_call",
						id: "ws_1",
						status: "completed",
						action: {
							type: "search",
							query: "latest example",
							sources: [
								{
									url: "https://example.com/news",
									title: "Example news",
								},
							],
						},
					},
					{
						type: "message",
						content: [
							{
								type: "output_text",
								text: "Latest source",
								annotations: [
									{
										type: "url_citation",
										url: "https://example.com/news",
										title: "Example news",
										start_index: 7,
										end_index: 13,
									},
								],
							},
						],
					},
				],
			},
		};
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "same-model-call-key",
			fetch: async (ignoredInput, init) => {
				requestBody = JSON.parse(String(init?.body)) as ProviderRequestBody;
				return new Response(
					[
						'data: {"type":"response.output_item.added","item":{"type":"web_search_call","id":"ws_1","status":"in_progress"}}',
						"",
						'data: {"type":"response.output_text.delta","delta":"Latest source"}',
						"",
						`data: ${JSON.stringify(completedEvent)}`,
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});
		const response = await generateAuxiliaryModelResponse([adapter], {
			request: {
				...modelRequestFor(
					{ provider_id: "openai", model_id: "gpt-5.6" },
					"Search current information.",
				),
				tools: [hostedWebSearchToolSpec()],
			},
			execution: { model_call_id: "model_call_hosted_web" },
			sink: {
				toolCallStarted(activity) {
					liveActivities.push({
						tool_call_id: activity.tool_call_id,
						tool_id: activity.tool_id,
					});
				},
			},
		});

		expect(requestBody).toMatchObject({
			model: "gpt-5.6",
			tool_choice: "auto",
			store: false,
			prompt_cache_key: expect.stringMatching(/^nimblings:/),
			include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
			tools: [
				{
					type: "web_search",
					external_web_access: true,
					filters: {
						allowed_domains: ["example.com"],
					},
				},
			],
		});
		expect(JSON.stringify(requestBody)).not.toContain('type":"function');
		expect(liveActivities).toEqual([
			{ tool_call_id: "ws_1", tool_id: "tool:web.search" },
		]);
		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Latest [source](<https://example.com/news>)",
			hosted_tool_calls: [
				{
					provider_tool_call_id: "ws_1",
					tool_id: "tool:web.search",
					status: "completed",
					action: {
						type: "search",
						query: "latest example",
						sources: [
							{
								url: "https://example.com/news",
								title: "Example news",
							},
						],
					},
				},
			],
			citations: [
				{
					type: "url_citation",
					url: "https://example.com/news",
					title: "Example news",
					start_index: 7,
					end_index: 13,
				},
			],
		});
	});

	it("retains hosted search updates and separate actions when final output omits their details", async () => {
		const wire = [
			{type: "response.output_item.added", item: {type: "web_search_call", id: "ws_search", status: "in_progress"}},
			{type: "response.web_search_call.searching", item_id: "ws_search", output_index: 0},
			{type: "response.output_item.done", item: {type: "web_search_call", id: "ws_search", status: "completed", action: {type: "search", queries: ["actual query", "second query"], sources: [{url: "https://example.com/source", title: "Source"}]}}},
			{type: "response.output_item.done", item: {type: "web_search_call", id: "ws_open", status: "completed", action: {type: "open_page", url: "https://example.com/source"}}},
			{type: "response.completed", response: {id: "resp_search", status: "completed", output: [{type: "web_search_call", id: "ws_search", status: "completed"}]}},
			{type: "response.output_item.done", item: {type: "web_search_call", id: "ws_late", status: "completed", action: {query: "late event"}}},
		];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai", api_key_env: "TEST_KEY", liveProviderCalls: true,
			readEnv: () => "test-only-key",
			fetch: async () => new Response(wire.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")),
		});
		const events = [];
		for await (const event of adapter.stream({request: modelRequestFor({provider_id: "openai", model_id: "test"}, "Search.")})) events.push(event);
		const updates = events.filter(event => event.kind === "hosted_tool_call");
		expect(updates).toHaveLength(4);
		expect(updates[1]).toMatchObject({tool_call: {provider_tool_call_id: "ws_search", status: "searching"}});
		const result = await finalizeModelStream(events);
		expect(result.status).toBe("completed");
		expect(result.tool_calls).toBeUndefined();
		expect(result.hosted_tool_calls).toEqual([
			{provider_tool_call_id: "ws_search", tool_id: "tool:web.search", status: "completed", action: {type: "search", queries: ["actual query", "second query"], sources: [{url: "https://example.com/source", title: "Source"}]}},
			{provider_tool_call_id: "ws_open", tool_id: "tool:web.search", status: "completed", action: {type: "open_page", url: "https://example.com/source"}},
		]);
	});

	it.each(["failed", "missing"])("retains hosted search facts after a %s terminal response", async terminal => {
		const wire = [
			{type: "response.output_item.done", item: {type: "web_search_call", id: "ws_before_failure", status: "completed", action: {type: "search", query: "observed query", sources: []}}},
			...(terminal === "failed" ? [{type: "response.failed", response: {error: {code: "server_error", message: "Provider unavailable"}}}] : []),
		];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai", api_key_env: "TEST_KEY", liveProviderCalls: true,
			readEnv: () => "test-only-key",
			fetch: async () => new Response(wire.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")),
		});
		const result = await finalizeModelStream(adapter.stream({request: modelRequestFor({provider_id: "openai", model_id: "test"}, "Search.")}));
		expect(result.status).toBe("failed");
		expect(result.hosted_tool_calls).toEqual([{provider_tool_call_id: "ws_before_failure", tool_id: "tool:web.search", status: "completed", action: {type: "search", query: "observed query", sources: []}}]);
	});

	it("uses Codex ChatGPT auth for OpenAI-compatible live requests", async () => {
		const codexHome = writeCodexAuthHome();
		try {
			const fetchCalls: Array<{ input: string | URL; init?: RequestInit }> = [];
			const adapter = new HttpModelProviderAdapter({
				provider_id: "openai",
				authSource: { type: "codex_chatgpt", codex_home: codexHome },
				defaultReasoningEffort: "max",
				liveProviderCalls: true,
				now: () => Date.parse("2026-05-21T00:00:00.000Z"),
				fetch: async (input, init) => {
					fetchCalls.push({ input, init });
					return new Response(
						[
							'data: {"type":"response.output_text.delta","delta":"Codex ok"}',
							"",
							'data: {"type":"response.completed","response":{"id":"resp_codex","status":"completed"}}',
							"",
						].join("\n"),
						{ status: 200, statusText: "OK" },
					);
				},
			});

			const response = await generateAuxiliaryModelResponse([adapter], {
				request: {
					...modelRequestFor(
						{ provider_id: "openai", model_id: "gpt-5.6" },
						"Call Codex-backed OpenAI.",
					),
					tools: [hostedWebSearchToolSpec()],
					output_contract: {
						result_text_required: true,
						input_request_tool: "tool:user.input_request",
						completion_tools: [],
						result_contract_text: "Return JSON.",
						structured_result_hint: {
							type: "object",
							properties: {
								payload: { type: "object" },
							},
						},
					},
				},
			});

			expect(response).toMatchObject({
				status: "completed",
				assistant_text: "Codex ok",
			});
			expect(fetchCalls).toHaveLength(1);
			expect(String(fetchCalls[0]?.input)).toBe(
				"https://chatgpt.com/backend-api/codex/responses",
			);
			expect(fetchCalls[0]?.init?.headers).toMatchObject({
				authorization: "Bearer codex-access-token",
				"ChatGPT-Account-ID": "account-codex",
				"x-openai-internal-codex-residency": "us",
				"X-OpenAI-Fedramp": "true",
				accept: "text/event-stream",
			});
			const requestBody = JSON.parse(String(fetchCalls[0]?.init?.body));
			expect(requestBody).toMatchObject({
				model: "gpt-5.6-sol",
				instructions: expect.stringContaining("Base."),
				store: false,
				reasoning: { effort: "max", summary: "auto" },
				text: { format: { type: "json_object" } },
				tool_choice: "auto",
				include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
				tools: [expect.objectContaining({ type: "web_search" })],
			});
			expect(requestBody).not.toHaveProperty("max_output_tokens");
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("uses the Codex auth source selected by project runtime config", async () => {
		const codexHome = writeCodexAuthHome();
		const previousCodexHome = process.env.CODEX_HOME;
		process.env.CODEX_HOME = codexHome;
		try {
			const resolved = resolveModelRuntimeConfig({
				default_provider_id: "openai",
				providers: {
					openai: {
						model_id: "gpt-5.6-sol",
						auth_source: "codex_chatgpt",
					},
				},
				flow_runtime: { provider_id: "openai" },
				captain_graph_generator: { provider_id: "openai" },
			});
			if (!resolved.ok) throw new Error("expected Codex model config");
			const fetchCalls: Array<{ input: string | URL; init?: RequestInit }> = [];
			const adapters = createRuntimeModelProviderAdapters({
				runtimeConfig: resolved.config,
				liveProviderCalls: true,
				now: () => Date.parse("2026-05-21T00:00:00.000Z"),
				fetch: async (input, init) => {
					fetchCalls.push({ input, init });
					return new Response(
						[
							'data: {"type":"response.output_text.delta","delta":"Configured Codex ok"}',
							"",
							'data: {"type":"response.completed","response":{"id":"resp_configured_codex","status":"completed"}}',
							"",
						].join("\n"),
						{ status: 200, statusText: "OK" },
					);
				},
			});

			const response = await generateAuxiliaryModelResponse(adapters, {
				request: modelRequestFor(
					{ provider_id: "openai", model_id: "gpt-5.6-sol" },
					"Use the project-selected Codex auth source.",
				),
			});

			expect(response).toMatchObject({
				status: "completed",
				assistant_text: "Configured Codex ok",
			});
			expect(String(fetchCalls[0]?.input)).toBe(
				"https://chatgpt.com/backend-api/codex/responses",
			);
			expect(fetchCalls[0]?.init?.headers).toMatchObject({
				authorization: "Bearer codex-access-token",
				"ChatGPT-Account-ID": "account-codex",
				"x-openai-internal-codex-residency": "us",
			});
		} finally {
			if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = previousCodexHome;
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("omits previous_response_id for Codex ChatGPT tool-result followups", async () => {
		const codexHome = writeCodexAuthHome();
		try {
			let requestBody: ProviderRequestBody | undefined;
			const adapter = new HttpModelProviderAdapter({
				provider_id: "openai",
				authSource: { type: "codex_chatgpt", codex_home: codexHome },
				defaultReasoningEffort: "max",
				liveProviderCalls: true,
				now: () => Date.parse("2026-05-21T00:00:00.000Z"),
				fetch: async (ignoredInput, init) => {
					requestBody = JSON.parse(String(init?.body)) as ProviderRequestBody;
					return new Response(
						[
							'data: {"type":"response.completed","response":{"id":"resp_codex_followup","status":"completed"}}',
							"",
						].join("\n"),
						{ status: 200, statusText: "OK" },
					);
				},
			});

			await generateAuxiliaryModelResponse([adapter], {
				request: modelRequestWithNativeToolResult(
					{ provider_id: "openai", model_id: "gpt-5.6" },
					{ ok: false, previousResponseId: "resp_previous" },
				),
			});

			expect(requestBody).not.toHaveProperty("previous_response_id");
			expect(requestBody?.input).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "function_call",
						call_id: "call_previous",
					}),
					expect.objectContaining({
						type: "function_call_output",
						call_id: "call_previous",
						output: "Previous tool result.",
					}),
				]),
			);
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("names the conversation and replays the Codex turn-state token within one Turn", async () => {
		const codexHome = writeCodexAuthHome();
		try {
			const fetchCalls: Array<{ init?: RequestInit }> = [];
			const adapter = new HttpModelProviderAdapter({
				provider_id: "openai",
				authSource: { type: "codex_chatgpt", codex_home: codexHome },
				liveProviderCalls: true,
				now: () => Date.parse("2026-05-21T00:00:00.000Z"),
				fetch: async (ignoredInput, init) => {
					fetchCalls.push({ init });
					// Only the first response of the Turn issues the sticky-routing token.
					const headers: Record<string, string> = fetchCalls.length === 1 ? { "x-codex-turn-state": "turn-state-a" } : {};
					return new Response(
						[
							'data: {"type":"response.completed","response":{"id":"resp_codex_sticky","status":"completed"}}',
							"",
						].join("\n"),
						{ status: 200, statusText: "OK", headers },
					);
				},
			});
			const gatewayAdapters = [adapter];
			const request = (turnId: string): ModelRequest => ({
				...modelRequestFor({ provider_id: "openai", model_id: "gpt-5.6" }, "Keep this Turn on one host."),
				provenance: {
					session_id: "session_1",
					conversation_id: "conversation_0123456789abcdef0123456789abcdef",
					turn_id: turnId,
					actor_id: "actor_1",
				},
			});

			await generateAuxiliaryModelResponse(gatewayAdapters, { request: request("turn_a") });
			await generateAuxiliaryModelResponse(gatewayAdapters, { request: request("turn_a") });
			await generateAuxiliaryModelResponse(gatewayAdapters, { request: request("turn_b") });

			const headers = fetchCalls.map((call) => call.init?.headers as Record<string, string>);
			const conversationUuid = "01234567-89ab-cdef-0123-456789abcdef";
			expect(headers[0]).toMatchObject({ "session-id": conversationUuid, "thread-id": conversationUuid });
			expect(headers[0]).not.toHaveProperty("x-codex-turn-state");
			expect(headers[1]).toMatchObject({ "session-id": conversationUuid, "x-codex-turn-state": "turn-state-a" });
			expect(headers[2]).toMatchObject({ "session-id": conversationUuid, "thread-id": conversationUuid });
			expect(headers[2]).not.toHaveProperty("x-codex-turn-state");
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("maps OpenAI HTTP errors to provider-specific model errors", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () =>
				new Response("invalid api key", {
					status: 401,
					statusText: "Unauthorized",
				}),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI with bad credentials.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_auth_failed",
				provider_id: "openai",
				model_id: "gpt-5.5-captain",
				provider_status: 401,
				message: "invalid api key",
			},
		});
	});

	it("reports network security blocks without exposing the HTML response", async () => {
		const html =
			"<!doctype html><html><body>Cloudflare challenge</body></html>";
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () =>
				new Response(html, {
					status: 403,
					headers: { "content-type": "text/html" },
				}),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI through a blocked proxy.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_unavailable",
				provider_status: 403,
				retryable: true,
				message:
					"OpenAI was blocked by a network security layer (HTTP 403). Check the configured proxy or VPN, then try again.",
			},
		});
		expect(response.error?.message).not.toContain("<html>");
	});

	it("reports provider connection failures in user-readable language", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI without a network connection.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_unavailable",
				retryable: true,
				message:
					"Could not reach OpenAI. Check the network connection and configured proxy or VPN, then try again.",
			},
		});
	});

	it("times out a provider that never returns response headers", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			requestTimeoutMs: 5,
			fetch: (ignoredUrl, init) =>
				new Promise((ignoredResolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => reject(init.signal?.reason),
						{ once: true },
					);
				}),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call an unresponsive OpenAI endpoint.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_timeout",
				retryable: true,
				message:
					"OpenAI did not respond before the request timed out. Check the network connection and configured proxy or VPN, then try again.",
			},
		});
	});

	it.each([
		{ provider: "openai", error: { type: "server_error", code: "server_error", message: "An error occurred while processing your request. You can retry your request." } },
		{ provider: "anthropic", error: { type: "api_error", message: "Internal server error" } },
	] as const)("retries a $provider stream that fails with a provider-side error and succeeds on the next attempt", async ({ provider, error }) => {
		let calls = 0;
		const adapter = new HttpModelProviderAdapter({
			provider_id: provider, api_key_env: "FIXTURE_MODEL_KEY", liveProviderCalls: true, readEnv: () => "fixture-key",
			fetch: async () => {
				calls++;
				if (calls === 1) {
					const failed = provider === "openai" ? { type: "error", error } : { type: "error", error };
					return new Response(`data: ${JSON.stringify(failed)}\n\n`, { status: 200 });
				}
				const body = provider === "openai"
					? ['data: {"type":"response.output_text.delta","delta":"Recovered."}', "", 'data: {"type":"response.completed","response":{"id":"resp_retry","status":"completed"}}', ""].join("\n")
					: ['event: content_block_delta', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Recovered."}}', "", "event: message_stop", 'data: {"type":"message_stop"}', ""].join("\n");
				return new Response(body, { status: 200 });
			},
		});
		const response = await collectModelRetryResponse(auxiliaryRetryEvents([adapter], {
			request: modelRequestFor({ provider_id: provider, model_id: "transient-fixture" }, "Survive a provider-side failure."),
			retry: { policy: { max_attempts: 3, base_delay_ms: 1, max_delay_ms: 1 }, sleep: () => undefined },
		}));
		expect(calls).toBe(2);
		expect(response.status).toBe("completed");
		expect(response.assistant_text).toBe("Recovered.");
	});

	it("classifies a provider-side stream error as retryable provider_unavailable", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai", api_key_env: "FIXTURE_MODEL_KEY", liveProviderCalls: true, readEnv: () => "fixture-key",
			fetch: async () => new Response(`data: ${JSON.stringify({ type: "error", error: { type: "server_error", code: "server_error", message: "An error occurred while processing your request." } })}\n\n`, { status: 200 }),
		});
		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor({ provider_id: "openai", model_id: "transient-fixture" }, "Fail once."),
		});
		expect(response).toMatchObject({ status: "failed", error: { code: "provider_unavailable", retryable: true, provider_error_code: "server_error" } });
	});

	it("marks OpenAI retryable HTTP errors as retryable model errors", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () =>
				new Response("rate limited", {
					status: 429,
					statusText: "Too Many Requests",
					headers: { "retry-after": "2" },
				}),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI while rate limited.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_rate_limited",
				provider_id: "openai",
				model_id: "gpt-5.5-captain",
				provider_status: 429,
				retryable: true,
				retry_after_ms: 2000,
				message: "rate limited",
			},
		});
	});

	it("maps OpenAI Responses API function calls to provider-neutral tool calls", async () => {
		const fetchCalls: Array<{ input: string | URL; init?: RequestInit }> = [];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (input, init) => {
				fetchCalls.push({ input, init });
				const body = JSON.parse(String(init?.body));
				const providerToolName = body.tools[0].name;
				return new Response(
					[
						`data: {"type":"response.output_item.done","item":{"id":"item_openai_complete","type":"function_call","call_id":"call_openai_complete","name":"${providerToolName}","arguments":"{\\"text\\":\\"OpenAI tool handoff.\\"}"}}`,
						"",
						'data: {"type":"response.completed","response":{"id":"resp_tool_1","status":"completed","usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15}}}',
						"",
						'data: {"type":"response.done","response":{"id":"resp_tool_1","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithTool(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI tool.",
			),
		});

		expect(response).toMatchObject({
			status: "completed",
			stop_reason: "tool_calls",
			tool_calls: [
				{
					tool_call_id: "call_openai_complete",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "OpenAI tool handoff." },
					provider_metadata: {
						provider_item_id: "item_openai_complete",
					},
				},
			],
		});
		const body = JSON.parse(String(fetchCalls[0]?.init?.body));
		expect(body.tools).toHaveLength(1);
		expect(body.tools[0]).toMatchObject({
			type: "function",
			description: "Registered tool ID: tool:ai_node.complete\nComplete the current AINode.",
			parameters: {
				type: "object",
				required: ["text"],
			},
		});
		expect(body.tools[0].name).toBe("m_tool_ai_node_complete_4911f732");
		expect(body.tools[0].name).not.toContain(":");
	});

	it("keeps provider tool names stable when earlier visible tools are inserted", async () => {
		const bodies: ProviderRequestBody[] = [];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return new Response(
					[
						'data: {"type":"response.completed","response":{"id":"resp_no_tool","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});
		const gatewayAdapters = [adapter];
		const oneToolRequest = modelRequestWithTool(
			{ provider_id: "openai", model_id: "gpt-5.5-captain" },
			"Use one tool.",
		);
		await generateAuxiliaryModelResponse(gatewayAdapters, { request: oneToolRequest });
		await generateAuxiliaryModelResponse(gatewayAdapters, {
			request: {
				...oneToolRequest,
				input: modelRequest("Use two tools.").input,
				tools: [customBeforeTool(), ...(oneToolRequest.tools ?? [])],
			},
		});

		const firstName = providerToolNameForDescription(
			bodies[0]?.tools,
			"Registered tool ID: tool:ai_node.complete\nComplete the current AINode.",
		);
		const secondName = providerToolNameForDescription(
			bodies[1]?.tools,
			"Registered tool ID: tool:ai_node.complete\nComplete the current AINode.",
		);
		expect(firstName).toBe("m_tool_ai_node_complete_4911f732");
		expect(secondName).toBe(firstName);
		const secondToolNames = (bodies[1]?.tools ?? [])
			.filter(isRecord)
			.map((tool) => tool.name);
		expect(new Set(secondToolNames).size).toBe(secondToolNames.length);
		for (const name of secondToolNames) {
			expect(name).toEqual(expect.stringMatching(/^[A-Za-z_][A-Za-z0-9_]*$/));
			expect(String(name).length).toBeLessThanOrEqual(64);
		}
	});

	it("accumulates OpenAI function-call argument deltas by provider item id", async () => {
		const activities: Array<{ tool_call_id: string; tool_id: string }> = [];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				const body = JSON.parse(String(init?.body));
				const providerToolName = body.tools[0].name;
				return new Response(
					[
						`data: {"type":"response.output_item.added","output_index":0,"item":{"id":"item_delta","type":"function_call","call_id":"call_delta","name":"${providerToolName}"}}`,
						"",
						'data: {"type":"response.function_call_arguments.delta","item_id":"item_delta","output_index":0,"delta":"{\\"text\\":"}',
						"",
						'data: {"type":"response.function_call_arguments.delta","item_id":"item_delta","output_index":0,"delta":"\\"Delta tool handoff.\\"}"}',
						"",
						`data: {"type":"response.output_item.done","output_index":0,"item":{"id":"item_delta","type":"function_call","call_id":"call_delta","name":"${providerToolName}"}}`,
						"",
						'data: {"type":"response.completed","response":{"id":"resp_delta","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithTool(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI tool with deltas.",
			),
			execution: { model_call_id: "model_call_openai_activity" },
			sink: {
				toolCallStarted: (activity) => {
					activities.push(activity);
				},
			},
		});

		expect(response).toMatchObject({
			status: "completed",
			stop_reason: "tool_calls",
			tool_calls: [
				{
					tool_call_id: "call_delta",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "Delta tool handoff." },
				},
			],
		});
		expect(activities).toEqual([
			expect.objectContaining({
				model_call_id: "model_call_openai_activity",
				tool_call_id: "call_delta",
				tool_id: "tool:ai_node.complete",
			}),
		]);
	});

	it("treats an OpenAI stream without a terminal event as a retryable transport interruption", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () =>
				new Response(
					'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
					{
						status: 200,
						statusText: "OK",
					},
				),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				"Call OpenAI with a truncated stream.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_unavailable",
				retryable: true,
				message:
					"OpenAI Responses API stream ended before a terminal response event.",
			},
		});
	});

	it("retries an OpenAI stream read failure and recovers", async () => {
		let fetchCalls = 0;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () => {
				fetchCalls += 1;
				if (fetchCalls === 1) {
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.error(
									new Error("The socket connection was closed unexpectedly."),
								);
							},
						}),
						{ status: 200, statusText: "OK" },
					);
				}
				return new Response(
					[
						'data: {"type":"response.output_text.delta","delta":"Recovered"}',
						"",
						'data: {"type":"response.completed","response":{"id":"resp_recovered","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await collectModelRetryResponse(auxiliaryRetryEvents([adapter],
			{
				request: modelRequestFor(
					{ provider_id: "openai", model_id: "gpt-5.5-captain" },
					"Retry a disconnected OpenAI stream.",
				),
				retry: {
					policy: { max_attempts: 2, base_delay_ms: 1, max_delay_ms: 1 },
					sleep: () => undefined,
				},
			},
		));

		expect(fetchCalls).toBe(2);
		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Recovered",
		});
	});

	it("does not retry malformed OpenAI SSE JSON", async () => {
		let fetchCalls = 0;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async () => {
				fetchCalls += 1;
				return new Response("data: {malformed-json}\n\n", {
					status: 200,
					statusText: "OK",
				});
			},
		});

		const response = await collectModelRetryResponse(auxiliaryRetryEvents([adapter],
			{
				request: modelRequestFor(
					{ provider_id: "openai", model_id: "gpt-5.5-captain" },
					"Reject a malformed OpenAI stream.",
				),
				retry: {
					policy: { max_attempts: 2, base_delay_ms: 1, max_delay_ms: 1 },
					sleep: () => undefined,
				},
			},
		));

		expect(fetchCalls).toBe(1);
		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_stream_protocol_error",
				retryable: false,
			},
		});
	});

	it("projects complete OpenAI native history without also chaining server history", async () => {
		let requestBody: ProviderRequestBody | undefined;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "openai",
			api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-test",
			fetch: async (ignoredInput, init) => {
				requestBody = JSON.parse(String(init?.body)) as ProviderRequestBody;
				return new Response(
					[
						'data: {"type":"response.completed","response":{"id":"resp_followup","status":"completed"}}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithNativeToolResult(
				{ provider_id: "openai", model_id: "gpt-5.5-captain" },
				{ ok: true, previousResponseId: "resp_previous" },
			),
		});

		expect(requestBody).not.toHaveProperty("previous_response_id");
		expect(requestBody?.input).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "function_call",
					id: "item_previous",
					call_id: "call_previous",
					name: "m0_tool_ai_node_complete_61638fb7",
					arguments: '{"text":"Previous request."}',
				}),
				expect.objectContaining({
					type: "function_call_output",
					call_id: "call_previous",
					output: "Previous tool result.",
				}),
			]),
		);
	});

	it.each([
		{ modelId: "claude-captain", supportsTemperature: true },
		{ modelId: "claude-opus-5-5", supportsTemperature: false },
		{ modelId: "claude-sonnet-5-5", supportsTemperature: false },
		{ modelId: "claude-haiku-5-5", supportsTemperature: false },
		{ modelId: "claude-fable-5-2", supportsTemperature: false },
	])("streams Anthropic Messages API text for $modelId through a mocked fetch", async ({ modelId, supportsTemperature }) => {
		const fetchCalls: Array<{ input: string | URL; init?: RequestInit }> = [];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (input, init) => {
				fetchCalls.push({ input, init });
				return new Response(
					[
						'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":11,"output_tokens":0,"cache_read_input_tokens":3,"cache_creation_input_tokens":2}}}',
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}',
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude"}}',
						"",
						'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
						"",
						'data: {"type":"message_stop"}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: {
				...modelRequestFor(
					{ provider_id: "anthropic", model_id: modelId },
					"Call Anthropic.",
				),
				inference: { temperature: 0.4, max_tokens: 512 },
			},
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Hello Claude",
			stop_reason: "stop",
			usage: {
				input_tokens: 11,
				output_tokens: 2,
				cached_input_tokens: 5,
				total_tokens: 13,
			},
			provider_metadata: {
				provider_message_id: "msg_1",
				provider_stop_reason: "end_turn",
			},
		});
		expect(fetchCalls).toHaveLength(1);
		expect(String(fetchCalls[0]?.input)).toBe(
			"https://api.anthropic.com/v1/messages",
		);
		expect(fetchCalls[0]?.init?.headers).toMatchObject({
			"x-api-key": "sk-ant-test",
			"anthropic-version": "2023-06-01",
			"content-type": "application/json",
			accept: "text/event-stream",
		});
		const body = JSON.parse(String(fetchCalls[0]?.init?.body));
		expect(body).toMatchObject({
			model: modelId,
			max_tokens: 512,
			stream: true,
			system: [expect.objectContaining({ type: "text", text: expect.stringContaining("Base."), cache_control: { type: "ephemeral" } })],
			messages: expect.arrayContaining([
				expect.objectContaining({
					role: "user",
					content: expect.stringContaining("Call Anthropic."),
				}),
			]),
		});
		if (supportsTemperature) expect(body.temperature).toBe(0.4);
		else expect(body).not.toHaveProperty("temperature");
	});

	it("maps Anthropic Messages API tool use to provider-neutral tool calls", async () => {
		const fetchCalls: Array<{ input: string | URL; init?: RequestInit }> = [];
		const activities: Array<{ tool_call_id: string; tool_id: string }> = [];
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (input, init) => {
				fetchCalls.push({ input, init });
				const body = JSON.parse(String(init?.body));
				const providerToolName = body.tools[0].name;
				return new Response(
					[
						'data: {"type":"message_start","message":{"id":"msg_tool_1","usage":{"input_tokens":13,"output_tokens":0}}}',
						"",
						`data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"${providerToolName}","input":{}}}`,
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"text\\":\\"Anthropic tool handoff.\\"}"}}',
						"",
						'data: {"type":"content_block_stop","index":0}',
						"",
						'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}',
						"",
						'data: {"type":"message_stop"}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithTool(
				{ provider_id: "anthropic", model_id: "claude-captain" },
				"Call Anthropic tool.",
			),
			execution: { model_call_id: "model_call_anthropic_activity" },
			sink: {
				toolCallStarted: (activity) => {
					activities.push(activity);
				},
			},
		});
		if (response.status !== "completed") {
			throw new Error(
				`Expected Anthropic tool call completion: ${response.error?.message}`,
			);
		}

		expect(response).toMatchObject({
			status: "completed",
			stop_reason: "tool_calls",
			tool_calls: [
				{
					tool_call_id: "toolu_1",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "Anthropic tool handoff." },
				},
			],
			usage: {
				input_tokens: 13,
				output_tokens: 3,
				total_tokens: 16,
			},
		});
		expect(activities).toEqual([
			expect.objectContaining({
				model_call_id: "model_call_anthropic_activity",
				tool_call_id: "toolu_1",
				tool_id: "tool:ai_node.complete",
			}),
		]);
		const body = JSON.parse(String(fetchCalls[0]?.init?.body));
		expect(body.tools).toHaveLength(1);
		expect(body.tools[0]).toMatchObject({
			description: "Registered tool ID: tool:ai_node.complete\nComplete the current AINode.",
			input_schema: {
				type: "object",
				required: ["text"],
			},
		});
		expect(body.tools[0].name).toBe("m_tool_ai_node_complete_4911f732");
		expect(body.tools[0].name).not.toContain(":");
	});

	it("projects Anthropic native tool_result blocks for failed tool-result followups", async () => {
		let requestBody: ProviderRequestBody | undefined;
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async (ignoredInput, init) => {
				requestBody = JSON.parse(String(init?.body)) as ProviderRequestBody;
				return new Response(
					[
						'data: {"type":"message_start","message":{"id":"msg_followup","usage":{"input_tokens":10,"output_tokens":0}}}',
						"",
						'data: {"type":"message_stop"}',
						"",
					].join("\n"),
					{ status: 200, statusText: "OK" },
				);
			},
		});

		await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestWithNativeToolResult(
				{ provider_id: "anthropic", model_id: "claude-captain" },
				{ ok: false },
			),
		});

		const toolUseIndex = requestBody?.messages?.findIndex(isToolUseMessage);
		expect(toolUseIndex).toBeGreaterThanOrEqual(0);
		const index = toolUseIndex ?? -1;
		expect(requestBody?.messages?.[index]).toMatchObject({
			role: "assistant",
			content: [
				{
					type: "tool_use",
					id: "call_previous",
					name: "m0_tool_ai_node_complete_61638fb7",
					input: { text: "Previous request." },
				},
			],
		});
		expect(requestBody?.messages?.[index + 1]).toMatchObject({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "call_previous",
					content: "Previous tool result.",
					is_error: true,
				},
			],
		});
	});

	it("maps Anthropic stream error events to provider stream errors", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async () =>
				new Response(
					'data: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n',
					{ status: 200, statusText: "OK" },
				),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "anthropic", model_id: "claude-captain" },
				"Call Anthropic and fail.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_unavailable",
				provider_id: "anthropic",
				model_id: "claude-captain",
				provider_error_code: "overloaded_error",
				retryable: true,
				message: "overloaded",
			},
		});
	});

	it("marks Anthropic retryable HTTP errors as retryable model errors", async () => {
		const adapter = new HttpModelProviderAdapter({
			provider_id: "anthropic",
			api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			liveProviderCalls: true,
			readEnv: () => "sk-ant-test",
			fetch: async () =>
				new Response("overloaded", {
					status: 503,
					statusText: "Service Unavailable",
					headers: { "retry-after": "3" },
				}),
		});

		const response = await generateAuxiliaryModelResponse([adapter], {
			request: modelRequestFor(
				{ provider_id: "anthropic", model_id: "claude-captain" },
				"Call Anthropic while overloaded.",
			),
		});

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "provider_unavailable",
				provider_id: "anthropic",
				model_id: "claude-captain",
				provider_status: 503,
				retryable: true,
				retry_after_ms: 3000,
				message: "overloaded",
			},
		});
	});

	it("keeps explicit fake adapters deterministic when the factory has real provider config", async () => {
		const adapters = createRuntimeModelProviderAdapters({
			runtimeConfig: modelRuntimeConfig(),
			adapters: [
				new FakeProviderAdapter({
					id: "openai",
					scripts: [
						{
							script_id: "fake_openai_override",
							events: [{ kind: "text_delta", text: "Factory fake override." }],
						},
					],
				}),
			],
			readEnv() {
				throw new Error("fake adapter must not read provider credentials");
			},
		});

		const response = await generateAuxiliaryModelResponse(adapters, {
			request: modelRequestFor(
				{ provider_id: "openai", model_id: "gpt-5.5-flow" },
				"Use the explicit fake adapter.",
			),
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "Factory fake override.",
		});
	});
});

function modelRequest(text: string): ModelRequest {
	return buildStaticAINodeModelRequest({
		model: { provider_id: "fake", model_id: "deterministic" },
		requestProvenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "agent",
		},
		baseInstructions: "Base.",
		actorDefinition: { actorKind: "captain_agent", text: "Captain." },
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

function captainProviderPayloadRequest(
	providerId: "openai" | "anthropic",
): ModelRequest {
	return buildCaptainModelRequest(
		{
			model: {
				provider_id: providerId,
				model_id: providerId === "openai" ? "gpt-captain" : "claude-captain",
			},
		},
		{
			sessionId: "session_captain_payload",
			projectRoot: "/project",
			messageText: "Current user payload message.",
			history: [
				{ role: "user", text: "Earlier user payload message." },
				{ role: "assistant", text: "Earlier Captain payload reply." },
			],
			toolResultFollowups: [
				{
					toolCallId: "call_payload",
					toolId: "tool:file.read",
					ok: true,
					summary: "Payload tool result.",
					modelText: "Payload tool result text.",
					toolArguments: { path: "payload.txt" },
					providerMetadata: {
						provider_tool_name: "m0_tool_file_read_payload",
						provider_call_id: "call_payload",
						provider_item_id: "item_payload",
					},
				},
			],
			tools: [],
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_captain",
				turnId: "turn_captain_payload",
			},
		},
	);
}

function providerPayloadSnapshot(
	bodies: Record<"openai" | "anthropic", Record<string, JsonValue>>,
) {
	return {
		openai: {
			top_level_keys: Object.keys(bodies.openai).sort(),
			input: bodies.openai.input,
		},
		anthropic: {
			top_level_keys: Object.keys(bodies.anthropic).sort(),
			messages: bodies.anthropic.messages,
		},
	};
}

function countExactText(haystack: unknown, needle: string): number {
	if (!needle) return 0;
	if (typeof haystack === "string") {
		return haystack.split(needle).length - 1;
	}
	if (Array.isArray(haystack)) {
		return haystack.reduce(
			(count, value) => count + countExactText(value, needle),
			0,
		);
	}
	if (haystack && typeof haystack === "object") {
		return Object.values(haystack).reduce(
			(count, value) => count + countExactText(value, needle),
			0,
		);
	}
	return 0;
}

function modelRequestFor(model: ModelProviderRef, text: string): ModelRequest {
	// Limits always belong to the request's own model; the fixture request was built for a fake model.
	const { limits: ignoredFixtureLimits, ...base } = modelRequest(text);
	return {
		...base,
		model,
	};
}

function modelRequestWithTool(
	model: ModelProviderRef,
	text: string,
): ModelRequest {
	return {
		...modelRequestFor(model, text),
		tools: [
			{
				id: "tool:ai_node.complete",
				display_name: "Complete AINode",
				description: "Complete the current AINode.",
				kind: "framework",
				input_schema: {
					type: "object",
					required: ["text"],
					properties: {
						text: { type: "string" },
					},
					additionalProperties: false,
				},
				annotations: { framework_control: true },
			},
		],
	};
}

function hostedWebSearchToolSpec(): NonNullable<ModelRequest["tools"]>[number] {
	return {
		id: "tool:web.search",
		display_name: "Search the public Web",
		description: "Search current public Web sources.",
		kind: "web",
		input_schema: { type: "object", additionalProperties: false },
		provider_execution: {
			kind: "provider_hosted",
			provider_id: "openai",
			tool_type: "web_search",
			external_web_access: true,
			filters: {
				allowed_domains: ["example.com"],
			},
		},
	};
}

function customBeforeTool(): ModelToolSpec {
	return {
		id: "tool:custom.before",
		display_name: "Before",
		description: "A tool inserted before the framework tool.",
		kind: "builtin",
		input_schema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	};
}

function modelRequestWithNativeToolResult(
	model: ModelProviderRef,
	options: { ok: boolean; previousResponseId?: string },
): ModelRequest {
	const request = modelRequestWithTool(model, "Use previous tool result.");
	return {
		...request,
		input: [
			...request.input,
			{
				kind: "tool_result",
				role_hint: "tool",
				layer: "owning_actor_history",
				title: "Tool result followup: tool:ai_node.complete",
				text: [
					"Tool: tool:ai_node.complete",
					"Tool call id: call_previous",
					`ok: ${options.ok ? "true" : "false"}`,
					"Model text:\nPrevious tool result.",
				].join("\n"),
				priority: 7,
				tool_result: {
					toolCallId: "call_previous",
					toolId: "tool:ai_node.complete",
					ok: options.ok,
					modelText: "Previous tool result.",
					toolArguments: { text: "Previous request." },
					providerMetadata: {
						provider_tool_name: "m0_tool_ai_node_complete_61638fb7",
						provider_call_id: "call_previous",
						provider_item_id: "item_previous",
						...(options.previousResponseId
							? { provider_response_id: options.previousResponseId }
							: {}),
					},
				},
			} satisfies ModelInputItem,
		],
	};
}

function isToolUseMessage(message: unknown): boolean {
	if (!isRecord(message)) return false;
	const content = message.content;
	if (!Array.isArray(content)) return false;
	const first = content[0];
	return isRecord(first) && first.type === "tool_use";
}

function providerToolNameForDescription(
	tools: unknown[] | undefined,
	description: string,
): unknown {
	return tools
		?.filter(isRecord)
		.find((tool) => tool.description === description)?.name;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelRuntimeConfig(): NonNullable<
	RuntimeModelAdapterFactoryInput["runtimeConfig"]
> {
	const resolved = resolveModelRuntimeConfig({
		default_provider_id: "openai",
		providers: {
			openai: {
				model_id: "gpt-5.5-flow",
				api_key_env: "NIMBLINGS_OPENAI_API_KEY",
			},
			anthropic: {
				model_id: "claude-captain",
				api_key_env: "NIMBLINGS_ANTHROPIC_API_KEY",
			},
		},
		flow_runtime: {
			provider_id: "openai",
		},
		captain_graph_generator: {
			provider_id: "anthropic",
		},
	});
	if (!resolved.ok) {
		throw new Error(
			`Expected model runtime config to resolve: ${resolved.diagnostics
				.map((diagnostic) => diagnostic.message)
				.join(", ")}`,
		);
	}
	return resolved.config;
}

function writeCodexAuthHome(): string {
	const codexHome = mkdtempSync(join(tmpdir(), "nimblings-real-provider-codex-"));
	writeFileSync(
		join(codexHome, "auth.json"),
		JSON.stringify({
			auth_mode: "chatgpt",
			OPENAI_API_KEY: null,
			tokens: {
				access_token: "codex-access-token",
				refresh_token: "codex-refresh-token",
				account_id: "account-codex",
				id_token: {
					chatgpt_account_id: "account-codex",
					chatgpt_data_residency: "us",
					chatgpt_account_is_fedramp: true,
					raw_jwt: "id-token",
				},
			},
			last_refresh: "2026-05-21T00:00:00.000Z",
		}),
		"utf8",
	);
	return codexHome;
}

/** Connects adapters to the production retry loop; every retry decision is the loop's. */
function auxiliaryRetryEvents(
	adapters: readonly ModelProviderAdapter[],
	input: StreamModelCallInput & { retry?: ModelRetryExecutionOptions },
): AsyncIterable<ModelRetryExecutionEvent> {
	const { retry, ...call } = input;
	return executeModelRetry({
		cancellation: call.cancellation,
		target: call.request.provenance,
		...(retry ? { retry } : {}),
		runAttempt: (attempt) => generateAuxiliaryModelResponse(adapters, {
			...call,
			execution: modelRetryExecutionContextForAttempt(call.execution, attempt),
		}),
	});
}
