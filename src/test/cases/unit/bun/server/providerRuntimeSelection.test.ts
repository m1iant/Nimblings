import { buildSourceLinearDraftGraph as buildLinearDraftGraph, graphSourceArgs } from "../../../../support/builders/graphSource";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
} from "../../../../support";
import {
	type ServerPushSubscription,
	createInMemoryServerPushBus,
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postGraphPreviewConfirmRoute,
	postGraphVersionRunRoute,
	postCaptainUserMessageRoute,
	readFlowRunPage,
	readGraphPreview,
	readGraphVersionPage,
	readConversationPage,
} from "../../../../../server";
import { loadProjectConfig } from "../../../../../config";
import { readConversationModelSelection } from "../../../../../server/settings/modelSelection";
import type { ServerPush } from "../../../../../core";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type {
	AdapterStreamInput,
	ModelRequest,
	ModelToolCall,
	ModelCapabilities,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelStreamEvent,
} from "../../../../../model";
import type {
	FakeProviderEvent,
	FakeProviderScript,
} from "../../../../support/fakes/modelProviderFake";
import {
	materializeModelResponseTextSync,
	listModelCallsSync,
	listToolInvocationsSync,
	readFlowRun,
} from "../../../../../storage";
import {
	drainAppServerRuntime,
	graphPreviewIdFromResult,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server provider runtime selection", () => {
	it("uses an injected provider adapter for Captain GraphGenerator preview generation", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const draftGraph = buildLinearDraftGraph();
		const clock = createDeterministicClock({
			now: "2026-05-18T00:10:00.000Z",
			step_ms: 1,
		});
		const captainReply = "Created the provider-backed workflow.";
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const graphGeneratorAdapter = new CapturingProviderAdapter(
			new FakeProviderAdapter({
				scripts: [
					{
						script_id: "provider_backed_captain_followup",
						match: {
							provider_id: "fake",
							model_id: "captain-graph-generator",
							contains_text: "Tool call id: call_provider_backed_captain_create",
						},
						events: [{ kind: "text_delta", text: captainReply }],
					},
					{
						script_id: "provider_backed_captain_graph",
						match: {
							provider_id: "fake",
							model_id: "captain-graph-generator",
							contains_text: "Create a provider-backed workflow.",
						},
						events: [
							captainGraphCreateToolCallEvent(
								draftGraph,
								"call_provider_backed_captain_create",
							),
						],
					},
				],
			}),
		);
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-provider-backed-captain"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "flow-unused" },
			graphGeneratorModel: {
				provider_id: "fake",
				model_id: "captain-graph-generator",
			},
			adapter: new FakeProviderAdapter(),
			modelAdapters: [graphGeneratorAdapter],
			serverPushBus: bus,
		});

		const captainResult = await postCaptainUserMessageRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_provider_backed_captain_preview",
				payload: {
					message_text: "Create a provider-backed workflow.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);

		const previewId = graphPreviewIdFromResult(captainResult.body);
		const delta = await nextContentDelta(subscription);
		expect(delta).toMatchObject({
			kind: "content_delta",
			session_id: "session_app_server",
			content_kind: "model_text",
			text_delta: captainReply,
			sequence: 0,
		});
		expect(delta.stream_id).toMatch(/^model:.+:text$/);
		subscription.close();
		const preview = await readGraphPreview(context, previewId);
		expect(preview).toMatchObject({
			status: "ok",
			graph: expect.objectContaining({
				nodes: expect.arrayContaining([
					expect.objectContaining({ graph_node_id: "start_1" }),
				]),
			}),
		});
		const modelCalls = await listModelCallsSync(db);
		expect(preview).toMatchObject({
			status: "ok",
			created_by_model_call_id: modelCalls[0]?.model_call_id,
		});
		expect(modelCalls).toEqual([
			expect.objectContaining({
				provider_id: "fake",
				model_id: "captain-graph-generator",
				flow_run_id: undefined,
				conversation_id: "conversation_captain",
			}),
			expect.objectContaining({
				provider_id: "fake",
				model_id: "captain-graph-generator",
				flow_run_id: undefined,
				conversation_id: "conversation_captain",
			}),
		]);
		expect(JSON.stringify(graphGeneratorAdapter.requests[0])).toContain(
			"tool:graph.create",
		);
		expect(
			materializeModelResponseTextSync(db, modelCalls[0]?.model_call_id ?? ""),
		).toContain("tool:graph.create");
	});

	it("uses configured Captain GraphGenerator and flow runtime model refs separately", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, undefined);
		mkdirSync(join(db.session.project_root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(db.session.project_root, ".nimblings", "project.json"),
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: { model_id: "gpt-5.5-compatible-flow" },
						anthropic: { model_id: "claude-configured-captain" },
					},
					flow_runtime: { provider_id: "openai" },
					captain_graph_generator: { provider_id: "anthropic" },
				},
			}),
			"utf8",
		);
		const loaded = (await loadProjectConfig({
			projectRoot: db.session.project_root,
			globalConfigPath: join(dirname(db.session.project_root), "isolated-global", "config.json"),
		})).config.models;
		if (!loaded.configured || !loaded.ok) throw new Error("Expected valid model runtime config.");
		const draftGraph = buildLinearDraftGraph();
		const clock = createDeterministicClock({
			now: "2026-05-18T00:00:00.000Z",
			step_ms: 1,
		});
		const configuredCaptainAdapter = new CapturingProviderAdapter(
			new FakeProviderAdapter({
				id: "anthropic",
				scripts: captainGraphCreateScripts(
					draftGraph,
					"call_configured_captain_create",
					"Created the configured linear workflow.",
				),
			}),
		);
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-provider-runtime"),
			now: () => clock.tick(),
			modelRuntimeConfig: loaded.config,
			adapter: new FakeProviderAdapter({
				id: "openai",
				scripts: [
					{
						script_id: "configured_flow_runtime_complete",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_configured_flow_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Configured flow runtime completed.",
									},
								},
							},
						],
					},
				],
			}),
			modelAdapters: [configuredCaptainAdapter],
			recordingRequestMatchKey: (input) =>
				input.toolResultFollowups?.length
					? "captain.agent.configured.followup"
					: "captain.agent.configured.create",
		});

		const captainResult = await postCaptainUserMessageRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_configured_captain_preview",
				payload: {
					message_text: "Create the configured linear workflow.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);
		const previewId = graphPreviewIdFromResult(captainResult.body);
		const preview = await readGraphPreview(context, previewId);
		if (preview.status !== "ok") throw new Error("Expected graph preview.");
		const confirm = await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_configured_confirm",
				payload: {
					graph_id: preview.graph_id,
					preview_id: previewId,
					confirmed: true,
					preview_hash: preview.preview_hash,
					source: "captain_control_command",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_configured_confirm",
					},
				},
			},
		);
		const graphVersionId =
			confirm.body.status === "completed" &&
			confirm.body.result_ref?.kind === "graph_version"
				? confirm.body.result_ref.graph_version_id
				: "";
		const run = await postGraphVersionRunRoute(
			context,
			{ sessionId: "session_app_server", graphVersionId },
			{
				client_command_id: "client_configured_run",
				payload: {
					graph_id: preview.graph_id,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_configured_run",
					},
				},
			},
		);
		const flowRunId =
			run.body.status === "accepted" && run.body.target_ref?.kind === "flow_run"
				? run.body.target_ref.flow_run_id
				: "";

		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"succeeded",
		);
		await expect(readFlowRun(db, flowRunId)).resolves.toMatchObject({
			status: "succeeded",
		});
		await expect(readFlowRunPage(context, flowRunId)).resolves.toMatchObject({
			status: "ok",
			node_results: [
				{
					result_preview: {
						text: "Configured flow runtime completed.",
						truncated: false,
					},
				},
			],
		});
		const ordinaryAINode = db.sqlite.prepare(`SELECT turn_row.conversation_id FROM turns turn_row
			JOIN actors actor ON actor.actor_id=turn_row.actor_id AND actor.actor_kind='ordinary'
			WHERE turn_row.node_run_id IS NOT NULL LIMIT 1`).get() as { conversation_id: string } | undefined;
		expect(ordinaryAINode).toBeDefined();
		if (ordinaryAINode) expect(await readConversationModelSelection(context, ordinaryAINode.conversation_id)).toMatchObject({ scope: "flow" });
		if (ordinaryAINode) {
			const aiNodePage = await readConversationPage(context, ordinaryAINode.conversation_id);
			expect(aiNodePage?.status).toBe("ok");
			if (aiNodePage?.status === "ok") expect(aiNodePage.conversation.graph_ai_node_target).toMatchObject({ flow_run_id: flowRunId });
		}
		const modelCalls = await listModelCallsSync(db);
		expect(preview.created_by_model_call_id).toBe(modelCalls[0]?.model_call_id);
		await expect(
			readGraphVersionPage(context, graphVersionId),
		).resolves.toMatchObject({
			status: "ok",
		});
		expect(await readGraphVersionPage(context, graphVersionId)).not.toHaveProperty(
			"created_by_model_call_id",
		);
		expect(modelCalls).toEqual([
			expect.objectContaining({
				provider_id: "anthropic",
				model_id: "claude-configured-captain",
				flow_run_id: undefined,
				conversation_id: "conversation_captain",
			}),
			expect.objectContaining({
				provider_id: "anthropic",
				model_id: "claude-configured-captain",
				flow_run_id: undefined,
				conversation_id: "conversation_captain",
			}),
			expect.objectContaining({
				provider_id: "openai",
				model_id: "gpt-5.5-compatible-flow",
				flow_run_id: flowRunId,
			}),
		]);
		expect(configuredCaptainAdapter.requests[0]?.recording?.request_match_key).toBe(
			"captain.agent.configured.create",
		);
	});

	it("passes configured model retry policy into Captain GraphGenerator and Flow runtime", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, undefined);
		mkdirSync(join(db.session.project_root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(db.session.project_root, ".nimblings", "project.json"),
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: { model_id: "gpt-5.5-compatible-flow" },
						anthropic: { model_id: "claude-configured-captain" },
					},
					flow_runtime: { provider_id: "openai" },
					captain_graph_generator: { provider_id: "anthropic" },
					retry: {
						enabled: true,
						max_attempts: 2,
						base_delay_ms: 1,
						max_delay_ms: 1,
					},
				},
			}),
			"utf8",
		);
		const loaded = (await loadProjectConfig({
			projectRoot: db.session.project_root,
			globalConfigPath: join(dirname(db.session.project_root), "isolated-global", "config.json"),
		})).config.models;
		if (!loaded.configured || !loaded.ok) throw new Error("Expected valid model runtime config.");
		const draftGraph = buildLinearDraftGraph();
		const captainAdapter = new RetrySequenceProviderAdapter({
			id: "anthropic",
			eventBatches: [
				[retryableProviderFailure("Captain GraphGenerator retryable failure")],
				[
					captainGraphCreateModelStreamEvent(
						draftGraph,
						"call_configured_retry_captain_create",
					),
					completedToolCallsEvent(),
				],
				[
					{ kind: "text_delta", text: "Created the retry workflow." },
					completedStopEvent(),
				],
			],
		});
		const flowAdapter = new RetrySequenceProviderAdapter({
			id: "openai",
			eventBatches: [
				[retryableProviderFailure("Flow runtime retryable failure")],
				[
					completeAINodeToolCallEvent("Configured retry flow completed."),
					completedToolCallsEvent(),
				],
			],
		});
		const clock = createDeterministicClock({
			now: "2026-05-18T00:30:00.000Z",
			step_ms: 1,
		});
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-provider-retry"),
			now: () => clock.tick(),
			modelRuntimeConfig: loaded.config,
			modelAdapters: [captainAdapter, flowAdapter],
			recordingRequestMatchKey: () => "captain.graph_generator.configured.retry",
		});

		const captainResult = await postCaptainUserMessageRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_configured_retry_captain",
				payload: {
					message_text: "Create the configured retry workflow.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);
		const previewId = graphPreviewIdFromResult(captainResult.body);
		const preview = await readGraphPreview(context, previewId);
		if (preview.status !== "ok") throw new Error("Expected graph preview.");
		const confirm = await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_configured_retry_confirm",
				payload: {
					graph_id: preview.graph_id,
					preview_id: previewId,
					confirmed: true,
					preview_hash: preview.preview_hash,
					source: "captain_control_command",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_configured_retry_confirm",
					},
				},
			},
		);
		const graphVersionId =
			confirm.body.status === "completed" &&
			confirm.body.result_ref?.kind === "graph_version"
				? confirm.body.result_ref.graph_version_id
				: "";
		const run = await postGraphVersionRunRoute(
			context,
			{ sessionId: "session_app_server", graphVersionId },
			{
				client_command_id: "client_configured_retry_run",
				payload: {
					graph_id: preview.graph_id,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_configured_retry_run",
					},
				},
			},
		);
		const flowRunId =
			run.body.status === "accepted" && run.body.target_ref?.kind === "flow_run"
				? run.body.target_ref.flow_run_id
				: "";

		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"succeeded",
		);
		await expect(readFlowRunPage(context, flowRunId)).resolves.toMatchObject({
			status: "ok",
			node_results: [
				{
					result_preview: {
						text: "Configured retry flow completed.",
						truncated: false,
					},
				},
			],
		});
		expect(captainAdapter.calls).toHaveLength(3);
		expect(flowAdapter.calls).toHaveLength(2);
		const modelCalls = await listModelCallsSync(db);
		expect(
			modelCalls.map((call) => ({
				provider_id: call.provider_id,
				model_id: call.model_id,
				outcome: call.outcome,
			})),
		).toEqual([
			{
				provider_id: "anthropic",
				model_id: "claude-configured-captain",
				outcome: "failure",
			},
			{
				provider_id: "anthropic",
				model_id: "claude-configured-captain",
				outcome: "success",
			},
			{
				provider_id: "anthropic",
				model_id: "claude-configured-captain",
				outcome: "success",
			},
			{
				provider_id: "openai",
				model_id: "gpt-5.5-compatible-flow",
				outcome: "failure",
			},
			{
				provider_id: "openai",
				model_id: "gpt-5.5-compatible-flow",
				outcome: "success",
			},
		]);
		const completion = (
			await listToolInvocationsSync(db, { flow_run_id: flowRunId })
		)
			.filter((row) => row.tool_id === "tool:ai_node.complete")
			.at(0);
		expect(completion?.source_model_call_id).toMatch(/\.retry_2$/);
		expect(
			modelCalls.find(
				(call) => call.model_call_id === completion?.source_model_call_id,
			),
		).toMatchObject({ outcome: "success" });
	});

	it("propagates configured raw provider debug persistence off for Captain and Flow model calls", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, undefined);
		mkdirSync(join(db.session.project_root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(db.session.project_root, ".nimblings", "project.json"),
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: { model_id: "gpt-5.5-compatible-flow" },
						anthropic: { model_id: "claude-configured-captain" },
					},
					flow_runtime: { provider_id: "openai" },
					captain_graph_generator: { provider_id: "anthropic" },
					debug: { persist_raw_model_payloads: false },
				},
			}),
			"utf8",
		);
		const loaded = (await loadProjectConfig({
			projectRoot: db.session.project_root,
			globalConfigPath: join(dirname(db.session.project_root), "isolated-global", "config.json"),
		})).config.models;
		if (!loaded.configured || !loaded.ok) throw new Error("Expected valid model runtime config.");
		const draftGraph = buildLinearDraftGraph();
		const clock = createDeterministicClock({
			now: "2026-05-18T00:20:00.000Z",
			step_ms: 1,
		});
		const debugCaptainAdapter = new DebugScriptedProviderAdapter({
			id: "anthropic",
			events: (request) =>
				request.input.some((item) => item.kind === "tool_result")
					? [
							{
								kind: "text_delta",
								text: "Created the debug-off workflow.",
							},
						]
					: [
							captainGraphCreateModelStreamEvent(
								draftGraph,
								"call_debug_off_captain_create",
							),
						],
		});
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-provider-debug-off"),
			now: () => clock.tick(),
			modelRuntimeConfig: loaded.config,
			modelAdapters: [
				debugCaptainAdapter,
				new DebugScriptedProviderAdapter({
					id: "openai",
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_debug_off_flow_complete",
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Configured flow runtime completed.",
								},
							},
						},
					],
				}),
			],
			recordingRequestMatchKey: () => "captain.graph_generator.configured.initial",
		});

		const captainResult = await postCaptainUserMessageRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_configured_debug_off_captain",
				payload: {
					message_text: "Create the configured linear workflow.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);
		const previewId = graphPreviewIdFromResult(captainResult.body);
		const preview = await readGraphPreview(context, previewId);
		if (preview.status !== "ok") throw new Error("Expected graph preview.");
		const confirm = await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: "session_app_server" },
			{
				client_command_id: "client_configured_debug_off_confirm",
				payload: {
					graph_id: preview.graph_id,
					preview_id: previewId,
					confirmed: true,
					preview_hash: preview.preview_hash,
					source: "captain_control_command",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_configured_debug_off_confirm",
					},
				},
			},
		);
		const graphVersionId =
			confirm.body.status === "completed" &&
			confirm.body.result_ref?.kind === "graph_version"
				? confirm.body.result_ref.graph_version_id
				: "";
		const run = await postGraphVersionRunRoute(
			context,
			{ sessionId: "session_app_server", graphVersionId },
			{
				client_command_id: "client_configured_debug_off_run",
				payload: {
					graph_id: preview.graph_id,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
						turn_id: "turn_configured_debug_off_run",
					},
				},
			},
		);
		const flowRunId =
			run.body.status === "accepted" && run.body.target_ref?.kind === "flow_run"
				? run.body.target_ref.flow_run_id
				: "";

		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"succeeded",
		);
		const modelCalls = await listModelCallsSync(db);
		expect(modelCalls).toEqual([
			expect.objectContaining({
				provider_id: "anthropic",
				model_id: "claude-configured-captain",
			}),
			expect.objectContaining({
				provider_id: "anthropic",
				model_id: "claude-configured-captain",
			}),
			expect.objectContaining({
				provider_id: "openai",
				model_id: "gpt-5.5-compatible-flow",
			}),
		]);
		for (const call of modelCalls) {
			expect(call).not.toHaveProperty("provider_request_artifact_id");
			expect(call).not.toHaveProperty("provider_response_artifact_id");
		}
		expect(debugCaptainAdapter.requests[0]?.recording?.request_match_key).toBe(
			"captain.graph_generator.configured.initial",
		);
		expect(
			materializeModelResponseTextSync(db, modelCalls[0]?.model_call_id ?? ""),
		).toContain("tool:graph.create");
		expect(
			materializeModelResponseTextSync(db, modelCalls[2]?.model_call_id ?? ""),
		).toContain("Configured flow runtime completed.");
	});
});

async function nextContentDelta(
	subscription: ServerPushSubscription,
): Promise<Extract<ServerPush, { kind: "content_delta" }>> {
	const timeout = new Promise<never>((_, reject) =>
		setTimeout(
			() => reject(new Error("Timed out waiting for content_delta.")),
			1000,
		),
	);
	for (let index = 0; index < 20; index += 1) {
		const result = await Promise.race([subscription.next(), timeout]);
		if (result.done) throw new Error("ServerPush subscription closed.");
		if (result.value.kind === "content_delta") return result.value;
	}
	throw new Error("No content_delta found in ServerPush stream.");
}

function retryableProviderFailure(message: string): ModelStreamEvent {
	return {
		kind: "failed",
		error: {
			code: "provider_unavailable",
			message,
			retryable: true,
			retry_after_ms: 0,
		},
	};
}

function captainGraphCreateToolCallEvent(
	draftGraph: unknown,
	toolCallId: string,
): FakeProviderEvent {
	return {
		kind: "tool_call_completed",
		tool_call: {
			tool_call_id: toolCallId,
			tool_id: "tool:graph.create",
			arguments_json: graphSourceArgs({ name: "Configured workflow", execution_profile: { rerun: "safe", recovery: "restart", reason: "The configured workflow is deterministic." }, draft_graph: draftGraph }),
		},
	};
}

function captainGraphCreateModelStreamEvent(
	draftGraph: unknown,
	toolCallId: string,
): ModelStreamEvent {
	const event = captainGraphCreateToolCallEvent(draftGraph, toolCallId);
	if (event.kind !== "tool_call_completed") {
		throw new Error("Captain Graph create event must be a completed tool call.");
	}
	return {
		kind: "tool_call_completed",
		tool_call: event.tool_call as ModelToolCall,
	};
}

function captainGraphCreateScripts(
	draftGraph: unknown,
	toolCallId: string,
	reply: string,
): FakeProviderScript[] {
	return [
		{
			script_id: `${toolCallId}_followup`,
			match: { contains_text: `Tool call id: ${toolCallId}` },
			events: [{ kind: "text_delta" as const, text: reply }],
		},
		{
			script_id: `${toolCallId}_create`,
			events: [captainGraphCreateToolCallEvent(draftGraph, toolCallId)],
		},
	];
}

function completeAINodeToolCallEvent(resultText: string): ModelStreamEvent {
	return {
		kind: "tool_call_completed",
		tool_call: {
			tool_call_id: "call_configured_retry_flow_complete",
			tool_id: "tool:ai_node.complete",
			arguments_json: {
				text: resultText,
			},
		},
	};
}

function completedStopEvent(): ModelStreamEvent {
	return {
		kind: "completed",
		response: { status: "completed", stop_reason: "stop" },
	};
}

function completedToolCallsEvent(): ModelStreamEvent {
	return {
		kind: "completed",
		response: { status: "completed", stop_reason: "tool_calls" },
	};
}

class RetrySequenceProviderAdapter implements ModelProviderAdapter {
	readonly calls: AdapterStreamInput[] = [];

	constructor(
		private readonly input: {
			id: string;
			eventBatches: readonly (readonly ModelStreamEvent[])[];
		},
	) {}

	get id(): string {
		return this.input.id;
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.calls.push(input);
		const events =
			this.input.eventBatches[this.calls.length - 1] ??
			this.input.eventBatches[this.input.eventBatches.length - 1] ??
			[];
		for (const event of events) yield event;
	}
}

class DebugScriptedProviderAdapter implements ModelProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(
		private readonly input: {
			id: string;
			events:
				| readonly ModelStreamEvent[]
				| ((
						request: AdapterStreamInput["request"],
				  ) => readonly ModelStreamEvent[]);
		},
	) {}

	get id(): string {
		return this.input.id;
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		await input.debug?.onProviderRequest?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "request",
			mime: "application/json",
			body: { adapter_id: this.id, request: "debug-visible-only-when-enabled" },
		});
		const events =
			typeof this.input.events === "function"
				? this.input.events(input.request)
				: this.input.events;
		for (const event of events) yield event;
		await input.debug?.onProviderResponse?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "response",
			mime: "application/json",
			body: {
				adapter_id: this.id,
				response: "debug-visible-only-when-enabled",
			},
		});
		yield { kind: "completed", response: { status: "completed" } };
	}
}

class CapturingProviderAdapter implements ModelProviderAdapter {
	readonly requests: ModelRequest[] = [];

	constructor(private readonly delegate: ModelProviderAdapter) {}

	get id(): string {
		return this.delegate.id;
	}


	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.delegate.capabilities(selection);
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield* this.delegate.stream(input);
	}
}
