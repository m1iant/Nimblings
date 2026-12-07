import { describe, expect, it } from "vitest";
import {
	createAppServerContextWithoutCaptain,
	ensureCaptainSessionFacts,
	readSessionPage,
	runGraphVersionCommand,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	listToolInvocationsSync,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	buildPromptAINodeDraftGraph,
	createInMemoryTeammateRegistry,
	drainAppServerRuntime,
	fakeTeammateDefinition,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const disabledWebToolIds = ["tool:web.fetch", "tool:web.search"];

describe("server command boundary: default runtime tools", () => {
	it("registers storage-backed introspection in the default AppServerContext runtime assembly", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_default_introspection",
			buildPromptAINodeDraftGraph(
				"Query session evidence through default introspection before completing.",
			),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:25:00.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("server-default-introspection"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_default_introspection",
						match: { contains_text: "Tool: tool:introspection.overview" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_default_introspection_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Default introspection completed.",
									},
								},
							},
						],
					},
					{
						script_id: "call_default_introspection",
						match: {
							contains_text:
								"Query session evidence through default introspection",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_default_introspection_query",
									tool_id: "tool:introspection.overview",
									arguments_json: {},
								},
							},
						],
					},
				],
			}),
		});

		expect(
			context.toolInvocationService?.getSpec("tool:introspection.query"),
		).toMatchObject({
			kind: "introspection",
			source: { component: "introspection", ref: "introspection.query" },
		});
		expect(context.toolRuntimeManifest).toMatchObject({
			kind: "tool_runtime_manifest",
			capabilities: [
				{ capability_id: "runtime.framework_controls", handler_count: 3 },
				{ capability_id: "runtime.flow_variables",
				handler_count: 2,
				tool_ids: ["tool:flow.variables.list", "tool:flow.variables.get"],
			},
			{
				capability_id: "runtime.agent_spawn.normalized", handler_count: 1 },
				{
					capability_id: "runtime.shell.default_real",
					tool_ids: ["tool:shell.exec"],
				},
				{
					capability_id: "runtime.introspection.storage",
					tool_ids: ["tool:introspection.graph", "tool:introspection.flow", "tool:introspection.query", "tool:introspection.overview"],
				},
				{ capability_id: "runtime.agent_stop", tool_ids: ["tool:agent.stop"] },
				{ capability_id: "runtime.restart_resolve", handler_count: 1, tool_ids: ["tool:restart.resolve"] },
				{ capability_id: "runtime.shell_stop", tool_ids: ["tool:shell.stop"] },
				{ capability_id: "runtime.reminder_set", tool_ids: ["tool:captain.reminder_set"] },
				{ capability_id: "runtime.reminder_cancel", tool_ids: ["tool:captain.reminder_cancel"] },
			],
		});
		for (const toolId of disabledWebToolIds) {
			expect(context.toolInvocationService?.getSpec(toolId)).toBeUndefined();
		}
		expect(context.toolRuntimeManifest?.tool_ids).not.toEqual(
			expect.arrayContaining(disabledWebToolIds),
		);
		const sessionPage = await readSessionPage(context);
		if (sessionPage.status !== "ok") throw new Error("Expected Session page.");
		expect(sessionPage).not.toHaveProperty("runtime");
		expect(context.toolRuntimeManifest?.tool_ids).not.toEqual(
			expect.arrayContaining(disabledWebToolIds),
		);

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(
				"graph_version_app_server_default_introspection",
			),
			graphVersionId: "graph_version_app_server_default_introspection",
			clientCommandId: "client_command_app_server_default_introspection",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_default_introspection",
				turnId: "turn_default_introspection",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_id: "tool:introspection.overview",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_default_introspection_query",
				result_json: expect.objectContaining({
					ok: true,
					structured: expect.objectContaining({
						kind: "introspection.result",
						domain: "overview", view: "overview",
					}),
				}),
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_default_introspection_complete",
			}),
		]);
	});

	it("keeps Teammate tools optional until a registry is configured", async () => {
		const db = await openTempSessionDb();
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("server-no-teammate-tools"),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		expect(
			context.toolInvocationService?.getSpec("tool:teammate.list"),
		).toBeUndefined();
		expect(
			context.toolInvocationService?.getSpec("tool:teammate.create"),
		).toBeUndefined();
	});

	it("registers configured Teammate tools in the default AppServerContext runtime assembly", async () => {
		const db = await openTempSessionDb();
		const fake = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "developer",
				name: "Developer",
				description: "Implements code changes.",
				prompt: "You implement focused changes.",
			}),
		]);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:26:00.000Z",
			step_ms: 1,
		});
		await ensureCaptainSessionFacts(db, "Teammate tool fixture", () =>
			clock.tick(),
		);
		const admitted = submitCommand(db, {
			client_command_id: "client_default_teammate_tools",
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text: "Exercise configured Teammate tools." },
			server_ids: {
				command_id: "command_default_teammate_tools",
				input_item_id: "item_default_teammate_tools",
			},
			now: clock.tick(),
		});
		if (admitted.kind !== "accepted") {
			throw new Error(
				`Expected accepted Teammate fixture command, got ${admitted.kind}.`,
			);
		}
		const turnId = "turn_default_teammate_tools";
		applyQueuedCommand(
			db,
			admitted.command.command_id,
			{ turn_id: turnId },
			clock.tick(),
		);
		startTurn(db, turnId, clock.tick());
		const context = createAppServerContextWithoutCaptain({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			teammateRegistry: fake.registry,
			ids: createDeterministicIdSource("server-default-teammate-tools"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_default_teammate_create",
						match: { contains_text: '"kind":"teammate.created"' },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_default_teammate_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Default Teammate tool completed.",
									},
								},
							},
						],
					},
					{
						script_id: "call_default_teammate_create",
						match: {
							contains_text:
								"Create a tester Teammate through default server tools.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_default_teammate_create",
									tool_id: "tool:teammate.create",
									arguments_json: {
										id: "tester",
										name: "Tester",
										description: "Runs focused verification.",
										prompt: "You verify behavior with tests.",
										tags: ["verification"],
									},
								},
							},
						],
					},
				],
			}),
		});

		expect(
			context.toolInvocationService?.getSpec("tool:teammate.list"),
		).toMatchObject({
			kind: "teammate",
			annotations: { requires_captain_actor: true },
		});
		expect(
			context.toolInvocationService?.getSpec("tool:teammate.create"),
		).toMatchObject({
			kind: "teammate",
			mutating: true,
			source: { component: "config", ref: "tool:teammate.create" },
		});
		expect(context.toolRuntimeManifest?.capabilities).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					capability_id: "runtime.teammate.configured",
					tool_ids: expect.arrayContaining([
						"tool:teammate.list",
						"tool:teammate.create",
						"tool:teammate.update",
						"tool:teammate.delete",
						"tool:teammate.refresh",
					]),
					handler_count: 5,
				}),
			]),
		);

		const createResult = await context.toolInvocationService?.execute({
			tool_id: "tool:teammate.create",
			input: {
				id: "tester",
				name: "Tester",
				description: "Runs focused verification.",
				prompt: "You verify behavior with tests.",
				tags: ["verification"],
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_default_teammate_create",
			operation_id: "tool_invocation_default_teammate_create",
			provenance: {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: turnId,
			},
		});
		expect(createResult?.result).toMatchObject({
			ok: true,
			structured: {
				kind: "teammate.created",
				teammate_id: "tester",
				created: true,
			},
		});
		startTurn(db, turnId, clock.tick());
		const updateResult = await context.toolInvocationService?.execute({
			tool_id: "tool:teammate.update",
			input: {
				id: "developer",
				patch: { description: "Reviews focused verification." },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_default_teammate_update",
			operation_id: "tool_invocation_default_teammate_update",
			provenance: {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: turnId,
			},
		});
		expect(updateResult?.result).toMatchObject({
			ok: true,
			structured: {
				kind: "teammate.updated",
				teammate_id: "developer",
				updated: true,
			},
		});
		expect(fake.calls).toEqual([
			expect.objectContaining({
				method: "create",
				projectRoot: db.session.project_root,
				teammateId: "tester",
				context: expect.objectContaining({
					sessionId: db.session.session_id,
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
						turnId,
					},
				}),
			}),
			expect.objectContaining({
				method: "update",
				projectRoot: db.session.project_root,
				teammateId: "developer",
				context: expect.objectContaining({
					sessionId: db.session.session_id,
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_captain",
						turnId,
					},
				}),
			}),
		]);
		const toolInvocations = (
			db.sqlite
				.prepare(
					`SELECT tool.tool_invocation_id, tool.tool_id,
					        operation.operation_id, operation.operation_status,
					        operation.outcome, tool.detail_json, tool.result_json
					 FROM tool_invocations tool
					 JOIN operations operation
					   ON operation.operation_id=tool.tool_invocation_id
					 WHERE tool.tool_invocation_id IN (?, ?)
					 ORDER BY tool.tool_invocation_id`,
				)
				.all(
					"tool_invocation_default_teammate_create",
					"tool_invocation_default_teammate_update",
				) as Array<{
				tool_invocation_id: string;
				tool_id: string;
				operation_id: string;
				operation_status: string;
				outcome: string | null;
				detail_json: string | null;
				result_json: string | null;
			}>
		).map((row) => ({
			...row,
			detail_json: row.detail_json ? JSON.parse(row.detail_json) : null,
			result_json: row.result_json ? JSON.parse(row.result_json) : null,
		}));
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_invocation_id: "tool_invocation_default_teammate_create",
				operation_id: "tool_invocation_default_teammate_create",
				tool_id: "tool:teammate.create",
				operation_status: "finished",
				outcome: "success",
				detail_json: null,
				result_json: expect.objectContaining({
					kind: "teammate.created",
					teammate_id: "tester",
					created: true,
				}),
			}),
			expect.objectContaining({
				tool_invocation_id: "tool_invocation_default_teammate_update",
				operation_id: "tool_invocation_default_teammate_update",
				tool_id: "tool:teammate.update",
				operation_status: "finished",
				outcome: "success",
				detail_json: null,
				result_json: expect.objectContaining({
					kind: "teammate.updated",
					teammate_id: "developer",
					updated: true,
				}),
			}),
		]);
		expect(JSON.stringify(toolInvocations)).not.toMatch(
			/teammate_revision|definition_hash|You verify behavior with tests/u,
		);
		expect(
			db.sqlite
				.prepare(
					"SELECT name FROM sqlite_schema WHERE name LIKE 'teammate_%revision%' OR name LIKE '%execution_capture%'",
				)
				.all(),
		).toEqual([]);
	});
});
