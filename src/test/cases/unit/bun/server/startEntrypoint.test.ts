import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createSessionCommand,
	type StartedNimblingsServer,
	settleReplaySessionCloseTasks,
	startNimblingsServer,
} from "../../../../../server";
import { commandResultDTOSchema } from "../../../../../core";
import { type ModelProviderAdapter } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	closeSessionDb,
	isTerminalFlowRunStatus,
	openSessionDb,
	readFlowRun,
	type SessionDbHandle,
} from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	persistCompiledGraph,
	testGraphIdForVersion,
} from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

// Each case starts the real product host, some of them three times; the default 5 s is too tight.
describe("Nimblings server start entrypoint", { timeout: testTime(20_000) }, () => {
	it("starts a real AppServer in the requested workspace and keeps runtime state outside the project", async () => {
		const workspaceRoot = tempDir();
		const isolatedGlobalDir = tempDir();
		const server = await startNimblingsServer({
			workspaceRoot,
			globalConfigPath: join(isolatedGlobalDir, "config.json"),
			skillUserHome: join(isolatedGlobalDir, "home"),
			liveProviderCalls: false,
			port: 0,
			sessionId: "workspace_entrypoint",
			now: () => "2026-06-14T00:00:00.000Z",
		});
		try {
			console.info(`START-ENTRYPOINT regression opened pid=${process.pid} url=${server.url} workspace=${workspaceRoot}`);
			expect(server.workspaceRoot).toBe(workspaceRoot);
			expect(server.modelRuntime).toMatchObject({
				source: "built_in_default",
				config: {
					defaultProviderId: "openai",
					defaultModelId: "gpt-6.2-sol",
					providers: {
						openai: {
							authSource: "codex_chatgpt",
							reasoningEffort: "max",
						},
					},
				},
			});
			expect(server.nimblingsDir).toBe(join(workspaceRoot, ".nimblings"));
			expect(server.configPath).toBe(
				join(workspaceRoot, ".nimblings", "project.json"),
			);
			expect(server.db.session.project_root).toBe(workspaceRoot);
			expect(server.db.session.db_path).toBe(
				join(ensureWorkspaceStoragePaths(workspaceRoot).sessionsDir,
					"workspace_entrypoint.sqlite",
				),
			);
			expect(existsSync(join(workspaceRoot, ".nimblings"))).toBe(false);
			for (const name of ["sessions", "artifacts", "input-uploads", "playwright.json"])
				expect(existsSync(join(workspaceRoot, ".nimblings", name))).toBe(false);

			const response = await fetch(
				`${server.url}/sessions/workspace_entrypoint`,
			);
			expect(response.status).toBe(200);
			await expect(response.json()).resolves.toMatchObject({
				status: "ok",
				session_id: "workspace_entrypoint",
			});
		} finally {
			await server.close();
			await expect(fetch(`${server.url}/sessions`, { signal: AbortSignal.timeout(500) })).rejects.toThrow();
			console.info(`START-ENTRYPOINT regression closed pid=${process.pid} url=${server.url}`);
		}
	});

	it("serves the product Graph with the Graphviz dot layout", async () => {
		const workspaceRoot = tempDir();
		const sessionId = "workspace_dot_layout";
		const graphVersionId = "graph_version_dot_layout";
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId,
		});
		try {
			await persistCompiledGraph(
				server.db,
				graphVersionId,
				createGraphFixtureBuilder()
					.start("start")
					.aiNode("work", {
						context_mode: "fresh",
						initial_prompt: "Do the work.",
					})
					.end("end")
					.edge("start_work", "start", "work")
					.edge("work_end", "work", "end")
					.build(),
			);

			const response = await fetch(
				`${server.url}/sessions/${sessionId}/graph-versions/${graphVersionId}`,
			);
			expect(response.status).toBe(200);
			await expect(response.json()).resolves.toMatchObject({
				status: "ok",
				graph: {
					layout: {
						engine: "graphviz_dot",
						direction: "down",
						cache_key: expect.stringContaining("graphLayout:graphviz_dot:"),
						edges: [
							{ edge_id: "start_work", spline: expect.any(Array), arrow_tip: expect.any(Object) },
							{ edge_id: "work_end", spline: expect.any(Array), arrow_tip: expect.any(Object) },
						],
					},
				},
			});
		} finally {
			await server.close();
		}
	});

	it.each([
		{ closeKind: "ordinary", replayWaitForQuiescence: false },
		{ closeKind: "structured Replay", replayWaitForQuiescence: true },
	])(
		"releases Session lifetime ownership after an immediate $closeKind close and reopens cleanly",
		async ({ replayWaitForQuiescence }) => {
			const workspaceRoot = tempDir();
			const sessionId = replayWaitForQuiescence
				? "replay_clean_close"
				: "ordinary_clean_close";
			let observedAt = "2026-07-23T01:00:00.000Z";
			const first = await startNimblingsServer({
				workspaceRoot,
				port: 0,
				sessionId,
				replayWaitForQuiescence,
				now: () => observedAt,
			});
			expect(coordinationTableNames(first.db)).toEqual([]);
			expect(first.replayLifecycle === undefined).toBe(
				!replayWaitForQuiescence,
			);

			observedAt = "2026-07-23T01:01:00.000Z";
			await first.close();
			await withSessionDb(workspaceRoot, sessionId, async (db) => {
				expect(coordinationTableNames(db)).toEqual([]);
			});

			observedAt = "2026-07-23T01:02:00.000Z";
			const restarted = await startNimblingsServer({
				workspaceRoot,
				port: 0,
				sessionId,
				replayWaitForQuiescence,
				now: () => observedAt,
			});
			try {
				expect(coordinationTableNames(restarted.db)).toEqual([]);
			} finally {
				observedAt = "2026-07-23T01:03:00.000Z";
				await restarted.close();
			}
			await withSessionDb(workspaceRoot, sessionId, async (db) => {
				expect(coordinationTableNames(db)).toEqual([]);
			});
		},
	);

	it("preserves a restart-safe waiting InputRequest without inventing recovery work", async () => {
		const workspaceRoot = tempDir();
		const sessionId = "replay_unclean_restart_recovery";
		const graphVersionId = "graph_version_replay_unclean_restart_recovery";
		let observedAt = "2026-07-23T03:00:00.000Z";
		let activeServer: StartedNimblingsServer | undefined;
		const closedUrls: string[] = [];
		const observedPorts: string[] = [];
		try {
			const startReplayProduct = async () => {
				const server = await startNimblingsServer({
					workspaceRoot,
					host: "127.0.0.1",
					port: 0,
					sessionId,
					replayWaitForQuiescence: true,
					now: () => observedAt,
				});
				const url = new URL(server.url);
				expect(url.hostname).toBe("127.0.0.1");
				expect(Number(url.port)).toBeGreaterThan(0);
				observedPorts.push(url.port);
				return server;
			};
			const closeForRestart = async (server: StartedNimblingsServer) => {
				const lifecycle = server.replayLifecycle;
				if (!lifecycle) {
					throw new Error("Replay product host omitted its restart lifecycle.");
				}
				const url = server.url;
				await lifecycle.closeUncleanForRestart();
				closedUrls.push(url);
				await expect(
					fetch(`${url}/sessions`, { signal: AbortSignal.timeout(1_000) }),
				).rejects.toThrow();
			};

			activeServer = await startReplayProduct();
			expect(coordinationTableNames(activeServer.db)).toEqual([]);
			await persistCompiledGraph(
				activeServer.db,
				graphVersionId,
				createGraphFixtureBuilder()
					.start("start")
					.inputNode("input", { prompt: "Choose a gallery theme." })
					.end("end")
					.edge("start_input", "start", "input")
					.edge("input_end", "input", "end")
					.build(),
			);
			const started =
				await activeServer.context.flowRunService?.startGraphVersionRun({
					graphVersionId,
					clientCommandId: "client_replay_unclean_restart_run",
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
					},
				});
			if (!started || started.status !== "accepted") {
				throw new Error("Expected the product FlowRun to start.");
			}
			const flowRunId = started.flowRunId;
			await waitUntil(async () =>
				(await readFlowRun(activeServer!.db, flowRunId))?.status ===
				"waiting_input"
					? true
					: undefined,
			);

			const pendingInputs = activeServer.db.sqlite.prepare("SELECT input_request_id, status FROM input_requests ORDER BY input_request_id").all();
			expect(pendingInputs).toHaveLength(1);
			observedAt = "2026-07-23T03:01:00.000Z";
			await closeForRestart(activeServer);
			activeServer = undefined;

			activeServer = await startReplayProduct();
			expect(coordinationTableNames(activeServer.db)).toEqual([]);

			const firstPageResponse = await fetch(
				`${activeServer.url}/sessions/${sessionId}/flow-runs/${flowRunId}`,
			);
			expect(firstPageResponse.status).toBe(200);
			const firstPage = (await firstPageResponse.json()) as Record<
				string,
				unknown
			>;
			// 793561dc parks all unfinished Flows. The original invariant remains:
			// the same pending question survives, with no invented node recovery.
			expect(firstPage).toMatchObject({ flow_status: "paused" });
			expect(activeServer.db.sqlite.prepare("SELECT input_request_id, status FROM input_requests ORDER BY input_request_id").all()).toEqual(pendingInputs);
			expect(firstPage).not.toHaveProperty("recovery");
			expect(recoveryBoundaryCount(activeServer.db, flowRunId)).toBe(0);

			observedAt = "2026-07-23T03:02:00.000Z";
			await closeForRestart(activeServer);
			activeServer = undefined;

			activeServer = await startReplayProduct();
			expect(coordinationTableNames(activeServer.db)).toEqual([]);
			expect(recoveryBoundaryCount(activeServer.db, flowRunId)).toBe(0);
			const stablePageResponse = await fetch(
				`${activeServer.url}/sessions/${sessionId}/flow-runs/${flowRunId}`,
			);
			expect(stablePageResponse.status).toBe(200);
			const stablePage = (await stablePageResponse.json()) as Record<
				string,
				unknown
			>;
			expect(stablePage).toMatchObject({ flow_status: "paused" });
			expect(stablePage).not.toHaveProperty("recovery");
			expect(await activeServer.context.executionControlService!.resumeFlowRun({
				flowRunId: flowRunId, clientCommandId: "continue_restart_safe_question", requestedBy: { actorId: "actor_captain" },
			})).toMatchObject({ status: "completed" });
			expect(await readFlowRun(activeServer.db, flowRunId)).toMatchObject({
				status: "waiting_input",
			});
			expect(activeServer.db.sqlite.prepare("SELECT input_request_id, status FROM input_requests ORDER BY input_request_id").all()).toEqual(pendingInputs);

			const finalUrl = activeServer.url;
			observedAt = "2026-07-23T03:03:00.000Z";
			await activeServer.close();
			activeServer = undefined;
			closedUrls.push(finalUrl);
			await expect(
				fetch(`${finalUrl}/sessions`, { signal: AbortSignal.timeout(1_000) }),
			).rejects.toThrow();
			console.info(
				`[replay-restart-focused] pid=${process.pid} ports=${observedPorts.join(",")} closed=${closedUrls.length}`,
			);
		} finally {
			await activeServer?.close();
		}
	});

	it("fails an ordinary close that times out, keeps the database open, and lets a later close finish", async () => {
		const workspaceRoot = tempDir();
		const sessionId = "ordinary_deferred_close";
		let observedAt = "2026-07-23T02:00:00.000Z";
		let releaseModel!: () => void;
		let markModelEntered!: () => void;
		const modelGate = new Promise<void>((resolve) => {
			releaseModel = resolve;
		});
		const modelEntered = new Promise<void>((resolve) => {
			markModelEntered = resolve;
		});
		const fake = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "deferred_close_completion",
					match: { contains_text: "Hold this model call for shutdown." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_deferred_close_complete",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: "Deferred close settled." },
							},
						},
					],
				},
			],
		});
		const gatedAdapter: ModelProviderAdapter = {
			id: fake.id,
			capabilities: (selection) => fake.capabilities(selection),
			async *stream(input) {
				markModelEntered();
				await modelGate;
				for await (const event of fake.stream(input)) yield event;
			},
		};
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId,
			model: { provider_id: "fake", model_id: "deterministic" },
			modelAdapters: [gatedAdapter],
			now: () => observedAt,
		});
		try {
			const graphVersionId = "graph_version_deferred_close";
			await persistCompiledGraph(
				server.db,
				graphVersionId,
				createGraphFixtureBuilder()
					.start("start")
					.aiNode("worker", {
						context_mode: "fresh",
						initial_prompt: "Hold this model call for shutdown.",
					})
					.end("end")
					.edge("start_worker", "start", "worker")
					.edge("worker_end", "worker", "end")
					.build(),
			);
			const response = await fetch(
				`${server.url}/sessions/${sessionId}/graph-versions/${graphVersionId}/runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						client_command_id: "client_deferred_close_run",
						payload: {
							graph_id: testGraphIdForVersion(graphVersionId),
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_captain",
							},
						},
					}),
				},
			);
			expect(response.status).toBe(200);
			await promiseWithin(modelEntered, 5_000);
			await server.listener.close();

			observedAt = "2026-07-23T02:01:00.000Z";
			vi.useFakeTimers();
			const closing = server.close();
			const failure = expect(closing).rejects.toThrow(/database stays open.*Remaining owners/s);
			await vi.advanceTimersByTimeAsync(10_000);
			await failure;
			expect(server.getSessionDb(sessionId)).toBe(server.db);
			await expect(
				openSessionDb({
					project_root: workspaceRoot,
					session_id: sessionId,
					create_if_missing: false,
				}),
			).rejects.toMatchObject({ code: "session_db_locked" });

			vi.useRealTimers();
			releaseModel();
			// The failed close left the Session registered, so closing again finishes the work once it has settled.
			await server.close();
			expect(server.getSessionDb(sessionId)).toBeUndefined();
			await withSessionDb(workspaceRoot, sessionId, async (db) => {
				expect(coordinationTableNames(db)).toEqual([]);
			});

			observedAt = "2026-07-23T02:02:00.000Z";
			const restarted = await startNimblingsServer({
				workspaceRoot,
				port: 0,
				sessionId,
				now: () => observedAt,
			});
			try {
				expect(coordinationTableNames(restarted.db)).toEqual([]);
			} finally {
				observedAt = "2026-07-23T02:03:00.000Z";
				await restarted.close();
			}
		} finally {
			vi.useRealTimers();
			releaseModel();
		}
	});

	it("still closes a structured Replay database when cleanup fails", async () => {
		const calls: string[] = [];
		const cleanupFailure = new Error("cleanup failed");
		await expect(
			settleReplaySessionCloseTasks({
				cancelFlowWork() {
					calls.push("cancel");
				},
				async stopDrainer() {
					calls.push("drainer");
				},
				async stopSubagents() {
					calls.push("subagents-stop");
				},
				async waitForSubagents() {
					calls.push("subagents-wait");
				},
				async cleanupShell() {
					calls.push("shell");
					throw cleanupFailure;
				},
				async closeDatabase() {
					calls.push("database");
				},
			}),
		).rejects.toBeInstanceOf(AggregateError);
		expect(calls).toEqual([
			"cancel",
			"drainer",
			"subagents-stop",
			"subagents-wait",
			"shell",
			"database",
		]);
	});

	it("rejects filename-unsafe explicit Session IDs before opening storage", async () => {
		for (const sessionId of [
			"CaseAliasTarget",
			"session/unsafe",
			"session:unsafe",
			"session%2Funsafe",
		]) {
			const workspaceRoot = tempDir();
			await expect(
				startNimblingsServer({ workspaceRoot, port: 0, sessionId }),
			).rejects.toThrow(
				`Invalid Nimblings Session ID ${JSON.stringify(sessionId)}`,
			);
			expect(existsSync(join(workspaceRoot, ".nimblings"))).toBe(false);
		}
	});

	it("rejects case-variant and encoded aliases without opening or listing a duplicate Session", async () => {
		const workspaceRoot = tempDir();
		const normalizedSessionId = "casealiastarget";
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: normalizedSessionId,
		});
		try {
			const caseAliasResponse = await fetch(
				`${server.url}/sessions/CaseAliasTarget`,
			);
			const encodedAliasResponse = await fetch(
				`${server.url}/sessions/casealias%2Ftarget`,
			);
			const normalizedResponse = await fetch(
				`${server.url}/sessions/${normalizedSessionId}`,
			);
			const listResponse = await fetch(`${server.url}/sessions`);

			expect(normalizedResponse.status).toBe(200);
			expect(caseAliasResponse.status).toBe(404);
			await expect(caseAliasResponse.json()).resolves.toEqual({
				status: "not_found",
				session_id: "CaseAliasTarget",
			});
			expect(encodedAliasResponse.status).toBe(404);
			await expect(encodedAliasResponse.json()).resolves.toEqual({
				status: "not_found",
				session_id: "casealias/target",
			});
			const normalizedPage = (await normalizedResponse.json()) as Record<
				string,
				unknown
			>;
			expect(normalizedPage).toMatchObject({
				status: "ok",
				session_id: normalizedSessionId,
			});
			expect(normalizedPage).not.toHaveProperty("runtime");
			const list = (await listResponse.json()) as {
				sessions?: Array<{ session_id?: string }>;
			};
			expect(
				list.sessions?.filter(
					(session) => session.session_id === normalizedSessionId,
				),
			).toHaveLength(1);
			expect(list.sessions).not.toEqual(
				expect.arrayContaining([
					expect.objectContaining({ session_id: "CaseAliasTarget" }),
					expect.objectContaining({ session_id: "casealias/target" }),
				]),
			);
			expect(sessionDbNames(workspaceRoot)).toEqual([
				`${normalizedSessionId}.sqlite`,
			]);
			expect(
				sessionStorageFacts(server.db),
			).toEqual({ coordinationTableCount: 0, captainSeedEventCount: 2 });
		} finally {
			await server.close();
		}
	});

	it("creates and routes additional product sessions through the same listener", async () => {
		const workspaceRoot = tempDir();
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: "initial_session",
			now: () => "2026-06-14T00:00:00.000Z",
		});
		try {
			const createResponse = await fetch(`${server.url}/sessions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					client_command_id: "client_create_product_session",
					payload: {
						title: "Second product session",
						requested_by: { actor_id: "actor_captain" },
					},
				}),
			});
			expect(createResponse.status).toBe(200);
			const created = (await createResponse.json()) as {
				status?: string;
				result_ref?: { kind?: string; session_id?: string };
			};
			expect(created).toMatchObject({
				status: "completed",
				result_ref: { kind: "session" },
			});
			const createdSessionId = created.result_ref?.session_id;
			expect(createdSessionId).toMatch(/^session_/);

			const [initialResponse, createdResponse, listResponse] =
				await Promise.all([
					fetch(`${server.url}/sessions/initial_session`),
					fetch(`${server.url}/sessions/${createdSessionId}`),
					fetch(`${server.url}/sessions`),
				]);
			expect(initialResponse.status).toBe(200);
			expect(createdResponse.status).toBe(200);
			await expect(createdResponse.json()).resolves.toMatchObject({
				status: "ok",
				session_id: createdSessionId,
			});
			await expect(listResponse.json()).resolves.toMatchObject({
				status: "ok",
				sessions: expect.arrayContaining([
					expect.objectContaining({ session_id: "initial_session" }),
					expect.objectContaining({
						session_id: createdSessionId,
						title: "Second product session",
					}),
				]),
			});
			expect(
				existsSync(
					join(ensureWorkspaceStoragePaths(workspaceRoot).sessionsDir,
						`${createdSessionId}.sqlite`,
					),
				),
			).toBe(true);
		} finally {
			await server.close();
		}
	});

	it("coalesces concurrent host session.create attempts onto one product Session", async () => {
		const workspaceRoot = tempDir();
		const initialSessionId = "session_create_concurrency_host";
		const clientCommandId = "client_create_concurrent_session";
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		let releaseCreation: (() => void) | undefined;
		const creationGate = new Promise<void>((resolve) => {
			releaseCreation = resolve;
		});
		let signalCreationStarted: (() => void) | undefined;
		const creationStarted = new Promise<void>((resolve) => {
			signalCreationStarted = resolve;
		});
		let serviceCalls = 0;
		const productService = server.context.sessionCreationService;
		if (!productService) throw new Error("Expected product Session service");
		server.context.sessionCreationService = {
			async createSession(input) {
				serviceCalls += 1;
				signalCreationStarted?.();
				await creationGate;
				return productService.createSession(input);
			},
		};

		try {
			const requests = Array.from({ length: 6 }, () =>
				createSessionCommand(server.context, {
					clientCommandId,
					title: "Concurrent product session",
					requestedBy: { actorId: "actor_captain" },
				}),
			);
			await creationStarted;
			releaseCreation?.();
			const results = await Promise.all(requests);
			expect(results.map((result) => result.status)).toEqual(
				Array.from({ length: 6 }, () => "completed"),
			);
			const completedResults = results.map((result) => {
				if (result.status !== "completed") {
					throw new Error(`Expected completed Session create, got ${result.status}`);
				}
				return result;
			});
			expect(serviceCalls).toBe(1);
			const commandIds = new Set(
				completedResults.map((result) => result.command_id),
			);
			const createdSessionIds = new Set(
				completedResults.map((result) => result.result_ref?.session_id),
			);
			expect(commandIds.size).toBe(1);
			expect(createdSessionIds.size).toBe(1);
			const commandId = [...commandIds][0] ?? "";
			const createdSessionId = [...createdSessionIds][0] ?? "";
			expect(commandId).toBe(clientCommandId);
			expect(createdSessionId).toBe(sessionIdForCreateCommand(commandId));
			expect(readSessionCreateCommand(server.db, clientCommandId)).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual(
				[`${initialSessionId}.sqlite`, `${createdSessionId}.sqlite`].sort(),
			);
			expect(
				sessionStorageFacts(requireOpenSessionDb(server, createdSessionId)),
			).toEqual({ coordinationTableCount: 0, captainSeedEventCount: 2 });
		} finally {
			releaseCreation?.();
			await server.close();
		}
	});

	it("rejects a host session.create result for a different Session", async () => {
		const workspaceRoot = tempDir();
		const initialSessionId = "session_create_result_integrity_host";
		const clientCommandId = "client_create_mismatched_result_ref";
		const title = "Mismatched service result";
		const wrongSessionId = "session_arbitrary_service_result";
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		let serviceCalls = 0;
		let targetSessionId = "";
		server.context.sessionCreationService = {
			createSession(input) {
				serviceCalls += 1;
				targetSessionId = input.targetSessionId;
				return commandResultDTOSchema.parse({
					status: "completed",
					command_id: input.commandId,
					command_type: "session.create",
					result_ref: { kind: "session", session_id: wrongSessionId },
					read_model_hint: {
						kind: "session_page",
						session_id: wrongSessionId,
					},
				});
			},
		};

		try {
			const first = await postSessionCreate(server.url, {
				clientCommandId,
				title,
			});
			const commandId = first.command_id ?? "";
			expect(commandId).toBe(clientCommandId);
			expect(targetSessionId).toBe(sessionIdForCreateCommand(commandId));
			expect(first).toEqual({
				status: "failed",
				command_id: commandId,
				command_type: "session.create",
				error: {
					code: "session_create_failed",
					message: `Session creation service returned Session ID ${JSON.stringify(wrongSessionId)}; expected ${JSON.stringify(targetSessionId)}.`,
				},
			});
			expect(first).not.toHaveProperty("result_ref");
			expect(first).not.toHaveProperty("current_ref");
			expect(first).not.toHaveProperty("read_model_hint");
			expect(readSessionCreateCommand(server.db, clientCommandId)).toBeUndefined();
			expect(
				existsSync(
					join(ensureWorkspaceStoragePaths(workspaceRoot).sessionsDir,
						`${wrongSessionId}.sqlite`,
					),
				),
			).toBe(false);
			expect(
				existsSync(
					join(ensureWorkspaceStoragePaths(workspaceRoot).sessionsDir,
						`${targetSessionId}.sqlite`,
					),
				),
			).toBe(false);
			expect(sessionDbNames(workspaceRoot)).toEqual([
				`${initialSessionId}.sqlite`,
			]);

			const retry = await postSessionCreate(server.url, {
				clientCommandId,
				title,
			});
			expect(retry).toEqual(first);
			expect(serviceCalls).toBe(2);

			const changedRequest = await postSessionCreate(server.url, {
				clientCommandId,
				title: "Changed mismatched-result title",
			});
			expect(changedRequest).toEqual(first);
			expect(serviceCalls).toBe(3);
			expect(sessionDbNames(workspaceRoot)).toEqual([
				`${initialSessionId}.sqlite`,
			]);
		} finally {
			await server.close();
		}
	});

	it("reopens the same deterministic host-created Session without an execution Command", async () => {
		const workspaceRoot = tempDir();
		const initialSessionId = "session_create_idempotency_host";
		const clientCommandId = "client_create_idempotent_session";
		const first = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		let createdSessionId = "";
		let storageCommandId = "";
		try {
			const completed = await postSessionCreate(first.url, {
				clientCommandId,
				title: "Deterministic host session",
			});
			expect(completed).toMatchObject({
				status: "completed",
				command_type: "session.create",
				result_ref: { kind: "session" },
			});
			createdSessionId = completed.result_ref?.session_id ?? "";
			storageCommandId = completed.command_id ?? "";
			expect(storageCommandId).toBe(clientCommandId);
			expect(createdSessionId).toBe(
				sessionIdForCreateCommand(storageCommandId),
			);

			const repeat = await postSessionCreate(first.url, {
				clientCommandId,
				title: "Deterministic host session",
			});
			expect(repeat).toMatchObject({
				status: "completed",
				result_ref: {
					kind: "session",
					session_id: createdSessionId,
				},
			});

			const changedTitle = await postSessionCreate(first.url, {
				clientCommandId,
				title: "Ignored title for the existing Session",
			});
			expect(changedTitle).toMatchObject({
				status: "completed",
				result_ref: {
					kind: "session",
					session_id: createdSessionId,
				},
			});
			expect(readSessionCreateCommand(first.db, clientCommandId)).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual(
				[`${initialSessionId}.sqlite`, `${createdSessionId}.sqlite`].sort(),
			);
		} finally {
			await first.close();
		}

		const restarted = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		try {
			const reopened = await postSessionCreate(restarted.url, {
				clientCommandId,
				title: "Deterministic host session",
			});
			expect(reopened).toMatchObject({
				status: "completed",
				result_ref: {
					kind: "session",
					session_id: createdSessionId,
				},
			});

			const listResponse = await fetch(`${restarted.url}/sessions`);
			const list = (await listResponse.json()) as {
				sessions?: Array<{ session_id?: string }>;
			};
			expect(
				list.sessions?.filter(
					(session) => session.session_id === createdSessionId,
				),
			).toHaveLength(1);
			expect(
				readSessionCreateCommand(restarted.db, clientCommandId),
			).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual(
				[`${initialSessionId}.sqlite`, `${createdSessionId}.sqlite`].sort(),
			);
		} finally {
			await restarted.close();
		}
	});

	it("keeps pre-side-effect session.create outside the execution Command queue across restart", async () => {
		const workspaceRoot = tempDir();
		const initialSessionId = "session_create_pre_side_effect_host";
		const clientCommandId = "client_create_pre_side_effect_restart";
		const title = "Recovered before side effect";
		const first = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		try {
			// Session creation is a host administrative mutation, not one of the
			// thirteen durable execution Command types in this Session database.
			expect(
				readSessionCreateCommand(first.db, clientCommandId),
			).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual([
				`${initialSessionId}.sqlite`,
			]);
		} finally {
			await first.close();
		}

		const targetSessionId = sessionIdForCreateCommand(clientCommandId);
		const restarted = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		try {
			const recovered = await postSessionCreate(restarted.url, {
				clientCommandId,
				title,
			});
			expect(recovered).toMatchObject({
				status: "completed",
				command_id: clientCommandId,
				result_ref: { kind: "session", session_id: targetSessionId },
			});
			const repeat = await postSessionCreate(restarted.url, {
				clientCommandId,
				title,
			});
			expect(repeat).toMatchObject({
				status: "completed",
				result_ref: { kind: "session", session_id: targetSessionId },
			});
			expect(
				readSessionCreateCommand(restarted.db, clientCommandId),
			).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual(
				[`${initialSessionId}.sqlite`, `${targetSessionId}.sqlite`].sort(),
			);
			expect(sessionStorageFacts(requireOpenSessionDb(restarted, targetSessionId))).toEqual(
				{ coordinationTableCount: 0, captainSeedEventCount: 2 },
			);
			await expectSingleListedSession(restarted.url, targetSessionId);
		} finally {
			await restarted.close();
		}
	});

	it("keeps host session.create outside the execution Command transaction after its side effect", async () => {
		const workspaceRoot = tempDir();
		const initialSessionId = "session_create_post_side_effect_host";
		const clientCommandId = "client_create_post_side_effect_restart";
		const title = "Recovered after side effect";
		const first = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		const productService = first.context.sessionCreationService;
		if (!productService) throw new Error("Expected product Session service");
		const originalTransaction = first.db.transaction;
		let targetSessionId = "";
		first.context.sessionCreationService = {
			async createSession(input) {
				const result = await productService.createSession(input);
				targetSessionId = input.targetSessionId;
				const forbidExecutionCommandWrite: SessionDbHandle["transaction"] = <T>(
					ignoredFn: (tx: SessionDbHandle) => T,
				): T => {
					throw new Error("host session.create touched execution Command storage");
				};
				first.db.transaction = forbidExecutionCommandWrite;
				return result;
			},
		};

		const commandId = clientCommandId;
		try {
			const completed = await postSessionCreateResponse(first.url, {
				clientCommandId,
				title,
			});
			expect(completed.status).toBe(200);
			await expect(completed.json()).resolves.toMatchObject({
				status: "completed",
				command_id: commandId,
				result_ref: { kind: "session", session_id: targetSessionId },
			});
			first.db.transaction = originalTransaction;
			expect(targetSessionId).toBe(sessionIdForCreateCommand(commandId));
			expect(readSessionCreateCommand(first.db, clientCommandId)).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual(
				[`${initialSessionId}.sqlite`, `${targetSessionId}.sqlite`].sort(),
			);
			expect(sessionStorageFacts(requireOpenSessionDb(first, targetSessionId))).toEqual(
				{ coordinationTableCount: 0, captainSeedEventCount: 2 },
			);
		} finally {
			first.db.transaction = originalTransaction;
			await first.close();
		}

		const restarted = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		try {
			const reopened = await postSessionCreate(restarted.url, {
				clientCommandId,
				title,
			});
			expect(reopened).toMatchObject({
				status: "completed",
				command_id: commandId,
				result_ref: { kind: "session", session_id: targetSessionId },
			});
			const repeat = await postSessionCreate(restarted.url, {
				clientCommandId,
				title,
			});
			expect(repeat).toMatchObject({
				status: "completed",
				result_ref: { kind: "session", session_id: targetSessionId },
			});
			expect(
				readSessionCreateCommand(restarted.db, clientCommandId),
			).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual(
				[`${initialSessionId}.sqlite`, `${targetSessionId}.sqlite`].sort(),
			);
			expect(sessionStorageFacts(requireOpenSessionDb(restarted, targetSessionId))).toEqual(
				{ coordinationTableCount: 0, captainSeedEventCount: 2 },
			);
			await expectSingleListedSession(restarted.url, targetSessionId);
		} finally {
			await restarted.close();
		}
	});

	it("does not persist a failed host session.create in the execution Command queue", async () => {
		const workspaceRoot = tempDir();
		const initialSessionId = "session_create_failure_host";
		const clientCommandId = "client_create_failed_session";
		const firstServer = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		let serviceCalls = 0;
		firstServer.context.sessionCreationService = {
			createSession() {
				serviceCalls += 1;
				throw new Error("deterministic create failure");
			},
		};
		let failedCommandId = "";
		try {
			const first = await postSessionCreate(firstServer.url, {
				clientCommandId,
				title: "Failed session",
			});
			expect(first).toMatchObject({
				status: "failed",
				command_type: "session.create",
			});
			failedCommandId = first.command_id ?? "";
			expect(failedCommandId).toBe(clientCommandId);

			const retry = await postSessionCreate(firstServer.url, {
				clientCommandId,
				title: "Failed session",
			});
			expect(retry).toMatchObject({
				status: "failed",
				command_id: failedCommandId,
				command_type: "session.create",
			});

			const changedRequest = await postSessionCreate(firstServer.url, {
				clientCommandId,
				title: "Different failed session",
			});
			expect(changedRequest).toMatchObject({
				status: "failed",
				command_id: failedCommandId,
				command_type: "session.create",
			});
			expect(serviceCalls).toBe(3);
			expect(
				readSessionCreateCommand(firstServer.db, clientCommandId),
			).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual([
				`${initialSessionId}.sqlite`,
			]);
		} finally {
			await firstServer.close();
		}

		const restarted = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: initialSessionId,
		});
		const restartedProductService = restarted.context.sessionCreationService;
		if (!restartedProductService) {
			throw new Error("Expected restarted product Session service");
		}
		let restartedServiceCalls = 0;
		restarted.context.sessionCreationService = {
			createSession(input) {
				restartedServiceCalls += 1;
				return restartedProductService.createSession(input);
			},
		};
		try {
			const recovered = await postSessionCreate(restarted.url, {
				clientCommandId,
				title: "Failed session",
			});
			expect(recovered).toMatchObject({
				status: "completed",
				command_id: failedCommandId,
				command_type: "session.create",
				result_ref: {
					kind: "session",
					session_id: sessionIdForCreateCommand(clientCommandId),
				},
			});
			const repeat = await postSessionCreate(restarted.url, {
				clientCommandId,
				title: "Different failed session after restart",
			});
			expect(repeat).toMatchObject({
				status: "completed",
				command_id: failedCommandId,
			});
			expect(restartedServiceCalls).toBe(2);
			expect(readSessionCreateCommand(restarted.db, clientCommandId)).toBeUndefined();
			expect(sessionDbNames(workspaceRoot)).toEqual(
				[
					`${initialSessionId}.sqlite`,
					`${sessionIdForCreateCommand(clientCommandId)}.sqlite`,
				].sort(),
			);
		} finally {
			await restarted.close();
		}
	});

	it("autonomously drains product-host FlowRuns without test-owned scheduler kicks", async () => {
		const workspaceRoot = tempDir();
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: "background_runtime_session",
		});
		try {
			const graph = createGraphFixtureBuilder()
				.start("start")
				.end("end")
				.edge("edge_start_end", "start", "end")
				.build();
			await persistCompiledGraph(
				server.db,
				"graph_version_background_runtime",
				graph,
			);
			const subscription = server.context.serverPushBus?.subscribe({
				sessionId: "background_runtime_session",
			});
			if (!subscription) throw new Error("Expected product ServerPush bus");
			const runResponse = await fetch(
				`${server.url}/sessions/background_runtime_session/graph-versions/graph_version_background_runtime/runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						client_command_id: "client_background_runtime",
						payload: {
							graph_id: testGraphIdForVersion(
								"graph_version_background_runtime",
							),
							requested_by: { actor_id: "actor_captain" },
						},
					}),
				},
			);
			const runResult = (await runResponse.json()) as {
				status?: string;
				target_ref?: { flow_run_id?: string };
			};
			expect(runResult.status).toBe("accepted");
			const flowRunId = runResult.target_ref?.flow_run_id ?? "";
			expect(flowRunId).toMatch(/^flow_/);

			const terminal = await waitUntil(async () => {
				const flowRun = await readFlowRun(server.db, flowRunId);
				return flowRun && isTerminalFlowRunStatus(flowRun.status)
					? flowRun
					: undefined;
			});
			expect(terminal.status).toBe("succeeded");
			expect(terminal.terminal_at).toEqual(expect.any(String));

			const pushes = [];
			while (subscription.pendingCount > 0) {
				const next = await subscription.next();
				if (!next.done) pushes.push(next.value);
			}
			expect(pushes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						kind: "target_updated",
						read_model_hints: expect.arrayContaining([
							expect.objectContaining({
								kind: "flow_run_page",
								flow_run_id: flowRunId,
							}),
						]),
					}),
				]),
			);
			subscription.close();
		} finally {
			await server.close();
		}
	});

	it("keeps an accepted Run queued for retry when the fallback kick throws before durable execution", async () => {
		const workspaceRoot = tempDir();
		const server = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: "first_kick_recovery_session",
		});
		try {
			const graphVersionId = "graph_version_first_kick_recovery";
			await persistCompiledGraph(
				server.db,
				graphVersionId,
				createGraphFixtureBuilder()
					.start("start")
					.end("end")
					.edge("edge_start_end", "start", "end")
					.build(),
			);
			server.context.wakeFlowRuntime = undefined;
			server.context.flowRuntimeService = {
				async kick() {
					throw new Error("injected_fallback_kick_failure");
				},
			};

			const response = await fetch(
				`${server.url}/sessions/first_kick_recovery_session/graph-versions/${graphVersionId}/runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						client_command_id: "client_first_product_kick_recovery",
						payload: {
							graph_id: testGraphIdForVersion(graphVersionId),
							requested_by: { actor_id: "actor_captain" },
						},
					}),
				},
			);
			const result = (await response.json()) as {
				status?: string;
				target_ref?: { flow_run_id?: string };
			};
			expect({ http_status: response.status, result }).toMatchObject({
				http_status: 200,
				result: { status: "accepted" },
			});
			const flowRunId = result.target_ref?.flow_run_id ?? "";
			expect(await readFlowRun(server.db, flowRunId)).toMatchObject({ status: "queued" });
			expect(await readFlowRun(server.db, flowRunId)).not.toHaveProperty("recovery_node_run_id");
			expect(
				server.db.sqlite
					.prepare("SELECT COUNT(*) AS count FROM node_runs WHERE flow_run_id=?")
					.get(flowRunId),
			).toEqual({ count: 0 });
			expect(
				server.db.sqlite
				.prepare(`
					SELECT status FROM commands
					WHERE client_command_id='client_first_product_kick_recovery'
				`)
				.get(),
			).toEqual({ status: "applied" });
		} finally {
			await server.close();
		}
	});

	it("rediscovers created product sessions after a host restart", async () => {
		const workspaceRoot = tempDir();
		const first = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: "restart_initial",
		});
		let createdSessionId = "";
		try {
			const response = await fetch(`${first.url}/sessions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					client_command_id: "client_create_before_restart",
					payload: {
						title: "Durable product session",
						requested_by: { actor_id: "actor_captain" },
					},
				}),
			});
			const created = (await response.json()) as {
				result_ref?: { session_id?: string };
			};
			createdSessionId = created.result_ref?.session_id ?? "";
			expect(createdSessionId).toMatch(/^session_/);
		} finally {
			await first.close();
		}

		const restarted = await startNimblingsServer({
			workspaceRoot,
			port: 0,
			sessionId: "restart_initial",
		});
		try {
			const [listResponse, pageResponse] = await Promise.all([
				fetch(`${restarted.url}/sessions`),
				fetch(`${restarted.url}/sessions/${createdSessionId}`),
			]);
			expect(pageResponse.status).toBe(200);
			await expect(listResponse.json()).resolves.toMatchObject({
				status: "ok",
				sessions: expect.arrayContaining([
					expect.objectContaining({
						session_id: createdSessionId,
						title: "Durable product session",
					}),
				]),
			});
		} finally {
			await restarted.close();
		}
	});
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-start-entrypoint-"));
	tempDirs.push(dir);
	return dir;
}

async function waitUntil<T>(
	read: () => Promise<T | undefined>,
	timeoutMs = 5_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function promiseWithin<T>(
	promise: Promise<T>,
	timeoutMs: number,
): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`Timed out after ${timeoutMs}ms`)),
					timeoutMs,
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

type SessionCreateResult = {
	status?: string;
	command_id?: string;
	command_type?: string;
	reason?: string;
	existing_command_id?: string;
	result_ref?: { kind?: string; session_id?: string };
	current_ref?: { kind?: string; session_id?: string };
	existing_result_ref?: { kind?: string; session_id?: string };
};

async function postSessionCreate(
	serverUrl: string,
	input: { clientCommandId: string; title: string },
): Promise<SessionCreateResult> {
	const response = await postSessionCreateResponse(serverUrl, input);
	expect(response.status).toBe(200);
	return (await response.json()) as SessionCreateResult;
}

function postSessionCreateResponse(
	serverUrl: string,
	input: { clientCommandId: string; title: string },
): Promise<Response> {
	return fetch(`${serverUrl}/sessions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_command_id: input.clientCommandId,
			payload: {
				title: input.title,
				requested_by: { actor_id: "actor_captain" },
			},
		}),
	});
}

type SessionCreateCommandRow = {
	command_id: string;
	status: string;
};

function readSessionCreateCommand(
	db: SessionDbHandle,
	clientCommandId: string,
): SessionCreateCommandRow | undefined {
	return (
		db.sqlite
		.prepare(
			"SELECT command_id, status FROM commands WHERE client_command_id = ? AND command_type = 'session.create'",
		)
		.get(clientCommandId) as SessionCreateCommandRow | null
	) ?? undefined;
}

function sessionDbNames(workspaceRoot: string): string[] {
	return readdirSync(ensureWorkspaceStoragePaths(workspaceRoot).sessionsDir)
		.filter((name) => name.endsWith(".sqlite"))
		.sort();
}

function sessionIdForCreateCommand(commandId: string): string {
	return `session_${commandId}`;
}

function sessionStorageFacts(db: SessionDbHandle): {
	coordinationTableCount: number;
	captainSeedEventCount: number;
} {
	const coordinationTables = db.sqlite
		.prepare(
			`SELECT COUNT(*) AS count FROM sqlite_schema
				 WHERE type='table' AND name IN (
				   'runtime_instances','runner_leases','actor_execution_leases',
				   'flow_work_items','agent_child_turn_queue_items'
				 )`,
		)
		.get() as { count: number };
	const captainSeedEvents = db.sqlite
		.prepare(
			"SELECT COUNT(*) AS count FROM events WHERE event_type IN ('actor.created', 'conversation.created')",
		)
		.get() as { count: number };
	return {
		coordinationTableCount: coordinationTables.count,
		captainSeedEventCount: captainSeedEvents.count,
	};
}

function requireOpenSessionDb(
	server: StartedNimblingsServer,
	sessionId: string,
): SessionDbHandle {
	const db = server.getSessionDb(sessionId);
	if (!db) throw new Error(`Expected open product Session ${sessionId}`);
	return db;
}

function coordinationTableNames(db: SessionDbHandle): string[] {
	return (
		db.sqlite
			.prepare(`
				SELECT name FROM sqlite_schema
				WHERE type='table' AND name IN (
				  'runtime_instances','runner_leases','actor_execution_leases',
				  'flow_work_items','agent_child_turn_queue_items'
				)
				ORDER BY name
			`)
			.all() as Array<{ name: string }>
	).map((row) => row.name);
}

async function expectSingleListedSession(
	serverUrl: string,
	sessionId: string,
): Promise<void> {
	const response = await fetch(`${serverUrl}/sessions`);
	expect(response.status).toBe(200);
	const list = (await response.json()) as {
		sessions?: Array<{ session_id?: string }>;
	};
	expect(
		list.sessions?.filter((session) => session.session_id === sessionId),
	).toHaveLength(1);
}

function recoveryBoundaryCount(db: SessionDbHandle, flowRunId: string): number {
	return (
		db.sqlite
			.prepare(`
				SELECT COUNT(*) AS count
				FROM events event
				JOIN node_runs node_run
				  ON event.subject_kind='node_run'
				 AND event.subject_id=node_run.node_run_id
				WHERE event.event_type='node_run.recovery_eligible'
				  AND node_run.flow_run_id=?
			`)
			.get(flowRunId) as { count: number }
	).count;
}

async function withSessionDb<T>(
	workspaceRoot: string,
	sessionId: string,
	read: (db: SessionDbHandle) => Promise<T>,
): Promise<T> {
	const { db } = await openSessionDb({
		project_root: workspaceRoot,
		session_id: sessionId,
		create_if_missing: false,
	});
	try {
		return await read(db);
	} finally {
		await closeSessionDb(db);
	}
}
