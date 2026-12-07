import { resolveNodeAbilityPolicy, type NodeAbilityPolicyResolver } from "../../../../../abilityPolicy";
import { createModelRequestGate } from "../../../../support/fixtures/server/modelRequestGate.support";
import { describe, expect, it, vi } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import { cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { executeCaptainFlowRun } from "../../../../../server/captain/captainFlowRun";
import { CAPTAIN_GRAPH_MODEL_TOOL_SPECS } from "../../../../../turnLoop";
import { FLOW_RUN_TOOL_DESCRIPTION } from "../../../../../prompts";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { listOrphanAsyncSources, readFlowRunTerminalDeliveriesSync, type SessionDbHandle } from "../../../../../storage";
import { hostFactsAfterStartup } from "../../../../support/fixtures/storage/orphanAsyncFacts";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../../../../../server/captain/captainFlowTerminalNotices";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// graph.run takes mode (foreground by default, or background). The Flows, Captain Turns
// and notices are real; only the model's answers are scripted against the request they answer.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly captainRequests: ModelRequest[] = [];
	constructor(private readonly respond: (index: number, request: ModelRequest) => Round | Promise<Round>) {}
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (input.request.provenance?.node_run_id) throw new Error("this graph has no AINode");
		const index = this.captainRequests.length;
		this.captainRequests.push(structuredClone(input.request));
		const round = await this.respond(index, input.request);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		const call = { tool_call_id: `captain_call_${index}`, tool_id: round.tool, arguments_json: round.args as never };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
	}
}

const plainGraph = () => createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: `return "ok";` }).end("end")
	.edge("s", "start", "work").edge("e", "work", "end").build();
const failingGraph = () => createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: `throw new Error("work broke");` }).end("end")
	.edge("s", "start", "work").edge("e", "work", "end").build();
const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Continue?" }).end("end")
	.edge("s", "start", "ask").edge("e", "ask", "end").build();

async function setup(program: Program, graphs: Record<string, ReturnType<typeof plainGraph>> = {}, existing?: SessionDbHandle, policyResolver?: NodeAbilityPolicyResolver) {
	const db = existing ?? await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2026-11-09T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "captain-graph-run-mode" };
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`graph-run-mode-${db.session.db_path}`), model, graphGeneratorModel: model,
		modelAdapters: [program], shellRuntime: "disabled", policyResolver,
	});
	for (const [version, draft] of Object.entries(graphs)) await persistCompiledGraph(db, version, draft);
	return { db, context };
}

function submit(context: AppServerContext, text: string, id = "graph_run_mode_user") {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

const run = (version: string, extra: Record<string, unknown> = {}): Round =>
	({ tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion(version), graph_version_id: version, ...extra } });
const requestText = (request: ModelRequest | undefined) => JSON.stringify(request?.input ?? "");
const countIn = (text: string, needle: string) => text.split(needle).length - 1;
const settle = (context: AppServerContext) => context.captainInteractionService!.waitForIdle!();
const waitRequests = (program: Program, count: number) => vi.waitFor(() => expect(program.captainRequests).toHaveLength(count), { timeout: testTime(5000), interval: 5 });
const flowRows = (db: SessionDbHandle) => db.sqlite.prepare("SELECT flow_run_id, status FROM flow_runs ORDER BY rowid").all() as Array<{ flow_run_id: string; status: string }>;
const terminalCommands = (db: SessionDbHandle) => db.sqlite.prepare(`SELECT client_command_id, status FROM commands
	WHERE command_type='captain.send_message' AND client_command_id LIKE 'captain_flow_terminal_%' ORDER BY queue_seq, rowid`).all() as Array<{ client_command_id: string; status: string }>;
const answerWaiting = async (context: AppServerContext, db: SessionDbHandle, id: string) => {
	const input = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
	await context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue", clientCommandId: id, requestedBy: { actorId: "actor_captain" } });
};
const lastToolResult = (db: SessionDbHandle, toolId: string) => {
	const row = db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE tool.tool_id=? ORDER BY tool.rowid DESC LIMIT 1`).get(toolId) as { json_body: string } | undefined;
	return row ? (JSON.parse(row.json_body) as { is_error?: boolean; payload: { structured?: Record<string, unknown> & { diagnostics?: Array<{ code: string; message: string }> }; model_text?: string; summary?: string } }) : undefined;
};

describe("graph.run mode: schema and description", () => {
	it("offers mode, says foreground is the default and background is not waited on", () => {
		const spec = CAPTAIN_GRAPH_MODEL_TOOL_SPECS.find((tool) => tool.id === "tool:graph.run")!;
		const properties = (spec.input_schema as { properties: Record<string, { type?: string; description?: string }> }).properties;
		expect(properties.mode?.type).toBe("string");
		expect(properties.mode?.description).toContain("foreground");
		expect(properties.mode?.description).toContain("background");
		expect(FLOW_RUN_TOOL_DESCRIPTION).toContain('mode "background"');
		expect(FLOW_RUN_TOOL_DESCRIPTION).toContain("foreground");
		expect(FLOW_RUN_TOOL_DESCRIPTION).toMatch(/default/i);
	});
});

describe("graph.run mode background returns at once", () => {
	it("starts the Flow, returns its flow_run_id as running, and the ended Flow reaches the idle Captain as one notice Turn", async () => {
		const program = new Program((index) => index === 0 ? run("wait_it", { mode: "background" }) : { text: "Started; I will wait for the notice." });
		const { db, context } = await setup(program, { wait_it: inputGraph() });
		expect((await submit(context, "Run it in the background.")).body).toMatchObject({ status: "completed" });
		await settle(context);
		const [flowRun, ...others] = flowRows(db);
		expect(others).toEqual([]);
		expect(["running", "waiting_input", "queued"]).toContain(flowRun!.status);
		expect(program.captainRequests).toHaveLength(2);
		const result = lastToolResult(db, "tool:graph.run")!;
		expect(result.payload.structured).toMatchObject({ execution_phase: "execution", flow_run_id: flowRun!.flow_run_id, status: expect.stringMatching(/running|waiting_input/), mode: "background" });
		const text = String(result.payload.model_text ?? "");
		expect(text).toContain("background");
		expect(text).toContain("not a new instruction");
		expect(text).not.toContain("graph.wait");
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun!.flow_run_id)).toEqual([]);
		await drainAppServerRuntime(context, flowRun!.flow_run_id);
		await answerWaiting(context, db, "answer_bg");
		expect(await drainAppServerRuntime(context, flowRun!.flow_run_id)).toBe("succeeded");
		await waitRequests(program, 3);
		await settle(context);
		expect(countIn(requestText(program.captainRequests[2]), "has ended: succeeded")).toBe(1);
		expect(terminalCommands(db)).toMatchObject([{ client_command_id: `captain_flow_terminal_${flowRun!.flow_run_id}_1`, status: "applied" }]);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun!.flow_run_id)).toMatchObject([{ channel: "notice_turn" }]);
	}, testTime(30_000));

	it("a failing background Flow is told once as a notice Turn with the failure", async () => {
		const program = new Program((index) => index === 0 ? run("bad", { mode: "background" }) : { text: "noted" });
		const { db, context } = await setup(program, { bad: failingGraph() });
		await submit(context, "Run it in the background.");
		const flowRun = flowRows(db)[0]!;
		await vi.waitFor(() => expect(flowRows(db)[0]!.status).toBe("failed"), { timeout: testTime(5000), interval: 10 });
		await waitRequests(program, 3);
		await settle(context);
		expect(program.captainRequests.map((request) => countIn(requestText(request), "has ended: failed")).reduce((a, b) => a + b, 0)).toBe(1);
		expect(requestText(program.captainRequests.at(-1))).toContain("work broke");
		expect(terminalCommands(db).length + readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id).length).toBeGreaterThanOrEqual(1);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toHaveLength(1);
	}, testTime(30_000));

	it("a cancelled background Flow is told once and says not to restart it", async () => {
		const program = new Program((index) => index === 0 ? run("wait_it", { mode: "background" }) : { text: "noted" });
		const { db, context } = await setup(program, { wait_it: inputGraph() });
		await submit(context, "Run it in the background.");
		await settle(context);
		const flowRun = flowRows(db)[0]!;
		await drainAppServerRuntime(context, flowRun.flow_run_id);
		await cancelFlowRunCommand(context, { flowRunId: flowRun.flow_run_id, clientCommandId: "stop_bg", requestedBy: { actorId: "user" } });
		await waitRequests(program, 3);
		await settle(context);
		expect(countIn(requestText(program.captainRequests[2]), "has ended: cancelled")).toBe(1);
		expect(requestText(program.captainRequests[2])).toContain("Do not restart or repair it unless the user asks");
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toHaveLength(1);
	}, testTime(30_000));

	it("a background Flow that ends while Captain's Turn is still running reaches that Turn, once, with no notice Turn", async () => {
		const held = createModelRequestGate();
		const program = new Program(async (index, request) => {
			if (index === 0) return run("run_it", { mode: "background" });
			if (index === 1) { await held.wait(request); return { tool: "tool:graph.list", args: {} }; }
			return { text: "I read the end." };
		});
		const { db, context } = await setup(program, { run_it: plainGraph() });
		const submitted = submit(context, "Run it in the background, then wait a moment.");
		try {
			await held.entered;
			await vi.waitFor(() => expect(flowRows(db)[0]?.status).toBe("succeeded"), { timeout: testTime(5000), interval: 10 });
		} finally { held.release(); }
		expect((await submitted).body).toMatchObject({ status: "completed" });
		await settle(context);
		const flowRun = flowRows(db)[0]!;
		expect(flowRun.status).toBe("succeeded");
		expect(program.captainRequests).toHaveLength(3);
		expect(program.captainRequests.map((request) => countIn(requestText(request), "has ended: succeeded")).at(-1)).toBe(1);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toMatchObject([{ channel: "in_turn" }]);
		expect(terminalCommands(db)).toEqual([]);
	}, testTime(30_000));

	it("the Turn ends and the host restarts while the Flow runs: the Flow's end is still told once afterwards", async () => {
		const first = new Program((index) => index === 0 ? run("wait_it", { mode: "background" }) : { text: "Started." });
		const { db, context } = await setup(first, { wait_it: inputGraph() });
		await submit(context, "Run it in the background.");
		await settle(context);
		const flowRun = flowRows(db)[0]!;
		await context.agentRuntime?.stop();
		const reopened = await reopenTempSessionDb(db);
		const second = new Program(() => ({ text: "The cancelled Flow is noted." }));
		const next = await setup(second, {}, reopened);
		await cancelFlowRunCommand(next.context, { flowRunId: flowRun.flow_run_id, clientCommandId: "stop_after_restart", requestedBy: { actorId: "user" } });
		deliverCaptainFlowRunTerminalNoticesAndKick(next.context);
		await waitRequests(second, 1);
		await settle(next.context);
		expect(terminalCommands(reopened)).toMatchObject([{ client_command_id: `captain_flow_terminal_${flowRun.flow_run_id}_1` }]);
		expect(countIn(requestText(second.captainRequests[0]), "has ended: cancelled")).toBe(1);
		// Once the end was told, the restarted host has no async source without an owner (the startup self-check, S5a).
		expect(listOrphanAsyncSources(reopened, hostFactsAfterStartup())).toEqual([]);
	}, testTime(30_000));
});

describe("graph.run mode values", () => {
	it("omitting mode waits for the Flow like before", async () => {
		const program = new Program((index) => index === 0 ? run("run_it") : { text: "Done." });
		const { db, context } = await setup(program, { run_it: plainGraph() });
		await submit(context, "Run it.");
		await settle(context);
		const flowRun = flowRows(db)[0]!;
		expect(flowRun.status).toBe("succeeded");
		expect(lastToolResult(db, "tool:graph.run")!.payload.structured).toMatchObject({ execution_phase: "terminal", status: "succeeded" });
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toMatchObject([{ channel: "tool_result" }]);
	}, testTime(30_000));

	it.each([["foreground", "terminal"]])("mode %s waits for the terminal result", async (mode) => {
		const program = new Program((index) => index === 0 ? run("run_it", { mode }) : { text: "Done." });
		const { db, context } = await setup(program, { run_it: plainGraph() });
		await submit(context, "Run it.");
		await settle(context);
		expect(lastToolResult(db, "tool:graph.run")!.payload.structured).toMatchObject({ execution_phase: "terminal", status: "succeeded" });
	}, testTime(30_000));

	it.each(["sync", "wait", "async", "notify"])("the older writing %s is refused when called, and nothing starts", async (mode) => {
		const program = new Program((index) => index === 0 ? run("run_it", { mode }) : { text: "Refused." });
		const { db, context } = await setup(program, { run_it: plainGraph() });
		await submit(context, "Run it.");
		await settle(context);
		expect(flowRows(db)).toEqual([]);
		const result = lastToolResult(db, "tool:graph.run")!;
		expect(result.payload.structured?.diagnostics?.[0]?.code).toBe("graph_run_input_invalid");
	}, testTime(30_000));

	it("an unknown mode is refused when called, listing the accepted values, and starts nothing", async () => {
		const program = new Program((index) => index === 0 ? run("run_it", { mode: "later" }) : { text: "Refused." });
		const { db, context } = await setup(program, { run_it: plainGraph() });
		await submit(context, "Run it.");
		await settle(context);
		expect(flowRows(db)).toEqual([]);
		const result = lastToolResult(db, "tool:graph.run")!;
		expect(result.payload.structured?.diagnostics?.[0]?.code).toBe("graph_run_input_invalid");
		for (const value of ["foreground", "background"]) expect(result.payload.structured?.diagnostics?.[0]?.message).toContain(value);
	}, testTime(30_000));

	it("a caller that is not a Captain tool call is refused before anything starts, in either mode", async () => {
		const program = new Program(() => ({ text: "unused" }));
		const { db, context } = await setup(program, { run_it: plainGraph() });
		for (const mode of ["background", "foreground"]) {
			const result = await executeCaptainFlowRun({ context, rawInput: { graph_id: testGraphIdForVersion("run_it"), graph_version_id: "run_it", mode },
				turnId: "turn_none", modelCallId: "call_none", modelToolCallId: "tool_none", requestedBy: { actorId: "actor_teammate" } });
			expect(result).toMatchObject({ ok: false, error: { code: "graph_run_lineage_missing" } });
		}
		expect(flowRows(db)).toEqual([]);
	}, testTime(30_000));
});

describe("graph.run mode background and an active Flow", () => {
	// This used to assert "queued, and a second queued request is refused". A Captain call is no longer queued behind an
	// active Flow: it is answered at the call with the active Flow's id, so no Command exists and no later refusal can go unreported.
	it("while another Flow is active a background request is refused at the call with the active Flow's id, twice the same, and nothing is queued", async () => {
		const program = new Program((index) => index === 0 ? run("run_it", { mode: "background" }) : index === 1 ? run("run_it", { mode: "background" }) : { text: "Refused." });
		const { db, context } = await setup(program, { run_it: plainGraph(), wait_it: inputGraph() });
		const active = await context.flowRunService.startGraphVersionRun({ graphVersionId: "wait_it", clientCommandId: "active_first", requestedBy: { actorId: "user" } });
		await drainAppServerRuntime(context, active.flowRunId);
		await submit(context, "Run it in the background.");
		await settle(context);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run' AND client_command_id LIKE 'captain_run_%'").get()).toEqual({ n: 0 });
		const calls = db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
			WHERE tool.tool_id='tool:graph.run' ORDER BY tool.rowid`).all() as Array<{ json_body: string }>;
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			const text = call.json_body;
			expect(JSON.parse(text).payload.structured.diagnostics[0].code).toBe("active_flow_run_exists");
			expect(text).toContain(active.flowRunId);
			expect(text).not.toContain("queued");
		}
		await cancelFlowRunCommand(context, { flowRunId: active.flowRunId, clientCommandId: "stop_active", requestedBy: { actorId: "user" } });
		await settle(context);
	}, testTime(30_000));
});


it("explains a conflicting Run command without starting another Flow", async () => {
	const program = new Program(index => index === 0 ? run("conflict", { mode: "background" }) : { text: "I will inspect the earlier Run." });
	const { db, context } = await setup(program, { conflict: plainGraph() });
	vi.spyOn(context.flowRunService!, "startGraphVersionRun").mockResolvedValue({ status: "command_conflict", commandId: "earlier" } as never);
	await submit(context, "Run it.");
	await settle(context);
	expect(lastToolResult(db, "tool:graph.run")?.payload.structured?.diagnostics?.[0]).toMatchObject({
		code: "graph_run_conflict", message: "This Run request conflicts with an earlier request. Inspect that Run before sending a new request.",
	});
	expect(flowRows(db)).toEqual([]);
});


it.each(["binding", "write", "tool"] as const)("graph.run tells Captain the underlying %s admission refusal", async kind => {
	const builder = createGraphFixtureBuilder({ contract: { variables: [{ name: "counter", type: "number", initial: 0 }] } }).start("start");
	if (kind === "tool") builder.aiNode("work", { initial_prompt: "must not execute", context_mode: "fresh" });
	else builder.typeScriptNode("work", { code: kind === "write" ? 'ctx.variables.set("counter", 1); return "done";' : 'return "done";', ...(kind === "write" ? { writes_variables: ["counter"], reads_variables: [] } : { reads_variables: [], writes_variables: [] }) });
	const graph = builder.end("end").edge("in", "start", "work").edge("out", "work", "end").build();
	graph.nodes.find(node => node.graph_node_id === "work")!.ability_request = {
		id: "private-denial-policy", profile: "custom",
		...(kind === "binding" ? { typescript: { bindings: { deny: ["inputs"] } } }
			: kind === "write" ? { variables: { write: { deny: ["counter"] } } }
				: {}),
	};
	const reason = `Node work may not ${kind === "binding" ? "use TypeScript binding inputs" : kind === "write" ? "write variable counter" : "use tool tool:ai_node.complete"}. Allow it in the node's abilities, or change the node.`;
	const program = new Program((index, request) => {
		if (index === 0) return run(`denied_${kind}`);
		expect(requestText(request)).toContain(reason);
		return { text: "I will change the node." };
	});
	const { db, context } = await setup(program, { [`denied_${kind}`]: graph }, undefined, kind === "tool" ? input => resolveNodeAbilityPolicy({ ...input,
		projectPolicy: { id: "project_tool_boundary", profile: "custom", tools: { toolIds: { deny: ["tool:ai_node.complete"] } } },
	}) : undefined);
	await submit(context, "Run it.");
	await settle(context);
	expect(flowRows(db)).toMatchObject([{ status: "failed" }]);
	const failed = db.sqlite.prepare("SELECT error_json FROM node_runs WHERE graph_node_id='work'").get() as { error_json: string };
	expect(JSON.parse(failed.error_json).message).toBe(reason);
	expect(program.captainRequests).toHaveLength(2);
	expect(requestText(program.captainRequests[1])).toContain(reason);
	expect(lastToolResult(db, "tool:graph.run")).toMatchObject({ error: { code: "graph_run_failed", message: `Graph execution failed. ${reason}` } });
});
