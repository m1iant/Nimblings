import { describe, expect, it, vi } from "vitest";
import type { Page, Request, Response, Route } from "@playwright/test";
import { openReplayPageActionGate, ReplayPageActionGateRegistry, runPageActionThroughGate } from "../../../tooling/replay/commands/replayPageActionGate";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const command = (path: string, payload: object = {}): AppServerRequest => ({ method: "POST", path, body: { client_command_id: "native-browser-id", payload } });
/** Finite native transport: only continue/fallback increments the product counter. */
function transport(onProduct?: (wire: AppServerRequest) => void) {
  let handler: ((route: Route) => Promise<unknown>) | undefined;
  const requests: { predicate: (request: Request) => boolean; resolve(request: Request): void }[] = [];
  const responses: { predicate: (response: Response) => boolean; resolve(response: Response): void }[] = [];
  const received: AppServerRequest[] = [], aborted: string[] = [], tasks: Promise<unknown>[] = [];
  const page = {
    route: vi.fn(async (_: string, route: typeof handler) => { expect(handler).toBeUndefined(); handler = route; }),
    unroute: vi.fn(async (_: string, route: typeof handler) => { expect(route).toBe(handler); handler = undefined; }),
    waitForRequest: (predicate: (request: Request) => boolean) => new Promise<Request>(resolve => { requests.push({ predicate, resolve }); }),
    waitForResponse: (predicate: (response: Response) => boolean) => new Promise<Response>(resolve => { responses.push({ predicate, resolve }); }),
  } as unknown as Page;
  const send = (wire: AppServerRequest, body: unknown = {}, beforeResponse?: () => void) => {
    const request = { method: () => wire.method, url: () => `http://localhost${wire.path}`, postDataJSON: () => wire.body } as Request;
    for (const waiter of [...requests]) if (waiter.predicate(request)) { requests.splice(requests.indexOf(waiter), 1); waiter.resolve(request); }
    const deliver = async () => {
      received.push(wire); onProduct?.(wire);
      beforeResponse?.();
      const response = { request: () => request, url: () => request.url(), json: async () => body } as Response;
      for (const waiter of [...responses]) if (waiter.predicate(response)) {
        responses.splice(responses.indexOf(waiter), 1); waiter.resolve(response);
      }
    };
    const task = handler ? handler({ request: () => request, continue: deliver, fallback: deliver, abort: async () => { aborted.push(wire.path); } } as unknown as Route) : deliver();
    tasks.push(task);
  };
  return { page, send, received, aborted, drain: () => Promise.all(tasks) };
}
const noop = () => {};

describe("multi-stage page action gates", () => {
  it("constructs Teammate's message from the real bootstrap receipt even when the next request arrives early", async () => {
    const t = transport(), expectMessage = vi.fn(receipts => command(`/conversations/${receipts[0].body.conversation_id}/agent-messages`, { text: "hello" }));
    const result = await runPageActionThroughGate({ page: t.page, action_id: "teammate-first", stages: [
      { name: "bootstrap", expect: () => command("/conversations"), bind: noop, release: "immediate" },
      { name: "message", expect: expectMessage, bind: noop, release: "immediate" },
    ], perform: async () => {
      t.send(command("/conversations"), { conversation_id: "actual-17" }, () => {
        expect(expectMessage).not.toHaveBeenCalled();
        t.send(command("/conversations/actual-17/agent-messages", { text: "hello" }), { turn_id: "actual-turn" });
      });
    } });
    expect(t.received.map(request => request.path)).toEqual(["/conversations", "/conversations/actual-17/agent-messages"]);
    expect(result.receipts.map(receipt => receipt.body)).toEqual([{ conversation_id: "actual-17" }, { turn_id: "actual-turn" }]);
    expect(t.page.route).toHaveBeenCalledOnce(); expect(t.page.unroute).toHaveBeenCalledOnce();
  });

  async function preview() {
    const t = transport(), registry = new ReplayPageActionGateRegistry();
    const result = await runPageActionThroughGate({ page: t.page, action_id: "confirm-action", registry, stages: [
      { name: "confirm", expect: () => command("/confirm"), bind: noop, release: "immediate" },
      { name: "run", expect: () => command("/runs"), bind: noop, release: "hold", claim_action_id: "run-action" },
    ], perform: async () => { t.send(command("/confirm"), { confirmed: true }, () => t.send(command("/runs"), { run_id: "real-run" })); } });
    return { t, registry, result };
  }
  it("returns after confirmation while automatic Run is held; the next action claims and releases exactly once", async () => {
    const { t, registry, result } = await preview();
    expect(result.receipts.map(receipt => receipt.body)).toEqual([{ confirmed: true }]);
    expect(t.received.map(request => request.path)).toEqual(["/confirm"]);
    expect(registry.pending).toHaveLength(1);
    const held = await registry.claim({ source_action_id: "confirm-action", action_id: "run-action", stage: "run", expected: command("/runs") });
    expect(held).toBe(result.held);
    expect((await held.release()).body).toEqual({ run_id: "real-run" });
    await expect(held.release()).rejects.toThrow(/once|released/i);
    expect(t.received.map(request => request.path)).toEqual(["/confirm", "/runs"]);
    await registry.close(); expect(t.page.unroute).toHaveBeenCalledOnce();
  });
  it.each(["action_id", "source_action_id", "stage", "expected"])("rejects an incorrect %s at claim without forwarding Run", async field => {
    const { t, registry } = await preview();
    const claim = { source_action_id: "confirm-action", action_id: "run-action", stage: "run", expected: command("/runs"), [field]: field === "expected" ? command("/wrong-run") : "wrong" };
    await expect(registry.claim(claim)).rejects.toThrow();
    await t.drain(); expect(t.received).toHaveLength(1); expect(t.aborted).toEqual(["/runs"]);
  });
  it.each([false, true])("aborts orphaned Run on scenario close (already claimed: %s)", async claimed => {
    const { t, registry } = await preview();
    if (claimed) await registry.claim({ source_action_id: "confirm-action", action_id: "run-action", stage: "run", expected: command("/runs") });
    await expect(registry.close()).rejects.toThrow(/unclaimed|unreleased/i);
    await t.drain(); expect(t.received).toHaveLength(1); expect(t.aborted).toEqual(["/runs"]);
  });
  it("aborts a barrier-blocked request when perform throws, even if its barrier later resolves", async () => {
    const t = transport(), barrier = deferred(), bound = deferred();
    const session = await openReplayPageActionGate({ page: t.page, action_id: "bad-click", stages: [
      { name: "save", expect: () => command("/save"), bind: () => bound.resolve(), release: "immediate", before_release: () => barrier.promise },
    ] });
    await expect(session.perform(async () => { t.send(command("/save")); await bound.promise; throw new Error("click failed"); })).rejects.toThrow("click failed");
    barrier.resolve(); await t.drain();
    expect(t.received).toEqual([]); expect(t.aborted).toEqual(["/save"]); expect(t.page.unroute).toHaveBeenCalledOnce();
  });
  it.each(["mismatch", "bind"])("aborts before product dispatch on %s failure", async failure => {
    const t = transport();
    await expect(runPageActionThroughGate({ page: t.page, action_id: "bad-command", stages: [
      { name: "save", expect: () => command("/save", { n: 1 }), bind: () => { if (failure === "bind") throw new Error("bind failed"); }, release: "immediate" },
    ], perform: async () => t.send(command("/save", { n: failure === "mismatch" ? 2 : 1 })) })).rejects.toThrow();
    await t.drain(); expect(t.received).toEqual([]); expect(t.aborted).toEqual(["/save"]);
  });
  it("defaults to all writes: rejects an unplanned write while the planned request is blocked", async () => {
    const t = transport(), blocked = deferred();
    await expect(runPageActionThroughGate({ page: t.page, action_id: "unexpected", stages: [
      { name: "save", expect: () => command("/save"), bind: () => blocked.resolve(), release: "immediate", before_release: () => new Promise(() => {}) },
    ], perform: async () => { t.send(command("/save")); await blocked.promise; t.send(command("/unplanned")); } })).rejects.toThrow(/unplanned/i);
    await t.drain(); expect(t.received).toEqual([]); expect(t.aborted.sort()).toEqual(["/save", "/unplanned"].sort());
  });
  it("requires a reason to narrow ownership; explicit telemetry exclusion and default GET/HEAD pass through", async () => {
    const t = transport();
    await expect(openReplayPageActionGate({ page: t.page, action_id: "narrow", stages: [], claim: { matches: () => true, reason: " " } })).rejects.toThrow(/reason/i);
    expect(t.page.route).not.toHaveBeenCalled();
    await runPageActionThroughGate({ page: t.page, action_id: "narrow", claim: { reason: "Telemetry belongs to an independent observer", matches: req => new URL(req.url()).pathname !== "/telemetry" && !["GET", "HEAD"].includes(req.method()) }, stages: [
      { name: "save", expect: () => command("/save"), bind: noop, release: "immediate" },
    ], perform: async () => { t.send(command("/telemetry")); t.send({ method: "GET", path: "/status" }); t.send(command("/save")); } });
    expect(t.received.map(request => request.path)).toEqual(["/telemetry", "/status", "/save"]);
  });
});

import { executeReplayBatch1Command } from "../../../tooling/replay/commands/replayWatchBatch1";
import { buildCaptainPromptRequest, buildTeammateQueueRequest, buildInterruptRequest,
  buildFlowRunRequest, buildFlowControlRequest, buildProcessStopRequest,
  buildContinueFromRequest } from "../../../tooling/replay/engine/batch1ActionRequest";

const state = { session_id: "session:exact", client_command_id: "normalized-id", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } };
const captainPromptRequest = buildCaptainPromptRequest({ ...state, conversation_id: "conversation_captain", text: "  Exact Captain text\npreserve in full  " });
const batch1 = [
  ["Captain synchronous", captainPromptRequest], ["Captain accepted", captainPromptRequest],
  ["Teammate queue", buildTeammateQueueRequest({ ...state, conversation_id: "conversation:writer", text: "queue" })],
  ...["conversation_captain", "conversation:writer"].map(conversationId => [`Interrupt ${conversationId}`, buildInterruptRequest({ ...state, conversation_id: conversationId, turn_id: "turn:active", requested_by: { actor_id: conversationId === "conversation_captain" ? "actor_captain" : "actor_writer", conversation_id: conversationId } })]),
  ["independent Run", buildFlowRunRequest({ ...state, graph_id: "graph:exact", graph_version_id: "version:exact" })],
  ...(["pause", "resume"] as const).map(control => [`Flow ${control}`, buildFlowControlRequest({ ...state, flow_run_id: "flow:exact", control, requested_by: { actor_id: "actor_captain" } })]),
  ["Process Stop", buildProcessStopRequest({ ...state, tool_invocation_id: "tool:exact", requested_by: { actor_id: "actor_captain" } })],
  ["Continue", buildContinueFromRequest({ ...state, graph_id: "graph:exact", flow_run_id: "flow:old", node_run_id: "visit:exact", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain" } })],
] as [string, AppServerRequest][];
function visible(request: AppServerRequest): AppServerRequest {
  const body = structuredClone(request.body) as { client_command_id: string; payload: Record<string, unknown> };
  body.client_command_id = "actual-browser-id";
  return { ...request, body };
}
describe("batch one uses shared expected requests and the unique page gate", () => {
  it.each(batch1)("%s binds the actual identity before its release barrier and product dispatch", async (name, request) => {
    const t = transport(), wire = visible(request), order: string[] = [], registry = new ReplayPageActionGateRegistry();
    const receipt = { status: name === "Captain accepted" ? "accepted" : "completed" };
    const result = await executeReplayBatch1Command({ page: t.page, action_id: name, request, registry,
      bind_dispatch: actual => { expect(t.received).toEqual([]); expect(actual).toEqual(wire); order.push("bind"); },
      before_release: async () => { expect(order).toEqual(["bind"]); order.push("barrier"); },
      perform: async () => t.send(wire, receipt, () => { expect(order).toEqual(["bind", "barrier"]); order.push("product"); }),
    });
    expect(result).toEqual(receipt); expect(order).toEqual(["bind", "barrier", "product"]);
    await registry.close(); expect(t.page.route).toHaveBeenCalledOnce(); expect(t.page.unroute).toHaveBeenCalledOnce();
  });
  it.each(["path", "requester", "extra body", "query"])("rejects the wrong %s before binding or sending", async field => {
    const t = transport(), bindDispatch = vi.fn();
    let wire = visible(captainPromptRequest);
    if (field === "path") wire = { ...wire, path: wire.path + "/another" };
    if (field === "query") wire = { ...wire, path: wire.path + "?wrong=true" };
    if (field === "requester") (wire.body as any).payload.requested_by.actor_id = "actor_other";
    if (field === "extra body") (wire.body as any).extra = true;
    await expect(executeReplayBatch1Command({ page: t.page, action_id: "wrong", request: captainPromptRequest, bind_dispatch: bindDispatch,
      perform: async () => t.send(wire) })).rejects.toThrow(/mismatch/i);
    await t.drain(); expect(bindDispatch).not.toHaveBeenCalled(); expect(t.received).toEqual([]); expect(t.aborted).toHaveLength(1);
  });
  it("rejects duplicate browser commands inside the action window", async () => {
    const t = transport(), wire = visible(batch1[2]![1]);
    await expect(executeReplayBatch1Command({ page: t.page, action_id: "duplicate", request: batch1[2]![1], bind_dispatch: noop,
      perform: async () => { t.send(wire); t.send(wire); } })).rejects.toThrow(/unplanned/i);
    await t.drain(); expect(t.received).toEqual([]); expect(t.aborted).toHaveLength(2);
  });
  it("refuses a missing registration entry before installing a gate or clicking", async () => {
    const t = transport(), perform = vi.fn(async () => t.send(visible(captainPromptRequest)));
    await expect(executeReplayBatch1Command({ page: t.page, action_id: "missing-bind", request: captainPromptRequest, bind_dispatch: undefined, perform })).rejects.toThrow();
    expect(perform).not.toHaveBeenCalled(); expect(t.page.route).not.toHaveBeenCalled(); expect(t.received).toEqual([]);
  });
});


import { ReplayWatchController } from "../../../tooling/replay/commands/replayWatch";
import * as batch2Builders from "../../../tooling/replay/engine/batch2ActionRequest";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";
const state2 = { session_id: "session", client_command_id: "normalized-command", requested_by: { actor_id: "actor_captain" } };
const node2 = { type: "graph_node", scope: "named", graph_binding_id: "graph-primary", name: "worker" } as const;
const flowTarget2 = { ref: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-primary" } } as const;
const singles2: [string, WebUIAction["kind"], AppServerRequest][] = [
 ["Input text", "input.answer", batch2Builders.buildInputAnswerRequest({ ...state2, input_request_id: "input", answer: "hello" })],
 ["Input option", "input.answer", batch2Builders.buildInputAnswerRequest({ ...state2, input_request_id: "input", answer: { answers: { q: { answers: ["Blue"] } } } })],
 ["Input Other", "input.answer", batch2Builders.buildInputAnswerRequest({ ...state2, input_request_id: "input", answer: { answers: { q: { answers: ["hello"] } } } })],
 ["AINode queue", "conversation.message.submit", batch2Builders.buildAINodeQueueRequest({ ...state2, node_run_id: "node", text: "hello" })],
 ["hand-back empty", "reopen_report.hand_back", batch2Builders.buildHandBackRequest({ ...state2, report_ids: [3], excluded_items: [] })],
 ["Cancel", "flow.cancel", batch2Builders.buildFlowCancelRequest({ ...state2, flow_run_id: "flow-exact" })],
 ["Restart", "recovery.restart", batch2Builders.buildRestartRequest({ ...state2, flow_run_id: "flow-exact" })],
];
function singlePage2(kind: WebUIAction["kind"], request: AppServerRequest, change?: (wire: AppServerRequest) => AppServerRequest, missingBind = false, extra?: "duplicate" | "unplanned") {
 const order: string[] = [], selectors: string[] = [];
 const t = transport(() => { order.push("product"); });
 const wire = change ? change(visible(request)) : visible(request);
 const click = async () => { t.send(wire, { status: "completed" }); if (extra) t.send(extra === "duplicate" ? wire : { ...wire, path: "/unplanned-write" }); };
 const locator = (selector: string): any => ({
  locator: (child: string) => locator(`${selector} ${child}`),
  getByTestId: (id: string) => locator(`${selector} [data-testid=${id}]`),
  getByRole: (_: string, options: {name: string}) => locator(`${selector} button:${options.name}`),
  first: () => locator(selector), nth: () => locator(selector),
  count: async () => selector.includes("questionnaire-form") ? 0 : 1,
  waitFor: async () => {}, isEnabled: async () => true, inputValue: async () => "hello", fill: async () => {}, uncheck: async () => {},
  click: async () => { selectors.push(selector); if (!selector.includes("Open report") && !selector.includes("Hand everything back")) await click(); },
 });
 Object.assign(t.page, { isClosed: () => false, locator,
  getByRole: (_: string, options: { name: string | RegExp }) => locator(`button:${options.name}`),
  getByLabel: (label: string) => locator(`label:${label}`),
 });
 const action: WebUIAction = { action_id: `batch2-${kind}`, kind,
  target: kind === "input.answer" ? { ref: { type: "pending_input", scope: "for_node", node: node2 } } : kind === "conversation.message.submit" ? { ref: { type: "conversation", scope: "for_actor", actor: { type: "actor", scope: "for_node", node: node2 } } } : flowTarget2,
  payload: { mode: "queue", text: "hello" }, wait_for: { kind: "none" }, timeout_ms: 1_000 };
 const registry = new ReplayPageActionGateRegistry();
 const controller = new ReplayWatchController("fast", process.cwd());
 Object.assign(controller, { page: t.page, pendingBrowserSubmitActionId: action.action_id, pageActionGates: registry });
 const run = () => controller.executeActionCommand({ action, request,
  observe_dispatch: missingBind ? undefined : actual => { expect(actual).toEqual(wire); order.push("bind"); },
  execute: async read => { expect(read.method).toBe("GET"); return { sections: [{ report_id: 3, items: [] }] }; },
 });
 return { ...t, order, selectors, registry, run };
}
describe("batch two real page driver single-command admission", () => {
 it.each(singles2)("%s registers before forwarding", async (ignoredName, kind, request) => {
  const t = singlePage2(kind, request);
  expect(await t.run()).toEqual({ status: "completed" }); await t.drain();
  expect(t.order).toEqual(["bind", "product"]); expect(t.received).toHaveLength(1); await t.registry.close();
 });
 it.each(singles2)("%s rejects a different requester before forwarding", async (ignoredName, kind, request) => {
  const t = singlePage2(kind, request, wire => { (wire.body as any).payload.requested_by.actor_id = "actor_wrong"; return wire; });
  await expect(t.run()).rejects.toThrow(/mismatch/); await t.drain();
  expect(t.order).toEqual([]); expect(t.received).toEqual([]); await expect(t.registry.close()).rejects.toThrow();
 });
 it.each(singles2)("%s refuses a missing common registration entry", async (ignoredName, kind, request) => {
  const t = singlePage2(kind, request, undefined, true);
  await expect(t.run()).rejects.toThrow(/registration/);
  expect(t.page.route).not.toHaveBeenCalled(); expect(t.received).toEqual([]); await t.registry.close();
 });
 it.each(singles2)("%s rejects duplicate and unplanned writes", async (ignoredName, kind, request) => {
  for (const extra of ["duplicate", "unplanned"] as const) {
   const t = singlePage2(kind, request, undefined, false, extra);
   await expect(t.run()).rejects.toThrow(); await t.drain();
   expect(t.received).toEqual([]); expect(t.aborted).toHaveLength(2); await expect(t.registry.close()).rejects.toThrow();
  }
 });
 it.each(singles2.filter(([, kind]) => kind === "flow.cancel" || kind === "recovery.restart"))("%s clicks only the exact Flow control", async (ignoredName, kind, request) => {
  const t = singlePage2(kind, request); await t.run(); await t.drain();
  expect(t.selectors).toHaveLength(1); expect(t.selectors[0]).toContain('data-flow-run-id="flow-exact"'); await t.registry.close();
 });
});


import { executeReplayTeammateFirst, executeReplayPreviewConfirm, consumeReplayBatch2HeldCommand } from "../../../tooling/replay/commands/replayWatchBatch2";
const teammatePlan2 = { kind: "teammate-first", session_id: "session", client_command_id: "normalized-first", text: "  Hello  " } as const;
const previewPlan2 = { kind: "preview-confirm", run: { ...state2, action_id: "run-consumer", graph_id: "graph", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } } as const;
async function heldBatch2(kind: "Teammate" | "Preview", change?: (request: AppServerRequest) => AppServerRequest, bindMissing = false, extra?: "duplicate" | "unplanned") {
 const t = transport(), registry = new ReplayPageActionGateRegistry(), bound: AppServerRequest[] = [];
 const request = kind === "Teammate" ? batch2Builders.buildTeammateOpenRequest({ ...state2, teammate_id: "writer" }) : batch2Builders.buildPreviewConfirmRequest({ ...state2, requested_by: previewPlan2.run.requested_by, graph_id: "graph", preview_id: "preview", preview_hash: "hash" });
 const receipt = kind === "Teammate" ? { status: "created", conversation_id: "from-real-bootstrap", actor_id: "actor_writer" } : { status: "completed", result_ref: { kind: "graph_version", graph_version_id: "from-real-confirmation" } };
 const next = kind === "Teammate" ? batch2Builders.buildFirstTeammateMessageRequest({ ...teammatePlan2, requested_by: { actor_id: "actor_writer", conversation_id: "from-real-bootstrap" }, conversation_id: "from-real-bootstrap" }) : batch2Builders.buildPairedRunRequest({ ...previewPlan2.run, graph_version_id: "from-real-confirmation" });
 const source = kind === "Teammate" ? "teammate-first" : "preview-producer";
 const actionId = kind === "Teammate" ? source : previewPlan2.run.action_id;
 const stage = kind === "Teammate" ? "teammate-first-message" as const : "preview-paired-run" as const;
 const run = () => {
  const common = { page: t.page, action_id: source, request, registry, bind_dispatch: bindMissing ? undefined : (actual: AppServerRequest) => { expect(t.received).toEqual([]); bound.push(actual); },
   perform: async () => { t.send(visible(request), receipt, () => {
    const actual = change ? change(visible(next)) : visible(next);
    t.send(actual, { status: "accepted", target_ref: { kind: "flow_run", flow_run_id: "real-flow" } });
    if (extra) t.send(extra === "duplicate" ? actual : { ...actual, path: "/unplanned-write" });
   }); },
  };
  return kind === "Teammate" ? executeReplayTeammateFirst({ ...common, plan: teammatePlan2 }) : executeReplayPreviewConfirm({ ...common, plan: previewPlan2 });
 };
 const consume = (override: Partial<{ action_id: string; source_action_id: string; request: AppServerRequest }> = {}) => consumeReplayBatch2HeldCommand({ page: t.page, action_id: actionId, source_action_id: source, stage, request: next, registry,
  bind_dispatch: actual => { expect(t.received).toHaveLength(1); bound.push(actual); }, ...override });
 return { ...t, registry, bound, request, next, source, action_id: actionId, stage, receipt, run, consume };
}
describe("batch two production multi-stage and held command wiring", () => {
 it.each(["Teammate", "Preview"] as const)("%s derives the held target from a real receipt and binds with the consuming action before release", async kind => {
  const t = await heldBatch2(kind);
  expect(await t.run()).toEqual(t.receipt); expect(t.received).toHaveLength(1); expect(t.bound).toHaveLength(1);
  expect(t.registry.pending).toHaveLength(1);
  expect(t.registry.pending[0]!.request.path).toBe(t.next.path);
  await expect(t.consume()).resolves.toMatchObject({ status: "accepted" }); await t.drain();
  expect(t.bound.map(request => request.path)).toEqual([t.request.path, t.next.path]);
  expect(t.received.map(request => request.path)).toEqual([t.request.path, t.next.path]);
  await expect(t.consume()).rejects.toThrow(/uniquely owned/); await t.registry.close();
 });
 it.each(["Teammate", "Preview"] as const)("%s rejects a next request for another real target", async kind => {
  const t = await heldBatch2(kind, wire => ({ ...wire, path: wire.path.replace("from-real-", "wrong-") }));
  await expect(t.run()).rejects.toThrow(/mismatch/); await t.drain();
  expect(t.received.map(request => request.path)).toEqual([t.request.path]); expect(t.bound).toHaveLength(1);
  expect(t.aborted).toHaveLength(1); await expect(t.registry.close()).rejects.toThrow();
 });
 it.each(["Teammate", "Preview"] as const)("%s refuses missing registration without a click", async kind => {
  const t = await heldBatch2(kind, undefined, true);
  await expect(t.run()).rejects.toThrow(/registration/); expect(t.page.route).not.toHaveBeenCalled(); expect(t.received).toEqual([]); await t.registry.close();
 });
 it.each(["Teammate", "Preview"] as const)("%s aborts duplicate and unplanned next writes", async kind => {
  for (const extra of ["duplicate", "unplanned"] as const) {
   const t = await heldBatch2(kind, undefined, false, extra);
   await expect(t.run()).rejects.toThrow(); await t.drain();
   expect(t.received.map(request => request.path)).toEqual([t.request.path]); expect(t.aborted).toHaveLength(2); await expect(t.registry.close()).rejects.toThrow();
  }
 });
 it.each(["Teammate", "Preview"] as const)("%s fails close with an unclaimed or unreleased hold", async kind => {
  for (const claim of [false, true]) {
   const t = await heldBatch2(kind); await t.run();
   if (claim) await t.registry.claim({ source_action_id: t.source, action_id: t.action_id, stage: t.stage, expected: t.next });
   await expect(t.registry.close()).rejects.toThrow(/unclaimed|unreleased/i); await t.drain(); expect(t.received).toHaveLength(1); expect(t.aborted).toHaveLength(1);
  }
 });
 it.each(["Teammate", "Preview"] as const)("%s refuses to release a captured request without the consuming binder", async kind => {
  const t = await heldBatch2(kind); await t.run();
  await expect(consumeReplayBatch2HeldCommand({ page: t.page, action_id: t.action_id, source_action_id: t.source, stage: t.stage, request: t.next, registry: t.registry, bind_dispatch: undefined })).rejects.toThrow(/registration/);
  expect(t.received).toHaveLength(1); expect(t.bound).toHaveLength(1);
  await expect(t.registry.close()).rejects.toThrow(/unclaimed|unreleased/i); await t.drain();
 });
 it.each(["Teammate", "Preview"] as const)("%s rejects a different consuming action without forwarding", async kind => {
  const t = await heldBatch2(kind); await t.run(); await expect(t.consume({ action_id: "unrelated-action" })).rejects.toThrow(/uniquely owned/);
  await t.drain(); expect(t.received).toHaveLength(1); expect(t.bound).toHaveLength(1); await expect(t.registry.close()).rejects.toThrow();
 });
});


describe("batch two restored paired Run admission", () => {
 it.each([false, true])("restored=%s only permits a new Run click for authenticated checkpoint state", async restored => {
  const request = { ...batch2Builders.buildPairedRunRequest({ ...state2, graph_id: "graph", graph_version_id: "version" }), page_action_plan: { kind: "paired-run", source_action_id: "confirm", ...(restored ? { restore_without_hold: true } : {}) } } as AppServerRequest;
  const t = singlePage2("graph.run.start", request);
  if (restored) { await expect(t.run()).resolves.toEqual({ status: "completed" }); await t.drain(); expect(t.order).toEqual(["bind", "product"]); expect(t.received).toHaveLength(1); }
  else { await expect(t.run()).rejects.toThrow(/uniquely owned/); expect(t.page.route).not.toHaveBeenCalled(); expect(t.received).toEqual([]); }
  await t.registry.close();
 });
 it("rejects multiple questionnaire questions identically before filling either transport", async () => {
  const { normalizedInputAnswer } = await import("../../../tooling/replay/engine/waitObserver");
  let offline: unknown;
  try { normalizedInputAnswer([{ id: "a" }, { id: "b" }] as never, "answer"); } catch (error) { offline = error; }
  expect(offline).toBeInstanceOf(Error);
  const questions = { count: async () => 2 };
  const form = { waitFor: async () => {}, evaluate: async () => true, locator: () => questions };
  const page = { locator: () => form } as unknown as Page;
  const controller = new ReplayWatchController("fast", process.cwd());
  await expect((controller as any).stageInputAnswer(page, { payload: { text: "answer" } }, "exact-conversation")).rejects.toMatchObject({ message: (offline as Error).message, code: (offline as any).code });
 });
});
