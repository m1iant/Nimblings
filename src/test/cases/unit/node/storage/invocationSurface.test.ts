import { describe, expect, it } from "vitest";
import { classifyInvocationSurface, invocationSurfaceCaseSql } from "../../../../../storage/operations/invocationSurface";

const base = { fromModelCall: true, nodeKind: undefined, actorKind: undefined, isSpawnedAgent: false };

describe("invocation surface rule shared by the operation readers", () => {
	it("tells Captain, a Teammate outside a graph, a spawned Agent and an AINode apart", () => {
		expect(classifyInvocationSurface({ ...base, actorKind: "captain" })).toBe("captain_agent_tool_call");
		expect(classifyInvocationSurface({ ...base, actorKind: "teammate" })).toBe("agent_tool_call");
		expect(classifyInvocationSurface({ ...base, actorKind: "nimbling", isSpawnedAgent: true })).toBe("agent_tool_call");
		expect(classifyInvocationSurface({ ...base, actorKind: "teammate", nodeKind: "AINode" })).toBe("ai_node_tool_call");
		expect(classifyInvocationSurface({ ...base, actorKind: "ordinary" })).toBeUndefined();
	});

	it("names the surface of a call a graph node made itself", () => {
		const direct = { ...base, fromModelCall: false };
		expect(classifyInvocationSurface({ ...direct, nodeKind: "InputNode" })).toBe("framework");
		expect(classifyInvocationSurface({ ...direct, nodeKind: "ShellNode" })).toBe("shell_node");
		expect(classifyInvocationSurface({ ...direct, nodeKind: "ToolNode" })).toBe("tool_node");
		expect(classifyInvocationSurface(direct)).toBeUndefined();
	});

	it("builds the same rule as SQL", () => {
		const sql = invocationSurfaceCaseSql({ fromModelCall: "m", directNode: "d", nodeKind: "k", actorKind: "a", isSpawnedAgent: "s" });
		for (const value of ["ai_node_tool_call", "agent_tool_call", "captain_agent_tool_call", "framework", "shell_node", "tool_node"]) {
			expect(sql).toContain(`'${value}'`);
		}
		expect(sql).toContain("m AND a='teammate' THEN 'agent_tool_call'");
	});
});
