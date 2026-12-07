import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { JsonValue } from "../../../../../core";
import {
	type AdapterStreamInput,
	recordingRequestValue,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createSkillCatalogLoadCapability,
	createSkillCatalogResourceReadCapability,
	discoverSkills,
} from "../../../../../skills";
import { selectSkillCandidatesForTest as selectSkillCandidates } from "../../../../support/fixtures/skills/skillCandidates.support";
import {
	closeSessionDb,
	openSessionDb,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import {
	createSkillLoadToolHandlers,
	createSkillResourceReadToolHandlers,
	type ToolHandler,
} from "../../../../../tools";
import { createAINodeExecutionServices } from "../../../../../execution/index";
import { createProjectContextFileReader } from "../../../../../server/captain/captainGraphProjectContext";
import { getModelInputRecordingNormalizationAuthority } from "../../../../../modelContext";

const handles: SessionDbHandle[] = [];
const tempDirs: string[] = [];

class CapturingFakeProviderAdapter extends FakeProviderAdapter {
	readonly requests: AdapterStreamInput["request"][] = [];

	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield* super.stream(input);
	}
}

function requestText(request: AdapterStreamInput["request"]): string {
	return request.input.map((item) => item.text).join("\n");
}

function nodeResultTexts(
	db: SessionDbHandle,
	flowRunId: string,
): string[] {
	return (
		db.sqlite
			.prepare(`
				SELECT result.value_kind,result.json_body
				FROM node_results result
				JOIN node_runs node ON node.node_run_id=result.node_run_id
				WHERE node.flow_run_id=?
				ORDER BY result.created_at, result.node_result_id
			`)
			.all(flowRunId) as Array<{ value_kind: string; json_body: string }>
	).map((row) => { expect(row.value_kind).toBe("json"); const value = JSON.parse(row.json_body); expect(value).toEqual({ text: expect.any(String) }); return value.text; });
}

function normalizedModelCalls(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT model.model_call_id, model.provider_id, model.model_id,
			       operation.operation_status, operation.outcome,
			       turn.conversation_id, node.flow_run_id, node.graph_node_id
			FROM model_calls model
			JOIN operations operation ON operation.operation_id=model.model_call_id
			JOIN turns turn ON turn.turn_id=model.turn_id
			JOIN node_runs node ON node.node_run_id=turn.node_run_id
			WHERE node.flow_run_id=?
			ORDER BY model.call_ordinal, model.model_call_id
		`)
		.all(flowRunId) as Array<{
		model_call_id: string;
		provider_id: string;
		model_id: string;
		operation_status: string;
		outcome: string;
		conversation_id: string;
		flow_run_id: string;
		graph_node_id: string;
	}>;
}

function normalizedToolInvocations(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id, tool.tool_id,
			       tool.source_model_call_id,
			       json_extract(call_item.json_body, '$.model_tool_call_id')
			         AS source_model_tool_call_id,
			       tool.result_item_id,
			       operation.operation_status, operation.outcome,
			       turn.conversation_id, node.flow_run_id, node.graph_node_id
			FROM tool_invocations tool
			JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
			JOIN turns turn ON turn.turn_id=model.turn_id
			JOIN node_runs node ON node.node_run_id=turn.node_run_id
			JOIN conversation_items call_item
			  ON call_item.item_id=tool.source_tool_call_item_id
			WHERE node.flow_run_id=?
			ORDER BY operation.created_at, tool.tool_invocation_id
		`)
		.all(flowRunId) as Array<{
		tool_invocation_id: string;
		tool_id: string;
		source_model_call_id: string;
		source_model_tool_call_id: string;
		result_item_id: string | null;
		operation_status: string;
		outcome: string;
		conversation_id: string;
		flow_run_id: string;
		graph_node_id: string;
	}>;
}

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("flow AINode runtime FlowServices assembly", () => {
	it("gives an AINode the real project root and current project instructions while keeping its node scope", async () => {
		const db = await openTempSessionDb();
		writeFileSync(join(db.session.project_root, "AGENTS.md"), "Project rule: keep changes scoped.");
		await persistCompiledGraph(
			db,
			"graph_version_runtime_project_context",
			buildAINodeDraftGraph("Complete this node only."),
		);
		const adapter = new CapturingFakeProviderAdapter({
			scripts: [{
				script_id: "complete_project_context_node",
				match: { contains_text: "Complete this node only." },
				events: [{
					kind: "tool_call_completed",
					tool_call: {
						tool_call_id: "call_complete_project_context",
						tool_id: "tool:ai_node.complete",
						arguments_json: { text: "Node complete." },
					},
				}],
			}],
		});
		const services = createAINodeExecutionServices({
			db,
			ids: createDeterministicIdSource("runtime-project-context"),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter,
			sessionProjectContextProvider: createProjectContextFileReader(),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_runtime_project_context",
			clientCommandId: "client_command_runtime_project_context",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_project_context",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		expect(drained.terminalStatus).toBe("succeeded");
		const request = adapter.requests[0];
		if (!request) throw new Error("Expected an AINode request.");
		const project = request.input.find((item) => item.layer === "session_project_context");
		if (!project) throw new Error("Expected AINode project context.");
		expect(project.text).toContain(`Project root: ${db.session.project_root}`);
		expect(project.text).toContain("Project context (AGENTS.md):\nProject rule: keep changes scoped.");
		expect(getModelInputRecordingNormalizationAuthority(project)?.text_spans)
			.toEqual(expect.arrayContaining([expect.objectContaining({ rule_id: "captain_project_path" })]));
		const recorded = recordingRequestValue(request) as typeof request;
		expect(recorded.input.find((item) => item.layer === "session_project_context")?.text)
			.toContain("Project root: <workspace>");
		expect(requestText(request)).toContain("You do not need to know the other steps");
		expect(request.tools?.every((tool) => !tool.id.startsWith("tool:graph."))).toBe(true);
	});

	it("wires storage-backed model calls, framework tools, and Flow services without implicit optional tools", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_runtime_ai_node",
			buildAINodeDraftGraph("Complete through runtime services helper."),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:01:00.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("runtime-ai-node-flow");
		const services = createAINodeExecutionServices({
			db,
			ids,
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_runtime_ai_node",
						match: {
							contains_text: "Complete through runtime services helper.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_runtime",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Runtime helper completed.",
									},
								},
							},
						],
					},
				],
			}),
		});

		expect(
			services.toolInvocationService.listSpecs().map((spec) => spec.tool_id),
		).toEqual([
			"tool:agent.spawn",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:flow.variables.get",
			"tool:flow.variables.list",
			"tool:user.input_request",
		]);
		expect(
			services.toolInvocationService.getSpec("tool:shell.exec"),
		).toBeUndefined();
		expect(
			services.toolInvocationService.getSpec("tool:skill.load"),
		).toBeUndefined();
		expect(
			services.toolInvocationService.getSpec("tool:skill.resource.read"),
		).toBeUndefined();
		expect(
			services.toolInvocationService.getSpec("tool:introspection.query"),
		).toBeUndefined();
		expect(
			services.toolInvocationService.getSpec("tool:teammate.list"),
		).toBeUndefined();

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_runtime_ai_node",
			clientCommandId: "client_command_runtime_ai_node",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_ai_node",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		expect(drained.terminalStatus).toBe("succeeded");
		expect(nodeResultTexts(db, started.flowRunId)).toEqual([
			"Runtime helper completed.",
		]);
		expect(normalizedModelCalls(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				provider_id: "fake",
				model_id: "deterministic",
				operation_status: "finished",
				outcome: "success",
				flow_run_id: started.flowRunId,
				graph_node_id: "ai_complete",
			}),
		]);
		expect(normalizedToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				operation_status: "finished",
				outcome: "success",
				flow_run_id: started.flowRunId,
				graph_node_id: "ai_complete",
				source_model_tool_call_id: "call_complete_runtime",
			}),
		]);
		expect(
			services.toolInvocationService.getSpec("tool:ai_node.complete")?.kind,
		).toBe("framework");
	});

	it("shares the same storage-backed ToolInvocationService with explicit extra handlers", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_runtime_extra_tool",
			buildAINodeDraftGraph("Call runtime echo, then complete."),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:02:00.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("runtime-ai-node-extra");
		const calls: JsonValue[] = [];
		const services = createAINodeExecutionServices({
			db,
			ids,
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_runtime_echo",
						match: { contains_text: "Tool: tool:test.runtime_echo" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_after_echo",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Echo path completed.",
									},
								},
							},
						],
					},
					{
						script_id: "call_runtime_echo",
						match: { contains_text: "Call runtime echo" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_runtime_echo",
									tool_id: "tool:test.runtime_echo",
									arguments_json: { text: "shared-service" },
								},
							},
						],
					},
				],
			}),
			extraHandlers: [createRuntimeEchoHandler(calls)],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_runtime_extra_tool",
			clientCommandId: "client_command_runtime_extra_tool",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_extra_tool",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(calls).toEqual([{ text: "shared-service" }]);
		expect(nodeResultTexts(db, started.flowRunId)).toEqual([
			"Echo path completed.",
		]);
		expect(normalizedToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:test.runtime_echo",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_runtime_echo",
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_complete_after_echo",
			}),
		]);
		expect(
			services.toolInvocationService.getSpec("tool:test.runtime_echo")?.kind,
		).toBe("builtin");
	});

	it("passes configured skill candidates into AINode turns and injects loaded skill fragments", async () => {
		const db = await openTempSessionDb();
		const skillRoot = mkdtempSync(join(tmpdir(), "nimblings-runtime-skills-"));
		tempDirs.push(skillRoot);
		writeSkill(skillRoot, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		const catalog = await discoverSkills({
			roots: [
				{
					root_id: "runtime_skill_fixture",
					source: "fixture",
					absolute_path: skillRoot,
					precedence: 0,
					phase: "phase2",
				},
			],
			now: () => "2026-05-17T00:00:00.000Z",
		});
		await persistCompiledGraph(
			db,
			"graph_version_runtime_skill",
			buildAINodeDraftGraph("Use frontend-review before completing."),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:03:00.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("runtime-ai-node-skill");
		const adapter = new CapturingFakeProviderAdapter({
			scripts: [
				{
					script_id: "complete_after_skill_load",
					match: { contains_text: "Loaded skill: frontend-review" },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_complete_after_skill",
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Reviewed with frontend skill.",
								},
							},
						},
					],
				},
				{
					script_id: "load_runtime_skill",
					match: {
						contains_text: "Use frontend-review before completing.",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_runtime_skill_load",
								tool_id: "tool:skill.load",
								arguments_json: { name: "frontend-review" },
							},
						},
					],
				},
			],
		});
		const services = createAINodeExecutionServices({
			db,
			ids,
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter,
			extraHandlers: [
				...createSkillLoadToolHandlers({
					loadSkill: createSkillCatalogLoadCapability({ catalog }),
				}),
			],
			skillCandidateProvider({ node, effectivePolicy }) {
				return selectSkillCandidates({
					catalog,
					mentionText: `${node.label} ${node.config.initial_prompt}`,
					policy: effectivePolicy.skills.skillNames,
				});
			},
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_runtime_skill",
			clientCommandId: "client_command_runtime_skill",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_skill",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(nodeResultTexts(db, started.flowRunId)).toEqual([
			"Reviewed with frontend skill.",
		]);
		expect(normalizedToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:skill.load",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_runtime_skill_load",
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_complete_after_skill",
			}),
		]);
		expect(normalizedModelCalls(db, started.flowRunId)).toHaveLength(2);
		expect(
			services.toolInvocationService.getSpec("tool:skill.load")?.kind,
		).toBe("skill_loader");
		const requestTexts = adapter.requests.map(requestText);
		expect(adapter.requests[0]?.tools).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "tool:skill.load" }),
			]),
		);
		expect(requestTexts[0]).toContain("frontend-review");
		expect(requestTexts[1]).toContain("Tool: tool:skill.load");
		expect(requestTexts[1]).toContain("call_runtime_skill_load");
		expect(requestTexts[1]).toContain("Loaded skill: frontend-review");
		expect(requestTexts[1]).toContain("# Frontend Review");
		expect(requestTexts[1]).not.toContain("Model text:\\n# Frontend Review");
	});

	it("runs explicit skill resource reads through runtime AINode ToolInvocation storage", async () => {
		const db = await openTempSessionDb();
		const skillRoot = mkdtempSync(join(tmpdir(), "nimblings-runtime-skills-"));
		tempDirs.push(skillRoot);
		writeSkill(skillRoot, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
			reference: "# Layout Notes\n\nCheck alignment.",
		});
		const catalog = await discoverSkills({
			roots: [
				{
					root_id: "runtime_skill_resource_fixture",
					source: "fixture",
					absolute_path: skillRoot,
					precedence: 0,
					phase: "phase2",
				},
			],
			now: () => "2026-05-17T00:00:00.000Z",
		});
		await persistCompiledGraph(
			db,
			"graph_version_runtime_skill_resource",
			buildAINodeDraftGraph(
				"Read frontend-review resource before completing.",
			),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:03:30.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("runtime-ai-node-skill-resource");
		const adapter = new CapturingFakeProviderAdapter({
			scripts: [
				{
					script_id: "complete_after_skill_resource_read",
					match: {
						contains_text: "Tool call id: call_runtime_skill_resource_read",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_complete_after_skill_resource",
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Reviewed layout resource.",
								},
							},
						},
					],
				},
				{
					script_id: "read_skill_resource",
					match: {
						contains_text: "Read frontend-review resource before completing.",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_runtime_skill_resource_read",
								tool_id: "tool:skill.resource.read",
								arguments_json: {
									name: "frontend-review",
									relative_path: "references/notes.md",
								},
							},
						},
					],
				},
			],
		});
		const services = createAINodeExecutionServices({
			db,
			ids,
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter,
			extraHandlers: [
				...createSkillLoadToolHandlers({
					loadSkill: createSkillCatalogLoadCapability({ catalog }),
				}),
				...createSkillResourceReadToolHandlers({
					readSkillResource: createSkillCatalogResourceReadCapability({
						catalog,
					}),
				}),
			],
			skillCandidateProvider({ node, effectivePolicy }) {
				return selectSkillCandidates({
					catalog,
					mentionText: `${node.label} ${node.config.initial_prompt}`,
					policy: effectivePolicy.skills.skillNames,
				});
			},
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_runtime_skill_resource",
			clientCommandId: "client_command_runtime_skill_resource",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_skill_resource",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(nodeResultTexts(db, started.flowRunId)).toEqual([
			"Reviewed layout resource.",
		]);
		expect(normalizedToolInvocations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				tool_id: "tool:skill.resource.read",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_runtime_skill_resource_read",
				result_item_id: expect.stringMatching(/^conversation_item_/),
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_complete_after_skill_resource",
			}),
		]);
		expect(normalizedModelCalls(db, started.flowRunId)).toHaveLength(2);
		expect(
			services.toolInvocationService.getSpec("tool:skill.resource.read")?.kind,
		).toBe("skill_loader");
		const requestTexts = adapter.requests.map(requestText);
		expect(adapter.requests[0]?.tools).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "tool:skill.resource.read" }),
			]),
		);
		expect(requestTexts[1]).toContain("Tool: tool:skill.resource.read");
		expect(requestTexts[1]).toContain("call_runtime_skill_resource_read");
		expect(requestTexts[1]).toContain("# Layout Notes");
	});

	it("passes configured loaded skill fragments into the first AINode model request", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_runtime_loaded_skill",
			buildAINodeDraftGraph("Use any already loaded runtime skill."),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:04:00.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("runtime-ai-node-loaded-skill");
		const providerInputs: unknown[] = [];
		const adapter = new CapturingFakeProviderAdapter({
			scripts: [
				{
					script_id: "complete_with_loaded_skill",
					match: {
						contains_text: "Hydrated runtime skill instructions.",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_complete_loaded_skill",
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Used loaded runtime skill.",
								},
							},
						},
					],
				},
			],
		});
		const services = createAINodeExecutionServices({
			db,
			ids,
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter,
			loadedSkillFragmentProvider(input) {
				providerInputs.push(input);
				return [
					{
						name: "runtime-hydrated-skill",
						content_hash: "hash_runtime_hydrated_skill",
						title: "Loaded skill: runtime-hydrated-skill",
						text: "Hydrated runtime skill instructions.",
						skill_revision_id: "skill_revision_runtime_hydrated_skill",
						loaded_at: "2026-05-16T00:03:00.000Z",
						provenance: {
							actor_id: "actor_captain",
							conversation_id: "conversation_runtime_loaded_skill",
							turn_id: "turn_prior",
							flow_run_id: "flow_run_prior",
							node_run_id: "node_run_prior",
							tool_invocation_id: "tool_invocation_loaded_skill_prior",
						},
					},
				];
			},
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_runtime_loaded_skill",
			clientCommandId: "client_command_runtime_loaded_skill",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_loaded_skill",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(providerInputs).toEqual([
			expect.objectContaining({
				flowRunId: started.flowRunId,
				graphNodeId: "ai_complete",
				actorId: undefined,
				conversationId: expect.stringMatching(/^conversation_/),
			}),
		]);
		expect(nodeResultTexts(db, started.flowRunId)).toEqual([
			"Used loaded runtime skill.",
		]);
		expect(normalizedModelCalls(db, started.flowRunId)).toHaveLength(1);
		const request = adapter.requests[0];
		expect(request).toBeDefined();
		const renderedRequest = request ? requestText(request) : "";
		expect(renderedRequest).toContain("Loaded skill: runtime-hydrated-skill");
		expect(renderedRequest).toContain("Hydrated runtime skill instructions.");
	});

	it("defaults to storage-backed loaded skill fragments for the later model call in the same AINode conversation", async () => {
		const db = await openTempSessionDb();
		const skillRoot = mkdtempSync(join(tmpdir(), "nimblings-runtime-skills-"));
		tempDirs.push(skillRoot);
		writeSkill(skillRoot, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		const catalog = await discoverSkills({
			roots: [
				{
					root_id: "runtime_skill_rehydration_fixture",
					source: "fixture",
					absolute_path: skillRoot,
					precedence: 0,
					phase: "phase2",
				},
			],
			now: () => "2026-05-17T00:00:00.000Z",
		});
		await persistCompiledGraph(
			db,
			"graph_version_runtime_skill_first",
			buildAINodeDraftGraph("Use frontend-review before completing."),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:05:00.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("runtime-ai-node-skill-rehydrate");
		const adapter = new CapturingFakeProviderAdapter({
			scripts: [
				{
					script_id: "complete_with_loaded_skill",
					match: { contains_text: "Loaded skill: frontend-review" },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_complete_with_loaded_skill",
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Reviewed with persisted frontend skill.",
								},
							},
						},
					],
				},
				{
					script_id: "load_runtime_skill_for_rehydration",
					match: {
						contains_text: "Use frontend-review before completing.",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_runtime_skill_load_for_rehydration",
								tool_id: "tool:skill.load",
								arguments_json: { name: "frontend-review" },
							},
						},
					],
				},
			],
		});
		const services = createAINodeExecutionServices({
			db,
			ids,
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter,
			extraHandlers: [
				...createSkillLoadToolHandlers({
					loadSkill: createSkillCatalogLoadCapability({ catalog }),
				}),
			],
			skillCandidateProvider({ node, effectivePolicy }) {
				return selectSkillCandidates({
					catalog,
					mentionText: `${node.label} ${node.config.initial_prompt}`,
					policy: effectivePolicy.skills.skillNames,
				});
			},
		});

		const firstStarted = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_runtime_skill_first",
			clientCommandId: "client_command_runtime_skill_first",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_runtime_skill_rehydrate",
				turnId: "turn_captain",
			},
		});
		expect(
			(
				await services.drainSchedulerUntilIdle({
					flowRunId: firstStarted.flowRunId,
				})
			).terminalStatus,
		).toBe("succeeded");
		const firstInvocations = normalizedToolInvocations(
			db,
			firstStarted.flowRunId,
		);
		const loadedConversationId = firstInvocations.find(
			(row) => row.tool_id === "tool:skill.load",
		)?.conversation_id;
		expect(loadedConversationId).toMatch(/^conversation_/);
		const skillInvocation = firstInvocations.find(
			(row) => row.tool_id === "tool:skill.load",
		);
		expect(skillInvocation?.result_item_id).toMatch(/^conversation_item_/);
		const storedToolResult = db.sqlite
			.prepare("SELECT json_body FROM conversation_items WHERE item_id=?")
			.get(skillInvocation?.result_item_id) as
			| { json_body: string }
			| undefined;
		expect(storedToolResult?.json_body).toContain("frontend-review");
		expect(storedToolResult?.json_body).toContain("skill_revision_");
		expect(nodeResultTexts(db, firstStarted.flowRunId)).toEqual([
			"Reviewed with persisted frontend skill.",
		]);
		expect(normalizedModelCalls(db, firstStarted.flowRunId)).toHaveLength(2);
		expect(adapter.requests).toHaveLength(2);
		const followupRequest = adapter.requests[1];
		expect(followupRequest).toBeDefined();
		const followupRequestText = followupRequest
			? requestText(followupRequest)
			: "";
		expect(followupRequestText).toContain("Loaded skill: frontend-review");
		expect(followupRequestText).toContain("# Frontend Review");
		expect(followupRequestText).toContain(
			"call_runtime_skill_load_for_rehydration",
		);
	});
});

async function openTempSessionDb(): Promise<SessionDbHandle> {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-runtime-ai-node-flow-"));
	tempDirs.push(dir);
	const result = await openSessionDb({
		session_id: "session_runtime_ai_node_flow",
		project_root: dir,
		state_dir: dir,
	});
	handles.push(result.db);
	return result.db;
}

function buildAINodeDraftGraph(prompt: string) {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_complete", {
			context_mode: "fresh",
			label: "Runtime AINode",
			initial_prompt: prompt,
		})
		.end("end")
		.edge("e_start_ai_complete", "start", "ai_complete")
		.edge("e_ai_complete_end", "ai_complete", "end")
		.build();
}

function writeSkill(
	root: string,
	name: string,
	input: { description: string; body: string; reference?: string },
): void {
	const skillDir = join(root, name);
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		join(skillDir, "SKILL.md"),
		[
			"---",
			`name: ${name}`,
			`description: ${input.description}`,
			"---",
			input.body,
			"",
		].join("\n"),
		"utf8",
	);
	if (input.reference !== undefined) {
		const referenceDir = join(skillDir, "references");
		mkdirSync(referenceDir, { recursive: true });
		writeFileSync(join(referenceDir, "notes.md"), input.reference, "utf8");
	}
}

function createRuntimeEchoHandler(calls: JsonValue[]): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:test.runtime_echo",
			display_name: "Runtime Echo",
			description: "Echo test input through runtime assembly.",
			input_schema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
				additionalProperties: false,
			},
			kind: "builtin",
			mutating: false,
			source: { component: "tools", ref: "test.runtime_echo" },
			annotations: { read_only: true, mutating: false },
		},
		execute(input) {
			calls.push(input);
			const text =
				input && typeof input === "object" && "text" in input
					? String(input.text)
					: "";
			return {
				ok: true,
				summary: `Echoed ${text}.`,
				modelText: `Echoed ${text}.`,
				structured: input,
			};
		},
	};
}
