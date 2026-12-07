import { readFileSync, writeFileSync } from "node:fs";
import { isConversationContextItem, type SessionDbHandle } from "../../../storage";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	assertScenarioTranscriptCoverage,
	createDeterministicClock,
	createDeterministicIdSource,
	createCaptainGraphGeneratorRecording,
	createScenarioEvidenceCapture,
	createScenarioRunRecorder,
	findFreePort,
} from "../../support";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	createCaptainGraphGeneratorProjectContextFileProvider,
	ensureCaptainSessionFacts,
	postGraphVersionRunRoute,
	postCaptainUserMessageRoute,
	readFlowRunPage,
	readGraphVersionPage,
} from "../../../server";
import {
	RecordedProviderAdapter,
} from "../../../model";
import { FakeProviderAdapter } from "../../support/fakes/modelProviderFake";
import {
	listModelCallsSync,
	listToolInvocationsSync,
	listTypeScriptExecutionsSync,
} from "../../../storage";
import { createFileSystemToolHandlers } from "../../../tools";
import {
	buildHeadlessJavaHttpServerGateDraftGraph,
	drainAppServerRuntime,
} from "../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../support/storage/tempSessionDbHooks";
import { listConversationItems } from "../../support/harnesses/storageHarness";
import { createCaptainGraphGeneratorFollowupRecording } from "../../support/builders/captainGraphGenerator";
import { runJavaHttpServerCaptainGraphIntegration } from "../../support/harnesses/comprehensive/javaHttpServerScenario";
import { testTime } from "../../support/common/testTime";

const noticeInput = (db: SessionDbHandle) =>
	(db.sqlite.prepare("SELECT item_id FROM captain_flow_terminal_deliveries").get() as { item_id: string }).item_id;

describe("Java HTTP server current-product integration", () => {
	it("runs through Captain preview, confirm, FlowRun, and read models", async () => {
		const db = await openTempSessionDb("session_app_server");
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const port = await findFreePort();
		writeFileSync(
			join(db.session.project_root, "nimblings.md"),
			"# Project instructions\nBuild, verify, and log a Java HTTP server workflow.",
		);
		const fixedGraph = buildHeadlessJavaHttpServerGateDraftGraph({
			port,
			projectRoot: db.session.project_root,
			failTarget: "implementation_1",
		});
		const clock = createDeterministicClock({
			now: "2026-05-16T00:38:00.000Z",
			step_ms: 1,
		});
		const recorderClock = createDeterministicClock({
			now: "2026-05-16T00:37:00.000Z",
			step_ms: 1,
		});
		// This is a focused current-product assertion ledger, not a formal
		// Scenario, Recording, or Replay run.
		const recorder = createScenarioRunRecorder({
			scenario_id: "java_http_server_headless_product_gate",
			title: "Java HTTP server current-product integration",
			now: () => recorderClock.tick(),
		});
		const evidenceCapture = createScenarioEvidenceCapture({
			scenario_id: "java_http_server_headless_product_gate",
			db,
			project_root: db.session.project_root,
			normalizations: { [String(port)]: "<port>" },
		});
		const captainRecordings = [
			createCaptainGraphGeneratorRecording({
				recordingId: "headless_gate_initial",
				requestMatchKey: "captain.graph_generator.java_http.initial",
				toolCallId: "call_java_http_graph_create",
				graphName: "Java HTTP server workflow",
				executionProfile: {
					rerun: "conditional",
					recovery: "restart",
					reason: "The workflow binds an explicit local listener port.",
				},
				draftGraph: fixedGraph,
			}),
			createCaptainGraphGeneratorFollowupRecording({
				recordingId: "headless_gate_wrong_loop",
				requestMatchKey: "captain.graph_generator.java_http.add_evaluation_decision",
				assistantMessage: "Created the complete Java HTTP server Graph.",
			}),
			createCaptainGraphGeneratorFollowupRecording({
				recordingId: "headless_gate_fixed_loop",
				requestMatchKey: "captain.graph_generator.java_http.fix_retry_loop",
				assistantMessage: "The Java HTTP server Graph is ready to confirm.",
			}),
			createCaptainGraphGeneratorFollowupRecording({
				recordingId: "headless_gate_post_run_follow_up",
				requestMatchKey: "captain.graph_generator.java_http.post_run_follow_up",
				assistantMessage:
					"The completed run preserved the requested logging behavior.",
			}),
		];
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-headless-java-gate"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					// The second visit's request holds the first visit's accepted completion, so the later
					// attempt is matched first.
					{
						script_id: "headless_gate_evaluation_pass",
						match: {
							provenance: { graph_node_id: "evaluation_1" },
							contains_text: "AINode completed.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_headless_gate_eval_pass",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text:
											"pass: Java HTTP server verified with request logging",
									},
								},
							},
						],
					},
					{
						script_id: "headless_gate_evaluation_fail",
						match: {
							provenance: { graph_node_id: "evaluation_1" },
							contains_text: "Task handed to you: evaluation_1",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_headless_gate_eval_fail",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text:
											"fail: add request logging evidence and rerun implementation",
									},
								},
							},
						],
					},
				],
			}),
			modelAdapters: [
				new RecordedProviderAdapter({
					id: "recorded",
					recordings: captainRecordings,
				}),
			],
			extraHandlers: [
				...createFileSystemToolHandlers({
					defaultCwd: db.session.project_root,
				}),
			],
			graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
			projectContextProvider:
				createCaptainGraphGeneratorProjectContextFileProvider(),
			recordingRequestMatchKey(input) {
				if (!input.toolResultFollowups?.length) {
					return "captain.graph_generator.java_http.initial";
				}
				if (input.messageText.includes("satisfactory")) {
					return "captain.graph_generator.java_http.post_run_follow_up";
				}
				if (input.toolResultFollowups.length === 1) {
					return "captain.graph_generator.java_http.add_evaluation_decision";
				}
				return "captain.graph_generator.java_http.fix_retry_loop";
			},
		});
		const { graph_version_id: graphVersionId } =
			await runJavaHttpServerCaptainGraphIntegration({
			context,
			recorder,
			});

		const runRoute = await postGraphVersionRunRoute(
			context,
			{ sessionId: "session_app_server", graphVersionId },
			{
				client_command_id: "client_headless_java_run",
				payload: {
					graph_id: context.db.transaction(
						(tx) =>
							(
								tx.sqlite
									.prepare(
										"SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id = ?",
									)
									.get(graphVersionId) as { graph_id: string }
							).graph_id,
					),
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_headless_java_run",
					},
				},
			},
		);
		const flowRunId =
			runRoute.body.status === "accepted" &&
			runRoute.body.target_ref?.kind === "flow_run"
				? runRoute.body.target_ref.flow_run_id
				: "";
		recorder.recordStep({
			step_id: "flow.start",
			label: "Explicit AppServer command starts the FlowRun",
			evidence: [
				{
					kind: "flow_run",
					summary: "GraphVersion run command accepted",
					ref: { graph_version_id: graphVersionId, flow_run_id: flowRunId },
				},
				{
					kind: "app_server_command",
					summary: "GraphVersion run route accepted the explicit FlowRun start",
					ref: {
						route: "postGraphVersionRunRoute",
						command_type: "graph_version.run",
						client_command_id: "client_headless_java_run",
						http_status: runRoute.http_status,
						status: runRoute.body.status,
						target_ref_kind: "flow_run",
						graph_version_id: graphVersionId,
						flow_run_id: flowRunId,
					},
				},
			],
		});

		const terminalStatus = await drainAppServerRuntime(context, flowRunId);
		if (terminalStatus !== "succeeded") {
			const failedPage = await readFlowRunPage(context, flowRunId);
			throw new Error(
				`Expected legacy Java integration FlowRun to succeed, got ${terminalStatus}: ${JSON.stringify(
					failedPage?.status === "ok"
						? {
								flow_status: failedPage.flow_status,
								latest_error: failedPage.latest_error,
									nodes: failedPage.nodes.map((row) => ({
										graph_node_id: row.graph_node_id,
										status: row.status,
										has_error: row.has_error,
										error_kind: row.error_kind,
									})),
							}
						: failedPage,
					null,
					2,
				)}`,
			);
		}
		expect(
			readFileSync(
				join(db.session.project_root, "SimpleHttpServer.java"),
				"utf8",
			),
		).toContain("HttpServer.create");
		expect(
			readFileSync(join(db.session.project_root, "response.html"), "utf8"),
		).toContain("Nimblings Java ShellNode runtime");
		expect(
			readFileSync(join(db.session.project_root, "server.log"), "utf8"),
		).toContain("request GET /");
		expect(
			readFileSync(join(db.session.project_root, "cleanup.log"), "utf8"),
		).toContain("JAVA_HTTP_SERVER_CLEANUP_OK");
		const sourceArtifact = evidenceCapture.captureWorkspaceArtifact(
			"SimpleHttpServer.java",
		);
		const pageArtifact =
			evidenceCapture.captureWorkspaceArtifact("response.html");
		const logArtifact = evidenceCapture.captureWorkspaceArtifact("server.log");
		const cleanupArtifact =
			evidenceCapture.captureWorkspaceArtifact("cleanup.log");
		recorder.recordStep({
			step_id: "runtime.real_java_artifacts",
			label: "Flow runtime produces real Java artifacts and logs",
			evidence: [
				{
					kind: "workspace_artifact",
					summary: "Generated Java source exists",
					ref: {
						path: sourceArtifact.path,
						sha256: sourceArtifact.sha256 ?? "",
					},
				},
				{
					kind: "workspace_artifact",
					summary: "Generated page, server log, and cleanup marker exist",
					ref: {
						paths: [pageArtifact.path, logArtifact.path, cleanupArtifact.path],
						page_sha256: pageArtifact.sha256 ?? "",
						log_sha256: logArtifact.sha256 ?? "",
						cleanup_sha256: cleanupArtifact.sha256 ?? "",
					},
				},
			],
		});

		const page = await readFlowRunPage(context, flowRunId);
		expect(page).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			graph: {
				view: "flow_run",
				flow_run_id: flowRunId,
				nodes: expect.arrayContaining([
					expect.objectContaining({
						graph_node_id: "test_1",
						runtime: expect.objectContaining({ status: "succeeded" }),
					}),
					expect.objectContaining({
						graph_node_id: "decision_1",
						shape: "diamond",
					}),
				]),
			},
			node_results: expect.arrayContaining([
				expect.objectContaining({ graph_node_id: "test_1" }),
			]),
		});
		if (page?.status !== "ok") throw new Error("Expected FlowRun page.");
		const nodeRunByGraphNodeId = new Map(
			page.nodes.map((row) => [row.graph_node_id, row]),
		);
		expect(nodeRunByGraphNodeId.get("implementation_1")).toMatchObject({
			status: "succeeded",
			attempt: 2,
		});
		expect(nodeRunByGraphNodeId.get("test_1")).toMatchObject({
			status: "succeeded",
			attempt: 2,
		});
		expect(nodeRunByGraphNodeId.get("evaluation_input_1")).toMatchObject({
			status: "succeeded",
			attempt: 2,
		});
		const evaluationInputs = (await listTypeScriptExecutionsSync(db, flowRunId))
			.filter((row) => row.graph_node_id === "evaluation_input_1");
		expect(evaluationInputs).toHaveLength(2);
		expect(evaluationInputs.map((row) => row.outcome)).toEqual(["success", "success"]);
		expect(nodeRunByGraphNodeId.get("evaluation_1")).toMatchObject({
			status: "succeeded",
			attempt: 2,
		});
		expect(nodeRunByGraphNodeId.get("decision_1")).toMatchObject({
			status: "succeeded",
			attempt: 2,
			selected_edge_id: "decision_1-end_1",
			decision_value: { value_kind: "string", value: "pass" },
		});
		const decisionValue = nodeRunByGraphNodeId.get("decision_1")?.decision_value;
		const hasDecisionPass =
			decisionValue?.value_kind === "string" && decisionValue.value === "pass";
		const decisionTypeScriptExecutions = (
			await listTypeScriptExecutionsSync(db, flowRunId)
		).filter((row) => row.graph_node_id === "decision_1");
		expect(decisionTypeScriptExecutions).toMatchObject([
			{
				operation_status: "finished",
				outcome: "success",
				result_json: {
					decision_value: "fail",
					selected_edge_id: "decision_1-implementation_1",
				},
			},
			{
				operation_status: "finished",
				outcome: "success",
				result_json: {
					decision_value: "pass",
					selected_edge_id: "decision_1-end_1",
				},
			},
		]);
		expect(page).not.toHaveProperty("typescript_executions");
		expect(JSON.stringify(page)).not.toContain("result_json");
		expect(JSON.stringify(page)).not.toContain("diagnostics_json");
		const evaluationModelCalls = (
			await listModelCallsSync(db, { flow_run_id: flowRunId })
		).filter((row) => row.graph_node_id === "evaluation_1");
		expect(evaluationModelCalls).toHaveLength(2);
		expect(evaluationModelCalls.map((row) => row.outcome)).toEqual([
			"success",
			"success",
		]);
		await Promise.all(
			evaluationModelCalls.map((row) =>
				evidenceCapture.captureModelCall(row.model_call_id),
			),
		);
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		const shellInvocations = toolInvocations.filter(
			(row) => row.tool_id === "tool:shell.exec",
		);
		const searchInvocations = toolInvocations.filter(
			(row) => row.tool_id === "tool:search.grep",
		);
		expect(shellInvocations).toHaveLength(2);
		expect(searchInvocations).toHaveLength(2);
		const shellInvocation = shellInvocations.at(-1);
		const searchInvocation = searchInvocations.at(-1);
		if (!shellInvocation || !searchInvocation) {
			throw new Error("Expected shell and search invocations.");
		}
		expect(searchInvocation).toMatchObject({
			tool_id: "tool:search.grep",
			operation_status: "finished",
			outcome: "success",
			result_json: expect.objectContaining({
				match_count: expect.any(Number),
				returned_matches: expect.arrayContaining([
					expect.objectContaining({
						path: "SimpleHttpServer.java",
						text: expect.stringContaining("HttpServer.create"),
					}),
				]),
			}),
		});
		expect(shellInvocation.result_json).toMatchObject({
			stdout_preview: expect.stringContaining("JAVA_HTTP_SERVER_RUNTIME_OK"),
			stdout_bytes: expect.any(Number),
			stdout_truncated: false,
		});
		const capturedShell = await evidenceCapture.captureToolInvocation(
			shellInvocation.tool_invocation_id,
		);
		const capturedSearch = await evidenceCapture.captureToolInvocation(
			searchInvocation.tool_invocation_id,
		);
		recorder.recordStep({
			step_id: "runtime.tool_evidence",
			label: "Real shell and search ToolInvocations persist bounded evidence",
			evidence: [
				{
					kind: "tool_invocation",
					summary: "ShellNode executed through ToolInvocation source of truth",
					ref: {
						tool_invocation_id: capturedShell.tool_invocation_id,
						tool_id: capturedShell.tool_id,
						stdout_contains_runtime_ok: true,
					},
				},
				{
					kind: "tool_invocation",
					summary: "Search ToolNode executed over generated Java source",
					ref: {
						tool_invocation_id: capturedSearch.tool_invocation_id,
						tool_id: capturedSearch.tool_id,
					},
				},
				{
					kind: "read_model",
					summary: "FlowRun page exposes normalized graph runtime state",
					ref: {
						route: "readFlowRunPage",
						status: page.status,
						flow_run_id: flowRunId,
						flow_status: page.flow_status,
						has_decision_pass: hasDecisionPass,
					},
				},
			],
		});

		const followUp = await postCaptainUserMessageRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_headless_java_follow_up",
				payload: {
					message_text:
						"The result is satisfactory; keep the request logging behavior.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_headless_java_follow_up",
					},
				},
			},
		);
		expect(followUp).toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "captain_turn.submit",
				result_ref: { kind: "graph_preview" },
			},
		});
		// Conversation items without the project-instruction baselines (context rather than messages) and without the Flow-end notice Turn.
		// Every Flow's end is owed to Captain as a notice (runtime-design "Captain waiting for Flow"; this Flow was started by the user's Run, Captain was
		// idle, so it is one captain_flow_terminal_deliveries row on channel notice_turn). That Turn already existed at HEAD. Its content here
		// is an artifact of the recorded model (it answers the notice like the first prompt, with a graph.create call), so the counts
		// below leave the notice Turn out and check it only for what the product does: one notice Turn, completed.
		expect(db.sqlite.prepare("SELECT channel FROM captain_flow_terminal_deliveries").all()).toEqual([{ channel: "notice_turn" }]);
		const noticeTurn = db.sqlite.prepare(`SELECT turn.turn_id, turn.status FROM captain_flow_terminal_deliveries delivery
			JOIN turns turn ON turn.input_item_id = delivery.item_id`).get() as { turn_id: string; status: string };
		expect(noticeTurn.status).toBe("completed");
		const captainItemsWithoutNotice = () =>
			listConversationItems(db, { conversation_id: "conversation_captain" })
				.filter((item) => !isConversationContextItem(item.json_body))
				.filter((item) => item.producer_turn_id !== noticeTurn.turn_id && item.item_id !== noticeInput(db));
		expect(captainItemsWithoutNotice()).toHaveLength(8);
		recorder.recordStep({
			step_id: "root.post_run_follow_up",
			label: "Post-run Captain follow-up is persisted and model-backed",
			evidence: [
				{
					kind: "user_prompt",
					summary: "User accepts result and keeps logging behavior",
					ref: {
						conversation_id: "conversation_captain",
						turn_id: "turn_headless_java_follow_up",
					},
				},
				{
					kind: "model_recording",
					summary: "Recorded post-run Captain GraphGenerator follow-up",
					ref: {
						recording_id: "headless_gate_post_run_follow_up",
						request_match_key: "captain.graph_generator.java_http.post_run_follow_up",
					},
				},
				{
					kind: "app_server_command",
					summary: "Captain user-message route accepted the post-run follow-up",
					ref: {
						route: "postCaptainUserMessageRoute",
						command_type: "captain_turn.submit",
						client_command_id: "client_headless_java_follow_up",
						http_status: followUp.http_status,
						status: followUp.body.status,
						result_ref_kind: "graph_preview",
					},
				},
				{
					kind: "read_model",
					summary: "Captain conversation message projection includes follow-up",
					ref: {
						conversation_id: "conversation_captain",
						conversation_item_count: 8,
					},
				},
			],
		});

		expect(await readGraphVersionPage(context, graphVersionId)).toMatchObject({
			status: "ok",
			graph_version_id: graphVersionId,
			graph: {
				view: "graph_version",
				nodes: expect.arrayContaining([
					expect.objectContaining({ graph_node_id: "decision_1" }),
				]),
			},
		});
		expect(await readFlowRunPage(context, flowRunId)).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			graph: {
				view: "flow_run",
				flow_run_id: flowRunId,
				nodes: expect.arrayContaining([
					expect.objectContaining({
						graph_node_id: "test_1",
						runtime: expect.objectContaining({ status: "succeeded" }),
					}),
				]),
			},
			node_results: expect.arrayContaining([
				expect.objectContaining({ graph_node_id: "test_1" }),
			]),
		});
		expect(captainItemsWithoutNotice()).toHaveLength(8);
		expect(shellInvocation.result_json).toMatchObject({
			stdout_preview: expect.stringContaining("JAVA_HTTP_SERVER_RUNTIME_OK"),
		});
		expect(await listToolInvocationsSync(db, { flow_run_id: flowRunId })).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					tool_id: "tool:shell.exec",
					operation_status: "finished",
					outcome: "success",
				}),
				expect.objectContaining({
					tool_id: "tool:search.grep",
					operation_status: "finished",
					outcome: "success",
				}),
			]),
		);
		// Model calls of the notice Turn are left out for the reason given above.
		const allModelCalls = (await listModelCallsSync(db)).filter((row) => row.turn_id !== noticeTurn.turn_id);
		expect(allModelCalls).toHaveLength(6);
		expect(allModelCalls.filter((row) => !row.flow_run_id)).toHaveLength(4);
		expect(
			allModelCalls.filter((row) => row.graph_node_id === "evaluation_1"),
		).toHaveLength(2);
		const transcript = recorder.complete();
		assertScenarioTranscriptCoverage(transcript, {
			status: "passed",
			required_step_ids: [
				"root.initial_preview",
				"root.reject_wrong_loop",
				"root.fix_retry_loop",
				"graph.confirm",
				"flow.start",
				"runtime.real_java_artifacts",
				"runtime.tool_evidence",
				"root.post_run_follow_up",
			],
			required_evidence_kinds: [
				"user_prompt",
				"graph_preview",
				"graph_topology",
				"graph_version",
				"flow_run",
				"app_server_command",
				"workspace_artifact",
				"tool_invocation",
				"read_model",
			],
			required_step_evidence: {
				"root.initial_preview": ["app_server_command", "user_prompt"],
				"root.reject_wrong_loop": ["app_server_command", "graph_topology"],
				"root.fix_retry_loop": ["app_server_command", "graph_topology"],
				"graph.confirm": ["app_server_command", "graph_version"],
				"flow.start": ["app_server_command", "flow_run"],
				"runtime.tool_evidence": ["tool_invocation", "read_model"],
				"root.post_run_follow_up": ["app_server_command", "read_model"],
			},
		});
		const bundle = evidenceCapture.bundle(transcript);
		expect(bundle).toMatchObject({
			schema_version: 1,
			scenario_id: "java_http_server_headless_product_gate",
			records: {
				model_calls: [
					expect.objectContaining({ graph_node_id: "evaluation_1" }),
					expect.objectContaining({ graph_node_id: "evaluation_1" }),
				],
				tool_invocations: [
					expect.objectContaining({ tool_id: "tool:shell.exec" }),
					expect.objectContaining({ tool_id: "tool:search.grep" }),
				],
				workspace_artifacts: [
					expect.objectContaining({ path: "SimpleHttpServer.java" }),
					expect.objectContaining({ path: "response.html" }),
					expect.objectContaining({ path: "server.log" }),
					expect.objectContaining({ path: "cleanup.log" }),
				],
				replay_checks: [],
			},
		});
	}, testTime(30_000));
});
