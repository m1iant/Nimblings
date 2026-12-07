import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ResolvedModelProviderConfig } from "../../../../../config";
import {
	OPENAI_IMAGE_MODEL,
	createConfiguredOpenAiImageBackend,
} from "../../../../../tools";

const PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) {
		removeTempRoot(root);
	}
});

describe("configured OpenAI Images backend", () => {
	it("uses a directly configured API Key without reading environment credentials", async () => {
		let authorization: string | null = null;
		const backend = createConfiguredOpenAiImageBackend({
			provider: {
				...apiKeyProvider(),
				authSource: "api_key",
				apiKey: "direct-test-key",
			},
			readEnv: () => {
				throw new Error("Direct key must take precedence");
			},
			fetch: async (ignoredUrl, init) => {
				authorization = new Headers(init?.headers).get("authorization");
				return imageResponse();
			},
		});
		await backend.render(
			{
				model: OPENAI_IMAGE_MODEL,
				prompt: "Test",
				references: [],
				turnId: "direct_key",
			},
			{ signal: new AbortController().signal },
		);
		expect(authorization).toBe("Bearer direct-test-key");
	});

	it("uses the official generation endpoint with API-key auth", async () => {
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		const backend = createConfiguredOpenAiImageBackend({
			provider: apiKeyProvider(),
			readEnv: () => "secret-key",
			fetch: async (url, init) => {
				capturedUrl = String(url);
				capturedInit = init;
				return imageResponse();
			},
		});

		const result = await backend.render(
			{
				model: OPENAI_IMAGE_MODEL,
				prompt: "A lighthouse",
				references: [],
				turnId: "turn_generation",
			},
			{ signal: new AbortController().signal },
		);

		expect(result).toEqual({ mime: "image/png", bytes: PNG_BYTES });
		expect(capturedUrl).toBe("https://api.openai.com/v1/images/generations");
		expect(capturedInit?.headers).toMatchObject({
			authorization: "Bearer secret-key",
			"content-type": "application/json",
			"x-codex-image-turn-id": "turn_generation",
		});
		expect(JSON.parse(String(capturedInit?.body))).toEqual({
			model: "gpt-image-2",
			output_format: "png",
			prompt: "A lighthouse",
			background: "auto",
			quality: "auto",
			size: "auto",
		});
	});

	it("uses a custom API-key endpoint/model and prevents Codex credentials reaching it", async () => {
		let capturedUrl = "";
		let capturedModel: unknown;
		const backend = createConfiguredOpenAiImageBackend({
			provider: apiKeyProvider(),
			apiBaseUrl: "https://images.example/v1/",
			readEnv: () => "test-secret",
			fetch: async (url, init) => {
				capturedUrl = String(url);
				capturedModel = JSON.parse(String(init?.body)).model;
				return imageResponse();
			},
		});
		await backend.render(
			{
				model: "compatible-model",
				prompt: "Test",
				references: [],
				turnId: "turn_custom",
			},
			{ signal: new AbortController().signal },
		);
		expect(capturedUrl).toBe("https://images.example/v1/images/generations");
		expect(capturedModel).toBe("compatible-model");
		expect(() =>
			createConfiguredOpenAiImageBackend({
				provider: codexProvider(),
				apiBaseUrl: "https://images.example/v1",
			}),
		).toThrow("requires API key authentication");
	});

	it("uses multipart image[] inputs for the public edits endpoint", async () => {
		let capturedUrl = "";
		let capturedBody: FormData | undefined;
		let capturedHeaders: HeadersInit | undefined;
		const backend = createConfiguredOpenAiImageBackend({
			provider: apiKeyProvider(),
			readEnv: () => "secret-key",
			fetch: async (url, init) => {
				capturedUrl = String(url);
				capturedBody = init?.body as FormData;
				capturedHeaders = init?.headers;
				return imageResponse();
			},
		});

		await backend.render(
			{
				model: OPENAI_IMAGE_MODEL,
				prompt: "Make it dusk",
				references: [
					{ mime: "image/png", bytes: PNG_BYTES, name: "source.png" },
				],
				turnId: "turn_edit",
			},
			{ signal: new AbortController().signal },
		);

		expect(capturedUrl).toBe("https://api.openai.com/v1/images/edits");
		expect(capturedHeaders).not.toMatchObject({
			"content-type": "application/json",
		});
		expect(capturedBody?.get("model")).toBe("gpt-image-2");
		expect(capturedBody?.get("prompt")).toBe("Make it dusk");
		expect(capturedBody?.getAll("image[]")).toHaveLength(1);
		expect(capturedBody?.get("image[]")).toBeInstanceOf(Blob);
	});

	it("reuses Codex ChatGPT auth and sends JSON data URLs to its Images path", async () => {
		const codexHome = temporaryCodexHome();
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		const backend = createConfiguredOpenAiImageBackend({
			provider: codexProvider(),
			codexHome,
			fetch: async (url, init) => {
				capturedUrl = String(url);
				capturedInit = init;
				return imageResponse();
			},
		});

		await backend.render(
			{
				model: OPENAI_IMAGE_MODEL,
				prompt: "Add a moon",
				references: [
					{ mime: "image/png", bytes: PNG_BYTES, name: "source.png" },
				],
				turnId: "turn_codex_edit",
			},
			{ signal: new AbortController().signal },
		);

		expect(capturedUrl).toBe(
			"https://chatgpt.com/backend-api/codex/images/edits",
		);
		expect(capturedInit?.headers).toMatchObject({
			authorization: expect.stringMatching(/^Bearer header\./),
			"ChatGPT-Account-ID": "account-test",
			"content-type": "application/json",
		});
		const body = JSON.parse(String(capturedInit?.body));
		expect(body).toMatchObject({
			model: "gpt-image-2",
			prompt: "Add a moon",
			images: [
				{
					image_url: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`,
				},
			],
		});
	});

	it("fails closed when the provider returns non-PNG or malformed data", async () => {
		const backend = createConfiguredOpenAiImageBackend({
			provider: apiKeyProvider(),
			readEnv: () => "secret-key",
			fetch: async () =>
				new Response(
					JSON.stringify({
						data: [{ b64_json: Buffer.from("not png").toString("base64") }],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		});

		await expect(
			backend.render(
				{
					model: OPENAI_IMAGE_MODEL,
					prompt: "Invalid response",
					references: [],
					turnId: "turn_invalid",
				},
				{ signal: new AbortController().signal },
			),
		).rejects.toMatchObject({ code: "image_output_invalid" });
	});
});

function apiKeyProvider(): ResolvedModelProviderConfig {
	return {
		providerId: "openai",
		modelId: "gpt-5.6",
		apiKeyEnv: "OPENAI_API_KEY",
		authSource: "api_key_env",
	};
}

function codexProvider(): ResolvedModelProviderConfig {
	return {
		providerId: "openai",
		modelId: "gpt-5.6",
		apiKeyEnv: "OPENAI_API_KEY",
		authSource: "codex_chatgpt",
	};
}

function imageResponse(): Response {
	return new Response(
		JSON.stringify({
			data: [{ b64_json: Buffer.from(PNG_BYTES).toString("base64") }],
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

function temporaryCodexHome(): string {
	const root = mkdtempSync(join(tmpdir(), "nimblings-image-codex-auth-"));
	tempRoots.push(root);
	const payload = Buffer.from(
		JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 3_600 }),
	).toString("base64url");
	writeFileSync(
		join(root, "auth.json"),
		JSON.stringify({
			tokens: {
				access_token: `header.${payload}.signature`,
				account_id: "account-test",
			},
			last_refresh: new Date().toISOString(),
		}),
	);
	return root;
}

function removeTempRoot(root: string): void {
	rmSync(root, { recursive: true, force: true });
}
