import { describe, expect, it } from "vitest";
import { createToolInvocationService, createToolRegistry, type ToolHandler } from "../../../../../tools";
import { agentListedToolDenial, taskToolDenial } from "../../../../../tools/toolVisibility";
import { createCaptainEffectivePolicy, buildCaptainToolRequestSet } from "../../../../../server/captain/captainToolSet";
import { invokeCaptainModelToolCall, invokeCaptainModelToolCalls } from "../../../../../server/captain/captainToolBatch";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

const listed = ["tool:file.read"];
const message = "Tool tool:file.reed is not one of your tools (did you mean tool:file.read?). Call only the tools listed in this request.";
function handler(toolId: string): ToolHandler {
	return { spec: { tool_id: toolId, display_name: toolId, description: "A registered tool, not necessarily supplied to the model.", kind: "file", input_schema: { type: "object" }, source: { component: "tools", ref: toolId } }, execute() { throw new Error("A refused handler must not run"); } };
}
function fixture() {
	const persistence = createInMemoryToolInvocationPersistence();
	const service = createToolInvocationService({ registry: createToolRegistry([handler("tool:file.read"), handler("tool:file.write"), handler("tool:agent.spawn")]), persistence });
	const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-do-not-show", tools: { toolIds: { allow: listed } } });
	const fileSystem = { defaultCwd: "/task52" };
	const toolSet = buildCaptainToolRequestSet({ service, effectivePolicy, fileSystem });
	return { service, persistence, effectivePolicy, fileSystem, toolSet, sessionId: "session", actorId: "actor_captain", conversationId: "conversation", turnId: "turn", modelCallId: "model" };
}

describe("request-local tool visibility refusals", () => {
	it.each(["ordinary", "nimbling", "teammate"])("uses the same complete result for %s, including a whole-batch refusal", kind => {
		for (const batch of [false, true]) expect(agentListedToolDenial("tool:file.reed", kind, listed, undefined, batch)).toEqual({ code: "tool_not_visible", retryable: false, message: `${batch ? "No tool handlers ran. " : ""}${message}` });
	});
	it("Captain refuses a registered but unlisted tool using only the actual request list", async () => {
		const f = fixture();
		expect(f.toolSet.modelTools.map(tool => tool.id)).toEqual(listed);
		const result = await invokeCaptainModelToolCall({ ...f, toolCall: { tool_call_id: "hidden", tool_id: "tool:file.write", arguments_json: {} } });
		expect(result.result.error).toEqual({ code: "tool_not_visible", retryable: false, message: "Tool tool:file.write is not one of your tools (did you mean tool:file.read?). Call only the tools listed in this request." });
	});
	it("Captain's atomic spawn refusal locks the same batch prefix and request-local candidates", async () => {
		const f = fixture();
		const results = await invokeCaptainModelToolCalls({ ...f, toolCalls: ["one", "two"].map(id => ({ tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: {} })), async beforeNextOrdinaryToolCall() {} });
		expect(results).toHaveLength(2);
		for (const result of results) expect(result.result.error).toEqual({ code: "tool_not_visible", retryable: false, message: "No tool handlers ran. Tool tool:agent.spawn is not one of your tools (did you mean tool:file.read?). Call only the tools listed in this request." });
	});
	it.each(["captain_agent_tool_call", "agent_tool_call", "ai_node_tool_call"] as const)("tool_not_found on %s never suggests a registry-only name", async surface => {
		const f = fixture();
		const result = await f.service.invokeModelToolCall({ tool_call: { tool_call_id: "missing", tool_id: "tool:file.writ", arguments_json: {} }, surface, provenance: {}, visible_tool_ids: listed });
		expect(result.result.error).toEqual({ code: "tool_not_found", retryable: false, message: "No tool handler registered for tool:file.writ (did you mean tool:file.read?). Call only the tools supplied in this request, by their exact ids." });
	});
	it("a service call without a supplied list has no suggestion, even when the registry has a close tool", async () => {
		const f = fixture();
		const result = await f.service.execute({ tool_id: "tool:file.writ", input: {}, surface: "test", provenance: {} });
		expect(result.result.error).toEqual({ code: "tool_not_found", retryable: false, message: "No tool handler registered for tool:file.writ. Call only the tools supplied in this request, by their exact ids." });
	});
});


it("a listed tool without a known delegator explains the conversation settings", () => {
 const message = "Tool tool:blocked is in your tool list, but this conversation's current settings do not allow it. Use the tools allowed here, or tell the user what you could not do.";
 expect(taskToolDenial("tool:blocked", undefined)).toEqual({ code: "tool_not_allowed_in_task", retryable: false, message });
 expect(taskToolDenial("tool:blocked", undefined, true)).toEqual({ code: "tool_not_allowed_in_task", retryable: false, message: `No tool handlers ran. ${message}` });
});
