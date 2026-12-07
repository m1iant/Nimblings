import { afterEach, describe, expect, it, vi } from "vitest";
import * as commandStore from "../../../../../storage/commands/commandStore";
import {
 createSidebarNimbling, prepareSessionRuntimeStartup, readCommandQueueStateSync,
 readSessionReopenReportsSync, startTurn, submitCommand, submitQueueManagementCommand,
 terminalizeTurn, startModelCall, completeModelCall, deliverRuntimeNoticesIntoTurn,
} from "../../../../../storage";
import { isConversationReopenNoticePendingSync } from "../../../../../storage/conversations/conversationReopenPolicy";
import {
 advanceReopenHandBackStep, readReopenHandBackSync, recordReopenHandBackAction,
 runReopenHandBackAction, submitReopenHandBack,
} from "../../../../../storage/reopening/reopenHandbackFactOwner";
import { planReopenHandBackSync } from "../../../../../storage/reopening/reopenHandbackPlan";
import { attachReopenReportSectionForTurn } from "../../../../../storage/reopening/reopenHandbackDelivery";
import { renderReopenReportText } from "../../../../../storage/reopening/reopenReportText";
import { addTurn, finishTurn, openIdleWorld, CAPTAIN_HANDLE, startUnansweredModelCall, spawnChild } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { queueCaptainMessage, startRunningFlow, scheduleReminder } from "../../../../support/fixtures/storage/sessionStopFixture";
import { HAND_BACK_REOPEN_AT, recoverHandBackReport } from "../../../../support/fixtures/server/reopenHandBack.support";

const request = (clientCommandId = "handback") => ({ client_command_id: clientCommandId, requested_by: { actor_id: "actor_captain" }, now: HAND_BACK_REOPEN_AT });
async function pending(selection: "captain" | "nimbling" = "captain", mixed = false) {
 const w = await openIdleWorld("2030-01-01T00:00:00.000Z");
 prepareSessionRuntimeStartup(w.db, w.tick());
 const nimbling = selection === "nimbling" ? createSidebarNimbling(w.db, {created_at:w.tick()}) : undefined;
 const handle = nimbling ? {actorId:nimbling.actor_id,conversationId:nimbling.conversation_id,teammateId:""} : CAPTAIN_HANDLE;
 const turn = addTurn(w, handle, "handback_source"); startUnansweredModelCall(w,turn,"handback_source");
 if(mixed) { queueCaptainMessage(w,"handback_queue"); startRunningFlow(w,"handback_flow"); }
 const reportId = recoverHandBackReport(w,HAND_BACK_REOPEN_AT)!;
 let millis=Date.parse(HAND_BACK_REOPEN_AT); w.tick=()=>new Date(++millis).toISOString();
 return {...w,handle,turn,reportId};
}
const admitted = (value: ReturnType<typeof recordReopenHandBackAction>) => { expect(value.kind).toBe("applied"); if(value.kind!=="applied")throw Error(JSON.stringify(value)); return value.action; };
const effectEvents = (w: Awaited<ReturnType<typeof pending>>) => w.db.sqlite.prepare("SELECT event_seq,event_type FROM events WHERE event_type IN ('turn.interrupted_retried','flow_run.continued','queue.released') ORDER BY event_seq").all();
const deliveries = (w: Awaited<ReturnType<typeof pending>>) => w.db.sqlite.prepare("SELECT item_id FROM reopen_report_section_deliveries WHERE conversation_id=? ORDER BY delivery_id").all(w.handle.conversationId);
const reportItems = (w: Awaited<ReturnType<typeof pending>>) => readSessionReopenReportsSync(w.db, {include_resolved:true}).reports.find(report=>report.report_id===w.reportId)!.sections.flatMap(section=>section.items);
afterEach(()=>vi.restoreAllMocks());

describe("durable hand-back steps and restart boundaries",()=>{
 it("reads durable hand-back provenance for each successful original boundary without writing facts",async()=>{
  const w=await pending("captain",true), before=reportItems(w);
  const action=admitted(submitReopenHandBack(w.db,request("durable_source")));
  const changes=w.db.sqlite.prepare("SELECT total_changes() AS n").get();
  const after=reportItems(w);
  expect(w.db.sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
  for(const kind of ["interrupted_turn","paused_flow","held_queue"] as const){
   const item=after.find(item=>item.kind===kind)!;expect(item).toBeDefined();
   expect(item.current.resolved_by).toMatchObject({handed_back:{action_id:action.action_id,requested_by:request().requested_by,at:HAND_BACK_REOPEN_AT}});
   expect(item.at_generation).toEqual(before.find(old=>old.kind===kind&&old.object_id===item.object_id)!.at_generation);
  }
 });
 it("attributes a report-only informational item without changing its current state or external outcome",async()=>{
  const w=await openIdleWorld("2030-01-01T00:00:00.000Z");prepareSessionRuntimeStartup(w.db,w.tick());
  const turn=addTurn(w,CAPTAIN_HANDLE,"information_source");scheduleReminder(w,turn,"information_reminder",10);finishTurn(w,turn,CAPTAIN_HANDLE.conversationId);
  const reportId=recoverHandBackReport(w,HAND_BACK_REOPEN_AT)!;
  const read=()=>readSessionReopenReportsSync(w.db,{include_resolved:true}).reports.find(report=>report.report_id===reportId)!.sections.flatMap(section=>section.items);
  const before=read().find(item=>item.kind==="due_reminder")!;expect(before.current.state).toBe("informational");
  const action=admitted(submitReopenHandBack(w.db,request("information_handoff")));
  expect(action.scope.steps.every(step=>step.stage==="handoff")).toBe(true);
  const after=read().find(item=>item.kind==="due_reminder")!;
  expect(after.current.state).toBe(before.current.state);expect(after.at_generation).toEqual(before.at_generation);
  expect(after.current.resolved_by).toMatchObject({handed_back:{action_id:action.action_id,requested_by:request().requested_by,at:HAND_BACK_REOPEN_AT}});
  const report=readSessionReopenReportsSync(w.db,{include_resolved:true}).reports.find(report=>report.report_id===reportId)!;
  const withoutSource=structuredClone(report);
  for(const item of withoutSource.sections.flatMap(section=>section.items))if(item.current.resolved_by){
   delete item.current.resolved_by.handed_back;
   if(!item.current.resolved_by.action)delete item.current.resolved_by;
  }
  expect(renderReopenReportText(report)).toBe(renderReopenReportText(withoutSource));
 });
 it.each([false,true])("does not claim ordinary Resume, Continue or Release as hand-back, even with a recorded action (%s)",async record=>{
  const w=await pending("captain",true), action=record?admitted(recordReopenHandBackAction(w.db,request("later_already_handled"))):undefined;
  expect(submitCommand(w.db,{command_type:"turn.retry_interrupted",client_command_id:"ordinary_resume",conversation_id:w.handle.conversationId,turn_id:w.turn,now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  expect(submitCommand(w.db,{command_type:"flow.continue",client_command_id:"ordinary_continue",flow_run_id:"handback_flow",now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  expect(submitQueueManagementCommand(w.db,{command_type:"queue.release",client_command_id:"ordinary_release",queue_scope:"conversation:conversation_captain",expected_snapshot_event_seq:readCommandQueueStateSync(w.db,"conversation:conversation_captain").snapshot_event_seq,now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  if(action)expect(admitted(runReopenHandBackAction(w.db,action.action_id,{now:w.tick()})).steps.filter(step=>step.step_key!==action.scope.steps[0]!.step_key).every(step=>step.result==="already_resolved")).toBe(true);
  for(const item of reportItems(w).filter(item=>["interrupted_turn","paused_flow","held_queue"].includes(item.kind))){
   expect(item.current.state).toBe("resolved");expect(item.current.resolved_by).not.toHaveProperty("handed_back");
  }
 });
	it("carries an excluded still-open Flow into the next report with its original Continue boundary", async () => {
		const w = await pending("captain", true);
		const flowRun = planReopenHandBackSync(w.db).sections.flatMap(section => section.items).find(item => item.kind === "paused_flow")!;
		admitted(submitReopenHandBack(w.db, { ...request("exclude_until_reopen"), excluded_items: [{ report_id: w.reportId,
			kind: flowRun.kind, object_id: flowRun.object_id, boundary_ref: flowRun.boundary_ref }] }));
		const nextId = recoverHandBackReport(w, "2030-01-03T00:00:00.000Z")!;
		const report = readSessionReopenReportsSync(w.db, { include_resolved: true }).reports.find(report => report.report_id === nextId)!;
		expect(report.sections.flatMap(section => section.items).filter(item => item.kind === "paused_flow"))
			.toMatchObject([{ object_id: flowRun.object_id, boundary_ref: flowRun.boundary_ref, current: { state: "open" } }]);
		const plan = planReopenHandBackSync(w.db, { report_ids: [nextId] });
		expect(plan.steps.filter(step => step.stage === "continue")).toMatchObject([{ object_id: flowRun.object_id, boundary_ref: flowRun.boundary_ref }]);
		expect(w.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.object_id)).toEqual({ status: "paused" });
		const laterId = recoverHandBackReport(w, "2030-01-04T00:00:00.000Z")!;
		expect(planReopenHandBackSync(w.db, { report_ids: [laterId] }).flow_run_ids).toEqual([flowRun.object_id]);
		const done = admitted(submitReopenHandBack(w.db, { ...request("carry_selected"), now: "2030-01-04T00:00:01.000Z", report_ids: [laterId] }));
		expect(done.steps.find(step => step.step_key.startsWith("continue:"))?.result).toBe("done");
		expect(submitCommand(w.db, { command_type: "flow.stop", client_command_id: "stop_handled_flow", flow_run_id: flowRun.object_id,
			now: "2030-01-04T00:00:02.000Z" }).kind).toBe("accepted");
		const settledId = recoverHandBackReport(w, "2030-01-05T00:00:00.000Z");
		const settledItems = readSessionReopenReportsSync(w.db, { include_resolved: true }).reports.find(report => report.report_id === settledId)?.sections.flatMap(section => section.items) ?? [];
		expect(settledItems).not.toContainEqual(expect.objectContaining({ kind: "paused_flow", object_id: flowRun.object_id }));
	});
	it("Retry completes never-attempted steps of an admitted action without repeating its successful handoff", async () => {
		const w = await pending("captain", true), action = admitted(recordReopenHandBackAction(w.db, request()));
		advanceReopenHandBackStep(w.db, action, action.scope.steps[0]!, w.tick());
		const first = readReopenHandBackSync(w.db, action.action_id)!;
		expect(first.steps).toHaveLength(1);
		const retry = admitted(runReopenHandBackAction(w.db, action.action_id, { retry: true, now: w.tick() }));
		expect(retry.phase).toBe("completed");
		expect(retry.steps).toHaveLength(action.scope.steps.length);
		expect(retry.steps[0]).toEqual(first.steps[0]);
		expect(effectEvents(w)).toHaveLength(3);
		expect(admitted(runReopenHandBackAction(w.db, action.action_id, { retry: true, now: w.tick() })).steps).toEqual(retry.steps);
		expect(effectEvents(w)).toHaveLength(3);
	});
	it("a later action in this opening can hand back an item excluded from the first action without duplicating the section handoff",async()=>{
		const w=await pending("captain",true), flowRun=planReopenHandBackSync(w.db).sections.flatMap(s=>s.items).find(i=>i.kind==="paused_flow")!;
		const first=admitted(submitReopenHandBack(w.db,{...request("exclude_flow"),excluded_items:[{report_id:w.reportId,kind:flowRun.kind,object_id:flowRun.object_id,boundary_ref:flowRun.boundary_ref}]}));
		expect(first.scope.flow_run_ids).toEqual([]);
		expect(reportItems(w).find(item=>item.kind==="paused_flow")!.current.resolved_by).toBeUndefined();
		const later=admitted(submitReopenHandBack(w.db,request("remaining")));
		expect(later.scope.flow_run_ids).toEqual(["handback_flow"]);
		expect(later.steps.map(s=>s.result)).toEqual(["already_resolved","done"]);
		expect(reportItems(w).find(item=>item.kind==="paused_flow")!.current.resolved_by).toMatchObject({handed_back:{action_id:later.action_id}});
		expect(reportItems(w).find(item=>item.kind==="interrupted_turn")!.current.resolved_by).toMatchObject({handed_back:{action_id:first.action_id}});
		expect(w.db.sqlite.prepare("SELECT * FROM reopen_report_handoffs").all()).toHaveLength(1);
	});
	it("two admitted actions racing for the same frozen targets apply each effect once and give the later action already-resolved results",async()=>{
		const w=await pending("captain",true);
		const first=admitted(recordReopenHandBackAction(w.db,request("first"))), second=admitted(recordReopenHandBackAction(w.db,request("second")));
		expect(first.scope.steps.map(s=>s.step_key)).toEqual(second.scope.steps.map(s=>s.step_key));
		const firstResults=admitted(runReopenHandBackAction(w.db,first.action_id,{now:w.tick()})).steps;
		expect(firstResults.every(s=>s.result==="done"),JSON.stringify(firstResults)).toBe(true);
		const before=effectEvents(w);
		expect(admitted(runReopenHandBackAction(w.db,second.action_id,{now:w.tick()})).steps.every(s=>s.result==="already_resolved")).toBe(true);
		expect(effectEvents(w)).toEqual(before);
		expect(w.db.sqlite.prepare("SELECT * FROM reopen_report_handoffs").all()).toHaveLength(1);
		for(const item of reportItems(w).filter(item=>["interrupted_turn","paused_flow","held_queue"].includes(item.kind)))expect(item.current.resolved_by).toMatchObject({handed_back:{action_id:first.action_id}});
	});
 it("handoff summarizes a fired reminder without consuming its original notice, which is delivered once into the next real Turn",async()=>{
  const w=await openIdleWorld("2030-01-01T00:00:00.000Z"); prepareSessionRuntimeStartup(w.db,w.tick());
  const source=addTurn(w,CAPTAIN_HANDLE,"reminder_source"), reminder=scheduleReminder(w,source,"handback_reminder",10); finishTurn(w,source,CAPTAIN_HANDLE.conversationId);
  recoverHandBackReport(w,HAND_BACK_REOPEN_AT);
  const action=admitted(submitReopenHandBack(w.db,request())); expect(action.scope.turns.total).toBe(0);
  expect(w.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries").all()).toEqual([]);
  const t=addTurn(w,CAPTAIN_HANDLE,"reminder_after_handoff");
  expect(w.db.sqlite.prepare("SELECT item_id FROM reopen_report_section_deliveries").all()).toHaveLength(1);
  const deliver=()=>deliverRuntimeNoticesIntoTurn(w.db,{turn_id:t,notice_ids:[`reminder_${reminder}`],render:()=>"ORIGINAL-REMINDER-NOTICE",at:w.tick()});
  expect(deliver()).toEqual([`reminder_${reminder}`]); expect(deliver()).toEqual([]);
  expect(w.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries").all()).toHaveLength(1);
 });
 it.each(["foreground","background"] as const)("%s child recovery follows its existing parent policy and is never delegated again by hand-back",async mode=>{
  const w=await openIdleWorld("2030-01-01T00:00:00.000Z"); prepareSessionRuntimeStartup(w.db,w.tick());
  const parent=addTurn(w,CAPTAIN_HANDLE,`parent_${mode}`), child=spawnChild(w,CAPTAIN_HANDLE,parent,`child_${mode}`,mode);
  startTurn(w.db,child.childTurnId,w.tick()); startUnansweredModelCall(w,child.childTurnId,`child_${mode}`);
  if(mode==="background") finishTurn(w,parent,CAPTAIN_HANDLE.conversationId);
  recoverHandBackReport(w,HAND_BACK_REOPEN_AT);
  const action=admitted(submitReopenHandBack(w.db,request()));
  expect(action.scope.steps.some(s=>s.stage==="resume"&&s.object_id===child.childTurnId)).toBe(false);
  expect(action.scope.steps.some(s=>s.stage==="resume"&&s.object_id===parent)).toBe(mode==="foreground");
  expect(w.db.sqlite.prepare("SELECT agent_spawn_id FROM agent_spawns").all()).toEqual([{agent_spawn_id:child.agentSpawnId}]);
 });
 it("retries only a failed step; successful step rows and identities stay unchanged",async()=>{
  const w=await pending("captain",true), original=commandStore.submitCommandOwned;
  const fault=vi.spyOn(commandStore,"submitCommandOwned").mockImplementation((db,cmd,...rest)=>{
   if(cmd.command_type==="turn.retry_interrupted") throw Error("injected_resume_failure");
   return original(db,cmd,...rest);
  });
  const first=admitted(submitReopenHandBack(w.db,request()));
  expect(first.phase).toBe("completed_with_failures");
  expect(first.steps.filter(s=>s.result==="failed")).toMatchObject([{step_key:expect.stringMatching(/^resume:/),attempt:1,detail:{message:"injected_resume_failure"}}]);
  const successful=first.steps.filter(s=>s.resolved); const before=effectEvents(w);
  expect(reportItems(w).find(item=>item.kind==="interrupted_turn")!.current.resolved_by).toBeUndefined();
  expect(before).toHaveLength(2); fault.mockRestore();
  const retry=admitted(runReopenHandBackAction(w.db,first.action_id,{retry:true,now:w.tick()}));
  expect(retry.phase).toBe("completed"); expect(retry.steps.filter(s=>s.resolved&&s.attempt===1)).toEqual(successful);
  expect(retry.steps.find(s=>s.step_key.startsWith("resume:"))).toMatchObject({attempt:2,result:"done"});
  expect(reportItems(w).find(item=>item.kind==="interrupted_turn")!.current.resolved_by).toMatchObject({handed_back:{action_id:first.action_id,at:retry.steps.find(step=>step.step_key.startsWith("resume:"))!.recorded_at}});
  expect(effectEvents(w)).toHaveLength(3);
  expect(runReopenHandBackAction(w.db,first.action_id,{retry:true})).toMatchObject({kind:"applied",action:{steps:retry.steps}});
  expect(effectEvents(w)).toHaveLength(3);
  expect(submitReopenHandBack(w.db,request())).toMatchObject({kind:"already_applied",action:{action_id:first.action_id}});
  expect(submitReopenHandBack(w.db,{...request(),note:"changed"})).toMatchObject({kind:"conflict"});
 });
 it("reopening after handoff never resumes the remaining stages; a new report and action are required",async()=>{
  const w=await pending("captain",true), action=admitted(recordReopenHandBackAction(w.db,request()));
  advanceReopenHandBackStep(w.db,action,action.scope.steps[0]!,w.tick());
  expect(isConversationReopenNoticePendingSync(w.db,w.handle.conversationId)).toBe(false);
  expect(effectEvents(w)).toEqual([]);
  const newReport=recoverHandBackReport(w,"2030-01-03T00:00:00.000Z");
  expect(newReport).not.toBe(w.reportId); expect(effectEvents(w)).toEqual([]);
  expect(isConversationReopenNoticePendingSync(w.db,w.handle.conversationId)).toBe(true);
  const old=readReopenHandBackSync(w.db,action.action_id)!;
  expect(old.phase).toBe("host_reopened");
  expect(old.steps.slice(1).map(s=>s.result)).toEqual(["not_attempted_host_reopened","not_attempted_host_reopened","not_attempted_host_reopened"]);
  expect(old.steps.slice(1).map(s=>s.detail)).toEqual([{}, {}, {}]);
  const report=readSessionReopenReportsSync(w.db,{include_resolved:true}).reports.find(r=>r.report_id===newReport)!;
  expect(report.sections.flatMap(s=>s.items).filter(i=>i.kind==="handback_step")).toHaveLength(3);
  expect(runReopenHandBackAction(w.db,action.action_id,{retry:true})).toMatchObject({kind:"rejected",code:"handback_host_reopened",message:expect.stringMatching(/previous host/)});
  expect(effectEvents(w)).toEqual([]);
  const next=admitted(submitReopenHandBack(w.db,{...request("new_action"),report_ids:[newReport!]}));
  expect(next.phase).toBe("completed"); expect(effectEvents(w)).toHaveLength(3);
  expect(isConversationReopenNoticePendingSync(w.db,w.handle.conversationId)).toBe(false);
 });
 it("records already resolved instead of releasing a later user Hold or continuing a later pause",async()=>{
  const w=await pending("captain",true), action=admitted(recordReopenHandBackAction(w.db,request()));
  const scope="conversation:conversation_captain";
  const queue=(type:"queue.release"|"queue.hold",id:string)=>submitQueueManagementCommand(w.db,{command_type:type,client_command_id:id,queue_scope:scope,expected_snapshot_event_seq:readCommandQueueStateSync(w.db,scope).snapshot_event_seq,now:w.tick()});
  expect(queue("queue.release","manual_release")).toMatchObject({kind:"accepted",command:{status:"applied"}});
  expect(queue("queue.hold","new_manual_hold")).toMatchObject({kind:"accepted",command:{status:"applied"}});
  expect(submitCommand(w.db,{command_type:"flow.continue",flow_run_id:"handback_flow",client_command_id:"manual_continue",now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  expect(submitCommand(w.db,{command_type:"flow.pause",flow_run_id:"handback_flow",client_command_id:"new_pause",now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  const result=admitted(runReopenHandBackAction(w.db,action.action_id,{now:w.tick()}));
  expect(result.steps.filter(s=>/^(continue|release):/.test(s.step_key)).map(s=>s.result)).toEqual(["already_resolved","already_resolved"]);
  expect(readCommandQueueStateSync(w.db,scope).hold?.command_id).toBeDefined();
  expect(readCommandQueueStateSync(w.db,scope).hold?.reason?.kind).not.toBe("reopen");
  expect(w.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='handback_flow'").get()).toEqual({status:"paused"});
 });
 it.each(["abandon","release","continue","read"] as const)("%s alone does not open a conversation after restart",async operation=>{
  const w=await pending("captain",true);
  if(operation==="abandon") {
   const step=planReopenHandBackSync(w.db).steps.find(s=>s.stage==="resume")!;
   expect(submitCommand(w.db,{command_type:"turn.abandon_interrupted",client_command_id:"abandon",conversation_id:w.handle.conversationId,turn_id:w.turn,expected_retryable_event_seq:step.boundary_ref.event_seq!,now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  } else if(operation==="release") expect(submitQueueManagementCommand(w.db,{command_type:"queue.release",client_command_id:"release",queue_scope:"conversation:conversation_captain",expected_snapshot_event_seq:readCommandQueueStateSync(w.db,"conversation:conversation_captain").snapshot_event_seq,now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  else if(operation==="continue") expect(submitCommand(w.db,{command_type:"flow.continue",client_command_id:"continue",flow_run_id:"handback_flow",now:w.tick()})).toMatchObject({kind:"accepted",command:{status:"applied"}});
  else {planReopenHandBackSync(w.db);readSessionReopenReportsSync(w.db);}
  expect(isConversationReopenNoticePendingSync(w.db,w.handle.conversationId)).toBe(true);
 });
});

describe("section carriers count actual starts and actual model answers",()=>{
 it.each(["captain","nimbling"] as const)("binds %s at actual start, never at admission, and at most three unanswered carriers",async kind=>{
  const w=await pending(kind); const action=admitted(recordReopenHandBackAction(w.db,request()));
  const queued=addTurn(w,w.handle,"queued_before_handoff",{start:false});
  expect(deliveries(w)).toEqual([]);
  advanceReopenHandBackStep(w.db,action,action.scope.steps[0]!,w.tick());
  expect(deliveries(w)).toEqual([]);
  startTurn(w.db,queued,w.tick()); expect(deliveries(w)).toHaveLength(1);
  attachReopenReportSectionForTurn(w.db,queued,w.tick()); expect(deliveries(w)).toHaveLength(1);
  terminalizeTurn(w.db,{turn_id:queued,status:"failed",terminal_at:w.tick()});
  for(let n=2;n<=4;n++) { const t=addTurn(w,w.handle,`carrier_${n}`); expect(deliveries(w)).toHaveLength(Math.min(n,3)); terminalizeTurn(w.db,{turn_id:t,status:"failed",terminal_at:w.tick()}); }
	  expect(planReopenHandBackSync(w.db).steps.filter(s=>s.stage==="resume").map(s=>s.object_id)).toEqual([w.turn]);
 });
 it("only a real successful model answer ends redelivery, while a bare completed Turn does not",async()=>{
  const w=await pending(), action=admitted(recordReopenHandBackAction(w.db,request()));
  advanceReopenHandBackStep(w.db,action,action.scope.steps[0]!,w.tick());
  const first=addTurn(w,w.handle,"bare_completed"); finishTurn(w,first,w.handle.conversationId);
  const second=addTurn(w,w.handle,"real_answer"); expect(deliveries(w)).toHaveLength(2);
  const model=startModelCall(w.db,{turn_id:second,provider_id:"fixture",model_id:"fixture",created_at:w.tick()});
  completeModelCall(w.db,{model_call_id:model.model_call_id,responses:[{item_kind:"assistant_output",text_body:"Actual answer"}],terminal_at:w.tick()});
  finishTurn(w,second,w.handle.conversationId);
  const third=addTurn(w,w.handle,"no_repeat"); expect(deliveries(w)).toHaveLength(2); terminalizeTurn(w.db,{turn_id:third,status:"failed",terminal_at:w.tick()});
 });
});
