import { describe, expect, it } from "vitest";
import type { RequestedAbilityPolicy } from "../../../../../core";
import { toolCallArgumentDenial, resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { createSkillCatalogLoadCapability, type SkillCatalog } from "../../../../../skills";
import {
	createSkillLoadToolHandlers,
	createSkillResourceReadToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	type AnyToolHandler,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

const nodePolicy = (request: Omit<RequestedAbilityPolicy, "id">) =>
	resolveNodeAbilityPolicy({
		nodeGuardPolicy: { id: "node_limit", profile: "custom", ...request },
		nodeKind: "AINode",
		graphNodeId: "reader",
		now: () => "2026-11-13T00:00:00.000Z",
	}).effectivePolicy;

async function call(handlers: AnyToolHandler[], toolId: string, input: Record<string, string>) {
	const service = createToolInvocationService({
		registry: createToolRegistry(handlers),
		persistence: createInMemoryToolInvocationPersistence(),
	});
	return (
		await service.execute({
			tool_id: toolId,
			input,
			surface: "test",
			tool_invocation_id: `tool_invocation_${toolId}`,
			operation_id: `operation_${toolId}`,
			provenance: {},
		})
	).result;
}

// skill.load and skill.resource.read both hand the trimmed name on, matching the policy check that reads it trimmed.
describe("skill name whitespace", () => {
	it("skill.load and skill.resource.read both trim the skill name", async () => {
		const received: Record<string, unknown>[] = [];
		const record = (request: Record<string, unknown>) => {
			received.push(request);
			return { ok: false as const, code: "recorded", message: "recorded" };
		};
		await call(createSkillLoadToolHandlers({ loadSkill: record } as never), "tool:skill.load", { name: " alpha " });
		await call(createSkillResourceReadToolHandlers({ readSkillResource: record } as never), "tool:skill.resource.read", {
			name: " alpha ",
			relative_path: "notes.md",
		});
		expect(received).toEqual([{ name: "alpha" }, { name: "alpha", relative_path: "notes.md" }]);
	});

	it("loads a padded skill name the policy allows", async () => {
		const handlers = createSkillLoadToolHandlers({
			loadSkill: createSkillCatalogLoadCapability({
				catalog: {
					active_by_name: {
						alpha: { name: "alpha", frontmatter: { description: "Alpha skill.", optional: {} }, content_hash: "hash_alpha", body: "# Alpha", resources: [] },
					},
				} as unknown as SkillCatalog,
			}),
		});
		const spec = createToolRegistry(handlers).getSpec("tool:skill.load");
		const ctx = { effectivePolicy: nodePolicy({ skills: { skillNames: { allow: ["alpha"] } } }), surface: "model_tool_call" as const, graphNodeId: "reader" };
		expect(toolCallArgumentDenial({ tool_id: "tool:skill.load", arguments_json: { name: " alpha " } }, spec, ctx)).toBeUndefined();
		expect(toolCallArgumentDenial({ tool_id: "tool:skill.load", arguments_json: { name: " beta " } }, spec, ctx)).toMatchObject({ code: "skill_denied" });

		const result = await call(handlers, "tool:skill.load", { name: " alpha " });
		expect(result).toMatchObject({
			ok: true,
			summary: "Loaded skill alpha.",
			modelText: "# Alpha",
			structured: { kind: "skill.loaded", name: "alpha", content_hash: "hash_alpha" },
		});
	});
});
