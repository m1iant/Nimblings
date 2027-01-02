import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_CHATGPT_BACKEND_BASE_URL, type CodexChatGptAuthSource, type ModelProviderClock, type ModelProviderEnvReader, type ModelProviderFetch, resolveCodexChatGptAuth } from "../../../codexAccount";
import { resolveBuiltInBaseUrl } from "../../../config";
import type { RealModelProviderAuthSource, RealModelProviderFamily, RealModelProviderProtocol } from "./httpProviderAdapter";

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
	protocol?: RealModelProviderProtocol;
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
	if (input.authSource.type === "claude_oauth") {
		return resolveClaudeOAuthRequestAuth({
			providerId: input.providerId,
			authSource: input.authSource,
			readEnv: input.readEnv,
			fetchWasInjected: input.fetchWasInjected,
			now: input.now,
			baseUrl: input.baseUrl,
		});
	}
	return resolveApiKeyRequestAuth({
		providerId: input.providerId,
		protocol: input.protocol,
		authSource: input.authSource,
		apiKeyEnv: input.apiKeyEnv,
		readEnv: input.readEnv,
		fetchWasInjected: input.fetchWasInjected,
		baseUrl: input.baseUrl,
	});
}

function resolveApiKeyRequestAuth(input: {
	providerId: RealModelProviderFamily;
	protocol?: RealModelProviderProtocol;
	authSource: Extract<RealModelProviderAuthSource, { type: "api_key" | "api_key_env" }>;
	apiKeyEnv: string;
	readEnv: ModelProviderEnvReader;
	fetchWasInjected: boolean;
	baseUrl?: string;
}): ResolveRealProviderRequestAuthResult {
	const directApiKey = input.authSource.api_key?.trim() || "";
	let apiKey = directApiKey;
	let apiKeyEnv = "";
	if (input.authSource.type === "api_key") {
		if (!apiKey) {
			return {
				ok: false,
				message: `Live ${input.providerId} model calls require an API Key.`,
				recoveryHint: "Enter an API Key in Settings.",
			};
		}
	} else {
		apiKeyEnv =
			input.authSource.api_key_env !== undefined
				? input.authSource.api_key_env.trim()
				: input.apiKeyEnv;
		if (!apiKeyEnv && !apiKey) {
			return {
				ok: false,
				message: `Live ${input.providerId} model calls require a configured API key environment variable name.`,
			};
		}
		if (!apiKey && apiKeyEnv) {
			apiKey = input.readEnv(apiKeyEnv)?.trim() || "";
		}
		if (!apiKey) {
			return {
				ok: false,
				message: `Live ${input.providerId} model calls require an API Key.`,
				recoveryHint: `Enter an API Key in Settings or set ${apiKeyEnv}.`,
			};
		}
	}

	if (!input.fetchWasInjected && isTestRuntime()) {
		return testRuntimeFetchRequired(input.providerId);
	}

	const isOpenAiWire =
		input.protocol !== undefined
			? input.protocol === "openai_responses"
			: input.providerId !== "anthropic";
	let baseUrl: string | undefined;
	if (input.providerId === "openai" || input.providerId === "anthropic") {
		const resolvedBuiltIn = resolveBuiltInBaseUrl({
			providerId: input.providerId,
			configuredBaseUrl: input.baseUrl,
			readEnv: input.readEnv,
		});
		const defaultBuiltIn =
			input.providerId === "anthropic"
				? "https://api.anthropic.com/v1"
				: "https://api.openai.com/v1";
		baseUrl =
			input.baseUrl?.trim() ||
			(resolvedBuiltIn.toLowerCase() !== defaultBuiltIn
				? resolvedBuiltIn
				: undefined);
	} else {
		const baseUrlEnvName = isOpenAiWire ? "OPENAI_BASE_URL" : "ANTHROPIC_BASE_URL";
		let envBaseUrl: string | undefined;
		if (!input.baseUrl?.trim()) {
			try {
				envBaseUrl = input.readEnv(baseUrlEnvName)?.trim();
			} catch {
				envBaseUrl = undefined;
			}
		}
		baseUrl =
			input.baseUrl?.trim() ||
			(envBaseUrl && /^https?:\/\//i.test(envBaseUrl) ? envBaseUrl : undefined);
	}

	if (input.providerId !== "openai" && input.providerId !== "anthropic" && !baseUrl) {
		return {
			ok: false,
			message: `Custom provider '${input.providerId}' requires a configured base URL.`,
			recoveryHint: "Set the provider Base URL in Providers & Aliases (for example https://gateway.example.com/v1).",
		};
	}

	return {
		ok: true,
		auth: {
			...(baseUrl ? { baseUrl } : {}),
			headers: isOpenAiWire
				? { authorization: `Bearer ${apiKey}` }
				: { "x-api-key": apiKey },
			redactionReason: isOpenAiWire
				? "authorization_header_omitted"
				: "x-api-key_header_omitted",
		},
	};
}

function isTrustedOAuthBaseUrl(
	rawBaseUrl: string | undefined,
	expectedOfficialBaseUrl: string,
): boolean {
	const trimmed = rawBaseUrl?.trim();
	if (!trimmed) return true;
	try {
		const actual = new URL(trimmed);
		const expected = new URL(expectedOfficialBaseUrl);
		const actualPath = actual.pathname.replace(/\/+$/, "");
		const expectedPath = expected.pathname.replace(/\/+$/, "");
		return (
			actual.protocol.toLowerCase() === expected.protocol.toLowerCase() &&
			actual.host.toLowerCase() === expected.host.toLowerCase() &&
			actualPath === expectedPath
		);
	} catch {
		return false;
	}
}

function resolveClaudeOAuthRequestAuth(input: {
	providerId: RealModelProviderFamily;
	authSource: Extract<RealModelProviderAuthSource, { type: "claude_oauth" }>;
	readEnv: ModelProviderEnvReader;
	fetchWasInjected: boolean;
	now: ModelProviderClock;
	baseUrl?: string;
}): ResolveRealProviderRequestAuthResult {
	if (input.providerId !== "anthropic") {
		return {
			ok: false,
			message: "Local Claude OAuth can only be used with the anthropic provider.",
		};
	}
	if (!isTrustedOAuthBaseUrl(input.baseUrl, "https://api.anthropic.com/v1")) {
		return {
			ok: false,
			message:
				"Local Claude OAuth credentials cannot be sent to a custom base URL.",
			recoveryHint:
				"Clear models.providers.anthropic.base_url or switch Anthropic access to API Key.",
		};
	}
	if (!input.fetchWasInjected && isTestRuntime()) {
		return testRuntimeFetchRequired(input.providerId);
	}
	const claudeHome =
		input.authSource.claude_home?.trim() ||
		input.readEnv("CLAUDE_CONFIG_DIR")?.trim() ||
		join(homedir(), ".claude");
	const credPath = join(claudeHome, ".credentials.json");
	let accessToken = "";
	let expiresAt: number | undefined;
	try {
		const parsed = JSON.parse(readFileSync(credPath, "utf8")) as {
			claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
		};
		if (typeof parsed?.claudeAiOauth?.accessToken === "string") {
			accessToken = parsed.claudeAiOauth.accessToken.trim();
		}
		if (typeof parsed?.claudeAiOauth?.expiresAt === "number") {
			expiresAt = parsed.claudeAiOauth.expiresAt;
		}
	} catch {
		return {
			ok: false,
			message: `Could not read local Claude OAuth credentials from ${credPath}.`,
			recoveryHint: "Run 'claude login' in the same OS account, or switch Anthropic access to API Key.",
		};
	}
	if (!accessToken) {
		return {
			ok: false,
			message: "Local Claude OAuth credentials do not contain an access token.",
			recoveryHint: "Run 'claude login' to authenticate Claude Code, or switch Anthropic access to API Key.",
		};
	}
	if (expiresAt !== undefined && expiresAt > 0 && expiresAt <= input.now()) {
		return {
			ok: false,
			message: "Local Claude OAuth access token has expired.",
			recoveryHint: "Run 'claude login' to refresh your Claude Code OAuth session.",
		};
	}
	return {
		ok: true,
		auth: {
			headers: {
				authorization: `Bearer ${accessToken}`,
				"anthropic-beta": "oauth-2025-04-20",
			},
			redactionReason: "authorization_header_omitted",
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
	if (!isTrustedOAuthBaseUrl(input.baseUrl, CODEX_CHATGPT_BACKEND_BASE_URL)) {
		return {
			ok: false,
			message:
				"Codex ChatGPT OAuth credentials cannot be sent to a custom base URL.",
			recoveryHint:
				"Clear models.providers.openai.base_url or switch OpenAI access to API Key.",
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
			baseUrl: CODEX_CHATGPT_BACKEND_BASE_URL,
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
