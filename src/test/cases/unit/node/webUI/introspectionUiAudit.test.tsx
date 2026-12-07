import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IntrospectionResultView, introspectionRowTab } from "../../../../../webUI/operations/introspectionView";
import { InlineOperationDetails } from "../../../../../webUI/operations/operationDetailContent";
import { type WebTab } from "../../../../../webUI/navigation/tab";
import { agentConversationContinuation } from "../../../../../webUI/navigation/openTab";
import { FlowRunOutput } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { operationSupportsDetailed } from "../../../../../webUI/operations/toolDisplayPolicy";
import type { IntrospectionToolDetailView, OperationDetailDTO } from "../../../../../server";
const behavioral = (view: string, data: NonNullable<IntrospectionToolDetailView["result"]>["data"]): NonNullable<IntrospectionToolDetailView["result"]> => ({domain:"query",view,data,snapshot_event_seq:42});
const view = (value: NonNullable<IntrospectionToolDetailView["result"]>): IntrospectionToolDetailView => ({result:value,dataset_label:value.view,scope:"session",scope_label:"Session"});
describe("Introspection UI navigation and density regressions",()=>{
 it("renders conversation summaries without displaying the last message's internal record",()=>{
  const value=behavioral("conversations",{items:[{conversation_id:"c",title:"Inventory",latest_message:{item_id:"hidden_internal_message_id",item_ordinal:21,summary:"Recorded tool result"}}]});
  const html=renderToStaticMarkup(createElement(IntrospectionResultView,{view:view(value),openTab:()=>{}}));
  expect(html).toContain("Recorded tool result");expect(html).not.toContain("hidden_internal_message_id");expect(html).not.toContain("source-code-viewer");expect(html).toContain('aria-label="Open Inventory"');
 });
 it("gives exact structured bodies a row spanning the table instead of confining them to a value cell",()=>{
  const value={domain:"flow" as const,view:"results",snapshot_event_seq:42,data:{items:[{name:"Shipment",attempt:1,value:{available:true,format:"json",value:{items:[{name:"Tea",qty:12}]}}}]}};
  const html=renderToStaticMarkup(createElement(IntrospectionResultView,{view:view(value)}));
  // Structured bodies render as one JSON tree whose root is open; nested branches mount on demand.
  expect(html).toContain('colSpan="3"');expect(html).toContain("Content below");expect(html.match(/json-document-viewer/g)).toHaveLength(1);expect(html).toContain('aria-label="Expand items"');
 });
 it("only reserves a navigation column when a row has a supported destination",()=>{
  const html=renderToStaticMarkup(createElement(IntrospectionResultView,{view:view(behavioral("events",{items:[{event_seq:2,event_type:"started"}]})),openTab:()=>{}}));
  expect(html).not.toContain('visually-hidden">Open');expect(html).not.toContain('introspection-open');
 });
 it("opens assistant replies at the owning turn and tool messages at the saved tool boundary",()=>{
  expect(introspectionRowTab({item_id:"reply",conversation_id:"c",turn_id:"t",item_kind:"assistant_output"},behavioral("messages",{}))).toMatchObject({kind:"agent",conversationId:"c",conversationTurnId:"t"});
  expect(introspectionRowTab({item_id:"tool",conversation_id:"c",tool_invocation_id:"inv"},behavioral("messages",{}))).toMatchObject({kind:"operation",operationId:"inv",snapshotEventSeq:42});
  expect(introspectionRowTab({item_id:"orphan"},behavioral("messages",{}))).toBeUndefined();
  expect(introspectionRowTab({operation_id:"turn-op",conversation_id:"c",turn_id:"t",task:"Count items"},behavioral("turns",{}))).toMatchObject({kind:"agent",conversationTurnId:"t",title:"Count items"});
 });
 it("wires inline records to navigation as well as dedicated details",()=>{
  const introspection=view(behavioral("conversations",{items:[{conversation_id:"c",title:"Inventory"}]}));
  const data={view:{kind:"tool",tool_id:"tool:introspection.query",introspection}} as OperationDetailDTO;
  const html=renderToStaticMarkup(createElement(InlineOperationDetails,{data,openTab:()=>{}}));expect(html).toContain('aria-label="Open Inventory"');
 });
 it("allows direct detail navigation from recorded availability, without introducing Overview detail",()=>{
  for(const id of ["tool:introspection.query","tool:introspection.flow","tool:file.read","tool:shell.run"]) {
   expect(operationSupportsDetailed({operation_id:"op",operation_kind:"tool",operation_status:"finished",tool_id:id},{kind:"generic",operation_kind:"tool",operation_status:"finished"},"available")).toBe(true);
  }
  expect(operationSupportsDetailed({operation_id:"op",operation_kind:"tool",operation_status:"finished",tool_id:"tool:introspection.overview"},{kind:"generic",operation_kind:"tool",operation_status:"finished"},"available")).toBe(false);
 });
 it("preserves the parent and nonempty title when a delegated task becomes a full conversation",()=>{
  const parent:WebTab={id:"captain",kind:"captain",title:"Captain agent"};
  const active:WebTab={id:"agent:c:t",kind:"agent",title:"Shipment review",conversationId:"c",conversationTurnId:"t",returnTab:parent,parentConversationId:"captain-c",parentTurnId:"captain-t"};
  expect(agentConversationContinuation({id:"agent:c",kind:"agent",title:"",conversationId:"c"},active)).toMatchObject({id:"agent:c",title:"Shipment review",conversationTurnId:undefined,returnTab:parent,parentTurnId:"captain-t"});
  const unrelated:WebTab={id:"agent:other",kind:"agent",title:"Other",conversationId:"other"};expect(agentConversationContinuation(unrelated,active)).toBe(unrelated);
 });
 it("makes even short pretty-printed JSON outputs collapsible without removing content or attachments",()=>{
  // FlowOutput now reads full content through TanStack Query and shows JSON as a tree with its root open.
  const html=renderToStaticMarkup(createElement(QueryClientProvider,{client:new QueryClient()},createElement(FlowRunOutput,{output:{output_emission_id:"out",graph_node_id:"output",label:"Shipment",text:JSON.stringify({items:[{name:"Tea",qty:12},{name:"Coffee",qty:8}],confirmed:false}),truncated:false,artifacts:[{artifact_id:"report",kind:"file",mime:"text/plain",content_url:"/report.txt",label:"Report"}]}})));
  expect(html).toContain('<details class="flow-output">');expect(html).toContain('<summary>Shipment');expect(html).not.toContain('<details class="flow-output" open');expect(html).toContain('aria-label="Expand items"');expect(html).toContain("confirmed");expect(html).toContain('href="/report.txt"');expect(html).toContain("json-document-viewer");
 });
});
