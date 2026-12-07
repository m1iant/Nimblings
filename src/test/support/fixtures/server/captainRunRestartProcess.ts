import { postCaptainTurnControlRoute } from "../../../../server/runtime/commandHandlers";
import { testTime } from "../../common/testTime";
import { createAppServerContextWithoutCaptain, createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute } from "../../../../server";
import { reattachCaptainFlowRunWaiters } from "../../../../server/captain/captainFlowRunReattach";
import { shutdownProductSessionExecutionWaiters } from "../../../../server/bootstrap/start";
import { FakeProviderAdapter } from "../../fakes/modelProviderFake";
import { closeSessionDb, openSessionDb, prepareSessionRuntimeStartup } from "../../../../storage";
import { recoverSessionStartup } from "../../../../storage/sessions/startupRecovery";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";

// No listener/provider is used. Each invocation owns the supplied fixture directory.
const [projectRoot, mode] = process.argv.slice(2);
if (!projectRoot || !["wait", "recover", "finish_flow_only", "shutdown_input",
  "wait_attention", "recover_attention_together"].includes(mode ?? "")) throw new Error("Invalid process fixture arguments");
// Item 11: branch A fails at once while branch B waits on its InputNode, so the Flow keeps running.
const attentionCase = mode?.includes("attention") === true;
const { db } = await openSessionDb({ session_id: "captain_waiter_restart", project_root: projectRoot });
prepareSessionRuntimeStartup(db);
await ensureCaptainSessionFacts(db, db.session.session_id, undefined);
const model = { provider_id: "fake", model_id: "captain-waiter-process" };
const context = createAppServerContextWithoutCaptain({ db, sessionId: db.session.session_id, projectRoot, model, adapter: new FakeProviderAdapter({ scripts: [{ script_id: "recovered", events: [{ kind: "tool_call_completed", tool_call: {
  tool_call_id: "complete_recovered", tool_id: "tool:ai_node.complete", arguments_json: { text: "Recovered on the original Flow." },
} }] }] }), shellRuntime: "disabled" });
let shutdownMs: number | undefined;
let beforeResume: unknown;
if (mode === "wait" || mode === "wait_attention" || mode?.startsWith("shutdown_")) {
  const draft = createGraphFixtureBuilder().start("start");
  draft.inputNode("ask", { prompt: "Continue?" });
  const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });
  const draftGraph = attentionCase
    ? createGraphFixtureBuilder().start("start")
      .typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
      .typeScriptNode("bad_a", { label: "Check A", code: `throw new Error("check A failed before the restart");` })
      .inputNode("ask", { prompt: "Continue branch B?" })
      .typeScriptNode("join", { code: `return "joined";` })
      .end("end").edge("s", "start", "fork").edge("fa", "fork", "bad_a").edge("fb", "fork", "ask")
      .edge("ja", "bad_a", "join", { input_name: named("a").input_name }).edge("jb", "ask", "join", { input_name: named("b").input_name }).edge("e", "join", "end").build()
    : draft.end("end").edge("ask", "start", "ask").edge("end", "ask", "end").build();
  const created = await context.graphRevisionService!.create({
    revision: { name: "Process waiting fixture", execution_profile: { rerun: "safe", recovery: "resume", reason: "Isolated input only" },
      draft_graph: draftGraph },
    actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
    requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "create_fixture", tool_invocation_id: "create_fixture" },
    coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
  });
  const runtime = createProviderBackedCaptainGraphGeneratorAppServerContext({ db, sessionId: db.session.session_id, projectRoot, model, graphGeneratorModel: { ...model, model_id: "captain-waiter" },
    modelAdapters: [new FakeProviderAdapter({ scripts: [{ script_id: "blocking_run", match: { model_id: "captain-waiter" }, events: [{ kind: "tool_call_completed", tool_call: {
      tool_call_id: "run_before_process_exit", tool_id: "tool:graph.run", arguments_json: { graph_id: created.graph.graph_id, graph_version_id: created.preview.graph_snapshot_id },
    } }] }, { script_id: "flow_failure", match: { model_id: model.model_id }, events: [{ kind: "failed", error: {
      code: "provider_bad_request", message: "Isolated recoverable failure", retryable: false, provider_id: "fake", model_id: model.model_id,
    } }] }] })], shellRuntime: "disabled" });
  // The process exits before graph.run would return for the failed branch.
  const submitted = postCaptainUserMessageRoute(runtime, { sessionId: runtime.sessionId }, { client_command_id: "process_user", payload: {
    message_text: "Run until completion.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
  } }).catch(error => error);
  const deadline = Date.now() + testTime(5000);
  while (readFlowRun()?.status !== "waiting_input" ||
    (attentionCase && !db.sqlite.prepare("SELECT 1 FROM node_runs WHERE graph_node_id='bad_a' AND status='failed'").get())) {
    if (Date.now() > deadline) throw new Error(`Fixture failed to reach real InputNode: flow ${JSON.stringify(readFlowRun())}, Captain ${JSON.stringify(await Promise.race([submitted, Promise.resolve("pending")]))}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  if (mode !== "wait" && mode !== "wait_attention") {
    const started = Date.now();
    shutdownProductSessionExecutionWaiters(runtime);
    shutdownProductSessionExecutionWaiters(runtime);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([runtime.captainInteractionService!.waitForIdle!(), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Captain graceful shutdown did not become idle")), 2000); })]);
      await submitted;
    } finally { clearTimeout(timeout); }
    shutdownMs = Date.now() - started;
  }
} else {
  recoverSessionStartup({ db });
  recoverSessionStartup({ db }); // Recovery is idempotent with the same outstanding input.
  const source = readFlowRun()!;
  if (source.status === "waiting_input") {
    throw new Error(`Expected the reopened unfinished Flow to be paused, got ${source.status}`);
  }
  // The reopened host: the Flow keeps its exact identity and Captain's graph.run waits on it again.
  const recovered = createProviderBackedCaptainGraphGeneratorAppServerContext({ db, sessionId: db.session.session_id, projectRoot, model, graphGeneratorModel: { ...model, model_id: "captain-waiter" },
    modelAdapters: [new FakeProviderAdapter({ scripts: [{ script_id: "captain_after_run", match: { model_id: "captain-waiter" }, events: [{ kind: "text_delta", text: "Captain received the Graph result." }] },
      { script_id: "recovered", match: { model_id: model.model_id }, events: [{ kind: "tool_call_completed", tool_call: {
        tool_call_id: "complete_recovered", tool_id: "tool:ai_node.complete", arguments_json: { text: "Recovered on the original Flow." },
      } }] }] })], shellRuntime: "disabled" });
  const waits = mode === "finish_flow_only" ? [] : reattachCaptainFlowRunWaiters(recovered);
  // 793561dc parks every unfinished Flow on reopen. Explicit Continue restores
  // the original wait; the process tests still prove same-call, once-only delivery.
  if (source.status === "paused") {
    const continued = await recovered.executionControlService!.resumeFlowRun({ flowRunId: source.flow_run_id,
      clientCommandId: `reopened_continue_${mode}`, requestedBy: { actorId: "actor_captain" } });
    if (continued.status !== "completed") throw new Error(`Continue refused: ${JSON.stringify(continued)}`);
  }
  const continuedSource = readFlowRun()!;
  if (continuedSource.status === "waiting_input") {
    const request = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
    await recovered.executionControlService!.answerInputRequest({ inputRequestId: request.input_request_id, answer: "Continue", clientCommandId: "reopened_answer", requestedBy: { actorId: "actor_captain" } });
    await recovered.flowRuntimeService!.kick({ flowRunId: source.flow_run_id });
  }
  await Promise.all(waits);
  if (mode === "recover_attention_together") {
    beforeResume = { captainTurns: db.sqlite.prepare("SELECT status FROM turns WHERE actor_id='actor_captain' ORDER BY turn_ordinal").all(),
      model_calls: (db.sqlite.prepare("SELECT COUNT(*) n FROM model_calls").get() as { n: number }).n };
    const old = db.sqlite.prepare("SELECT turn_id FROM turns WHERE actor_id='actor_captain' AND status='interrupted'").get() as { turn_id: string };
    const result = await postCaptainTurnControlRoute(recovered, { sessionId: recovered.sessionId, turnId: old.turn_id }, {
      client_command_id: "resume_attention", payload: { conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
    }, "resume");
    if (result.body.status !== "completed") throw new Error(JSON.stringify(result));
  }
  if (waits.length > 0) {
    const deadline = Date.now() + testTime(5000);
    while (!["completed", "failed", "interrupted", "cancelled"].includes((db.sqlite.prepare("SELECT status FROM turns WHERE actor_id='actor_captain' ORDER BY turn_ordinal").get() as { status: string }).status)) {
      if (Date.now() > deadline) throw new Error("Captain did not continue from the re-attached FlowRun result");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}
const receipt = { pid: process.pid, mode, flow: readFlowRun(), shutdownMs, beforeResume,
  deliveredFlowText: db.sqlite.prepare("SELECT item.text_body FROM captain_flow_terminal_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id ORDER BY delivery.delivery_id").all(),
  notices: db.sqlite.prepare("SELECT client_command_id FROM commands WHERE client_command_id LIKE 'captain_flow_%' ORDER BY rowid").all(),
  captainTurns: db.sqlite.prepare("SELECT status FROM turns WHERE actor_id='actor_captain' ORDER BY turn_ordinal").all(),
  counts: db.sqlite.prepare("SELECT (SELECT COUNT(*) FROM flow_runs) AS flows, (SELECT COUNT(*) FROM model_calls) AS model_calls, (SELECT COUNT(*) FROM commands WHERE command_type='graph.run') AS run_commands").get(),
  run: db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id='tool:graph.run'").get(),
  runResult: db.sqlite.prepare("SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_id='tool:graph.run'").get(),
  captainReply: db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items item JOIN turns turn_row ON turn_row.turn_id=item.producer_turn_id WHERE turn_row.actor_id='actor_captain' AND item.item_kind='assistant_output'").get(),
  operation: db.sqlite.prepare("SELECT operation_status, outcome FROM operations operation JOIN tool_invocations tool ON tool.tool_invocation_id=operation.operation_id WHERE tool.tool_id='tool:graph.run'").get(),
  integrity: db.sqlite.prepare("PRAGMA integrity_check").all(), foreignKeys: db.sqlite.prepare("PRAGMA foreign_key_check").all(),
};
await closeSessionDb(db);
console.log(JSON.stringify(receipt));
// Only the abrupt-loss case forces exit. Graceful disposal must let Bun exit
// naturally, proving no polling timer/subscription keeps this process alive.
if (mode === "wait" || mode === "wait_attention") process.exit(0);

function readFlowRun() {
  return db.sqlite.prepare("SELECT flow.flow_run_id, flow.graph_snapshot_id, snapshot.graph_id, flow.status FROM flow_runs flow JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id").get() as { flow_run_id: string; graph_snapshot_id: string; graph_id: string; status: string } | undefined;
}
