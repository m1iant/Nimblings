import { interruptConversationCommand } from "../../../../../server";
import { describe, expect, it, vi } from "vitest";
import type { AppServerContext } from "../../../../../server";
import { reattachCaptainFlowRunWaiters } from "../../../../../server/captain/captainFlowRunReattach";
import { disposeCaptainFlowRunWaiters } from "../../../../../server/captain/captainFlowRunWait";
import { ExecutionIntentionalYieldError, SESSION_RUNTIME_CLOSING_MESSAGE } from "../../../../../execution";
import { materializeToolResult, readNormalizedToolResultItemSync, readFlowRunTerminalDeliveriesSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// Keep this regression buildable against the old one-argument API as well.
const reattachWithGate: (context: AppServerContext, isClosing?: () => boolean) => Promise<void>[] = reattachCaptainFlowRunWaiters;

async function withWaitingCall(run: (world: AsyncKeepWorld, context: AppServerContext, toolId: string, flowRunId: string, resume: ReturnType<typeof vi.fn>) => Promise<void>) {
	let graph: { graphId: string; graphVersionId: string };
	await withAsyncKeepWorld({ tag: "reattach-boundaries", script: (call) => call.index === 0
		? { tools: [{ tool_call_id: "original_wait", tool_id: "tool:graph.run", arguments_json: { graph_id: graph.graphId, graph_version_id: graph.graphVersionId } }] }
		: { text: "Received." } }, async (world) => {
		graph = await world.saveGraph(createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Continue?" }).end("end").edge("s", "start", "ask").edge("e", "ask", "end").build());
		const pending = world.sendCaptain("Run it.");
		await waitUntil(() => Boolean(world.db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()), "waiting Flow");
		disposeCaptainFlowRunWaiters(world.context);
		await pending;
		await world.waitForCaptainIdle();
		const tool = world.db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:graph.run'").get() as { tool_invocation_id: string };
		const flowRun = world.db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string };
		const resume = vi.fn();
		const context = { ...world.context, captainInteractionService: { ...world.context.captainInteractionService!, resumeAnsweredTurn: resume } };
		try { await run(world, context, tool.tool_invocation_id, flowRun.flow_run_id, resume); }
		finally { vi.restoreAllMocks(); disposeCaptainFlowRunWaiters(context); }
	});
}

function open(world: AsyncKeepWorld, toolId: string) {
	return world.db.sqlite.prepare("SELECT operation_status, result_item_id FROM operations JOIN tool_invocations ON tool_invocation_id=operation_id WHERE operation_id=?").get(toolId);
}

function failWait(context: AppServerContext, error: Error, unreadableStatus = false) {
	const db = context.db;
	const prepare = db.sqlite.prepare.bind(db.sqlite);
	let count = 0;
	const intercepted = (sql: string, ...args: unknown[]) => {
		if (sql.includes("SELECT command.status AS command_status")) { count++; throw error; }
		if (unreadableStatus && count > 0 && /SELECT\s+status\s+FROM\s+flow_runs/i.test(sql)) throw new Error("K32 private status query");
		return Reflect.apply(prepare, db.sqlite, [sql, ...args]);
	};
	const sqlite = new Proxy(db.sqlite, { get: (target, key) => key === "prepare" ? intercepted : Reflect.get(target, key) });
	context.db = new Proxy(db, { get: (target, key) => key === "sqlite" ? sqlite : Reflect.get(target, key) });
	return { count: () => count };
}

describe("K32 reattachment error boundaries", () => {
	// Host-cut recovery no longer enters this legacy path. Preserve its two exact read-error results here.
	for (const unreadableStatus of [false, true]) it(`W0${unreadableStatus ? 2 : 1}: a failed legacy wait preserves its public result without exposing SQL`, () => withWaitingCall(async (world, context, id, flowRun, resume) => {
		const fault = failWait(context, new Error("K32 private SQL SELECT secret_column FROM secret_table"), unreadableStatus);
		await Promise.all(reattachCaptainFlowRunWaiters(context));
		expect(fault.count()).toBe(1);
		const row = open(world, id) as { result_item_id: string };
		const result = materializeToolResult(world.db, readNormalizedToolResultItemSync(world.db, row.result_item_id));
		const text = `Waiting for Flow ${flowRun} failed after the host restarted because its stored state could not be read. ${unreadableStatus ? "The Flow's current status could not be read." : "The Flow's current status is waiting_input."} This wait has ended; the Flow itself was not stopped by this error. Its end will be reported to you separately.`;
		expect(result).toMatchObject({ ok: false, modelText: text });
		expect(result.structured).not.toHaveProperty("execution_phase");
		expect(JSON.stringify(result)).not.toContain("secret_");
		expect(JSON.stringify(result)).not.toContain("private status query");
		expect(world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun)).toEqual({ status: "waiting_input" });
		expect(readFlowRunTerminalDeliveriesSync(world.db, flowRun)).toEqual([]);
		expect(resume).toHaveBeenCalledTimes(1);
		expect(reattachCaptainFlowRunWaiters(context)).toEqual([]);
	}));

	for (const mode of ["disposed", "branded", "closing"] as const) it(`W03/W04: ${mode} yields without a result or resume`, () => withWaitingCall(async (world, context, id, flowRun, resume) => {
		if (mode === "disposed") disposeCaptainFlowRunWaiters(context);
		if (mode === "branded") failWait(context, new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE));
		const closingFault = mode === "closing" ? failWait(context, new Error("must not start a wait while closing")) : undefined;
		await Promise.all(reattachWithGate(context, () => mode === "closing"));
		if (closingFault) expect(closingFault.count()).toBe(0);
		expect(open(world, id)).toMatchObject({ operation_status: "running", result_item_id: null });
		expect(readFlowRunTerminalDeliveriesSync(world.db, flowRun)).toEqual([]);
		expect(resume).not.toHaveBeenCalled();
	}));

	it("W05/W07/W08: write failure leaves an open call; a duplicate scan and retry write one nonterminal failure", () => withWaitingCall(async (world, context, id, flowRun, resume) => {
		const fault = failWait(context, new Error("private SQL failure"));
		const transaction = vi.spyOn(world.db, "transactionImmediate").mockImplementation(() => { throw new Error("result write failed"); });
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const first = reattachCaptainFlowRunWaiters(context);
		expect(reattachCaptainFlowRunWaiters(context)).toEqual([]);
		await Promise.all(first);
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(open(world, id)).toMatchObject({ operation_status: "running", result_item_id: null });
		expect(resume).not.toHaveBeenCalled();
		expect(world.model.requests).toHaveLength(1);
		expect(readFlowRunTerminalDeliveriesSync(world.db, flowRun)).toEqual([]);
		expect(log).toHaveBeenCalled();
		transaction.mockRestore();
		await Promise.all(reattachCaptainFlowRunWaiters(context));
		expect(fault.count()).toBe(2);
		const row = open(world, id) as { result_item_id: string };
		const result = materializeToolResult(world.db, readNormalizedToolResultItemSync(world.db, row.result_item_id));
		expect(result).toMatchObject({ ok: false, structured: { flow_run_id: flowRun, status: "waiting_input" } });
		expect(result.structured).not.toHaveProperty("execution_phase");
		expect(resume).toHaveBeenCalledTimes(1);
		expect(reattachCaptainFlowRunWaiters(context)).toEqual([]);
		expect(readFlowRunTerminalDeliveriesSync(world.db, flowRun)).toEqual([]);
	}));

	it("W06: a successful wait whose write fails is not rewritten as a wait failure", () => withWaitingCall(async (world, context, id, flowRun, resume) => {
		await context.executionControlService!.cancelFlowRun({ flowRunId: flowRun, clientCommandId: "cancel_waited_flow", requestedBy: { actorId: "actor_captain" } });
		const transaction = vi.spyOn(world.db, "transactionImmediate").mockImplementation(() => { throw new Error("write unavailable"); });
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		await Promise.all(reattachCaptainFlowRunWaiters(context));
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(open(world, id)).toMatchObject({ result_item_id: null });
		expect(resume).not.toHaveBeenCalled();
	}));

	it("W07: closing after the committed result prevents Captain resume without undoing that result", () => withWaitingCall(async (world, context, id, flowRun, resume) => {
		failWait(context, new Error("controlled read failure"));
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		let closing = false;
		const transact = world.db.transactionImmediate!.bind(world.db);
		vi.spyOn(world.db, "transactionImmediate").mockImplementation((work) => {
			const result = transact(work); closing = true; return result;
		});
		await Promise.all(reattachWithGate(context, () => closing));
		expect(open(world, id)).toMatchObject({ operation_status: "finished", result_item_id: expect.any(String) });
		expect(resume).not.toHaveBeenCalled();
		expect(readFlowRunTerminalDeliveriesSync(world.db, flowRun)).toEqual([]);
	}));

	it("W07: a terminal Turn fences stale reattachment without a second result", () => withWaitingCall(async (world, context, id, flowRun, resume) => {
		const turn = world.db.sqlite.prepare("SELECT call.turn_id FROM model_calls call JOIN tool_invocations tool ON tool.source_model_call_id=call.model_call_id WHERE tool.tool_invocation_id=?").get(id) as { turn_id: string };
		const pending = reattachCaptainFlowRunWaiters(context);
		expect(await interruptConversationCommand(context, {
			conversationId: "conversation_captain",
			expectedTurnId: turn.turn_id,
			clientCommandId: "stop_before_reattach_settlement",
			requestedBy: { actorId: "actor_captain" }
		})).toMatchObject({ status: "completed" });
		disposeCaptainFlowRunWaiters(context);
		await Promise.all(pending);
		expect(open(world, id)).toMatchObject({ result_item_id: null });
		expect(resume).not.toHaveBeenCalled();
		expect(reattachCaptainFlowRunWaiters(context)).toEqual([]);
		expect(readFlowRunTerminalDeliveriesSync(world.db, flowRun)).toEqual([]);
	}));
});
