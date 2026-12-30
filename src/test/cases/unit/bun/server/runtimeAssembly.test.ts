import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	createAppServerContextWithoutCaptain,
	postSkillCatalogRefreshRoute,
	readFlowRunPage,
	readSessionPage,
	readSkillCatalogPage,
	runGraphVersionCommand,
} from "../../../../../server";
import { executionLimitsFromConfig, loadProjectConfig } from "../../../../../config";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	ensureCaptainActorConversation,
	listToolInvocationsSync,
	readOperationDetailFacts,
} from "../../../../../storage";
import {
	createFileSystemToolHandlers,
	createSkillLoadToolHandlers,
} from "../../../../../tools";
import {
	buildPromptAINodeDraftGraph,
	buildTeammateBoundDraftGraph,
	createInMemoryTeammateRegistry,
	drainAppServerRuntime,
	fakeTeammateDefinition,
	nodeCommand,
	persistGraphVersion,
	testGraphIdForVersion,
	writeSkillFile,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createConfiguredSkillContext } from "../../../../support/fixtures/server/configuredSkillContext.support";
import {
	readFreshFlow,
	readModelCalls,
	readNodeResults,
	readNodeRunRows,
	readToolInvocations,
} from "../../../../support/harnesses/flowReaders";

function writeProjectSkillConfig(projectRoot: string): void {
	mkdirSync(join(projectRoot, ".nimblings"), { recursive: true });
	writeFileSync(
		join(projectRoot, ".nimblings", "project.json"),
		JSON.stringify({
			skills: {
				roots: [".nimblings/skills"],
			},
		}),
		"utf8",
	);
}

describe("server command boundary: runtime assembly", () => {
	it("creates AppServerContext from the flow-owned AINode runtime assembly", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_runtime_context",
			buildPromptAINodeDraftGraph(
				"Complete through server context factory.",
			),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:20:00.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("server-runtime-context"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_app_server_runtime_context",
						match: {
							contains_text: "Complete through server context factory.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_server_context_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Server runtime context completed.",
									},
								},
							},
						],
					},
				],
			}),
		});
		// The Session Kill route starts this service's cleanup; a host without it would leave every Kill recorded.
		expect(context.sessionKillCleanupService).toMatchObject({ run: expect.any(Function), retry: expect.any(Function) });

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_runtime_context",
			),
			graphVersionId: "graph_version_app_server_runtime_context",
			clientCommandId: "client_command_app_server_runtime_context",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_context",
				turnId: "turn_1",
			},
		});

		expect(commandResult).toMatchObject({
			status: "accepted",
			command_type: "graph.run",
			target_ref: { kind: "flow_run", session_id: "session_app_server" },
			read_model_hint: {
				kind: "flow_run_page",
				session_id: "session_app_server",
			},
		});
		expect(commandResult).not.toHaveProperty("flow_run");
		expect(commandResult).not.toHaveProperty("report");
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect(readFreshFlow(db, flowRunId)).toMatchObject({
			status: "succeeded",
		});
		expect(readNodeResults(db, flowRunId)).toEqual([
			expect.objectContaining({
				value_kind: "json", value: { text: "Server runtime context completed." },
			}),
		]);
		expect(readModelCalls(db, flowRunId)).toEqual([
			expect.objectContaining({
				operation_status: "finished",
				outcome: "success",
			}),
		]);
		const toolInvocation = readToolInvocations(db, flowRunId)[0];
		expect(toolInvocation).toMatchObject({
			tool_id: "tool:ai_node.complete",
			operation_status: "finished",
			outcome: "success",
		});
		expect(
			await readOperationDetailFacts(
				db,
				toolInvocation?.tool_invocation_id ?? "",
				{
					resolveToolKind: (toolId) =>
						context.toolInvocationService?.getSpec(toolId)?.kind,
				},
			),
		).toMatchObject({
			toolInvocation: {
				tool_kind: "framework",
				tool_id: "tool:ai_node.complete",
				invocation_surface: "ai_node_tool_call",
				operation_status: "finished",
				outcome: "success",
				source_model_call_id: expect.any(String),
			},
		});
	});

	it("loads project runtime_limits into the FlowRun start boundary", async () => {
		const db = await openTempSessionDb();
		mkdirSync(join(db.session.project_root, ".nimblings"), { recursive: true });
		writeFileSync(
			join(db.session.project_root, "notes.txt"),
			"alpha\n",
			"utf8",
		);
		writeFileSync(
			join(db.session.project_root, ".nimblings", "project.json"),
			JSON.stringify({
				runtime_limits: {
					max_model_calls_per_turn: 1,
					max_tool_invocations_per_turn: 7,
					max_repair_attempts_per_node: 0,
					max_node_runs_per_flow_run: 10,
				},
			}),
			"utf8",
		);
		await persistGraphVersion(
			db,
			"graph_version_app_server_runtime_limits",
			buildPromptAINodeDraftGraph(
				"Complete through configured runtime limits.",
			),
		);
		const clock = createDeterministicClock({
			now: "2026-05-21T00:00:00.000Z",
			step_ms: 1,
		});
		const loaded = await loadProjectConfig({
			projectRoot: db.session.project_root,
			globalConfigPath: join(dirname(db.session.project_root), "isolated-global", "config.json"),
		});
		expect({
			source: loaded.source,
			runtimeLimits: loaded.config.runtimeLimits,
			diagnostics: loaded.diagnostics,
		}).toMatchObject({
			source: {
				projectRoot: db.session.project_root,
				configPath: join(db.session.project_root, ".nimblings", "project.json"),
				found: true,
			},
			runtimeLimits: {
				maxModelCallsPerTurn: 1,
				maxToolInvocationsPerTurn: 7,
				maxRepairAttemptsPerNode: 0,
				maxNodeRunsPerFlowRun: 10,
			},
			diagnostics: [],
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			runtimeLimits: executionLimitsFromConfig(loaded.config.runtimeLimits),
			ids: createDeterministicIdSource("server-runtime-limits"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_app_server_runtime_limits_after_file",
						match: {
							contains_text: "Model text:\nalpha",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_server_runtime_limits_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Configured runtime limits completed.",
									},
								},
							},
						],
					},
					{
						script_id: "read_file_before_runtime_limit",
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_server_runtime_limits_file",
									tool_id: "tool:file.read",
									arguments_json: { path: "notes.txt" },
								},
							},
						],
					},
				],
			}),
			extraHandlers: createFileSystemToolHandlers({
				defaultCwd: db.session.project_root,
			}),
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_runtime_limits"),
			graphVersionId: "graph_version_app_server_runtime_limits",
			clientCommandId: "client_command_app_server_runtime_limits",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_limits",
				turnId: "turn_runtime_limits",
			},
		});

		expect(commandResult).toMatchObject({
			status: "accepted",
			command_type: "graph.run",
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";
		expect(await drainAppServerRuntime(context, flowRunId)).toBe(
			"failed",
		);
		expect(readFreshFlow(db, flowRunId)).toMatchObject({ status: "failed" });
		// D retired the Fresh recovery pointer; this is a raw storage row, not the compatibility DTO.
		expect(readFreshFlow(db, flowRunId)).not.toHaveProperty("recovery_node_run_id");
		const failedNode = readNodeRunRows(db, flowRunId).find(
			(node) =>
				node.graph_node_id === "ai_complete" && node.status === "failed",
		);
		expect(failedNode).toBeDefined();
		expect(failedNode?.error_json).toContain("AI_NODE_RUNTIME_LIMIT_EXCEEDED");
	});

	it("registers real shell in the default AppServerContext runtime assembly", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_default_real_shell",
			createGraphFixtureBuilder()
				.start("start")
				.shellNode("shell_default", {
					label: "Default Real Shell",
					command: nodeCommand(
						"process.stdout.write('server-default-real-shell');",
					),
					cwd: db.session.project_root,
					timeout_ms: 1000,
				})
				.end("end")
				.edge("e_start_shell_default", "start", "shell_default")
				.edge("e_shell_default_end", "shell_default", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:22:30.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-default-real-shell"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		expect(context.shellProcessController).toBeDefined();
		expect(context.shellProcessSnapshotSource).toBeDefined();
		expect(context.shellProcessNaturalExitSource).toBeDefined();
		expect(
			context.toolInvocationService?.getSpec("tool:shell.exec"),
		).toMatchObject({
			kind: "shell",
			source: { component: "tools", ref: "shell.exec" },
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_default_real_shell",
			),
			graphVersionId: "graph_version_app_server_default_real_shell",
			clientCommandId: "client_command_app_server_default_real_shell",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_default_real_shell",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		const toolInvocation = readToolInvocations(db, flowRunId)[0];
		expect(toolInvocation).toMatchObject({
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
		});
		expect(
			await readOperationDetailFacts(
				db,
				toolInvocation?.tool_invocation_id ?? "",
				{
					resolveToolKind: (toolId) =>
						context.toolInvocationService?.getSpec(toolId)?.kind,
				},
			),
		).toMatchObject({
			toolInvocation: {
				tool_kind: "shell",
				tool_id: "tool:shell.exec",
				invocation_surface: "shell_node",
				operation_status: "finished",
				outcome: "success",
				result_json: expect.objectContaining({
					structured: expect.objectContaining({
						stdout_preview: "server-default-real-shell",
					}),
				}),
			},
		});
	});

	it("keeps Skill tools absent from the default AppServerContext runtime assembly", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_runtime_context_no_skill",
			buildPromptAINodeDraftGraph("Attempt an unavailable skill load."),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:22:00.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("server-runtime-context-no-skill"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{ script_id: "correct_unavailable_skill", match: { contains_text: "Tool call id: call_unavailable_skill_load" }, events: [
						{ kind: "tool_call_completed", tool_call: { tool_call_id: "complete_without_skill", tool_id: "tool:ai_node.complete", arguments_json: { text: "Completed without the unavailable skill." } } },
					] },
					{
						script_id: "attempt_unavailable_skill_load",
						match: { contains_text: "Attempt an unavailable skill load." },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_unavailable_skill_load",
									tool_id: "tool:skill.load",
									arguments_json: { name: "frontend-review" },
								},
							},
						],
					},
				],
			}),
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_runtime_context_no_skill",
			),
			graphVersionId: "graph_version_app_server_runtime_context_no_skill",
			clientCommandId: "client_command_app_server_runtime_context_no_skill",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_no_skill",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe(
			"succeeded",
		);
		expect(readFreshFlow(db, flowRunId)).toMatchObject({
			status: "succeeded",
		});
		expect(readNodeResults(db, flowRunId)).toHaveLength(1);
		expect(readToolInvocations(db, flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:skill.load",
				operation_status: "finished",
				outcome: "denied",
				error_json: expect.stringContaining("tool_not_visible"),
			}),
			expect.objectContaining({ tool_id: "tool:ai_node.complete", operation_status: "finished", outcome: "success" }),
		]);
		expect(JSON.parse(readToolInvocations(db, flowRunId)[0]!.error_json!)).toEqual({ code: "tool_not_visible", retryable: false,
			message: "Tool tool:skill.load is not one of your tools (did you mean tool:shell.exec or tool:shell.stop?). Call only the tools listed in this request." });
	});

	it("inherits Flow storage-backed tool:agent.spawn in the default AppServerContext runtime assembly", async () => {
		const db = await openTempSessionDb();
		const teammates = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "server-spawner",
				name: "AppServer spawner",
				description: "Teammate-bound parent for normalized Agent spawn.",
				prompt: "Spawn the requested durable child.",
			}),
		]);
		ensureCaptainActorConversation(db, {
			conversation_id: "conversation_app_server_spawn",
			created_at: "2026-05-16T00:21:00.000Z",
		});
		await persistGraphVersion(
			db,
			"graph_version_app_server_agent_spawn",
			buildTeammateBoundDraftGraph("server-spawner"),
			{
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return { ok: true, ref: { teammateId: ref.teammateId } };
					},
				},
			},
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:21:01.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("server-agent-spawn"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_parent_after_app_server_agent",
						match: { contains_text: "Host child completed." },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_after_app_server_agent",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "AppServer Agent spawn completed.",
									},
								},
							},
						],
					},
					{
						script_id: "complete_app_server_agent_child",
						match: {
							contains_text:
								"Investigate the AppServer inherited spawn handler.",
						},
						events: [{ kind: "text_delta", text: "Host child completed." }],
					},
					{
						script_id: "spawn_app_server_agent",
						match: { contains_text: "Run as the configured Teammate." },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_server_agent_spawn",
									tool_id: "tool:agent.spawn",
									arguments_json: {
										prompt:
											"Investigate the AppServer inherited spawn handler.",
									},
								},
							},
						],
					},
				],
			}),
			teammateRegistry: teammates.registry,
			agentSpawnIds: {
				next(prefix) {
					if (prefix === "actor") return "actor_child_app_server_spawn";
					if (prefix === "conversation") {
						return "conversation_child_app_server_spawn";
					}
					if (prefix === "turn") return "turn_child_app_server_spawn";
					if (prefix === "item") {
						return "message_spawn_input_app_server_spawn";
					}
					return `app_server_spawn_${prefix}`;
				},
			},
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_agent_spawn"),
			graphVersionId: "graph_version_app_server_agent_spawn",
			clientCommandId: "client_command_app_server_agent_spawn",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_app_server_spawn",
				turnId: "turn_parent_app_server_spawn",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect(
			db.sqlite
				.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
				.get(flowRunId),
		).toEqual({ status: "succeeded" });
		const spawn = db.sqlite
			.prepare(`
				SELECT tool.tool_invocation_id, operation.operation_status,
				       operation.outcome, parent_turn.actor_id AS parent_actor_id,
				       parent_turn.conversation_id AS parent_conversation_id,
				       child.actor_id AS child_actor_id,
				       child.conversation_id AS child_conversation_id,
				       child.input_item_id AS child_input_item_id,
				       child.status AS child_status, actor.actor_kind AS child_actor_kind,
				       actor.parent_actor_id AS child_parent_actor_id
				FROM tool_invocations tool
				JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				JOIN turns parent_turn ON parent_turn.turn_id=call.turn_id
				JOIN agent_spawns spawn ON spawn.agent_spawn_id=tool.tool_invocation_id
				JOIN turns child ON child.turn_id=spawn.child_turn_id
				JOIN actors actor ON actor.actor_id=child.actor_id
				WHERE tool.tool_id='tool:agent.spawn'
			`)
			.get() as Record<string, unknown> | undefined;
		const parentActorId = spawn?.parent_actor_id;
		expect(spawn).toMatchObject({
			tool_invocation_id: expect.any(String),
			operation_status: "finished",
			outcome: "success",
			parent_actor_id: expect.any(String),
			parent_conversation_id: expect.any(String),
			child_actor_id: "actor_child_app_server_spawn",
			child_conversation_id: "conversation_child_app_server_spawn",
			child_input_item_id: "message_spawn_input_app_server_spawn",
			child_status: "completed",
			child_actor_kind: "nimbling",
		});
		expect(spawn?.child_parent_actor_id).toBe(parentActorId);
		expect(
			db.sqlite.prepare("SELECT count(*) AS count FROM agent_spawns").get(),
		).toEqual({ count: 1 });
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("creates AppServerContext with configured Skill catalog startup", async () => {
		const db = await openTempSessionDb();
		writeProjectSkillConfig(db.session.project_root);
		writeSkillFile(db.session.project_root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		await persistGraphVersion(
			db,
			"graph_version_app_server_configured_skill",
			buildPromptAINodeDraftGraph("Use frontend-review before completing."),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:23:00.000Z",
			step_ms: 1,
		});
		const context = await createConfiguredSkillContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-configured-skill"),
			now: () => clock.tick(),
			skillCatalogNow: () => "2026-05-17T00:00:00.000Z",
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_configured_skill_load",
						match: { contains_text: "Loaded skill: frontend-review" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_configured_skill_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Configured skill loaded.",
									},
								},
							},
						],
					},
					{
						script_id: "load_configured_skill",
						match: {
							contains_text: "Use frontend-review before completing.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_configured_skill_load",
									tool_id: "tool:skill.load",
									arguments_json: { name: "frontend-review" },
								},
							},
						],
					},
				],
			}),
		});

		const sessionPage = await readSessionPage(context);
		if (sessionPage.status !== "ok") throw new Error("Expected Session page.");
		expect(sessionPage).not.toHaveProperty("runtime");
		expect(context.toolRuntimeManifest?.capabilities).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					capability_id: "runtime.skills.configured",
					status: "enabled",
					tool_ids: ["tool:skill.load", "tool:skill.resource.read"],
					handler_count: 2,
				}),
			]),
		);
		expect(context.skillCatalogRecord).toMatchObject({
			status: "current",
			catalog_id: expect.any(String),
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_configured_skill",
			),
			graphVersionId: "graph_version_app_server_configured_skill",
			clientCommandId: "client_command_app_server_configured_skill",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_configured_skill",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		const page = await readFlowRunPage(context, flowRunId);
		expect(page).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			node_results: [
				{
					result_preview: {
						text: "Configured skill loaded.",
						truncated: false,
					},
				},
			],
		});
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_id: "tool:skill.load",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_app_configured_skill_load",
				result_json: expect.objectContaining({
					ok: true,
					summary: "Loaded skill frontend-review.",
					modelText: "# Frontend Review\n\nCheck layout.",
					structured: expect.objectContaining({
						kind: "skill.loaded",
						name: "frontend-review",
						content_hash: expect.any(String),
						skill_revision_id: expect.stringMatching(/^skill_revision_/),
					}),
				}),
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_app_configured_skill_complete",
			}),
		]);
	});

	it("refreshes configured Skill catalog handlers and candidate selection", async () => {
		const db = await openTempSessionDb();
		writeProjectSkillConfig(db.session.project_root);
		writeSkillFile(db.session.project_root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		const clock = createDeterministicClock({
			now: "2026-05-16T00:24:00.000Z",
			step_ms: 1,
		});
		const context = await createConfiguredSkillContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-configured-skill-refresh"),
			now: () => clock.tick(),
			skillCatalogNow: () => "2026-05-17T00:10:00.000Z",
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_refreshed_skill_load",
						match: { contains_text: "Loaded skill: backend-review" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_configured_skill_refresh_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Refreshed skill loaded.",
									},
								},
							},
						],
					},
					{
						script_id: "load_refreshed_skill",
						match: {
							contains_text: "Use backend-review before completing.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_app_configured_skill_refresh_load",
									tool_id: "tool:skill.load",
									arguments_json: { name: "backend-review" },
								},
							},
						],
					},
				],
			}),
		});
		const initialCatalogId = context.skillCatalogRecord.catalog_id;
		await expect(readSkillCatalogPage(context)).resolves.toMatchObject({
			status: "ok",
			catalog_status: "active",
			catalog_id: initialCatalogId,
			entries: [expect.objectContaining({ skill_name: "frontend-review" })],
		});
		writeSkillFile(db.session.project_root, "backend-review", {
			description: "Use when reviewing API implementation.",
			body: "# Backend Review\n\nCheck API behavior.",
		});
		await expect(
			context.refreshSkillCatalog(),
		).resolves.toMatchObject({
			status: "refreshed",
			catalog_record: {
				status: "current",
				catalog_id: expect.any(String),
			},
			registry_update: {
				source_component: "skills",
				removed_tool_ids: ["tool:skill.load", "tool:skill.resource.read"],
				registered_tool_ids: ["tool:skill.load", "tool:skill.resource.read"],
			},
		});
		const refreshedSessionPage = await readSessionPage(context);
		if (refreshedSessionPage.status !== "ok") {
			throw new Error("Expected refreshed Session page.");
		}
		expect(refreshedSessionPage).not.toHaveProperty("runtime");
		expect(context.toolRuntimeManifest?.capabilities).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					capability_id: "runtime.skills.configured",
					status: "enabled",
					tool_ids: ["tool:skill.load", "tool:skill.resource.read"],
					handler_count: 2,
				}),
			]),
		);
		expect(context.skillCatalogRecord.catalog_id).not.toBe(initialCatalogId);
		await expect(readSkillCatalogPage(context)).resolves.toMatchObject({
			status: "ok",
			catalog_status: "active",
			catalog_id: context.skillCatalogRecord.catalog_id,
			entries: expect.arrayContaining([
				expect.objectContaining({ skill_name: "backend-review" }),
			]),
		});
		await persistGraphVersion(
			db,
			"graph_version_app_server_refreshed_skill",
			buildPromptAINodeDraftGraph("Use backend-review before completing."),
		);

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_refreshed_skill",
			),
			graphVersionId: "graph_version_app_server_refreshed_skill",
			clientCommandId: "client_command_app_server_refreshed_skill",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_refreshed_skill",
				turnId: "turn_refreshed_skill",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect(await readFlowRunPage(context, flowRunId)).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			node_results: [
				{
					result_preview: {
						text: "Refreshed skill loaded.",
						truncated: false,
					},
				},
			],
		});
		expect(await listToolInvocationsSync(db, { flow_run_id: flowRunId })).toEqual([
			expect.objectContaining({
				tool_id: "tool:skill.load",
				outcome: "success",
				source_model_tool_call_id: "call_app_configured_skill_refresh_load",
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				outcome: "success",
				source_model_tool_call_id: "call_app_configured_skill_refresh_complete",
			}),
		]);
	});

	it("refreshes configured Skill catalog through the command route", async () => {
		const db = await openTempSessionDb();
		writeProjectSkillConfig(db.session.project_root);
		writeSkillFile(db.session.project_root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		const clock = createDeterministicClock({
			now: "2026-05-16T00:24:30.000Z",
			step_ms: 1,
		});
		const context = await createConfiguredSkillContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-skill-refresh-route"),
			now: () => clock.tick(),
			skillCatalogNow: () => "2026-05-17T00:20:00.000Z",
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		writeSkillFile(db.session.project_root, "backend-review", {
			description: "Use when reviewing API implementation.",
			body: "# Backend Review\n\nCheck API behavior.",
		});

		await expect(
			postSkillCatalogRefreshRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_skill_catalog_refresh_route",
					payload: {
						reason: "config_reload",
						allow_while_active_flow_runs: true,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_skill_refresh_route",
							turn_id: "turn_skill_refresh_route",
						},
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_id: "client_command_skill_catalog_refresh_route",
				command_type: "skills.catalog.refresh",
				result_ref: {
					kind: "skill_catalog",
					session_id: "session_app_server",
					catalog_id: expect.any(String),
				},
				read_model_hint: {
					kind: "skill_catalog_page",
					session_id: "session_app_server",
					catalog_id: expect.any(String),
				},
			},
		});
		const sessionPage = await readSessionPage(context);
		if (sessionPage.status !== "ok") throw new Error("Expected Session page.");
		expect(sessionPage).not.toHaveProperty("runtime");
		expect(context.toolRuntimeManifest?.capabilities).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					capability_id: "runtime.skills.configured",
					status: "enabled",
					tool_ids: ["tool:skill.load", "tool:skill.resource.read"],
					handler_count: 2,
				}),
			]),
		);
	});

	it("blocks Skill catalog refresh route while FlowRuns are active by default", async () => {
		const db = await openTempSessionDb();
		writeProjectSkillConfig(db.session.project_root);
		writeSkillFile(db.session.project_root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		await persistGraphVersion(
			db,
			"graph_version_app_server_skill_refresh_blocked",
			buildPromptAINodeDraftGraph("Park before Skill catalog refresh."),
		);
		const context = await createConfiguredSkillContext({
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("server-skill-refresh-blocked"),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});
		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_skill_refresh_blocked",
			),
			graphVersionId: "graph_version_app_server_skill_refresh_blocked",
			clientCommandId: "client_command_skill_refresh_blocked_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_skill_refresh_blocked",
				turnId: "turn_skill_refresh_blocked",
			},
		});
		expect(commandResult.status).toBe("accepted");
		writeSkillFile(db.session.project_root, "backend-review", {
			description: "Use when reviewing API implementation.",
			body: "# Backend Review\n\nCheck API behavior.",
		});

		await expect(
			postSkillCatalogRefreshRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_skill_refresh_blocked",
					payload: { reason: "refresh" },
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "failed",
				command_type: "skills.catalog.refresh",
				error: {
					code: "skill_catalog_refresh_blocked_by_active_flow_runs",
					details: {
						active_flow_run_ids: [expect.any(String)],
					},
				},
				read_model_hint: {
					kind: "skill_catalog_page",
					session_id: "session_app_server",
				},
			},
		});
	});

	it("attributes configured Skill tools through a named runtime capability", async () => {
		const db = await openTempSessionDb();
		writeProjectSkillConfig(db.session.project_root);
		writeSkillFile(db.session.project_root, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});

		await expect(
			createConfiguredSkillContext({
				sessionId: "session_app_server",
				projectRoot: db.session.project_root,
				db,
				ids: createDeterministicIdSource("server-skill-capability"),
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({ scripts: [] }),
				extraCapabilities: [
					{
						capability_id: "runtime.duplicate_skill",
						phase: "phase2",
						handlers: createSkillLoadToolHandlers({
							loadSkill() {
								return {
									ok: true,
									name: "frontend-review",
									description: "duplicate",
									content_hash: "hash_duplicate",
									instructions: "duplicate",
								};
							},
						}),
					},
				],
			}),
		).rejects.toThrow(
			"Tool tool:skill.load is registered by both runtime.skills.configured and runtime.duplicate_skill.",
		);
	});
});
