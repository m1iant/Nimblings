import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
	createAINodeTurnRunner,
} from "../../../../../turnLoop";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import {
	createSkillCatalogLoadCapability,
	discoverSkills,
} from "../../../../../skills";
import { selectSkillCandidatesForTest as selectSkillCandidates } from "../../../../support/fixtures/skills/skillCandidates.support";
import {
	createFrameworkToolHandlers,
	createSkillLoadToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import {
	turnInput,
	writeSkill,
} from "../../../../support/harnesses/conversationsHarness";

const closedSkillRoots: string[] = [];

// Every Turn and tool has settled before its fixture becomes eligible.
// Batch the recoverable filesystem cleanup once after this suite.
afterAll(() => {
	if (closedSkillRoots.length > 0) {
		closedSkillRoots.forEach(path => rmSync(path, { recursive: true, force: true }));
		closedSkillRoots.length = 0;
	}
});

describe("conversations: AINode skill context", () => {
	it("injects loaded skill fragments into the next AINode model request", async () => {
		const skillRoot = mkdtempSync(join(tmpdir(), "nimblings-ai-node-skills-"));
		writeSkill(skillRoot, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		const catalog = await discoverSkills({
			roots: [
				{
					root_id: "conversation_skill_fixture",
					source: "fixture",
					absolute_path: skillRoot,
					precedence: 0,
					phase: "phase2",
				},
			],
			now: () => "2026-05-17T00:00:00.000Z",
		});
		const skillCandidates = selectSkillCandidates({
			catalog,
			requestedNames: ["frontend-review"],
		});
		const persistence = createInMemoryModelCallPersistence();
		const toolPersistence = createInMemoryToolInvocationPersistence();
		try {
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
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
							script_id: "load_skill",
							match: { provenance: { turn_id: "turn_1" } },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_skill_load",
										tool_id: "tool:skill.load",
										arguments_json: { name: "frontend-review" },
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						...createSkillLoadToolHandlers({
							loadSkill: createSkillCatalogLoadCapability({ catalog }),
						}),
					]),
					persistence: toolPersistence,
				}),
			});

			const result = await runner.runAINodeTurn(
				turnInput(
					{},
					{
						skillCandidates,
					},
				),
			);

			expect(result).toMatchObject({
				kind: "completed",
				resultText: "Reviewed with frontend skill.",
				sourceRef: {
					model_call_id: "model_call_turn_tool_1",
					operation_id: "operation_turn_tool_1",
					tool_call_id: "call_complete_after_skill",
					tool_id: "tool:ai_node.complete",
				},
			});
			const requestTexts = persistence.events
				.filter((event) => event.event_type === "model.model_call.started")
				.map((event) => JSON.stringify(event.request));
			expect(requestTexts).toHaveLength(2);
			expect(requestTexts[0]).toContain("tool:skill.load");
			expect(requestTexts[0]).toContain("frontend-review");
			expect(requestTexts[1]).toContain("Tool: tool:skill.load");
			expect(requestTexts[1]).toContain("Tool call id: call_skill_load");
			expect(requestTexts[1]).toContain("Loaded skill: frontend-review");
			expect(requestTexts[1]).toContain("# Frontend Review");
			expect(requestTexts[1]).not.toContain("Model text:\\n# Frontend Review");
			expect(toolPersistence.artifacts).toEqual([]);
			expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
		} finally {
			closedSkillRoots.push(skillRoot);
		}
	});

	it("hydrates previously loaded skill fragments before the first model request", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_with_hydrated_skill",
						match: { contains_text: "Hydrated frontend review guidance." },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_hydrated_skill",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Used hydrated frontend skill.",
									},
								},
							},
						],
					},
				],
			}),
			persistence,
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: createInMemoryToolInvocationPersistence(),
			}),
		});

		const result = await runner.runAINodeTurn(
			turnInput(
				{},
				{
					loadedSkillFragments: [
						{
							name: "frontend-review",
							content_hash: "hash_hydrated_frontend_review",
							title: "Loaded skill: frontend-review",
							text: "Hydrated frontend review guidance.",
							skill_revision_id: "skill_revision_frontend_review",
							loaded_at: "2026-05-16T04:00:00.000Z",
							provenance: {
								actor_id: "actor_captain",
								conversation_id: "conversation_1",
								turn_id: "turn_prior",
								flow_run_id: "flow_run_prior",
								node_run_id: "node_run_prior",
								tool_invocation_id: "tool_invocation_skill_prior",
							},
						},
					],
				},
			),
		);

		expect(result).toMatchObject({
			kind: "completed",
			resultText: "Used hydrated frontend skill.",
			sourceRef: {
				model_call_id: "model_call_turn",
				operation_id: "operation_turn",
				tool_call_id: "call_complete_hydrated_skill",
				tool_id: "tool:ai_node.complete",
			},
		});
		const requestTexts = persistence.events
			.filter((event) => event.event_type === "model.model_call.started")
			.map((event) => JSON.stringify(event.request));
		expect(requestTexts).toHaveLength(1);
		expect(requestTexts[0]).toContain("Loaded skill: frontend-review");
		expect(requestTexts[0]).toContain("Hydrated frontend review guidance.");
		expect(requestTexts[0]).toContain(
			"Skill revision: skill_revision_frontend_review",
		);
	});

	it("dedupes hydrated and same-turn skill fragments by name and hash", async () => {
		const skillRoot = mkdtempSync(join(tmpdir(), "nimblings-ai-node-skills-"));
		writeSkill(skillRoot, "frontend-review", {
			description: "Use when reviewing UI implementation.",
			body: "# Frontend Review\n\nCheck layout.",
		});
		const catalog = await discoverSkills({
			roots: [
				{
					root_id: "conversation_skill_fixture",
					source: "fixture",
					absolute_path: skillRoot,
					precedence: 0,
					phase: "phase2",
				},
			],
			now: () => "2026-05-17T00:00:00.000Z",
		});
		const skillCandidates = selectSkillCandidates({
			catalog,
			requestedNames: ["frontend-review"],
		});
		const skillHash = skillCandidates[0]?.content_hash;
		if (!skillHash) throw new Error("missing frontend-review test skill");
		const persistence = createInMemoryModelCallPersistence();
		try {
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "complete_after_duplicate_skill_load",
							match: { contains_text: "Tool call id: call_skill_load" },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_complete_after_duplicate_skill",
										tool_id: "tool:ai_node.complete",
										arguments_json: {
											text: "Completed after duplicate skill load.",
										},
									},
								},
							],
						},
						{
							script_id: "load_skill_again",
							match: { provenance: { turn_id: "turn_1" } },
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "call_skill_load",
										tool_id: "tool:skill.load",
										arguments_json: { name: "frontend-review" },
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry([
						...createFrameworkToolHandlers(),
						...createSkillLoadToolHandlers({
							loadSkill: createSkillCatalogLoadCapability({ catalog }),
						}),
					]),
					persistence: createInMemoryToolInvocationPersistence(),
				}),
			});

			const result = await runner.runAINodeTurn(
				turnInput(
					{},
					{
						skillCandidates,
						loadedSkillFragments: [
							{
								name: "frontend-review",
								content_hash: skillHash,
								title: "Loaded skill: frontend-review",
								text: "Persisted frontend review guidance.",
								skill_revision_id: "skill_revision_frontend_review_prior",
							},
						],
					},
				),
			);

			expect(result).toMatchObject({
				kind: "completed",
				resultText: "Completed after duplicate skill load.",
			});
			const requestTexts = persistence.events
				.filter((event) => event.event_type === "model.model_call.started")
				.map((event) => JSON.stringify(event.request));
			expect(requestTexts).toHaveLength(2);
			expect(requestTexts[1]).toContain("Persisted frontend review guidance.");
			expect(requestTexts[1]).not.toContain("# Frontend Review");
			expect(
				requestTexts[1].match(/Loaded skill: frontend-review/g) ?? [],
			).toHaveLength(2);
		} finally {
			closedSkillRoots.push(skillRoot);
		}
	});
});
