import { describe, expect, it } from "vitest";

import type { JsonValue } from "../../../../../core";
import {
	createAgentSpawnToolHandlers,
	createTeammateToolHandlers,
	createIntrospectionToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { teammateCapabilities } from "../../../../support/harnesses/toolsHarness";

describe("tools invocation service: introspection teammate and agent tools", () => {
	it("resolves the current FlowRun selector from authenticated AINode provenance at the tool boundary", async () => {
		const calls: Array<{ domain: string; request: unknown }> = [];
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createIntrospectionToolHandlers((domain, request) => {
					calls.push({ domain, request });
					return { ok: true, summary: "Loaded current FlowRun evidence." };
				}),
			),
			persistence,
		});
		const queryInput = {
			view: "tools",
			filter: {
				flow_run: { type: "flow_run", scope: "current" },
				tool_id: "tool:file.read",
			},
		};
		const flowInput = { view: "summary", current: true };

		for (const [index, flowRunId] of [
			"flow_run_fresh_a",
			"flow_run_fresh_b",
		].entries()) {
			const query = await service.execute({
				tool_id: "tool:introspection.query",
				input: queryInput,
				surface: "ai_node_tool_call",
				tool_invocation_id: `tool_invocation_current_query_${index}`,
				operation_id: `operation_current_query_${index}`,
				provenance: { flow_run_id: flowRunId },
			});
			expect(query.result.ok).toBe(true);
			const flowRun = await service.execute({
				tool_id: "tool:introspection.flow",
				input: flowInput,
				surface: "ai_node_tool_call",
				tool_invocation_id: `tool_invocation_current_flow_${index}`,
				operation_id: `operation_current_flow_${index}`,
				provenance: { flow_run_id: flowRunId },
			});
			expect(flowRun.result.ok).toBe(true);
		}

		expect(calls).toEqual([
			{ domain: "query", request: { view: "tools", filter: { flow_run_id: "flow_run_fresh_a", tool_id: "tool:file.read" } } },
			{ domain: "flow", request: { view: "summary", flow_run_id: "flow_run_fresh_a" } },
			{ domain: "query", request: { view: "tools", filter: { flow_run_id: "flow_run_fresh_b", tool_id: "tool:file.read" } } },
			{ domain: "flow", request: { view: "summary", flow_run_id: "flow_run_fresh_b" } },
		]);
		// The recorded request keeps the symbolic selector the model wrote, not the resolved ID.
		expect(
			persistence.events
				.filter((event) => event.event_type === "tools.tool_invocation.started")
				.map((event) => event.request_identity?.input),
		).toEqual([queryInput, flowInput, queryInput, flowInput]);
	});

	it("rejects current FlowRun selectors outside an AINode or alongside an explicit FlowRun before reading", async () => {
		let calls = 0;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createIntrospectionToolHandlers(() => {
					calls += 1;
					return { ok: true, summary: "must not run" };
				}),
			),
			persistence,
		});
		const selector = { type: "flow_run", scope: "current" };
		const surfaces = [
			"captain_agent_tool_call",
			"tool_node",
			"shell_node",
			"framework",
			"test",
		] as const;
		const cases: Array<{
			surface: "ai_node_tool_call" | (typeof surfaces)[number];
			provenance: { flow_run_id?: string };
			tool_id: string;
			input: JsonValue;
		}> = [
			{ surface: "ai_node_tool_call", provenance: {}, tool_id: "tool:introspection.query", input: { view: "tools", filter: { flow_run: selector } } },
			{ surface: "ai_node_tool_call", provenance: {}, tool_id: "tool:introspection.flow", input: { view: "summary", current: true } },
			...surfaces.flatMap((surface) => [
				{ surface, provenance: { flow_run_id: "flow_run_current" }, tool_id: "tool:introspection.query", input: { view: "tools", filter: { flow_run: selector } } as JsonValue },
				{ surface, provenance: { flow_run_id: "flow_run_current" }, tool_id: "tool:introspection.flow", input: { view: "summary", current: true } as JsonValue },
			]),
			...[null, [], { scope: "current" }, { type: "future", scope: "current" }, { type: "flow_run" }, { type: "flow_run", scope: "last_started" }, { ...selector, extra: true }].map((invalid) => ({
				surface: "ai_node_tool_call" as const,
				provenance: { flow_run_id: "flow_run_current" },
				tool_id: "tool:introspection.query",
				input: { view: "tools", filter: { flow_run: invalid } } as JsonValue,
			})),
			{ surface: "ai_node_tool_call", provenance: { flow_run_id: "flow_run_current" }, tool_id: "tool:introspection.query", input: { view: "tools", filter: { flow_run: selector, flow_run_id: "flow_run_explicit" } } },
			{ surface: "ai_node_tool_call", provenance: { flow_run_id: "flow_run_current" }, tool_id: "tool:introspection.flow", input: { view: "summary", current: true, flow_run_id: "flow_run_explicit" } },
		];

		const codes: Array<string | undefined> = [];
		for (const [index, candidate] of cases.entries()) {
			const execution = await service.execute({
				tool_id: candidate.tool_id,
				input: candidate.input,
				surface: candidate.surface,
				tool_invocation_id: `tool_invocation_current_flow_invalid_${index}`,
				operation_id: `operation_current_flow_invalid_${index}`,
				provenance: candidate.provenance,
			});
			expect(execution.result.ok, `case ${index}`).toBe(false);
			codes.push(execution.result.error?.code);
		}
		// Malformed selector shapes fail the registered schema; the rest fail the handler's own validation.
		expect(codes).toEqual([
			...Array.from({ length: 12 }, () => "introspection_input_invalid"),
			...Array.from({ length: 6 }, () => "tool_input_schema_invalid"),
			...Array.from({ length: 3 }, () => "introspection_input_invalid"),
		]);
		expect(calls).toBe(0);
		expect(
			persistence.events.filter(
				(event) => event.event_type === "tools.tool_invocation.completed",
			),
		).toHaveLength(0);
	});

	it("runs Captain-authorized teammate registry tools through injected capabilities", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createTeammateToolHandlers({
					...teammateCapabilities(),
					assertCaptainActor() {
						return { allowed: true };
					},
					list(input) {
						const teammates: JsonValue[] = [
							{
								id: "developer",
								name: "Developer",
								definitionHash: "hash_developer",
								prompt: "full-teammate-prompt-sentinel",
								description: "  Code\n  review\t" + "x".repeat(200),
								tags: [" review ", "", "  ", null, 5, "tests"],
							},
							{ id: "empty", description: "   ", tags: [""] },
							{ id: "missing" },
						];
						return {
							ok: true,
							summary: "Loaded 3 Teammate definitions.",
							structured: {
								kind: "teammate.list",
								...(input.project_root
									? { project_root: input.project_root }
									: {}),
								teammates,
							},
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:teammate.list",
			input: { project_root: "/workspace" },
			surface: "test",
			tool_invocation_id: "tool_invocation_teammate_list",
			operation_id: "operation_teammate_list",
			provenance: { actor_id: "actor_captain" },
		});

		expect(result.result.ok).toBe(true);
		expect(result.result.structured).toStrictEqual({
			kind: "teammate.list",
			total_count: 3,
			truncated: false,
			teammates: [
				{
					teammate_id: "developer",
					name: "Developer",
					status: "active",
					description: "Code review " + "x".repeat(187) + "…",
					tags: ["review", "tests"],
				},
				{ teammate_id: "empty", name: "empty", status: "active" },
				{ teammate_id: "missing", name: "missing", status: "active" },
			],
		});
		expect(result.result.structured).not.toHaveProperty("snapshot_event_seq");
		expect(JSON.stringify(result.result)).not.toContain(
			"full-teammate-prompt-sentinel",
		);
		expect(JSON.stringify(result.result)).not.toContain("hash_developer");
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			payload: {
				tool_kind: "teammate",
				tool_id: "tool:teammate.list",
			},
		});
	});

	it("blocks teammate tools when Captain-only authority rejects the actor", async () => {
		let called = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createTeammateToolHandlers({
					...teammateCapabilities(),
					assertCaptainActor() {
						return {
							allowed: false,
							code: "teammate_tool_forbidden",
							message: "Teammate tools require Captain Agent authority.",
							structured: { actor_id: "actor_child" },
						};
					},
					list() {
						called = true;
						throw new Error("list should not be called");
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:teammate.list",
			input: {},
			surface: "test",
			tool_invocation_id: "tool_invocation_teammate_forbidden",
			operation_id: "operation_teammate_forbidden",
			provenance: { actor_id: "actor_child" },
		});

		expect(called).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "teammate_tool_forbidden" },
			structured: { actor_id: "actor_child" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("rejects schema-invalid character tool input without calling authority", async () => {
		let authorityCalled = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createTeammateToolHandlers({
					...teammateCapabilities(),
					assertCaptainActor() {
						authorityCalled = true;
						return { allowed: true };
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:teammate.create",
			input: { id: 3, name: "Bad", description: "Bad", prompt: "Bad" },
			surface: "test",
			tool_invocation_id: "tool_invocation_teammate_invalid",
			operation_id: "operation_teammate_invalid",
			provenance: { actor_id: "actor_captain" },
		});

		expect(authorityCalled).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_schema_invalid" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});

	it("runs agent spawn through injected capabilities without detached execution", async () => {
		let authorityInput: unknown;
		let spawnInput: unknown;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createAgentSpawnToolHandlers({
					assertAgentSpawnAuthority(input) {
						authorityInput = input;
						return { allowed: true };
					},
					spawnAgent(input, context) {
						spawnInput = input;
						return {
							ok: true,
							summary: "Spawned ordinary agent actor_child.",
							structured: {
								kind: "agent.spawned",
								child_actor_id: "actor_child",
								child_conversation_id: "conversation_child",
								spawn_input_message_id: "message_spawn_input",
								parent_actor_id: context.provenance.actor_id ?? null,
							},
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:agent.spawn",
			input: {
				prompt: "  verify the focused test  ",
				requested_ability_policy: {
					id: "policy_child",
					tools: { mutating: "deny" },
				},
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_agent_spawn",
			operation_id: "operation_agent_spawn",
			provenance: {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: "turn_captain",
			},
		});

		expect(authorityInput).toMatchObject({
			prompt: "verify the focused test",
			requested_ability_policy: {
				id: "policy_child",
				tools: { mutating: "deny" },
			},
		});
		expect(spawnInput).toEqual(authorityInput);
		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				kind: "agent.spawned",
				child_actor_id: "actor_child",
				child_conversation_id: "conversation_child",
				spawn_input_message_id: "message_spawn_input",
				parent_actor_id: "actor_captain",
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			payload: {
				tool_kind: "agent",
				tool_id: "tool:agent.spawn",
			},
		});
	});

	it("blocks agent spawn when actor authority rejects the caller", async () => {
		let spawnCalled = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createAgentSpawnToolHandlers({
					assertAgentSpawnAuthority() {
						return {
							allowed: false,
							code: "agent_spawn_forbidden",
							message: "Nimbling agents cannot spawn child agents.",
							structured: { actor_id: "actor_nimbling" },
						};
					},
					spawnAgent() {
						spawnCalled = true;
						throw new Error("spawn should not be called");
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:agent.spawn",
			input: { prompt: "try spawning" },
			surface: "test",
			tool_invocation_id: "tool_invocation_agent_forbidden",
			operation_id: "operation_agent_forbidden",
			provenance: { actor_id: "actor_nimbling" },
		});

		expect(spawnCalled).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "agent_spawn_forbidden" },
			structured: { actor_id: "actor_nimbling" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("rejects schema-invalid agent spawn input before authority", async () => {
		let authorityCalled = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createAgentSpawnToolHandlers({
					assertAgentSpawnAuthority() {
						authorityCalled = true;
						return { allowed: true };
					},
					spawnAgent() {
						throw new Error("spawn should not be called");
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:agent.spawn",
			input: { prompt: 7 },
			surface: "test",
			tool_invocation_id: "tool_invocation_agent_invalid",
			operation_id: "operation_agent_invalid",
			provenance: { actor_id: "actor_captain" },
		});

		expect(authorityCalled).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_schema_invalid" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});
});
