import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { resolveModelRuntimeConfig } from "../../../../../config";
import {
	applyRemoteModelLimits,
	applySettingsModelLimits,
	clearRemoteModelLimits,
	parseModelLimitsOverrides,
	type InputImageResolver,
	type ModelInputContentPart,
	type ModelInputImagePart,
} from "../../../../../core";
import { parseCodexModelCatalog } from "../../../../../codexAccount";
import {
	HttpModelProviderAdapter,
	RecordedProviderAdapter,
	createRuntimeModelProviderAdapters,
	generateDurableModel,
	generateDurableModelWithRetry,
	hashModelRequest,
	normalizeModelRequestForRecording,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import type {
	ModelProviderFetch,
	ModelInputItem,
	ModelRequest,
} from "../../../../../model";
import {
	openAiResponsesRequestBody,
	codexChatGptTransportModelId,
} from "../../../../../model/providers/openai/responsesRequestBody";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import {
	prepareModelInputImages,
	validateImageWireBudget,
} from "../../../../../model/modelInputImages";

type Family = "openai" | "anthropic";
const bytes = new TextEncoder().encode(
	"image fixture bytes: no disk or provider",
);
const image: ModelInputImagePart = {
	type: "image",
	artifact_id: `artifact_${"a".repeat(32)}`,
	sha256: createHash("sha256").update(bytes).digest("hex"),
	mime: "image/png",
	size_bytes: bytes.length,
	width: 1,
	height: 1,
	detail: "high",
	source_item_id: `item_${"b".repeat(32)}`,
	part_ordinal: 1,
};
const label = "[Attachment id=" + image.artifact_id + " mime=image/png size=" + bytes.length + " dimensions=1x1]";
const resolver: InputImageResolver = async (part) => ({ bytes, ...part });
const model = (family: Family) =>
	family === "openai" ? "gpt-6-astra" : "claude-opus-5";
function item(content: ModelInputContentPart[]): ModelInputItem {
	return {
		kind: "history",
		layer: "owning_actor_history",
		priority: 1,
		role_hint: "user",
		title: "Current",
		text: "DO NOT SEND THIS PROJECTION",
		content,
		provenance: { component: "messages" },
	};
}
function request(
	family: Family,
	content: ModelInputContentPart[] = [
		{ type: "text", text: "before" },
		image,
		{ type: "text", text: "after" },
		{ ...image, part_ordinal: 3, detail: "low" },
	],
): ModelRequest {
	return {
		model: { provider_id: family, model_id: model(family) },
		input: [item(content)],
		provenance: {},
	};
}
function response(family: Family): Response {
	const events =
		family === "openai"
			? [
					{
						type: "response.completed",
						response: { id: "response_fixture", status: "completed" },
					},
				]
			: [
					{
						type: "message_start",
						message: {
							id: "message_fixture",
							usage: { input_tokens: 1, output_tokens: 1 },
						},
					},
					{ type: "message_delta", delta: { stop_reason: "end_turn" } },
					{ type: "message_stop" },
				];
	return new Response(
		events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""),
		{ status: 200 },
	);
}
function adapter(
	family: Family,
	fetch: ModelProviderFetch = vi.fn(async () => response(family)),
) {
	return new HttpModelProviderAdapter({
		provider_id: family,
		api_key_env: "TEST_KEY",
		liveProviderCalls: true,
		readEnv: () => "fixture-key",
		fetch,
	});
}
const toolResult: ModelInputItem = {
	kind: "tool_result",
	role_hint: "tool",
	layer: "owning_actor_history",
	priority: 1,
	text: "result",
	tool_result: {
		toolId: "tool:read",
		toolCallId: "call_previous",
		ok: true,
		modelText: "previous result",
		contentRefs: [],
		toolArguments: { path: "sample.txt" },
		providerMetadata: {
			provider_call_id: "call_previous",
			provider_tool_name: "read",
		},
	},
};

describe("ordered model image transport", () => {
	it.each<Family>(["openai", "anthropic"])(
		"preserves %s T-I-T-I, exact detail and native pair adjacency without projection",
		async (family) => {
			let wire: Record<string, unknown> = {};
			const fetch = vi.fn(async (ignoredUrl: unknown, init?: RequestInit) => {
				wire = JSON.parse(String(init?.body));
				return response(family);
			});
			const req = request(family);
			req.input = [toolResult, ...req.input];
			const persistence = createInMemoryModelCallPersistence();
			expect(
				(
					await generateDurableModel({
						request: req,
						adapter: adapter(family, fetch),
						persistence,
						imageResolver: resolver,
					})
				).status,
			).toBe("completed");
			const messages = (wire.input ?? wire.messages) as Record<
				string,
				unknown
			>[];
			expect(messages).toHaveLength(family === "openai" ? 3 : 2);
			const base64 = Buffer.from(bytes).toString("base64");
			if (family === "openai") {
				expect(messages.slice(0, 2)).toMatchObject([
					{ type: "function_call", call_id: "call_previous" },
					{ type: "function_call_output", call_id: "call_previous" },
				]);
				expect(messages[2]).toEqual({
					role: "user",
					content: [
						{ type: "input_text", text: "before" },
						{ type: "input_text", text: label },
						{
							type: "input_image",
							image_url: `data:image/png;base64,${base64}`,
							detail: "high",
						},
						{ type: "input_text", text: "after" },
						{ type: "input_text", text: label },
						{
							type: "input_image",
							image_url: `data:image/png;base64,${base64}`,
							detail: "low",
						},
					],
				});
			} else {
				expect(messages[0]).toMatchObject({
					role: "assistant",
					content: [{ type: "tool_use", id: "call_previous" }],
				});
				expect(messages[1]).toEqual({
					role: "user",
					content: [
						expect.objectContaining({ type: "tool_result", tool_use_id: "call_previous" }),
						{ type: "text", text: "before" },
						{ type: "text", text: label },
						{
							type: "image",
							source: { type: "base64", media_type: "image/png", data: base64 },
						},
						{ type: "text", text: "after" },
						{ type: "text", text: label },
						{
							type: "image",
							source: { type: "base64", media_type: "image/png", data: base64 },
						},
					],
				});
			}
			expect(JSON.stringify(wire)).not.toContain("DO NOT SEND");
			expect(JSON.stringify(wire)).not.toContain("Current");
			expect(JSON.stringify(persistence)).not.toContain(base64);
			expect(persistence.events[0]?.event_type).toBe(
				"model.model_call.started",
			);
		},
	);

	it.each<Family>(["openai", "anthropic"])(
		"keeps image-only %s user input",
		async (family) => {
			let wire = "";
			const fetch = vi.fn(async (ignoredUrl: unknown, init?: RequestInit) => {
				wire = String(init?.body);
				return response(family);
			});
			expect(
				(
					await generateDurableModel({
						request: request(family, [image]),
						adapter: adapter(family, fetch),
						persistence: createInMemoryModelCallPersistence(),
						imageResolver: resolver,
					})
				).status,
			).toBe("completed");
			expect(wire).toContain(Buffer.from(bytes).toString("base64"));
			expect(wire).not.toContain("DO NOT SEND");
		},
	);

	it.each<Family>(["openai", "anthropic"])(
		"keeps %s debug snapshots and echoed errors free of encoded bytes",
		async (family) => {
			for (const error of [false, true, "truncated", "throw"] as const) {
				const persistence = createInMemoryModelCallPersistence();
				const fetch = vi.fn(async (ignoredUrl: unknown, init?: RequestInit) => {
					const body = String(init?.body);
					if (error === "throw") throw new Error(body);
					if (error)
						return new Response(
							error === "truncated"
								? body.slice(0, body.indexOf("base64") + 25)
								: body,
							{ status: 400 },
						);
					return response(family);
				});
				const result = await generateDurableModel({
					request: request(family),
					adapter: adapter(family, fetch),
					persistence,
					imageResolver: resolver,
					persistProviderDebugPayloads: true,
				});
				expect(result.status).toBe(error ? "failed" : "completed");
				const saved = JSON.stringify({ persistence, result });
				expect(saved).not.toContain(
					Buffer.from(bytes).toString("base64").slice(0, 12),
				);
				expect(saved).not.toContain("data:image");
				expect(saved).toContain(image.sha256);
				expect(
					persistence.artifacts.some(
						(artifact) => artifact.role === "model.provider.request",
					),
				).toBe(true);
			}
		},
	);

	it("validates every part and selected-model capability before resolver, allocation, or start", async () => {
		const cases = [
			{
				mutate: (req: ModelRequest) => {
					req.model.provider_id = "anthropic";
				},
				pattern: /does not accept images according to its model definition/,
			},
			{
				mutate: (req: ModelRequest) => {
					req.model.model_id = "unknown-alias";
				},
				pattern: /does not accept images according to its model definition/,
			},
			{
				mutate: (req: ModelRequest) => {
					req.input[0]!.role_hint = "developer";
				},
				pattern: /user message/,
			},
			{
				mutate: (req: ModelRequest) => {
					req.input[0]!.content = [
						image,
						{ ...image, mime: "image/gif" } as unknown as ModelInputImagePart,
					];
				},
				pattern: /metadata/,
			},
			{
				mutate: (req: ModelRequest) => {
					req.input[0]!.content = [
						{
							...image,
							url: "https://invalid.example/image",
						} as ModelInputImagePart,
					];
				},
				pattern: /metadata/,
			},
		];
		for (const fixture of cases) {
			const req = request("openai");
			fixture.mutate(req);
			const persistence = createInMemoryModelCallPersistence();
			const allocate = vi.spyOn(persistence, "allocateIds");
			const resolve = vi.fn(resolver);
			const fetch = vi.fn(async () => response("openai"));
			const result = await generateDurableModel({
				request: req,
				adapter: adapter("openai", fetch),
				persistence,
				imageResolver: resolve,
			});
			expect(result).toMatchObject({
				status: "failed",
				error: { retryable: false },
			});
			expect(result.error?.message).toMatch(fixture.pattern);
			expect(resolve).not.toHaveBeenCalled();
			expect(allocate).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
			expect(persistence.events).toEqual([]);
		}
	});

	it.each([
		"missing",
		"hash",
		"source",
		"mime",
		"bytes",
		"size",
		"throw",
		"mutates_locator",
	])(
		"rejects %s image resolution before ModelCall allocation",
		async (fault) => {
			const persistence = createInMemoryModelCallPersistence();
			const allocate = vi.spyOn(persistence, "allocateIds");
			const bad: InputImageResolver = async (part) => {
				if (fault === "mutates_locator") part.sha256 = "c".repeat(64);
				if (fault === "throw")
					throw new Error(Buffer.from(bytes).toString("base64"));
				return {
					...part,
					bytes: fault === "bytes" ? new Uint8Array(bytes.length) : bytes,
					...(fault === "hash" ? { sha256: "c".repeat(64) } : {}),
					...(fault === "source" ? { source_item_id: "other_item" } : {}),
					...(fault === "mime" ? { mime: "image/jpeg" as const } : {}),
					...(fault === "size" ? { size_bytes: 1 } : {}),
				};
			};
			const result = await generateDurableModel({
				request: request("openai"),
				adapter: adapter("openai"),
				persistence,
				imageResolver: fault === "missing" ? undefined : bad,
			});
			expect(result.status).toBe("failed");
			expect(allocate).not.toHaveBeenCalled();
			expect(persistence.events).toEqual([]);
			expect(JSON.stringify(result)).not.toContain(
				Buffer.from(bytes).toString("base64"),
			);
		},
	);

	it("rejects provider limits before reading any accepted bytes, including the full JSON envelope", async () => {
		const fixtures: ModelInputImagePart[][] = [
			[{ ...image, size_bytes: 7_500_001 }],
			Array.from({ length: 5 }, () => ({ ...image, size_bytes: 5_000_000 })),
			[{ ...image, width: 8001 }],
			Array.from({ length: 21 }, () => ({ ...image, width: 2001 })),
			Array.from({ length: 101 }, () => image),
		];
		for (const parts of fixtures) {
			const persistence = createInMemoryModelCallPersistence();
			const allocate = vi.spyOn(persistence, "allocateIds");
			const resolve = vi.fn(resolver);
			const result = await generateDurableModel({
				request: request("anthropic", parts),
				adapter: adapter("anthropic"),
				persistence,
				imageResolver: resolve,
			});
			expect(result.status).toBe("failed");
			expect(resolve).not.toHaveBeenCalled();
			expect(allocate).not.toHaveBeenCalled();
		}
		expect(() =>
			validateImageWireBudget("anthropic", [{ ...image, size_bytes: 3 }], {
				text: "x".repeat(32_000_000 - 15),
			}),
		).not.toThrow();
		expect(() =>
			validateImageWireBudget("anthropic", [{ ...image, size_bytes: 3 }], {
				text: "x".repeat(32_000_000 - 14),
			}),
		).toThrow(/payload limit/);
	});

	it("reads image input from each model's definition, not from a separate provider list", () => {
		const config = resolveModelRuntimeConfig({
			default_provider_id: "openai",
			providers: { openai: { model_id: "gpt-6.1-sol" } },
		});
		expect(config.diagnostics).toEqual([]);
		const provider = createRuntimeModelProviderAdapters({
			runtimeConfig: config.ok ? config.config : undefined,
		})[0]!;
		const reads = (modelId: string) => provider.capabilities({ provider_id: "openai", model_id: modelId }).image_input;
		// Built-in table, family prefixes included; an unknown model reads no images.
		expect(reads("gpt-6.1-sol")).toBe(true);
		expect(reads("gpt-6.1-sol-preview")).toBe(true);
		expect(reads("custom-vision")).toBe(false);
		expect(provider.capabilities({ provider_id: "anthropic", model_id: "gpt-6.1-sol" }).image_input).toBe(false);
		// The Codex catalog's input_modalities and Settings models.limits are the same definition.
		expect(parseCodexModelCatalog({ models: [
			{ slug: "with-images", input_modalities: ["text", "image"] },
			{ slug: "text-only", input_modalities: ["text"] },
			{ slug: "unstated" },
		] })).toEqual([
			{ model_id: "with-images", image_input: true },
			{ model_id: "text-only", image_input: false },
			{ model_id: "unstated" },
		]);
		try {
			applyRemoteModelLimits([{ model_id: "gpt-6.1-sol", image_input: false }]);
			expect(reads("gpt-6.1-sol")).toBe(false);
			const settings = parseModelLimitsOverrides({ "custom-vision": { image_input: true }, other: { image_input: "yes" } });
			expect(settings.diagnostics).toContainEqual(expect.objectContaining({ code: "models.image_input.invalid" }));
			applySettingsModelLimits(settings.overrides);
			expect(reads("custom-vision")).toBe(true);
		} finally {
			clearRemoteModelLimits();
			applySettingsModelLimits(undefined);
		}
		// The old per-provider list is an unsupported provider field like any other unknown key.
		expect(
			resolveModelRuntimeConfig({
				providers: { openai: { model_id: "custom", image_input_models: { custom: true } } },
			}).diagnostics,
		).toContainEqual({
			code: "model_runtime.provider_field_unsupported",
			message: "Unsupported openai provider config field: image_input_models",
			path: "models.providers.openai.image_input_models",
		});
		expect(
			new FakeProviderAdapter().capabilities({
				provider_id: "fake",
				model_id: "test",
			}).image_input,
		).toBe(false);
		expect(
			new RecordedProviderAdapter({
				recordings: [],
				imageInput: true,
			}).capabilities({ provider_id: "recorded", model_id: "test" })
				.image_input,
		).toBe(true);
	});

	it("binds resolution to the exact request and carries the resolver through retries", async () => {
		const req = request("openai");
		const provider = adapter("openai");
		const resolvedImages = await prepareModelInputImages(
			req,
			provider,
			resolver,
		);
		const direct = [];
		for await (const event of provider.stream({
			request: structuredClone(req),
			resolvedImages,
		}))
			direct.push(event);
		expect(direct).toMatchObject([
			{ kind: "failed", error: { code: "adapter_configuration_error" } },
		]);
		let calls = 0;
		const fetch = vi.fn(async () =>
			++calls === 1
				? new Response("retry", { status: 503 })
				: response("openai"),
		);
		const resolve = vi.fn(resolver);
		const result = await generateDurableModelWithRetry({
			request: req,
			adapter: adapter("openai", fetch),
			persistence: createInMemoryModelCallPersistence(),
			imageResolver: resolve,
			retry: { policy: { max_attempts: 2 }, sleep: () => undefined },
		});
		expect(result.status).toBe("completed");
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(resolve).toHaveBeenCalledTimes(4);
	});

	it("normalizes only explicit image identities while retaining order, hashes, detail and text", () => {
		const req = request("openai");
		const normalized = normalizeModelRequestForRecording(req);
		expect(normalized.report.rules).toContainEqual(
			expect.objectContaining({
				rule_id: "image_input_reference",
				replacement_count: 4,
			}),
		);
		expect(JSON.stringify(normalized.value)).toContain("artifact_<generated>");
		expect(JSON.stringify(normalized.value)).toContain(image.sha256);
		const newIds = request("openai", [
			{ type: "text", text: "before" },
			{
				...image,
				artifact_id: `artifact_${"c".repeat(32)}`,
				source_item_id: `item_${"d".repeat(32)}`,
			},
			{ type: "text", text: "after" },
			{
				...image,
				artifact_id: `artifact_${"c".repeat(32)}`,
				source_item_id: `item_${"d".repeat(32)}`,
				part_ordinal: 3,
				detail: "low",
			},
		]);
		expect(hashModelRequest(req)).toBe(hashModelRequest(newIds));
		for (const mutate of [
			(parts: ModelInputContentPart[]) => {
				parts.reverse();
			},
			(parts: ModelInputContentPart[]) => {
				parts[1] = { ...image, detail: "low" };
			},
			(parts: ModelInputContentPart[]) => {
				parts[1] = { ...image, sha256: "c".repeat(64) };
			},
			(parts: ModelInputContentPart[]) => {
				parts[1] = { ...image, part_ordinal: 2 };
			},
			(parts: ModelInputContentPart[]) => {
				parts[0] = { type: "text", text: "changed" };
			},
		]) {
			const modified = structuredClone(req);
			const target = modified.input[0];
			const content = target?.content?.slice();
			if (!content || !target) throw new Error("Missing fixture content.");
			mutate(content);
			target.content = content;
			expect(hashModelRequest(modified)).not.toBe(hashModelRequest(req));
		}
	});
	it("keeps user pixels outside Codex instruction extraction and treats typed text as authoritative", async () => {
		const req = request("openai", [image]);
		req.model.model_id = "gpt-5.6";
		req.input = [
			{
				kind: "instruction",
				role_hint: "developer",
				layer: "base_instructions",
				priority: 1,
				text: "STALE SYSTEM PROJECTION",
				title: "Stale title",
				content: [{ type: "text", text: "Exact system content" }],
			},
			...req.input,
		];
		const provider = adapter("openai");
		const resolvedImages = await prepareModelInputImages(
			req,
			provider,
			resolver,
		);
		const body = openAiResponsesRequestBody(
			{ request: req, resolvedImages },
			createProviderToolMappings(req.tools),
			{
				requireInstructions: true,
				storeFalse: true,
				omitMaxOutputTokens: true,
				modelId: codexChatGptTransportModelId(req.model.model_id),
			},
		);
		expect(body.instructions).toBe("Exact system content");
		expect(body.model).toBe("gpt-5.6-sol");
		expect(body.input).toEqual([
			{
				role: "user",
				content: [
					{ type: "input_text", text: label },
					{
						type: "input_image",
						image_url: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
						detail: "high",
					},
				],
			},
		]);
		expect(JSON.stringify(body)).not.toContain("PROJECTION");
	});

	it("copies resolver-owned bytes before later mutation and rejects changed locator metadata", async () => {
		const req = request("openai", [image]);
		const supplied = Uint8Array.from(bytes);
		const provider = adapter("openai");
		const resolvedImages = await prepareModelInputImages(
			req,
			provider,
			async (part) => ({ ...part, bytes: supplied }),
		);
		supplied.fill(0);
		const body = openAiResponsesRequestBody(
			{ request: req, resolvedImages },
			createProviderToolMappings(req.tools),
		);
		expect(JSON.stringify(body)).toContain(
			Buffer.from(bytes).toString("base64"),
		);
		req.input = [item([{ ...image, detail: "low" }])];
		expect(() =>
			openAiResponsesRequestBody(
				{ request: req, resolvedImages },
				createProviderToolMappings(req.tools),
			),
		).toThrow(/request|ModelRequest/);
	});
});
