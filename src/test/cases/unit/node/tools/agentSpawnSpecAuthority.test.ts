import { describe, expect, it } from "vitest";
import { buildPolicyFilteredAbilityLayer, describeModelTool } from "../../../../../modelContext";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";

describe("agent.spawn normalized ToolSpec authority", () => {
	it.each(["captain_agent", "ordinary_agent", "teammate", "nimbling_agent"] as const)("keeps a single registered spawn authority when the capability catalog is also supplied (%s)", async (actorKind) => {
		const { AGENT_SPAWN_TOOL_SPEC, createAgentSpawnToolHandlers } = await import("../../../../../tools/builtins/agentSpawn");
		const { normalizedToolSpecHash, createToolRegistry } = await import("../../../../../tools");
		const registry = createToolRegistry(createAgentSpawnToolHandlers(inertCapabilities()));
		const registered = registry.getSpec(AGENT_SPAWN_TOOL_SPEC.tool_id)!;
		const initialHash = normalizedToolSpecHash(registered);
		const effectivePolicy = resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "parent", now: () => "2026-11-02T00:00:00.000Z" }).effectivePolicy;
		for (const capabilityCatalog of [false, true]) {
			const layer = buildPolicyFilteredAbilityLayer({
				nodeKind: "AINode", actorKind, effectivePolicy,
				toolCatalog: { specs: [{ ...registered, id: registered.tool_id }] },
				...(capabilityCatalog ? { agentSpawnCatalog: { enabled: true } } : {}),
			});
			const spawns = layer.tools.filter(tool => tool.id === registered.tool_id);
			if (actorKind === "nimbling_agent") { expect(spawns).toEqual([]); continue; }
			expect(spawns).toHaveLength(1);
			// Every executor lists the same definition (mode included); a refused call fails when it is made.
			expect(spawns[0]!.description).toBe(registered.description);
			expect(spawns[0]!.input_schema).toEqual(registered.input_schema);
			expect(describeModelTool(spawns[0]!)).toBe(registered.description);
			expect(describeModelTool(spawns[0]!)).toContain("also say the limits in the prompt: they are checked when a call is made");
			expect((spawns[0]!.input_schema as { properties: object }).properties).toHaveProperty("mode");
			expect(registered.description).toContain("Captain and to a named Teammate in its own chat with no FlowRun running");
			expect(registered.description).toContain("refused when it is made");
		}
		expect(normalizedToolSpecHash(registered)).toBe(initialHash);
		expect(registered).toBe(AGENT_SPAWN_TOOL_SPEC);
	});

	it("AGENT-003 content atomicity runtime spec authority remediation retains the exact normalized deeply immutable agent.spawn authority through every registry view", async () => {
		const { AGENT_SPAWN_TOOL_SPEC, createAgentSpawnToolHandlers } =
			await import("../../../../../tools/builtins/agentSpawn");
		const { normalizedToolSpecHash, createToolRegistry, normalizeToolSpec } =
			await import("../../../../../tools");
		const handlers = createAgentSpawnToolHandlers(inertCapabilities());
		const registry = createToolRegistry(handlers);
		const fromSpec = registry.getSpec(AGENT_SPAWN_TOOL_SPEC.tool_id);
		const fromHandler = registry.getHandler(AGENT_SPAWN_TOOL_SPEC.tool_id);
		const fromList = registry
			.listSpecs()
			.find((spec) => spec.tool_id === AGENT_SPAWN_TOOL_SPEC.tool_id);
		if (!fromSpec || !fromHandler || !fromList) {
			throw new Error("Expected registered agent.spawn authority.");
		}
		const beforeHash = normalizedToolSpecHash(AGENT_SPAWN_TOOL_SPEC);
		const schema = objectValue(fromSpec.input_schema, "runtime input schema");
		const source = objectValue(fromSpec.source, "runtime source");
		const annotations = objectValue(
			fromSpec.annotations,
			"runtime annotations",
		);
		const mutations = [
			Reflect.set(fromSpec, "description", "forged registry description"),
			Reflect.set(schema, "type", "array"),
			Reflect.set(source, "ref", "forged.registry.source"),
			Reflect.set(annotations, "mutating", false),
			Reflect.set(fromSpec, "spec_hash", "forged-registry-hash"),
			Reflect.set(fromHandler, "spec", {
				...fromSpec,
				description: "forged replacement spec",
			}),
		];

		expect(fromSpec).toBe(AGENT_SPAWN_TOOL_SPEC);
		expect(fromHandler.spec).toBe(AGENT_SPAWN_TOOL_SPEC);
		expect(fromList).toBe(AGENT_SPAWN_TOOL_SPEC);
		expect(mutations).toEqual([false, false, false, false, false, false]);
		expect(allObjectsFrozen(fromHandler)).toBe(true);
		expect(allObjectsFrozen(fromSpec)).toBe(true);
		expect(normalizedToolSpecHash(fromSpec)).toBe(beforeHash);
		expect(fromSpec.spec_hash).toBe(beforeHash);
		expect(normalizeToolSpec(fromSpec)).toBe(fromSpec);
	});

	it("AGENT-003 content atomicity runtime spec authority remediation isolates mutable registration and replacement inputs without breaking execution functions", async () => {
		const { normalizedToolSpecHash, createToolRegistry } = await import(
			"../../../../../tools"
		);
		const initial = mutableHandler("initial");
		const registry = createToolRegistry([initial]);
		const registered = registry.getHandler(initial.spec.tool_id);
		if (!registered) throw new Error("Expected initial mutable handler.");
		const registeredHash = normalizedToolSpecHash(registered.spec);
		const initialSchema = objectValue(
			initial.spec.input_schema,
			"initial caller schema",
		);
		Reflect.set(initial.spec, "description", "caller-mutated initial");
		Reflect.set(initialSchema, "type", "array");
		Reflect.set(
			initial.spec.source as Record<string, unknown>,
			"ref",
			"caller-mutated.initial",
		);

		expect(registered.spec.description).toBe("mutable initial handler");
		expect(normalizedToolSpecHash(registered.spec)).toBe(registeredHash);
		expect(allObjectsFrozen(registered)).toBe(true);
		await expect(
			registered.execute(
				{},
				{
					tool_invocation_id: "tool_invocation_initial",
					operation_id: "operation_initial",
					surface: "test",
					provenance: {},
				},
			),
		).resolves.toMatchObject({ ok: true, summary: "executed initial" });

		const replacement = mutableHandler("replacement");
		registry.replaceHandlersBySource({
			source_component: "config",
			handlers: [replacement],
		});
		const replaced = registry.getHandler(replacement.spec.tool_id);
		if (!replaced) throw new Error("Expected replacement mutable handler.");
		const replacementHash = normalizedToolSpecHash(replaced.spec);
		Reflect.set(replacement.spec, "description", "caller-mutated replacement");
		Reflect.set(
			replacement.spec.annotations as Record<string, unknown>,
			"read_only",
			false,
		);

		expect(replaced.spec.description).toBe("mutable replacement handler");
		expect(normalizedToolSpecHash(replaced.spec)).toBe(replacementHash);
		expect(allObjectsFrozen(replaced)).toBe(true);
		await expect(
			replaced.execute(
				{},
				{
					tool_invocation_id: "tool_invocation_replacement",
					operation_id: "operation_replacement",
					surface: "test",
					provenance: {},
				},
			),
		).resolves.toMatchObject({ ok: true, summary: "executed replacement" });
	});

	it("AGENT-003 structural tool facts normalized spec binary content remediation keeps one import-order-stable deeply immutable normalized runtime and storage ToolSpec", async () => {
		const { AGENT_SPAWN_TOOL_SPEC, createAgentSpawnToolHandlers } =
			await import("../../../../../tools/builtins/agentSpawn");
		const { normalizedToolSpecHash, createToolRegistry } = await import(
			"../../../../../tools"
		);
		const capabilities: Parameters<typeof createAgentSpawnToolHandlers>[0] = {
			assertAgentSpawnAuthority() {
				return { allowed: true };
			},
			spawnAgent() {
				return { ok: true, summary: "unused import-order oracle" };
			},
		};
		const beforeNormalizedHash = normalizedToolSpecHash(AGENT_SPAWN_TOOL_SPEC);
		const beforeHandlers = createAgentSpawnToolHandlers(capabilities);
		const beforeRuntimeSpec = createToolRegistry(beforeHandlers).getSpec(
			AGENT_SPAWN_TOOL_SPEC.tool_id,
		);
		if (!beforeRuntimeSpec)
			throw new Error("Expected runtime agent.spawn spec.");
		const beforeRuntimeHash = normalizedToolSpecHash(beforeRuntimeSpec);
		const schema = objectValue(
			AGENT_SPAWN_TOOL_SPEC.input_schema,
			"agent.spawn input schema",
		);
		const mutationResults = [
			Reflect.set(
				AGENT_SPAWN_TOOL_SPEC,
				"description",
				"forged import-order description",
			),
			Reflect.set(schema, "type", "array"),
			Reflect.set(
				AGENT_SPAWN_TOOL_SPEC.source as Record<string, unknown>,
				"ref",
				"forged.import-order.source",
			),
			Reflect.set(
				AGENT_SPAWN_TOOL_SPEC.annotations as Record<string, unknown>,
				"read_only",
				true,
			),
		];
		const afterNormalizedHash = normalizedToolSpecHash(AGENT_SPAWN_TOOL_SPEC);
		const afterHandlers = createAgentSpawnToolHandlers(capabilities);
		const afterRuntimeSpec = createToolRegistry(afterHandlers).getSpec(
			AGENT_SPAWN_TOOL_SPEC.tool_id,
		);
		if (!afterRuntimeSpec)
			throw new Error("Expected runtime agent.spawn spec.");

		expect(mutationResults).toEqual([false, false, false, false]);
		expect(allObjectsFrozen(AGENT_SPAWN_TOOL_SPEC)).toBe(true);
		expect(AGENT_SPAWN_TOOL_SPEC.spec_hash).toBe(beforeNormalizedHash);
		expect(beforeHandlers[0]?.spec).toBe(AGENT_SPAWN_TOOL_SPEC);
		expect(afterHandlers[0]?.spec).toBe(AGENT_SPAWN_TOOL_SPEC);
		expect(afterNormalizedHash).toBe(beforeNormalizedHash);
		expect(normalizedToolSpecHash(afterRuntimeSpec)).toBe(beforeRuntimeHash);
	});
});

function inertCapabilities(): Parameters<
	typeof import("../../../../../tools/builtins/agentSpawn").createAgentSpawnToolHandlers
>[0] {
	return {
		assertAgentSpawnAuthority() {
			return { allowed: true };
		},
		spawnAgent() {
			return { ok: true, summary: "unused registry authority oracle" };
		},
	};
}

function mutableHandler(label: "initial" | "replacement") {
	return {
		spec: {
			tool_id: "tool:test.mutable_registry_authority",
			display_name: "Mutable registry authority",
			description: `mutable ${label} handler`,
			input_schema: {
				type: "object",
				properties: { value: { type: "string" } },
				additionalProperties: false,
			},
			kind: "builtin" as const,
			source: { component: "config" as const, ref: `mutable.${label}` },
			annotations: { read_only: true },
		},
		async execute() {
			return { ok: true, summary: `executed ${label}` };
		},
	};
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	throw new Error(`Expected ${label}.`);
}

function allObjectsFrozen(value: unknown, seen = new Set<object>()): boolean {
	if (!value || typeof value !== "object") return true;
	if (seen.has(value)) return true;
	seen.add(value);
	if (!Object.isFrozen(value)) return false;
	return Object.values(value).every((nested) => allObjectsFrozen(nested, seen));
}
