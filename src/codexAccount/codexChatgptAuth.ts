import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { ModelProviderClock, ModelProviderFetch } from "./types";

export const CODEX_CHATGPT_BACKEND_BASE_URL =
	"https://chatgpt.com/backend-api/codex";

const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_REFRESH_INTERVAL_DAYS = 8;

export type CodexChatGptAuthSource = {
	type: "codex_chatgpt";
	codex_home?: string;
};

export type CodexChatGptResolvedAuth = {
	accessToken: string;
	accountId?: string;
	residency?: string;
	isFedrampAccount: boolean;
	codexHome: string;
	authFilePath: string;
	refreshed: boolean;
};

export type CodexChatGptAuthStatus = {
	status: "ready" | "blocked";
	codex_home: string;
	auth_file_path: string;
	access_token_present: boolean;
	refresh_token_present: boolean;
	account_id_present: boolean;
	access_token_expired?: boolean;
	reason?: string;
};

export type ResolveCodexChatGptAuthInput = {
	signal?: AbortSignal;
	codexHome?: string;
	fetch?: ModelProviderFetch;
	now?: ModelProviderClock;
	allowRefresh?: boolean;
};

export type ResolveCodexChatGptAuthResult =
	| { ok: true; auth: CodexChatGptResolvedAuth }
	| { ok: false; message: string; recoveryHint?: string };

type CodexAuthFile = {
	auth_mode?: string;
	OPENAI_API_KEY?: string | null;
	tokens?: {
		id_token?: unknown;
		access_token?: string;
		refresh_token?: string;
		account_id?: string | null;
	};
	last_refresh?: string | null;
	agent_identity?: string | null;
};

type TokenRefreshResponse = {
	id_token?: string;
	access_token?: string;
	refresh_token?: string;
};

type ParsedIdTokenInfo = {
	email?: string;
	chatgpt_plan_type?: string;
	chatgpt_user_id?: string;
	chatgpt_account_id?: string;
	chatgpt_data_residency?: string;
	chatgpt_compute_residency?: string;
	chatgpt_account_is_fedramp: boolean;
	raw_jwt: string;
};

export async function resolveCodexChatGptAuth(
	input: ResolveCodexChatGptAuthInput = {},
): Promise<ResolveCodexChatGptAuthResult> {
	const status = inspectCodexChatGptAuth(input);
	if (status.status === "blocked") {
		return {
			ok: false,
			message: codexAuthBlockedMessage(status),
			recoveryHint:
				status.reason === "auth_file_missing"
					? "Run `codex login`, then try again."
					: "Sign in again with `codex login`, then try again.",
		};
	}

	const authFile = readCodexAuthFile(status.auth_file_path);
	const shouldRefresh =
		input.allowRefresh !== false &&
		status.access_token_expired === true &&
		status.refresh_token_present;
	const refreshed = shouldRefresh
		? await refreshAndPersistCodexAuth({
				signal:input.signal,
				authFile,
				authFilePath: status.auth_file_path,
				fetch: input.fetch,
				now: input.now,
			})
		: false;
	const current = refreshed
		? readCodexAuthFile(status.auth_file_path)
		: authFile;
	const tokens = current.tokens;
	const accessToken = tokens?.access_token?.trim();
	if (!accessToken) {
		return {
			ok: false,
			message: "Codex ChatGPT auth is missing an access token.",
			recoveryHint: "Run `codex login` again.",
		};
	}

	const accountId = codexAccountId(current);
	const residency = codexResidency(current);
	return {
		ok: true,
		auth: {
			accessToken,
			...(accountId ? { accountId } : {}),
			...(residency ? { residency } : {}),
			isFedrampAccount: codexIsFedrampAccount(current),
			codexHome: status.codex_home,
			authFilePath: status.auth_file_path,
			refreshed,
		},
	};
}

export function inspectCodexChatGptAuth(
	input: Pick<ResolveCodexChatGptAuthInput, "codexHome" | "now"> = {},
): CodexChatGptAuthStatus {
	const codexHome = resolveCodexHome(input.codexHome);
	const authFilePath = join(codexHome, "auth.json");
	if (!existsSync(authFilePath)) {
		return blockedCodexAuthStatus(codexHome, authFilePath, "auth_file_missing");
	}

	let authFile: CodexAuthFile;
	try {
		authFile = readCodexAuthFile(authFilePath);
	} catch {
		return blockedCodexAuthStatus(codexHome, authFilePath, "auth_file_invalid");
	}

	const accessToken = authFile.tokens?.access_token?.trim();
	const refreshToken = authFile.tokens?.refresh_token?.trim();
	const expired = codexAccessTokenExpired(authFile, input.now);
	if (!accessToken) {
		return blockedCodexAuthStatus(
			codexHome,
			authFilePath,
			"access_token_missing",
			{
				refresh_token_present: Boolean(refreshToken),
				account_id_present: Boolean(codexAccountId(authFile)),
			},
		);
	}
	if (expired === true && !refreshToken) {
		return blockedCodexAuthStatus(
			codexHome,
			authFilePath,
			"access_token_expired",
			{
				access_token_present: true,
				account_id_present: Boolean(codexAccountId(authFile)),
				access_token_expired: true,
			},
		);
	}

	return {
		status: "ready",
		codex_home: codexHome,
		auth_file_path: authFilePath,
		access_token_present: true,
		refresh_token_present: Boolean(refreshToken),
		account_id_present: Boolean(codexAccountId(authFile)),
		...(expired === undefined ? {} : { access_token_expired: expired }),
	};
}

function blockedCodexAuthStatus(
	codexHome: string,
	authFilePath: string,
	reason: string,
	overrides: Partial<CodexChatGptAuthStatus> = {},
): CodexChatGptAuthStatus {
	return {
		status: "blocked",
		codex_home: codexHome,
		auth_file_path: authFilePath,
		access_token_present: false,
		refresh_token_present: false,
		account_id_present: false,
		reason,
		...overrides,
	};
}

function codexAuthBlockedMessage(status: CodexChatGptAuthStatus): string {
	switch (status.reason) {
		case "auth_file_missing":
			return `Codex ChatGPT auth file was not found at ${status.auth_file_path}.`;
		case "auth_file_invalid":
			return `Codex ChatGPT auth file is not valid JSON: ${status.auth_file_path}.`;
		case "access_token_missing":
			return "Codex ChatGPT auth is missing an access token.";
		case "access_token_expired":
			return "Codex ChatGPT access token is expired and no refresh token is available.";
		default:
			return "Codex ChatGPT auth is not available.";
	}
}

function resolveCodexHome(codexHome: string | undefined): string {
	const configured = codexHome?.trim() || process.env.CODEX_HOME?.trim();
	return resolve(configured || join(homedir(), ".codex"));
}

function readCodexAuthFile(path: string): CodexAuthFile {
	return JSON.parse(readFileSync(path, "utf8")) as CodexAuthFile;
}

function codexAccessTokenExpired(
	authFile: CodexAuthFile,
	now: ModelProviderClock | undefined,
): boolean | undefined {
	const currentTime = now?.() ?? Date.now();
	const exp = jwtExpirationMs(authFile.tokens?.access_token);
	if (exp !== undefined) return exp <= currentTime;
	const lastRefresh = authFile.last_refresh
		? Date.parse(authFile.last_refresh)
		: Number.NaN;
	if (Number.isNaN(lastRefresh)) return undefined;
	return (
		lastRefresh + TOKEN_REFRESH_INTERVAL_DAYS * 24 * 60 * 60 * 1000 <=
		currentTime
	);
}

async function refreshAndPersistCodexAuth(input: {
	signal?: AbortSignal;
	authFile: CodexAuthFile;
	authFilePath: string;
	fetch?: ModelProviderFetch;
	now?: ModelProviderClock;
}): Promise<boolean> {
	const refreshToken = input.authFile.tokens?.refresh_token?.trim();
	if (!refreshToken) return false;
	const fetchImpl = input.fetch ?? defaultFetch;
	const response = await fetchImpl(CODEX_OAUTH_TOKEN_URL, {
		signal:input.signal,
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_id: CODEX_OAUTH_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: refreshToken,
		}),
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(
			`Codex ChatGPT token refresh failed with HTTP ${response.status}.`,
		);
	}
	const refreshed = (await response.json()) as TokenRefreshResponse;
	const nextAuth = mergeRefreshedCodexAuth(
		input.authFile,
		refreshed,
		input.now,
	);
	input.signal?.throwIfAborted();
	writeFileSync(input.authFilePath, JSON.stringify(nextAuth, null, 2), {
		encoding: "utf8",
		mode: 0o600,
	});
	return true;
}

function mergeRefreshedCodexAuth(
	authFile: CodexAuthFile,
	refreshed: TokenRefreshResponse,
	now: ModelProviderClock | undefined,
): CodexAuthFile {
	const previousTokens = authFile.tokens ?? {};
	const parsedIdToken = refreshed.id_token
		? parseIdTokenInfo(refreshed.id_token)
		: previousTokens.id_token;
	const accountId =
		parsedIdToken && isRecord(parsedIdToken)
			? (optionalString(parsedIdToken.chatgpt_account_id) ??
				optionalString(previousTokens.account_id))
			: optionalString(previousTokens.account_id);
	return {
		...authFile,
		tokens: {
			...previousTokens,
			...(parsedIdToken ? { id_token: parsedIdToken } : {}),
			access_token: refreshed.access_token ?? previousTokens.access_token,
			refresh_token: refreshed.refresh_token ?? previousTokens.refresh_token,
			...(accountId ? { account_id: accountId } : {}),
		},
		last_refresh: new Date(now?.() ?? Date.now()).toISOString(),
	};
}

function parseIdTokenInfo(rawJwt: string): ParsedIdTokenInfo {
	const claims = parseJwtPayload(rawJwt);
	const profile = isRecord(claims["https://api.openai.com/profile"])
		? claims["https://api.openai.com/profile"]
		: undefined;
	const auth = isRecord(claims["https://api.openai.com/auth"])
		? claims["https://api.openai.com/auth"]
		: undefined;
	return {
		...((optionalString(claims.email) ?? optionalString(profile?.email))
			? {
					email: optionalString(claims.email) ?? optionalString(profile?.email),
				}
			: {}),
		...(optionalString(auth?.chatgpt_plan_type)
			? { chatgpt_plan_type: optionalString(auth?.chatgpt_plan_type) }
			: {}),
		...((optionalString(auth?.chatgpt_user_id) ?? optionalString(auth?.user_id))
			? {
					chatgpt_user_id:
						optionalString(auth?.chatgpt_user_id) ??
						optionalString(auth?.user_id),
				}
			: {}),
		...(optionalString(auth?.chatgpt_account_id)
			? { chatgpt_account_id: optionalString(auth?.chatgpt_account_id) }
			: {}),
		...(optionalResidency(auth?.chatgpt_data_residency)
			? {
					chatgpt_data_residency: optionalResidency(
						auth?.chatgpt_data_residency,
					),
				}
			: {}),
		...(optionalResidency(auth?.chatgpt_compute_residency)
			? {
					chatgpt_compute_residency: optionalResidency(
						auth?.chatgpt_compute_residency,
					),
				}
			: {}),
		chatgpt_account_is_fedramp: auth?.chatgpt_account_is_fedramp === true,
		raw_jwt: rawJwt,
	};
}

function codexAccountId(authFile: CodexAuthFile): string | undefined {
	const idToken = isRecord(authFile.tokens?.id_token)
		? authFile.tokens.id_token
		: undefined;
	return (
		optionalString(authFile.tokens?.account_id) ??
		optionalString(idToken?.chatgpt_account_id)
	);
}

function codexIsFedrampAccount(authFile: CodexAuthFile): boolean {
	const idToken = isRecord(authFile.tokens?.id_token)
		? authFile.tokens.id_token
		: undefined;
	return idToken?.chatgpt_account_is_fedramp === true;
}

function codexResidency(authFile: CodexAuthFile): string | undefined {
	const accessAuth = jwtAuthClaims(authFile.tokens?.access_token);
	const authoredIdToken = authFile.tokens?.id_token;
	const idTokenAuth =
		typeof authoredIdToken === "string"
			? jwtAuthClaims(authoredIdToken)
			: isRecord(authoredIdToken)
				? authoredIdToken
				: undefined;
	return (
		optionalResidency(accessAuth?.chatgpt_data_residency) ??
		optionalResidency(accessAuth?.chatgpt_compute_residency) ??
		optionalResidency(idTokenAuth?.chatgpt_data_residency) ??
		optionalResidency(idTokenAuth?.chatgpt_compute_residency)
	);
}

function jwtAuthClaims(token: string | undefined): Record<string, unknown> | undefined {
	const claims = parseJwtPayload(token ?? "");
	const auth = claims["https://api.openai.com/auth"];
	return isRecord(auth) ? auth : undefined;
}

function jwtExpirationMs(token: string | undefined): number | undefined {
	if (!token) return undefined;
	const claims = parseJwtPayload(token);
	const exp = claims.exp;
	return typeof exp === "number" ? exp * 1000 : undefined;
}

function parseJwtPayload(token: string): Record<string, unknown> {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return {};
	try {
		return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
	} catch {
		return {};
	}
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalResidency(value: unknown): string | undefined {
	const residency = optionalString(value)?.trim().toLowerCase();
	return residency && /^[a-z]{2}(?:-[a-z0-9]+)*$/.test(residency)
		? residency
		: undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultFetch(
	input: string | URL,
	init?: RequestInit,
): Promise<Response> {
	if (typeof fetch !== "function") {
		throw new Error("Global fetch is not available in this runtime.");
	}
	return fetch(input, init);
}
