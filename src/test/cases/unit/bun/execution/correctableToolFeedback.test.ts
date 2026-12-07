import { afterEach, describe, expect, it } from "vitest";
import { createAINodeExecutionServices, readToolResultFollowups } from "../../../../../execution";
import { type AdapterStreamInput, type ModelStreamEvent, type ModelToolCall } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type { RequestedAbilityPolicy } from "../../../../../core";
import type { ToolHandler } from "../../../../../tools";
import { readToolInvocations } from "../../../../support/harnesses/flowReaders";
import { createGraphWithSnapshot, ensureCaptainActorConversation } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { at, freshDb, cleanupFlowRuntimeFixtures, assertIntegrity } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

afterEach(cleanupFlowRuntimeFixtures);

class CorrectionAdapter extends FakeProviderAdapter {
	readonly requests: AdapterStreamInput["request"][] = [];
	constructor(readonly rounds: readonly (readonly ModelToolCall[] | string)[]) { super(); }
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const round = this.rounds[this.requests.length];
		this.requests.push(input.request);
		if (round === undefined) throw new Error("Correction test script exhausted.");
		if (typeof round === "string") {
			yield { kind: "text_delta", text: round };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		} else {
			for (const call of round) yield { kind: "tool_call_completed", tool_call: call };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [...round] } };
		}
	}
}

const complete = (id: string, text: string | number): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:ai_node.complete", arguments_json: { text: text } });
const spawn = (id: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt: "Complete the delegated task.", target: { kind: "new" } } });

async function fixture(id: string, adapter: CorrectionAdapter, options: Pick<Parameters<typeof createAINodeExecutionServices>[0], "extraHandlers" | "runtimeLimits"> & { abilityRequest?: RequestedAbilityPolicy } = {}) {
	id = id.replaceAll(" ", "_");
	const db = await freshDb(`correctable_${id}`);
	ensureCaptainActorConversation(db, { actor_id: "captain", conversation_id: "captain_conversation", title: "Captain", created_at: at(0) });
	const graph = createGraphFixtureBuilder().start("start").aiNode("work", { initial_prompt: "Complete the assigned task.", context_mode: "fresh" })
		.end("end").edge("a", "start", "work").edge("b", "work", "end").build();
	if (options.abilityRequest) Object.assign(graph.nodes.find(node => node.graph_node_id === "work")!, { ability_request: options.abilityRequest });
	createGraphWithSnapshot(db, { graph_id: "g", graph_snapshot_id: "v", graph_json: graphSnapshotDocument(graph) });
	const clock = createDeterministicClock({ now: at(100), step_ms: 1 });
	const services = createAINodeExecutionServices({ db, ids: createDeterministicIdSource(`correctable-${id}`), now: () => clock.tick(), adapter, model: { provider_id: adapter.id, model_id: "correction" }, extraHandlers: options.extraHandlers, runtimeLimits: options.runtimeLimits });
	const run = await services.flowRunService.startGraphVersionRun({ graphId: "g", graphVersionId: "v", clientCommandId: "start", requestedBy: { actorId: "captain" } });
	return { db, services, run };
}

const allowedProbe = "tool:batch_probe.allowed";
const blockedProbe = "tool:batch_probe.blocked";
const nodeAbilities: RequestedAbilityPolicy = { id: "batch_probe", profile: "custom", tools: { toolIds: { deny: [blockedProbe] } }, web: { fetch: "deny" } };
const probeCall = (id: string, toolId = allowedProbe): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: { tag: id } });
const denialCases = [
	{ name: "node ability", toolId: blockedProbe, code: "tool_not_allowed_in_node", last: true },
	{ name: "invisible typo", toolId: "tool:batch_probe.alowed", code: "tool_not_visible", last: false },
	{ name: "invisible web", toolId: "tool:web.fetch", code: "tool_not_visible", last: false },
	{ name: "role", toolId: "tool:graph.run", code: "graph_tools_captain_only", last: true },
] as const;

function probeHandlers(executed: string[]): ToolHandler[] {
	return [allowedProbe, blockedProbe].map((toolId): ToolHandler => ({
		spec: { tool_id: toolId, display_name: toolId, description: "Record a batch probe execution.", manual: "Record the supplied tag.", spec_version: 1, namespace: "batch_probe", phase: "phase2", kind: "builtin", mutating: true,
			input_schema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"], additionalProperties: false }, source: { component: "tools", ref: toolId } },
		execute(input) { const tag = (input as { tag: string }).tag; executed.push(tag); return { ok: true, summary: `Executed ${tag}.`, modelText: `Executed ${tag}.`, structured: { tag } }; },
	}));
}

describe("correctable model tool errors in the real AINode runtime", () => {
	it.each(denialCases)("rejects only the $name call and returns ordered durable results in the same Turn", async ({ name, toolId, code, last }) => {
		const calls = [probeCall("first"), probeCall("refused", toolId), ...(last ? [probeCall("last")] : [])];
		const executed: string[] = [];
		const adapter = new CorrectionAdapter([calls, [complete("done", "Batch corrected.")]]);
		const { db, services, run } = await fixture(`per_call_${name}`, adapter, { extraHandlers: probeHandlers(executed), abilityRequest: nodeAbilities });
		try {
			expect((await services.flowRuntimeService.kick({ flowRunId: run.flowRunId })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
			const [initial, next] = adapter.requests;
			expect(initial!.tools!.map(tool => tool.id)).toEqual(expect.arrayContaining([allowedProbe, blockedProbe]));
			expect(executed).toEqual(last ? ["first", "last"] : ["first"]);
			expect(next!.provenance.turn_id).toBe(initial!.provenance.turn_id);
			const results = next!.input.flatMap(item => item.tool_result ? [item.tool_result] : []);
			expect(results.map(result => [result.toolCallId, result.ok])).toEqual(calls.map(call => [call.tool_call_id, call.tool_call_id !== "refused"]));
			expect(JSON.parse(readToolInvocations(db, run.flowRunId)[1]!.error_json!).code).toBe(code);
			expect(results[1]!.modelText).not.toContain("No tool handlers ran.");
			if (toolId === "tool:batch_probe.alowed") expect(results[1]!.modelText).toContain(`did you mean ${allowedProbe}`);
			if (code === "tool_not_allowed_in_node") expect(results[1]!.modelText).toContain(`it may call only ${initial!.tools!.map(tool => tool.id).filter(id => id !== blockedProbe).sort().join(", ")}`);
			if (code === "graph_tools_captain_only") expect(results[1]!.modelText).toContain("Only Captain builds and runs graphs.");
			const durable = readToolResultFollowups(db, initial!.provenance.turn_id!).map(row => row.snapshot);
			expect(durable.slice(0, calls.length).map(result => [result.toolCallId, result.ok])).toEqual(results.map(result => [result.toolCallId, result.ok]));
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: calls.length + 1 });
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});

	it.each(denialCases.flatMap(denied => ["spawn", "completion", "questionnaire"].map(kind => ({ ...denied, kind }))))("gives $kind mixing priority over $name and runs no sibling", async ({ name, toolId, kind }) => {
		const special: ModelToolCall = kind === "spawn" ? spawn("special") : kind === "completion" ? complete("special", "Too soon.") : { tool_call_id: "special", tool_id: "tool:user.input_request", arguments_json: {} };
		const executed: string[] = [];
		const adapter = new CorrectionAdapter([[probeCall("first"), probeCall("refused", toolId), special], [complete("done", "Corrected separately.")]]);
		const { db, services, run } = await fixture(`mix_${kind}_${name}`, adapter, { extraHandlers: probeHandlers(executed), abilityRequest: nodeAbilities });
		try {
			expect((await services.flowRuntimeService.kick({ flowRunId: run.flowRunId })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
			expect(executed).toEqual([]);
			const results = adapter.requests[1]!.input.flatMap(item => item.tool_result ? [item.tool_result] : []);
			expect(results.map(result => [result.toolCallId, result.ok])).toEqual([["first", false], ["refused", false], ["special", false]]);
			for (const result of results) {
				expect(result.modelText).toContain(kind === "spawn" ? "agent_spawn_mixed_batch_invalid" : "ai_node_completion_mixed_batch_invalid");
				expect(result.modelText).toContain("No tool handlers ran.");
			}
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 0 });
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});

	it.each([3, 4])("counts successful and refused calls toward the same tool cap (%s)", async maxToolInvocationsPerTurn => {
		const executed: string[] = [];
		const adapter = new CorrectionAdapter([[probeCall("first"), probeCall("refused", blockedProbe), probeCall("last")], [complete("done", "Finished within budget.")]]);
		const { db, services, run } = await fixture(`count_${maxToolInvocationsPerTurn}`, adapter, { extraHandlers: probeHandlers(executed), abilityRequest: nodeAbilities, runtimeLimits: { maxToolInvocationsPerTurn } });
		try {
			expect((await services.flowRuntimeService.kick({ flowRunId: run.flowRunId })).result).toMatchObject({ kind: "terminal", status: maxToolInvocationsPerTurn === 3 ? "failed" : "succeeded" });
			expect(executed).toEqual(["first", "last"]);
			expect(adapter.requests[1]!.input.flatMap(item => item.tool_result ? [[item.tool_result.toolCallId, item.tool_result.ok]] : [])).toEqual([["first", true], ["refused", false], ["last", true]]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: maxToolInvocationsPerTurn });
			if (maxToolInvocationsPerTurn === 3) expect(JSON.stringify(db.sqlite.prepare("SELECT error_json FROM node_runs WHERE error_json IS NOT NULL").all())).toContain("AI_NODE_RUNTIME_LIMIT_EXCEEDED");
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});

	it("keeps rejected mixed and invisible calls plus malformed completion in the same Turn, then executes the correction once", async () => {
		const adapter = new CorrectionAdapter([
			[spawn("rejected_spawn"), complete("premature_complete", "Must not complete.")],
			[{ tool_call_id: "invisible", tool_id: "tool:graph.run", arguments_json: {} }],
			[complete("malformed", 4)],
			[spawn("corrected_spawn")],
			"Child finished.",
			[complete("done", "Finished after correction.")],
		]);
		const { db, services, run } = await fixture("chain", adapter);
		try {
			const result = await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
			expect(result.result, JSON.stringify(db.sqlite.prepare("SELECT error_json FROM node_runs WHERE error_json IS NOT NULL").all())).toMatchObject({ kind: "terminal", status: "succeeded" });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			const parentRequests = adapter.requests.filter(request => request.provenance?.node_run_id);
			expect(parentRequests).toHaveLength(5);
			const turnId = parentRequests[0]!.provenance!.turn_id!;
			expect(new Set(parentRequests.map(request => request.provenance?.turn_id))).toEqual(new Set([turnId]));
			const results = (i: number) => parentRequests[i]!.input.filter(item => item.tool_result).map(item => item.tool_result!);
			expect(results(1).map(item => [item.toolCallId, item.ok])).toEqual([["rejected_spawn", false], ["premature_complete", false]]);
			for (const result of results(1)) {
				expect(result.modelText).toContain("agent_spawn_mixed_batch_invalid");
				expect(result.modelText).toContain("No tool handlers ran. Send agent.spawn calls together in their own response; send other tools in a separate response.");
			}
			expect(results(2).at(-1)).toMatchObject({ toolCallId: "invisible", ok: false });
			expect(results(3).at(-1)).toMatchObject({ toolCallId: "malformed", ok: false });
			expect(results(4).at(-1)).toMatchObject({ toolCallId: "corrected_spawn", ok: true });
			const restored = readToolResultFollowups(db, turnId).map(row => row.snapshot);
			expect(restored.map(row => row.toolCallId)).toEqual(["rejected_spawn", "premature_complete", "invisible", "malformed", "corrected_spawn", "done"]);
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});

	it("fails after exactly three consecutive malformed completion arguments", async () => {
		const adapter = new CorrectionAdapter(Array.from({ length: 3 }, (_, i) => [complete(`bad_${i}`, 4)]));
		const { db, services, run } = await fixture("limit", adapter);
		try {
			await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(run.flowRunId)).toEqual({ status: "failed" });
			expect(JSON.stringify(db.sqlite.prepare("SELECT error_json FROM node_runs WHERE error_json IS NOT NULL").all())).toContain("AI_NODE_TOOL_ARGUMENTS_INVALID_REPEATED");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: 3 });
			expect(adapter.requests).toHaveLength(3);
			expect(adapter.requests[2]!.input.filter(item => item.tool_result)).toHaveLength(2);
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});

	it("preserves an intentional valid ai_node.fail as an immediate task failure", async () => {
		const adapter = new CorrectionAdapter([[{ tool_call_id: "fail", tool_id: "tool:ai_node.fail", arguments_json: { reason: "Cannot satisfy the required task." } }]]);
		const { db, services, run } = await fixture("intentional_fail", adapter);
		try {
			await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(run.flowRunId)).toEqual({ status: "failed" });
			expect(JSON.stringify(db.sqlite.prepare("SELECT error_json FROM node_runs WHERE error_json IS NOT NULL").all())).toContain("AI_NODE_FAIL_CALLED");
			expect(adapter.requests).toHaveLength(1);
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});
	it("locks the model-facing completion mixed-batch refusal and runs neither call", async () => {
		const adapter = new CorrectionAdapter([
			[complete("too-soon", "Not complete"), { tool_call_id: "not-fail", tool_id: "tool:ai_node.fail", arguments_json: { reason: "Not failed" } }],
			[complete("corrected", "Finished")],
		]);
		const { db, services, run } = await fixture("completion-mixed", adapter);
		try {
			expect((await services.flowRuntimeService.kick({ flowRunId: run.flowRunId })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
			const request = adapter.requests.filter(request => request.provenance.node_run_id)[1]!;
			const results = request.input.flatMap(item => item.tool_result ? [item.tool_result] : []);
			expect(results.map(result => result.toolCallId)).toEqual(["too-soon", "not-fail"]);
			for (const result of results) {
				expect(result.ok).toBe(false);
				expect(result.modelText).toContain("ai_node_completion_mixed_batch_invalid");
				expect(result.modelText).toContain("No tool handlers ran. Send one completion or input-request call in its own response, after any ordinary tools have returned.");
			}
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});

});
