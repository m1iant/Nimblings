import { interruptConversationCommand } from "../../../../../server";
import { graphSourceArgs } from "../../../../support/builders/graphSource";
import { describe, expect, it, vi } from "vitest";
import {
  createAppServerContextWithoutCaptain, createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts,
  postCaptainUserMessageRoute, postGraphPreviewConfirmRoute, type AppServerContext,
} from "../../../../../server";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { readOperationDetail, readOperationDetailAtEventSeq } from "../../../../../server/operations/operationShell";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../../../../../server/captain/captainFlowTerminalNotices";
import { createConfiguredSkillContextFactory } from "../../../../../server/operations/skillCapability";
import type { JsonValue } from "../../../../../core";
import { cancelQueuedCommand, materializeToolResult, readNormalizedToolResultItemSync, readSessionExecutionStateSync, submitCommand, type SessionDbHandle } from "../../../../../storage";
import {
    type AdapterStreamInput,
    type ModelProviderAdapter,
    type ModelProviderRef,
    type ModelRequest,
    type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { drainAppServerRuntime, writeSkillFile } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { createFlowRunAdmission } from "../../../../../execution/flowRuns/flowRunAdmission";
import { createTypeScriptExecutionService } from "../../../../../typescriptExecution";
import { executeCaptainFlowRun } from "../../../../../server/captain/captainFlowRun";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { postFlowRunRoute, postRecoveryCancelRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { loadSkillCaptainConfig } from "../../../../support/fixtures/server/configuredSkillContext.support";

type Round = { text: string } | { tool: string; args: JsonValue };
class CaptainProgram implements ModelProviderAdapter {
  readonly id = "fake";
  readonly requests: ModelRequest[] = [];
  constructor(readonly next: (index: number, request: ModelRequest) => Round | Promise<Round>) {}
  capabilities(model: ModelProviderRef) { return new FakeProviderAdapter().capabilities(model); }
  async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
    const index = this.requests.length;
    this.requests.push(structuredClone(input.request));
    const round = await this.next(index, input.request);
    if ("text" in round) {
      yield { kind: "text_delta", text: round.text };
      yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
    } else {
      const call = { tool_call_id: `call_${index}`, tool_id: round.tool, arguments_json: round.args };
      yield { kind: "tool_call_completed", tool_call: call };
      yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
    }
  }
}

class RecoverableFlowProgram extends CaptainProgram {
  flowCalls = 0;
  override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
    if (!input.request.provenance?.node_run_id) { yield* super.stream(input); return; }
    this.flowCalls++;
    if (this.flowCalls === 1) {
      yield { kind: "failed", error: { code: "provider_bad_request", message: "The isolated AINode needs recovery.", retryable: false, provider_id: "fake", model_id: input.request.model.model_id } };
    } else {
      const call = { tool_call_id: `complete_${this.flowCalls}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "Recovered execution completed." } };
      yield { kind: "tool_call_completed", tool_call: call };
      yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
    }
  }
}

function revision(fail: boolean): JsonValue {
  const draft = createGraphFixtureBuilder().start("start_1")
    .typeScriptNode("work_1", { code: fail ? 'throw new Error("fixture file unavailable");' : 'return "repaired";' })
    .end("end_1").edge("start_work", "start_1", "work_1").edge("work_end", "work_1", "end_1").build();
  return { name: "Repair fixture", execution_profile: { rerun: "safe", recovery: "resume", reason: "No external writes" },
    draft_graph: draft as unknown as JsonValue };
}

async function setup(program: CaptainProgram, skills = false, reopened?: SessionDbHandle) {
  const db = reopened ?? await openTempSessionDb();
  const clock = createDeterministicClock({ now: "2026-09-11T00:00:00.000Z", step_ms: 1 });
  const ids = createDeterministicIdSource("captain_repair");
  await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
  let contextFactory: Awaited<ReturnType<typeof createConfiguredSkillContextFactory>> | undefined;
  if (skills) {
    mkdirSync(join(db.session.project_root, ".nimblings"), { recursive: true });
    writeFileSync(join(db.session.project_root, ".nimblings", "project.json"), JSON.stringify({ skills: {
      roots: [".nimblings/skills"],
    } }));
    writeSkillFile(db.session.project_root, "artifact-auditor", { description: "Review generated artifacts for required contents.",
      body: "SKILL_BODY_UNIQUE: check the artifact's required contents." });
    contextFactory = await createConfiguredSkillContextFactory({ db, projectRoot: db.session.project_root, skillCaptainConfig: await loadSkillCaptainConfig(db.session.project_root) });
  }
  const model = { provider_id: "fake", model_id: "captain-repair-fixture" };
  const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
    db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
    ids, now: () => clock.tick(), model, graphGeneratorModel: model, contextFactory,
    modelAdapters: [program],
    shellRuntime: "disabled",
  });
  return { db, context };
}

async function submit(context: AppServerContext, text: string) {
  return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
    client_command_id: "repair_user_message", payload: { message_text: text,
      conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
  });
}

async function latest(context: AppServerContext) {
  const previews = await context.graphPreviewStore!.listBySession(context.sessionId);
  const value = previews.sort((a, b) => b.revision_ordinal - a.revision_ordinal)[0];
  if (!value) throw new Error("No real Graph authoring result.");
  return value;
}

async function runDraft(context: AppServerContext): Promise<Round> {
  const value = await latest(context);
  return { tool: "tool:graph.run", args: { graph_id: value.graph_id,
    graph_preview_id: value.graph_preview_id, preview_hash: value.preview_hash } };
}

function waitingDraft() {
  return createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Continue?" }).end("end")
    .edge("ask", "start", "ask").edge("finish", "ask", "end").build();
}

async function blockingFixture(draft: ReturnType<typeof waitingDraft>, options: { followupTool?: boolean } = {}) {
  const program = new CaptainProgram((index): Round => index === 0
    ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("blocking"), graph_version_id: "blocking" } }
    : options.followupTool && index === 1 ? { tool: "tool:graph.list", args: {} }
    : { text: "The requested Run returned its actual result." });
  const fixture = await setup(program);
  await persistCompiledGraph(fixture.db, "blocking", draft);
  return { ...fixture, program };
}

async function waitForFlow(context: AppServerContext, status: string) {
  let row: { flow_run_id: string; status: string } | undefined;
  await vi.waitFor(() => {
    row = context.db.sqlite.prepare("SELECT flow_run_id, status FROM flow_runs ORDER BY rowid DESC LIMIT 1").get() as typeof row;
    expect(row?.status).toBe(status);
  }, { timeout: testTime(5000), interval: 5 });
  return row!;
}

async function answerWaiting(context: AppServerContext, flowRunId: string) {
  const input = context.db.sqlite.prepare("SELECT request.input_request_id FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id WHERE node.flow_run_id=? AND request.status='pending'").get(flowRunId) as { input_request_id: string };
  expect(await context.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue", clientCommandId: `answer_${input.input_request_id}`, requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
  await context.flowRuntimeService!.kick({ flowRunId: flowRunId });
}

function runResults(db: SessionDbHandle) {
  const rows = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id='tool:graph.run' AND result_item_id IS NOT NULL ORDER BY rowid").all() as Array<{ result_item_id: string }>;
  return rows.map((row) => materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id)));
}

function captainRunCoordinate(db: SessionDbHandle) {
  const row = db.sqlite.prepare(`SELECT call.turn_id, call.model_call_id, json_extract(source.json_body,'$.model_tool_call_id') AS model_tool_call_id
    FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
    JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id WHERE tool.tool_id='tool:graph.run' ORDER BY tool.rowid DESC LIMIT 1`).get() as { turn_id: string; model_call_id: string; model_tool_call_id: string };
  return { turnId: row.turn_id, modelCallId: row.model_call_id, modelToolCallId: row.model_tool_call_id };
}

describe("Captain Flow execution and exception repair", () => {
  const runRestartProcesses = (modes: string[]) => {
    const artifactRoot = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? "src/test/test-results/captain-flow-repair");
    mkdirSync(artifactRoot, { recursive: true });
    const workspace = mkdtempSync(join(artifactRoot, "waiter-"));
    try {
      const receipts = modes.map((mode) => {
        const child = spawnSync(process.execPath, [resolve("src/test/support/fixtures/server/captainRunRestartProcess.ts"), workspace, mode], { encoding: "utf8", timeout: 15000 });
        if (child.error || child.status !== 0) throw new Error(`Process fixture ${mode}: ${child.error ?? child.status}\n${child.stderr}\n${child.stdout}`);
        return JSON.parse(child.stdout.trim());
      });
      console.log(`Captain waiter process fixture: ${workspace}; exited PIDs ${receipts.map(receipt => receipt.pid).join(", ")}; no listeners; removed after assertions.`);
      return receipts;
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  };

  it.each(["wait", "shutdown_input"])("interrupts the old Captain graph.run on host loss after %s; Continue finishes the same Flow without reviving Captain", (mode) => {
    const [before, after] = runRestartProcesses([mode, "recover"]);
    expect(before.pid).not.toBe(after.pid);
    expect(before.captainTurns).toEqual([{ status: "waiting_tool" }]);
    expect(before.run).toEqual({ result_item_id: null });
    expect(before.flow.status).toBe("waiting_input");
    expect(before.operation).toMatchObject({ operation_status: "running", outcome: null });
    if (mode !== "wait") expect(before.shutdownMs).toBeLessThan(2000);
    // Host loss fences the original call. Continue keeps Flow identity without reviving Captain.
    expect(after.flow).toEqual({ ...before.flow, status: "succeeded" });
    expect(after.operation).toEqual({ operation_status: "crashed", outcome: "unknown" });
    expect(after.runResult).toBeNull();
    expect(after.run).toEqual({ result_item_id: null });
    expect(after.captainTurns).toEqual([{ status: "interrupted" }]);
    expect(after.captainReply).toEqual({ count: 0 });
    // One Flow and one Run Command, with no automatic Captain model call.
    expect(after.counts).toEqual({ flows: 1, model_calls: before.counts.model_calls, run_commands: 1 });
    expect(after.integrity).toEqual([{ integrity_check: "ok" }]);
    expect(after.foreignKeys).toEqual([]);
  }, testTime(45_000));

  it("keeps the interrupted Captain call immutable when its Flow finishes and the host reopens repeatedly", () => {
    const [before, finished, resumed, again] = runRestartProcesses(["wait", "finish_flow_only", "recover", "recover"]);
    expect(before.captainTurns).toEqual([{ status: "waiting_tool" }]);
    // The Flow ended after the old Captain call was fenced; that call gets no late result.
    expect(finished.flow).toEqual({ ...before.flow, status: "succeeded" });
    expect(finished.captainTurns).toEqual([{ status: "interrupted" }]);
    expect(finished.operation).toEqual({ operation_status: "crashed", outcome: "unknown" });
    expect(finished.run).toEqual({ result_item_id: null });
    expect(resumed.captainTurns).toEqual([{ status: "interrupted" }]);
    expect(resumed.operation).toEqual({ operation_status: "crashed", outcome: "unknown" });
    expect(resumed.captainReply).toEqual({ count: 0 });
    // A further restart finds nothing to hand back and repeats no work.
    expect(again.run).toEqual(resumed.run);
    expect(again.counts).toEqual(resumed.counts);
    expect(again.captainReply).toEqual({ count: 0 });
    expect(again.counts).toEqual({ flows: 1, model_calls: before.counts.model_calls, run_commands: 1 });
  }, testTime(60_000));

  it("waits through an InputNode and pause, publishes one real success, and permits ordinary follow-up tools", async () => {
    const fixture = await blockingFixture(waitingDraft(), { followupTool: true });
    const submitted = submit(fixture.context, "Run and inspect the result.");
    const flowRun = await waitForFlow(fixture.context, "waiting_input");
    const waitingPage = await readConversationPage(fixture.context, "conversation_captain");
    if (waitingPage?.status !== "ok") throw new Error("Captain transcript missing");
    const waitingRun = waitingPage?.recent_turns.flatMap(turn => turn.items).find(item => item.tool?.tool_id === "tool:graph.run")?.tool?.operation;
    expect(waitingRun?.graph_run).toMatchObject({ execution_phase: "execution", status: "waiting_input", flow_run_id: flowRun.flow_run_id });
    expect(waitingRun?.operation_status).toBe("running");
    const detail = await readOperationDetail(fixture.context, waitingRun!.operation_id);
    expect(detail.status === "ok" && detail.operation.graph_run).toEqual(waitingRun?.graph_run);
    const boundary = (fixture.db.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events").get() as {seq: number}).seq;
    const historical = await readOperationDetailAtEventSeq(fixture.context, waitingRun!.operation_id, boundary);
    expect(historical.status === "ok" && historical.operation.graph_run).toBeUndefined();
    expect(fixture.program.requests).toHaveLength(1);
    expect(runResults(fixture.db)).toEqual([]);
    expect(await fixture.context.executionControlService!.pauseFlowRun({ flowRunId: flowRun.flow_run_id, clientCommandId: "pause_flow", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
    const pausedKick = fixture.context.flowRuntimeService!.kick({ flowRunId: flowRun.flow_run_id });
    await waitForFlow(fixture.context, "paused");
    expect(runResults(fixture.db)).toEqual([]);
    expect(fixture.program.requests).toHaveLength(1);
    expect(await fixture.context.executionControlService!.resumeFlowRun({ flowRunId: flowRun.flow_run_id, clientCommandId: "continue_flow", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
    await pausedKick;
    await answerWaiting(fixture.context, flowRun.flow_run_id);
    expect((await submitted).body).toMatchObject({ status: "completed" });
    expect(runResults(fixture.db)).toMatchObject([{ ok: true, structured: { execution_phase: "terminal", status: "succeeded", flow_run_id: flowRun.flow_run_id } }]);
    const page = await readConversationPage(fixture.context, "conversation_captain");
    if (page?.status !== "ok") throw new Error("Captain transcript missing");
    const publishedRun = page.recent_turns.flatMap(turn => turn.items).find(item => item.tool?.tool_id === "tool:graph.run" && item.item_kind === "tool_result")?.tool;
    expect(publishedRun?.graph_run).toEqual({ execution_phase: "terminal", status: "succeeded", graph_id: testGraphIdForVersion("blocking"), flow_run_id: flowRun.flow_run_id });
    expect(publishedRun?.detail).toBeUndefined(); // Collapsed rows read summaries; payload belongs to Operation Detail.
    expect(publishedRun?.detail_availability).toBe("available");
    expect(fixture.program.requests).toHaveLength(3);
    expect(fixture.db.sqlite.prepare("SELECT tool_id FROM tool_invocations ORDER BY rowid").all()).toEqual([{ tool_id: "tool:graph.run" }, { tool_id: "tool:user.input_request" }, { tool_id: "tool:graph.list" }]);
  }, testTime(30_000));

  it("settles Session Pause to paused while Captain waits on the Flow its graph.run started", async () => {
    const fixture = await blockingFixture(waitingDraft());
    const submitted = submit(fixture.context, "Run this Graph.");
    const flowRun = await waitForFlow(fixture.context, "waiting_input");
    // Captain's graph.run is still running: it waits for this Flow to end.
    expect(fixture.db.sqlite.prepare("SELECT operation.operation_status FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:graph.run'").get())
      .toEqual({ operation_status: "running" });
    await postSessionExecutionControlRoute(fixture.context, { sessionId: fixture.context.sessionId, action: "pause" },
      { client_command_id: "pause_while_waiting", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } } });
    expect(readSessionExecutionStateSync(fixture.db).status).toBe("paused");
    await postSessionExecutionControlRoute(fixture.context, { sessionId: fixture.context.sessionId, action: "continue" },
      { client_command_id: "continue_after_wait", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } } });
    expect(readSessionExecutionStateSync(fixture.db).status).toBe("running");
    await answerWaiting(fixture.context, flowRun.flow_run_id);
    await submitted;
    expect(runResults(fixture.db)).toMatchObject([{ ok: true, structured: { status: "succeeded", flow_run_id: flowRun.flow_run_id } }]);
  }, testTime(30_000));

  it("returns the actual cancelled Flow result without queueing a repair or restarting", async () => {
    const fixture = await blockingFixture(waitingDraft());
    const submitted = submit(fixture.context, "Run this Graph.");
    const flowRun = await waitForFlow(fixture.context, "waiting_input");
    await fixture.context.executionControlService!.cancelFlowRun({ flowRunId: flowRun.flow_run_id, clientCommandId: "stop_flow", requestedBy: { actorId: "actor_captain" } });
    await submitted;
    expect(runResults(fixture.db)).toMatchObject([{ ok: false, error: { code: "graph_run_cancelled" }, structured: { execution_phase: "terminal", status: "cancelled", flow_run_id: flowRun.flow_run_id } }]);
    deliverCaptainFlowRunTerminalNoticesAndKick(fixture.context);
    expect(fixture.program.requests).toHaveLength(2);
    expect(fixture.db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "cancelled" }]);
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_failure_%'").get()).toEqual({ count: 0 });
  }, testTime(30_000));

  it("returns the failed Flow result before accepting a request to create another Graph", async () => {
    const message = "Abandon the old run. Create another Graph with the updated instructions; do not run it yet.";
    const program = new RecoverableFlowProgram((index, request): Round => {
      if (index === 0) return { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("abandoned"), graph_version_id: "abandoned" } };
      if (index === 1) {
        expect(JSON.stringify(request)).toContain("graph_run_failed");
        return { text: "The old run failed." };
      }
      if (index === 2) {
        expect(JSON.stringify(request)).toContain(message);
        return { tool: "tool:graph.create", args: graphSourceArgs(revision(false)) };
      }
      return { text: "The replacement Graph is ready without starting another run." };
    });
    const { context, db } = await setup(program);
    await persistCompiledGraph(db, "abandoned", createGraphFixtureBuilder().start("start")
      .aiNode("work", { initial_prompt: "Finish this isolated task.", context_mode: "fresh" }).end("end")
      .edge("work", "start", "work").edge("finish", "work", "end").build());
    const submitted = submit(context, "Run the old Graph.");
    const flowRun = await waitForFlow(context, "failed");
    await submitted;
    expect(runResults(db)).toMatchObject([{ ok: false, error: { code: "graph_run_failed" }, structured: { status: "failed", flow_run_id: flowRun.flow_run_id } }]);
    const followup = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
      client_command_id: "replacement_graph_message", payload: { message_text: message,
        conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
    });
    expect(followup.body).toMatchObject({ status: "completed" });
    expect(program.requests).toHaveLength(4);
    expect(program.flowCalls).toBe(1);
    expect(db.sqlite.prepare("SELECT flow_run_id,status FROM flow_runs").all()).toEqual([{ flow_run_id: flowRun.flow_run_id, status: "failed" }]);
    const graphs = db.sqlite.prepare("SELECT graph_id FROM graphs").all() as Array<{ graph_id: string }>;
    expect(graphs).toHaveLength(2);
    expect(graphs.some(graph => graph.graph_id === testGraphIdForVersion("abandoned"))).toBe(true);
    expect((await latest(context)).graph_id).not.toBe(testGraphIdForVersion("abandoned"));
    deliverCaptainFlowRunTerminalNoticesAndKick(context);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_failure_%'").get()).toEqual({ count: 0 });
  }, testTime(30_000));

  it("detaches on Captain Interrupt while the independently controlled Flow can still finish", async () => {
    const fixture = await blockingFixture(waitingDraft());
    const submitted = submit(fixture.context, "Run this Graph.");
    const flowRun = await waitForFlow(fixture.context, "waiting_input");
    const captainCoordinate = captainRunCoordinate(fixture.db);
    await interruptConversationCommand(fixture.context, {
        conversationId: "conversation_captain",
        expectedTurnId: captainCoordinate.turnId,
        clientCommandId: "stop_captain_waiter",
        requestedBy: { actorId: "actor_captain" }
    });
    await submitted;
    expect(fixture.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.flow_run_id)).toEqual({ status: "waiting_input" });
    await answerWaiting(fixture.context, flowRun.flow_run_id);
    expect(fixture.db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
    expect(fixture.program.requests).toHaveLength(1);
    expect(runResults(fixture.db)).toEqual([]);
    expect(fixture.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(captainCoordinate.turnId)).toEqual({ status: "interrupted" });
  }, testTime(30_000));

  // This used to be "waits for queued admission, preserves duplicates, and handles complete/cancel before another Flow
  // finishes": a Captain run behind an active Flow was a queued Command the Captain call waited for (and could duplicate or cancel). It is refused
  // at the call now, so there is nothing to wait for, to duplicate or to cancel: Captain's next request says why, no Command exists, and the
  // other Flow is untouched. (That a Captain run is accepted once nothing is active is covered by captain-graph-run-call-time-admission.)
  it("refuses a Captain run at the call while another Flow is active: Captain is told why, nothing is queued, the other Flow is untouched", async () => {
    const fixture = await blockingFixture(createGraphFixtureBuilder().start("start").end("end").edge("end", "start", "end").build());
    await persistCompiledGraph(fixture.db, "busy_first", waitingDraft());
    const first = await fixture.context.flowRunService.startGraphVersionRun({ graphVersionId: "busy_first", clientCommandId: "busy_first", requestedBy: { actorId: "actor_captain" } });
    await fixture.context.flowRuntimeService!.kick({ flowRunId: first.flowRunId });
    await submit(fixture.context, "Run the second Graph.");
    await vi.waitFor(() => expect(fixture.program.requests).toHaveLength(2), { timeout: testTime(5000), interval: 5 });
    expect(JSON.stringify(fixture.program.requests[1])).toContain("active_flow_run_exists");
    expect(JSON.stringify(fixture.program.requests[1])).toContain(first.flowRunId);
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_run_%'").get()).toEqual({ count: 0 });
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs WHERE graph_snapshot_id='blocking'").get()).toEqual({ count: 0 });
    expect(runResults(fixture.db)).toHaveLength(1);
    expect(fixture.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(first.flowRunId)).toEqual({ status: "waiting_input" });
    await fixture.context.executionControlService!.cancelFlowRun({ flowRunId: first.flowRunId, clientCommandId: "cleanup_busy", requestedBy: { actorId: "actor_captain" } });
  }, testTime(30_000));

  it("fences admission when Captain Interrupt commits while Teammate preflight is awaiting", async () => {
    const fixture = await blockingFixture(createGraphFixtureBuilder().start("start").end("end").edge("end", "start", "end").build());
    let entered = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const admission = createFlowRunAdmission({ db: fixture.db, teammateGraphRefValidator: async () => {
      entered = true; await held; return { ok: true };
    } });
    fixture.context.flowRunService = { startGraphVersionRun: admission.startExactFlowRun, startSelectedFlowRun: admission.startSelectedFlowRun };
    const submitted = submit(fixture.context, "Run the Graph.");
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: testTime(5000), interval: 5 });
    const captainCoordinate = captainRunCoordinate(fixture.db);
    await interruptConversationCommand(fixture.context, {
        conversationId: "conversation_captain",
        expectedTurnId: captainCoordinate.turnId,
        clientCommandId: "stop_before_admission",
        requestedBy: { actorId: "actor_captain" }
    });
    release();
    await submitted;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE command_type='graph.run'").get()).toEqual({ count: 0 });
    expect(fixture.program.requests).toHaveLength(1);
  }, testTime(30_000));

  it.each(["exact", "selected"] as const)("fences %s continuation admission when Captain Interrupt commits while variables are recomputed", async (mode) => {
    let parentAttempt = "";
    const program = new CaptainProgram((index): Round => index === 0
      ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("blocking"), ...(mode === "exact" ? { graph_version_id: "blocking" } : {}), continue_from_node_run_id: parentAttempt } }
      : { text: "The requested Run returned its actual result." });
    const fixture = await setup(program);
    await persistCompiledGraph(fixture.db, "blocking", createGraphFixtureBuilder({ contract: { variables: [{ name: "count", type: "number", initial: 0 }] } }).start("start")
      .typeScriptNode("work", { code: `ctx.variables.set("count", 1); return "worked";`, writes_variables: ["count"] }).end("end")
      .edge("s", "start", "work").edge("e", "work", "end").build());
    const parent = await fixture.context.flowRunService.startGraphVersionRun({ graphVersionId: "blocking", clientCommandId: "parent_run", requestedBy: { actorId: "actor_captain" } });
    expect(await drainAppServerRuntime(fixture.context, parent.flowRunId)).toBe("succeeded");
    parentAttempt = (fixture.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='work'").get(parent.flowRunId) as { node_run_id: string }).node_run_id;
    // Restoring a Run recorded before writes were kept, from before its last write, reruns its TypeScript; hold that rerun.
    const triggers = ["flow_runs_lifecycle_before_update", "typescript_executions_lifecycle_before_update"].map((name) =>
      (fixture.db.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql: string }).sql);
    for (const name of ["flow_runs_lifecycle_before_update", "typescript_executions_lifecycle_before_update"]) fixture.db.sqlite.exec(`DROP TRIGGER ${name}`);
    fixture.db.sqlite.prepare("UPDATE flow_runs SET start_variables_json=NULL WHERE flow_run_id=?").run(parent.flowRunId);
    fixture.db.sqlite.prepare("UPDATE typescript_executions SET variable_writes_json=NULL WHERE node_run_id=?").run(parentAttempt);
    for (const sql of triggers) fixture.db.sqlite.exec(sql);
    let entered = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const real = createTypeScriptExecutionService();
    const admission = createFlowRunAdmission({ db: fixture.db, typescript: { ...real, async runTypeScriptNode(request) {
      entered = true; await held; return real.runTypeScriptNode(request);
    } } });
    let admitted: Promise<unknown> = Promise.resolve();
    fixture.context.flowRunService = {
      startGraphVersionRun: (request) => { const started = admission.startExactFlowRun(request); admitted = started; return started; },
      startSelectedFlowRun: (request) => { const started = admission.startSelectedFlowRun(request); admitted = started; return started; },
    };
    const submitted = submit(fixture.context, "Continue the Run.");
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: testTime(5000), interval: 5 });
    const captainCoordinate = captainRunCoordinate(fixture.db);
    await interruptConversationCommand(fixture.context, {
        conversationId: "conversation_captain",
        expectedTurnId: captainCoordinate.turnId,
        clientCommandId: "stop_during_recompute",
        requestedBy: { actorId: "actor_captain" }
    });
    release();
    await submitted;
    // Admission recomputes in a child process; judge only after it returns.
    await admitted;
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 1 });
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE command_type='graph.run'").get()).toEqual({ count: 1 });
  }, testTime(30_000));

  it("finishes graph.run with the original failed Flow and Restart creates a distinct Run", async () => {
    const program = new RecoverableFlowProgram((index): Round => index === 0
      ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("recoverable"), graph_version_id: "recoverable" } }
      : { text: "The original execution failed." });
    const fixture = await setup(program);
    await persistCompiledGraph(fixture.db, "recoverable", createGraphFixtureBuilder().start("start")
      .aiNode("work", { initial_prompt: "Finish this isolated task.", context_mode: "fresh" }).end("end")
      .edge("work", "start", "work").edge("finish", "work", "end").build());
    await submit(fixture.context, "Run and await this Flow.");
    const flowRun = await waitForFlow(fixture.context, "failed");
    const original = runResults(fixture.db);
    expect(original).toMatchObject([{ ok: false, error: { code: "graph_run_failed" }, structured: { status: "failed", flow_run_id: flowRun.flow_run_id } }]);
    expect(program.requests).toHaveLength(2);
    const control = { flowRunId: flowRun.flow_run_id, clientCommandId: "restart_failed_flow", requestedBy: { actorId: "actor_captain" } };
    expect(await fixture.context.executionControlService!.restartFlowRun(control)).toMatchObject({ status: "completed" });
    const command = fixture.db.sqlite.prepare("SELECT applied_flow_run_id FROM commands WHERE client_command_id='restart_failed_flow'").get() as { applied_flow_run_id: string };
    expect(command.applied_flow_run_id).not.toBe(flowRun.flow_run_id);
    await vi.waitFor(async () => expect(await drainAppServerRuntime(fixture.context, command.applied_flow_run_id)).toBe("succeeded"), { timeout: testTime(5000), interval: 10 });
    expect(runResults(fixture.db)).toEqual(original);
    expect(program.flowCalls).toBe(2);
    expect(fixture.db.sqlite.prepare("SELECT status FROM flow_runs ORDER BY rowid").all()).toEqual([{ status: "failed" }, { status: "succeeded" }]);
  }, testTime(30_000));

  it("does not run an unconfirmed structural selection, including queued application, while exact Snapshot Run still works", async () => {
    const { context, db } = await setup(new CaptainProgram(() => ({ text: "No runtime model required." })));
    const service = context.graphRevisionService!;
    const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };
    const requester = { kind: "captain_tool" as const, captain_conversation_id: "conversation_captain", captain_turn_id: "fixture_turn", tool_invocation_id: "fixture_tool" };
    const first = await service.create({ revision: revision(false) as never, actor, requester, coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 } });
    const second = await service.update({ graph_id: first.graph.graph_id, base_preview_id: first.preview.graph_preview_id, base_preview_hash: first.preview.preview_hash, revision: revision(false) as never, actor, requester });
    const selected = await postFlowRunRoute(context, { sessionId: context.sessionId }, { client_command_id: "unconfirmed_selected", payload: { graph_id: first.graph.graph_id, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
    expect(selected.body).toMatchObject({ status: "failed" });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
    const queued = submitCommand(db, { command_type: "graph.run", client_command_id: "previously_queued_selected", graph_id: first.graph.graph_id });
    if (queued.kind !== "accepted") throw new Error("Expected queued fixture admission");
    expect(createFlowRunAdmission({ db }).applyFlowRunCommand(queued.command.command_id)).toMatchObject({ status: "failed", failure_code: "graph_stale" });
    const explicit = await context.flowRunService.startGraphVersionRun({ graphId: first.graph.graph_id, graphVersionId: first.preview.graph_snapshot_id, clientCommandId: "exact_unconfirmed_snapshot", requestedBy: { actorId: "actor_captain" } });
    expect(explicit.status).toBe("accepted");
    expect(await drainAppServerRuntime(context, explicit.flowRunId)).toBe("succeeded");
    expect((await postGraphPreviewConfirmRoute(context, { sessionId: context.sessionId }, { client_command_id: "confirm_second", payload: {
      graph_id: first.graph.graph_id, preview_id: second.preview.graph_preview_id, preview_hash: second.preview.preview_hash,
      confirmed: true, source: "webui_graph_preview_confirm", requested_by: { actor_id: actor.actor_id },
    } })).body).toMatchObject({ status: "completed" });
    await service.update({ graph_id: first.graph.graph_id, base_preview_id: second.preview.graph_preview_id, base_preview_hash: second.preview.preview_hash, revision: revision(false) as never, actor, requester });
    const selectedOld = await context.flowRunService.startSelectedFlowRun!({ graphId: first.graph.graph_id, clientCommandId: "confirmed_old_selection", requestedBy: { actorId: actor.actor_id } });
    expect(selectedOld.status).toBe("accepted");
    expect(db.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(selectedOld.flowRunId)).toEqual({ graph_snapshot_id: second.preview.graph_snapshot_id });
    expect(await drainAppServerRuntime(context, selectedOld.flowRunId)).toBe("succeeded");
    await persistCompiledGraph(db, "legacy_selected", createGraphFixtureBuilder().start("start").end("end").edge("end", "start", "end").build());
    const legacy = await context.flowRunService.startSelectedFlowRun!({ graphId: testGraphIdForVersion("legacy_selected"), clientCommandId: "legacy_selection", requestedBy: { actorId: actor.actor_id } });
    expect(legacy.status).toBe("accepted");
    expect(await drainAppServerRuntime(context, legacy.flowRunId)).toBe("succeeded");
  }, testTime(30_000));
  it("reconciles an unreported committed failure after actually closing and reopening the database", async () => {
    const db = await openTempSessionDb();
    await ensureCaptainSessionFacts(db, "Restart gap", undefined);
    await persistCompiledGraph(db, "restart_gap", createGraphFixtureBuilder().start("start")
      .typeScriptNode("fails", { code: 'throw new Error("committed before notification");' }).end("end")
      .edge("a", "start", "fails").edge("b", "fails", "end").build());
    // A runtime without a Captain dispatcher can commit the terminal fact first.
    // No test-created Event or failure Item is written into the database.
    const runtime = createAppServerContextWithoutCaptain({ db, sessionId: db.session.session_id,
      projectRoot: db.session.project_root, model: { provider_id: "fake", model_id: "unused" },
      adapter: new FakeProviderAdapter(), shellRuntime: "disabled" });
    const run = await runtime.flowRunService.startGraphVersionRun({ graphVersionId: "restart_gap",
      clientCommandId: "restart_gap_run", requestedBy: { actorId: "actor_captain" } });
    expect(await drainAppServerRuntime(runtime, run.flowRunId)).toBe("failed");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE command_type='captain.send_message'").get())
      .toEqual({ count: 0 });
    await runtime.agentRuntime?.stop();
    const reopened = await reopenTempSessionDb(db);
    const program = new CaptainProgram((ignoredIndex, request) => {
      expect(JSON.stringify(request)).toContain("committed before notification");
      return { text: "The earlier failed execution is reported." };
    });
    const fixture = await setup(program, false, reopened);
    deliverCaptainFlowRunTerminalNoticesAndKick(fixture.context);
    deliverCaptainFlowRunTerminalNoticesAndKick(fixture.context);
    await vi.waitFor(() => expect(program.requests).toHaveLength(1), { timeout: testTime(5000), interval: 5 });
    await fixture.context.captainInteractionService!.waitForIdle!();
    expect(program.requests).toHaveLength(1);
    expect(reopened.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE command_type='captain.send_message'").get())
      .toEqual({ count: 1 });
    expect(reopened.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "failed" }]);
    const page = await readConversationPage(fixture.context, "conversation_captain");
    if (page?.status !== "ok") throw new Error("Captain transcript missing");
    const notice = page.recent_turns[0]!.input_item!;
    expect(notice.runtime_notice).toMatchObject({ kind: "flow_terminal", flow_run_id: run.flowRunId, status: "failed" });
    // The page body is what Captain read: the end, the reason and the node definition.
    expect(notice.body).toMatchObject({ kind: "text", text: expect.stringContaining("has ended: failed") });
    expect(JSON.stringify(notice.body)).toContain("committed before notification");
    expect(JSON.stringify(program.requests[0])).toContain("Failed node definition");
    const raw = reopened.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_id=?")
      .get(notice.item_id) as { text_body: string };
    expect(raw.text_body).toContain("Failed node definition");
    // The identical text explicitly entered by a user is ordinary user content.
    await submit(fixture.context, raw.text_body);
    const after = await readConversationPage(fixture.context, "conversation_captain");
    if (after?.status !== "ok") throw new Error("Captain transcript missing");
    const copied = after.recent_turns.find(turn => turn.input_item?.accepted_client_command_id === "repair_user_message")!.input_item!;
    expect(copied.runtime_notice).toBeUndefined();
    expect(copied.body).toMatchObject({ kind: "text", text: raw.text_body });
  }, testTime(30_000));
  it("rejects the wrong draft hash without running and permits inspection before a corrected Run", async () => {
    let context: AppServerContext;
    const program = new CaptainProgram(async (index): Promise<Round> => {
      if (index === 0) return { tool: "tool:graph.create", args: graphSourceArgs(revision(false)) };
      if (index === 1) {
        const value = await latest(context);
        return { tool: "tool:graph.run", args: { graph_id: value.graph_id,
          graph_preview_id: value.graph_preview_id, preview_hash: "outdated-hash" } };
      }
      if (index === 2) {
        expect(context.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
        expect(context.db.sqlite.prepare("SELECT COUNT(*) AS count FROM graph_snapshots").get()).toEqual({ count: 1 });
        return { tool: "tool:graph.list", args: {} };
      }
      if (index === 3) return { tool: "tool:graph.inspect", args: { graph_id: (await latest(context)).graph_id } };
      if (index === 4) return runDraft(context);
      return { text: "The corrected Run was accepted." };
    });
    const fixture = await setup(program); context = fixture.context;
    expect((await submit(context, "Create and run a Graph.")).body).toMatchObject({ status: "completed" });
    expect(program.requests).toHaveLength(6);
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 1 });
    for (const request of program.requests) expect(request.tools).toEqual(program.requests[0]!.tools);
  }, testTime(30_000));
  it("notifies Captain of both ends when a queued Graph fails inside the kick that completed another Graph, in the order they ended", async () => {
    const program = new CaptainProgram((ignoredIndex) => ({ text: "Noted." }));
    const { db, context } = await setup(program);
    await persistCompiledGraph(db, "queued_a", createGraphFixtureBuilder().start("start").end("end")
      .edge("a", "start", "end").build());
    await persistCompiledGraph(db, "queued_b", createGraphFixtureBuilder().start("start")
      .typeScriptNode("fails", { code: 'throw new Error("queued B failed");' }).end("end")
      .edge("b1", "start", "fails").edge("b2", "fails", "end").build());
    const a = await context.flowRunService.startGraphVersionRun({ graphVersionId: "queued_a",
      clientCommandId: "queue_a", requestedBy: { actorId: "actor_captain" } });
    const b = await context.flowRunService.startGraphVersionRun({ graphVersionId: "queued_b",
      clientCommandId: "queue_b", requestedBy: { actorId: "actor_captain" } });
    expect(b).toMatchObject({ status: "retry_same", flowRunId: "" });
    await context.flowRuntimeService!.kick({ flowRunId: a.flowRunId });
    expect(db.sqlite.prepare("SELECT status FROM flow_runs ORDER BY rowid").all())
      .toEqual([{ status: "succeeded" }, { status: "failed" }]);
    // One notice for each end, oldest first; the second is about the Graph that failed inside the same kick.
    await vi.waitFor(() => expect(program.requests).toHaveLength(2), { timeout: testTime(5000), interval: 5 });
    await context.captainInteractionService!.waitForIdle!();
    const flowRuns = db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY rowid").all() as Array<{ flow_run_id: string }>;
    expect(db.sqlite.prepare("SELECT client_command_id FROM commands WHERE client_command_id LIKE 'captain_flow_terminal_%' ORDER BY queue_seq").all())
      .toEqual(flowRuns.map((flowRun) => ({ client_command_id: `captain_flow_terminal_${flowRun.flow_run_id}_1` })));
    expect(JSON.stringify(program.requests[0])).toContain("has ended: succeeded");
    expect(JSON.stringify(program.requests[1])).toContain("queued B failed");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands WHERE client_command_id LIKE 'captain_flow_failure_%'").get()).toEqual({ count: 0 });
  }, testTime(30_000));
  it("discovers configured Skills without a name hint and keeps loaded instructions once in native history", async () => {
    const program = new CaptainProgram((index, request) => {
      if (index === 0) {
        expect(JSON.stringify(request.input)).toContain("artifact-auditor");
        expect(JSON.stringify(request.input)).toContain("Review generated artifacts for required contents");
        expect(request.tools?.filter(tool => tool.id === "tool:skill.load")).toHaveLength(1);
        return { tool: "tool:skill.load", args: { name: "artifact-auditor" } };
      }
      expect(request.input.filter(item => item.kind === "tool_result")).toHaveLength(1);
      expect(request.tools).toEqual(program.requests[0]!.tools);
      return { text: "Loaded the relevant Skill." };
    });
    const fixture = await setup(program, true);
    expect((await submit(fixture.context, "Review this generated artifact.")).body).toMatchObject({ status: "completed" });
    expect(program.requests).toHaveLength(2);
    const instructions = program.requests[1]!.input.filter(item => item.kind !== "tool_result");
    expect(JSON.stringify(instructions)).not.toContain("SKILL_BODY_UNIQUE");
    expect(JSON.stringify(program.requests[1]!.input.filter(item => item.kind === "tool_result"))).toContain("SKILL_BODY_UNIQUE");
    expect(fixture.db.sqlite.prepare("SELECT tool_id FROM tool_invocations").all()).toEqual([{ tool_id: "tool:skill.load" }]);
  }, testTime(30_000));
  it("reports one real node exception, repairs the draft, and runs a new saved version", async () => {
    let context: AppServerContext;
    const program = new CaptainProgram(async (index, request): Promise<Round> => {
      if (index === 0) return { tool: "tool:graph.create", args: graphSourceArgs(revision(true)) };
      if (index === 1 || index === 3) return runDraft(context);
      if (index === 4) return { text: "The repaired execution succeeded." };
      if (index === 2) {
        expect(JSON.stringify(request)).toContain("fixture file unavailable");
        const value = await latest(context);
        return { tool: "tool:graph.update", args: { base: value.graph_preview_id, ...graphSourceArgs(revision(false)) } };
      }
      throw new Error(`Unexpected Captain ModelCall ${index}`);
    });
    const fixture = await setup(program);
    context = fixture.context;
    expect((await submit(context, "Create and run this Graph; repair failures.")).body).toMatchObject({ status: "completed" });
    const first = fixture.db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY created_at, rowid LIMIT 1").get() as { flow_run_id: string };
    expect(await drainAppServerRuntime(context, first.flow_run_id)).toBe("failed");
    // Flow terminal state precedes the queued Captain failure-notice Turn's completion.
    await context.captainInteractionService!.waitForIdle!();
    const runs = fixture.db.sqlite.prepare("SELECT flow_run_id, graph_snapshot_id, status FROM flow_runs ORDER BY created_at, rowid").all() as
      { flow_run_id: string; graph_snapshot_id: string; status: string }[];
    expect(runs).toHaveLength(2);
    expect(runs[0]!.status).toBe("failed");
    expect(runs[0]!.graph_snapshot_id).not.toBe(runs[1]!.graph_snapshot_id);
    expect(await drainAppServerRuntime(context, runs[1]!.flow_run_id)).toBe("succeeded");
    const notice = fixture.db.sqlite.prepare(`SELECT item.text_body, terminal.event_seq, terminal.subject_id AS flow_run_id, command.client_command_id
      FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id
      JOIN events terminal ON command.client_command_id='captain_flow_failure_' || terminal.event_seq
      WHERE terminal.event_type='flow_run.terminal' AND terminal.subject_kind='flow_run'`).all() as
      { text_body: string; event_seq: number; flow_run_id: string; client_command_id: string }[];
    expect(notice).toHaveLength(0);
    expect(JSON.stringify(program.requests[2])).toContain("fixture file unavailable");
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE actor_id='actor_captain'").get()).toEqual({ count: 1 });
    deliverCaptainFlowRunTerminalNoticesAndKick(context, first.flow_run_id);
    deliverCaptainFlowRunTerminalNoticesAndKick(context);
    expect(program.requests).toHaveLength(5);
    const calls = fixture.db.sqlite.prepare("SELECT tool_id FROM tool_invocations ORDER BY rowid").all();
    expect(calls).toEqual(["tool:graph.create", "tool:graph.run", "tool:graph.update", "tool:graph.run"].map(toolId => ({ tool_id: toolId })));
    // Captain keeps exactly the same tool definitions through authoring, run, and explanation.
    for (const request of program.requests) expect(request.tools).toEqual(program.requests[0]!.tools);
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM graph_snapshots").get()).toEqual({ count: 2 });
  }, testTime(60_000));

  it("can stop after a runtime notice without any program-forced Graph mutation or restart", async () => {
    let context: AppServerContext;
    const program = new CaptainProgram(async (index, request): Promise<Round> => {
      if (index === 0) return { tool: "tool:graph.create", args: graphSourceArgs(revision(true)) };
      if (index === 1) return runDraft(context);
      if (index === 2) {
        expect(JSON.stringify(request)).toContain("Stop if it fails");
        expect(JSON.stringify(request)).toContain("fixture file unavailable");
        return { text: "The node failed; stopped as requested." };
      }
      throw new Error("Unrequested repair");
    });
    const fixture = await setup(program); context = fixture.context;
    await submit(context, "Create and run the Graph. Stop if it fails.");
    const run = fixture.db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY created_at, rowid LIMIT 1").get() as { flow_run_id: string };
    expect(await drainAppServerRuntime(context, run.flow_run_id)).toBe("failed");
    await context.captainInteractionService!.waitForIdle!();
    expect(program.requests).toHaveLength(3);
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 1 });
    expect((await latest(context)).revision_ordinal).toBe(1);
  }, testTime(60_000));

  it("does not run a newly authored draft merely because authoring succeeded", async () => {
    const program = new CaptainProgram(index => index === 0
      ? { tool: "tool:graph.create", args: graphSourceArgs(revision(false)) }
      : { text: "The Graph is ready for your Run click." });
    const fixture = await setup(program);
    await submit(fixture.context, "Prepare a Graph for review.");
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
    expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM graph_snapshots").get()).toEqual({ count: 1 });
    expect(program.requests).toHaveLength(2);
    expect(program.requests[1]!.tools).toEqual(program.requests[0]!.tools);
  }, testTime(30_000));
});
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { testTime } from "../../../../support/common/testTime";
