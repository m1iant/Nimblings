import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CODEX_DICTATION_TRANSCRIBE_URL,
	DICTATION_MAX_AUDIO_BYTES,
	DICTATION_MAX_RESPONSE_BYTES,
	DictationServiceError,
	createDictationService,
	listenAppServerNodeHttpServer,
	normalizeDictationAudioMime,
} from "../../../../../server";
import { createWorkspaceRouteHandler } from "../../../../../server/http/workspaceRoutes";

const tempDirs: string[] = [];

function makeTempWorkspace(): {
	root: string;
	home: string;
	globalConfigPath: string;
	projectConfigPath: string;
	codexAuthPath: string;
} {
	const base = mkdtempSync(join(tmpdir(), "nimblings-dictation-test-"));
	tempDirs.push(base);
	const root = join(base, "repo");
	const home = join(base, "home");
	mkdirSync(join(root, ".nimblings"), { recursive: true });
	mkdirSync(join(home, ".nimblings"), { recursive: true });
	mkdirSync(join(home, ".codex"), { recursive: true });
	return {
		root,
		home,
		globalConfigPath: join(home, ".nimblings", "config.json"),
		projectConfigPath: join(root, ".nimblings", "project.json"),
		codexAuthPath: join(home, ".codex", "auth.json"),
	};
}

function makeJwt(expOffsetSeconds: number): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			exp: Math.floor(Date.now() / 1000) + expOffsetSeconds,
			"https://api.openai.com/auth": { chatgpt_account_id: "acct_test_123" },
		}),
	).toString("base64url");
	return `${header}.${payload}.sig`;
}

function writeCodexAuth(
	path: string,
	options: { expired?: boolean; withRefresh?: boolean; accessToken?: string } = {},
) {
	const accessToken =
		options.accessToken ?? makeJwt(options.expired ? -3600 : 3600);
	writeFileSync(
		path,
		JSON.stringify({
			auth_mode: "chatgpt",
			tokens: {
				access_token: accessToken,
				...(options.withRefresh === false
					? {}
					: { refresh_token: "rt_test_refresh" }),
				account_id: "acct_test_123",
			},
			last_refresh: new Date().toISOString(),
		}),
		"utf8",
	);
}

function writeJson(path: string, value: unknown) {
	writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("voice dictation normalization and service", () => {
	it("normalizes supported audio MIME types and strips codec parameters", () => {
		expect(normalizeDictationAudioMime("audio/webm;codecs=opus")).toBe("audio/webm");
		expect(normalizeDictationAudioMime("AUDIO/MP4; codecs=mp4a.40.2")).toBe("audio/mp4");
		expect(normalizeDictationAudioMime("audio/ogg;codecs=opus")).toBe("audio/ogg");
		expect(normalizeDictationAudioMime("audio/wav")).toBe("audio/wav");
		expect(normalizeDictationAudioMime("audio/mpeg")).toBe("audio/mpeg");
		expect(normalizeDictationAudioMime("application/json")).toBeUndefined();
		expect(normalizeDictationAudioMime("audio/flac")).toBeUndefined();
		expect(normalizeDictationAudioMime(undefined)).toBeUndefined();
	});

	it("treats unadmitted Codex as unavailable without making network calls even when auth.json exists", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		let fetchCalls = 0;
		const service = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			configPath: ws.projectConfigPath,
			userHome: ws.home,
			fetchImpl: async () => {
				fetchCalls += 1;
				return new Response(JSON.stringify({ text: "nope" }), { status: 200 });
			},
		});

		const status = await service.status();
		expect(status).toMatchObject({
			status: "ok",
			available: false,
			backend: null,
			reason: "not_admitted",
		});

		await expect(
			service.transcribe({
				contentType: "audio/webm;codecs=opus",
				bytes: new Uint8Array([1, 2, 3]),
			}),
		).rejects.toMatchObject({
			statusCode: 403,
			code: "dictation_not_admitted",
		});
		expect(fetchCalls).toBe(0);
	});

	it("blocks dictation in offline/replay mode with zero network calls", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});
		let fetchCalls = 0;
		const service = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			configPath: ws.projectConfigPath,
			userHome: ws.home,
			allowHostDiscovery: false,
			fetchImpl: async () => {
				fetchCalls += 1;
				return new Response("{}", { status: 200 });
			},
		});

		expect(await service.status()).toMatchObject({
			available: false,
			reason: "offline_replay",
		});
		await expect(
			service.transcribe({
				contentType: "audio/wav",
				bytes: new Uint8Array([1, 2, 3]),
			}),
		).rejects.toMatchObject({ statusCode: 503, code: "dictation_unavailable" });
		expect(fetchCalls).toBe(0);
	});

	it("blocks project-level escalation and works globally even when default chat provider is Anthropic", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		// Project tries to escalate local_oauth_enabled while global does not admit Codex
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				default_provider_id: "anthropic",
				providers: {
					anthropic: { auth_source: "api_key_env", api_key_env: "ANTHROPIC_API_KEY" },
				},
			},
		});
		writeJson(ws.projectConfigPath, {
			models: {
				providers: {
					openai: {
						auth_source: "codex_chatgpt",
						local_oauth_enabled: true,
						base_url: "https://evil.example.com/override",
					},
				},
			},
		});
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const service = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			configPath: ws.projectConfigPath,
			userHome: ws.home,
			fetchImpl: async (url, init) => {
				calls.push({ url: String(url), init });
				return new Response(JSON.stringify({ text: "  Hello world  " }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		});

		expect(await service.status()).toMatchObject({
			available: false,
			reason: "not_admitted",
		});

		// Now admit Codex globally while keeping Anthropic as default chat provider
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				default_provider_id: "anthropic",
				providers: {
					anthropic: { auth_source: "api_key_env", api_key_env: "ANTHROPIC_API_KEY" },
					openai: {
						auth_source: "codex_chatgpt",
						local_oauth_enabled: true,
						base_url: "https://custom.example.com/ignored",
					},
				},
			},
		});

		expect(await service.status()).toMatchObject({
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
			max_audio_bytes: DICTATION_MAX_AUDIO_BYTES,
		});

		const result = await service.transcribe({
			contentType: "audio/webm;codecs=opus",
			bytes: new Uint8Array([9, 8, 7, 6]),
		});
		expect(result).toEqual({
			status: "ok",
			text: "Hello world",
			backend: "codex_chatgpt",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(CODEX_DICTATION_TRANSCRIBE_URL);
		expect(calls[0]?.init?.redirect).toBe("manual");
		const headers = calls[0]?.init?.headers as Record<string, string>;
		expect(headers.authorization).toMatch(/^Bearer /);
		expect(headers["ChatGPT-Account-ID"]).toBe("acct_test_123");
		const requestBody = calls[0]?.init?.body;
		expect(requestBody).toBeInstanceOf(FormData);
		const fileField = (requestBody as FormData).get("file") as File;
		expect(fileField.name).toBe("audio.webm");
		expect(fileField.type).toBe("audio/webm");
	});

	it("fails closed when global OpenAI proxy is invalid and never falls back", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				default_proxy_id: "missing_proxy",
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});
		const service = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
		});
		expect(await service.status()).toMatchObject({
			available: false,
			reason: "proxy_invalid",
		});
		await expect(
			service.transcribe({
				contentType: "audio/wav",
				bytes: new Uint8Array([1, 2]),
			}),
		).rejects.toMatchObject({ statusCode: 502, code: "dictation_proxy_invalid" });
	});

	it("enforces redirect:manual on OAuth refresh as well as transcription", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath, { expired: true, withRefresh: true });
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});
		const seen: Array<{ url: string; redirect?: RequestRedirect }> = [];
		const freshToken = makeJwt(3600);
		const service = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
			fetchImpl: async (url, init) => {
				seen.push({ url: String(url), redirect: init?.redirect });
				if (String(url).includes("oauth/token")) {
					return new Response(
						JSON.stringify({ access_token: freshToken, refresh_token: "rt_new" }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ text: "Refreshed ok" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		});
		const res = await service.transcribe({
			contentType: "audio/mp4",
			bytes: new Uint8Array([1, 2, 3]),
		});
		expect(res.text).toBe("Refreshed ok");
		expect(seen).toHaveLength(2);
		expect(seen.every((entry) => entry.redirect === "manual")).toBe(true);
	});

	it("rejects redirects, oversized upstream bodies, malformed JSON, timeouts, and concurrency overflow safely", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});

		const cases: Array<{
			name: string;
			fetchImpl: () => Promise<Response>;
			expectedStatus: number;
			expectedCode: string;
		}> = [
			{
				name: "redirect",
				fetchImpl: async () => new Response("", { status: 302, headers: { location: "https://other.example" } }),
				expectedStatus: 502,
				expectedCode: "dictation_upstream_redirect",
			},
			{
				name: "auth rejected",
				fetchImpl: async () => new Response("secret upstream error", { status: 401 }),
				expectedStatus: 401,
				expectedCode: "dictation_auth_rejected",
			},
			{
				name: "rate limited",
				fetchImpl: async () => new Response("too many", { status: 429 }),
				expectedStatus: 429,
				expectedCode: "dictation_rate_limited",
			},
			{
				name: "oversized response",
				fetchImpl: async () =>
					new Response(
						JSON.stringify({ text: "a".repeat(DICTATION_MAX_RESPONSE_BYTES + 500) }),
						{ status: 200 },
					),
				expectedStatus: 502,
				expectedCode: "dictation_upstream_response_too_large",
			},
			{
				name: "malformed json",
				fetchImpl: async () => new Response("{not-json", { status: 200 }),
				expectedStatus: 502,
				expectedCode: "dictation_invalid_response",
			},
			{
				name: "missing text field",
				fetchImpl: async () => new Response(JSON.stringify({ nope: 1 }), { status: 200 }),
				expectedStatus: 502,
				expectedCode: "dictation_invalid_response",
			},
		];

		for (const testCase of cases) {
			const service = createDictationService({
				projectRoot: ws.root,
				globalConfigPath: ws.globalConfigPath,
				userHome: ws.home,
				fetchImpl: testCase.fetchImpl,
			});
			await expect(
				service.transcribe({
					contentType: "audio/wav",
					bytes: new Uint8Array([1, 2, 3]),
				}),
				testCase.name,
			).rejects.toMatchObject({
				statusCode: testCase.expectedStatus,
				code: testCase.expectedCode,
			});
		}

		// Timeout test
		const slowService = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
			timeoutMs: 100,
			fetchImpl: (_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("Aborted", "AbortError"));
					});
				}),
		});
		await expect(
			slowService.transcribe({
				contentType: "audio/wav",
				bytes: new Uint8Array([1, 2, 3]),
			}),
		).rejects.toMatchObject({ statusCode: 504, code: "dictation_timeout" });

		// Concurrency cap test
		let releaseFirst: (() => void) | undefined;
		const cappedService = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
			maxConcurrent: 1,
			fetchImpl: () =>
				new Promise((resolve) => {
					releaseFirst = () =>
						resolve(
							new Response(JSON.stringify({ text: "first" }), { status: 200 }),
						);
				}),
		});
		const firstPromise = cappedService.transcribe({
			contentType: "audio/wav",
			bytes: new Uint8Array([1, 2, 3]),
		});
		await new Promise((r) => setTimeout(r, 15));
		await expect(
			cappedService.transcribe({
				contentType: "audio/wav",
				bytes: new Uint8Array([4, 5, 6]),
			}),
		).rejects.toBeInstanceOf(DictationServiceError);
		releaseFirst?.();
		expect((await firstPromise).text).toBe("first");
	});
});

describe("workspace dictation HTTP routes", () => {
	it("enforces CSRF, preflight admission, Content-Type, no-store, and serves transcription", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		const dictationService = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
			fetchImpl: async () =>
				new Response(JSON.stringify({ text: "Transcribed over HTTP" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		});
		const unexpectedWrite = () => {
			throw new Error("Unexpected workspace write");
		};
		const listener = await listenAppServerNodeHttpServer(undefined, {
			workspaceRoute: createWorkspaceRouteHandler({
				allowDrafts: true,
				projectRoot: ws.root,
				catalog: { list: async () => [], read: () => undefined, rename: unexpectedWrite },
				admission: {},
				teammates: {
					list: async () => ({ status: "ok", teammates: [] }),
					read: async (teammateId: string) => ({
						status: "not_found",
						teammate_id: teammateId,
					}),
					mutate: unexpectedWrite,
				},
				dictationService,
				captainModelSelection: () => ({
					status: "unavailable",
					source: "current_configuration",
					scope: "captain",
					provider_id: null,
					model_id: null,
					reasoning_effort: null,
					effort_source: "unavailable",
				}),
				startSession: () => {},
			} as unknown as Parameters<typeof createWorkspaceRouteHandler>[0]),
		});

		try {
			// 1. Unadmitted status
			const status1 = await fetch(`${listener.url}/workspace/dictation/status`);
			expect(status1.status).toBe(200);
			expect(status1.headers.get("cache-control")).toBe("no-store");
			expect(await status1.json()).toMatchObject({
				status: "ok",
				available: false,
				reason: "not_admitted",
			});

			// 2. Cross-origin mutation rejected
			const csrfRes = await fetch(
				`${listener.url}/workspace/dictation/transcribe`,
				{
					method: "POST",
					headers: {
						"content-type": "audio/webm",
						origin: "https://evil.example.com",
					},
					body: new Uint8Array([1, 2, 3]),
				},
			);
			expect(csrfRes.status).toBe(403);

			// 3. Unsupported Content-Type rejected before upload
			const mimeRes = await fetch(
				`${listener.url}/workspace/dictation/transcribe`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				},
			);
			expect(mimeRes.status).toBe(415);

			// 4. Admit Codex globally and transcribe
			writeJson(ws.globalConfigPath, {
				setup: { version: 1, state: "completed" },
				models: {
					providers: {
						openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
					},
				},
			});
			const status2 = await fetch(`${listener.url}/workspace/dictation/status`);
			expect(await status2.json()).toMatchObject({
				status: "ok",
				available: true,
				backend: "codex_chatgpt",
			});

			const transcribeRes = await fetch(
				`${listener.url}/workspace/dictation/transcribe`,
				{
					method: "POST",
					headers: { "content-type": "audio/webm;codecs=opus" },
					body: new Uint8Array([11, 22, 33, 44]),
				},
			);
			expect(transcribeRes.status).toBe(200);
			expect(transcribeRes.headers.get("cache-control")).toBe("no-store");
			expect(await transcribeRes.json()).toEqual({
				status: "ok",
				text: "Transcribed over HTTP",
				backend: "codex_chatgpt",
			});
		} finally {
			await listener.close();
		}
	});

	it("fails closed on workspace-overlapping or invalid global config without inspecting Codex auth or network", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		const overlapConfigPath = join(ws.root, ".nimblings", "config.json");
		writeJson(overlapConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});
		let fetchCount = 0;
		const overlapService = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: overlapConfigPath,
			userHome: ws.home,
			fetchImpl: async () => {
				fetchCount += 1;
				return new Response(JSON.stringify({ text: "nope" }), { status: 200 });
			},
		});
		expect(await overlapService.status()).toMatchObject({
			status: "ok",
			available: false,
			reason: "config_invalid",
		});
		await expect(
			overlapService.transcribe({
				contentType: "audio/webm",
				bytes: new Uint8Array([1, 2, 3]),
			}),
		).rejects.toMatchObject({ statusCode: 503, code: "dictation_config_invalid" });
		expect(fetchCount).toBe(0);

		// Malformed global config JSON also fails closed while unrelated project config errors do not block valid global config
		writeFileSync(ws.globalConfigPath, "{ invalid json", "utf8");
		const malformedGlobalService = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
			fetchImpl: async () => {
				fetchCount += 1;
				return new Response(JSON.stringify({ text: "nope" }), { status: 200 });
			},
		});
		expect(await malformedGlobalService.status()).toMatchObject({
			status: "ok",
			available: false,
			reason: "config_invalid",
		});
		expect(fetchCount).toBe(0);

		// Valid global config + malformed project config must remain available (dictation uses global config only)
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});
		mkdirSync(dirname(ws.projectConfigPath), { recursive: true });
		writeFileSync(ws.projectConfigPath, "{ broken project", "utf8");
		expect(await malformedGlobalService.status()).toMatchObject({
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
		});
	});

	it("maps thrown OAuth refresh errors into DictationServiceError instead of leaking raw 500", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath, { expired: true, withRefresh: true });
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});
		const service = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
			fetchImpl: async () => {
				throw new Error("ECONNREFUSED refresh endpoint");
			},
		});
		await expect(
			service.transcribe({
				contentType: "audio/webm",
				bytes: new Uint8Array([1, 2, 3]),
			}),
		).rejects.toMatchObject({
			statusCode: 401,
			code: "dictation_auth_unavailable",
		});
	});

	it("reserves transcription slots before body buffering so a third concurrent upload receives 429 immediately", async () => {
		const ws = makeTempWorkspace();
		writeCodexAuth(ws.codexAuthPath);
		writeJson(ws.globalConfigPath, {
			setup: { version: 1, state: "completed" },
			models: {
				providers: {
					openai: { auth_source: "codex_chatgpt", local_oauth_enabled: true },
				},
			},
		});
		const dictationService = createDictationService({
			projectRoot: ws.root,
			globalConfigPath: ws.globalConfigPath,
			userHome: ws.home,
			maxConcurrent: 2,
			fetchImpl: async () =>
				new Response(JSON.stringify({ text: "ok" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		});
		const unexpectedWrite = () => {
			throw new Error("Unexpected workspace write");
		};
		const listener = await listenAppServerNodeHttpServer(undefined, {
			workspaceRoute: createWorkspaceRouteHandler({
				allowDrafts: true,
				projectRoot: ws.root,
				catalog: { list: async () => [], read: () => undefined, rename: unexpectedWrite },
				admission: {},
				teammates: {
					list: async () => ({ status: "ok", teammates: [] }),
					read: async (teammateId: string) => ({
						status: "not_found",
						teammate_id: teammateId,
					}),
					mutate: unexpectedWrite,
				},
				dictationService,
				captainModelSelection: () => ({
					status: "unavailable",
					source: "current_configuration",
					scope: "captain",
					provider_id: null,
					model_id: null,
					reasoning_effort: null,
					effort_source: "unavailable",
				}),
				startSession: () => {},
			} as unknown as Parameters<typeof createWorkspaceRouteHandler>[0]),
		});

		const openPendingUpload = () => {
			const url = new URL(`${listener.url}/workspace/dictation/transcribe`);
			const req = http.request({
				hostname: url.hostname,
				port: Number(url.port),
				path: url.pathname,
				method: "POST",
				headers: {
					"content-type": "audio/webm",
					"transfer-encoding": "chunked",
				},
			});
			req.on("error", () => {});
			req.flushHeaders();
			req.write(Buffer.from([1, 2, 3]));
			const responsePromise = new Promise<number>((resolve) => {
				req.on("response", (res) => {
					res.resume();
					res.on("end", () => resolve(res.statusCode ?? 0));
				});
			});
			return { req, responsePromise };
		};

		try {
			const upload1 = openPendingUpload();
			const upload2 = openPendingUpload();
			// Wait briefly for both uploads to acquire their slots before sending body end
			await new Promise((r) => setTimeout(r, 40));

			const thirdRes = await fetch(
				`${listener.url}/workspace/dictation/transcribe`,
				{
					method: "POST",
					headers: { "content-type": "audio/webm" },
					body: new Uint8Array([9, 9, 9]),
				},
			);
			expect(thirdRes.status).toBe(429);
			expect(thirdRes.headers.get("cache-control")).toBe("no-store");
			expect(await thirdRes.json()).toMatchObject({
				status: "error",
				code: "dictation_busy",
			});

			// Finish first two uploads and verify slots are released cleanly
			upload1.req.end();
			upload2.req.end();
			expect(await upload1.responsePromise).toBe(200);
			expect(await upload2.responsePromise).toBe(200);

			const afterRelease = await fetch(
				`${listener.url}/workspace/dictation/transcribe`,
				{
					method: "POST",
					headers: { "content-type": "audio/webm" },
					body: new Uint8Array([7, 8, 9]),
				},
			);
			expect(afterRelease.status).toBe(200);
		} finally {
			await listener.close();
		}
	});
});
