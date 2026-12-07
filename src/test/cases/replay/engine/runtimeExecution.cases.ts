import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	runProductSessionStartupSequence,
	type StartedNimblingsServer,
} from "../../../../server";
import {
	closeSessionDb,
	openSessionDb,
	type SessionDbHandle,
} from "../../../../storage";
import {
	closeReplayProductServerForRestart,
	executeRestartLifecycle,
	executeScenarioActions,
	finalizeReplayAttemptArtifacts,
	reopenSelectedSessionForFrozenExport,
} from "../../../tooling/replay/engine/runtime";
import {
	graphBindingResolver,
	designSeedScenario,
	graphActionScenario,
	rejectUnexpectedGraphBinding,
	settleGuard,
} from "../../../support/replay/engine/runtimeHarness.support";
import { Database } from "bun:sqlite";
import { type ReplayResourceRuntimeBinding } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";

describe("REPLAY-002 normalized runtime composition", () => {
	it("reads the exact public Restart action and routes it separately from flow.resume", async () => {
		const scenario = graphActionScenario({ recoveryAction: true });
		const calls: Array<{ method: string; path: string; body?: unknown }> = [];
		await executeScenarioActions({
			scenario_input: scenario,
			resolve_graph_binding: graphBindingResolver(
				"graph_recovery_action",
			),
			request: async (request) => {
				calls.push(request);
				if (request.path === "/sessions")
					return {
						status: "completed",
						result_ref: {
							kind: "session",
							session_id: "session_recovery_action",
						},
					};
				if (request.path.endsWith("/captain-turns"))
					return {
						status: "completed",
						result_ref: {
							kind: "graph_preview",
							graph_id: "graph_recovery_action",
							graph_preview_id: "preview_recovery_action",
						},
					};
				if (
					request.method === "GET" &&
					request.path.endsWith("/preview_recovery_action")
				)
					return {
						status: "ok",
						session_id: "session_recovery_action",
						graph_id: "graph_recovery_action",
						graph_preview_id: "preview_recovery_action",
						preview_hash: "preview_hash_recovery_action",
						created_by_actor_id: "actor_captain",
						created_by_conversation_id: "conversation_captain",
						created_by_turn_id: "turn_captain-prompt-01",
					};
				if (request.path.endsWith("/graph-previews/confirm"))
					return {
						status: "completed",
						result_ref: {
							kind: "graph_version",
							graph_version_id: "graph_version_recovery_action",
						},
					};
				if (
					request.path.endsWith(
						"/graph-versions/graph_version_recovery_action/runs",
					)
				)
					return {
						status: "accepted",
						target_ref: {
							kind: "flow_run",
							flow_run_id: "flow_run_recovery_action",
						},
					};
				if (
					request.method === "GET" &&
					request.path.endsWith("/flow-runs/flow_run_recovery_action")
				)
					return {
						status: "ok",
						kind: "flow_run",
						session_id: "session_recovery_action",
						graph_id: "graph_recovery_action",
						flow_run_id: "flow_run_recovery_action",
						flow_status: "interrupted",
						actions: [{ action_id: "flow_run.restart", kind: "command", target_ref: { kind: "flow_run", session_id: "session_recovery_action", flow_run_id: "flow_run_recovery_action" } }],
						recovery: {
							needed: true,
							status: "interrupted",
							recovery_id: "recovery_product_written",
							can_restart: true,
						},
					};
				if (request.path.endsWith("/flow-runs/flow_run_recovery_action/restart"))
					return {
						status: "completed",
						command_type: "flow.restart",
						result_ref: {
							kind: "flow_run",
							flow_run_id: "flow_run_restarted_action",
						},
					};
				throw new Error(`Unexpected request ${request.method} ${request.path}`);
			},
		});

		const resume = calls.find((call) =>
			call.path.endsWith("/flow-runs/flow_run_recovery_action/restart"),
		);
		expect(resume).toMatchObject({
			method: "POST",
			path: "/sessions/session_recovery_action/flow-runs/flow_run_recovery_action/restart",
			body: {
				client_command_id: "normalized_recovery-restart-01",
				payload: {
					requested_by: {
						actor_id: "actor_captain",
					},
				},
			},
		});
		expect(
			calls.some((call) =>
				call.path.endsWith("/flow-runs/flow_run_recovery_action/resume"),
			),
		).toBe(false);
	});

	it("waits for Continue to reach waiting_agent before directly dispatching a source queue message", async () => {
		const scenario = graphActionScenario({
			recoveryAction: true,
			queueAction: true,
		});
		const sourceQueue = scenario.scenario.actions.find(
			(action) => action.action_id === "coordinator-queue-01",
		);
		expect(sourceQueue).toMatchObject({
			payload: { mode: "queue" },
			target: {
				ref: {
					type: "conversation",
					actor: { node: { name: "coordinator_1" } },
				},
			},
		});
		expect(JSON.stringify(sourceQueue)).not.toMatch(
			/node_run|active_turn|flow_run_id/u,
		);
		const calls: Array<{ method: string; path: string; body?: unknown }> = [];
		const observedFlowStatuses: string[] = [];
		let continued = false;
		const result = await executeScenarioActions({
			scenario_input: scenario,
			resolve_graph_binding: graphBindingResolver(
				"graph_recovery_queue",
			),
			request: async (request) => {
				calls.push(request);
				if (request.path === "/sessions")
					return {
						status: "completed",
						result_ref: {
							kind: "session",
							session_id: "session_recovery_queue",
						},
					};
				if (request.method === "GET" && request.path === "/sessions/session_recovery_queue") {
					observedFlowStatuses.push(continued ? "waiting_agent" : "paused");
					return {
						status: "ok", kind: "session", session_id: "session_recovery_queue",
						active_flow_run_ids: ["flow_run_recovery_queue"],
						active_flow_runs: [{ flow_run_id: "flow_run_recovery_queue", graph_id: "graph_recovery_queue", status: continued ? "waiting_agent" : "paused" }],
					};
				}
				if (request.path.endsWith("/captain-turns"))
					return {
						status: "completed",
						result_ref: {
							kind: "graph_preview",
							graph_id: "graph_recovery_queue",
							graph_preview_id: "preview_recovery_queue",
						},
					};
				if (
					request.method === "GET" &&
					request.path.endsWith("/preview_recovery_queue")
				)
					return {
						status: "ok",
						session_id: "session_recovery_queue",
						graph_id: "graph_recovery_queue",
						graph_preview_id: "preview_recovery_queue",
						preview_hash: "preview_hash_recovery_queue",
						created_by_actor_id: "actor_captain",
						created_by_conversation_id: "conversation_captain",
						created_by_turn_id: "turn_captain-prompt-01",
					};
				if (request.path.endsWith("/graph-previews/confirm"))
					return {
						status: "completed",
						result_ref: {
							kind: "graph_version",
							graph_version_id: "graph_version_recovery_queue",
						},
					};
				if (
					request.path.endsWith(
						"/graph-versions/graph_version_recovery_queue/runs",
					)
				)
					return {
						status: "accepted",
						target_ref: {
							kind: "flow_run",
							flow_run_id: "flow_run_recovery_queue",
						},
					};
				if (
					request.method === "GET" &&
					request.path.endsWith("/flow-runs/flow_run_recovery_queue")
				) {
					const flowRunStatus = continued ? "waiting_agent" : "paused";
					return {
						status: "ok",
						kind: "flow_run",
						session_id: "session_recovery_queue",
						graph_id: "graph_recovery_queue",
						flow_run_id: "flow_run_recovery_queue",
						flow_status: flowRunStatus,
						recovery: { needed: false, status: "not_needed", can_restart: false },
						nodes: [{ graph_node_id: "coordinator_1", node_run_id: "node_run_product_coordinator", ai_node_runtime: { actor_id: "actor_coordinator", conversation_id: "conversation_coordinator" } }],
					};
				}
				if (request.path.endsWith("/flow-runs/flow_run_recovery_queue/resume")) {
					continued = true;
					return {
						status: "completed",
						command_type: "flow_run.resume",
					};
				}
				if (
					request.path.endsWith(
						"/ai-nodes/node_run_product_coordinator/messages",
					)
				)
					return {
						status: "completed",
						command_type: "ai_node.message",
					};
				throw new Error(`Unexpected request ${request.method} ${request.path}`);
			},
		});

		expect(observedFlowStatuses).toEqual(["paused", "waiting_agent"]);
		expect(
			result.observation_evidence.find(
				(evidence) => evidence.action_id === "flow-continue-01",
			),
		).toMatchObject({
			wait_kind: "flow.status",
			attempt_count: 1,
			observed_status: "waiting_agent",
		});
		const queueIndex = calls.findIndex((call) =>
			call.path.endsWith("/ai-nodes/node_run_product_coordinator/messages"),
		);
		expect(calls[queueIndex - 1]).toMatchObject({
			method: "GET",
			path: "/sessions/session_recovery_queue/flow-runs/flow_run_recovery_queue",
		});
		expect(calls[queueIndex]).toMatchObject({
			method: "POST",
			body: {
				client_command_id: "normalized_coordinator-queue-01",
				payload: {
					input_content: { parts: [{ type: "text", text: "Add a tiny fox sculpture beside the paintings." }] },
					requested_by: {
						actor_id: "actor_coordinator", conversation_id: "conversation_coordinator",
					},
				},
			},
		});
		expect(JSON.stringify(calls[queueIndex]?.body)).not.toContain(
			"expected_active_turn_id",
		);
	});
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("does not dispatch recovery.restart when the public Restart control is disabled", async () => {
		const scenario = graphActionScenario({ recoveryAction: true });
		const calls: Array<{ method: string; path: string }> = [];
		await expect(
			executeScenarioActions({
				scenario_input: scenario,
				resolve_graph_binding: graphBindingResolver(
					"graph_recovery_disabled",
				),
				request: async (request) => {
					calls.push(request);
					if (request.path === "/sessions")
						return {
							status: "completed",
							result_ref: {
								kind: "session",
								session_id: "session_recovery_disabled",
							},
						};
					if (request.path.endsWith("/captain-turns"))
						return {
							status: "completed",
							result_ref: {
								kind: "graph_preview",
								graph_id: "graph_recovery_disabled",
								graph_preview_id: "preview_recovery_disabled",
							},
						};
					if (
						request.method === "GET" &&
						request.path.endsWith("/preview_recovery_disabled")
					)
						return {
							status: "ok",
							session_id: "session_recovery_disabled",
							graph_id: "graph_recovery_disabled",
							graph_preview_id: "preview_recovery_disabled",
							preview_hash: "preview_hash_recovery_disabled",
						};
					if (request.path.endsWith("/graph-previews/confirm"))
						return {
							status: "completed",
							result_ref: {
								kind: "graph_version",
								graph_version_id: "graph_version_recovery_disabled",
							},
						};
					if (
						request.path.endsWith(
							"/graph-versions/graph_version_recovery_disabled/runs",
						)
					)
						return {
							status: "accepted",
							target_ref: {
								kind: "flow_run",
								flow_run_id: "flow_run_recovery_disabled",
							},
						};
					if (request.path.endsWith("/flow-runs/flow_run_recovery_disabled")) {
						return {
							status: "ok",
							kind: "flow_run",
							session_id: "session_recovery_disabled",
							graph_id: "graph_recovery_disabled",
							flow_run_id: "flow_run_recovery_disabled",
							flow_status: "interrupted",
							recovery: {
								needed: true,
								status: "interrupted",
								recovery_id: null,
								can_restart: false,
							},
						};
					}
					throw new Error(
						`Unexpected request ${request.method} ${request.path}`,
					);
				},
			}),
		).rejects.toMatchObject({ code: "APP_SERVER_ACTION_FAILED" });
		expect(calls.some((call) => call.path.endsWith("/flow-runs/flow_run_recovery_action/restart"))).toBe(
			false,
		);
	});

	it("does not advance after an unsatisfied one-millisecond business wait", async () => {
		const scenario = designSeedScenario({
			sessionWait: {
				kind: "business_ref.available",
				reference: { type: "session", scope: "current" },
			},
			sessionTimeoutMs: 1,
		});
		// Only the observed failed read advances the business clock. Host overhead is not the assertion.
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		try {
			const paths: string[] = [];
			let timeoutCaptures = 0;
			await expect(
				executeScenarioActions({
					scenario_input: scenario,
					resolve_graph_binding: rejectUnexpectedGraphBinding,
					capture_action_timeout() {
						timeoutCaptures += 1;
						return undefined;
					},
					request: async (request) => {
						paths.push(request.path);
						if (request.path === "/sessions") {
							return {
								status: "completed",
								result_ref: {
									kind: "session",
									session_id: "session_wait_timeout",
								},
							};
						}
						clock.mockReturnValue(2);
						return { status: "not_found", session_id: "session_wait_timeout" };
					},
				}),
			).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
			expect(paths).not.toContain("/sessions/session_wait_timeout/captain-turns");
			expect(paths).toContain("/sessions/session_wait_timeout");
			expect(timeoutCaptures).toBe(1);
		} finally { clock.mockRestore(); }
	});
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("bounds baseline capture, the action request, and after_action with the same hard deadline", async () => {
		const baselineScenario = designSeedScenario({
			captainWait: {
				kind: "read_model.changed",
				reference: { type: "session", scope: "current" },
			},
			captainTimeoutMs: 10,
		});
		const baselinePaths: string[] = [];
		const baselineAttempt = executeScenarioActions({
			scenario_input: baselineScenario,
			resolve_graph_binding: rejectUnexpectedGraphBinding,
			request: async (request) => {
				baselinePaths.push(request.path);
				if (request.path === "/sessions")
					return {
						status: "completed",
						result_ref: {
							kind: "session",
							session_id: "session_baseline_deadline",
						},
					};
				return new Promise<never>(() => undefined);
			},
		});
		await expect(settleGuard(baselineAttempt)).rejects.toMatchObject({
			code: "ACTION_WAIT_TIMEOUT",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const captainSubmitsAfterTimeout = baselinePaths.filter((path) =>
			path.endsWith("/captain-turns"),
		);
		expect(captainSubmitsAfterTimeout).toEqual([]);

		const actionScenario = designSeedScenario({ sessionTimeoutMs: 10 });
		const actionAttempt = executeScenarioActions({
			scenario_input: actionScenario,
			resolve_graph_binding: rejectUnexpectedGraphBinding,
			request: () => new Promise<never>(() => undefined),
		});
		await expect(settleGuard(actionAttempt)).rejects.toMatchObject({
			code: "ACTION_WAIT_TIMEOUT",
		});

		const afterActionPaths: string[] = [];
		const afterActionAttempt = executeScenarioActions({
			scenario_input: actionScenario,
			resolve_graph_binding: rejectUnexpectedGraphBinding,
			request: async (request) => {
				afterActionPaths.push(request.path);
				return {
					status: "completed",
					result_ref: {
						kind: "session",
						session_id: "session_after_action_deadline",
					},
				};
			},
			after_action: () => new Promise<never>(() => undefined),
		});
		await expect(settleGuard(afterActionAttempt)).rejects.toMatchObject({
			code: "ACTION_WAIT_TIMEOUT",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(afterActionPaths).not.toContain(
			"/sessions/session_after_action_deadline/captain-turns",
		);
	});

	it("polls a public DTO for the exact current business reference and advances once", async () => {
		const scenario = designSeedScenario({
			sessionWait: {
				kind: "business_ref.available",
				reference: { type: "session", scope: "current" },
			},
		});
		let reads = 0;
		let captainSubmits = 0;
		const result = await executeScenarioActions({
			scenario_input: scenario,
			resolve_graph_binding: rejectUnexpectedGraphBinding,
			request: async (request) => {
				if (request.path === "/sessions")
					return {
						status: "completed",
						result_ref: { kind: "session", session_id: "session_exact_wait" },
					};
				if (request.path === "/sessions/session_exact_wait") {
					reads += 1;
					return reads === 1
						? { status: "not_found", session_id: "session_exact_wait" }
						: {
								status: "ok",
								kind: "session",
								session_id: "session_exact_wait",
								session_status: "open",
							};
				}
				if (request.path === "/sessions/session_exact_wait/captain-turns") {
					captainSubmits += 1;
					return {
						status: "completed",
						result_ref: {
							kind: "message",
							message_id: "message_exact_wait",
						},
					};
				}
				throw new Error(`Unexpected request ${request.path}`);
			},
		});
		expect(reads).toBe(2);
		expect(captainSubmits).toBe(1);
		expect(result.observation_evidence).toContainEqual(
			expect.objectContaining({
				action_id: "session-create-01",
				wait_kind: "business_ref.available",
				status: "satisfied",
				request_path: "/sessions/session_exact_wait",
			}),
		);
	});

	it("requires an exact command result and a visual host for visual-only waits", async () => {
		const wrongStatus = designSeedScenario({
			sessionWait: { kind: "command.result", status: "accepted" },
		});
		await expect(
			executeScenarioActions({
				scenario_input: wrongStatus,
				resolve_graph_binding: rejectUnexpectedGraphBinding,
				request: async () => ({
					status: "completed",
					result_ref: { kind: "session", session_id: "session_command_status" },
				}),
			}),
		).rejects.toMatchObject({ code: "ACTION_WAIT_UNSATISFIED" });

		const visualWait = designSeedScenario({
			sessionWait: {
				kind: "ui.visible",
				reference: { type: "session", scope: "current" },
			},
		});
		await expect(
			executeScenarioActions({
				scenario_input: visualWait,
				resolve_graph_binding: rejectUnexpectedGraphBinding,
				request: async () => ({
					status: "completed",
					result_ref: { kind: "session", session_id: "session_visual_wait" },
				}),
			}),
		).rejects.toMatchObject({ code: "VISUAL_ACTION_HOST_REQUIRED" });
	});
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("runs optional reconstruction before ordinary runtime start without recovery dispatch", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "nimblings-normalized-startup-gate-363-"),
		);
		const opened = await openSessionDb({
			session_id: "session_startup_gate",
			project_root: root,
			state_dir: join(root, ".nimblings", "sessions"),
		});
		const order: string[] = [];
		try {
			await runProductSessionStartupSequence({
				sessionId: opened.db.session.session_id,
				db: opened.db,
				async beforeSessionRuntimeStart({ sessionId, db }) {
					expect(sessionId).toBe("session_startup_gate");
					expect(db).toBe(opened.db);
					order.push("reconstruct");
				},
				startRuntime() {
					order.push("drainer");
				},
			});
			expect(order).toEqual(["reconstruct", "drainer"]);

			order.length = 0;
			await runProductSessionStartupSequence({
				sessionId: opened.db.session.session_id,
				db: opened.db,
				startRuntime() {
					order.push("drainer");
				},
			});
			expect(order).toEqual(["drainer"]);
		} finally {
			await closeSessionDb(opened.db);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("prevents post-restart action dispatch when the lifecycle wait times out", async () => {
		const scenario = designSeedScenario();
		const paths: string[] = [];
		const lifecycle: string[] = [];
		await expect(
			executeScenarioActions({
				scenario_input: scenario,
				resolve_graph_binding: rejectUnexpectedGraphBinding,
				request: async (request) => {
					paths.push(request.path);
					if (request.path === "/sessions")
						return {
							status: "completed",
							result_ref: {
								kind: "session",
								session_id: "session_restart_timeout",
							},
						};
					return { status: "not_found", session_id: "session_restart_timeout" };
				},
				async after_action(action, state) {
					if (action.action_id !== "session-create-01") return;
					await executeRestartLifecycle({
						control_id: "restart-timeout",
						wait_for: {
							kind: "business_ref.available",
							reference: { type: "session", scope: "current" },
						},
						timeout_ms: 1,
						state,
						request: async (request) => {
							paths.push(request.path);
							return {
								status: "not_found",
								session_id: "session_restart_timeout",
							};
						},
						async close_and_reopen() {
							lifecycle.push("close", "reopen", "ledger-reconstructed");
						},
					});
				},
			}),
		).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
		expect(lifecycle).toEqual(["close", "reopen", "ledger-reconstructed"]);
		expect(paths).not.toContain("/sessions/session_restart_timeout/captain-turns");
	});
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("fails closed without the product-owned Replay restart capability", async () => {
		let normalCloseCalls = 0;
		const ordinaryOnly = {
			async close() {
				normalCloseCalls += 1;
			},
		} as StartedNimblingsServer;
		await expect(
			closeReplayProductServerForRestart(ordinaryOnly),
		).rejects.toThrow("Replay-only unclean restart capability");
		expect(normalCloseCalls).toBe(0);

		let uncleanRestartCalls = 0;
		const replayHost = {
			async close() {
				normalCloseCalls += 1;
			},
			replayLifecycle: {
				async waitForBackgroundWork() {},
				async closeUncleanForRestart() {
					uncleanRestartCalls += 1;
				},
			},
		} as StartedNimblingsServer;
		await expect(
			closeReplayProductServerForRestart(replayHost),
		).resolves.toBeUndefined();
		expect(uncleanRestartCalls).toBe(1);
		expect(normalCloseCalls).toBe(0);
	});

	it("reopens only the selected Session for frozen export and closes it exactly once", async () => {
		const sourcePath =
			"/owned/replay/workspace/.nimblings/sessions/session-selected.sqlite";
		const productDb = {
			session: {
				session_id: "session-selected",
				project_root: "/owned/replay/workspace",
				db_path: sourcePath,
			},
		} as SessionDbHandle;
		let openInput: Record<string, unknown> | undefined;
		let closeCalls = 0;
		const frozen = await reopenSelectedSessionForFrozenExport(
			{
				workspace_root: "/owned/replay/workspace",
				source_path: sourcePath,
				session_id: "session-selected",
			},
			{
				async open_readonly_session_db(input) {
					openInput = input;
					return {
						db: productDb,
						session: productDb.session,
					};
				},
				async close_session_db(db) {
					expect(db).toBe(productDb);
					closeCalls += 1;
				},
			},
		);
		expect(openInput).toEqual({
			session_id: "session-selected",
			workspace_root: "/owned/replay/workspace",
			source_path: sourcePath,
		});
		expect(frozen).toMatchObject({
			product_db: productDb,
			source_path: sourcePath,
			session_id: "session-selected",
		});
		await frozen.close();
		await frozen.close();
		expect(closeCalls).toBe(1);
	});

	it("opens the exact frozen Session read-only and closes its real SQLite handle", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "nimblings-normalized-readonly-session-"),
		);
		const sourcePath = join(root, "session-readonly.sqlite");
		const source = new Database(sourcePath, { strict: true });
		source.exec("CREATE TABLE exact_fact (value TEXT NOT NULL)");
		source.close(true);
		try {
			const frozen = await reopenSelectedSessionForFrozenExport({
				workspace_root: root,
				source_path: sourcePath,
				session_id: "session-readonly",
			});
			expect(() =>
				frozen.product_db.sqlite.exec(
					"INSERT INTO exact_fact(value) VALUES ('forbidden')",
				),
			).toThrow();
			expect(
				frozen.product_db.sqlite
					.prepare("SELECT COUNT(*) AS value FROM exact_fact")
					.get(),
			).toEqual({ value: 0 });
			await frozen.close();
			expect(() =>
				frozen.product_db.sqlite
					.prepare("SELECT COUNT(*) AS value FROM exact_fact")
					.get(),
			).toThrow("closed database");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("fails closed without any product snapshot when host close/join rejects", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "nimblings-normalized-close-failure-"),
		);
		const sourcePath = join(root, "session-close-failure.sqlite");
		const source = new Database(sourcePath, { strict: true });
		source.exec("CREATE TABLE writer_fact (value TEXT NOT NULL)");
		source.close(true);
		let writerJoined = false;
		let exportCalls = 0;
		let ledgerCloseCalls = 0;
		try {
			await expect(
				finalizeReplayAttemptArtifacts(
					{
						server: {
							async close() {
								throw new Error("writer remains unjoined");
							},
						},
						binding: {} as ReplayResourceRuntimeBinding,
						snapshot_source: sourcePath,
						snapshot_session_id: "session-close-failure",
						artifact_directory: join(root, "artifacts"),
						ledger: {
							close() {
								ledgerCloseCalls += 1;
							},
						},
						quiescence_proven: false,
					},
					{
						attest_runtime_quiescence() {
							writerJoined = true;
						},
						export_product_db_snapshot() {
							exportCalls += 1;
						},
					},
				),
			).rejects.toThrow("writer remains unjoined");
			expect(writerJoined).toBe(false);
			expect(exportCalls).toBe(0);
			expect(ledgerCloseCalls).toBe(1);
			expect(existsSync(join(root, "artifacts", "product-db"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("closes the frozen Session even when snapshot export fails", async () => {
		const root = mkdtempSync(
			join(tmpdir(), "nimblings-normalized-export-failure-"),
		);
		const sourcePath = join(root, "session-export-failure.sqlite");
		const source = new Database(sourcePath, { strict: true });
		source.exec("CREATE TABLE frozen_fact (value TEXT NOT NULL)");
		source.close(true);
		let frozenCloseCalls = 0;
		try {
			await expect(
				finalizeReplayAttemptArtifacts(
					{
						binding: {} as ReplayResourceRuntimeBinding,
						frozen_validation_session: {
							product_db: {} as SessionDbHandle,
							source_path: sourcePath,
							session_id: "session-export-failure",
							async close() {
								frozenCloseCalls += 1;
							},
						},
						snapshot_source: sourcePath,
						snapshot_session_id: "session-export-failure",
						artifact_directory: join(root, "artifacts"),
						quiescence_proven: true,
					},
					{
						attest_runtime_quiescence() {},
						export_product_db_snapshot() {
							throw new Error("snapshot export failed");
						},
					},
				),
			).rejects.toThrow("snapshot export failed");
			expect(frozenCloseCalls).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
