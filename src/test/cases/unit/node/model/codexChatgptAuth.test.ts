import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	CODEX_CHATGPT_BACKEND_BASE_URL,
	inspectCodexChatGptAuth,
	resolveCodexChatGptAuth,
} from "../../../../../model";

describe("Codex ChatGPT auth resolver", () => {
	it("reports missing Codex login state without exposing tokens", () => {
		const codexHome = mkdtempSync(join(tmpdir(), "nimblings-codex-auth-empty-"));
		try {
			const status = inspectCodexChatGptAuth({ codexHome });

			expect(status).toMatchObject({
				status: "blocked",
				codex_home: codexHome,
				auth_file_path: join(codexHome, "auth.json"),
				access_token_present: false,
				reason: "auth_file_missing",
			});
			expect(JSON.stringify(status)).not.toContain("Bearer");
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("resolves a ready Codex auth file with account metadata", async () => {
		const codexHome = writeCodexAuthHome({
			accessToken: jwtWithAuthClaims("2030-01-01T00:00:00.000Z", {
				chatgpt_data_residency: "US",
			}),
			refreshToken: "refresh-token",
			accountId: "account-from-file",
			idToken: {
				chatgpt_account_id: "account-from-id-token",
				chatgpt_account_is_fedramp: true,
				raw_jwt: "id-token",
			},
			lastRefresh: "2026-05-01T00:00:00.000Z",
		});
		try {
			const result = await resolveCodexChatGptAuth({
				codexHome,
				now: () => Date.parse("2026-05-21T00:00:00.000Z"),
			});

			expect(result).toMatchObject({
				ok: true,
				auth: {
					accountId: "account-from-file",
					residency: "us",
					isFedrampAccount: true,
					codexHome,
					authFilePath: join(codexHome, "auth.json"),
					refreshed: false,
				},
			});
			if (result.ok) {
				expect(result.auth.accessToken).toBeTruthy();
			}
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("refreshes expired Codex access tokens and persists the refreshed file", async () => {
		const codexHome = writeCodexAuthHome({
			accessToken: jwtWithExpiration("2026-01-01T00:00:00.000Z"),
			refreshToken: "refresh-old",
			lastRefresh: "2026-01-01T00:00:00.000Z",
		});
		const fetchCalls: Array<{ input: string | URL; init?: RequestInit }> = [];

		try {
			const result = await resolveCodexChatGptAuth({
				codexHome,
				now: () => Date.parse("2026-05-21T00:00:00.000Z"),
				fetch: async (input, init) => {
					fetchCalls.push({ input, init });
					return new Response(
						JSON.stringify({
							access_token: jwtWithExpiration("2030-01-01T00:00:00.000Z"),
							refresh_token: "refresh-new",
							id_token: idTokenJwt({
								"https://api.openai.com/auth": {
									chatgpt_account_id: "account-refreshed",
									chatgpt_compute_residency: "us",
									chatgpt_account_is_fedramp: true,
								},
							}),
						}),
						{ status: 200, statusText: "OK" },
					);
				},
			});

			expect(result).toMatchObject({
				ok: true,
				auth: {
					accountId: "account-refreshed",
					residency: "us",
					isFedrampAccount: true,
					refreshed: true,
				},
			});
			expect(fetchCalls).toHaveLength(1);
			expect(String(fetchCalls[0]?.input)).toContain("oauth/token");
			expect(JSON.parse(String(fetchCalls[0]?.init?.body))).toMatchObject({
				grant_type: "refresh_token",
				refresh_token: "refresh-old",
			});
			const persisted = JSON.parse(
				readFileSync(join(codexHome, "auth.json"), "utf8"),
			);
			expect(persisted.tokens.refresh_token).toBe("refresh-new");
			expect(persisted.tokens.account_id).toBe("account-refreshed");
			expect(persisted.last_refresh).toBe("2026-05-21T00:00:00.000Z");
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	});

	it("keeps the Codex backend URL explicit for auth-source callers", () => {
		expect(CODEX_CHATGPT_BACKEND_BASE_URL).toBe(
			"https://chatgpt.com/backend-api/codex",
		);
	});
});

function writeCodexAuthHome(input: {
	accessToken: string;
	refreshToken?: string;
	accountId?: string;
	idToken?: unknown;
	lastRefresh?: string;
}): string {
	const codexHome = mkdtempSync(join(tmpdir(), "nimblings-codex-auth-"));
	mkdirSync(codexHome, { recursive: true });
	writeFileSync(
		join(codexHome, "auth.json"),
		JSON.stringify({
			auth_mode: "chatgpt",
			OPENAI_API_KEY: null,
			tokens: {
				access_token: input.accessToken,
				...(input.refreshToken ? { refresh_token: input.refreshToken } : {}),
				...(input.accountId ? { account_id: input.accountId } : {}),
				...(input.idToken ? { id_token: input.idToken } : {}),
			},
			...(input.lastRefresh ? { last_refresh: input.lastRefresh } : {}),
		}),
		"utf8",
	);
	return codexHome;
}

function jwtWithExpiration(isoDate: string): string {
	return unsignedJwt({ exp: Math.floor(Date.parse(isoDate) / 1000) });
}

function jwtWithAuthClaims(
	isoDate: string,
	authClaims: Record<string, unknown>,
): string {
	return unsignedJwt({
		exp: Math.floor(Date.parse(isoDate) / 1000),
		"https://api.openai.com/auth": authClaims,
	});
}

function idTokenJwt(claims: Record<string, unknown>): string {
	return unsignedJwt(claims);
}

function unsignedJwt(payload: Record<string, unknown>): string {
	return [
		base64UrlJson({ alg: "none", typ: "JWT" }),
		base64UrlJson(payload),
		"signature",
	].join(".");
}

function base64UrlJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}
