import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConversationItemDTO, ConversationPageDTO, OperationDTO, FlowRunSummaryDTO } from "../../../../../server";
import type { ServerPush } from "../../../../../core";
import { liveReadInvalidations } from "../../../../../webUI/data/liveInvalidation";
import { flowRunRowStatus } from "../../../../../webUI/graphs/flowRunToolPresentation";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { PageListedQuestionsContext } from "../../../../../webUI/conversations/conversationPageListedQuestionsContext";
import { qk } from "../../../../../webUI/data/queryKeys";

const legacy = { graph_id: "graph", flow_run_id: "flow", command_id: "command", status: "accepted" };
describe("FlowRun result presentation", () => {
 it.each(["succeeded", "failed", "cancelled", "interrupted"])("preserves exact terminal %s over generic tool success/failure", status => {
  expect(flowRunRowStatus({ structured: { ...legacy, execution_phase: "terminal", status } }, "running")).toEqual({ summary: `FlowRun ${status}.`, status, admissionOnly: false });
 });
 it("labels immutable historical admission and its linked current Flow separately", () => {
  expect(flowRunRowStatus(legacy, "cancelled")).toEqual({ summary: "FlowRun started. Current flow: cancelled.", status: "cancelled", admissionOnly: true });
  expect(flowRunRowStatus({ ...legacy, status: "already_applied" }, "cancelled")).toEqual(flowRunRowStatus(legacy, "cancelled"));
  expect(flowRunRowStatus(legacy)).toMatchObject({ status: "started", summary: "FlowRun started. This historical call recorded submission only." });
  expect(flowRunRowStatus({ ...legacy, flow_run_id: null, status: "retry_same" })).toMatchObject({ status: "submitted" });
  expect(flowRunRowStatus({ ok: false, error: { code: "graph_run_rejected" } })).toBeUndefined();
 });
 it("distinguishes cancelled queued admission from a failed execution", () => {
  expect(flowRunRowStatus({ graph_id: "graph", execution_phase: "admission", status: "queued" }))
   .toEqual({ summary: "FlowRun is queued.", status: "queued", admissionOnly: true });
  expect(flowRunRowStatus({ ...legacy, execution_phase: "admission", status: "cancelled", flow_run_id: null }))
   .toEqual({ summary: "FlowRun request cancelled before execution.", status: "cancelled", admissionOnly: true });
 });
 it("renders the old 55ms success as submission with current cancellation without rewriting facts", () => {
  const client = new QueryClient();
  client.setQueryData(qk.flowRunSummary("session", "flow"), { status: "ok", session_id: "session", flow_run_id: "flow", flow_status: "cancelled" } as FlowRunSummaryDTO);
  const operation = { view_boundary: { kind: "current_latest" }, operation_id: "tool", operation_kind: "tool_invocation", operation_status: "finished", outcome: "success", tool_id: "tool:graph.run", title: "FlowRun", summary: "FlowRun completed successfully.", target_ref: { kind: "operation", session_id: "session", operation_id: "tool" }, provenance_refs: [], created_at: "2026-09-24T00:00:00.000Z", started_at: "2026-09-24T00:00:00.000Z", updated_at: "2026-09-24T00:00:00.055Z", terminal_at: "2026-09-24T00:00:00.055Z" } as OperationDTO;
  const source = { item_id: "source", item_ordinal: 1, conversation_id: "conversation_captain", item_kind: "tool_call", body: { kind: "none" }, artifact_refs: [], created_at: operation.created_at, tool: { tool_invocation_id: "tool", tool_id: "tool:graph.run", operation_status: "finished", outcome: "success", detail: { kind: "json", value: { graph_id: "graph" }, omitted: false, omitted_chars: 0, omitted_records: 0 }, operation_ref: operation.target_ref } } as ConversationItemDTO;
  const result = { ...source, item_id: "result", item_kind: "tool_result", tool: { ...source.tool!, graph_run: legacy, detail: { kind: "json", value: { ok: true, payload: "[redacted]" }, omitted: false, omitted_chars: 0, omitted_records: 0 } } } as ConversationItemDTO;
  const html = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationToolInvocationRow sessionId="session" sourceItem={source} resultItem={result} operation={operation} /></QueryClientProvider>);
  expect(html).toContain('data-tool-outcome="cancelled"');
  expect(html).not.toContain('aria-expanded');
  expect(html).toContain("Submission: "); expect(html).toContain("55ms");
  expect(html).not.toContain("FlowRun completed successfully.");
  expect(operation.outcome).toBe("success");
  client.clear();
 });
 it("uses the exact Flow while a blocking FlowRun has no result, with no generic dropdown", () => {
  const client = new QueryClient();
  client.setQueryData(qk.flowRunSummary("session", "flow"), { status: "ok", session_id: "session", flow_run_id: "flow", flow_status: "paused", presentation: { graph_name: "Pricing review" } } as FlowRunSummaryDTO);
  client.setQueryData(qk.flowRunSummary("session", "other"), { status: "ok", session_id: "session", flow_run_id: "other", flow_status: "running" } as FlowRunSummaryDTO);
  const operation = { operation_id: "tool", operation_kind: "tool", tool_id: "tool:graph.run", operation_status: "running", title: "FlowRun", graph_run: { graph_id: "graph", flow_run_id: "flow", status: "running", execution_phase: "execution" } } as OperationDTO;
  const source = { item_id: "source", item_ordinal: 1, conversation_id: "captain", created_at: "2026-09-27T00:00:00.000Z", item_kind: "tool_call", body: { kind: "none" }, artifact_refs: [], tool: { tool_invocation_id: "tool", tool_id: "tool:graph.run", operation_status: "running", operation_ref: { kind: "operation", session_id: "session", operation_id: "tool" } } } as ConversationItemDTO;
  const html = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationToolInvocationRow sessionId="session" sourceItem={source} operation={operation} openTab={() => {}} /></QueryClientProvider>);
  expect(html).toContain('data-tool-outcome="paused"');
  expect(html).toContain('tool-result warn');
  expect(html).toContain("paused");
  expect(html).toContain("Pricing review");
  expect(html).toContain("Open FlowRun");
  expect(html).not.toContain("aria-expanded");
  expect(html).not.toContain("running");
  expect(operation.operation_status).toBe("running");
  client.clear();
 });
 it("shows the exact pending Flow question beside its FlowRun and removes settled questions", () => {
  const client = new QueryClient();
  const question = { input_request_id: "input-precise", node_run_id: "node-run", graph_node_id: "approval", status: "pending" as const,
   question: "Please review the report;\nApprove only the current candidate hash.", answer_label: "User decision", created_at: "2026-10-03T00:00:00.000Z" };
  const presentation = { graph_name: "Sample candidate catalog review", input_requests: [question] };
  const summary = { status: "ok", session_id: "session", flow_run_id: "flow", flow_status: "waiting_input",
   presentation } as FlowRunSummaryDTO;
  const otherSummary = { ...summary, flow_run_id: "other", presentation: { ...presentation, input_requests: [{ ...question, question: "Other run's question" }] } };
  client.setQueryData(qk.flowRunSummary("session", "flow"), summary);
  client.setQueryData(qk.flowRunSummary("session", "other"), otherSummary);
  const operation = { operation_id: "tool", tool_id: "tool:graph.run", operation_status: "running",
   graph_run: { graph_id: "graph", flow_run_id: "flow", status: "running", execution_phase: "execution" } } as OperationDTO;
  const source = { item_id: "source", item_ordinal: 1, conversation_id: "captain", created_at: "2026-10-03T00:00:00.000Z",
   item_kind: "tool_call", body: { kind: "none" }, artifact_refs: [],
   tool: { tool_invocation_id: "tool", tool_id: "tool:graph.run", operation_status: "running",
    operation_ref: { kind: "operation", session_id: "session", operation_id: "tool" } } } as ConversationItemDTO;
  const render = () => renderToStaticMarkup(<QueryClientProvider client={client}><ConversationToolInvocationRow sessionId="session" sourceItem={source} operation={operation} openTab={() => {}} /></QueryClientProvider>);
  const waiting = render();
  expect(waiting).toContain("Sample candidate catalog review");
  expect(waiting).toContain("Please review the report;");
  expect(waiting).toContain("Approve only the current candidate hash.");
  expect(waiting).toContain('class="inline-command-form graph-run-input-form"');
  expect(waiting).toContain('aria-label="User decision"');
  expect(waiting).not.toContain("Other run&#x27;s question");
  // Another branch can keep the Flow running while this question waits.
  client.setQueryData(qk.flowRunSummary("session", "flow"), { ...summary, flow_status: "running" });
  expect(render()).toContain("graph-run-input-form");
  // The Captain page lists the question above its composer; the card does not repeat it.
  expect(renderToStaticMarkup(<QueryClientProvider client={client}><PageListedQuestionsContext.Provider value={new Set(["input-precise"])}>
   <ConversationToolInvocationRow sessionId="session" sourceItem={source} operation={operation} openTab={() => {}} />
  </PageListedQuestionsContext.Provider></QueryClientProvider>)).not.toContain("graph-run-input-form");
  client.setQueryData(qk.flowRunSummary("session", "flow"), { ...summary, presentation: { ...presentation, input_requests: [{ ...question, status: "answered" }] } });
  expect(render()).not.toContain("graph-run-input-form");
  client.setQueryData(qk.flowRunSummary("session", "flow"), { ...summary, flow_status: "succeeded" });
  expect(render()).not.toContain("graph-run-input-form");
  client.setQueryData(qk.flowRunSummary("session", "flow"), summary);
  const terminal = { ...source, item_id: "result", item_kind: "tool_result", tool: { ...source.tool,
   graph_run: { graph_id: "graph", flow_run_id: "flow", status: "cancelled", execution_phase: "terminal" } } } as ConversationItemDTO;
  const staleWaiting = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationToolInvocationRow sessionId="session" sourceItem={source} resultItem={terminal} operation={operation} openTab={() => {}} /></QueryClientProvider>);
  expect(staleWaiting).toContain('data-tool-outcome="cancelled"');
  expect(staleWaiting).not.toContain("graph-run-input-form");
  expect(staleWaiting).not.toContain("Approve only the current candidate hash.");
  client.clear();
 });
 it("does not guess a Flow or claim execution for an old host's outstanding call", () => {
  const client = new QueryClient();
  const operation = { operation_id: "tool", operation_kind: "tool", tool_id: "tool:graph.run", operation_status: "running", title: "FlowRun" } as OperationDTO;
  const source = { item_id: "source", item_ordinal: 1, conversation_id: "captain", created_at: "2026-09-27T00:00:00.000Z", item_kind: "tool_call", body: { kind: "none" }, artifact_refs: [], tool: { tool_invocation_id: "tool", tool_id: "tool:graph.run", operation_status: "running", operation_ref: { kind: "operation", session_id: "session", operation_id: "tool" } } } as ConversationItemDTO;
  const html = renderToStaticMarkup(<QueryClientProvider client={client}><ConversationToolInvocationRow sessionId="session" sourceItem={source} operation={operation} openTab={() => {}} /></QueryClientProvider>);
  expect(html).toContain("awaiting result");
  expect(html).not.toContain("running");
  expect(html).not.toContain("Open FlowRun");
  expect(html).not.toContain("aria-expanded");
  client.clear();
 });
 it("refreshes an unbound blocking call on admission and then subscribes only to its exact Flow", () => {
  const key = ["read", "session", "conversation", "captain", "page"];
  const operation = { tool_id: "tool:graph.run", operation_status: "running" } as OperationDTO;
  const page = { status: "ok", session_id: "session", kind: "conversation", recent_turns: [{ items: [{ tool: { operation } }] }] } as ConversationPageDTO;
  const push = { kind: "target_updated", session_id: "session", affected_targets: [], read_model_hints: [{ kind: "flow_run_page", session_id: "session", flow_run_id: "flow" }] } as unknown as Extract<ServerPush, {kind:"target_updated"}>;
  expect(liveReadInvalidations(push, "session", [], [[key, page]])).toContainEqual({queryKey:key, exact:true});
  operation.graph_run = { graph_id: "graph", flow_run_id: "flow", status: "running", execution_phase: "execution" };
  const invalidations = liveReadInvalidations(push, "session", [], [[key, page]]);
  expect(invalidations).not.toContainEqual({queryKey:key, exact:true});
  expect(invalidations).toContainEqual({queryKey:qk.flowRunSummary("session", "flow"), exact:true});
 });
});
