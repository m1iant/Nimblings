import { CODEX_CHATGPT_BACKEND_BASE_URL, type CodexChatGptAuthSource, type ModelProviderClock, type ModelProviderEnvReader, type ModelProviderFetch, resolveCodexChatGptAuth } from "../../../codexAccount";
import type { RealModelProviderAuthSource, RealModelProviderFamily } from "./httpProviderAdapter";

export type ResolvedRealProviderRequestAuth = {
	headers: Record<string, string>;
	redactionReason: string;
	baseUrl?: string;
	usesCodexChatGptModelRouting?: boolean;
	requiresInstructions?: boolean;
	requiresStoreFalse?: boolean;
	omitsMaxOutputTokens?: boolean;
};

export type ResolveRealProviderRequestAuthResult =
	| { ok: true; auth: ResolvedRealProviderRequestAuth }
	| { ok: false; message: string; recoveryHint?: string };

export function defaultModelProviderEnvReader(
	envName: string,
): string | undefined {
	return process.env[envName];
}

export function defaultModelProviderFetch(
	input: string | URL,
	init?: RequestInit,
): Promise<Response> {
	if (typeof fetch !== "function") {
		throw new Error("Global fetch is not available in this runtime.");
	}
	return fetch(input, init);
}

function isTestRuntime(): boolean {
	return (
		process.env.NODE_ENV === "test" ||
		process.env.VITEST === "true" ||
		process.argv.some((arg) => arg.includes("vitest"))
	);
}

export async function resolveRealProviderRequestAuth(input: {
	signal?: AbortSignal;
	providerId: RealModelProviderFamily;
	authSource: RealModelProviderAuthSource;
	apiKeyEnv: string;
	readEnv: ModelProviderEnvReader;
	fetch: ModelProviderFetch;
	fetchWasInjected: boolean;
	now: ModelProviderClock;
	baseUrl?: string;
}): Promise<ResolveRealProviderRequestAuthResult> {
	if (input.authSource.type === "codex_chatgpt") {
		return resolveCodexChatGptRequestAuth({
			signal:input.signal,
			providerId: input.providerId,
			authSource: input.authSource,
			fetch: input.fetch,
			fetchWasInjected: input.fetchWasInjected,
			now: input.now,
			baseUrl: input.baseUrl,
		});
	}
	return resolveApiKeyRequestAuth({
		providerId: input.providerId,
		authSource: input.authSource,
		apiKeyEnv: input.apiKeyEnv,
		readEnv: input.readEnv,
		fetchWasInjected: input.fetchWasInjected,
	});
}

function resolveApiKeyRequestAuth(input: {
	providerId: RealModelProviderFamily;
	authSource: Extract<RealModelProviderAuthSource, { type: "api_key_env" }>;
	apiKeyEnv: string;
	readEnv: ModelProviderEnvReader;
	fetchWasInjected: boolean;
}): ResolveRealProviderRequestAuthResult {
	const apiKeyEnv = input.authSource.api_key_env?.trim() || input.apiKeyEnv;
	if (!apiKeyEnv && !input.authSource.api_key) {
		return {
			ok: false,
			message: `Live ${input.providerId} model calls require a configured API key environment variable name.`,
		};
	}

	const apiKey =
		input.authSource.api_key?.trim() || input.readEnv(apiKeyEnv)?.trim();
	if (!apiKey) {
		return {
			ok: false,
			message: `Live ${input.providerId} model calls require an API Key.`,
			recoveryHint: `Enter an API Key in Settings or set ${apiKeyEnv}.`,
		};
	}

	if (!input.fetchWasInjected && isTestRuntime()) {
		return testRuntimeFetchRequired(input.providerId);
	}

	return {
		ok: true,
		auth: {
			headers:
				input.providerId === "openai"
					? { authorization: `Bearer ${apiKey}` }
					: { "x-api-key": apiKey },
			redactionReason:
				input.providerId === "openai"
					? "authorization_header_omitted"
					: "x-api-key_header_omitted",
		},
	};
}

async function resolveCodexChatGptRequestAuth(input: {
	signal?: AbortSignal;
	providerId: RealModelProviderFamily;
	authSource: CodexChatGptAuthSource;
	fetch: ModelProviderFetch;
	fetchWasInjected: boolean;
	now: ModelProviderClock;
	baseUrl?: string;
}): Promise<ResolveRealProviderRequestAuthResult> {
	if (input.providerId !== "openai") {
		return {
			ok: false,
			message:
				"Codex ChatGPT auth can only be used with the openai provider family.",
		};
	}
	if (!input.fetchWasInjected && isTestRuntime()) {
		return testRuntimeFetchRequired(input.providerId);
	}
	const resolved = await resolveCodexChatGptAuth({
		signal:input.signal,
		codexHome: input.authSource.codex_home,
		fetch: input.fetch,
		now: input.now,
	});
	if (!resolved.ok) {
		return {
			ok: false,
			message: resolved.message,
			recoveryHint: resolved.recoveryHint,
		};
	}
	const headers: Record<string, string> = {
		authorization: `Bearer ${resolved.auth.accessToken}`,
	};
	if (resolved.auth.accountId) {
		headers["ChatGPT-Account-ID"] = resolved.auth.accountId;
	}
	if (resolved.auth.residency) {
		headers["x-openai-internal-codex-residency"] = resolved.auth.residency;
	}
	if (resolved.auth.isFedrampAccount) {
		headers["X-OpenAI-Fedramp"] = "true";
	}
	return {
		ok: true,
		auth: {
			headers,
			redactionReason: "authorization_header_omitted",
			baseUrl: input.baseUrl ?? CODEX_CHATGPT_BACKEND_BASE_URL,
			usesCodexChatGptModelRouting: true,
			requiresInstructions: true,
			requiresStoreFalse: true,
			omitsMaxOutputTokens: true,
		},
	};
}

function testRuntimeFetchRequired(
	providerId: RealModelProviderFamily,
): ResolveRealProviderRequestAuthResult {
	return {
		ok: false,
		message: `Live ${providerId} model calls in test runtime require an injected fetch.`,
		recoveryHint:
			"Inject a mocked fetch for unit/comprehensive tests, or run explicit live recording outside the test runner.",
	};
}
