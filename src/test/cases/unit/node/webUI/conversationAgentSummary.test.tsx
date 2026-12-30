import { SessionBackgroundContext } from "../../../../../webUI/sessions/sessionBackgroundContext";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ConversationAgentSummaryDTO, ConversationItemToolDTO } from "../../../../../server";
import { serverPushSchema } from "../../../../../core";
import { agentSummaryConversationTab } from "../../../../../webUI/operations/agentToolPresentation";
import { ConversationAgentToolRow } from "../../../../../webUI/conversations/conversationAgentToolRow";
import { liveReadInvalidations } from "../../../../../webUI/data/liveInvalidation";
import { qk } from "../../../../../webUI/data/queryKeys";
import { operationSupportsDropdown } from "../../../../../webUI/operations/toolDisplayPolicy";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";
import * as theme from "../../../../../webUI/components/theme";

const sessionId = "session_summary";
const operationId = "agent_spawn";
const summary: ConversationAgentSummaryDTO = {
 task_label: "Review the actual files", prompt_available: true, spawn_state: "created",
 parent_conversation_id: "parent", parent_turn_id: "parent_turn",
 child_actor_id: "child_actor", child_conversation_id: "shared_teammate_conversation", child_turn_id: "exact_child_turn",
 child_turn_status: "completed", child_started_at: "2026-09-24T00:00:00Z", child_terminal_at: "2026-09-24T00:00:13Z",
};
const tool: ConversationItemToolDTO = {
 tool_invocation_id: operationId, tool_id: "tool:agent.spawn", operation_status: "finished", outcome: "success", agent: summary,
 operation_ref: { kind: "operation", session_id: sessionId, operation_id: operationId },
};

describe("Conversation Agent compact summaries", () => {
 it("selects an exact background spawn while its transcript summary is still pending",()=>{
  const client=new QueryClient();
  const pending={...summary,spawn_state:"not_created" as const,mode:undefined};
  const render=(id:string)=>renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(SessionBackgroundContext.Provider,{value:{model:{rows:[{id:"agent_spawn:"+operationId,kind:"spawn",label:"Task",status:"Running",history:false,agent:{agent_spawn_id:operationId} as never}]},selectedAsyncWork:{kind:"spawn",operationId:id},revealBackgroundItem:()=>{},selectAsyncWork:()=>{}}},createElement(ConversationAgentToolRow,{sessionId,tool:{...tool,agent:pending},operationId,status:"success",summaryOnly:true}))));
  try {expect(render(operationId)).toContain('data-async-selected="true"');expect(render(operationId)).toContain('aria-pressed="true"');expect(render("other-spawn")).not.toContain('data-async-selected="true"');}finally{client.clear();}
 });
 it.each(["classic", "notebook"] as const)("preserves Teammate/Nimbling summary-only entry and task in %s", (appearance) => {
  const spy = vi.spyOn(theme, "useTheme").mockReturnValue({ theme: appearance, persisted: true });
  const client = new QueryClient();
  try {
   for (const child of [{ child_actor_kind: "ordinary", child_teammate_id: "reviewer" }, { child_actor_kind: "nimbling", child_teammate_id: undefined }]) {
    const agent = { ...summary, ...child };
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ConversationAgentToolRow, { sessionId, tool: { ...tool, agent }, operationId, status: "success", summaryOnly: true, openTab: () => {} })));
    expect(html).toContain("Review the actual files");
    expect(html).toContain("Open detail");
    expect(html).not.toContain("agent-task-prompt");
    const tab = agentSummaryConversationTab(agent);
    if (child.child_teammate_id) expect(tab).toMatchObject({ id: "teammate:reviewer", kind: "teammate", teammateId: "reviewer" });
    else {
     expect(tab).toMatchObject({ kind: "agent", conversationId: "shared_teammate_conversation", conversationTurnId: "exact_child_turn", parentTurnId: "parent_turn" });
     expect(tab?.teammateId).toBeUndefined();
    }
   }
   expect(client.getQueryCache().find({ queryKey: qk.operation(sessionId, operationId), exact: true })).toBeUndefined();
  } finally { client.clear(); spy.mockRestore(); }
 });
 it("names a Nimbling's icon on hover by its task, not just its kind", () => {
  const client = new QueryClient();
  try {
   const nimbling = { ...tool, agent: { ...summary, child_actor_kind: "nimbling" as const } };
   const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ConversationAgentToolRow, {
    sessionId, tool: nimbling, operationId, status: "success", summaryOnly: true, openTab: () => {},
   })));
   expect(html).toMatch(/<span class="identity-avatar"[^>]*title="Review the actual files"/);
  } finally { client.clear(); }
 });
 it("shows exact task, child status and navigation without mounting the full operation read", () => {
  const client = new QueryClient();
  try {
   const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ConversationAgentToolRow, {
    sessionId, tool, operationId, status: "success", summaryOnly: true, openTab: () => {},
   })));
   expect(html).toContain("Review the actual files");
   expect(html).toContain('data-tool-outcome="completed"');
   expect(html).toContain('class="tool-duration">13s');
   expect(html).toContain("Open detail");
   expect(html).not.toContain('disabled=""');
   expect(html).not.toContain("agent-task-prompt");
   expect(client.getQueryCache().find({ queryKey: qk.operation(sessionId, operationId), exact: true })).toBeUndefined();
   expect(agentSummaryConversationTab(summary)).toMatchObject({ kind: "agent", conversationId: "shared_teammate_conversation", conversationTurnId: "exact_child_turn", parentTurnId: "parent_turn" });
   expect(agentSummaryConversationTab({ ...summary, spawn_state: "not_created" })).toBeUndefined();
  } finally { client.clear(); }
 });
 it("refreshes the owning parent summary on exact child progress, including an already-finished admission", () => {
  const page = buildFreshConversationPageFixture({ sessionId, conversationId: "parent", title: "Parent", status: "open",
   owner: { kind: "actor", actor_id: "parent_actor", actor_kind: "ordinary", lifecycle: "active" },
   now: "2026-09-24T00:00:00Z", messages: [], currentTurn: { turnId: "parent_turn", status: "completed", text: "request" } });
  page.recent_turns[0].items.push({ item_id: "call", conversation_id: "parent", item_kind: "tool_call", item_ordinal: 2,
   body: { kind: "none" }, artifact_refs: [], tool, created_at: "2026-09-24T00:00:00Z", producer_turn_id: "parent_turn" });
  const key = qk.conversation(sessionId, "parent");
  const invalidations = (turnId: string) => {
   const push = serverPushSchema.parse({ kind: "target_updated", session_id: sessionId, server_message_id: "push", sent_at: "2026-09-24T00:00:01Z",
    latest_event_seq: 1, affected_targets: [], read_model_hints: [
     { kind: "conversation_page", session_id: sessionId, conversation_id: "shared_teammate_conversation" },
     { kind: "conversation_turn", session_id: sessionId, conversation_id: "shared_teammate_conversation", turn_id: turnId },
    ] });
   if (push.kind !== "target_updated") throw new Error("Expected target update");
   return liveReadInvalidations(push, sessionId, [], [[key, page]]);
  };
  expect(invalidations("exact_child_turn")).toContainEqual({ queryKey: key, exact: true });
  expect(invalidations("later_unrelated_turn")).not.toContainEqual({ queryKey: key, exact: true });
 });
 it("keeps running ordinary tool disclosure available with payload-presence metadata", () => {
  const operation = { operation_id: "file-read", operation_kind: "tool" as const, tool_id: "tool:file.read", operation_status: "running" as const };
  expect(operationSupportsDropdown(operation, undefined, "available")).toBe(true);
  expect(operationSupportsDropdown(operation, undefined, "none")).toBe(false);
  expect(operationSupportsDropdown({ ...operation, tool_id: "tool:graph.create" }, undefined, "available")).toBe(false);
 });
 it("invalidates summary and full Flow independently on real Flow hints", () => {
  const push = serverPushSchema.parse({ kind: "target_updated", session_id: sessionId, server_message_id: "push", sent_at: "2026-09-24T00:00:01Z",
   latest_event_seq: 1, affected_targets: [], read_model_hints: [{ kind: "flow_run_page", session_id: sessionId, flow_run_id: "flow" }] });
  if (push.kind !== "target_updated") throw new Error("Expected target update");
  const entries = liveReadInvalidations(push, sessionId);
  expect(entries).toContainEqual({ queryKey: qk.flowRunSummary(sessionId, "flow"), exact: true });
  expect(entries).toContainEqual({ queryKey: qk.flowRun(sessionId, "flow"), exact: true });
 });
});
