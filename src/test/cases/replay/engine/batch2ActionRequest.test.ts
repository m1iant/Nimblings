import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { executeScenarioActions } from "../../../tooling/replay/engine/runtime";
import { graphActionScenario, graphBindingResolver } from "../../../support/replay/engine/runtimeHarness.support";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";
import { resolvePreviewRequester } from "../../../tooling/replay/engine/batch2ActionResolution";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flowRunRequestedBy } from "../../../../webUI/graphs/graphRevisionCard";
import { commandClient } from "../../../../webUI/data/commandClient";
import { TeammateConversationPanel } from "../../../../webUI/conversations/pageTeammateConversation";
import { AgentMessageDraftContext } from "../../../../webUI/conversations/input/agentMessageComposer";
import { createInputDraft } from "../../../../webUI/conversations/input/orderedInputDraft";
import { qk } from "../../../../webUI/data/queryKeys";
import { prepareOrderedSend } from "../../../../webUI/conversations/input/conversationMessageCommand";
import { prepareInputRequestAnswer, submitPreparedConversationCommand } from "../../../../webUI/conversations/input/conversationInputTransport";
import { handBackCommand, postHandBack } from "../../../../webUI/sessions/reopenHandback";
import { normalizedInputAnswer } from "../../../tooling/replay/engine/waitObserver";
import * as builders from "../../../tooling/replay/engine/batch2ActionRequest";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";

const owner = { actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: "turn_preview" };
const captainActor = { actor_id: "actor_captain" };
const state = { session_id: "session:test", client_command_id: "normalized_case", requested_by: owner };
const text = "A message";
afterEach(() => vi.unstubAllGlobals());
function wire(request: AppServerRequest) {
 const body = JSON.parse(JSON.stringify(request.body));
 expect(body.client_command_id).toEqual(expect.any(String));
 expect(body.client_command_id.length).toBeGreaterThan(0);
 return { method: request.method, path: request.path, body: { ...body, client_command_id: "<command>" } };
}
async function capture(send: () => Promise<unknown>) {
 const calls: AppServerRequest[] = [];
 vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
  calls.push({ method: init.method as "POST", path: url, body: JSON.parse(String(init.body)) });
  throw new Error("capture without an accepted receipt");
 }));
 await send().catch(() => undefined);
 expect(calls).toHaveLength(1);
 return wire(calls[0]!);
}

describe("batch two resolved requests have explicit serialized contracts", () => {
 const cases: [string, AppServerRequest, string, Record<string, unknown>][] = [
  ["Teammate bootstrap", builders.buildTeammateOpenRequest({ ...state, teammate_id: "writer" }), "/teammates/writer/conversation", {}],
  ["Teammate first message", builders.buildFirstTeammateMessageRequest({ ...state, conversation_id: "conversation_writer", text }), "/conversations/conversation_writer/agent-messages", { message: text }],
  ["Input answer", builders.buildInputAnswerRequest({ ...state, input_request_id: "input_1", answer: text }), "/input-requests/input_1/answer", { answer: text, requested_by: owner }],
  ["AINode queue", builders.buildAINodeQueueRequest({ ...state, node_run_id: "node_1", text }), "/ai-nodes/node_1/messages", { input_content: { parts: [{ type: "text", text }] }, requested_by: owner }],
  ["Preview confirm", builders.buildPreviewConfirmRequest({ ...state, graph_id: "graph_1", preview_id: "preview_1", preview_hash: "hash_1" }), "/graph-previews/confirm", { graph_id: "graph_1", preview_id: "preview_1", confirmed: true, preview_hash: "hash_1", source: "webui_graph_preview_confirm", requested_by: owner }],
  ["paired Run", builders.buildPairedRunRequest({ ...state, graph_id: "graph_1", graph_version_id: "version_1" }), "/graph-versions/version_1/runs", { graph_id: "graph_1", requested_by: owner }],
  ["hand-back", builders.buildHandBackRequest({ ...state, report_ids: [3], excluded_items: [], note: "" }), "/reopen-reports/hand-back", { report_ids: [3], requested_by: owner }],
  ["Cancel", builders.buildFlowCancelRequest({ ...state, flow_run_id: "flow_1" }), "/flow-runs/flow_1/cancel", { requested_by: owner }],
  ["Restart", builders.buildRestartRequest({ ...state, flow_run_id: "flow_1" }), "/flow-runs/flow_1/restart", { requested_by: owner }],
 ];
 it.each(cases)("%s serializes every resolved field", (ignoredName, actual, suffix, payload) => {
  expect(JSON.stringify(actual)).toBe(JSON.stringify({ method: "POST", path: `/sessions/session%3Atest${suffix}`, body: { client_command_id: state.client_command_id, payload } }));
 });
});

it.each([
 ["Teammate bootstrap", (id: string) => builders.buildTeammateOpenRequest({ ...state, session_id: id, teammate_id: id }), "/teammates/id%2F%20%3F%23%25%E3%81%82/conversation"],
 ["Teammate message", (id: string) => builders.buildFirstTeammateMessageRequest({ ...state, session_id: id, conversation_id: id, text }), "/conversations/id%2F%20%3F%23%25%E3%81%82/agent-messages"],
 ["Input answer", (id: string) => builders.buildInputAnswerRequest({ ...state, session_id: id, input_request_id: id, answer: text }), "/input-requests/id%2F%20%3F%23%25%E3%81%82/answer"],
 ["AINode queue", (id: string) => builders.buildAINodeQueueRequest({ ...state, session_id: id, node_run_id: id, text }), "/ai-nodes/id%2F%20%3F%23%25%E3%81%82/messages"],
 ["Preview confirm", (id: string) => builders.buildPreviewConfirmRequest({ ...state, session_id: id, graph_id: id, preview_id: id, preview_hash: "hash" }), "/graph-previews/confirm"],
 ["paired Run", (id: string) => builders.buildPairedRunRequest({ ...state, session_id: id, graph_id: id, graph_version_id: id }), "/graph-versions/id%2F%20%3F%23%25%E3%81%82/runs"],
 ["hand-back", (id: string) => builders.buildHandBackRequest({ ...state, session_id: id, report_ids: [3], excluded_items: [] }), "/reopen-reports/hand-back"],
 ["Cancel", (id: string) => builders.buildFlowCancelRequest({ ...state, session_id: id, flow_run_id: id }), "/flow-runs/id%2F%20%3F%23%25%E3%81%82/cancel"],
 ["Restart", (id: string) => builders.buildRestartRequest({ ...state, session_id: id, flow_run_id: id }), "/flow-runs/id%2F%20%3F%23%25%E3%81%82/restart"],
] as const)("%s encodes every path identity without changing payload identities", (ignoredName, build, suffix) => {
 const id = "id/ ?#%あ";
 const request = build(id);
 expect(request.path).toBe(`/sessions/id%2F%20%3F%23%25%E3%81%82${suffix}`);
 if ("payload" in (request.body as object)) {
  const payload = (request.body as { payload: Record<string, unknown> }).payload;
  for (const field of ["graph_id", "preview_id"]) if (field in payload) expect(payload[field]).toBe(id);
 }
});

function findElement(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined {
 if (Array.isArray(node)) return node.map(value => findElement(value, match)).find(Boolean);
 if (!isValidElement<Record<string, unknown>>(node)) return;
 return match(node) ? node : findElement(node.props.children as ReactNode, match);
}
async function captureFirstTeammate(draft = text) {
 const client = new QueryClient();
 client.setQueryData(qk.teammate(state.session_id, "writer"), { status: "ok", teammate: { name: "Writer", participation: { last_turn: null } } });
 client.setQueryData(qk.tree(state.session_id), { status: "ok", nodes: [] });
 let first: ReactElement<Record<string, unknown>> | undefined;
 function InspectPanel() {
  const panel = TeammateConversationPanel({ sessionId: state.session_id, teammateId: "writer", openTab: () => {} });
  first = findElement(panel, element => typeof element.type === "function" && element.type.name === "TeammateFirstMessageComposer");
  return null;
 }
 renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(InspectPanel)));
 expect(first).toBeDefined();
 let submit: ((event: { preventDefault(): void }) => void) | undefined;
 function InspectFirst() {
  const element = (first!.type as (props: Record<string, unknown>) => ReactElement)(first!.props);
  submit = findElement(element, node => node.type === "form")!.props.onSubmit as typeof submit;
  return null;
 }
 let finished!: () => void;
 const done = new Promise<void>(resolve => { finished = resolve; });
 renderToStaticMarkup(createElement(AgentMessageDraftContext.Provider, { value: { draft: createInputDraft(draft), onChange: () => {}, pending: false, onPendingChange: pending => { if (!pending) finished(); } } }, createElement(InspectFirst)));
 const calls: AppServerRequest[] = [];
 vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
  calls.push({ method: init.method as "POST", path: url, body: JSON.parse(String(init.body)) });
  // The second URL must come from this actual first-stage fixture receipt.
  if (calls.length === 1) return Response.json({ status: "created", conversation_id: "conversation_returned_by_bootstrap", actor_id: "actor_writer" });
  throw new Error("capture first message without accepting it");
 }));
 submit!({ preventDefault() {} }); await done; client.clear();
 expect(calls).toHaveLength(2);
 return calls.map(wire);
}

describe("batch two permanent native client comparisons", () => {
 it.each([text, "  café あい\nsecond line  "])("Teammate's real first-message composer opens then uses the returned Conversation: %j", async draft => {
  const [opened, sent] = await captureFirstTeammate(draft);
  expect(wire(builders.buildTeammateOpenRequest({ ...state, teammate_id: "writer" }))).toEqual(opened);
  expect(wire(builders.buildFirstTeammateMessageRequest({ ...state, conversation_id: "conversation_returned_by_bootstrap", text: draft }))).toEqual(sent);
 });
 it.each(["text", "choice", "other"] as const)("Input %s uses the native prepared answer command", async kind => {
  const questions = kind === "text" ? undefined : [{ id: "q1", header: "Choice", question: "Choose", options: [{ label: "One", description: "first" }, { label: "Two", description: "second" }] }];
  const answer = normalizedInputAnswer(questions, kind === "choice" ? "Two" : text);
  const actual = await capture(() => submitPreparedConversationCommand(prepareInputRequestAnswer({ sessionId: state.session_id, clientCommandId: "page_command", requestedBy: captainActor }, { inputRequestId: "input_1", answer })));
  expect(wire(builders.buildInputAnswerRequest({ ...state, requested_by: captainActor, input_request_id: "input_1", answer }))).toEqual(actual);
 });
 it("AINode queue matches the real input_content client", async () => {
  const actual = await capture(() => submitPreparedConversationCommand(prepareOrderedSend({ sessionId: state.session_id, clientCommandId: "page_command", requestedBy: { actor_id: "actor_node", conversation_id: "conversation_node" } }, { target: { kind: "ainode", conversationId: "conversation_node", nodeRunId: "node_1" }, inputContent: { parts: [{ type: "text", text }] } })));
  const offline = wire(builders.buildAINodeQueueRequest({ ...state, requested_by: { actor_id: "actor_node", conversation_id: "conversation_node" }, node_run_id: "node_1", text }));
  expect(offline.path).toBe(actual.path);
  expect(offline).toEqual(actual);
  expect(actual.body.payload).toEqual({ input_content: { parts: [{ type: "text", text }] }, requested_by: { actor_id: "actor_node", conversation_id: "conversation_node" } });
 });
 it.each([
  { created_by_actor_id: owner.actor_id, created_by_conversation_id: owner.conversation_id, created_by_turn_id: owner.turn_id },
  { created_by_actor_id: "actor_writer", created_by_turn_id: "unused_turn" },
 ])("Preview and automatic Run share the native resolved owner: %j", async preview => {
  const requestedBy = resolvePreviewRequester(preview);
  expect(requestedBy).toEqual(flowRunRequestedBy(preview));
  const actualConfirm = await capture(() => commandClient.confirmGraphPreview({ sessionId: state.session_id, graphId: "graph_1", previewId: "preview_1", previewHash: "hash_1", requestedBy: flowRunRequestedBy(preview) }));
  expect(wire(builders.buildPreviewConfirmRequest({ ...state, requested_by: requestedBy, graph_id: "graph_1", preview_id: "preview_1", preview_hash: "hash_1" }))).toEqual(actualConfirm);
  const actualRun = await capture(() => commandClient.runGraphVersion({ sessionId: state.session_id, graphId: "graph_1", graphVersionId: "version_1", requestedBy: flowRunRequestedBy(preview) }));
  expect(wire(builders.buildPairedRunRequest({ ...state, requested_by: requestedBy, graph_id: "graph_1", graph_version_id: "version_1" }))).toEqual(actualRun);
 });
 it.each([
  { excluded_items: [], note: undefined },
  { excluded_items: [], note: "" },
  { excluded_items: [], note: "  keep spaces  " },
  { excluded_items: [{ report_id: 3, kind: "unknown_operation" as const, object_id: "operation_1", boundary_ref: { epoch_id: "epoch_1", event_seq: 5 } }], note: "Keep stopped." },
 ])("hand-back matches native optional fields and Actor ownership: %j", async ({ excluded_items: excludedItems, note }) => {
  const selection = { report_ids: [3], ...(excludedItems.length ? { excluded_items: excludedItems } : {}) };
  const actual = await capture(() => postHandBack(state.session_id, handBackCommand(selection, note ?? "")));
  expect(wire(builders.buildHandBackRequest({ ...state, requested_by: captainActor, report_ids: [3], excluded_items: excludedItems, note }))).toEqual(actual);
 });
 it("Cancel builder matches the native Actor-only command", async () => {
  const actual = await capture(() => commandClient.cancelFlowRun({ sessionId: state.session_id, flowRunId: "flow_1", requestedBy: captainActor }));
  expect(wire(builders.buildFlowCancelRequest({ ...state, requested_by: captainActor, flow_run_id: "flow_1" }))).toEqual(actual);
 });
 it("Restart builder matches the native exact Flow route", async () => {
  const actual = await capture(() => commandClient.restartFlowRun({ sessionId: state.session_id, flowRunId: "flow_1", requestedBy: captainActor }));
  expect(wire(builders.buildRestartRequest({ ...state, requested_by: captainActor, flow_run_id: "flow_1" }))).toEqual(actual);
 });
});

async function resolvedFlowControl(kind: "flow.cancel" | "recovery.restart" | "conversation.message.submit", actions?: unknown[], queueRuntime: Record<string, unknown> = { actor_id: "actor_node", conversation_id: "conversation_node" }) {
 const source = graphActionScenario({ queueAction: kind === "conversation.message.submit" });
 const queued = source.scenario.actions.find(action => action.kind === "conversation.message.submit");
 const control = { ...(queued ?? source.actions.find(action => action.kind === "graph.run.start")!), action_id: "exact-flow-control", kind,
  ...(kind === "conversation.message.submit" ? {
   payload: { mode: "queue" }, wait_for: { kind: "command.result", status: "accepted" },
   target: { ref: { type: "conversation", scope: "for_actor", actor: { type: "actor", scope: "for_node", node: { type: "graph_node", scope: "named", graph_binding_id: "graph-primary", name: "coordinator_1" } } } },
  } : { target: { ref: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-primary" } } }) } as WebUIAction;
 const calls: AppServerRequest[] = [];
 const scenario = parseScenarioInputDocuments(JSON.stringify({ ...source.scenario, actions: [...source.scenario.actions.filter(action => action !== queued), control] }), source.conversation.map(entry => JSON.stringify(entry)).join("\n"));
 const result = await executeScenarioActions({ scenario_input: scenario,
  resolve_graph_binding: graphBindingResolver("graph_source"), request: async request => {
   calls.push(request);
   if (request.path === "/sessions") return { status: "completed", result_ref: { kind: "session", session_id: state.session_id } };
   if (request.path.endsWith("/captain-turns")) return { status: "completed", result_ref: { kind: "graph_preview", graph_id: "graph_source", graph_preview_id: "preview_source" } };
   if (request.method === "GET" && request.path.endsWith("/graph-previews/preview_source")) return { status: "ok", session_id: state.session_id, graph_id: "graph_source", graph_preview_id: "preview_source", preview_hash: "hash_source" };
   if (request.path.endsWith("/confirm")) return { status: "completed", result_ref: { kind: "graph_version", graph_version_id: "version_source" } };
   if (request.path.endsWith("/runs")) return { status: "accepted", target_ref: { kind: "flow_run", flow_run_id: "flow_source" } };
   if (request.method === "GET" && request.path.endsWith("/flow-runs/flow_source")) return { status: "ok", kind: "flow_run", session_id: state.session_id, graph_id: "graph_source", flow_run_id: "flow_source", flow_status: "failed",
    recovery: { needed: false, status: "not_needed", can_restart: false },
    nodes: [{ graph_node_id: "coordinator_1", node_run_id: "node_1", ai_node_runtime: queueRuntime }],
    actions: actions ?? [{ action_id: "flow_run.restart", kind: "command", target_ref: { kind: "flow_run", session_id: state.session_id, flow_run_id: "flow_source" } }] };
   if (request.path.endsWith("/restart")) return { status: "completed", result_ref: { kind: "flow_run", flow_run_id: "flow_restarted" } };
   if (request.path.endsWith("/cancel")) return { status: "completed" };
   if (request.path.endsWith("/ai-nodes/node_1/messages")) return { status: "accepted" };
   throw new Error(`Unexpected request ${request.method} ${request.path}`);
  } });
 return { result, calls, sent: calls.at(-1)! };
}
it("Cancel resolves the exact Flow and matches the native Actor-only command", async () => {
 const { sent } = await resolvedFlowControl("flow.cancel");
 const native = await capture(() => commandClient.cancelFlowRun({ sessionId: state.session_id, flowRunId: "flow_source", requestedBy: captainActor }));
 expect(wire(sent)).toEqual(native);
});

it("Restart follows the exact enabled public action even without Recovery state", async () => {
 const { sent, result } = await resolvedFlowControl("recovery.restart");
 const native = await capture(() => commandClient.restartFlowRun({ sessionId: state.session_id, flowRunId: "flow_source", requestedBy: captainActor }));
 expect(wire(sent)).toEqual(native);
 expect(result.graphs[0]!.flow_run_id).toBe("flow_restarted");
});
it.each([
 [],
 [{ action_id: "flow_run.restart", kind: "command", disabled: true, target_ref: { kind: "flow_run", session_id: state.session_id, flow_run_id: "flow_source" } }],
 [{ action_id: "flow_run.restart", kind: "command", target_ref: { kind: "flow_run", session_id: state.session_id, flow_run_id: "newer_other_flow" } }],
 [{ action_id: "flow_run.restart", kind: "command", target_ref: { kind: "flow_run", session_id: "other_session", flow_run_id: "flow_source" } }],
].map(actions => ({ actions })))("Restart refuses an absent/disabled/different public action: %j", async ({ actions }) => {
 await expect(resolvedFlowControl("recovery.restart", actions)).rejects.toThrow("enabled Restart action");
});

it("AINode queue resolves its public node owner before comparing the native room command", async () => {
 const { sent } = await resolvedFlowControl("conversation.message.submit");
 // ConversationView passes the room owner and Conversation into the real composer.
 const native = await capture(() => submitPreparedConversationCommand(prepareOrderedSend({
  sessionId: state.session_id, clientCommandId: "page_command", requestedBy: { actor_id: "actor_node", conversation_id: "conversation_node" },
 }, { target: { kind: "ainode", conversationId: "conversation_node", nodeRunId: "node_1" }, inputContent: { parts: [{ type: "text", text: "Add a tiny fox sculpture beside the paintings." }] } })));
 expect(wire(sent)).toEqual(native);
});
it.each([
 {}, { actor_id: "actor_node" }, { conversation_id: "conversation_node" },
 { actor_id: "", conversation_id: "conversation_node" }, { actor_id: "actor_node", conversation_id: "  " },
])("AINode queue refuses unresolved room ownership instead of falling back to Captain: %j", async runtime => {
 await expect(resolvedFlowControl("conversation.message.submit", undefined, runtime)).rejects.toMatchObject({ code: "ACTION_REFERENCE_UNRESOLVED" });
});
