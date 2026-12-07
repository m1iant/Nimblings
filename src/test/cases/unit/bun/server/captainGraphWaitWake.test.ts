import { createModelRequestGate } from "../../../../support/fixtures/server/modelRequestGate.support";
import { postCaptainTurnControlRoute } from "../../../../../server/runtime/commandHandlers";
import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { describe, expect, it, vi } from "vitest";

import { reattachCaptainFlowRunWaiters } from "../../../../../server/captain/captainFlowRunReattach";
import { shutdownProductSessionExecutionWaiters } from "../../../../../server/bootstrap/start";
import { recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import { materializeToolResult, readNormalizedToolResultItemSync, type SessionDbHandle } from "../../../../../storage";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { reopenTempSessionDb, openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// A Captain graph.run returns early with execution_phase "execution" and wake_reason runtime_notice when an Agent it started
// with mode background has finished, while the Flow keeps running; Captain then carries on and the Flow's end is a notice.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly captainRequests: ModelRequest[] = [];
	nodeGate: Promise<void> = Promise.resolve();
	constructor(private readonly respond: (request: ModelRequest, captainCall: number) => Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return new FakeProviderAdapter().capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const isCaptain = input.request.provenance?.actor_id === "actor_captain";
		if (input.request.provenance?.node_run_id) {
			// The Flow's AINode: held until the test lets it finish, then completes the node.
			await this.nodeGate;
			const call = { tool_call_id: "node_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "node done" } as never };
			yield { kind: "tool_call_completed", tool_call: call };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
			return;
		}
		if (isCaptain) this.captainRequests.push(structuredClone(input.request));
		const round = await this.respond(input.request, isCaptain ? this.captainRequests.length : 0);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		const call = { tool_call_id: `call_${this.captainRequests.length}`, tool_id: round.tool, arguments_json: round.args as never };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
	}
}

const VERSION = "wake_graph_version";

function results(db: SessionDbHandle, toolId: string): Array<{ structured: Record<string, unknown> }> {
	const rows = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id=? AND result_item_id IS NOT NULL ORDER BY rowid")
		.all(toolId) as Array<{ result_item_id: string }>;
	return rows.map((row) => materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id)) as never);
}

describe("graph.run from Captain wakes on runtime notices", () => {
	it("returns runtime_notice while the Flow runs; Captain carries on and the Flow's end reaches it later as one notice", async () => {
		const db = await openTempSessionDb();
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		let flowStarted = 0;
		const adapter = new Program(async (request, captainCall) => {
			if (captainCall === 0) {
				// The child Teammate finishes as soon as the Flow is running.
				await new Promise((resolve) => setTimeout(resolve, 600));
				return { text: "child finished" };
			}
			if (captainCall === 1) return { tool: "tool:agent.spawn", args: { prompt: "CHILD-WORK", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } };
			if (captainCall === 2) return { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion(VERSION), graph_version_id: VERSION } };
			if (captainCall === 3) {
				const result = results(db, "tool:graph.run").at(-1)?.structured;
				flowStarted = result ? 1 : 0;
				// The Flow is still running when this runs; Captain carries on without waiting and lets the node finish.
				release();
				return { text: "Carried on." };
			}
			return { text: `Reply ${captainCall}.` };
		});
		const clock = createDeterministicClock({ now: "2026-10-29T00:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const model = { provider_id: "fake", model_id: "captain-graph-wake" };
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
			ids: createDeterministicIdSource("captain-graph-wake"), now: () => clock.tick(), model, graphGeneratorModel: model,
			modelAdapters: [adapter], shellRuntime: "disabled",
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
		});
		adapter.nodeGate = held;
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("slow", { label: "Slow step", context_mode: "fresh", initial_prompt: "Do the slow step." })
			.end("end").edge("s", "start", "slow").edge("e", "slow", "end").build();
		await persistCompiledGraph(db, VERSION, graph);
		try {
			const reply = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
				client_command_id: "client_wake", payload: { message_text: "CAPTAIN-WAKE", conversation_id: "conversation_captain",
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			expect(reply.body).toMatchObject({ status: "completed" });
			// Nothing waits for the Flow; its end is told once, as a notice, when the released node lets it finish.
			await vi.waitFor(() => expect(db.sqlite.prepare("SELECT client_command_id FROM commands WHERE client_command_id LIKE 'captain_flow_terminal_%'").all()).toHaveLength(1), { timeout: testTime(10_000), interval: 20 });
			await context.captainInteractionService!.waitForIdle!();
		} finally {
			release();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(flowStarted).toBe(1);
		const run = results(db, "tool:graph.run")[0]!.structured;
		// The Flow is still running and its end will be reported; no graph.wait is asked for, no attention list.
		expect(run).toMatchObject({ execution_phase: "execution", wake_reason: "runtime_notice", delivery_target: "turn" });
		expect(run.attention).toBeUndefined();
		const runText = String((db.sqlite.prepare(`SELECT json_extract(item.json_body, '$.payload.model_text') AS text FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_id='tool:graph.run'`).get() as { text: string | null }).text);
		expect(runText).toContain("its end will be reported to you");
		expect(runText).not.toContain("call graph.wait");
		expect((db.sqlite.prepare("SELECT status FROM flow_runs ORDER BY rowid DESC LIMIT 1").get() as { status: string }).status).not.toBe("failed");
		// The notice itself reached Captain once, inline, before its next request; there was no graph.wait to return early for it again.
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries").get()).toEqual({ n: 1 });
		expect(results(db, "tool:graph.wait")).toEqual([]);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries WHERE channel='notice_turn'").get()).toEqual({ n: 1 });
	});
	// Resume after startup recovery can read a notice that was queued before host loss.
	it("Resume reads a queued child notice after a sampled graph.run (second context, same process) on a notice queued before the restart", async () => {
		let db = await openTempSessionDb();
		prepareSessionRuntimeStartup(db);
		let releaseChild!: () => void;
		const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
		let releaseNode!: () => void;
		const nodeGate = new Promise<void>((resolve) => { releaseNode = resolve; });
		const adapter = new Program(async (ignoredRequest, captainCall) => {
			if (captainCall === 0) { await childGate; return { text: "child finished" }; }
			if (captainCall === 1) return { tool: "tool:agent.spawn", args: { prompt: "CHILD-WORK", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } };
			if (captainCall === 2) return { text: "Started the child." };
			if (captainCall === 3) return { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion(VERSION), graph_version_id: VERSION } };
			return { text: `Reply ${captainCall}.` };
		});
		adapter.nodeGate = nodeGate;
		const clock = createDeterministicClock({ now: "2026-10-29T00:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const model = { provider_id: "fake", model_id: "captain-graph-wake-restart" };
		const open = () => createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
			ids: createDeterministicIdSource(`captain-graph-wake-restart-${Math.random()}`), now: () => clock.tick(), model, graphGeneratorModel: model,
			modelAdapters: [adapter], shellRuntime: "disabled",
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
		});
		const graph = createGraphFixtureBuilder().start("start")
			.inputNode("slow", { prompt: "Continue?" })
			.end("end").edge("s", "start", "slow").edge("e", "slow", "end").build();
		await persistCompiledGraph(db, VERSION, graph);
		const first = open();
		const send = (context: typeof first, id: string, text: string) => postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
			client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
				requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
		});
		let second: typeof first | undefined;
		let stopWatchingNotice: (() => void) | undefined;
		try {
			expect((await send(first, "client_restart_1", "CAPTAIN-START-CHILD")).body).toMatchObject({ status: "completed" });
			const pending = send(first, "client_restart_2", "CAPTAIN-RUN-GRAPH").catch((error) => error);
			await vi.waitFor(() => expect(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()).toBeTruthy(), { timeout: testTime(15_000), interval: 10 });
			const runInvocation = (db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:graph.run'").get() as { tool_invocation_id: string }).tool_invocation_id;
			// Stop at the committed notice before the live graph.run waiter can consume it.
			const queuedNotice = db.sqlite.prepare("SELECT 1 FROM commands WHERE status='queued' AND client_command_id LIKE 'agent_spawn_notice_%'");
			const commit = db.transactionImmediate!.bind(db);
			let noticeCommitted = false;
			const watchNotice = vi.spyOn(db, "transactionImmediate").mockImplementation(work => {
				const result = commit(work);
				if (!noticeCommitted && queuedNotice.get()) {
					noticeCommitted = true;
					shutdownProductSessionExecutionWaiters(first);
				}
				return result;
			});
			stopWatchingNotice = () => watchNotice.mockRestore();
			releaseChild();
			await vi.waitFor(() => expect(noticeCommitted).toBe(true), { timeout: testTime(15_000), interval: 10 });
			stopWatchingNotice();
			stopWatchingNotice = undefined;
			await first.captainInteractionService?.waitForIdle?.();
			await pending;
			expect((db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(runInvocation) as { result_item_id: string | null }).result_item_id).toBeNull();
			// plan-4 §1/§2: a sampled wait cannot revive itself; Resume opens the conversation.
			await first.agentRuntime?.stop({ timeoutMs: 5_000 });
			db = await reopenTempSessionDb(db);
			prepareSessionRuntimeStartup(db);
			recoverSessionStartup({ db });
			second = open();
			expect(reattachCaptainFlowRunWaiters(second)).toHaveLength(0);
			expect(db.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get(runInvocation)).toEqual({ operation_status: "crashed", outcome: "unknown" });
			const old = db.sqlite.prepare("SELECT turn_id FROM turns WHERE actor_id='actor_captain' AND status='interrupted'").get() as { turn_id: string };
			expect((await postCaptainTurnControlRoute(second, { sessionId: second.sessionId, turnId: old.turn_id }, {
				client_command_id: "resume_queued_child", payload: { conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			}, "resume")).body).toMatchObject({ status: "completed" });
			expect(results(db, "tool:graph.run")).toEqual([]);
			expect(db.sqlite.prepare("SELECT COUNT(*) n FROM agent_spawn_deliveries").get()).toEqual({ n: 1 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 1 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run'").get()).toEqual({ n: 1 });
		} finally {
			stopWatchingNotice?.();
			releaseChild();
			releaseNode();
			await first.agentRuntime?.stop({ timeoutMs: 5_000 });
			await second?.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(60_000));

	// A notice-woken graph.run leaves the Flow running; a later node failure is not another Flow-end notice.
	it("does not send a Flow-end notice for a node failure after a notice-woken graph.run", async () => {
		const db = await openTempSessionDb();
		let waiting = false;
		const held = createModelRequestGate();
		const adapter = new Program(async (request, captainCall) => {
			if (captainCall === 0) { await new Promise((resolve) => setTimeout(resolve, 600)); return { text: "child finished" }; }
			if (captainCall === 1) return { tool: "tool:agent.spawn", args: { prompt: "CHILD-WORK", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } };
			if (captainCall === 2) return { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion(VERSION), graph_version_id: VERSION } };
			if (captainCall === 3) { waiting = true; await held.wait(request); return { tool: "tool:graph.list", args: {} }; }
			return { text: "Still waiting for the Flow end." };
		});
		const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const model = { provider_id: "fake", model_id: "captain-graph-wake-active-turn" };
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
			ids: createDeterministicIdSource("captain-graph-wake-active-turn"), now: () => clock.tick(), model, graphGeneratorModel: model,
			modelAdapters: [adapter], shellRuntime: "disabled",
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
		});
		const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });
		await persistCompiledGraph(db, VERSION, createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
			.inputNode("ask_a", { prompt: "Continue branch A?" })
			.typeScriptNode("bad_a", { label: "Check A", code: `throw new Error("check A failed later");` })
			.inputNode("ask_b", { prompt: "Continue branch B?" })
			.typeScriptNode("join", { code: `return "joined";` }).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "ask_a").edge("ab", "ask_a", "bad_a").edge("fb", "fork", "ask_b")
			.edge("ja", "bad_a", "join", { input_name: named("a").input_name }).edge("jb", "ask_b", "join", { input_name: named("b").input_name }).edge("e", "join", "end").build());
		let flowRunId = "";
		try {
			const submitted = postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
				client_command_id: "client_wake_active", payload: { message_text: "CAPTAIN-WAKE", conversation_id: "conversation_captain",
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			await vi.waitFor(() => expect(waiting).toBe(true), { timeout: testTime(15_000), interval: 10 });
			// The graph.run was woken by the child's notice and left the Flow running.
			expect(results(db, "tool:graph.run")[0]!.structured).toMatchObject({ execution_phase: "execution", wake_reason: "runtime_notice" });
			flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
			// Branch A's questionnaire may not be pending yet while Captain is in the request gate; wait for it.
			const pending = await vi.waitFor(() => {
				const row = db.sqlite.prepare(`SELECT request.input_request_id FROM input_requests request
					JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
					JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
					WHERE node.flow_run_id=? AND node.graph_node_id='ask_a' AND request.status='pending'`).get(flowRunId) as { input_request_id: string } | null;
				expect(row).not.toBeNull();
				return row as { input_request_id: string };
			}, { timeout: testTime(5000), interval: 10 });
			// Branch A's check fails after the request entered its gate, while the Flow still waits on branch B.
			await context.executionControlService!.answerInputRequest({ inputRequestId: pending.input_request_id, answer: "Continue", clientCommandId: "answer_ask_a", requestedBy: { actorId: "actor_captain" } });
			await context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			await vi.waitFor(() => expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM node_runs WHERE graph_node_id='bad_a' AND status='failed'").get()).toEqual({ n: 1 }), { timeout: testTime(5000), interval: 10 });
			held.release();
			expect((await submitted).body).toMatchObject({ status: "completed" });
			expect(results(db, "tool:graph.run")).toHaveLength(1);
			expect((db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status).toBe("waiting_input");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'captain_flow_%'").get()).toEqual({ n: 0 });
		} finally {
			held.release();
			if (flowRunId) await context.executionControlService!.cancelFlowRun({ flowRunId: flowRunId, clientCommandId: "stop_wake_active", requestedBy: { actorId: "actor_captain" } });
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(60_000));
});
