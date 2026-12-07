import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as app from "../../../../../server";
import * as storage from "../../../../../storage";
import {
	RecordedProviderAdapter,
	type ModelProviderAdapter,
	type ModelRequest,
	type ModelToolCall,
} from "../../../../../model";
import { GraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import {
	createCaptainGraphGeneratorFollowupRecording,
	createCaptainGraphGeneratorRecording,
} from "../../../../support/builders/captainGraphGenerator";
import {
	confirmAndRunGraph,
	reopenEvaluationRoot,
} from "../../../../tooling/promptEvaluation/run";
import { probeRevisionContract } from "../../../../tooling/promptEvaluation/guardContract";
import { getEvaluationCase } from "../../../../tooling/promptEvaluation/caseCatalog";
import type { EvaluationEvidence } from "../../../../tooling/promptEvaluation/scoring";
import { testTime } from "../../../../support/common/testTime";

describe("prompt experiment real Graph execution seam", () => {
	it("reopens the actual task database and reconstructs the Captain context before the next user Turn", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-offline-reload-"));
		const stateDir = join(root, "state");
		let { db } = await storage.openSessionDb({
			session_id: "offline_reload",
			project_root: root,
			state_dir: stateDir,
		});
		let context: app.AppServerContext | undefined;
		try {
			await app.ensureCaptainSessionFacts(db, undefined, undefined);
			const adapter = new RecordedProviderAdapter({
				id: "recorded",
				recordings: [
					createCaptainGraphGeneratorFollowupRecording({
						recordingId: "done",
						requestMatchKey: "done",
						assistantMessage: "Read",
					}),
				],
			});
			const createContext = (activeDb: typeof db) =>
				app.createProviderBackedCaptainGraphGeneratorAppServerContext({
					sessionId: activeDb.session.session_id,
					projectRoot: root,
					db: activeDb,
					adapter,
					model: { provider_id: "recorded", model_id: "fixture" },
					graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
					recordingRequestMatchKey: () => "done",
				});
			context = createContext(db);
			const submit = (id: string) =>
				app.postCaptainUserMessageRoute(
					context!,
					{ sessionId: db.session.session_id },
					{
						client_command_id: id,
						payload: {
							message_text: "Reply only Read; do not create a Graph.",
							conversation_id: "conversation_captain",
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_captain",
							},
						},
					},
				);
			expect((await submit("before_reload")).body.status).toBe("completed");
			const priorDb = db;
			const reopened = await reopenEvaluationRoot({
				context,
				storage,
				workspace: root,
				stateDir,
				beforePrompt: 2,
				createContext,
			});
			db = reopened.db;
			context = reopened.context;
			expect(db).not.toBe(priorDb);
			expect(reopened.evidence).toMatchObject({
				same_database: true,
				database_closed_before_reopen: true,
				agent_stop: "stopped",
			});
			expect(reopened.evidence.prior_turn_ids).toHaveLength(1);
			expect(reopened.evidence.recovered_turn_ids).toEqual(
				reopened.evidence.prior_turn_ids,
			);
			expect((await submit("after_reload")).body.status).toBe("completed");
			expect(
				await storage.listConversationTurns(db, {
					conversation_id: "conversation_captain",
				}),
			).toHaveLength(2);
			process.stdout.write(
				`${JSON.stringify({ kind: "offline_captain_reload", runner_pid: process.pid, owned_root: root, provider_calls: 0, ...reopened.evidence })}\n`,
			);
		} finally {
			await context?.agentRuntime?.stop({ timeoutMs: 1000 });
			await storage.closeSessionDb(db);
			rmSync(root, { recursive: true, force: true });
		}
	});
	it.each(["input", "guard"] as const)(
		"continues actual AINode %s through the same operator helper",
		async (mode) => {
			const root = mkdtempSync(join(tmpdir(), `nimblings-offline-${mode}-chain-`));
			const { db } = await storage.openSessionDb({
				session_id: "offline_prompt_input",
				project_root: root,
				state_dir: join(root, "state"),
			});
			let context: app.AppServerContext | undefined;
			try {
				await app.ensureCaptainSessionFacts(db, undefined, undefined);
				const graph = new GraphFixtureBuilder()
					.start("start_1")
					.aiNode("ask_1", {
						initial_prompt: "Ask for a color, then return that answer.",
						context_mode: "fresh",
						...(mode === "guard"
							? {
									output_guard: {
										expression: {
											kind: "check" as const,
											checker: {
												kind: "enum" as const,
												input: { kind: "control_handoff" as const },
												values: ["ready"],
											},
										},
										max_repair_attempts: 2,
									},
								}
							: {}),
					})
					.outputNode("output_1")
					.end("end_1")
					.edge("e1", "start_1", "ask_1")
					.edge("e2", "ask_1", "output_1")
					.edge("e3", "output_1", "end_1")
					.build();
				if (mode === "guard") {
					const guardedNode = graph.nodes.find(
						(node) => node.kind === "AINode",
					);
					if (guardedNode)
						guardedNode.ability_request = {
							id: "offline_guard_tools",
							tools: {
								toolIds: {
									allow: ["tool:ai_node.complete", "tool:ai_node.fail"],
								},
							},
						};
				}
				const captainAdapter = new RecordedProviderAdapter({
					id: "recorded",
					recordings: [
						createCaptainGraphGeneratorRecording({
							recordingId: "offline_input_create",
							requestMatchKey: "create",
							toolCallId: "input_graph",
							graphName: "Input",
							executionProfile: {
								rerun: "safe",
								recovery: "restart",
								reason: "Offline operator check",
							},
							draftGraph: graph,
						}),
						createCaptainGraphGeneratorFollowupRecording({
							recordingId: "offline_input_done",
							requestMatchKey: "done",
							assistantMessage: "Ready",
						}),
					],
				});
				const nodeRequests: ModelRequest[] = [];
				const adapter: ModelProviderAdapter = {
					id: captainAdapter.id,
					capabilities: (model) => captainAdapter.capabilities(model),
					async *stream(input) {
						if (!input.request.provenance.node_run_id) {
							yield* captainAdapter.stream(input);
							return;
						}
						nodeRequests.push(input.request);
						const tool: ModelToolCall =
							nodeRequests.length === 1 && mode === "input"
								? {
										tool_call_id: "offline_request_color",
										tool_id: "tool:user.input_request",
										arguments_json: questionnaireArgs("Choose a color"),
									}
								: {
										tool_call_id: "offline_complete_color",
										tool_id: "tool:ai_node.complete",
										arguments_json: {
											text:
												mode === "input"
													? "cyan"
													: nodeRequests.length === 1
														? "draft"
														: "ready",
										},
									};
						yield { kind: "tool_call_completed", tool_call: tool };
						yield {
							kind: "completed",
							response: { status: "completed", stop_reason: "tool_calls" },
						};
					},
				};
				context = app.createProviderBackedCaptainGraphGeneratorAppServerContext({
					sessionId: db.session.session_id,
					projectRoot: root,
					db,
					adapter,
					model: { provider_id: "recorded", model_id: "fixture" },
					graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
					recordingRequestMatchKey: (input) =>
						input.toolResultFollowups?.length ? "done" : "create",
				});
				const command = await app.postCaptainUserMessageRoute(
					context,
					{ sessionId: db.session.session_id },
					{
						client_command_id: "offline_input_captain",
						payload: {
							message_text: "Create the color Graph",
							conversation_id: "conversation_captain",
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_captain",
							},
						},
					},
				);
				expect(command.body.status).toBe("completed");
				await confirmAndRunGraph({
					context,
					captainCommand: command,
					app,
					storage,
					deadline: Date.now() + 30_000,
					inputAnswer: "cyan",
				});
				const runs = await storage.listFlowRuns(db);
				expect(
					runs[0]?.status,
					JSON.stringify(await storage.listToolInvocationsSync(db)),
				).toBe("succeeded");
				expect(nodeRequests).toHaveLength(2);
				expect(JSON.stringify(nodeRequests[1])).toContain(
					mode === "input" ? "cyan" : "Guard reason: Expected one of ready.",
				);
				expect(
					(await storage.listAllOutputNodeEmissions(db)).map(
						(item) => item.output_text,
					),
				).toEqual([mode === "input" ? "cyan" : "ready"]);
				const inputRequests = await storage.listInputRequestsSync(
					db,
					runs[0]?.flow_run_id,
				);
				expect(inputRequests).toHaveLength(mode === "input" ? 1 : 0);
				if (mode === "input") expect(inputRequests[0]?.status).toBe("answered");
				await confirmAndRunGraph({
					context,
					captainCommand: command,
					app,
					storage,
					deadline: Date.now() + 30_000,
					inputAnswer: "cyan",
					commandSuffix: "_second",
				});
				const repeatedRuns = await storage.listFlowRuns(db);
				expect(repeatedRuns).toHaveLength(2);
				expect(repeatedRuns.every((run) => run.status === "succeeded")).toBe(
					true,
				);
				expect(new Set(repeatedRuns.map((run) => run.flow_run_id)).size).toBe(
					2,
				);
				expect(new Set(repeatedRuns.map((run) => run.graph_id)).size).toBe(1);
				process.stdout.write(
					`${JSON.stringify({ kind: "offline_input_chain", runner_pid: process.pid, owned_root: root, provider_calls: 0, actual_input_requests_answered: inputRequests.length })}\n`,
				);
			} finally {
				await context?.agentRuntime?.stop({ timeoutMs: 1000 });
				await storage.closeSessionDb(db);
				rmSync(root, { recursive: true, force: true });
			}
		},
		testTime(60_000),
	);
	it("confirms the persisted Captain preview before execution and executes the real TypeScript child", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-offline-graph-chain-"));
		const previousNodeBinary = process.env.NIMBLINGS_NODE_BINARY;
		const nodeBinary = previousNodeBinary ?? Bun.which("node");
		if (!nodeBinary) throw new Error("Real Node binary unavailable");
		const pidsPath = join(root, "typescript-pids.txt");
		const wrapper = join(root, "node-wrapper.sh");
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		writeFileSync(
			wrapper,
			`#!/bin/sh\nprintf '%s\\n' "$$" >> ${quote(pidsPath)}\nexec ${quote(nodeBinary)} "$@"\n`,
			{ mode: 0o755 },
		);
		process.env.NIMBLINGS_NODE_BINARY = wrapper;
		const { db } = await storage.openSessionDb({
			session_id: "offline_prompt_graph",
			project_root: root,
			state_dir: join(root, "state"),
		});
		try {
			await app.ensureCaptainSessionFacts(db, undefined, undefined);
			const graph = new GraphFixtureBuilder()
				.start("start_1")
				.typeScriptNode("calc_1", {
					code: "return JSON.stringify({ sumSquares: [3, 5, 8].reduce((sum, n) => sum + n * n, 0) });",
				})
				.outputNode("output_1", { format: "json" })
				.end("end_1")
				.edge("e1", "start_1", "calc_1")
				.edge("e2", "calc_1", "output_1")
				.edge("e3", "output_1", "end_1")
				.build();
			const adapter = new RecordedProviderAdapter({
				id: "recorded",
				recordings: [
					createCaptainGraphGeneratorRecording({
						recordingId: "offline_create",
						requestMatchKey: "offline_create",
						toolCallId: "offline_graph_call",
						graphName: "Squares",
						executionProfile: {
							rerun: "safe",
							recovery: "restart",
							reason: "Pure computation",
						},
						draftGraph: graph,
					}),
					createCaptainGraphGeneratorFollowupRecording({
						recordingId: "offline_done",
						requestMatchKey: "offline_done",
						assistantMessage: "Graph ready",
					}),
				],
			});
			const context =
				app.createProviderBackedCaptainGraphGeneratorAppServerContext({
					sessionId: db.session.session_id,
					projectRoot: root,
					db,
					model: { provider_id: "recorded", model_id: "fixture" },
					graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
					adapter,
					recordingRequestMatchKey: (input) =>
						input.toolResultFollowups?.length
							? "offline_done"
							: "offline_create",
				});
			const command = await app.postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: "offline_captain_prompt",
					payload: {
						message_text: "Create the square-sum Graph",
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
						},
					},
				},
			);
			expect(
				command.body.status,
				JSON.stringify({
					command,
					tools: await storage.listToolInvocationsSync(db),
				}),
			).toBe("completed");
			expect(await storage.listGraphs(db)).toHaveLength(1);
			expect(await storage.listFlowRuns(db)).toHaveLength(0);
			await expect(
				confirmAndRunGraph({
					context,
					captainCommand: {
						body: {
							status: "failed",
							error: { code: "captain_user_message_failed" },
						},
					},
					app,
					storage,
					deadline: Date.now() + 30_000,
				}),
			).rejects.toThrow("Captain command failed");
			expect(await storage.listGraphs(db)).toHaveLength(1);
			expect(await storage.listFlowRuns(db)).toHaveLength(0);
			await confirmAndRunGraph({
				context,
				// The actual current preview survives a later command without a result_ref.
				captainCommand: undefined,
				app,
				storage,
				deadline: Date.now() + 30_000,
			});
			expect(await storage.listGraphs(db)).toHaveLength(1);
			const runs = await storage.listFlowRuns(db);
			expect(runs).toHaveLength(1);
			expect(runs[0]?.status).toBe("succeeded");
			const output = await storage.listAllOutputNodeEmissions(db);
			expect(output.map((item) => JSON.parse(item.output_text))).toEqual([
				{ sumSquares: 98 },
			]);
			expect(
				await storage.listTypeScriptExecutionsSync(db, runs[0]!.flow_run_id),
			).toHaveLength(1);
			const preview = (
				await context.graphPreviewStore!.listBySession(db.session.session_id)
			)[0]!;
			const revisionEvidence = {
				graphVersions: [],
				previewRecords: [7, 11].map((value) => {
					const copy = structuredClone(preview);
					const node = copy.graph_payload.nodes.find(
						(node) => node.kind === "TypeScriptNode",
					)!;
					if (node.kind === "TypeScriptNode")
						node.config = { code: `return JSON.stringify({value:${value}})` };
					return copy;
				}),
			} as unknown as EvaluationEvidence;
			const revisionChecks = await probeRevisionContract(
				resolve(import.meta.dirname, "../../../../../.."),
				getEvaluationCase("graph-update-context"),
				revisionEvidence,
			);
			expect(revisionChecks.map((check) => check.passed)).toEqual([true, true]);
			for (const revision of revisionEvidence.previewRecords!)
				for (const node of revision.graph_payload.nodes)
					if (node.kind === "TypeScriptNode") node.config = {};
			const missingCodeChecks = await probeRevisionContract(
				resolve(import.meta.dirname, "../../../../../.."),
				getEvaluationCase("graph-update-context"),
				revisionEvidence,
			);
			expect(missingCodeChecks.map((check) => check.passed)).toEqual([
				false,
				false,
			]);
			await context.agentRuntime?.stop({ timeoutMs: 1000 });
			const pids = readFileSync(pidsPath, "utf8")
				.trim()
				.split("\n")
				.map(Number);
			expect(pids.length).toBeGreaterThan(0);
			for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
			process.stdout.write(
				`${JSON.stringify({
					task_id: "PROMPT-CONTEXT-OPTIMIZATION-002",
					kind: "offline_graph_seam",
					runner_pid: process.pid,
					child_pids: pids,
					child_cleanup: "confirmed",
					owned_root: root,
					provider_calls: 0,
				})}\n`,
			);
		} finally {
			await storage.closeSessionDb(db);
			if (previousNodeBinary === undefined)
				delete process.env.NIMBLINGS_NODE_BINARY;
			else process.env.NIMBLINGS_NODE_BINARY = previousNodeBinary;
			rmSync(root, { recursive: true, force: true });
		}
	}, testTime(60_000));
});
