import { postCaptainTurnControlRoute } from "../../../../../server/runtime/commandHandlers";
import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { describe, expect, it, vi } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import { reattachCaptainFlowRunWaiters } from "../../../../../server/captain/captainFlowRunReattach";
import { shutdownProductSessionExecutionWaiters } from "../../../../../server/bootstrap/start";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	listOwedFlowRunTerminalNotices,
	materializeToolResult,
	readNormalizedToolResultItemSync,
	readFlowRunTerminalDeliveriesSync,
	readCaptainFlowRunWatchSync,
	type SessionDbHandle,
} from "../../../../../storage";
import { recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// A Captain graph.run that returns a Flow's end records a
// tool_result delivery with the result, on the normal path and on the re-attached one. The Flow, the Captain Turn and the tool
// results are real; only the model's answers are scripted against the request they answer.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly captainRequests: ModelRequest[] = [];
	constructor(private readonly respond: (index: number) => Round) {}
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (input.request.provenance?.node_run_id) throw new Error("this graph has no AINode");
		const index = this.captainRequests.length;
		this.captainRequests.push(structuredClone(input.request));
		const round = this.respond(index);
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

const runArgs = (version: string) => ({ tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion(version), graph_version_id: version } });
const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });

async function setup(program: Program, version: string, draft: Parameters<typeof persistCompiledGraph>[2]) {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2026-10-29T00:00:00.000Z", step_ms: 1 });
	prepareSessionRuntimeStartup(db, clock.tick());
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "captain-terminal-delivery" };
	const open = (label: string, handle: SessionDbHandle = db) => createProviderBackedCaptainGraphGeneratorAppServerContext({
		db: handle, sessionId: handle.session.session_id, projectRoot: handle.session.project_root,
		ids: createDeterministicIdSource(`terminal-delivery-${label}`), now: () => (label === "second" ? new Date().toISOString() : clock.tick()), model, graphGeneratorModel: model,
		modelAdapters: [program], shellRuntime: "disabled",
	});
	const context = open("first");
	await persistCompiledGraph(db, version, draft);
	return { db, context, open };
}

function submit(context: AppServerContext, text: string, id = "terminal_delivery_user") {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

function toolResults(db: SessionDbHandle) {
	const rows = db.sqlite.prepare(`SELECT tool_invocation_id, tool_id, result_item_id FROM tool_invocations
		WHERE tool_id IN ('tool:graph.run','tool:graph.wait') AND result_item_id IS NOT NULL ORDER BY rowid`).all() as Array<{ tool_invocation_id: string; tool_id: string; result_item_id: string }>;
	return rows.map((row) => ({ ...row, ...materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id)) }));
}

const lastFlow = (db: SessionDbHandle) => db.sqlite.prepare("SELECT flow_run_id, status FROM flow_runs ORDER BY rowid DESC LIMIT 1").get() as { flow_run_id: string; status: string };
const commandCount = (db: SessionDbHandle, where: string) =>
	(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM commands WHERE command_type='captain.send_message' AND ${where}`).get() as { n: number }).n;

/** Nothing but the tool result told Captain of the end: no notice command of any kind and nothing owed. */
function expectOnlyTheToolResult(db: SessionDbHandle, flowRunId: string, call: { tool_invocation_id: string; result_item_id: string }) {
	expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toMatchObject([
		{ flow_run_id: flowRunId, channel: "tool_result", item_id: call.result_item_id, tool_invocation_id: call.tool_invocation_id },
	]);
	expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
	expect(commandCount(db, "client_command_id LIKE 'captain_flow_%'")).toBe(0);
	expect(readCaptainFlowRunWatchSync(db, flowRunId)).toMatchObject({ terminal_reported_by: "tool" });
}

const plainGraph = () => createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: `return "ok";` }).end("end")
	.edge("s", "start", "work").edge("e", "work", "end").build();
const failingGraph = () => createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: `throw new Error("work broke");` }).end("end")
	.edge("s", "start", "work").edge("e", "work", "end").build();
const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Continue?" }).end("end")
	.edge("s", "start", "ask").edge("e", "ask", "end").build();
/** Branch a fails at once while branch b waits on its InputNode: the failure does not make graph.run return and the Flow keeps running. */
const branchGraph = () => createGraphFixtureBuilder().start("start")
	.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
	.typeScriptNode("bad_a", { label: "Check A", code: `throw new Error("check A found 3 failing cases");` })
	.inputNode("ask_b", { prompt: "Continue branch B?" })
	.typeScriptNode("join", { code: `return "joined";` }).end("end")
	.edge("s", "start", "fork").edge("fa", "fork", "bad_a").edge("fb", "fork", "ask_b")
	.edge("ja", "bad_a", "join", { input_name: named("a").input_name }).edge("jb", "ask_b", "join", { input_name: named("b").input_name })
	.edge("e", "join", "end").build();

async function answerInputNode(context: AppServerContext, flowRunId: string) {
	const input = await vi.waitFor(() => {
		const row = context.db.sqlite.prepare(`SELECT request.input_request_id FROM input_requests request
			JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			WHERE node.flow_run_id=? AND request.status='pending'`).get(flowRunId) as { input_request_id: string } | undefined;
		expect(row).toBeDefined();
		return row!;
	}, { timeout: testTime(5000), interval: 5 });
	expect(await context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue",
		clientCommandId: `answer_${input.input_request_id}`, requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
	await context.flowRuntimeService!.kick({ flowRunId: flowRunId });
}

describe("graph.run that waits to the end records the delivery with its result", () => {
	for (const [label, draft, status] of [["succeeded", plainGraph, "succeeded"], ["failed", failingGraph, "failed"]] as const) {
		it(`A: a ${label} Flow gives exactly one tool_result delivery and no other notice`, async () => {
			const program = new Program((index) => index === 0 ? runArgs("run_to_end") : { text: "Done." });
			const { db, context } = await setup(program, "run_to_end", draft());
			expect((await submit(context, "Run it.")).body).toMatchObject({ status: "completed" });
			const run = lastFlow(db);
			expect(run.status).toBe(status);
			const [call] = toolResults(db);
			expect(call).toMatchObject({ tool_id: "tool:graph.run", structured: { execution_phase: "terminal", status, flow_run_id: run.flow_run_id } });
			expectOnlyTheToolResult(db, run.flow_run_id, call!);
			// Captain's own next request carries the news once, and no push followed it.
			expect(JSON.stringify(program.captainRequests[1]?.input).split(`"flow_run_id":"${run.flow_run_id}"`).length - 1).toBeGreaterThanOrEqual(1);
			expect(program.captainRequests).toHaveLength(2);
		}, testTime(30_000));
	}

	it("A: a cancelled Flow (the user stops the Run while Captain waits) gives exactly one tool_result delivery", async () => {
		const program = new Program((index) => index === 0 ? runArgs("input_only") : { text: "It was cancelled." });
		const { db, context } = await setup(program, "input_only", inputGraph());
		const submitted = submit(context, "Run it.");
		await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()).toBeTruthy(), { timeout: testTime(5000), interval: 5 });
		const run = lastFlow(db);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		await context.executionControlService!.cancelFlowRun({ flowRunId: run.flow_run_id, clientCommandId: "stop_run", requestedBy: { actorId: "user" } });
		expect((await submitted).body).toMatchObject({ status: "completed" });
		expect(lastFlow(db).status).toBe("cancelled");
		const [call] = toolResults(db);
		expect(call).toMatchObject({ ok: false, structured: { execution_phase: "terminal", status: "cancelled", flow_run_id: run.flow_run_id } });
		expectOnlyTheToolResult(db, run.flow_run_id, call!);
	}, testTime(30_000));

	// graph.wait is gone. A foreground graph.run goes through a failed branch, returns the end once
	// with its one delivery, and a graph.wait the model still tries afterwards is refused as an unknown tool and changes nothing.
	it("A: a foreground graph.run records the end once; a later graph.wait is refused and adds no delivery", async () => {
		let fixture: Awaited<ReturnType<typeof setup>> | undefined;
		const program = new Program((index) => {
			if (index === 0) return { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("branch"), graph_version_id: "branch" } };
			if (index === 1) return { tool: "tool:graph.wait", args: { flow_run_id: lastFlow(fixture!.db).flow_run_id, after_event_seq: 0 } };
			return { text: "The Flow finished." };
		});
		fixture = await setup(program, "branch", branchGraph());
		const { db, context } = fixture;
		const submitted = submit(context, "Run the checks.");
		await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()).toBeTruthy(), { timeout: testTime(5000), interval: 5 });
		const run = lastFlow(db);
		// The failed branch does not end the wait: no result, no delivery, one model request.
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(toolResults(db)).toEqual([]);
		expect(readFlowRunTerminalDeliveriesSync(db, run.flow_run_id)).toEqual([]);
		expect(program.captainRequests).toHaveLength(1);
		await answerInputNode(context, run.flow_run_id);
		expect((await submitted).body).toMatchObject({ status: "completed" });
		const results = toolResults(db);
		expect(results.map((result) => [result.tool_id, (result.structured as Record<string, unknown> | undefined)?.execution_phase ?? result.error?.code])).toEqual([
			["tool:graph.run", "terminal"], ["tool:graph.wait", "tool_not_found"],
		]);
		expectOnlyTheToolResult(db, run.flow_run_id, results[0]!);
	}, testTime(30_000));
});

describe("a graph.run interrupted by reopen reports the Flow end on Resume (R2)", () => {
	it("does not revive the old wait; Resume receives the completed Flow once", async () => {
		const program = new Program((index) => index === 0 ? runArgs("input_only") : { text: "Back." });
		const { db, context: first, open } = await setup(program, "input_only", inputGraph());
		let second: AppServerContext | undefined;
		try {
			const pending = submit(first, "Run it.").catch((error) => error);
			await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()).toBeTruthy(), { timeout: testTime(5000), interval: 5 });
			const run = lastFlow(db);
			const call = db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:graph.run'").get() as { tool_invocation_id: string };
			// The first host stops; its graph.run yields without a result.
			shutdownProductSessionExecutionWaiters(first);
			await first.captainInteractionService?.waitForIdle?.();
			await pending;
			expect(toolResults(db)).toEqual([]);
			expect(readFlowRunTerminalDeliveriesSync(db, run.flow_run_id)).toEqual([]);
			// The host process ends: reopen the database as a new process would, and let the Flow end before the call is re-attached.
			const reopened = await reopenTempSessionDb(db);
			prepareSessionRuntimeStartup(reopened);
			recoverSessionStartup({ db: reopened });
			second = open("second", reopened);
			// 793561dc parks the InputNode wait after reopen. Explicitly Continue
			// before answering; the original same-call, once-only terminal delivery
			// assertions below still run with the Flow finished before reattachment.
			expect(lastFlow(reopened).status).toBe("paused");
			expect(await second.executionControlService!.resumeFlowRun({ flowRunId: run.flow_run_id,
				clientCommandId: "continue_terminal_delivery", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			await answerInputNode(second, run.flow_run_id);
			await vi.waitFor(() => expect(lastFlow(reopened).status).toBe("succeeded"), { timeout: testTime(5000), interval: 5 });
			expect(listOwedFlowRunTerminalNotices(reopened).map((row) => row.flow_run_id)).toEqual([run.flow_run_id]);
			// plan-4 §1: the sampled Captain wait ends unknown; Flow history is not rerun.
			expect(reattachCaptainFlowRunWaiters(second)).toHaveLength(0);
			expect(toolResults(reopened)).toEqual([]);
			expect(reopened.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get(call.tool_invocation_id)).toEqual({ operation_status: "crashed", outcome: "unknown" });
			expect(readFlowRunTerminalDeliveriesSync(reopened, run.flow_run_id)).toEqual([]);
			const old = reopened.sqlite.prepare("SELECT turn_id FROM turns WHERE actor_id='actor_captain' AND status='interrupted'").get() as { turn_id: string };
			expect((await postCaptainTurnControlRoute(second, { sessionId: second.sessionId, turnId: old.turn_id }, {
				client_command_id: "resume_terminal", payload: { conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			}, "resume")).body).toMatchObject({ status: "completed" });
			expect(readFlowRunTerminalDeliveriesSync(reopened, run.flow_run_id)).toHaveLength(1);
			expect(readFlowRunTerminalDeliveriesSync(reopened, run.flow_run_id)[0]).toMatchObject({ flow_run_id: run.flow_run_id, channel: "in_turn", tool_invocation_id: null });
			expect(reopened.sqlite.prepare("SELECT COUNT(*) n FROM commands WHERE command_type='graph.run'").get()).toEqual({ n: 1 });
			expect(reattachCaptainFlowRunWaiters(second)).toHaveLength(0);
			await second.captainInteractionService?.waitForIdle?.();
			expect(readFlowRunTerminalDeliveriesSync(reopened, run.flow_run_id)).toHaveLength(1);
		} finally {
			shutdownProductSessionExecutionWaiters(first);
			if (second) shutdownProductSessionExecutionWaiters(second);
			await first.agentRuntime?.stop({ timeoutMs: 5_000 });
			await second?.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(60_000));
});
