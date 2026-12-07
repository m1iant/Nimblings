import { interruptConversationCommand } from "../../../../../server";
import { createModelRequestGate } from "../../../../support/fixtures/server/modelRequestGate.support";
import { describe, expect, it, vi } from "vitest";

import {
	createAppServerContextWithoutCaptain,
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { cancelFlowRunCommand, restartFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { deliverCaptainFlowRunTerminalNoticesAndKick, deliverCaptainFlowRunTerminalNoticesForTurn } from "../../../../../server/captain/captainFlowTerminalNotices";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createFlowRun,
	createGraphWithSnapshot,
	listOwedFlowRunTerminalNotices,
	readFlowRunTerminalDeliveriesSync,
	readFlowRunTerminalDeliveryStatusSync,
	readCaptainFlowRunWatchSync,
	markFlowRunRunning,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import type { QueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import { recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// The end of a Flow reaches Captain without a tool result, as a system Item of
// the Turn that is running (before its next model request) or as a queued notice Turn when Captain is idle. The Flows, Captain
// Turns, queue, Pause and Hold are real; only the model's answers are scripted against the request they answer.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly captainRequests: ModelRequest[] = [];
	private readonly held = new Map<number, ReturnType<typeof createModelRequestGate>>();
	holdRequest(index: number) { const gate = createModelRequestGate(); this.held.set(index, gate); return gate; }
	constructor(private readonly respond: (index: number, request: ModelRequest) => Round | Promise<Round>) {}
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (input.request.provenance?.node_run_id) throw new Error("this graph has no AINode");
		const index = this.captainRequests.length;
		this.captainRequests.push(structuredClone(input.request));
		await this.held.get(index)?.wait(input.request);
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

const gate = () => { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; };

const plainGraph = () => createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: `return "ok";` }).end("end")
	.edge("s", "start", "work").edge("e", "work", "end").build();
const failingGraph = () => createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: `throw new Error("work broke");` }).end("end")
	.edge("s", "start", "work").edge("e", "work", "end").build();
const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Continue?" }).end("end")
	.edge("s", "start", "ask").edge("e", "ask", "end").build();
const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });
/** Branch a fails at once (an event for Captain) while branch b waits on its InputNode; the Flow then ends by itself. */
const branchGraph = () => createGraphFixtureBuilder().start("start")
	.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
	.typeScriptNode("bad_a", { label: "Check A", code: `throw new Error("check A found 3 failing cases");` })
	.inputNode("ask_b", { prompt: "Continue branch B?" })
	.typeScriptNode("join", { code: `return "joined";` }).end("end")
	.edge("s", "start", "fork").edge("fa", "fork", "bad_a").edge("fb", "fork", "ask_b")
	.edge("ja", "bad_a", "join", { input_name: named("a").input_name }).edge("jb", "ask_b", "join", { input_name: named("b").input_name })
	.edge("e", "join", "end").build();

async function setup(program: Program, graphs: Record<string, ReturnType<typeof plainGraph>> = {}, existing?: SessionDbHandle) {
	const db = existing ?? await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2026-11-09T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "captain-terminal-push" };
	// Real time: the Flow runtime stamps its own facts, and Captain's facts must not move backward from them.
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`terminal-push-${db.session.db_path}`), model, graphGeneratorModel: model,
		modelAdapters: [program], shellRuntime: "disabled",
	});
	for (const [version, draft] of Object.entries(graphs)) await persistCompiledGraph(db, version, draft);
	return { db, context };
}

function submit(context: AppServerContext, text: string, id = "terminal_push_user") {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

/** The user presses Run on the Graph: no Captain tool call is involved. */
async function userRun(context: AppServerContext, version: string, id = `user_run_${version}`) {
	const started = await context.flowRunService.startGraphVersionRun({ graphVersionId: version, clientCommandId: id, requestedBy: { actorId: "user" } });
	if (started.status !== "accepted") throw new Error(`user run was not accepted: ${started.status}`);
	return started.flowRunId;
}

const terminalCommands = (db: SessionDbHandle) => db.sqlite.prepare(`SELECT command.client_command_id, command.status, item.text_body AS text
	FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id
	WHERE command.command_type='captain.send_message' AND command.client_command_id LIKE 'captain_flow_terminal_%' ORDER BY command.queue_seq, command.rowid`)
	.all() as Array<{ client_command_id: string; status: string; text: string }>;
const oldStyleCommandCount = (db: SessionDbHandle) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM commands
	WHERE client_command_id LIKE 'captain_flow_failure_%' OR client_command_id LIKE 'captain_flow_attention_%'`).get() as { n: number }).n;
const captainTurnCount = (db: SessionDbHandle) => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id WHERE actor.actor_kind='captain'").get() as { n: number }).n;
const requestText = (request: ModelRequest | undefined) => JSON.stringify(request?.input ?? "");
const countIn = (text: string, needle: string) => text.split(needle).length - 1;
const settle = (context: AppServerContext) => context.captainInteractionService!.waitForIdle!();
const noticeTurnRan = async (program: Program, count: number) => vi.waitFor(() => expect(program.captainRequests).toHaveLength(count), { timeout: testTime(5000), interval: 5 });

let clockMs = Date.parse("2030-01-01T05:00:00.000Z");
const stamp = () => new Date(clockMs += 1000).toISOString();

/** A Flow on the real Flow facts without the runtime: it ends as the test says, through the owner's own API. */
function flowFacts(db: SessionDbHandle, flowRunId: string, end?: "succeeded" | "failed" | "cancelled" | "interrupted") {
	if (!db.sqlite.prepare("SELECT 1 FROM graph_snapshots WHERE graph_snapshot_id='snapshot_facts'").get()) {
		createGraphWithSnapshot(db, { graph_id: "graph_facts", graph_snapshot_id: "snapshot_facts",
			graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build()), created_at: stamp() });
	}
	createFlowRun(db, { flow_run_id: flowRunId, graph_snapshot_id: "snapshot_facts", created_at: stamp() });
	markFlowRunRunning(db, flowRunId, stamp());
	if (end) terminalizeFlowRun(db, { flow_run_id: flowRunId, status: end as never, terminal_at: stamp() });
}

describe("a Flow's end reaches an idle Captain as a queued notice Turn (B1-B4)", () => {
	for (const [label, draft, expected] of [["succeeded", plainGraph, "succeeded"], ["failed", failingGraph, "failed"]] as const) {
		it(`B: a ${label} Flow the user ran gives one notice Turn, one notice_turn delivery and no old-style notice`, async () => {
			const program = new Program(() => ({ text: "Noted." }));
			const { db, context } = await setup(program, { run_it: draft() });
			const flowRunId = await userRun(context, "run_it");
			expect(await drainAppServerRuntime(context, flowRunId)).toBe(expected);
			await noticeTurnRan(program, 1);
			await settle(context);
			const [notice, ...more] = terminalCommands(db);
			expect(more).toEqual([]);
			expect(notice).toMatchObject({ client_command_id: `captain_flow_terminal_${flowRunId}_1`, status: "applied" });
			expect(notice!.text).toContain(`FlowRun ${flowRunId}`);
			expect(notice!.text).toContain(`has ended: ${expected}`);
			expect(notice!.text).toContain("started by the user");
			expect(notice!.text).toContain("not a new instruction");
			if (label === "failed") { expect(notice!.text).toContain("work broke"); expect(notice!.text).toContain("Failed node definition"); }
			expect(countIn(requestText(program.captainRequests[0]), `has ended: ${expected}`)).toBe(1);
			expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toMatchObject([{ channel: "notice_turn", tool_invocation_id: null }]);
			expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
			expect(oldStyleCommandCount(db)).toBe(0);
			// More triggers (kick, a later scan) change nothing.
			deliverCaptainFlowRunTerminalNoticesAndKick(context);
			await settle(context);
			expect(terminalCommands(db)).toHaveLength(1);
			expect(program.captainRequests).toHaveLength(1);
			// The page shows it as the Flow's end notice, not as something the user typed.
			const page = await readConversationPage(context, "conversation_captain");
			if (page?.status !== "ok") throw new Error("Captain transcript missing");
			expect(page.recent_turns[0]!.input_item!.runtime_notice).toMatchObject({ kind: "flow_terminal", flow_run_id: flowRunId, status: expected });
		}, testTime(30_000));
	}

	it("B: a cancelled Flow (the user presses Stop Run) gives one notice Turn that says not to restart it", async () => {
		const program = new Program(() => ({ text: "Noted." }));
		const { db, context } = await setup(program, { wait_it: inputGraph() });
		const flowRunId = await userRun(context, "wait_it");
		await drainAppServerRuntime(context, flowRunId);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "waiting_input" });
		expect(terminalCommands(db)).toEqual([]);
		await cancelFlowRunCommand(context, { flowRunId: flowRunId, clientCommandId: "stop_run", requestedBy: { actorId: "user" } });
		await noticeTurnRan(program, 1);
		await settle(context);
		const [notice] = terminalCommands(db);
		expect(terminalCommands(db)).toHaveLength(1);
		expect(notice!.text).toContain("has ended: cancelled");
		expect(notice!.text).toContain("Do not restart or repair it unless the user asks");
		expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toMatchObject([{ channel: "notice_turn" }]);
	}, testTime(30_000));

	it("B: an interrupted Flow (found by a scan, as at startup or after a Turn) gives one notice Turn", async () => {
		const program = new Program(() => ({ text: "Noted." }));
		const { db, context } = await setup(program);
		flowFacts(db, "flow_interrupted", "interrupted");
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await noticeTurnRan(program, 1);
		await settle(context);
		expect(terminalCommands(db)).toMatchObject([{ client_command_id: "captain_flow_terminal_flow_interrupted_1", status: "applied" }]);
		expect(terminalCommands(db)[0]!.text).toContain("has ended: interrupted");
		expect(requestText(program.captainRequests[0])).toContain("has ended: interrupted");
		expect(program.captainRequests).toHaveLength(1);
	}, testTime(30_000));

	it("B: the source Flow a restart replaced says so and needs nothing; the new Flow is told on its own end", async () => {
		const program = new Program(() => ({ text: "Noted." }));
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, db.session.session_id, undefined);
		await persistCompiledGraph(db, "restart_me", failingGraph());
		// A runtime with no Captain: the failure is committed and nobody has been told.
		const bare = createAppServerContextWithoutCaptain({ db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
			model: { provider_id: "fake", model_id: "unused" }, adapter: new FakeProviderAdapter(), shellRuntime: "disabled" });
		const first = await bare.flowRunService.startGraphVersionRun({ graphVersionId: "restart_me", clientCommandId: "restart_first", requestedBy: { actorId: "user" } });
		expect(await drainAppServerRuntime(bare, first.flowRunId)).toBe("failed");
		await bare.agentRuntime?.stop();
		const reopened = await reopenTempSessionDb(db);
		const { context } = await setup(program, {}, reopened);
		await restartFlowRunCommand(context, { flowRunId: first.flowRunId, clientCommandId: "restart_it", requestedBy: { actorId: "user" } });
		const second = (reopened.sqlite.prepare("SELECT applied_flow_run_id FROM commands WHERE client_command_id='restart_it'").get() as { applied_flow_run_id: string }).applied_flow_run_id;
		await vi.waitFor(() => expect(terminalCommands(reopened).length).toBeGreaterThanOrEqual(1), { timeout: testTime(5000), interval: 5 });
		await noticeTurnRan(program, 1);
		await settle(context);
		const sourceNotice = terminalCommands(reopened).find((notice) => notice.client_command_id === `captain_flow_terminal_${first.flowRunId}_1`)!;
		expect(sourceNotice.text).toContain("has ended: failed");
		expect(sourceNotice.text).toContain(`replaced by a restart as FlowRun ${second}`);
		expect(sourceNotice.text).toContain("needs nothing");
		expect(terminalCommands(reopened).find((notice) => notice.client_command_id === `captain_flow_terminal_${second}_1`)?.text ?? "").not.toContain("replaced by a restart");
	}, testTime(30_000));
});

describe("a Flow's end reaches Captain's running Turn before its next model request (B5, B6, O2, H1)", () => {
	it("B5: a Flow that ends while Captain's Turn runs is in the next request, once, and starts no notice Turn", async () => {
		const program = new Program((index) => {
			if (index === 0) return { tool: "tool:graph.list", args: {} };
			return { text: "I read the end of the Flow." };
		});
		const held = program.holdRequest(0);
		const { db, context } = await setup(program, { run_it: plainGraph() });
		const submitted = submit(context, "Wait a moment.");
		await held.entered;
		const flowRunId = await userRun(context, "run_it");
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		held.release();
		// Captain's Turn is running: nothing is queued for it.
		expect(terminalCommands(db)).toEqual([]);
		expect((await submitted).body).toMatchObject({ status: "completed" });
		expect(program.captainRequests).toHaveLength(2);
		expect(countIn(requestText(program.captainRequests[1]), `has ended: succeeded`)).toBe(1);
		expect(requestText(program.captainRequests[0])).not.toContain("has ended");
		expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toMatchObject([{ channel: "in_turn", tool_invocation_id: null }]);
		const item = db.sqlite.prepare("SELECT item_kind, producer_turn_id FROM conversation_items WHERE item_id=?").get(readFlowRunTerminalDeliveriesSync(db, flowRunId)[0]!.item_id!) as { item_kind: string; producer_turn_id: string };
		expect(item.item_kind).toBe("system");
		expect(captainTurnCount(db)).toBe(1);
		expect(terminalCommands(db)).toEqual([]);
		expect(oldStyleCommandCount(db)).toBe(0);
		// H1: a later Turn still reads that notice in its history.
		await submit(context, "What happened to the run?", "terminal_push_second");
		expect(countIn(requestText(program.captainRequests[2]), `has ended: succeeded`)).toBe(1);
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Captain transcript missing");
		const shown = page.recent_turns.flatMap((turn) => turn.items).find((entry) => entry.runtime_notice?.kind === "flow_terminal");
		expect(shown?.runtime_notice).toMatchObject({ kind: "flow_terminal", flow_run_id: flowRunId, status: "succeeded" });
	}, testTime(30_000));

	it("B6: a Flow that ends after Captain's last request of the Turn is told by a notice Turn once the Turn ends", async () => {
		const held = gate();
		const reached = gate();
		const program = new Program(async (index) => {
			if (index === 0) { reached.release(); await held.promise; return { text: "The Turn is over." }; }
			return { text: "I read the end of the Flow." };
		});
		const { db, context } = await setup(program, { run_it: plainGraph() });
		const submitted = submit(context, "Wait a moment.");
		await reached.promise;
		const flowRunId = await userRun(context, "run_it");
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		// The Turn has no further request to put it in: nothing queued while the Turn runs.
		expect(terminalCommands(db)).toEqual([]);
		held.release();
		await submitted;
		await noticeTurnRan(program, 2);
		await settle(context);
		expect(terminalCommands(db)).toMatchObject([{ client_command_id: `captain_flow_terminal_${flowRunId}_1`, status: "applied" }]);
		expect(countIn(requestText(program.captainRequests[1]), "has ended: succeeded")).toBe(1);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toMatchObject([{ channel: "notice_turn" }]);
	}, testTime(30_000));

	it("O2: two Flows that end during one Turn are put in as two Items, in the order they ended", async () => {
		const program = new Program((index) => index === 0 ? { tool: "tool:graph.list", args: {} } : { text: "Both read." });
		const held = program.holdRequest(0);
		const { db, context } = await setup(program);
		const submitted = submit(context, "Wait a moment.");
		await held.entered;
		flowFacts(db, "flow_one", "succeeded");
		flowFacts(db, "flow_two", "failed");
		held.release();
		await submitted;
		const text = requestText(program.captainRequests[1]);
		expect(text.indexOf("FlowRun flow_one")).toBeGreaterThan(-1);
		expect(text.indexOf("FlowRun flow_two")).toBeGreaterThan(text.indexOf("FlowRun flow_one"));
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_one")).toMatchObject([{ channel: "in_turn" }]);
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_two")).toMatchObject([{ channel: "in_turn" }]);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		expect(captainTurnCount(db)).toBe(1);
	}, testTime(30_000));
});

describe("Captain waiting on the very Flow, and a Flow Captain stopped waiting on", () => {
	it("a graph.run that is still waiting when the Flow ends gets it as the tool result only, with no notice and no second copy", async () => {
		const program = new Program((index) => index === 0
			? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it" } }
			: { text: "The Flow finished." });
		const { db, context } = await setup(program, { wait_it: inputGraph() });
		const submitted = submit(context, "Run it and wait for the Flow.");
		await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()).toBeTruthy(), { timeout: testTime(5000), interval: 5 });
		const flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
		expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM tool_invocations tool JOIN operations operation
			ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:graph.run' AND operation.operation_status='running'`).get()).toEqual({ n: 1 });
		const input = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
		await context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue", clientCommandId: "answer_wait", requestedBy: { actorId: "actor_captain" } });
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect((await submitted).body).toMatchObject({ status: "completed" });
		await settle(context);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toMatchObject([{ channel: "tool_result" }]);
		expect(terminalCommands(db)).toEqual([]);
		expect(captainTurnCount(db)).toBe(1);
		expect(program.captainRequests).toHaveLength(2);
		expect(countIn(requestText(program.captainRequests[1]), `"flow_run_id":"${flowRunId}"`)).toBeGreaterThanOrEqual(1);
		expect(countIn(requestText(program.captainRequests[1]), "[Runtime notice")).toBe(0);
	}, testTime(30_000));

	it("D1: Captain Interrupt ends its graph.run wait; the Flow end is held until a real message", async () => {
		const program = new Program((index) => index === 0
			? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it" } }
			: { text: "The stopped run ended." });
		const { db, context } = await setup(program, { wait_it: inputGraph() });
		const submitted = submit(context, "Run it and wait.");
		await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()).toBeTruthy(), { timeout: testTime(5000), interval: 5 });
		const flowRun = db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string };
		const turn = db.sqlite.prepare("SELECT turn_id FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted') LIMIT 1").get() as { turn_id: string };
		await interruptConversationCommand(context, {
			conversationId: "conversation_captain",
			expectedTurnId: turn.turn_id,
			clientCommandId: "stop_captain",
			requestedBy: { actorId: "actor_captain" }
		});
		await submitted;
		await settle(context);
		expect(program.captainRequests).toHaveLength(1);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toEqual([]);
		const input = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
		await context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue", clientCommandId: "answer_stopped", requestedBy: { actorId: "actor_captain" } });
		expect(await drainAppServerRuntime(context, flowRun.flow_run_id)).toBe("succeeded");
		await settle(context);
		expect(program.captainRequests).toHaveLength(1);
		expect(terminalCommands(db)).toMatchObject([{ status: "queued" }]);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toMatchObject([{ channel: "notice_turn" }]);
		await submit(context, "How did the run end?", "after_captain_interrupt");
await noticeTurnRan(program, 3);
		await settle(context);
		expect(program.captainRequests).toHaveLength(3);
		expect(terminalCommands(db)).toMatchObject([{ status: "applied" }]);
		expect(readFlowRunTerminalDeliveryStatusSync(db, flowRun.flow_run_id).counted).toBe(true);
		expect(countIn(requestText(program.captainRequests[2]), "has ended: succeeded")).toBe(1);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toMatchObject([{ channel: "notice_turn" }]);
	}, testTime(30_000));
});

describe("Pause, Queue Hold and old facts (P1, P2, R1, R3, O3)", () => {
	const pauseBody = (id: string, sequence: number) => ({ client_command_id: id, payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } } });

	it("P1: while the Session is paused the notice waits in the queue; Continue starts it, once", async () => {
		const program = new Program(() => ({ text: "Noted." }));
		const { db, context } = await setup(program);
		flowFacts(db, "flow_paused");
		await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" }, pauseBody("pause_notice", 0));
		terminalizeFlowRun(db, { flow_run_id: "flow_paused", status: "succeeded", terminal_at: stamp() });
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(terminalCommands(db)).toMatchObject([{ client_command_id: "captain_flow_terminal_flow_paused_1", status: "queued" }]);
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_paused")).toMatchObject([{ channel: "notice_turn" }]);
		expect(program.captainRequests).toHaveLength(0);
		expect(captainTurnCount(db)).toBe(0);
		await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "continue" }, pauseBody("continue_notice", 1));
		await context.captainInteractionService!.kickCaptainQueue!("conversation_captain");
		await noticeTurnRan(program, 1);
		await settle(context);
		expect(terminalCommands(db)).toMatchObject([{ status: "applied" }]);
		expect(terminalCommands(db)).toHaveLength(1);
		expect(countIn(requestText(program.captainRequests[0]), "has ended: succeeded")).toBe(1);
	}, testTime(30_000));

	it("P2: Queue Hold keeps the notice queued, never ahead of a user's earlier message; Release starts it", async () => {
		const program = new Program((index) => ({ text: `answer ${index}` }));
		const { db, context } = await setup(program, { run_it: plainGraph() });
		const scope = "conversation:conversation_captain";
		const hold = (type: "queue.hold" | "queue.release", id: string) => submitQueueManagementCommand(db, { command_type: type, client_command_id: id, queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq } as QueueManagementRequest);
		expect(hold("queue.hold", "hold_notice").kind).toBe("accepted");
		const flowRunId = await userRun(context, "run_it");
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(terminalCommands(db)).toMatchObject([{ status: "queued" }]);
		expect(program.captainRequests).toHaveLength(0);
		expect(hold("queue.release", "release_notice").kind).toBe("accepted");
		await context.captainInteractionService!.kickCaptainQueue!("conversation_captain");
		await noticeTurnRan(program, 1);
		await settle(context);
		expect(terminalCommands(db)).toMatchObject([{ status: "applied" }]);
		expect(countIn(requestText(program.captainRequests[0]), "has ended: succeeded")).toBe(1);
	}, testTime(30_000));

	it("R1: a failure committed with nobody to tell, then the database closed and reopened: the startup scan tells Captain once, however often it runs", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, db.session.session_id, undefined);
		await persistCompiledGraph(db, "restart_gap", failingGraph());
		const bare = createAppServerContextWithoutCaptain({ db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
			model: { provider_id: "fake", model_id: "unused" }, adapter: new FakeProviderAdapter(), shellRuntime: "disabled" });
		const run = await bare.flowRunService.startGraphVersionRun({ graphVersionId: "restart_gap", clientCommandId: "gap_run", requestedBy: { actorId: "user" } });
		expect(await drainAppServerRuntime(bare, run.flowRunId)).toBe("failed");
		expect(terminalCommands(db)).toEqual([]);
		await bare.agentRuntime?.stop();
		const reopened = await reopenTempSessionDb(db);
		const program = new Program(() => ({ text: "The earlier failure is reported." }));
		const { context } = await setup(program, {}, reopened);
		expect(listOwedFlowRunTerminalNotices(reopened).map((row) => row.flow_run_id)).toEqual([run.flowRunId]);
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await noticeTurnRan(program, 1);
		await settle(context);
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await settle(context);
		expect(terminalCommands(reopened)).toHaveLength(1);
		expect(program.captainRequests).toHaveLength(1);
		expect(requestText(program.captainRequests[0])).toContain("work broke");
		expect(listOwedFlowRunTerminalNotices(reopened)).toEqual([]);
	}, testTime(30_000));

	it("R3: the notice is queued and recorded, the host restarts before Captain starts it: a new scan adds no second one and the queue starts the first", async () => {
		const first = new Program(() => { throw new Error("no Turn should start while the queue is held"); });
		const { db, context } = await setup(first, { run_it: plainGraph() });
		const scope = "conversation:conversation_captain";
		submitQueueManagementCommand(db, { command_type: "queue.hold", client_command_id: "hold_r3", queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq } as QueueManagementRequest);
		const flowRunId = await userRun(context, "run_it");
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect(terminalCommands(db)).toMatchObject([{ status: "queued" }]);
		await context.agentRuntime?.stop();
		const reopened = await reopenTempSessionDb(db);
		const program = new Program(() => ({ text: "Noted after the restart." }));
		const second = await setup(program, {}, reopened);
		recoverSessionStartup({ db: reopened });
		deliverCaptainFlowRunTerminalNoticesAndKick(second.context);
		expect(terminalCommands(reopened)).toHaveLength(1);
		expect(readFlowRunTerminalDeliveriesSync(reopened, flowRunId)).toHaveLength(1);
		submitQueueManagementCommand(reopened, { command_type: "queue.release", client_command_id: "release_r3", queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(reopened, scope).snapshot_event_seq } as QueueManagementRequest);
		await second.context.captainInteractionService!.kickCaptainQueue!("conversation_captain");
		await noticeTurnRan(program, 1);
		await settle(second.context);
		expect(terminalCommands(reopened)).toMatchObject([{ status: "applied" }]);
		expect(countIn(requestText(program.captainRequests[0]), "has ended: succeeded")).toBe(1);
	}, testTime(30_000));

	it("O3: a Flow the host restart interrupted is told once after the restart", async () => {
		const first = new Program(() => ({ text: "unused" }));
		const { db, context } = await setup(first);
		const flowRunId = "flow_cut_off";
		flowFacts(db, flowRunId);
		await context.agentRuntime?.stop();
		const reopened = await reopenTempSessionDb(db);
		// The restart interrupts the Flow the way recovery does, through the owner's API.
		terminalizeFlowRun(reopened, { flow_run_id: flowRunId, status: "interrupted" as never, terminal_at: stamp() });
		const program = new Program(() => ({ text: "The interrupted Flow is noted." }));
		const second = await setup(program, {}, reopened);
		deliverCaptainFlowRunTerminalNoticesAndKick(second.context);
		await noticeTurnRan(program, 1);
		await settle(second.context);
		expect(terminalCommands(reopened)).toMatchObject([{ client_command_id: `captain_flow_terminal_${flowRunId}_1` }]);
		expect(terminalCommands(reopened)[0]!.text).toContain("has ended: interrupted");
		expect(program.captainRequests).toHaveLength(1);
	}, testTime(30_000));
});

describe("what is not pushed", () => {
	it("N1: sends no requests or notices mid-Flow; the end is sent once with unreported failures", async () => {
		const program = new Program(() => ({ text: "Noted." }));
		const { db, context } = await setup(program, { branchy: branchGraph() });
		const flowRunId = await userRun(context, "branchy");
		await drainAppServerRuntime(context, flowRunId);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "waiting_input" });
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(terminalCommands(db)).toEqual([]);
		expect(oldStyleCommandCount(db)).toBe(0);
		expect(program.captainRequests).toHaveLength(0);
		const input = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
		await context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue", clientCommandId: "answer_branchy", requestedBy: { actorId: "user" } });
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		await noticeTurnRan(program, 1);
		await settle(context);
		expect(terminalCommands(db)).toHaveLength(1);
		expect(terminalCommands(db)[0]!.text).toContain("check A found 3 failing cases");
		const terminalResult = JSON.parse(terminalCommands(db)[0]!.text.split("--- terminal result ---\n")[1]!.split("\n")[0]!);
		expect(terminalResult.attention).toEqual([expect.objectContaining({
			kind: "node_failed", graph_node_id: "bad_a", node_label: "Check A",
			detail: expect.stringContaining("check A found 3 failing cases"),
		})]);
		expect(oldStyleCommandCount(db)).toBe(0);
		expect(program.captainRequests).toHaveLength(1);
	}, testTime(30_000));

	it("inputs with the ids of the earlier failure and attention notices are ordinary inputs: no card, and Captain is still owed the end", async () => {
		const program = new Program(() => ({ text: "Noted." }));
		const { db, context } = await setup(program);
		flowFacts(db, "flow_legacy", "failed");
		const end = db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='flow_run.terminal' AND subject_id='flow_legacy'").get() as { event_seq: number };
		for (const [id, text] of [[`captain_flow_failure_${end.event_seq}`, "Runtime notice: an already-started Flow has failed."], [`captain_flow_attention_flow_legacy_${end.event_seq}_end`, "[Runtime notice, not a user message] FlowRun flow_legacy ... has ended: failed."]] as const) {
			expect(submitCommand(db, { command_type: "captain.send_message", client_command_id: id, conversation_id: "conversation_captain", input: { text } }).kind).toBe("accepted");
		}
		await context.captainInteractionService!.kickCaptainQueue!("conversation_captain");
		await settle(context);
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Captain transcript missing");
		expect(page.recent_turns.map((turn) => turn.input_item?.runtime_notice?.kind)).toEqual([undefined, undefined]);
		// Neither input told Captain of the end: the Flow end was still delivered, once, by a real delivery record.
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_legacy")).toHaveLength(1);
		expect(["in_turn", "notice_turn"]).toContain(readFlowRunTerminalDeliveriesSync(db, "flow_legacy")[0]!.channel);
	}, testTime(30_000));
});

const captainTurns = (db: SessionDbHandle) => db.sqlite.prepare(`SELECT turn.turn_id, turn.status FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id
	WHERE actor.actor_kind='captain' ORDER BY turn.turn_ordinal`).all() as Array<{ turn_id: string; status: string }>;
describe("an active Captain reads the end of a Flow (B7)", () => {
	it("B7: a user-run Flow ends inside a Turn and the next request reads the end once", async () => {
		const program = new Program((index) => index < 2 ? { tool: "tool:graph.list", args: {} } : { text: "I read the end of the Flow." });
		const held = program.holdRequest(0);
		const { db, context } = await setup(program, { run_it: plainGraph() });
		const submitted = submit(context, "Read the result of the Flow.");
		try {
			await held.entered;
			const flowRunId = await userRun(context, "run_it");
			expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
			held.release();
			expect((await submitted).body).toMatchObject({ status: "completed" });
			expect(countIn(requestText(program.captainRequests[1]), "has ended: succeeded")).toBe(1);
			expect(countIn(requestText(program.captainRequests[2]), "has ended: succeeded")).toBe(1);
			expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toMatchObject([{ channel: "in_turn" }]);
			expect(terminalCommands(db)).toEqual([]);
			expect(captainTurnCount(db)).toBe(1);
		} finally { held.release(); }
	}, testTime(30_000));

	it("B7: an end already told to Captain is not delivered again during a later Turn", async () => {
		const program = new Program((index) => index === 1 ? { tool: "tool:graph.list", args: {} } : { text: "Noted." });
		const held = program.holdRequest(1);
		const { db, context } = await setup(program);
		flowFacts(db, "flow_before", "failed");
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await settle(context);
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_before")).toHaveLength(1);
		const submitted = submit(context, "Check once more.");
		try {
			await held.entered; held.release();
			await submitted;
			expect(readFlowRunTerminalDeliveriesSync(db, "flow_before")).toHaveLength(1);
		} finally { held.release(); }
	}, testTime(30_000));
});

describe("Pause with Captain's Turn active (P3)", () => {
	it("P3: a Flow ends while Captain's request is active: no delivery before Continue, then once", async () => {
		const program = new Program((index) => index === 0 ? { tool: "tool:graph.list", args: {} } : { text: "I read the end of the Flow." });
		const held = program.holdRequest(0);
		const { db, context } = await setup(program);
		flowFacts(db, "flow_p3");
		const submitted = submit(context, "Read the result of the Flow.");
		try {
			await held.entered;
			const paused = postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" }, { client_command_id: "pause_p3", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } } });
			// Pause takes effect at a request checkpoint; let the in-flight model reply finish first.
			held.release(); await paused;
			terminalizeFlowRun(db, { flow_run_id: "flow_p3", status: "succeeded", terminal_at: stamp() });
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(readFlowRunTerminalDeliveriesSync(db, "flow_p3")).toEqual([]);
			expect(program.captainRequests).toHaveLength(1);
			expect(terminalCommands(db)).toEqual([]);
			await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "continue" }, { client_command_id: "continue_p3", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } } });
			expect((await submitted).body).toMatchObject({ status: "completed" });
			expect(program.captainRequests).toHaveLength(2);
			expect(countIn(requestText(program.captainRequests[1]), "has ended: succeeded")).toBe(1);
			expect(readFlowRunTerminalDeliveriesSync(db, "flow_p3")).toMatchObject([{ channel: "in_turn" }]);
			expect(captainTurnCount(db)).toBe(1);
		} finally { held.release(); }
	}, testTime(30_000));
});

describe("Stop and the end of a Flow at the same moment (D2)", () => {
	for (const order of ["interrupt first", "answer first"] as const) {
		it(`D2: Captain's graph.run is waiting; the user's Interrupt of the Turn and the Flow's end are issued together (${order}): the next real message sees the end exactly once either way`, async () => {
			const program = new Program((index) => index === 0
				? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it" } }
				: { text: "Noted." });
			const { db, context } = await setup(program, { wait_it: inputGraph() });
			const submitted = submit(context, "Run it and wait.");
			await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()).toBeTruthy(), { timeout: testTime(5000), interval: 5 });
			const flowRun = db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string };
			const turn = db.sqlite.prepare("SELECT turn_id FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted') LIMIT 1").get() as { turn_id: string };
			const input = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
			const stop = () => interruptConversationCommand(context, {
				conversationId: "conversation_captain",
				expectedTurnId: turn.turn_id,
				clientCommandId: "stop_d2",
				requestedBy: { actorId: "actor_captain" }
			});
			const answer = () => context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue", clientCommandId: "answer_d2", requestedBy: { actorId: "actor_captain" } });
			await Promise.all(order === "interrupt first" ? [stop(), answer()] : [answer(), stop()]);
			await submitted;
			expect(await drainAppServerRuntime(context, flowRun.flow_run_id)).toBe("succeeded");
			await settle(context);
			expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id).length).toBeLessThanOrEqual(1);
			expect(terminalCommands(db).length).toBeLessThanOrEqual(1);
			// Whichever way it reached Captain, a later question reads the end of that Flow in its history exactly once.
			await submit(context, "How did the run end?", "d2_followup");
			await noticeTurnRan(program, 3);
			await settle(context);
			expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id)).toHaveLength(1);
			expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
			const lastRequest = requestText(program.captainRequests.at(-1));
			expect(countIn(lastRequest, "has ended: succeeded") + countIn(lastRequest, `"flow_run_id":"${flowRun.flow_run_id}","status":"succeeded"`) + countIn(lastRequest, `"status":"succeeded"`)).toBeGreaterThanOrEqual(1);
			expect(countIn(lastRequest, "has ended: succeeded")).toBeLessThanOrEqual(1);
		}, testTime(30_000));
	}
});

describe("a delivery Captain never read is delivered again (R4, R5, R6)", () => {
	const deliveries = (db: SessionDbHandle, flowRunId: string) => readFlowRunTerminalDeliveriesSync(db, flowRunId).map((row) => row.channel);

	it("R4: the end was put into the Turn, then the Turn's first request failed: the Item is left out of later requests, so the end is told again by a notice Turn, and read once", async () => {
		// The first request of the Turn fails (the provider is down for that call); every later one answers.
		const program = new Program((index) => { if (index === 0) throw new Error("provider is down"); return { text: "I read the end of the Flow." }; });
		const { db, context } = await setup(program);
		const reached = gate();
		const releaseFirst = gate();
		const original = program.stream.bind(program);
		let first = true;
		program.stream = async function* (input: AdapterStreamInput) {
			if (first) { first = false; reached.release(); await releaseFirst.promise; }
			yield* original(input);
		};
		flowFacts(db, "flow_r4");
		const submitted = submit(context, "Hello.");
		await reached.promise;
		terminalizeFlowRun(db, { flow_run_id: "flow_r4", status: "succeeded", terminal_at: stamp() });
		// What the Turn does before one of its requests (here before a request that fails): the end goes into the Turn.
		const turn = captainTurns(db)[0]!;
		expect(deliverCaptainFlowRunTerminalNoticesForTurn(context, turn.turn_id)).toBe(1);
		expect(deliveries(db, "flow_r4")).toEqual(["in_turn"]);
		releaseFirst.release();
		await submitted;
		await vi.waitFor(() => expect(terminalCommands(db)).toMatchObject([{ client_command_id: "captain_flow_terminal_flow_r4_2" }]), { timeout: testTime(10_000), interval: 10 });
		await vi.waitFor(() => expect(program.captainRequests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		await settle(context);
		expect(captainTurns(db).map((entry) => entry.status)).toEqual(["failed", "completed"]);
		expect(terminalCommands(db)).toMatchObject([{ client_command_id: "captain_flow_terminal_flow_r4_2", status: "applied" }]);
		expect(deliveries(db, "flow_r4")).toEqual(["in_turn", "notice_turn"]);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		// The request that answered carries the end once: the failed Turn's copy is not in it.
		expect(countIn(requestText(program.captainRequests[1]), "has ended: succeeded")).toBe(1);
		// A scan again changes nothing.
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await settle(context);
		expect(terminalCommands(db)).toHaveLength(1);
		expect(program.captainRequests).toHaveLength(2);
	}, testTime(30_000));

	it("R5: the Turn had been answered before it failed: the end stays in its history, is not told again, and a later request reads it once", async () => {
		const program = new Program((index) => {
			if (index === 0) return { tool: "tool:graph.list", args: {} };
			if (index === 1) throw new Error("provider is down");
			return { text: "I read the end of the Flow." };
		});
		const held = program.holdRequest(0);
		const { db, context } = await setup(program);
		flowFacts(db, "flow_r5");
		const submitted = submit(context, "Wait a moment.");
		await held.entered;
		terminalizeFlowRun(db, { flow_run_id: "flow_r5", status: "succeeded", terminal_at: stamp() });
		held.release();
		await submitted;
		await vi.waitFor(() => expect(captainTurns(db)[0]?.status).toBe("failed"), { timeout: testTime(10_000), interval: 10 });
		await settle(context);
		expect(deliveries(db, "flow_r5")).toEqual(["in_turn"]);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await settle(context);
		expect(terminalCommands(db)).toEqual([]);
		await submit(context, "What happened?", "r5_followup");
		expect(countIn(requestText(program.captainRequests.at(-1)), "has ended: succeeded")).toBe(1);
		expect(deliveries(db, "flow_r5")).toEqual(["in_turn"]);
	}, testTime(30_000));

	it("R6: the notice Turn itself failed before any answer: the end is told again by a second notice Turn, and read once", async () => {
		const program = new Program((index) => { if (index === 0) throw new Error("provider is down"); return { text: "I read the end of the Flow." }; });
		const { db, context } = await setup(program);
		flowFacts(db, "flow_r6", "failed");
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await vi.waitFor(() => expect(program.captainRequests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		await settle(context);
		expect(captainTurns(db).map((turn) => turn.status)).toEqual(["failed", "completed"]);
		expect(terminalCommands(db).map((command) => [command.client_command_id, command.status])).toEqual([
			["captain_flow_terminal_flow_r6_1", "applied"], ["captain_flow_terminal_flow_r6_2", "applied"]]);
		expect(deliveries(db, "flow_r6")).toEqual(["notice_turn", "notice_turn"]);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		// The failed Turn's copy is not in the request that answered.
		expect(countIn(requestText(program.captainRequests[1]), "has ended: failed")).toBe(1);
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await settle(context);
		expect(program.captainRequests).toHaveLength(2);
	}, testTime(30_000));

	it("R6: a provider that stays down is not retried forever: after three notices the end is given up and no fourth Turn is created", async () => {
		// Every model request of Captain fails: the provider stays down.
		const program = new Program(() => { throw new Error("provider is down"); });
		const { db, context } = await setup(program);
		flowFacts(db, "flow_down", "failed");
		for (let round = 0; round < 8; round++) {
			deliverCaptainFlowRunTerminalNoticesAndKick(context);
			await settle(context);
		}
		await vi.waitFor(() => expect(captainTurns(db).every((turn) => turn.status === "failed")).toBe(true), { timeout: testTime(10_000), interval: 10 });
		expect(terminalCommands(db).map((command) => command.client_command_id)).toEqual([1, 2, 3].map((n) => `captain_flow_terminal_flow_down_${n}`));
		expect(deliveries(db, "flow_down")).toEqual(["notice_turn", "notice_turn", "notice_turn"]);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		const turns = captainTurns(db).length;
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await settle(context);
		expect(captainTurns(db)).toHaveLength(turns);
	}, testTime(40_000));
});

describe("a notice the user cleared (P4)", () => {
	it("P4: queue.clear of a queued Flow end notice counts as handled: the command is cancelled, no Turn starts, and no new notice is queued later", async () => {
		const program = new Program(() => ({ text: "Noted." }));
		const { db, context } = await setup(program, { run_it: plainGraph() });
		const scope = "conversation:conversation_captain";
		const queueRequest = (type: "queue.hold" | "queue.release" | "queue.clear", id: string) => submitQueueManagementCommand(db, { command_type: type, client_command_id: id, queue_scope: scope,
			expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq } as QueueManagementRequest);
		expect(queueRequest("queue.hold", "hold_p4").kind).toBe("accepted");
		const flowRunId = await userRun(context, "run_it");
		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(terminalCommands(db)).toMatchObject([{ client_command_id: `captain_flow_terminal_${flowRunId}_1`, status: "queued" }]);
		expect(queueRequest("queue.clear", "clear_p4").kind).toBe("accepted");
		expect(terminalCommands(db)).toMatchObject([{ status: "cancelled" }]);
		expect(queueRequest("queue.release", "release_p4").kind).toBe("accepted");
		deliverCaptainFlowRunTerminalNoticesAndKick(context);
		await context.captainInteractionService!.kickCaptainQueue!("conversation_captain");
		await settle(context);
		expect(terminalCommands(db)).toHaveLength(1);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toHaveLength(1);
		expect(program.captainRequests).toHaveLength(0);
		expect(captainTurnCount(db)).toBe(0);
	}, testTime(30_000));
});
