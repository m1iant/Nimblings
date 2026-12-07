import { describe, expect, it } from "vitest";
import { type JsonValue, TrustedToolInputValidationError, validateJsonSchemaLite } from "../../../../../core";
import { anthropicToolPayloads } from "../../../../../model/providers/anthropic/messagesRequestBody";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { openAiToolPayloads } from "../../../../../model/providers/openai/responsesRequestBody";
import { providerStrictJsonSchemaPayload } from "../../../../../model/providers/http/jsonSchemaPayload";
import { normalizeToolInputSchema } from "../../../../../tools";
import { MODEL_REASONING_EFFORTS } from "../../../../../core";
import { createTeammateToolHandlers } from "../../../../../tools/builtins/teammateTools";
import { AGENT_SPAWN_TOOL_SPEC, validateAgentSpawnToolInput } from "../../../../../tools/builtins/agentSpawn";
import type { ToolExecutionContext } from "../../../../../tools/types";
import { teammateCapabilities } from "../../../../support/harnesses/toolsHarness";

describe("Teammate tool effort contract", () => {
	it("rejects impossible tool patterns in both Teammate validators with trusted field paths", () => {
		const handlers = createTeammateToolHandlers(teammateCapabilities());
		const create = handlers.find(handler => handler.spec.tool_id === "tool:teammate.create");
		const update = handlers.find(handler => handler.spec.tool_id === "tool:teammate.update");
		if (!create?.validate || !update?.validate) throw new Error("Missing Teammate validators");
		const context: ToolExecutionContext = { tool_invocation_id: "pattern", operation_id: "pattern", surface: "test", provenance: {} };
		const base = { id: "reader", name: "Reader", description: "Reads", prompt: "Read" };
		for (const field of ["allow", "deny"]) {
			const request = { tools: { [field]: ["search"] } };
			for (const [handler, input, path] of [
				[create, { ...base, default_ability_request: request }, `$.default_ability_request.tools.${field}[0]`],
				[update, { id: "reader", patch: { default_ability_request: request } }, `$.patch.default_ability_request.tools.${field}[0]`],
			] as const) {
				expect(() => handler.validate?.(input, context)).toThrow(expect.objectContaining({ code: "tool_input_invalid", path, message: expect.stringContaining('"search"') }));
			}
		}
	});

	it("reads avatar meanings with used_by, takes ui.icon_meaning instead of ui.icon, and rejects Nimbling icon overrides", async () => {
		const handlers = createTeammateToolHandlers({
			...teammateCapabilities(),
			list: () => ({ ok: true as const, summary: "Loaded 1 Teammate definition.", structured: { kind: "teammate.list", teammates: [{ teammate_id: "qa", ui: { icon: "ladybug" } }] } }),
		});
		const find = (id: string) => {
			const handler = handlers.find(handler => handler.spec.tool_id === id);
			if (!handler) throw new Error(`Missing ${id}`);
			return handler;
		};
		const context: ToolExecutionContext = { tool_invocation_id: "icons", operation_id: "icons", surface: "test", provenance: {} };
		const list = find("tool:teammate.list");
		const result = await list.execute(list.validate?.({ view: "icons" }, context), context);
		expect(result.structured).toMatchObject({ kind: "teammate.icons", source: expect.stringContaining("teammate-icons.json") });
		const catalog = result.structured as { meanings: { id: string; description: string; icons: { id: string; used_by: string[] }[] }[] };
		expect(catalog.meanings.map(meaning => meaning.id)).toEqual(["implement", "test", "review", "research", "plan", "write", "general"]);
		expect(catalog.meanings.flatMap(meaning => meaning.icons)).toHaveLength(48);
		const test = catalog.meanings.find(meaning => meaning.id === "test");
		expect(test?.description).toContain("bugs");
		expect(test?.icons.find(icon => icon.id === "ladybug")?.used_by).toEqual(["qa"]);
		expect(test?.icons.map(icon => icon.id)).toContain("caterpillar");
		const create = find("tool:teammate.create"), update = find("tool:teammate.update");
		const base = { id: "qa", name: "QA", description: "Find bugs", prompt: "Review" };
		for (const icon of ["ladybug", "ant", "bee", "caterpillar", "missing"]) {
			expect(validateJsonSchemaLite({ ...base, ui: { icon } }, create.spec.input_schema)).not.toBeNull();
			expect(() => create.validate?.({ ...base, ui: { icon } }, context)).toThrow(/ui\.icon_meaning/);
			expect(() => update.validate?.({ id: "qa", patch: { ui: { icon } } }, context)).toThrow(/patch\.ui\.icon_meaning/);
		}
		expect(validateJsonSchemaLite({ ...base, ui: { icon_meaning: "qa" } }, create.spec.input_schema)).not.toBeNull();
		let caught: unknown;
		try { create.validate?.({ ...base, ui: { icon_meaning: "qa" } }, context); } catch (error) { caught = error; }
		expect(caught).toBeInstanceOf(TrustedToolInputValidationError);
		expect(caught).toMatchObject({ path: "$.ui.icon_meaning", message: expect.stringContaining("implement (Implement, write code)") });
		expect(validateJsonSchemaLite({ ...base, ui: { icon_meaning: "test", color: "blue" } }, create.spec.input_schema)).toBeNull();
		expect(create.validate?.({ ...base, ui: { icon_meaning: "test", color: "blue" } }, context)).toMatchObject({ ui: { icon_meaning: "test", color: "blue" } });
		expect(update.validate?.({ id: "qa", patch: { ui: { icon_meaning: "review" } } }, context)).toMatchObject({ patch: { ui: { icon_meaning: "review" } } });
		const nimbling = { prompt: "Find bugs", requested_kind: "nimbling", icon: "ant" };
		expect(validateJsonSchemaLite(nimbling, AGENT_SPAWN_TOOL_SPEC.input_schema)).not.toBeNull();
		expect(() => validateAgentSpawnToolInput(nimbling)).toThrow();
		expect(AGENT_SPAWN_TOOL_SPEC.description).toContain("teammate.list {view: icons}");
		expect(AGENT_SPAWN_TOOL_SPEC.description).toContain("ui.icon_meaning");
	});

	it("preserves nullable reset and omitted partial updates through tool and provider schemas", () => {
		const handlers = createTeammateToolHandlers(teammateCapabilities());
		const update = handlers.find((handler) => handler.spec.tool_id === "tool:teammate.update");
		const create = handlers.find((handler) => handler.spec.tool_id === "tool:teammate.create");
		if (!update?.validate || !create?.validate) throw new Error("Missing Teammate validators");
		const context: ToolExecutionContext = { tool_invocation_id: "reset", operation_id: "reset", surface: "test", provenance: {} };
		const normalized = normalizeToolInputSchema(update.spec.input_schema);
		const mappings = createProviderToolMappings([{ id: update.spec.tool_id, description: update.spec.description, input_schema: normalized, kind: "teammate" }]);
		const openai = openAiToolPayloads(mappings)?.[0] as Record<string, JsonValue>;
		const anthropic = anthropicToolPayloads(mappings)?.[0] as Record<string, JsonValue>;
		expect(openai.strict).toBe(false);
		const patches: JsonValue[] = [{ max_turns: null }, { max_turns: 7 }, { description: "Preserve existing limit" }];
		for (const schema of [update.spec.input_schema, normalized, openai.parameters, anthropic.input_schema]) {
			for (const patch of patches)
				expect(validateJsonSchemaLite({ id: "reviewer", patch }, schema)).toBeNull();
			expect(validateJsonSchemaLite({ id: "reviewer", patch: { max_turns: 1.5 } }, schema)).not.toBeNull();
		}
		const strict = providerStrictJsonSchemaPayload(normalized) as Record<string, JsonValue>;
		const props = strict.properties as Record<string, JsonValue>;
		const patchSchema = props.patch as Record<string, JsonValue>;
		const maxTurnsSchema = (patchSchema.properties as Record<string, JsonValue>).max_turns;
		expect(validateJsonSchemaLite(null, maxTurnsSchema)).toBeNull();
		expect(validateJsonSchemaLite(7, maxTurnsSchema)).toBeNull();
		expect(maxTurnsSchema).toMatchObject({ minimum: 1 });
		expect(update.validate?.({ id: "reviewer", patch: { max_turns: null } }, context)).toMatchObject({ patch: { max_turns: null } });
		expect(update.validate?.({ id: "reviewer", patch: { description: "Keep limit" } }, context)).toMatchObject({ patch: { description: "Keep limit" } });
		expect((update.validate({ id: "reviewer", patch: { prompt: "Preserve limit" } }, context) as { patch: object }).patch).not.toHaveProperty("max_turns");
		for (const maxTurns of [0, 1.5])
			expect(() => update.validate?.({ id: "reviewer", patch: { max_turns: maxTurns } }, context)).toThrow();
		for (const maxTurns of [null, 0, 1.5])
			expect(() => create.validate?.({ id: "reviewer", name: "Reviewer", description: "Reviews", prompt: "Review", max_turns: maxTurns }, context)).toThrow();
	});

	it("names the wrong key when default_ability_request has the RequestedAbilityPolicy shape, and normalizes the authored shape", () => {
		const handlers = createTeammateToolHandlers(teammateCapabilities());
		const create = handlers.find((handler) => handler.spec.tool_id === "tool:teammate.create");
		const update = handlers.find((handler) => handler.spec.tool_id === "tool:teammate.update");
		if (!create?.validate || !update?.validate) throw new Error("Missing Teammate validators");
		const context: ToolExecutionContext = { tool_invocation_id: "ability", operation_id: "ability", surface: "test", provenance: {} };
		const base = { id: "reader", name: "Reader", description: "Reads", prompt: "Read" };
		const wrong = { tools: { toolIds: { allow: ["tool:file.read"] } } };
		// The schema already points at the exact key…
		expect(validateJsonSchemaLite({ ...base, default_ability_request: wrong }, create.spec.input_schema)).toContain("default_ability_request.tools.toolIds");
		// …and the validator says which key is wrong and what the accepted shape is, as a model-facing (trusted) diagnostic.
		let caught: unknown;
		try { create.validate({ ...base, default_ability_request: wrong }, context); } catch (error) { caught = error; }
		expect(caught).toBeInstanceOf(TrustedToolInputValidationError);
		expect(caught).toMatchObject({ code: "tool_input_invalid", path: "$.default_ability_request.tools.toolIds", message: expect.stringContaining("allow and deny") });
		expect((caught as Error).message).toContain('"tools": {"allow"');
		expect(create.validate({ ...base, default_ability_request: { tools: { allow: ["tool:file.read"] }, mcp_servers: { allow: "*" } } }, context))
			.toMatchObject({ default_ability_request: { tools: { allow: ["tool:file.read"] }, mcpServers: { allow: "*" } } });
		expect(() => update.validate?.({ id: "reader", patch: { default_ability_request: { skills: { allow: "*", extra: 1 } } } }, context))
			.toThrow(expect.objectContaining({ path: "$.patch.default_ability_request.skills.extra" }));
		expect(update.validate({ id: "reader", patch: { default_ability_request: {} } }, context)).toMatchObject({ patch: { default_ability_request: {} } });
		// null clears on update (schema and validator agree with the Session route and the registry); create has no "clear".
		expect(validateJsonSchemaLite({ id: "reader", patch: { default_ability_request: null } }, update.spec.input_schema)).toBeNull();
		expect((update.validate({ id: "reader", patch: { default_ability_request: null } }, context) as { patch: Record<string, unknown> }).patch.default_ability_request).toBeNull();
		expect(validateJsonSchemaLite({ ...base, default_ability_request: null }, create.spec.input_schema)).not.toBeNull();
	});

	it.each(["inherit", ...MODEL_REASONING_EFFORTS])(
		"accepts %s through create/update schemas and validators",
		(effort) => {
			const handlers = createTeammateToolHandlers(teammateCapabilities());
			const create = handlers.find(
				(handler) => handler.spec.tool_id === "tool:teammate.create",
			);
			const update = handlers.find(
				(handler) => handler.spec.tool_id === "tool:teammate.update",
			);
			if (!create || !update) throw new Error("Missing Teammate tool handlers.");
			const input = {
				id: "reviewer",
				name: "Reviewer",
				description: "Reviews",
				prompt: "Review",
				reasoning_effort: effort,
			};
			const patch = { id: "reviewer", patch: { reasoning_effort: effort } };
			const context: ToolExecutionContext = {
				tool_invocation_id: "teammate_effort", operation_id: "effort_validation",
				surface: "test", provenance: {},
			};
			expect(
				validateJsonSchemaLite(input, create.spec.input_schema),
			).toBeNull();
			expect(create.validate?.(input, context)).toMatchObject({
				reasoning_effort: effort,
			});
			expect(
				validateJsonSchemaLite(patch, update.spec.input_schema),
			).toBeNull();
			expect(update.validate?.(patch, context)).toMatchObject({
				patch: { reasoning_effort: effort },
			});
		},
	);
});
