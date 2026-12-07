import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HandBackCounts, HandBackResults, ReopenHandBackControls } from "../../../../../webUI/sessions/reopenHandbackControls";
import { ReopenReportDocument, type ReopenReport } from "../../../../../webUI/sessions/reopenReport";
import { ReopenHandBackError, handBackCommand, postHandBack, previewHandBack,
 type HandBackAction, type HandBackItem, type HandBackPlan } from "../../../../../webUI/sessions/reopenHandback";

const at="2030-01-02T00:00:00.000Z";
const item:HandBackItem={kind:"unknown_operation",object_id:"operation_lost",object_ids:{operation_id:"operation_lost"},boundary_ref:{epoch_id:"lost",event_seq:4},initiator:{actor_id:"actor_teammate",source_ref:{turn_id:null,tool_invocation_id:null,input_item_id:null,command_id:null},first_line:"Check the actual command effects",truncated:false},boundary_kind:"shell",at_generation:{boundary_kind:"shell",runtime_fact:"process_outcome_unknown",external_outcome:"unknown",unknown_reason:"host_lost_process"},current:{state:"informational",code:"process_outcome_unknown",evidence_refs:[]},actions:[]};
function plan():HandBackPlan{return {snapshot_event_seq:12,execution_epoch_id:"opened",sections:[{report_id:10,reopened_at:at,conversation_id:"teammate",actor:{actor_id:"actor_teammate",actor_kind:"teammate",teammate_id:"reader",owner_discriminator:"teammate"},items:[item],excluded_item_keys:[]}],steps:[{step_key:"handoff:10:teammate",stage:"handoff",report_id:10,conversation_id:"teammate",object_id:"teammate",boundary_ref:{epoch_id:"lost",event_seq:null},ids:{}}],turns:{captain:1,teammate:2,nimbling:3,total:6},flow_run_ids:["flow"],reopen_held_queues:["queue"],notice_conversation_ids:["teammate","captain"],estimated_parallel_turns:7,blockers:[]};}
function action():HandBackAction{return {action_id:"action",execution_epoch_id:"opened",requested_at:at,phase:"completed",scope:plan(),steps:[{step_key:"handoff:10:teammate",result:"done",detail:{},recorded_at:at,retryable:false}]};}
afterEach(()=>vi.unstubAllGlobals());
describe("hand-back browser transport",()=>{
 it("encodes selection identities as JSON query fields and passes cancellation",async()=>{
  const request=vi.fn(async(...ignoredArgs:Parameters<typeof fetch>)=>Response.json({status:"ok",session_id:"session/x",...plan()}));vi.stubGlobal("fetch",request);
  const selection={report_ids:[10],excluded_conversation_ids:["other"],excluded_items:[{report_id:10,kind:item.kind,object_id:item.object_id,boundary_ref:item.boundary_ref}]};
  const abort=new AbortController();expect(await previewHandBack("session/x",selection,abort.signal)).toMatchObject(plan());
  const url=new URL(request.mock.calls[0]![0] as unknown as string,"http://test");
  expect(url.pathname).toBe("/sessions/session%2Fx/reopen-reports/hand-back-preview");
  for(const [key,value] of Object.entries(selection)) expect(JSON.parse(url.searchParams.get(key)!)).toEqual(value);
  expect(request.mock.calls[0]![1]).toEqual({signal:abort.signal});
 });
 it("sends note once, preserves a command on transport retry, and retries an action with no changed note or selection",async()=>{
  const fetcher=vi.fn().mockRejectedValueOnce(new TypeError("offline")).mockImplementation(async()=>Response.json({status:"already_applied",action:action()}));vi.stubGlobal("fetch",fetcher);
  const command=handBackCommand({report_ids:[10]},"Keep the command outcome unknown");
  await expect(postHandBack("s",command)).rejects.toMatchObject({uncertain:true,code:"network_error"});
  await expect(postHandBack("s",command)).resolves.toEqual(action());
  expect(fetcher.mock.calls[0]![1].body).toBe(fetcher.mock.calls[1]![1].body);
  expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({...command,payload:{requested_by:{actor_id:"actor_captain"},report_ids:[10],note:"Keep the command outcome unknown"}});
  await postHandBack("s",handBackCommand({},""),"action/id");
  expect(fetcher.mock.calls[2]![0]).toBe("/sessions/s/reopen-reports/hand-back/action%2Fid/retry");
  expect(JSON.parse(fetcher.mock.calls[2]![1].body).payload).toEqual({requested_by:{actor_id:"actor_captain"}});
 });
 it.each(["session_paused","session_kill_in_progress","host_closing"])("keeps the server reason and code on non-2xx %s",async code=>{
  vi.stubGlobal("fetch",vi.fn(async(...ignoredArgs:Parameters<typeof fetch>)=>Response.json({status:"rejected",code,message:"Exact server reason"},{status:409})));
  await expect(postHandBack("s",handBackCommand({},""))).rejects.toMatchObject({message:"Exact server reason",code,uncertain:false});
  await expect(previewHandBack("s")).rejects.toBeInstanceOf(ReopenHandBackError);
 });
 it("treats an unreadable POST response as uncertain, never as successful",async()=>{
  vi.stubGlobal("fetch",vi.fn(async()=>new Response("not json",{status:502})));
  await expect(postHandBack("s",handBackCommand({},""))).rejects.toMatchObject({code:"unreadable_response",uncertain:true});
 });
});
describe("hand-back preview and results",()=>{
 it("labels the Captain step when the conversation title is unavailable",()=>{
  const value=action();
  value.scope.sections[0]!.actor={actor_id:"actor_captain",actor_kind:"captain",teammate_id:null,owner_discriminator:"captain"};
  const html=renderToStaticMarkup(<HandBackResults action={value} busy={false} onRetry={()=>{}} />);
  expect(html).toContain("Hand back report section · Captain");
 });
 it("renders server hand-back provenance without a local action receipt, including informational items",()=>{
  const covered={...item,current:{...item.current,resolved_by:{handed_back:{action_id:"server_action",requested_by:{actor_id:"actor_captain"},at}}}};
  const report:ReopenReport={report_id:10,reopened_at:at,generated_at:at,ended_epoch_id:"lost",opened_epoch_id:"opened",exit_kind:"lost",resolved:true,copy_text:"immutable",sections:[{...plan().sections[0]!,items:[covered]}]};
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report]} />);
  expect(html).toContain('data-handed-back="true"');expect(html).toContain('Handed back at <time dateTime="'+at+'">');expect(html).toContain('data-state="informational"');expect(html).toContain("At reopening, the outcome was unknown");
  expect(html).not.toContain("Handed back by");expect(html).not.toContain("by Captain");expect(html).not.toContain("by actor_captain");
 });
 it.each([true,false])("shows the bulk control only when the server offers steps, including informational-only sections (%s)",eligible=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity}}});
  const preview=plan();if(!eligible)preview.steps=[];
  client.setQueryData(["read","s","reopen-hand-back-preview"],{status:"ok",...preview});
  try{const html=renderToStaticMarkup(<QueryClientProvider client={client}><ReopenHandBackControls sessionId="s" disabled={false} actions={[]} onActions={()=>{}} itemLabels={{} as Record<HandBackItem["kind"],string>} /></QueryClientProvider>);
   expect(html.includes("Hand everything back")).toBe(eligible);expect(html).not.toContain('role="dialog"');
  }finally{client.clear();}
 });
 it("disables old-host Retry using the current preview epoch without discarding completed results",()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity}}});const old=action();old.steps[0]!.result="failed";old.steps[0]!.retryable=true;
  client.setQueryData(["read","s","reopen-hand-back-preview"],{status:"ok",...plan(),execution_epoch_id:"later_host"});
  try{const html=renderToStaticMarkup(<QueryClientProvider client={client}><ReopenHandBackControls sessionId="s" disabled={false} actions={[old]} onActions={()=>{}} itemLabels={{} as Record<HandBackItem["kind"],string>} /></QueryClientProvider>);
   expect(html).toContain("The host reopened");expect(html).not.toContain(">Retry</button>");
  }finally{client.clear();}
 });
 it("draws each server count without deriving a concurrency estimate",()=>{
  const html=renderToStaticMarkup(<HandBackCounts plan={plan()} />);
  expect(html).toContain("Resumes 6 replies, continues 1 FlowRun, releases 1 Hold, delivers notices to 2 conversations · up to 7 turns at once");
  for(const text of ["Captain 1","Teammate 2","Nimbling 3"]) expect(html).toContain(text);
  expect(html).not.toContain("<dl");
 });
 it("keeps stage order after a retry and shows all result states and failure detail",()=>{
  const value=action();const base=value.scope.steps[0]!;
  value.scope.steps=[base,...(["resume","continue","release"] as const).map(stage=>({...base,stage,step_key:stage}))];
  value.steps=[{...value.steps[0]!,step_key:"release",result:"not_attempted_host_reopened"},{...value.steps[0]!,step_key:"continue",result:"failed",detail:{message:"Actual admission reason"},retryable:true},{...value.steps[0]!,step_key:"resume",result:"already_resolved",detail:{reason:"The original boundary was handled"}},value.steps[0]!];
  const html=renderToStaticMarkup(<HandBackResults action={value} busy={false} onRetry={()=>{}} />);
  for(const text of ["Handed back","Already handled","Actual admission reason","Not attempted: host reopened",">Retry</button>"]) expect(html).toContain(text);
  expect(html.indexOf("Hand back report section")).toBeLessThan(html.indexOf("Resume reply"));expect(html).toContain('data-step-order="3"');expect(html).toContain('data-step-order="4"');
  value.phase="host_reopened";expect(renderToStaticMarkup(<HandBackResults action={value} busy={false} onRetry={()=>{}} />)).not.toContain(">Retry</button>");
 });
 it("does not infer hand-back attribution from an ordinary resolved action",()=>{
  const resolved={...item,current:{state:"resolved" as const,code:"turn.retry_interrupted",evidence_refs:[],resolved_by:{action:"turn.retry_interrupted",at,actor:"actor_captain"}}};
  const report:ReopenReport={report_id:10,reopened_at:at,generated_at:at,ended_epoch_id:"lost",opened_epoch_id:"opened",exit_kind:"lost",resolved:true,copy_text:"immutable",sections:[{...plan().sections[0]!,items:[resolved]}]};
  const html=renderToStaticMarkup(<ReopenReportDocument reports={[report]} />);
  expect(html).not.toContain("data-handed-back");expect(html).not.toContain("Handed back");expect(html).toContain("Handled by</dt><dd>Captain");
 });
});


describe("compact hand-back safety preview and outcomes",()=>{
 it("does not display zero effects, including an entirely empty impact summary",()=>{
  const value=plan();value.turns={captain:0,teammate:0,nimbling:0,total:0};value.flow_run_ids=[];value.reopen_held_queues=[];value.notice_conversation_ids=[];value.estimated_parallel_turns=0;
  expect(renderToStaticMarkup(<HandBackCounts plan={value} />)).toBe("");
  value.notice_conversation_ids=["teammate"];
  const html=renderToStaticMarkup(<HandBackCounts plan={value} />);
  expect(html).toContain("Delivers notices to 1 conversation");expect(html).not.toContain("Resumes");expect(html).not.toContain("releases");expect(html).not.toContain("up to");
 });
 it("puts every completed step behind a closed Show steps disclosure",()=>{
  const value=action();const html=renderToStaticMarkup(<HandBackResults action={value} busy={false} onRetry={()=>{}} />);
  expect(html).toContain("All 1 step done.");expect(html).toContain("<summary>Show steps</summary>");
  const disclosure=html.match(/<details[^>]*class="reopen-handback-completed"[^>]*>/)?.[0];expect(disclosure).toBeDefined();expect(disclosure).not.toContain('open=""');
  expect(html).toContain("Handed back");expect(html).not.toContain("Succeeded");
 });
 it("keeps failures and unattempted work outside the completed disclosure in server order",()=>{
  const value=action();const base=value.scope.steps[0]!;value.scope.steps=[base,{...base,step_key:"resume",stage:"resume"},{...base,step_key:"continue",stage:"continue"}];
  value.steps=[{...value.steps[0]!,step_key:"continue",result:"not_attempted_host_reopened"},{...value.steps[0]!,step_key:"resume",result:"failed",retryable:true,detail:{message:"Exact failure reason"}},value.steps[0]!];
  const html=renderToStaticMarkup(<HandBackResults action={value} busy={false} onRetry={()=>{}} />);
  expect(html).toContain("1 of 3 steps failed");
  const visible=html.split('<details class="reopen-handback-completed"')[0]!;
  expect(visible).toContain("Exact failure reason");expect(visible).toContain("Not attempted: host reopened");expect(visible).toContain(">Retry</button>");
  expect(visible.indexOf('data-step-key="resume"')).toBeLessThan(visible.indexOf('data-step-key="continue"'));
  expect(visible).not.toContain('data-step-key="handoff:10:teammate"');
  expect(html).toContain('data-step-order="1"');expect(html).toContain('data-step-order="2"');expect(html).toContain('data-step-order="3"');
 });
});
