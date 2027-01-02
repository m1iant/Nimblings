import { ReportComposerOptions, reportAttachmentDraft } from "../../../../../webUI/sessions/restartReportAttachment";
import { createInputDraft } from "../../../../../webUI/conversations/input/orderedInputDraft";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReopenReportDocument, ReopenReportEntryView, ReopenReportCompactEntry, ReopenReportPanel, type ReopenItem, type ReopenReport } from "../../../../../webUI/sessions/reopenReport";
import { ReopenReportActions } from "../../../../../webUI/sessions/reopenReportActions";
import { readClient } from "../../../../../webUI/data/readClient";
import { qk } from "../../../../../webUI/data/queryKeys";
import { SessionPicker } from "../../../../../webUI/sessions/sessionHistory";
import type { SessionListItemDTO, SessionReopenReportsDTO } from "../../../../../server";

const at = "2030-01-02T00:00:00.000Z";
const kinds: ReopenItem["kind"][] = ["interrupted_turn", "interrupted_node", "paused_flow", "held_queue", "unknown_operation", "interrupted_background_turn", "owed_notice", "due_reminder", "kill_step", "pending_questionnaire"];
function item(kind: ReopenItem["kind"], overrides: Partial<ReopenItem> = {}): ReopenItem {
 return { kind, object_id: kind, object_ids: {}, boundary_ref: {epoch_id:"ended",event_seq:4}, initiator: { actor_id:"actor_captain", source_ref:{turn_id:null,tool_invocation_id:null,input_item_id:null,command_id:null}, first_line:`The real initiating text for ${kind}`,truncated:false}, boundary_kind:"model",
  at_generation:{boundary_kind:"model",runtime_fact:"interrupted",external_outcome:"unknown",unknown_reason:"host_lost_process"}, current:{state:"open",code:"resume_pending",evidence_refs:[]},actions:[],...overrides };
}
function report(items: ReopenItem[] = kinds.map(kind => item(kind)), id=10): ReopenReport {
 return { report_id:id,ended_epoch_id:"ended",opened_epoch_id:`opened_${id}`,reopened_at:at,generated_at:at,exit_kind:"lost",resolved:false,copy_text:"SERVER TEXT\nunchanged\n",sections:[{conversation_id:"conversation_captain",actor:{actor_id:"actor_captain",actor_kind:"captain",teammate_id:null,owner_discriminator:"captain"},items}] };
}
function renderAction(value: ReopenItem, stale=false): string {
 const client = new QueryClient({defaultOptions:{queries:{retry:false,gcTime:Infinity}}});
 try { return renderToStaticMarkup(<QueryClientProvider client={client}><ReopenReportActions sessionId="session_a" item={value} section={report().sections[0]!} disabled={stale} openTab={() => {}} /></QueryClientProvider>); }
 finally { client.clear(); }
}
afterEach(() => vi.unstubAllGlobals());
it.each(["due_reminder", "owed_notice"] as const)("shows the exact original reminder call and offers its detail for %s", kind => {
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity}}});
 const reminder=item(kind,{object_ids:{reminder_id:"reminder_different_from_call"},initiator:{actor_id:"actor_captain",source_ref:{turn_id:"origin",tool_invocation_id:"original_call",input_item_id:null,command_id:null},first_line:"Source text unavailable",truncated:false}});
 client.setQueryData(qk.reopenReports("session"),{status:"ok",session_id:"session",snapshot_event_seq:40,reports:[report([reminder])]});
 client.setQueryData(qk.tree("session"),{status:"ok",nodes:[]});
 client.setQueryData(qk.operation("session","original_call"),{status:"ok",view:{kind:"tool",tool_invocation_id:"original_call",tool_id:"tool:captain.reminder_set",input_value:{delay_seconds:43000,note:"ORIGINAL-REMINDER-TEXT"}}});
 try {
  const html=renderToStaticMarkup(<QueryClientProvider client={client}><ReopenReportPanel sessionId="session" openTab={()=>{}} /></QueryClientProvider>);
  expect(html).toContain("ORIGINAL-REMINDER-TEXT");expect(html).toContain("43000");expect(html).toContain("captain.reminder_set");
  expect(html).not.toContain("Source text unavailable");expect(html).toContain(">Open original call</button>");
 } finally {client.clear();}
});
describe("read-only reopen report document", () => {
 it("explains that restart losses are information, with optional confirmation on Processes",()=>{
  const lost=item("unknown_operation",{current:{state:"informational",code:"process_outcome_unknown",evidence_refs:[]}});
  const child=item("interrupted_background_turn",{current:{state:"informational",code:"interrupted",evidence_refs:[]}});
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report([lost,child])]} />);
  expect(html).toContain("no confirmation required");expect(html).toContain("check effects before rerunning");
  expect(html).toContain("Interrupted by host restart; not rerun");
  expect(renderAction(lost)).not.toContain(">Confirm it has ended</button>");
 });
 it.each(kinds)("renders %s and distinguishes generation, outcome and now", kind => {
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report([item(kind)])]} />);
  expect(html).toContain(`data-kind="${kind}"`); expect(html).toContain("The real initiating text");
  expect(html).toContain("At generation");expect(html).toContain("Now");expect(html).toContain("Waiting for Resume or Abandon");
  expect(html).toContain("Unknown.");expect(html).toContain("Previous host was lost.");
 });
 it("keeps the immutable unknown outcome after resolution, mutes the row and attributes only recorded facts", () => {
  const done=item("unknown_operation", {current:{state:"resolved",code:"shell_process.confirm_ended",evidence_refs:[],resolved_by:{actor:"user",action:"shell_process.confirm_ended",at}}});
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report([done])]} />);
  expect(html).toContain('data-state="resolved"');expect(html).toContain("Handled by</dt><dd>User");expect(html).toContain("Confirmed the command has ended");expect(html).toContain('dateTime="'+at+'"');expect(html).toContain("Unknown.");
  expect(html).toContain("At reopening, the outcome was unknown");
  expect(html).not.toContain("Command outcome unknown");
  done.current.resolved_by!.actor=null;
  expect(renderToStaticMarkup(<ReopenReportDocument reports={[report([done])]} />)).not.toContain("Not recorded");
 });
 it("groups repeated reopens independently, with a Flow subsection inside Captain", () => {
  const first=report([item("paused_flow",{object_ids:{flow_run_id:"flow_a"}})]),second=report([item("owed_notice",{current:{state:"informational",code:"notice_owed",evidence_refs:[]}})],20);
  second.exit_kind="closed";second.reopened_at="2030-01-03T00:00:00.000Z";
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[second,first]} />);
  expect(html.indexOf('data-report-id="20"')).toBeLessThan(html.indexOf('data-report-id="10"'));
  expect(html).toContain('class="reopen-report-flow"><h4>Flow');expect(html).toContain("Previous host closed normally.");
  expect(html).toContain("1 report item needs your action.");
 });
 it("counts only current open items, without an attention card for informational or resolved reports", () => {
  const info=report([item("owed_notice",{current:{state:"informational",code:"notice_owed",evidence_refs:[]}})]);
  const html=renderToStaticMarkup(<ReopenReportEntryView reports={[info]} onOpen={() => {}} />);
  expect(html).not.toContain('class="reopen-report-entry"');expect(html).not.toContain("unfinished");expect(html).toContain("Reopen reports");
  expect(renderToStaticMarkup(<ReopenReportEntryView reports={[info,report([item("held_queue")])]} onOpen={() => {}} />)).toContain("Nimblings reopened with 1 unfinished item — Open report");
  expect(renderToStaticMarkup(<ReopenReportEntryView reports={[]} onOpen={() => {}} />)).toBe("");
 });
 it("offers only existing actions supplied by the current read, with disabled reasons and no writes for information", () => {
  const value=item("paused_flow",{object_ids:{flow_run_id:"flow_a"},actions:[{action:"continue",available:false,reason:"session_paused",target:{conversation_id:"conversation_captain",flow_run_id:"flow_a"},boundary_ref:{epoch_id:"ended",event_seq:4}}]});
  expect(renderAction(value)).toMatch(/disabled=""[^>]*title="session paused"[^>]*>Continue/);
  value.actions[0]!.available=true;
  expect(renderAction(value,true)).toMatch(/disabled=""[^>]*>Continue/);
  value.current.state="resolved";expect(renderAction(value)).not.toContain(">Continue</button>");
  const info=item("owed_notice",{current:{state:"informational",code:"notice_owed",evidence_refs:[]}});
  expect(renderAction(info)).toBe("");
 });
 it("opens questionnaires instead of submitting an empty answer", () => {
  const value=item("pending_questionnaire",{actions:[{action:"answer",available:true,target:{conversation_id:"conversation_captain",input_request_id:"ask"},boundary_ref:{epoch_id:null,event_seq:4}},{action:"open_conversation",available:true,target:{conversation_id:"conversation_captain"},boundary_ref:{epoch_id:null,event_seq:4}}]});
  const html=renderAction(value);expect(html).toContain("Open questionnaire");expect(html).not.toContain(">Answer</button>");
 });
 it("reads and preserves the server's copy text byte for byte through the public URL",async () => {
  const data:SessionReopenReportsDTO={status:"ok",session_id:"session/a",snapshot_event_seq:40,reports:[report()]};
  const fetcher=vi.fn(async(ignoredInput: RequestInfo | URL)=>new Response(JSON.stringify(data),{status:200}));vi.stubGlobal("fetch",fetcher);
  const got=await readClient.reopenReports("session/a");
  expect(fetcher.mock.calls[0]?.[0]).toBe("/sessions/session%2Fa/reopen-reports?include_resolved=true");
  expect(got.reports[0]!.copy_text).toBe(data.reports[0]!.copy_text);
 });
 it("uses the list's known count over cache and falls back to cache only for unknown Sessions", () => {
  const client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:Infinity}}});
  for(const id of ["zero","cached"]) client.setQueryData(qk.reopenReports(id),{status:"ok",session_id:id,snapshot_event_seq:40,reports:[report()]});
  const session=(id:string,count:number|null):SessionListItemDTO&{reopen_report_open_item_count:number|null}=>({session_id:id,title:id,session_status:"open",updated_at:at,conversation_count:1,flow_run_count:0,active_flow_run_count:0,interrupted_flow_run_count:0,reopen_report_open_item_count:count});
  const fetcher=vi.fn();vi.stubGlobal("fetch",fetcher);
  const consoleError=vi.spyOn(console,"error");
  try { const html=renderToStaticMarkup(<QueryClientProvider client={client}><SessionPicker sessions={[session("positive",2),session("zero",0),session("cached",null),session("unknown",null)]} loading={false} error={null} onChoose={()=>{}} onNew={()=>{}} onBack={()=>{}} onOpenTeammates={()=>{}} onRefresh={()=>{}} onOpenSettings={()=>{}} /></QueryClientProvider>);
   const row=(id:string)=>{const start=html.indexOf(`<strong>${id}</strong>`);expect(start).toBeGreaterThan(-1);return html.slice(start,html.indexOf("</button>",start));};
   expect(html).toContain('aria-label="Delete positive"');
   expect(row("positive")).toContain("Waiting for you");expect(row("zero")).not.toContain("Waiting for you");
   expect(row("cached")).toContain("Waiting for you");expect(row("unknown")).not.toContain("Waiting for you");
   expect(fetcher).not.toHaveBeenCalled();expect(consoleError).not.toHaveBeenCalled();
  } finally {client.clear();consoleError.mockRestore();}
 });
 it("renders the Workspace Home directory, getting-started guide permanently alongside the session table and empty state", () => {
  const client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:Infinity}}});
  try {
   const emptyHtml=renderToStaticMarkup(<QueryClientProvider client={client}><SessionPicker sessions={[]} workspaceRoot="/Users/test-user/my-project" loading={false} error={null} onChoose={()=>{}} onNew={()=>{}} onOpenTeammates={()=>{}} onRefresh={()=>{}} onOpenSettings={()=>{}} /></QueryClientProvider>);
   expect(emptyHtml).toContain("my-project");
   expect(emptyHtml).toContain("/Users/test-user/my-project");
   expect(emptyHtml).not.toContain("Workspace Home");
   expect(emptyHtml).not.toContain("Back to conversation");
   expect(emptyHtml).toContain("Session history");
   expect(emptyHtml).toContain("Your first session starts here.");
   expect(emptyHtml).toContain("Getting started");
   expect(emptyHtml).toContain("Configure models");
   expect(emptyHtml).toContain("Define Teammates");
   expect(emptyHtml).toContain("Start with Captain &amp; Graphs");
   expect(emptyHtml).toContain("Captain");
   expect(emptyHtml).toContain("Graph");
   expect(emptyHtml).toContain("FlowRun");
   expect(emptyHtml).toContain("Timeline");
   expect(emptyHtml).toContain("start-mascot-image");
  } finally {client.clear();}
 });
});

it("distinguishes persistent Captain decisions, page hand-back and unattributed legacy hand-back", () => {
 const handed = (requestedBy: Record<string,string>): ReopenItem => item("unknown_operation", { current: { state: "informational", code: "untracked_external_outcome_unknown", evidence_refs: [], resolved_by: { handed_back: { action_id: "handback", at, requested_by: requestedBy } } } });
 const captainHandBack = handed({ kind: "captain", actor_id: "actor_captain", conversation_id: "captain", tool_invocation_id: "tool" });
 const user = handed({ actor_id: "actor_captain", conversation_id: "captain" });
 const unknown = handed({ actor_id: "actor_captain" });
 for (const [member, text] of [[captainHandBack,"Handed back by Captain at"],[user,"Handed back by you at"],[unknown,"Handed back at"]] as const) expect(renderToStaticMarkup(<ReopenReportDocument reports={[report([member])]} />)).toContain(text);
 const left = item("paused_flow", { resolutions: [{ actor_id: "actor_captain", action: "leave", note: "Check external effects first.", recorded_at: at, input_item_id: "input", tool_invocation_id: "tool", outcome: { status: "left" } }] });
 const html = renderToStaticMarkup(<ReopenReportDocument reports={[report([left])]} />);
 expect(html).toContain("Left for you by Captain: Check external effects first."); expect(html).toContain('data-state="open"'); expect(html).not.toContain("Handed back by Captain");
 const failed = { ...left, resolutions: [{ ...left.resolutions![0]!, action: "hand_back", outcome: { status: "failed" } }] };
 expect(renderToStaticMarkup(<ReopenReportDocument reports={[report([failed])]} />)).not.toContain("Left for you");
});

it("defaults Analyze only off and renders both exact-boundary pending choices with the initiating task", () => {
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity}}});
 const source=report([item("interrupted_turn",{object_id:"pending"})]);
 client.setQueryData(qk.reopenReports("session"),{status:"ok",session_id:"session",snapshot_event_seq:40,reports:[source]});
 const draft={...reportAttachmentDraft(createInputDraft(),[source]),captainPendingTurn:{turn_id:"pending",expected_retryable_event_seq:4,choice:"abandon_and_send" as const},reportBoundarySampled:true};
 const html=renderToStaticMarkup(<QueryClientProvider client={client}><ReportComposerOptions sessionId="session" draft={draft} onChange={()=>{}} isCaptain /></QueryClientProvider>);
 expect(html).toContain("Analyze only — don&#x27;t act yet"); expect(html.match(/type="checkbox"[^>]*checked/g)).toBeNull();
 expect(html).toContain("The real initiating text for interrupted_turn"); expect(html).toContain("Abandon that turn and send report"); expect(html).toContain("Resume that turn with report as continuation instructions"); expect(html.match(/type="radio"[^>]*checked/g)).toHaveLength(1);client.clear();
});


describe("simplified report conditions", () => {
 it.each([0, 1, 2])("states the current open count once for a single report (%s)", count => {
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report(Array.from({length:count},(_,i)=>item("held_queue",{object_id:`queue_${i}`})))]} />);
  expect(html).toContain(count===0?"No actions required in this report.":count===1?"1 report item needs your action.":"2 report items need your action.");
  expect(html.includes("Opening or copying this report does not rerun anything.")).toBe(count>0);
  expect(html).not.toContain("Generating, viewing or copying");expect(html).not.toContain("unfinished items now.");expect(html).not.toContain("unfinished item now.");
 });
 it("keeps independent counts only when there are multiple reports",()=>{
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report([item("held_queue")]),report([item("held_queue"),item("paused_flow")],20)]} />);
  expect(html).toContain("3 report items need your action.");expect(html).toContain("1 unfinished item now.");expect(html).toContain("2 unfinished items now.");
 });
 it.each([0,60_000,60_001])("shows generated time only when it differs by more than one minute (%s)", delta=>{
  const value=report([]);value.generated_at=new Date(Date.parse(at)+delta).toISOString();
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[value]} />);
  expect(html).toContain('dateTime="'+at+'"');expect(html.includes("Report generated")).toBe(delta>60_000);
 });
 it("omits empty attribution, boundary and external outcome while retaining real Unknown",()=>{
  const value=item("held_queue");value.initiator.actor_id=null;value.boundary_kind=null;value.at_generation={runtime_fact:"queue_held",boundary_kind:null,external_outcome:"not_applicable"};value.current={state:"resolved",code:"queue_held",evidence_refs:[]};
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report([value])]} />);
  for(const text of ["Started by","Boundary:","External outcome","Handled by","Not recorded","Not applicable","Action and time not recorded"])expect(html).not.toContain(text);
  value.at_generation.external_outcome="unknown";
  expect(renderToStaticMarkup(<ReopenReportDocument reports={[report([value])]} />)).toContain("Unknown.");
 });
 it("collapses only resolved items, preserving their action, time, unknown outcome and controls",()=>{
  const resolved=item("unknown_operation",{current:{state:"resolved",code:"shell_process.confirm_ended",evidence_refs:[],resolved_by:{actor:null,action:"shell_process.confirm_ended",at}}});
  const open=item("held_queue"), info=item("due_reminder",{current:{state:"informational",code:"fired",evidence_refs:[]}});
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report([resolved,open,info])]} renderActions={()=> <button>Open original object</button>} />);
  const details=html.match(/<details[^>]*data-state="resolved"[^>]*>/)?.[0];expect(details).toBeDefined();expect(details).not.toContain('open=""');
  const summary=[...html.matchAll(/<summary[^>]*>([\s\S]*?)<\/summary>/g)].find(match=>match[1]!.includes(" · Resolved"))?.[1];
  expect(summary).toContain("Command outcome at reopening · Resolved · Confirmed the command has ended");
  expect(html).toContain("Unknown.");expect(html).toContain('dateTime="'+at+'"');expect(html).toContain("Open original object");
  expect(html).not.toMatch(/<details[^>]*data-state="(?:open|informational)"/);expect(html).not.toContain("Not recorded");
 });
});


it("uses existing Flow page names and visits instead of exposing graph.run identities in source text",()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity}}});
 const paused=item("paused_flow",{object_ids:{flow_run_id:"flow_internal"}});paused.initiator.first_line="graph.run flow_internal";
 const node=item("interrupted_node",{object_ids:{flow_run_id:"flow_internal",node_run_id:"node_internal"}});
 client.setQueryData(qk.reopenReports("s"),{status:"ok",session_id:"s",snapshot_event_seq:40,reports:[report([paused,node])]});
 client.setQueryData(qk.tree("s"),{status:"ok",nodes:[]});
 client.setQueryData(qk.flowRun("s","flow_internal"),{status:"ok",presentation:{graph_name:"Audit pipeline",run_index:2,visits:[{attempts:[{node_run_id:"node_internal"}],label:"Verify changes"}]}});
 try {
  const html=renderToStaticMarkup(<QueryClientProvider client={client}><ReopenReportPanel sessionId="s" openTab={()=>{}} /></QueryClientProvider>);
  expect(html).toContain("Audit pipeline · FlowRun 2");expect(html).toContain("Verify changes");expect(html).toMatch(/class="reopen-report-intent">Audit pipeline · FlowRun 2/);expect(html).toContain("Recorded source: graph.run flow_internal");expect(html).toContain("FlowRun reference");
 } finally {client.clear();}
});


it("provides the compact shell entry without changing the open-item count",()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity}}});
 const value=report([item("held_queue"),item("owed_notice",{current:{state:"informational",code:"notice_owed",evidence_refs:[]}})]);
 client.setQueryData(qk.reopenReports("s"),{status:"ok",session_id:"s",snapshot_event_seq:40,reports:[value]});
 try {
  const html=renderToStaticMarkup(<QueryClientProvider client={client}><ReopenReportCompactEntry sessionId="s" onOpen={()=>{}} /></QueryClientProvider>);
  expect(html).toContain("1 report item · Open report");expect(html).not.toContain('class="reopen-report-entry"');
  value.sections[0]!.items[0]!.current.state="resolved";
  const quiet=renderToStaticMarkup(<ReopenReportEntryView compact reports={[value]} onOpen={()=>{}} />);
  expect(quiet).toContain("Reopen reports");expect(quiet).not.toContain("0 report");
 } finally {client.clear();}
});
