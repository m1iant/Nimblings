import { describe, expect, it } from "vitest";

import { type JsonValue, validateJsonSchemaLite } from "../../../../../core";
import { AuthoredGraphRevisionSchema } from "../../../../../graph/definition/schema";
import frozenSchemaSample from "../../../../support/fixtures/tools/authored-graph-revision-json-schema.sample.json";
import {
	createToolInvocationService,
	createToolRegistry,
	normalizeToolInputSchema,
	type ToolHandler,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

// Frozen only as a large, complex normalization sample; this is unrelated to the current Graph interface.
const largeSchemaSample = frozenSchemaSample as unknown as JsonValue;

const currentRevisionInputSchema: JsonValue = {
	type: "object",
	properties: {
		draft_graph: {
			type: "object",
			properties: {
				nodes: {
					type: "array",
					items: { properties: { config: { properties: { input: {} } } } },
				},
				contract: {
					properties: {
						variables: {
							type: "array",
							items: { properties: { initial: {} } },
						},
					},
				},
			},
		},
	},
};

const jsonValues: JsonValue[] = [
	{ path: "manifest.json", content: 'Blue "Harbor"\nC:\\jobs\\2026' },
	{ nested: [null, false, 7, { values: ["text", [], {}] }] },
	["text", 7, false, null, {}, [], { nested: true }],
	{},
	[],
	"",
	0,
	1.5,
	false,
	null,
];

describe("tool schema normalization preserves declared JSON values", () => {
	it("keeps empty and description-only schemas unconstrained at root and property positions", () => {
		const schemas: JsonValue[] = [{}, { description: "Any JSON value." }];
		for (const schema of schemas) {
			const normalized = normalizeToolInputSchema(schema);
			expect(normalized).toEqual(schema);
			const nested = normalizeToolInputSchema({
				type: "object",
				required: ["value"],
				properties: { value: schema },
				additionalProperties: false,
			});
			for (const value of jsonValues) {
				expect(validateJsonSchemaLite(value, normalized)).toBeNull();
				expect(validateJsonSchemaLite({ value }, nested)).toBeNull();
			}
		}
	});

	it("keeps unspecified and unconstrained array items open, including nested mixed arrays", () => {
		const schemas: JsonValue[] = [
			{ type: "array" },
			{ type: "array", items: {} },
			{ type: "array", items: { description: "Any item." } },
			{ type: ["array", "null"] },
		];
		for (const schema of schemas) {
			const normalized = normalizeToolInputSchema(schema);
			expect(validateJsonSchemaLite(jsonValues, normalized)).toBeNull();
			expect(validateJsonSchemaLite([], normalized)).toBeNull();
			expect(validateJsonSchemaLite({ value: 1 }, normalized)).not.toBeNull();
			expect(normalizeToolInputSchema(normalized)).toEqual(normalized);
		}
	});

	it("preserves mixed JSON enums and array constants without adding narrower types", () => {
		const normalized = normalizeToolInputSchema({ enum: jsonValues });
		for (const value of jsonValues) {
			expect(validateJsonSchemaLite(value, normalized)).toBeNull();
		}
		expect(
			validateJsonSchemaLite("not in the enum", normalized),
		).not.toBeNull();
		const constant = normalizeToolInputSchema({ const: jsonValues });
		expect(validateJsonSchemaLite(jsonValues, constant)).toBeNull();
		expect(
			validateJsonSchemaLite([...jsonValues, "extra"], constant),
		).not.toBeNull();
	});

	it("retains explicit types, closed properties, required fields and typed items", () => {
		const normalized = normalizeToolInputSchema({
			type: "object",
			required: ["label", "items"],
			additionalProperties: false,
			properties: {
				label: { type: "string" },
				items: { type: "array", items: { type: "integer" } },
				choice: { type: "string", enum: ["allowed", 7] },
			},
		});
		expect(
			validateJsonSchemaLite({ label: "ok", items: [1, 2] }, normalized),
		).toBeNull();
		const invalidValues: JsonValue[] = [
			{ label: {}, items: [] },
			{ label: "ok", items: [1.5] },
			{ label: "ok" },
			{ label: "ok", items: [], extra: true },
			{ label: "ok", items: [], choice: 7 },
		];
		for (const value of invalidValues) {
			expect(validateJsonSchemaLite(value, normalized)).not.toBeNull();
		}
	});

	it("preserves existing root fallback, null, const and shaped-schema conventions", () => {
		for (const schema of [undefined, null, true, false, [], "invalid"]) {
			expect(normalizeToolInputSchema(schema)).toEqual({
				type: "object",
				properties: {},
				additionalProperties: true,
			});
		}
		const singletonNullSchemas: JsonValue[] = [
			{ type: "null" },
			{ type: ["null"] },
			{ const: null },
		];
		for (const schema of singletonNullSchemas) {
			expect(() => normalizeToolInputSchema(schema)).toThrow(
				"singleton null type",
			);
		}
		const shaped = normalizeToolInputSchema({
			properties: {
				mode: { const: "fast" },
				count: { minimum: 0 },
				nil: { type: "null" },
				choice: { anyOf: [{ type: "integer" }, { type: "null" }] },
			},
		});
		expect(shaped).toMatchObject({
			type: "object",
			properties: {
				mode: { type: "string", enum: ["fast"] },
				count: { type: "number", minimum: 0 },
				nil: { type: "null" },
				choice: { anyOf: [{ type: "integer" }, { type: "null" }] },
			},
		});
		expect(
			validateJsonSchemaLite(
				{ mode: "fast", count: 1, nil: null, choice: null },
				shaped,
			),
		).toBeNull();
	});

	it("normalizes a large nested schema sample idempotently without mutating its input", () => {
		const before = structuredClone(largeSchemaSample);
		const normalized = normalizeToolInputSchema(largeSchemaSample);
		expect(largeSchemaSample).toEqual(before);
		expect(normalizeToolInputSchema(normalized)).toEqual(normalized);
		const examples: JsonValue = {
			type: "object",
			properties: {
				value: { description: "Any JSON.", examples: jsonValues, default: {} },
				list: { type: "array" },
				choice: { enum: jsonValues },
			},
		};
		const original = structuredClone(examples);
		const result = normalizeToolInputSchema(examples);
		expect(examples).toEqual(original);
		expect(normalizeToolInputSchema(result)).toEqual(result);
	});

	for (const field of ["ToolNode input", "json variable initial"] as const) {
		it(`passes arbitrary ${field} through the actual registry and InvocationService unchanged`, async () => {
			const executed: JsonValue[] = [];
			const handler: ToolHandler = {
				spec: {
					tool_id: "tool:fixture.revision",
					description: "Validate an authored Graph without writing storage.",
					kind: "builtin",
					input_schema: currentRevisionInputSchema,
				},
				validate(input) {
					AuthoredGraphRevisionSchema.parse(input);
					return input;
				},
				execute(input) {
					executed.push(input);
					return {
						ok: true,
						summary: "Validated authored Graph.",
						structured: input,
					};
				},
			};
			const registry = createToolRegistry([handler]);
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({ registry, persistence });
			for (const [index, value] of jsonValues.entries()) {
				const input = graphArguments(
					field === "ToolNode input" ? value : "fixed input",
					field === "json variable initial" ? value : "fixed initial",
				);
				expect(AuthoredGraphRevisionSchema.safeParse(input).success).toBe(true);
				const result = await service.invokeModelToolCall({
					tool_call: {
						tool_call_id: `model_call_schema_${index}`,
						tool_id: "tool:fixture.revision",
						arguments_json: input,
					},
					surface: "captain_agent_tool_call",
					provenance: {},
				});
				expect(result.result.ok, result.result.error?.message).toBe(true);
				expect(result.result).toMatchObject({ ok: true, structured: input });
				expect(executed[index]).toEqual(input);
				expect(persistence.events[index * 2]?.request_identity?.input).toEqual(
					input,
				);
				expect(persistence.events[index * 2 + 1]?.event_type).toBe(
					"tools.tool_invocation.completed",
				);
			}
			expect(executed).toHaveLength(jsonValues.length);
			expect(persistence.events).toHaveLength(jsonValues.length * 2);
			expect(persistence.artifacts).toEqual([]);
			expect(service.getSpec("tool:fixture.revision")).toEqual(
				registry.getSpec("tool:fixture.revision"),
			);
		});
	}

	it("rejects explicit wrong types before the registered handler runs and persists real failures", async () => {
		let executions = 0;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			persistence,
			registry: createToolRegistry([
				{
					spec: {
						tool_id: "tool:typed.write",
						description: "Typed write-shaped arguments.",
						kind: "builtin",
						input_schema: {
							type: "object",
							required: ["path", "content"],
							additionalProperties: false,
							properties: {
								path: { type: "string" },
								content: { type: "string" },
							},
						},
					},
					execute(input) {
						executions += 1;
						return {
							ok: true,
							summary: "Handled typed input.",
							structured: input,
						};
					},
				},
			]),
		});
		const invalidInputs: JsonValue[] = [
			{ path: "x", content: {} },
			{ path: 7, content: "x" },
			{ content: "x" },
		];
		for (const input of invalidInputs) {
			const result = await service.execute({
				tool_id: "tool:typed.write",
				input,
				surface: "test",
				provenance: {},
			});
			expect(result.result).toMatchObject({
				ok: false,
				error: { code: "tool_input_schema_invalid" },
			});
		}
		expect(executions).toBe(0);
		expect(
			persistence.events.filter(
				(event) => event.event_type === "tools.tool_invocation.invalid",
			),
		).toHaveLength(3);
		const valid = await service.execute({
			tool_id: "tool:typed.write",
			input: { path: "x", content: "ok" },
			surface: "test",
			provenance: {},
		});
		expect(valid.result.ok).toBe(true);
		expect(executions).toBe(1);
	});
});

function graphArguments(input: JsonValue, initial: JsonValue): JsonValue {
	return {
			name: "Schema preservation",
			execution_profile: {
				rerun: "safe",
				recovery: "restart",
				reason: "Schema-only fixture.",
			},
			draft_graph: {
				contract: {
					variables: [{ name: "payload", type: "json", initial }],
					teammate_refs: [],
				},
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "write",
						kind: "ToolNode",
						config: { tool_name: "tool:file.write", input },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				edges: [
					{ edge_id: "begin", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "write" } },
					{ edge_id: "finish", kind: "execution", from: { graph_node_id: "write" }, to: { graph_node_id: "end" } },
				],
			},
	};
}
