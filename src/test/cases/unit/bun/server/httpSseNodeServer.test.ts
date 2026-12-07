import { describe, expect, it } from "vitest";
import { createServer as createViteServer } from "vite";
import { appServerForwardPlugin } from "../../../../../launcher/appServerForward";

import {
	type AppServerContext,
	createAppServerContextWithoutCaptain,
	createInMemoryServerPushBus,
	listenAppServerNodeHttpServer,
	runGraphVersionCommand,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	appendManagedAsyncShellProcessRow,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { CURRENT_HTTP_SSE_ROUTE_VARIANTS } from "../../../../support/fixtures/server/httpRouteMatrixSupport";

const SSE_METHOD_BODY_SECRET = "HTTP_SSE_METHOD_BODY_SECRET";

describe("server Node HTTP SSE error boundaries", () => {
	it("ends an established proxied SSE response on cancellation and delivers updates after rebind", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_sse_restart";
		await persistGraphVersion(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("live", {
					context_mode: "fresh",
					initial_prompt: "Complete the check.",
				})
				.end("end")
				.edge("start_live", "start", "live")
				.edge("live_end", "live", "end")
				.build(),
		);
		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "complete_live",
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_complete_live",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: "Live check complete." },
							},
						},
					],
				},
			],
		});
		const oldBus = createInMemoryServerPushBus();
		const newBus = createInMemoryServerPushBus();
		const makeContext = (serverPushBus: typeof oldBus) => {
			const context = createAppServerContextWithoutCaptain({
				sessionId: db.session.session_id,
				db,
				ids: createDeterministicIdSource("sse-restart"),
				adapter,
				model: { provider_id: adapter.id, model_id: "deterministic" },
				serverPushBus,
			});
			return context;
		};
		const cancellation = new AbortController();
		let listener = await listenAppServerNodeHttpServer(makeContext(oldBus), {
			host: "127.0.0.1",
			port: 0,
			replayCancellationSignal: cancellation.signal,
		});
		const appPort = listener.port;
		const upstreamEvents: string[] = [];
		const proxy = await createViteServer({
			configFile: false,
			root: db.session.project_root,
			logLevel: "silent",
			appType: "custom",
			// The product's own forwarding, so this is the path the browser's live stream takes.
			plugins: [appServerForwardPlugin({ target: listener.url, prefixes: ["/sessions"], onUpstream: (event) => upstreamEvents.push(event) })],
			server: {
				middlewareMode: true,
				hmr: false,
				watch: null,
			},
		});
		const proxyListener = createServer(proxy.middlewares);
		const client = new AbortController();
		let oldReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let newReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let proxyUrl = "";
		try {
			proxyListener.listen(0, "127.0.0.1");
			await once(proxyListener, "listening");
			const address = proxyListener.address();
			if (!address || typeof address === "string")
				throw new Error("Missing proxy listener.");
			proxyUrl = `http://127.0.0.1:${address.port}`;
			process.stdout.write(
				`${JSON.stringify({ fixture: "sse-restart", pid: process.pid, appPort, proxyPort: address.port, database: db.session.db_path })}\n`,
			);
			const liveUrl = `${proxyUrl}/sessions/${db.session.session_id}/live`;
			const first = await fetch(liveUrl, { signal: client.signal });
			oldReader = first.body?.getReader();
			if (!oldReader) throw new Error("Missing initial SSE reader.");
			expect(
				new TextDecoder().decode((await oldReader.read()).value),
			).toContain(": nimblings-live");
			expect(oldBus.getSubscriberCount(db.session.session_id)).toBe(1);
			const deadline = new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								`Proxied SSE did not reach EOF after cancellation: ${upstreamEvents.join(",")}`,
							),
						),
					2_000,
				);
			});
			cancellation.abort();
			await listener.close();
			process.stdout.write(
				`${JSON.stringify({ fixture: "sse-restart", boundary: "listener-closed", upstreamEvents })}\n`,
			);
			expect(await Promise.race([oldReader.read(), deadline])).toMatchObject({
				done: true,
			});
			clearTimeout(timer);
			process.stdout.write(
				`${JSON.stringify({ fixture: "sse-restart", boundary: "eof" })}\n`,
			);
			expect(upstreamEvents).toContain("end");
			expect(upstreamEvents).not.toContain("aborted");
			expect(oldBus.getSubscriberCount(db.session.session_id)).toBe(0);
			const newContext = makeContext(newBus);
			listener = await listenAppServerNodeHttpServer(newContext, {
				host: "127.0.0.1",
				port: appPort,
			});
			const reopened = await fetch(liveUrl, { signal: client.signal });
			newReader = reopened.body?.getReader();
			if (!newReader) throw new Error("Missing reopened SSE reader.");
			expect(
				new TextDecoder().decode((await newReader.read()).value),
			).toContain(": nimblings-live");
			const result = await runGraphVersionCommand(newContext, {
				clientCommandId: "client_sse_restart",
				graphId: testGraphIdForVersion(graphVersionId),
				graphVersionId,
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				},
			});
			expect(result.status).toBe("accepted");
			process.stdout.write(
				`${JSON.stringify({ fixture: "sse-restart", boundary: "run-accepted", result })}\n`,
			);
			const frame = new TextDecoder().decode((await newReader.read()).value);
			expect(frame).toContain("event: target_updated");
			expect(frame).toContain('"server_message_id":"model_call_update:');
			expect(frame).toContain('"kind":"flow_run_page"');
			expect(newBus.getSubscriberCount(db.session.session_id)).toBe(1);
			process.stdout.write(
				`${JSON.stringify({ fixture: "sse-restart", pid: process.pid, eof: true, upstreamEvents, reconnected: true, newFlowPush: true })}\n`,
			);
		} finally {
			if (timer) clearTimeout(timer);
			client.abort();
			await oldReader?.cancel().catch(() => {});
			await newReader?.cancel().catch(() => {});
			oldBus.closeSession(db.session.session_id);
			newBus.closeSession(db.session.session_id);
			await listener.close();
			const proxyClosed = new Promise<void>((resolve, reject) => {
				proxyListener.close((error) => (error ? reject(error) : resolve()));
			});
			proxyListener.closeAllConnections();
			await proxyClosed;
			await proxy.close();
			await expect(fetch(`http://127.0.0.1:${appPort}`)).rejects.toThrow();
			if (proxyUrl) await expect(fetch(proxyUrl)).rejects.toThrow();
			process.stdout.write(
				`${JSON.stringify({ fixture: "sse-restart", pid: process.pid, appPort, proxyUrl, closed: true })}\n`,
			);
		}
	});

	it("serves every current SSE route matrix path through the real listener", async () => {
		const db = await openTempSessionDb();
		const serverPushBus = createInMemoryServerPushBus();
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "http_sse_matrix",
			operationId: "operation_shell_http_sse_matrix",
			processRef: "process_shell_http_sse_matrix",
		});
		const listener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			db,
			serverPushBus,
			shellProcessSnapshotSource: snapshotSource(
				"process_shell_http_sse_matrix",
				db,
			),
		} as AppServerContext);

		try {
			for (const route of CURRENT_HTTP_SSE_ROUTE_VARIANTS) {
				const abort = new AbortController();
				const response = await fetch(`${listener.url}${route.path}`, {
					signal: abort.signal,
				});
				expect(response.status).toBe(200);
				expect(response.headers.get("content-type")).toBe(
					"text/event-stream; charset=utf-8",
				);
				if (route.expectedRoute === "shell_live_output") {
					const reader = response.body?.getReader();
					if (!reader) throw new Error("expected SSE response body reader");
					const first = await reader.read();
					expect(first.done).toBe(false);
					expect(new TextDecoder().decode(first.value)).toContain(
						"event: shell_snapshot",
					);
					await reader.cancel();
				} else {
					await response.body?.cancel();
				}
				abort.abort();
			}
			await expectSubscriberCount(serverPushBus, "session_app_server", 0);
		} finally {
			serverPushBus.closeSession("session_app_server");
			await listener.close();
		}
	});

	it("serves Session live-route errors as JSON without opening an SSE subscription", async () => {
		const serverPushBus = createInMemoryServerPushBus();
		const wrongSessionListener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			serverPushBus,
		} as AppServerContext);
		const missingBusListener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
		} as AppServerContext);

		try {
			const wrongSession = await fetchJson(
				`${wrongSessionListener.url}/sessions/session_other/live`,
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				contentType: "application/json",
				body: {
					status: "not_found",
					session_id: "session_other",
				},
			});
			expect(serverPushBus.getSubscriberCount("session_app_server")).toBe(0);
			expect(serverPushBus.getSubscriberCount("session_other")).toBe(0);

			const missingBus = await fetchJson(
				`${missingBusListener.url}/sessions/session_app_server/live`,
			);
			expect(missingBus).toMatchObject({
				statusCode: 503,
				contentType: "application/json",
				body: {
					status: "unavailable",
					session_id: "session_app_server",
					code: "server_push_bus_unavailable",
				},
			});
		} finally {
			serverPushBus.closeSession("session_app_server");
			serverPushBus.closeSession("session_other");
			await wrongSessionListener.close();
			await missingBusListener.close();
		}
	});

	it("serves shell live-output attach errors as JSON without raw path leakage", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_http_sse_error";
		const processRef = "process_shell_http_sse_error";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "http_sse_error",
			operationId,
			processRef,
		});

		const serverPushBus = createInMemoryServerPushBus();
		const wrongSessionListener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			db,
			serverPushBus,
			shellProcessSnapshotSource: failOnSnapshotSource(),
		} as AppServerContext);
		const missingBusListener = await listenAppServerNodeHttpServer({
			sessionId: "session_app_server",
			db,
			shellProcessSnapshotSource: failOnSnapshotSource(),
		} as AppServerContext);

		try {
			const missingOperation = await fetchJson(
				`${wrongSessionListener.url}/sessions/session_app_server/operations/operation_shell_http_sse_missing/shell-output/live`,
			);
			expect(missingOperation).toMatchObject({
				statusCode: 404,
				contentType: "application/json",
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "operation_shell_http_sse_missing",
				},
			});
			expect(serverPushBus.getSubscriberCount("session_app_server")).toBe(0);

			const wrongSession = await fetchJson(
				`${wrongSessionListener.url}/sessions/session_other/operations/${operationId}/shell-output/live`,
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				contentType: "application/json",
				body: {
					status: "not_found",
					session_id: "session_other",
					operation_id: operationId,
				},
			});
			expect(serverPushBus.getSubscriberCount("session_app_server")).toBe(0);
			expect(serverPushBus.getSubscriberCount("session_other")).toBe(0);

			const missingBus = await fetchJson(
				`${missingBusListener.url}/sessions/session_app_server/operations/${operationId}/shell-output/live`,
			);
			expect(missingBus).toMatchObject({
				statusCode: 503,
				contentType: "application/json",
				body: {
					status: "unavailable",
					session_id: "session_app_server",
					operation_id: operationId,
					process_ref: processRef,
					error: {
						code: "server_push_bus_unavailable",
					},
				},
			});
			expectShellSseErrorRedacted(JSON.stringify(missingBus.body), db);
		} finally {
			serverPushBus.closeSession("session_app_server");
			serverPushBus.closeSession("session_other");
			await wrongSessionListener.close();
			await missingBusListener.close();
		}
	});

	it("rejects unsupported SSE methods before reading bodies or opening streams", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_http_sse_method";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "http_sse_method",
			operationId,
			processRef: "process_shell_http_sse_method",
		});
		const serverPushBus = createInMemoryServerPushBus();
		const listener = await listenAppServerNodeHttpServer(
			{
				sessionId: "session_app_server",
				db,
				serverPushBus,
				shellProcessSnapshotSource: failOnSnapshotSource(),
			} as AppServerContext,
			{ maxBodyBytes: 8 },
		);

		try {
			const responses = await Promise.all(
				CURRENT_HTTP_SSE_ROUTE_VARIANTS.map((route) =>
					requestUnsupportedMethod(
						route.expectedRoute === "shell_live_output"
							? `${listener.url}/sessions/session_app_server/operations/${operationId}/shell-output/live`
							: `${listener.url}${route.path}`,
					),
				),
			);

			for (const response of responses) {
				expect(response).toMatchObject({
					statusCode: 405,
					contentType: "application/json",
					body: {
						status: "method_not_allowed",
						code: "method_not_allowed",
						method: "PUT",
						allowed_methods: ["GET"],
					},
				});
				expectSseMethodBoundaryRedacted(JSON.stringify(response.body), db);
			}
			expect(serverPushBus.getSubscriberCount("session_app_server")).toBe(0);
		} finally {
			serverPushBus.closeSession("session_app_server");
			await listener.close();
		}
	});
});

function failOnSnapshotSource(): AppServerContext["shellProcessSnapshotSource"] {
	return {
		snapshot() {
			throw new Error(
				"Shell live-output error routes must not read snapshots.",
			);
		},
	};
}

function snapshotSource(
	processRef: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): AppServerContext["shellProcessSnapshotSource"] {
	return {
		snapshot(requestedProcessRef) {
			expect(requestedProcessRef).toBe(processRef);
			return {
				process_ref: processRef,
				command: "java SimpleHttpServer",
				cwd: db.session.project_root,
				status: "running",
				exit_code: null,
				signal: null,
				stdout: { text: "server booted\n", bytes: 14, truncated: false },
				stderr: { text: "", bytes: 0, truncated: false },
				duration_ms: 13,
			};
		},
	};
}

async function expectSubscriberCount(
	serverPushBus: ReturnType<typeof createInMemoryServerPushBus>,
	sessionId: string,
	count: number,
): Promise<void> {
	for (let attempt = 0; attempt < 10; attempt += 1) {
		if (serverPushBus.getSubscriberCount(sessionId) === count) return;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	expect(serverPushBus.getSubscriberCount(sessionId)).toBe(count);
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	contentType: string | null;
	body: Record<string, unknown>;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		contentType: response.headers.get("content-type"),
		body: (await response.json()) as Record<string, unknown>,
	};
}

async function requestUnsupportedMethod(url: string): Promise<{
	statusCode: number;
	contentType: string | null;
	body: Record<string, unknown>;
}> {
	const response = await fetch(url, {
		method: "PUT",
		body: SSE_METHOD_BODY_SECRET.repeat(20),
	});
	return {
		statusCode: response.status,
		contentType: response.headers.get("content-type"),
		body: (await response.json()) as Record<string, unknown>,
	};
}

function expectShellSseErrorRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"project_root",
		"db_path",
		"cwd",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

function expectSseMethodBoundaryRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		SSE_METHOD_BODY_SECRET,
		"payload_json",
		"raw_body",
		"project_root",
		"db_path",
		"cwd",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}
import { once } from "node:events";
import { createServer } from "node:http";
