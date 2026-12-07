import { agentListedToolDenial } from "../../../../../tools/toolVisibility";
import { describe, expect, it } from "vitest";

import {
	createToolInvocationService,
	createToolRegistry,
	type ToolHandler,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

describe("AINode Graph tool admission", () => {
	it("durably denies Graph calls before their handler can mutate state", async () => {
		let handlerCalls = 0;
		const graphHandler: ToolHandler = {
			spec: {
				tool_id: "tool:graph.create",
				display_name: "Create Graph",
				description: "Create a product Graph revision.",
				input_schema: {
					type: "object",
					additionalProperties: false,
				},
				kind: "framework",
				spec_hash: "spec_graph_create_test",
				source: { component: "framework" },
			},
			execute() {
				handlerCalls += 1;
				return { ok: true, summary: "Graph mutation executed." };
			},
		};
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([graphHandler]),
			persistence,
		});

		const denied = await service.invokeModelToolCall({
			tool_call: {
				tool_call_id: "call_ai_node_graph_create",
				tool_id: "tool:graph.create",
				arguments_json: {},
			},
			surface: "ai_node_tool_call",
			provenance: {
				session_id: "session_test",
				conversation_id: "conversation_ai_node",
				turn_id: "turn_ai_node",
				graph_version_id: "graph_version_test",
				graph_node_id: "ai_node",
				model_call_id: "model_call_ai_node",
			},
			tool_invocation_id: "tool_invocation_ai_node_graph_create",
			operation_id: "operation_ai_node_graph_create",
		});

		expect(handlerCalls).toBe(0);
		expect(denied.result).toMatchObject({
			ok: false,
			error: {
				code: "graph_tools_captain_only",
				message: "Only Captain builds and runs graphs. Do the work with your own tools, or describe the graph change you need in your reply so Captain or the user can do it.",
				retryable: false,
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.denied",
		]);
		expect(persistence.events[0]).toMatchObject({
			tool_invocation_id: "tool_invocation_ai_node_graph_create",
			operation_id: "operation_ai_node_graph_create",
			payload: {
				tool_id: "tool:graph.create",
				invocation_surface: "ai_node_tool_call",
			},
		});
		expect(persistence.events[1]).toMatchObject({
			payload: {
				operation_status: "finished",
				outcome: "denied",
			},
			result: {
				ok: false,
				error: { code: "graph_tools_captain_only" },
			},
		});

		const captainResult = await service.invokeModelToolCall({
			tool_call: {
				tool_call_id: "call_captain_graph_create",
				tool_id: "tool:graph.create",
				arguments_json: {},
			},
			surface: "captain_agent_tool_call",
			provenance: {
				session_id: "session_test",
				conversation_id: "conversation_captain",
				turn_id: "turn_captain",
				model_call_id: "model_call_captain",
			},
			tool_invocation_id: "tool_invocation_captain_graph_create",
			operation_id: "operation_captain_graph_create",
		});

		expect(handlerCalls).toBe(1);
		expect(captainResult.result).toEqual({
			ok: true,
			summary: "Graph mutation executed.",
		});
	});
});


describe("role refusals precede tool-list denials", () => {
	it.each(["ordinary", "nimbling", "teammate"])("explains %s's fixed boundaries for one call and a batch", (kind) => {
		for (const batch of [false, true]) {
			expect(agentListedToolDenial("tool:graph.run", kind, [], undefined, batch)).toEqual({
				code: "graph_tools_captain_only", retryable: false,
				message: "Only Captain builds and runs graphs. Do the work with your own tools, or describe the graph change you need in your reply so Captain or the user can do it.",
			});
			expect(agentListedToolDenial("tool:teammate.list", kind, [], undefined, batch)).toEqual({
				code: "teammate_tool_forbidden", retryable: false,
				message: "Only Captain can list, create or change Teammates. If a Teammate needs to change, say so in your reply so Captain or the user can do it.",
			});
			if (kind === "nimbling") expect(agentListedToolDenial("tool:agent.spawn", kind, [], undefined, batch)).toEqual({
				code: "agent_spawn_nimbling_parent_denied", retryable: false,
				message: "A Nimbling cannot hand work to other Agents: it does its one task itself. Do this part with your own tools, or say in your result what is left for whoever started you.",
			});
		}
	});
});
