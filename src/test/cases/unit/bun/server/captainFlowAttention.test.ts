import { createModelRequestGate } from "../../../../support/fixtures/server/modelRequestGate.support";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createForegroundRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	runGraphVersionCommand,
	type AppServerContext,
} from "../../../../../server";
import { flowRunTerminalResult } from "../../../../../server/captain/captainFlowRunWait";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../../../../../server/captain/captainFlowTerminalNotices";
import { type JsonValue } from "../../../../../core";
import {
  materializeToolResult, readNormalizedToolResultItemSync, readFlowRunAttentionFactsSync, readCaptainFlowRunWatchSync,
  submitCommand, type SessionDbHandle,
} from "../../../../../storage";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type { ToolResult } from "../../../../../tools";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { drainAppServerRuntime, nodeCommand } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

/**
 * Events in the middle of a Flow (a node
 * failed, an AINode asks, a check runs long) no longer make Captain's graph.run return and no longer queue a notice; there is no
 * graph.wait and nothing watches a Flow. Captain gets the Flow's terminal result (with those events listed) or, for a background Flow,
 * the end notice. Every model response here is scripted against the request it answers; the Flow, its failures, questions and the
 * Captain tool results are real.
 */

type Round = { text: string } | { tool: string; args: JsonValue };
type NodeRound = { text: string } | { tool: string; args: JsonValue };

class Program implements ModelProviderAdapter {
  readonly id = "fake";
  readonly requests: ModelRequest[] = [];
  readonly nodeRequests: ModelRequest[] = [];
  constructor(
    readonly captain: (index: number, request: ModelRequest) => Round | Promise<Round>,
    readonly node: (index: number, request: ModelRequest) => NodeRound = () => ({ text: "unused" }),
  ) {}
  capabilities(model: ModelProviderRef) { return new FakeProviderAdapter().capabilities(model); }
  async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
    const inNode = Boolean(input.request.provenance?.node_run_id);
    const list = inNode ? this.nodeRequests : this.requests;
    const index = list.length;
    list.push(structuredClone(input.request));
    const round = await (inNode ? this.node(index, input.request) : this.captain(index, input.request));
    if ("text" in round) {
      yield { kind: "text_delta", text: round.text };
      yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
      return;
    }
    const call = { tool_call_id: `${inNode ? "node" : "captain"}_call_${index}`, tool_id: round.tool, arguments_json: round.args };
    yield { kind: "tool_call_completed", tool_call: call };
    yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
  }
}

async function setup(program: Program, graphVersionId: string, draft: Parameters<typeof persistCompiledGraph>[2]) {
  const db = await openTempSessionDb();
  const clock = createDeterministicClock({ now: "2026-10-29T00:00:00.000Z", step_ms: 1 });
  await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
  const model = { provider_id: "fake", model_id: "captain-attention-fixture" };
  const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
    db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
    ids: createDeterministicIdSource("captain_attention"), now: () => clock.tick(), model, graphGeneratorModel: model,
    modelAdapters: [program], shellRuntime: "disabled",
  });
  await persistCompiledGraph(db, graphVersionId, draft);
  return { db, context };
}

const backgroundArgs = (version: string): Round => ({ tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion(version), graph_version_id: version, mode: "background" } });
const runArgs = (version: string) => ({ tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion(version), graph_version_id: version } });

function submit(context: AppServerContext, text: string, id = "attention_user_message") {
  return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
    client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
      requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
  });
}

function captainToolResults(db: SessionDbHandle): Array<{ tool_id: string } & ToolResult> {
  const rows = db.sqlite.prepare(`SELECT tool_id, result_item_id FROM tool_invocations
    WHERE tool_id IN ('tool:graph.run','tool:graph.wait') AND result_item_id IS NOT NULL ORDER BY rowid`).all() as Array<{ tool_id: string; result_item_id: string }>;
  return rows.map((row) => ({ tool_id: row.tool_id, ...materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id)) }));
}

function lastStructured(db: SessionDbHandle): Record<string, JsonValue> {
  const results = captainToolResults(db);
  return results.at(-1)?.structured as Record<string, JsonValue>;
}

function flowRun(db: SessionDbHandle) {
  return db.sqlite.prepare("SELECT flow_run_id, status FROM flow_runs ORDER BY rowid DESC LIMIT 1").get() as { flow_run_id: string; status: string } | undefined;
}

async function answerInputNode(context: AppServerContext, flowRunId: string) {
  const input = await vi.waitFor(() => {
    const row = context.db.sqlite.prepare(`SELECT request.input_request_id FROM input_requests request
      JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
      JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
      WHERE node.flow_run_id=? AND request.status='pending'`).get(flowRunId) as { input_request_id: string } | undefined;
    expect(row).toBeTruthy();
    return row!;
  }, { timeout: testTime(5000), interval: 5 });
  expect(await context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue",
    clientCommandId: `answer_${input.input_request_id}`, requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
  await context.flowRuntimeService!.kick({ flowRunId: flowRunId });
}

const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });

/** Branch a fails at once; branch b waits on an InputNode; optionally the step after the join fails. */
function branchFailureDraft(options: { failAfterJoin?: boolean; failBranchB?: boolean; labelA?: string } = {}) {
  const builder = createGraphFixtureBuilder().start("start")
    .typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
    .typeScriptNode("bad_a", { label: options.labelA ?? "Check A", code: `throw new Error("check A found 3 failing cases");` })
    .inputNode("ask_b", { prompt: "Continue branch B?" })
    .typeScriptNode("join", { code: `return JSON.stringify(Object.keys(ctx.inputs).sort().map((name) => name + ":" + ctx.inputs[name].status));` })
    .end("end")
    .edge("s", "start", "fork").edge("fa", "fork", "bad_a").edge("fb", "fork", "ask_b")
    .edge("ja", "bad_a", "join", { input_name: named("a").input_name });
  if (options.failBranchB) {
    builder.typeScriptNode("bad_b", { label: "Check B", code: `throw new Error("check B timed out");` })
      .edge("bb", "ask_b", "bad_b").edge("jb", "bad_b", "join", { input_name: named("b").input_name });
  } else builder.edge("jb", "ask_b", "join", { input_name: named("b").input_name });
  if (options.failAfterJoin) {
    builder.typeScriptNode("final", { label: "Final", code: `throw new Error("final report missing");` })
      .edge("jf", "join", "final").edge("e", "final", "end");
  } else builder.edge("e", "join", "end");
  return builder.build();
}

describe("Captain is told while it waits on a Flow", () => {
  it("delivers a Flow end once before the next request of an active Turn", async () => {
    const held = createModelRequestGate();
    const program = new Program(async (index, request) => {
      if (index === 0) return backgroundArgs("branch_fail");
      if (index === 1) { await held.wait(request); return { tool: "tool:graph.list", args: {} }; }
      if (index === 2) return { tool: "tool:graph.list", args: {} };
      return { text: "Noted the end of the Flow." };
    });
    const { db, context } = await setup(program, "branch_fail", branchFailureDraft());
    const submitted = submit(context, "Run the checks.");
    try {
      await held.entered;
      const run = flowRun(db)!;
      await answerInputNode(context, run.flow_run_id);
      await vi.waitFor(() => expect((db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(run.flow_run_id) as { status: string }).status).toBe("succeeded"), { timeout: testTime(5000), interval: 5 });
      held.release();
      expect((await submitted).body).toMatchObject({ status: "completed" });
      expect(JSON.stringify(program.requests[2]?.input).split("has ended: succeeded")).toHaveLength(2);
      expect(JSON.stringify(program.requests[3]?.input).split("has ended: succeeded")).toHaveLength(2);
      expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE command_type='captain.send_message' AND client_command_id LIKE 'captain_flow_%'").get()).toEqual({ count: 0 });
    } finally { held.release(); }
  }, testTime(30_000));

  // A foreground graph.run does not return for an event in the middle of the Flow (a node failed, an AINode asked); it
  // returns at the Flow's end, listing what happened. Nothing queues a `captain_flow_attention_*` notice and no model call is made meanwhile.
  it("keeps a foreground graph.run waiting through branch failures, queues no attention notice, and returns the terminal result listing them", async () => {
    const program = new Program((index) => index === 0 ? runArgs("three_branches") : { text: "The run ended." });
    const { db, context } = await setup(program, "three_branches", createGraphFixtureBuilder().start("start")
      .typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go", c: "go" });` })
      .typeScriptNode("bad_a", { label: "Check A", code: `throw new Error("check A found 3 failing cases");` })
      .inputNode("ask_b", { prompt: "Continue branch B?" })
      .inputNode("ask_c", { prompt: "Continue branch C?" })
      .typeScriptNode("bad_c", { label: "Check C", code: `throw new Error("check C timed out");` })
      .typeScriptNode("join", { code: `return "joined";` }).end("end")
      .edge("s", "start", "fork").edge("fa", "fork", "bad_a").edge("fb", "fork", "ask_b").edge("fc", "fork", "ask_c").edge("cc", "ask_c", "bad_c")
      .edge("ja", "bad_a", "join", { input_name: named("a").input_name }).edge("jb", "ask_b", "join", { input_name: named("b").input_name })
      .edge("jc", "bad_c", "join", { input_name: named("c").input_name }).edge("e", "join", "end").build());
    const submitted = submit(context, "Run the checks.");
    await vi.waitFor(() => expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_runs WHERE graph_node_id='bad_a' AND status='failed'").get()).toEqual({ count: 1 }), { timeout: testTime(5000), interval: 5 });
    const run = flowRun(db)!;
    const answer = async (graphNodeId: string) => {
      const pending = await vi.waitFor(() => {
        const row = db.sqlite.prepare(`SELECT request.input_request_id FROM input_requests request
          JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
          JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
          WHERE node.flow_run_id=? AND node.graph_node_id=? AND request.status='pending'`).get(run.flow_run_id, graphNodeId) as { input_request_id: string } | undefined;
        expect(row).toBeDefined();
        return row!;
      }, { timeout: testTime(5000), interval: 5 });
      await context.executionControlService!.answerInputRequest({ inputRequestId: pending.input_request_id, answer: "Continue", clientCommandId: `answer_${graphNodeId}`, requestedBy: { actorId: "actor_captain" } });
      await context.flowRuntimeService!.kick({ flowRunId: run.flow_run_id });
    };
    await answer("ask_c");
    await vi.waitFor(() => expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_runs WHERE graph_node_id='bad_c' AND status='failed'").get()).toEqual({ count: 1 }), { timeout: testTime(5000), interval: 5 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Two branches failed and the Flow waits on branch B: Captain's call is still open, no model call, no notice.
    expect(flowRun(db)?.status).toBe("waiting_input");
    expect(captainToolResults(db)).toHaveLength(0);
    expect(program.requests).toHaveLength(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_%'").get()).toEqual({ count: 0 });
    await answer("ask_b");
    expect((await submitted).body).toMatchObject({ status: "completed" });
    expect(flowRun(db)?.status).toBe("succeeded");
    const [terminal] = captainToolResults(db);
    expect(terminal).toMatchObject({ tool_id: "tool:graph.run", ok: true, structured: { execution_phase: "terminal", status: "succeeded", flow_run_id: run.flow_run_id } });
    // What went wrong on the way is listed once with the end.
    const listed = ((terminal?.structured as Record<string, JsonValue>).attention as Array<{ graph_node_id: string }>).map((event) => event.graph_node_id);
    expect(listed).toEqual(expect.arrayContaining(["bad_a", "bad_c"]));
    expect(program.requests).toHaveLength(2);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_%'").get()).toEqual({ count: 0 });
    expect(readCaptainFlowRunWatchSync(db, run.flow_run_id)).toMatchObject({ live: false, terminal_reported_by: "tool" });
    // The page shows the terminal result with its events.
    const page = await readConversationPage(context, "conversation_captain");
    if (page?.status !== "ok") throw new Error("Captain transcript missing");
    const items = page.recent_turns.flatMap((turn) => turn.items);
    const runResult = items.find((item) => item.tool?.tool_id === "tool:graph.run" && item.item_kind === "tool_result")?.tool?.graph_run;
    expect(runResult).toMatchObject({ execution_phase: "terminal", status: "succeeded", flow_run_id: run.flow_run_id, graph_version_id: "three_branches" });
  }, testTime(30_000));

  // A graph.wait call is refused as an unknown tool and waits for nothing; the Flow's end still reaches Captain, once, as a notice.
  it("refuses a graph.wait call, and the background Flow's end still reaches Captain once as a notice", async () => {
    let fixture: Awaited<ReturnType<typeof setup>> | undefined;
    const program = new Program((index): Round => {
      if (index === 0) return backgroundArgs("branch_fail");
      if (index === 1) return { tool: "tool:graph.wait", args: { flow_run_id: flowRun(fixture!.db)!.flow_run_id, after_event_seq: 0 } };
      return { text: index === 2 ? "I will report when it ends." : "The Flow finished." };
    });
    fixture = await setup(program, "branch_fail", branchFailureDraft());
    const { db, context } = fixture;
    expect((await submit(context, "Run the checks.")).body).toMatchObject({ status: "completed" });
    const run = flowRun(db)!;
    const results = captainToolResults(db);
    expect(results.map((result) => [result.tool_id, result.ok])).toEqual([["tool:graph.run", true], ["tool:graph.wait", false]]);
    expect(results[1]?.error?.code).toBe("tool_not_found");
    // The refused call waited for nothing: its Turn ended, the Flow still waits on branch B.
    expect(db.sqlite.prepare(`SELECT COUNT(*) AS count FROM tool_invocations tool JOIN operations operation
      ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:graph.wait' AND operation.operation_status IN ('starting','running')`).get()).toEqual({ count: 0 });
    await vi.waitFor(() => expect(flowRun(db)?.status).toBe("waiting_input"), { timeout: testTime(5000), interval: 5 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_%'").get()).toEqual({ count: 0 });
    await answerInputNode(context, run.flow_run_id);
    await vi.waitFor(() => expect(db.sqlite.prepare("SELECT client_command_id FROM commands WHERE client_command_id LIKE 'captain_flow_%'").all())
      .toEqual([{ client_command_id: `captain_flow_terminal_${run.flow_run_id}_1` }]), { timeout: testTime(5000), interval: 10 });
    await vi.waitFor(() => expect(program.requests).toHaveLength(4), { timeout: testTime(5000), interval: 10 });
  }, testTime(30_000));

  it("gives a Flow with no events one terminal result and nothing else", async () => {
    const program = new Program((index) => index === 0 ? runArgs("plain") : { text: "Done." });
    const { db, context } = await setup(program, "plain", createGraphFixtureBuilder().start("start")
      .typeScriptNode("work", { code: `return "ok";` }).end("end").edge("s", "start", "work").edge("e", "work", "end").build());
    expect((await submit(context, "Run it.")).body).toMatchObject({ status: "completed" });
    const results = captainToolResults(db);
    expect(results.map((result) => [result.tool_id, result.ok])).toEqual([["tool:graph.run", true]]);
    expect(Object.keys(results[0]?.structured as object)).not.toContain("attention");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_%'").get()).toEqual({ count: 0 });
  }, testTime(30_000));

  // The end of a Flow Captain started in the background is told by the Flow end notice.
  // Nothing else is queued for it on the way.
  it("hands the end of a background Flow to Captain as one Flow end notice Turn, and no attention notice for the failure on the way", async () => {
    const program = new Program((index) => {
      if (index === 0) return backgroundArgs("branch_then_final");
      return { text: index === 1 ? "The run started; I will report when it ends." : "The run failed at Final." };
    });
    const { db, context } = await setup(program, "branch_then_final", branchFailureDraft({ failAfterJoin: true }));
    expect((await submit(context, "Run the checks.")).body).toMatchObject({ status: "completed" });
    const run = flowRun(db)!;
    expect(captainToolResults(db).map((result) => (result.structured as Record<string, JsonValue>).execution_phase)).toEqual(["execution"]);
    expect(program.requests).toHaveLength(2);
    // Branch A failed while the Flow waits: no notice and no model call.
    await vi.waitFor(() => expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_runs WHERE graph_node_id='bad_a' AND status='failed'").get()).toEqual({ count: 1 }), { timeout: testTime(5000), interval: 5 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(program.requests).toHaveLength(2);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_attention_%'").get()).toEqual({ count: 0 });
    await answerInputNode(context, run.flow_run_id);
    await vi.waitFor(() => expect(flowRun(db)?.status).toBe("failed"), { timeout: testTime(5000), interval: 5 });
    await vi.waitFor(() => expect(program.requests).toHaveLength(3), { timeout: testTime(5000), interval: 10 });
    await vi.waitFor(() => expect(db.sqlite.prepare("SELECT status FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id WHERE actor.actor_kind='captain' ORDER BY turn.turn_ordinal DESC LIMIT 1").get()).toEqual({ status: "completed" }), { timeout: testTime(5000), interval: 10 });
    const notices = db.sqlite.prepare(`SELECT client_command_id FROM commands WHERE command_type='captain.send_message' AND client_command_id LIKE 'captain_flow_%' ORDER BY rowid`).all() as Array<{ client_command_id: string }>;
    expect(notices).toEqual([{ client_command_id: `captain_flow_terminal_${run.flow_run_id}_1` }]);
    const noticeText = (db.sqlite.prepare(`SELECT item.text_body FROM commands command JOIN conversation_items item
      ON item.item_id=command.input_item_id WHERE command.client_command_id=?`).get(notices[0]!.client_command_id) as { text_body: string }).text_body;
    expect(JSON.stringify(program.requests[2]?.input)).toContain("has ended: failed");
    expect(noticeText).toContain("final report missing");
    deliverCaptainFlowRunTerminalNoticesAndKick(context);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_%'").get()).toEqual({ count: 1 });
    expect(program.requests).toHaveLength(3);
    const page = await readConversationPage(context, "conversation_captain");
    if (page?.status !== "ok") throw new Error("Captain transcript missing");
    const notice = page.recent_turns.flatMap((turn) => [...(turn.input_item ? [turn.input_item] : []), ...turn.items])
      .find((item) => item.runtime_notice?.kind === "flow_terminal")?.runtime_notice;
    expect(notice).toMatchObject({ kind: "flow_terminal", flow_run_id: run.flow_run_id, status: "failed" });
  }, testTime(30_000));

  // The earlier Flow attention notice is gone: an input with such an id is read like any other user input, no card on the Captain page.
  it("shows an input with a captain_flow_attention id as an ordinary input, and the Flow watch ignores it", async () => {
    const program = new Program((index) => index === 0
      ? backgroundArgs("branch_fail")
      : { text: index === 1 ? "Started." : "Read the earlier notice." });
    const { db, context } = await setup(program, "branch_fail", branchFailureDraft());
    expect((await submit(context, "Run the checks.")).body).toMatchObject({ status: "completed" });
    const run = flowRun(db)!;
    await vi.waitFor(() => expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_runs WHERE graph_node_id='bad_a' AND status='failed'").get()).toEqual({ count: 1 }), { timeout: testTime(5000), interval: 5 });
    const facts = readFlowRunAttentionFactsSync(db, run.flow_run_id, { after: 0 });
    const through = Math.max(...facts.map((fact) => fact.event_seq));
    const admitted = submitCommand(db, { command_type: "captain.send_message", client_command_id: `captain_flow_attention_${run.flow_run_id}_${through}_end`,
      conversation_id: "conversation_captain", input: { text: "[Runtime notice, not a user message]\nA node of the Flow failed: Check A." }, now: "2026-01-01T00:00:00.000Z" });
    expect(admitted.kind).not.toBe("rejected");
    await context.captainInteractionService!.kickCaptainQueue!("conversation_captain");
    await vi.waitFor(() => expect(program.requests).toHaveLength(3), { timeout: testTime(5000), interval: 10 });
    await vi.waitFor(() => expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id WHERE actor.actor_kind='captain' AND turn.status NOT IN ('completed','failed','cancelled','interrupted')").get()).toEqual({ count: 0 }), { timeout: testTime(5000), interval: 10 });
    const page = await readConversationPage(context, "conversation_captain");
    if (page?.status !== "ok") throw new Error("Captain transcript missing");
    expect(page.recent_turns.flatMap((turn) => [...(turn.input_item ? [turn.input_item] : []), ...turn.items]).filter((item) => (item.runtime_notice?.kind as string | undefined) === "flow_attention")).toEqual([]);
    // Neither its cursor nor its "and the end" suffix counts as something Captain was told.
    expect(readCaptainFlowRunWatchSync(db, run.flow_run_id)).toMatchObject({ cursor: 0, cursors: [] });
    expect(readCaptainFlowRunWatchSync(db, run.flow_run_id).terminal_reported_by).toBeUndefined();
    await context.executionControlService!.cancelFlowRun({ flowRunId: run.flow_run_id, clientCommandId: "stop_branch_fail", requestedBy: { actorId: "actor_captain" } });
  }, testTime(30_000));

  // An AINode that asks the user in the middle of the Flow no longer ends a foreground graph.run; the page lists the question.
  it.each(["questionnaire", "text"] as const)("keeps graph.run waiting while an AINode asks the user with a %s", async (style) => {
    const program = new Program(
      (index) => index === 0 ? runArgs(`ask_${style}`) : { text: "The run was stopped." },
      () => style === "questionnaire"
        ? { tool: "tool:user.input_request", args: { questions: [{ id: "target", header: "Target", question: "Which target should the planner use?",
            options: [{ label: "Fast (Recommended)", description: "Quicker." }, { label: "Small", description: "Smaller." }] }] } }
        : { text: "Which target should the planner use: fast or small?" },
    );
    const { db, context } = await setup(program, `ask_${style}`, createGraphFixtureBuilder().start("start")
      .aiNode("planner", { label: "Planner", initial_prompt: "Plan the build.", context_mode: "fresh" })
      .end("end").edge("s", "start", "planner").edge("e", "planner", "end").build());
    const submitted = submit(context, "Run the planner.");
    await vi.waitFor(() => expect(program.nodeRequests).toHaveLength(1), { timeout: testTime(5000), interval: 5 });
    await vi.waitFor(() => expect(flowRun(db)?.status).toBe("waiting_input"), { timeout: testTime(5000), interval: 5 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(captainToolResults(db)).toHaveLength(0);
    expect(program.requests).toHaveLength(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_%'").get()).toEqual({ count: 0 });
    await context.executionControlService!.cancelFlowRun({ flowRunId: flowRun(db)!.flow_run_id, clientCommandId: "stop_planner", requestedBy: { actorId: "actor_captain" } });
    expect((await submitted).body).toMatchObject({ status: "completed" });
    expect(captainToolResults(db)).toMatchObject([{ tool_id: "tool:graph.run", structured: { execution_phase: "terminal", status: "cancelled" } }]);
  }, testTime(30_000));

  describe("across a host restart", () => {
    const runProcesses = (modes: string[]) => {
      const artifactRoot = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? "src/test/test-results/captain-flow-attention");
      mkdirSync(artifactRoot, { recursive: true });
      const workspace = mkdtempSync(join(artifactRoot, "attention-"));
      try {
        return modes.map((mode) => {
          const child = spawnSync(process.execPath, [resolve("src/test/support/fixtures/server/captainRunRestartProcess.ts"), workspace, mode], { encoding: "utf8", timeout: 20000 });
          if (child.error || child.status !== 0) throw new Error(`Process fixture ${mode}: ${child.error ?? child.status}\n${child.stderr}\n${child.stdout}`);
          return JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}");
        });
      } finally { rmSync(workspace, { recursive: true, force: true }); }
    };

    it("keeps the sampled wait interrupted and reports the completed Flow with its earlier failure once on Resume", () => {
      const [before, after] = runProcesses(["wait_attention", "recover_attention_together"]);
      expect(before.captainTurns).toEqual([{ status: "waiting_tool" }]);
      expect(before.run).toEqual({ result_item_id: null });
      expect(after.beforeResume).toEqual({ captainTurns: [{ status: "interrupted" }], model_calls: before.counts.model_calls });
      expect(after.runResult).toBeNull();
      expect(after.operation).toEqual({ operation_status: "crashed", outcome: "unknown" });
      expect(after.captainTurns).toEqual([{ status: "interrupted" }, { status: "completed" }]);
      expect(after.captainReply).toEqual({ count: 1 });
      expect(after.deliveredFlowText).toHaveLength(1);
      expect(after.deliveredFlowText[0].text_body).toContain("Check A");
      expect(after.deliveredFlowText[0].text_body).toContain("bad_a");
      expect(after.notices).toEqual([]);
      expect(after.counts).toMatchObject({ flows: 1, run_commands: 1 });
      expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    }, testTime(60_000));
  });
});
