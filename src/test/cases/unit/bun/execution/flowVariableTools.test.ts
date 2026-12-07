import type { ModelToolCall } from "../../../../../model";
import { renderWholeToolResultFollowup, toolResultProviderBytes } from "../../../../../modelContext/toolResultProjection";
import { describe, expect, it } from "vitest";
import { FLOW_VARIABLE_MAX_JSON_BYTES, flowVariableJsonBytes, flowVariableValueSizeViolation } from "../../../../../core";
import { buildPolicyFilteredAbilityLayer, renderToolResultFollowups } from "../../../../../modelContext";
import { compileGraph } from "../../../../../graph";
import { FLOW_VARIABLES_LIST_TOOL_SPEC, FLOW_VARIABLES_GET_TOOL_SPEC, type ToolExecutionContext } from "../../../../../tools";
import { createFlowRunVariableToolHandlers } from "../../../../../execution";
import { createGraphFixtureBuilder } from "../../../../support";
import { turnInput } from "../../../../support/harnesses/conversationsHarness";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";

const policy = turnInput().context.effectivePolicy;
const variableTools = [FLOW_VARIABLES_LIST_TOOL_SPEC, FLOW_VARIABLES_GET_TOOL_SPEC];
function graph() {
	return createGraphFixtureBuilder({ contract: { variables: [{ name: "unset", type: "json" }, { name: "nil", type: "json", initial: null }] } })
		.start("start").aiNode("reader", { context_mode: "fresh", initial_prompt: "Read variables" }).end("end")
		.edge("start_reader", "start", "reader").edge("reader_end", "reader", "end").build();
}

describe("Flow variable tools", () => {
	it.each(["flow", "captain", "spawned", "direct", "missing_turn", "missing_node", "missing_flow"] as const)("limits model visibility for %s", (mode) => {
		const layer = buildPolicyFilteredAbilityLayer({ effectivePolicy: policy,
			actorKind: mode === "captain" ? "captain_agent" : "ordinary_agent",
			nodeKind: mode === "spawned" || mode === "direct" ? "ToolNode" : "AINode",
			...(mode !== "missing_turn" ? { turnId: "turn" } : {}),
			...(mode !== "missing_node" ? { nodeRunId: "node" } : {}),
			...(mode !== "missing_flow" ? { flowRunId: "flow" } : {}),
			toolCatalog: { specs: variableTools.map((spec) => ({ id: spec.tool_id, kind: spec.kind, description: spec.description, input_schema: spec.input_schema })) },
		});
		expect(layer.tools.filter((tool) => tool.id.startsWith("tool:flow.variables.")).map((tool) => tool.id).sort())
			.toEqual(mode === "flow" ? variableTools.map((spec) => spec.tool_id).sort() : []);
	});
	it("distinguishes unset from null through real tool calls and rejects mismatched ownership", async () => {
		const f = await redesignFixture(graph(), (ignoredRequest, ordinal): string | ModelToolCall => {
			if (ordinal === 1) return { tool_call_id: "list", tool_id: "tool:flow.variables.list", arguments_json: {} };
			if (ordinal <= 3) return { tool_call_id: `get_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: ordinal === 2 ? "unset" : "nil" } };
			return "read all";
		});
		await f.run();
		const results = f.adapter.requests.at(-1)?.input.flatMap((item) => item.tool_result ? [item.tool_result.structured] : []);
		expect(results, JSON.stringify(f.adapter.requests.at(-1)?.input.filter((item) => item.tool_result))).toContainEqual(expect.objectContaining({ kind: "flow.variables.get", name: "unset", is_set: false }));
		expect(results).toContainEqual(expect.objectContaining({ kind: "flow.variables.get", name: "nil", is_set: true, value: null }));
		const handler = createFlowRunVariableToolHandlers(f.db).find((entry) => entry.spec.tool_id === "tool:flow.variables.get");
		if (!handler) throw new Error("Missing get handler");
		const provenance = f.adapter.requests[0]?.provenance;
		for (const field of ["model_call_id", "turn_id", "node_run_id", "flow_run_id"] as const) {
			const context: ToolExecutionContext = { tool_invocation_id: "scope_check", operation_id: "scope_check", surface: "ai_node_tool_call", provenance: { ...provenance, [field]: "unrelated" } };
			expect(await handler.execute({ name: "nil" }, context)).toMatchObject({ ok: false, error: { code: "flow_variable_scope_denied", message: "Not run: Flow variables can be read only by a graph node's AI while that node runs. Use your own tools, or ask Captain or the user to pass the values you need." } });
		}
		await f.services.agentRuntime.stop();
	});
	it("applies a query to a large JSON variable and reports a broken query as a tool failure", async () => {
		const items = { a: { status: "done" }, b: { status: "open" }, c: { status: "open" } };
		const f = await redesignFixture(createGraphFixtureBuilder({ contract: { variables: [{ name: "ledger", type: "json", initial: { items } }] } })
			.start("start").aiNode("reader", { context_mode: "fresh", initial_prompt: "Read the open items" }).end("end")
			.edge("start_reader", "start", "reader").edge("reader_end", "reader", "end").build(), (ignoredRequest, ordinal): string | ModelToolCall => {
			if (ordinal === 1) return { tool_call_id: "open", tool_id: "tool:flow.variables.get", arguments_json: { name: "ledger", query: "v => Object.keys(v.items).filter(id => v.items[id].status === 'open')" } };
			if (ordinal === 2) return { tool_call_id: "broken", tool_id: "tool:flow.variables.get", arguments_json: { name: "ledger", query: "v => v.items.(" } };
			return "open items read";
		});
		await f.run();
		const results = f.adapter.requests.at(-1)?.input.flatMap((item) => item.tool_result ? [item.tool_result] : []) ?? [];
		expect(results.find((result) => result.toolCallId === "open")?.structured).toMatchObject({ name: "ledger", query: expect.any(String), value: ["b", "c"] });
		expect(results.find((result) => result.toolCallId === "broken")).toMatchObject({ ok: false, summary: expect.stringContaining("query failed on ledger") });
		await f.services.agentRuntime.stop();
	});
	it("sends a variable value whole while it fits the model's cap and shortens it with a next step when it does not", () => {
		const small = { start: "START", body: "x".repeat(1_000), end: "END" };
		const whole = renderToolResultFollowups([{ toolId: "tool:flow.variables.get", toolCallId: "get", ok: true,
			summary: "Variable value", structured: { name: "payload", is_set: true, value: small } }], 4096);
		expect(whole[0]?.tool_result?.structured).toEqual({ name: "payload", is_set: true, value: small });
		expect(JSON.stringify(whole[0])).toContain("END");
		// A value larger than this model's single-result cap is shortened (never a failed Turn) and the model is told how to read the rest.
		const large = { start: "START", body: "x".repeat(80_000), end: "END" };
		const shortened = renderToolResultFollowups([{ toolId: "tool:flow.variables.get", toolCallId: "get", ok: true,
			summary: "Variable value", structured: { name: "payload", is_set: true, value: large } }], 4096);
		const sentItem = shortened[0];
		const sent = sentItem?.tool_result;
		if (!sentItem || !sent) throw new Error("Missing projected variable result");
		// Measured as the provider receives it (the rendered segment for this non-native result), against a whole render as the negative control.
		const wholeLarge = renderWholeToolResultFollowup({ toolId: "tool:flow.variables.get", toolCallId: "get", ok: true, summary: "Variable value", structured: { name: "payload", is_set: true, value: large } });
		expect(toolResultProviderBytes(wholeLarge.followup, wholeLarge.segment)).toBeGreaterThan(80_000);
		expect(toolResultProviderBytes(sent as Parameters<typeof toolResultProviderBytes>[0], sentItem)).toBeLessThanOrEqual(4096);
		expect(toolResultProviderBytes(sent as Parameters<typeof toolResultProviderBytes>[0], sentItem)).toBeGreaterThan(1024);
		expect(JSON.stringify(sent)).not.toContain("x".repeat(80_000));
		expect((sent.structured as { model_projection?: { omitted?: boolean; reason?: string } }).model_projection).toMatchObject({ omitted: true, reason: expect.stringContaining('names:["payload"]') });
		expect(JSON.stringify(shortened[0])).toContain("introspection.flow");
	});
	it("uses JSON UTF-8 bytes at the 256 KiB boundary, including quotes and non-ASCII characters", () => {
		const exact = "x".repeat(FLOW_VARIABLE_MAX_JSON_BYTES - 2);
		expect(flowVariableJsonBytes(exact)).toBe(262144);
		expect(flowVariableValueSizeViolation(exact, "payload")).toBeUndefined();
		expect(flowVariableValueSizeViolation(`${exact}x`, "payload")).toContain("262145");
		expect(flowVariableJsonBytes("あ")).toBe(5);
	});
	it("rejects an oversized graph initial value before persisting a graph", async () => {
		const draft = graph();
		draft.contract.variables = [{ name: "payload", type: "string", initial: "x".repeat(262143) }];
		const result = await compileGraph({ draft, projectRoot: process.cwd(), actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true } });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "GRAPH_CONTRACT_INVALID", message: expect.stringContaining("256 KiB") }));
	});
	it("validates Run overrides against the bound snapshot and rejects oversized values without creating a Flow", async () => {
		const f = await redesignFixture(graph());
		await expect(f.services.flowRunService.startGraphVersionRun({ graphVersionId: "redesign_snapshot", clientCommandId: "oversized_override",
			requestedBy: { actorId: "actor_captain" }, initialVariables: { nil: "x".repeat(262143) } })).resolves.toMatchObject({ status: "rejected", rejection: { message: expect.stringContaining("flow_initial_variables_invalid") } });
		expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
		await f.services.agentRuntime.stop();
	});
	it("rejects an oversized TypeScript write without publishing the value or result", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder({ contract: { variables: [{ name: "payload", type: "string", initial: "original" }] } })
			.start("start").typeScriptNode("writer", { writes_variables: ["payload"], code: 'ctx.variables.set("payload", "x".repeat(262143)); return "must not publish";' })
			.end("end").edge("start_writer", "start", "writer").edge("writer_end", "writer", "end").build());
		const started = await f.start();
		expect((await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId })).terminalStatus).toBe("failed");
		const node = f.db.sqlite.prepare("SELECT status,error_json FROM node_runs WHERE graph_node_id='writer'").get() as { status: string; error_json: string };
		expect(node.status).toBe("failed");
		expect(node.error_json).toContain("FLOW_VARIABLE_VALUE_TOO_LARGE");
		expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results").get()).toEqual({ count: 0 });
		expect(JSON.stringify(f.db.sqlite.prepare("SELECT * FROM flow_variables").all())).toContain("original");
		await f.services.agentRuntime.stop();
	});
	it("applies a valid Run override at start and persists it on the command", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder({ contract: { variables: [{ name: "seed", type: "string", initial: "default" }] } })
			.start("start").typeScriptNode("reader", { reads_variables: ["seed"], code: 'return ctx.variables.get("seed") ?? "unset";' })
			.end("end").edge("start_reader", "start", "reader").edge("reader_end", "reader", "end").build());
		const started = await f.services.flowRunService.startGraphVersionRun({ graphVersionId: "redesign_snapshot", clientCommandId: "override",
			requestedBy: { actorId: "actor_captain" }, initialVariables: { seed: "from Run" } });
		expect((await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId })).terminalStatus).toBe("succeeded");
		expect(f.db.sqlite.prepare("SELECT text_body FROM node_results").all()).toEqual([{ text_body: "from Run" }]);
		expect(f.db.sqlite.prepare("SELECT initial_variables_json FROM commands WHERE client_command_id='override'").get()).toEqual({ initial_variables_json: '{"seed":"from Run"}' });
		await f.services.agentRuntime.stop();
	});

	it("applies Restart overrides in a distinct Run without changing the failed source", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder({ contract: { variables: [{ name: "seed", type: "string", initial: "fail" }] } })
			.start("start").typeScriptNode("reader", { reads_variables: ["seed"], code: 'const value = ctx.variables.get("seed"); if (value === "fail") throw new Error("authored first-run failure"); return value ?? "unset";' })
			.end("end").edge("start_reader", "start", "reader").edge("reader_end", "reader", "end").build());
		const source = await f.start();
		expect((await f.services.drainSchedulerUntilIdle({ flowRunId: source.flowRunId })).terminalStatus).toBe("failed");
		const sourceFacts = f.db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? ORDER BY node_run_id").all(source.flowRunId);
		const restart = await f.services.executionControlService.restartFlowRun({ flowRunId: source.flowRunId, clientCommandId: "restart_override",
			requestedBy: { actorId: "actor_captain" }, initialVariables: { seed: "from Restart" } });
		expect(restart.status).toBe("completed");
		const command = f.db.sqlite.prepare("SELECT initial_variables_json,applied_flow_run_id FROM commands WHERE command_id=?").get(restart.commandId) as { initial_variables_json: string; applied_flow_run_id: string };
		expect(command.initial_variables_json).toBe('{"seed":"from Restart"}');
		expect(command.applied_flow_run_id).not.toBe(source.flowRunId);
		expect((await f.services.drainSchedulerUntilIdle({ flowRunId: command.applied_flow_run_id })).terminalStatus).toBe("succeeded");
		expect(f.db.sqlite.prepare("SELECT result.text_body FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id WHERE node.flow_run_id=?").all(command.applied_flow_run_id)).toEqual([{ text_body: "from Restart" }]);
		expect(f.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(source.flowRunId)).toEqual({ status: "failed" });
		expect(f.db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? ORDER BY node_run_id").all(source.flowRunId)).toEqual(sourceFacts);
		await f.services.agentRuntime.stop();
	});

});


it("lists only readable declared variables when a node requests an unauthorized one", async () => {
	const f = await redesignFixture(graph(), () => "done");
	await f.run();
	const handler = createFlowRunVariableToolHandlers(f.db).find(entry => entry.spec.tool_id === "tool:flow.variables.get")!;
	const provenance = f.db.sqlite.prepare("SELECT call.model_call_id, turn.turn_id, node.node_run_id, node.flow_run_id FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id JOIN node_runs node ON node.node_run_id=turn.node_run_id LIMIT 1").get() as ToolExecutionContext["provenance"];
	const result = await handler.execute({ name: "nil" }, { tool_invocation_id: "denied_read", operation_id: "denied_read", surface: "ai_node_tool_call", provenance, effectivePolicy: { ...policy, variables: { read: { allow: ["unset"] } } } });
	expect(result).toMatchObject({ ok: false, error: { code: "variable_access_denied", message: "Not run: this node may not read variable nil. Readable here: unset." } });
	await f.services.agentRuntime.stop();
});
