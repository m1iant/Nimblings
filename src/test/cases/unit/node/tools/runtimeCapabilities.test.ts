import { describe, expect, it } from "vitest";

import {
	createForegroundRealShellToolHandlers,
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	createToolRuntimeManifest,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { echoHandler } from "../../../../support/harnesses/toolsHarness";

describe("tools runtime capability manifest", () => {
	it("records enabled and unavailable capabilities while returning enabled handlers", () => {
		const build = createToolRuntimeManifest({
			now: () => "2026-05-19T02:00:00.000Z",
			capabilities: [
				{
					capability_id: "runtime.framework_controls",
					display_name: "Framework controls",
					handlers: createFrameworkToolHandlers(),
				},
				{
					capability_id: "runtime.mcp.configured",
					display_name: "Configured MCP tools",
					status: "unavailable",
					reason: "No MCP servers are configured for this test runtime.",
					phase: "phase2",
				},
			],
		});

		expect(build.manifest).toMatchObject({
			kind: "tool_runtime_manifest",
			generated_at: "2026-05-19T02:00:00.000Z",
			handler_count: 3,
			runtime_capability_id_by_tool_id: {
				"tool:ai_node.complete": "runtime.framework_controls",
				"tool:ai_node.fail": "runtime.framework_controls",
				"tool:user.input_request": "runtime.framework_controls",
			},
			tool_ids: [
				"tool:ai_node.complete",
				"tool:ai_node.fail",
				"tool:user.input_request",
			],
			capabilities: [
				{
					capability_id: "runtime.framework_controls",
					status: "enabled",
					phase: "phase1",
					handler_count: 3,
					tool_ids: [
						"tool:ai_node.complete",
						"tool:ai_node.fail",
						"tool:user.input_request",
					],
				},
				{
					capability_id: "runtime.mcp.configured",
					status: "unavailable",
					reason: "No MCP servers are configured for this test runtime.",
					phase: "phase2",
					handler_count: 0,
					tool_ids: [],
				},
			],
		});
		expect(build.handlers.map((handler) => handler.spec.tool_id)).toEqual(
			build.manifest.tool_ids,
		);
	});

	it("fails closed when two capabilities claim the same tool id", () => {
		expect(() =>
			createToolRuntimeManifest({
				capabilities: [
					{ capability_id: "runtime.first", handlers: [echoHandler()] },
					{ capability_id: "runtime.second", handlers: [echoHandler()] },
				],
			}),
		).toThrow(
			"Tool tool:fake.echo is registered by both runtime.first and runtime.second.",
		);
	});

	it("rejects duplicate capability ids", () => {
		expect(() =>
			createToolRuntimeManifest({
				capabilities: [
					{ capability_id: "runtime.same" },
					{ capability_id: "runtime.same" },
				],
			}),
		).toThrow("Duplicate tool runtime capability runtime.same.");
	});

	it("rejects disabled or unavailable capabilities that still provide executable handlers", () => {
		expect(() =>
			createToolRuntimeManifest({
				capabilities: [
					{
						capability_id: "runtime.disabled",
						status: "disabled",
						handlers: [echoHandler()],
					},
				],
			}),
		).toThrow(
			"Tool runtime capability runtime.disabled is disabled but supplied handlers.",
		);
		expect(() =>
			createToolRuntimeManifest({
				capabilities: [
					{
						capability_id: "runtime.unavailable",
						status: "unavailable",
						handlers: [echoHandler()],
					},
				],
			}),
		).toThrow(
			"Tool runtime capability runtime.unavailable is unavailable but supplied handlers.",
		);
	});

	it("rejects enabled capabilities without executable handlers", () => {
		expect(() =>
			createToolRuntimeManifest({
				capabilities: [
					{
						capability_id: "runtime.empty_enabled",
						status: "enabled",
					},
				],
			}),
		).toThrow(
			"Tool runtime capability runtime.empty_enabled is enabled but supplied no handlers.",
		);
	});

	it("uses normalized ToolSpec metadata to infer phase and supports explicit overrides", () => {
		const build = createToolRuntimeManifest({
			capabilities: [
				{ capability_id: "runtime.fake", handlers: [echoHandler()] },
				{
					capability_id: "runtime.real_shell",
					handlers: createForegroundRealShellToolHandlers(),
				},
				{
					capability_id: "runtime.explicit_phase",
					phase: "phase2",
				},
			],
		});

		expect(build.manifest.capabilities).toEqual([
			expect.objectContaining({
				capability_id: "runtime.fake",
				phase: "phase1",
			}),
			expect.objectContaining({
				capability_id: "runtime.real_shell",
				phase: "phase2",
			}),
			expect.objectContaining({
				capability_id: "runtime.explicit_phase",
				phase: "phase2",
			}),
		]);
		expect(
			createToolRegistry(build.handlers)
				.listSpecs()
				.map((spec) => spec.tool_id),
		).toEqual(["tool:fake.echo", "tool:shell.exec"]);
	});

	it("carries runtime capability attribution into ToolInvocation started evidence", async () => {
		const build = createToolRuntimeManifest({
			capabilities: [
				{
					capability_id: "runtime.fake",
					phase: "phase1",
					handlers: [echoHandler()],
				},
			],
		});
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(build.handlers, {
				runtime_capability_id_by_tool_id:
					build.manifest.runtime_capability_id_by_tool_id,
			}),
			persistence,
		});

		await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "capability evidence" },
			surface: "ai_node_tool_call",
			provenance: { actor_id: "actor_captain" },
		});

		expect(persistence.events[0]).toMatchObject({
			event_type: "tools.tool_invocation.started",
			payload: {
				tool_id: "tool:fake.echo",
				runtime_capability_id: "runtime.fake",
			},
		});
	});
});


describe("model-correctable atomic spawn admission", () => {
	it.each([
		"background_not_allowed_in_graph",
		"background_not_allowed_for_nimbling",
		"background_not_allowed_for_ordinary_agent",
		"background_not_allowed_during_flow",
		"agent_spawn_notify_unavailable",
		"teammate_reserved_by_flow",
		"teammate_not_bound_to_graph",
		"teammate_spawn_forbidden_in_graph",
		"agent_spawn_teammate_budget",
	])("returns %s to both calls and leaves the caller able to continue", async (code) => {
		const persistence = createInMemoryToolInvocationPersistence();
		let childrenStarted = 0;
		const spawn = echoHandler();
		spawn.spec = { ...spawn.spec, tool_id: "tool:agent.spawn" };
		spawn.execute = () => { childrenStarted += 1; return { ok: true, summary: "started" }; };
		const service = createToolInvocationService({
			registry: createToolRegistry([spawn, echoHandler()]),
			persistence,
			atomicModelToolCallBatchExecutor: async () => {
				throw Object.assign(new Error(`Original refusal: ${code}.`), {
					code, atomic_batch_admission_rejected: true,
				});
			},
		});
		const provenance = { session_id: "session", conversation_id: "conversation", turn_id: "turn", model_call_id: "model" };
		const calls = ["a", "b"].map((id) => ({
			tool_call: { tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { text: "work" } },
			surface: "captain_agent_tool_call" as const, provenance,
		}));
		const results = await service.invokeModelToolCallBatch(calls);
		expect(results.map(({ result }) => result.error)).toEqual([0, 1].map(() => ({
			code, message: `Original refusal: ${code}. No Agents started in this batch.`, retryable: false,
		})));
		expect(childrenStarted).toBe(0);
		expect(persistence.events.filter((event) => event.result?.error?.code === code)).toHaveLength(2);
		const next = await service.invokeModelToolCall({
			tool_call: { tool_call_id: "next", tool_id: "tool:fake.echo", arguments_json: { text: "continue" } },
			surface: "captain_agent_tool_call", provenance,
		});
		expect(next.result.ok).toBe(true);
	});
});
