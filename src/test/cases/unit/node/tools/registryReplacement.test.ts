import { describe, expect, it } from "vitest";

import {
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import type { ToolHandler, ToolSpecSourceComponent } from "../../../../../tools";

describe("tools registry: source-scoped replacement", () => {
	it("atomically replaces handlers by source component through the invocation service", async () => {
		const registry = createToolRegistry([
			sourceHandler("mcp:docs.old", "mcp"),
			sourceHandler("tool:keep.read", "tools"),
		]);
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry,
			persistence,
		});

		expect(() =>
			service.replaceHandlersBySource({
				source_component: "mcp",
				handlers: [
					sourceHandler("mcp:docs.duplicate", "mcp"),
					sourceHandler("mcp:docs.duplicate", "mcp"),
				],
			}),
		).toThrow("Duplicate replacement tool handler for mcp:docs.duplicate.");
		expect(service.getSpec("mcp:docs.old")).toBeDefined();

		expect(() =>
			service.replaceHandlersBySource({
				source_component: "mcp",
				handlers: [sourceHandler("tool:keep.read", "mcp")],
			}),
		).toThrow(
			"Replacement handler tool:keep.read conflicts with existing tools tool.",
		);
		expect(service.getSpec("mcp:docs.old")).toBeDefined();

		const update = service.replaceHandlersBySource({
			source_component: "mcp",
			handlers: [sourceHandler("mcp:docs.new", "mcp")],
			runtime_capability_id: "runtime.mcp.configured",
		});

		expect(update).toEqual({
			source_component: "mcp",
			removed_tool_ids: ["mcp:docs.old"],
			registered_tool_ids: ["mcp:docs.new"],
		});
		expect(service.listSpecs().map((spec) => spec.tool_id)).toEqual([
			"mcp:docs.new",
			"tool:keep.read",
		]);
		expect(
			await service.execute({
				tool_id: "mcp:docs.new",
				input: {},
				surface: "test",
				provenance: {},
			}),
		).toMatchObject({
			result: { ok: true, summary: "ran mcp:docs.new" },
		});
		expect(persistence.events[0]).toMatchObject({
			event_type: "tools.tool_invocation.started",
			payload: {
				tool_id: "mcp:docs.new",
				runtime_capability_id: "runtime.mcp.configured",
			},
		});
		expect(
			await service.execute({
				tool_id: "mcp:docs.old",
				input: {},
				surface: "test",
				provenance: {},
			}),
		).toMatchObject({
			result: { ok: false, error: { code: "tool_not_found" } },
		});
	});
});

function sourceHandler(
	toolId: string,
	component: ToolSpecSourceComponent,
): ToolHandler<Record<string, unknown>> {
	return {
		spec: {
			tool_id: toolId,
			display_name: toolId,
			description: `Source replacement test handler ${toolId}.`,
			input_schema: { type: "object", additionalProperties: true },
			kind: component === "mcp" ? "mcp" : "builtin",
			source: { component, ref: toolId },
			annotations: { read_only: true },
		},
		validate(input) {
			return input && typeof input === "object" && !Array.isArray(input)
				? (input as Record<string, unknown>)
				: {};
		},
		execute() {
			return { ok: true, summary: `ran ${toolId}` };
		},
	};
}
