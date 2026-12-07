import { describe, expect, it } from "vitest";

import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import {
	FIXED_AI_NODE_CONTEXT_LAYER_ORDER,
	buildStaticAINodeModelRequest,
} from "../../../../../modelContext";

describe("llm-context result handoff context", () => {
	it("renders child results as native tool results after earlier Turns", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent_parent",
			now: () => "2026-05-18T08:01:00.000Z",
		}).effectivePolicy;

		const result = buildStaticAINodeModelRequest({
			model: { provider_id: "fake", model_id: "deterministic" },
			requestProvenance: {
				session_id: "session_1",
				conversation_id: "conversation_parent",
				turn_id: "turn_parent",
				flow_run_id: "flow_run_1",
				node_run_id: "node_run_parent",
				graph_version_id: "graph_version_1",
				graph_node_id: "agent_parent",
				actor_id: "actor_parent",
			},
			baseInstructions: "Base protocol.",
			actorDefinition: { actorKind: "ordinary_agent", text: "Parent." },
			sessionProjectContext: "Project context.",
			visit: { graphNodeId: "agent" },
			nodeTasks: { title: "Node tasks", text: "Use the child result." },
			toolResultFollowups: [{
				resultItemId: "item_child_result", toolInvocationId: "tool_invocation_spawn", toolCallId: "call_spawn",
				toolId: "tool:agent.spawn", ok: true, modelText: "Child completed the implementation.",
			}],
			owningActorHistory: [
				{
					turnId: "turn_prior",
					role: "assistant",
					text: "Prior parent context.",
				},
			],
			abilities: {
				effectivePolicy: policy,
				nodeKind: "AINode",
				actorKind: "ordinary_agent",
				toolCatalog: { specs: [] },
			},
			output: {},
		});

		expect([...new Set(result.request.input.map((item) => item.layer))]).toEqual(FIXED_AI_NODE_CONTEXT_LAYER_ORDER);
		const handoff = result.request.input.find((item) => item.tool_result?.toolCallId === "call_spawn")!;
		expect(handoff).toMatchObject({ kind: "tool_result", layer: "owning_actor_history", provenance: { ref: "item_child_result" } });
		expect(handoff.tool_result).toMatchObject({ toolId: "tool:agent.spawn", ok: true });
		expect(handoff.text).toContain("Child completed the implementation.");
		// The earlier Turn stays in the cached prefix, ahead of this visit's handoff.
		expect(result.request.input[4]).toMatchObject({ layer: "owning_actor_history", role_hint: "assistant", text: "Prior parent context." });
		expect(
			handoff.text.indexOf("Child completed"),
		).toBeGreaterThan(-1);
		expect(
			(result.request as Record<string, unknown>).messages,
		).toBeUndefined();
	});
});
