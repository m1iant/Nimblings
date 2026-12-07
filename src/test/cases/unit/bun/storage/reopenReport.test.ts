import { dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as sqliteConnection from "../../../../../storage/sqlite/connection";
import * as sessionDb from "../../../../../storage/sessions/sessionDb";
import {
   collectReopenKillResultsSync,
 collectReopenReminderResultsSync, collectReopenRecoveryResults, sampleSessionReopenReportSync,
 prepareSessionRuntimeStartup, sealSessionReopenReport, readSessionReopenReportsSync,
 renderReopenReportText, recoverSessionStartup, readTeammateBusyReasonsSync, createNodeRun, startNodeRun,
 applyQueuedCommand, startTurn, submitCommand, submitQueueManagementCommand, readCommandQueueStateSync, confirmShellProcessEnded, recordDueRemindersFiredSync, completeModelCall, startModelCall, terminalizeTurn,
 submitSessionStop, deliverAgentSpawnNoticesIntoTurn, deliverRuntimeNoticesIntoTurn, spawnAgentChild,
 createWorkspaceSessionCatalog, type SessionDbHandle, type SessionReopenReport, type ReopenReportSample,
} from "../../../../../storage";
import { recoverSessionKillAtStartup } from "../../../../../server/sessions/sessionKillCleanup";
import { getSessionReopenReportsRoute, readSessionList, type AppServerContext } from "../../../../../server";
import { handleAppServerHttpReadRequest } from "../../../../../server/http/readRouter";
import { recordToolDetachmentInTx } from "../../../../../storage/operations/toolDetachmentFactOwner";
import {
 openIdleWorld, addTeammate, addTurn, CAPTAIN_HANDLE, startUnansweredModelCall, startAsyncShell,
 finishTurn, spawnChild, endChild, askUser, startTool, finishTool, type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { queueCaptainMessage, startRunningFlow, scheduleReminder } from "../../../../support/fixtures/storage/sessionStopFixture";
import { makeScene,finishCaller,queueNotice,latestNoticeCommand } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { deliverCaptainSpawnNotices } from "../../../../../execution";

const REOPEN = "2030-01-02T00:00:00.000Z";
async function world() {
 const w = await openIdleWorld("2030-01-01T00:00:00.000Z");
 prepareSessionRuntimeStartup(w.db, w.tick());
 return w;
}
function recover(w: IdleWorld, at = REOPEN, seal = true) {
 prepareSessionRuntimeStartup(w.db, at);
 const sample = sampleSessionReopenReportSync(w.db)!;
 collectReopenKillResultsSync(w.db, sample, recoverSessionKillAtStartup(w.db, () => at));
 const recovery = recoverSessionStartup({db: w.db, now: () => at, observeReopenReport: true});
 collectReopenRecoveryResults(sample, recovery.reopenReportItems);
 collectReopenReminderResultsSync(w.db, sample, recordDueRemindersFiredSync(w.db, at));
 if (seal) sealSessionReopenReport(w.db, sample, at);
 return {sample, recovery};
}
const reports = (db: SessionDbHandle) => readSessionReopenReportsSync(db, {include_resolved: true}).reports;
const items = (report: SessionReopenReport) => report.sections.flatMap(section => section.items);
const keys = (db: SessionDbHandle) => reports(db).flatMap(items).map(item => [item.kind, item.object_id]);
const events = (db: SessionDbHandle, type: string) => db.sqlite.prepare("SELECT event_seq,subject_id,payload_json FROM events WHERE event_type=? ORDER BY event_seq").all(type) as {event_seq:number;subject_id:string;payload_json:string}[];
function command(w: IdleWorld, request: Parameters<typeof submitCommand>[1]) {
 const result = submitCommand(w.db, {...request, now: REOPEN});
 expect(result).toMatchObject({kind:"accepted",command:{status:"applied"}});
 return result;
}
function openReceiver(w: IdleWorld, tag: string) {
 const result=submitCommand(w.db,{command_type:"captain.send_message",client_command_id:tag,conversation_id:CAPTAIN_HANDLE.conversationId,input:{text:"A genuine opening"},now:REOPEN});
 if(result.kind!=="accepted") throw new Error(JSON.stringify(result));
 applyQueuedCommand(w.db,result.command.command_id,{turn_id:`turn_${tag}`},REOPEN);
 startTurn(w.db,`turn_${tag}`,REOPEN);
 return `turn_${tag}`;
}
function assertFrozen(db: SessionDbHandle) {
 const rows = events(db, "runtime_epoch.reopen_reported");
 expect(rows).toHaveLength(reports(db).length);
 for (const row of rows) {
  const payload = JSON.parse(row.payload_json) as {items:ReopenReportSample["items"]};
  const read = reports(db).find(report => report.report_id === row.event_seq)!;
  for (const section of read.sections) expect(section.items.map(item => [item.kind,item.object_id,item.boundary_ref,item.at_generation]))
   .toEqual(payload.items.filter(item=>item.conversation_id===section.conversation_id).map(item => [item.kind,item.object_id,item.boundary_ref,item.snapshot]));
 }
}

describe("read-only reopen report from actual startup settlements", () => {
 it("Session lists count current open members and follow existing resolution commands", async () => {
  const w=await world(),turn=addTurn(w,CAPTAIN_HANDLE,"list");startUnansweredModelCall(w,turn,"list");queueCaptainMessage(w,"list_queue");recover(w);
  const catalog=createWorkspaceSessionCatalog({project_root:w.db.session.project_root,state_dir:dirname(w.db.session.db_path),getOpenDb:id=>id===w.db.session.session_id?w.db:undefined});
  const count=async()=> (await readSessionList({db:w.db,sessionId:w.db.session.session_id} as AppServerContext)).sessions[0]!;
  const before=w.db.sqlite.prepare("SELECT total_changes() n").get();
  expect(await count()).toMatchObject({reopen_report_open_item_count:2});
  expect(catalog.list()[0]).toMatchObject({reopen_report_open_item_count:2});
  expect(w.db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
  const frozen=items(reports(w.db)[0]!);
  command(w,{command_type:"turn.abandon_interrupted",client_command_id:"list_abandon",conversation_id:CAPTAIN_HANDLE.conversationId,turn_id:turn,expected_retryable_event_seq:frozen.find(i=>i.kind==="interrupted_turn")!.boundary_ref.event_seq!});
  expect(await count()).toMatchObject({reopen_report_open_item_count:1});
  const held=frozen.find(i=>i.kind==="held_queue")!;
  submitQueueManagementCommand(w.db,{command_type:"queue.release",client_command_id:"list_release",now:REOPEN,queue_scope:held.object_ids.queue_scope!,expected_snapshot_event_seq:readCommandQueueStateSync(w.db,held.object_ids.queue_scope!).snapshot_event_seq});
  expect(catalog.list()[0]).toMatchObject({reopen_report_open_item_count:0});
 });
 it("Session lists report zero for informational-only reports",async()=>{
  const w=await world(),turn=addTurn(w,CAPTAIN_HANDLE,"list_info");scheduleReminder(w,turn,"list_info",1);finishTurn(w,turn,CAPTAIN_HANDLE.conversationId);recover(w);
  expect(items(reports(w.db)[0]!).map(i=>i.current.state)).toEqual(["informational","informational"]);
  expect((await readSessionList({db:w.db,sessionId:w.db.session.session_id} as AppServerContext)).sessions[0]).toMatchObject({reopen_report_open_item_count:0});
  const catalog=createWorkspaceSessionCatalog({project_root:w.db.session.project_root,state_dir:dirname(w.db.session.db_path),getOpenDb:()=>w.db});
  expect(catalog.list()[0]).toMatchObject({reopen_report_open_item_count:0});
 });
 it("unloaded Session summary is unknown without opening a runtime or extra database for reports",async()=>{
  const w=await world(),turn=addTurn(w,CAPTAIN_HANDLE,"unloaded_list");startUnansweredModelCall(w,turn,"unloaded_list");recover(w);
  const lookup=vi.fn(()=>undefined),readonly=vi.spyOn(sqliteConnection,"openReadonlySqliteDatabase"),runtime=vi.spyOn(sessionDb,"openSessionDbSync");
  try {
   const catalog=createWorkspaceSessionCatalog({project_root:w.db.session.project_root,state_dir:dirname(w.db.session.db_path),getOpenDb:lookup});
   expect(catalog.list()[0]).toMatchObject({reopen_report_open_item_count:null});
   expect(lookup).toHaveBeenCalledTimes(1);expect(readonly).toHaveBeenCalledTimes(1);expect(runtime).not.toHaveBeenCalled();
  } finally {readonly.mockRestore();runtime.mockRestore();}
 });
 it("empty, future-only reminder and first open never produce a report", async () => {
  const w = await world();
  expect(sampleSessionReopenReportSync(w.db)).toBeUndefined();
  recover(w);
  expect(reports(w.db)).toEqual([]);
  const turn = addTurn(w, CAPTAIN_HANDLE, "future");
  scheduleReminder(w, turn, "future", 86400 * 10); finishTurn(w, turn, CAPTAIN_HANDLE.conversationId);
  recover(w, "2030-01-03T00:00:00.000Z");
  expect(reports(w.db)).toEqual([]);
 });
 for (const action of ["resume","abandon"] as const) it(`interrupted_turn: exact retryable identity resolves by existing ${action}`, async () => {
  const w = await world(), turn = addTurn(w, CAPTAIN_HANDLE, action);
  startUnansweredModelCall(w, turn, action);
  const {sample} = recover(w);
  expect(keys(w.db)).toEqual([["interrupted_turn",turn]]);
  const first = items(reports(w.db)[0]!)[0]!;
  expect(first).toMatchObject({boundary_kind:"model",current:{state:"open"},initiator:{first_line:`Work for ${action}.`}});
  expect(first.boundary_ref.event_seq).toBe(events(w.db,"turn.interrupted_retryable")[0]!.event_seq);
  const frozen = structuredClone(first.at_generation);
  expect(sealSessionReopenReport(w.db, sample)).toBe(reports(w.db)[0]!.report_id);
  if (action === "resume") command(w,{command_type:"turn.retry_interrupted",client_command_id:"resume",conversation_id:CAPTAIN_HANDLE.conversationId,turn_id:turn});
  else command(w,{command_type:"turn.abandon_interrupted",client_command_id:"abandon",conversation_id:CAPTAIN_HANDLE.conversationId,turn_id:turn,expected_retryable_event_seq:first.boundary_ref.event_seq!});
  const updated = items(reports(w.db)[0]!)[0]!;
  expect(updated.current).toMatchObject({state:"resolved",resolved_by:{event_seq:expect.any(Number)}});
  expect(updated.at_generation).toEqual(frozen);
  expect(readSessionReopenReportsSync(w.db).reports).toEqual([]);
  assertFrozen(w.db);
 });
 for (const action of ["continue","stop"] as const) it(`interrupted_node and paused_flow: exact successful host pause, existing Flow ${action}`, async () => {
  const w = await world(); startRunningFlow(w,"flow");
  createNodeRun(w.db,{node_run_id:"node",flow_run_id:"flow",graph_node_id:"start",status:"ready",created_at:w.tick()});
  startNodeRun(w.db,"node",w.tick());
  const {recovery} = recover(w);
  expect(recovery.interruptedFlowRunIds).toEqual(["flow"]);
  expect(keys(w.db)).toEqual([["interrupted_node","node"],["paused_flow","flow"]]);
  const pause = events(w.db,"flow_run.paused")[0]!;
  expect(items(reports(w.db)[0]!).map(item => item.boundary_ref.event_seq)).toEqual([pause.event_seq,pause.event_seq]);
  expect(reports(w.db)[0]!.sections.map(section=>section.actor.actor_kind)).toEqual(["captain"]);
  command(w,{command_type:action === "continue" ? "flow.continue" : "flow.stop",client_command_id:action,flow_run_id:"flow"});
  expect(items(reports(w.db)[0]!).map(item=>item.current.state)).toEqual(["resolved","resolved"]);
  assertFrozen(w.db);
 });
 it("held_queue: exact hold resolves on Release and a later Hold does not reopen it", async () => {
  const w = await world(); queueCaptainMessage(w,"held"); recover(w);
  const held = events(w.db,"queue.held")[0]!;
  expect(items(reports(w.db)[0]!)[0]!.initiator.first_line).toBe("Message held");
  expect(keys(w.db)).toEqual([["held_queue",held.subject_id]]);
  const scope = JSON.parse(held.payload_json).queue_scope as string;
  submitQueueManagementCommand(w.db,{command_type:"queue.release",client_command_id:"release",now:REOPEN,queue_scope:scope,expected_snapshot_event_seq:readCommandQueueStateSync(w.db,scope).snapshot_event_seq});
  submitQueueManagementCommand(w.db,{command_type:"queue.hold",client_command_id:"hold_again",now:REOPEN,queue_scope:scope,expected_snapshot_event_seq:readCommandQueueStateSync(w.db,scope).snapshot_event_seq});
  expect(items(reports(w.db)[0]!)[0]!.current).toMatchObject({state:"resolved",code:"queue.release",resolved_by:{command_id:expect.any(String)}});
  assertFrozen(w.db);
 });
 it("unknown_operation: the unknown outcome is informational before optional confirmation", async () => {
  const w = await world(), turn = addTurn(w, CAPTAIN_HANDLE,"shell");
  const shell = startAsyncShell(w,turn,"shell"); finishTurn(w,turn,CAPTAIN_HANDLE.conversationId);
  recover(w);
  expect(keys(w.db)).toEqual([["unknown_operation",shell.processRef],["owed_notice",`runtime_notice:shell_exit_${shell.toolInvocationId}`]]);
  const item = items(reports(w.db)[0]!)[0]!;
  // A restart loss does not require an acknowledgement; confirmation records only what the person checked.
  expect(item).toMatchObject({boundary_kind:null,boundary_ref:{epoch_id:reports(w.db)[0]!.ended_epoch_id},at_generation:{external_outcome:"unknown"},initiator:{first_line:"run-shell"},current:{state:"informational"}});
  expect(item.actions.map(action=>action.action)).toEqual(["open_conversation"]);
  expect(reports(w.db)[0]!.resolved).toBe(true);
  expect(renderReopenReportText(reports(w.db)[0]!)).toContain("no confirmation required");
  confirmShellProcessEnded(w.db,{process_ref:shell.processRef,at:REOPEN});
  expect(items(reports(w.db)[0]!)[0]!.current).toMatchObject({state:"resolved",code:"shell_process.confirm_ended"});
  expect(items(reports(w.db)[0]!)[0]!.at_generation.external_outcome).toBe("unknown");
  expect(renderReopenReportText(reports(w.db)[0]!)).toContain("At reopening, the outcome was unknown");
  assertFrozen(w.db);
 });
 for (const seal of [false,true]) it(`Teammate loss stays informational and idle across another reopen (sealed=${seal})`,async()=>{
  const w=await world(),owner=addTeammate(w,"loss_owner"),turn=addTurn(w,owner,"loss_owner");
  const shell=startAsyncShell(w,turn,"loss_owner");finishTurn(w,turn,owner.conversationId);
  recover(w,REOPEN,seal);
  const noHost={heldProcessRefs:new Set<string>()};
  expect(readTeammateBusyReasonsSync(w.db,[owner.teammateId],noHost)).toEqual(new Map());
  const before=w.db.sqlite.prepare("SELECT total_changes() n").get();
  reports(w.db);readTeammateBusyReasonsSync(w.db,[owner.teammateId],noHost);
  expect(w.db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
  recover(w,"2030-01-03T00:00:00.000Z");
  expect(readTeammateBusyReasonsSync(w.db,[owner.teammateId],noHost)).toEqual(new Map());
  expect(reports(w.db).every(report=>report.resolved)).toBe(true);
  confirmShellProcessEnded(w.db,{process_ref:shell.processRef,at:"2030-01-03T00:00:01.000Z"});
  expect(readTeammateBusyReasonsSync(w.db,[owner.teammateId],noHost)).toEqual(new Map());
  expect(items(reports(w.db)[0]!).find(item=>item.object_id===shell.processRef)?.at_generation.external_outcome).toBe("unknown");
  assertFrozen(w.db);
 });
 it("unknown_operation: an untracked detached shell retains external uncertainty and no invented confirmation",async()=>{
  const w=await world(),turn=addTurn(w,CAPTAIN_HANDLE,"detached");
  const call=startTool(w,turn,"detached","tool:shell.exec",{command:"sleep 100"});
  w.db.transaction(tx=>recordToolDetachmentInTx(tx,{tool_invocation_id:call,at:w.tick()}));
  recover(w);
  expect(items(reports(w.db)[0]!).find(item=>item.object_id===call)).toMatchObject({kind:"unknown_operation",boundary_kind:"shell",at_generation:{external_outcome:"unknown"},current:{state:"informational",code:"untracked_external_outcome_unknown"}});
  expect(items(reports(w.db)[0]!).find(item=>item.object_id===call)!.actions.map(action=>action.action)).toEqual(["open_conversation"]);
 });
 it("a reopened spawn notice quotes the interrupted second task, not the first task's completion input", async () => {
  const w=await world(), firstParent=addTurn(w,CAPTAIN_HANDLE,"first_task_parent");
  const first=spawnChild(w,CAPTAIN_HANDLE,firstParent,"first_task","background");
  endChild(w,first.childTurnId);finishTurn(w,firstParent,CAPTAIN_HANDLE.conversationId);
  expect(deliverCaptainSpawnNotices(w.db,w.tick())).toEqual([CAPTAIN_HANDLE.conversationId]);
  const notice=w.db.sqlite.prepare(`SELECT delivery.item_id,command.command_id FROM agent_spawn_deliveries delivery
   JOIN commands command ON command.input_item_id=delivery.item_id WHERE delivery.agent_spawn_id=?`).get(first.agentSpawnId) as {item_id:string;command_id:string};
  const parent="turn_second_task_parent";
  expect(applyQueuedCommand(w.db,notice.command_id,{turn_id:parent},w.tick()).applied_turn_id).toBe(parent);
  startTurn(w.db,parent,w.tick());
  const task="Continue the same checkpoint client from checkpoint 8; inspect server-3.";
  const second=startTool(w,parent,"second_task","tool:agent.spawn",{prompt:task,mode:"background"});
  const child=spawnAgentChild(w.db,{agent_spawn_id:second,child_actor_id:"actor_nimbling_first_task",child_turn_id:"turn_second_task",
   child_input_item_id:"item_second_task",input:{text:task},mode:"background",created_at:w.tick()});
  expect(child.kind).toBe("spawned");finishTool(w,second,{agent_spawn_id:second});finishTurn(w,parent,CAPTAIN_HANDLE.conversationId);
  startTurn(w.db,"turn_second_task",w.tick());startUnansweredModelCall(w,"turn_second_task","second_task_child");
  recover(w);
  const report=reports(w.db)[0]!;
  const related=items(report).filter(item=>item.object_ids.agent_spawn_id===second);
  expect(related.map(item=>item.kind)).toEqual(["owed_notice","interrupted_background_turn"]);
  for(const item of related)expect(item.initiator).toMatchObject({actor_id:CAPTAIN_HANDLE.actorId,
   source_ref:{turn_id:parent,tool_invocation_id:second,input_item_id:notice.item_id},first_line:task,truncated:false});
  expect(renderReopenReportText(report)).toContain(task);
  expect(report.sections.find(section=>section.conversation_id===CAPTAIN_HANDLE.conversationId)!.items.filter(item=>item.kind==="owed_notice").map(item=>item.object_id)).toEqual([`agent_spawn:${second}`]);
  assertFrozen(w.db);
 });
 it("interrupted_background_turn and owed_notice: actual child terminal and caller debt are separate", async () => {
  const w=await world(), parent=addTurn(w,CAPTAIN_HANDLE,"spawn");
  const child=spawnChild(w,CAPTAIN_HANDLE,parent,"child","background"); finishTurn(w,parent,CAPTAIN_HANDLE.conversationId);
  recover(w);
  const report=reports(w.db)[0]!;
  expect(keys(w.db)).toEqual([["owed_notice",`agent_spawn:${child.agentSpawnId}`],["interrupted_background_turn",child.childTurnId]]);
  expect(report.sections.map(section=>section.conversation_id)).toEqual([CAPTAIN_HANDLE.conversationId,"conversation_nimbling_child"]);
  expect(items(report).find(item=>item.kind==="interrupted_background_turn")!.current.state).toBe("informational");
  const receiver=openReceiver(w,"receiver");
  deliverAgentSpawnNoticesIntoTurn(w.db,{turn_id:receiver,notices:[{agent_spawn_id:child.agentSpawnId,text:"interrupted child"}],at:REOPEN});
  expect(items(reports(w.db)[0]!).find(item=>item.kind==="owed_notice")!.current.state).toBe("resolved");
  assertFrozen(w.db);
 });
 it("due_reminder: an otherwise idle reopen freezes offline due/fired times and only the sampled reminder", async () => {
  const w=await world(), turn=addTurn(w,CAPTAIN_HANDLE,"reminder");
  const reminder=scheduleReminder(w,turn,"offline",600); finishTurn(w,turn,CAPTAIN_HANDLE.conversationId);
  prepareSessionRuntimeStartup(w.db,REOPEN); const sample=sampleSessionReopenReportSync(w.db)!;
  const recovered=recoverSessionStartup({db:w.db,now:()=>REOPEN,observeReopenReport:true});
  collectReopenRecoveryResults(sample,recovered.reopenReportItems);
  const fresh=addTurn(w,CAPTAIN_HANDLE,"new_reminder"); const newReminder=scheduleReminder(w,fresh,"new_reminder",1); finishTurn(w,fresh,CAPTAIN_HANDLE.conversationId);
  collectReopenReminderResultsSync(w.db,sample,recordDueRemindersFiredSync(w.db,REOPEN));
  sealSessionReopenReport(w.db,sample,REOPEN);
  expect(keys(w.db)).toEqual([["due_reminder",reminder],["owed_notice",`runtime_notice:reminder_${reminder}`]]);
  expect(keys(w.db).flat()).not.toContain(newReminder);
  const fact=w.db.sqlite.prepare("SELECT due_at,outcome_at FROM reminders WHERE reminder_id=?").get(reminder) as {due_at:string;outcome_at:string};
  expect(items(reports(w.db)[0]!)[0]).toMatchObject({boundary_kind:null,at_generation:{due_at:fact.due_at,fired_at:fact.outcome_at}});
  const receiver=openReceiver(w,"reminder_receiver");
  deliverRuntimeNoticesIntoTurn(w.db,{turn_id:receiver,notice_ids:[`reminder_${reminder}`],render:()=>"due",at:REOPEN});
  expect(items(reports(w.db)[0]!).map(item=>item.current.state)).toEqual(["resolved","resolved"]);
  assertFrozen(w.db);
 });
 it("kill_step: membership equals the cleanup writer's successful returned steps, process confirmation resolves", async () => {
  const w=await world(), turn=addTurn(w,CAPTAIN_HANDLE,"kill");
  const shell=startAsyncShell(w,turn,"kill");
  const stop=submitSessionStop(w.db,{kind:"kill",client_command_id:"kill",requested_by:{kind:"user"},now:w.tick()});
  expect(stop.kind).toBe("applied");
  const {sample}=recover(w);
  const steps=w.db.sqlite.prepare("SELECT step_id,step_key FROM session_stop_action_steps ORDER BY step_id").all() as {step_id:number;step_key:string}[];
  expect(sample.items.filter(item=>item.kind==="kill_step").map(item=>[item.object_id,item.ids.step_key])).toEqual(steps.map(step=>[String(step.step_id),step.step_key]));
  const process=items(reports(w.db)[0]!).find(item=>item.object_ids.step_key===`process:${shell.processRef}`)!;
  expect(process.current.state).toBe("open");
  recover(w,"2030-01-03T00:00:00.000Z");
  expect(reports(w.db)).toHaveLength(1);
  confirmShellProcessEnded(w.db,{process_ref:shell.processRef,at:REOPEN});
  expect(items(reports(w.db)[0]!).find(item=>item.object_id===process.object_id)!.current.state).toBe("resolved");
  assertFrozen(w.db);
 });
 for (const mode of ["answer","cancel"] as const) it(`pending_questionnaire: keeps the actual owner and ${mode} resolves it`, async () => {
  const w=await world(), turn=addTurn(w,CAPTAIN_HANDLE,mode), question=askUser(w,turn,mode);
  recover(w);
  expect(keys(w.db)).toEqual([["pending_questionnaire",question]]);
  expect(items(reports(w.db)[0]!)[0]!.actions.find(action=>action.action==="answer")).toMatchObject({available:true});
  if(mode==="answer") command(w,{command_type:"input.answer",client_command_id:"answer",input_request_id:question,answer:"Yes"});
  else submitSessionStop(w.db,{kind:"stop",client_command_id:"cancel_question",requested_by:{kind:"user"},now:REOPEN});
  expect(items(reports(w.db)[0]!)[0]!.current.state).toBe("resolved");
  assertFrozen(w.db);
 });
 for (const source of ["background_shell","detached_shell","spawn","flow","reminder"] as const) for (const history of ["kept","discarded"] as const)
 it(`owed_notice ${source}/${history}: queued counts; failed retained history counts; three discarded carriers exhaust`,async()=>{
  const scene=await makeScene(source,"captain"); scene.end(); finishCaller(scene);
  const w=scene.world; prepareSessionRuntimeStartup(w.db,w.tick()); recover(w);
  const report=reports(w.db)[0]!;
  expect(items(report).filter(item=>item.kind==="owed_notice")).toHaveLength(1);
  let tick=Date.parse(REOPEN); w.tick=()=>new Date(++tick).toISOString();
  const opener=openReceiver(w,`opening_${source}_${history}`); finishTurn(w,opener,CAPTAIN_HANDLE.conversationId);
  for(let attempt=1;attempt<=(history==="kept"?1:3);attempt++) {
   queueNotice(scene);
   const queued=latestNoticeCommand(scene),turn=`carrier_${attempt}`;
   expect(items(reports(w.db)[0]!).find(item=>item.kind==="owed_notice")!.current).toMatchObject({state:"resolved",code:"counting_delivery"});
   applyQueuedCommand(w.db,queued.command_id,{turn_id:turn},w.tick()); startTurn(w.db,turn,w.tick());
   if(history==="kept") {
    startModelCall(w.db,{model_call_id:"retained",turn_id:turn,provider_id:"fixture",model_id:"deterministic",created_at:w.tick()});
    completeModelCall(w.db,{model_call_id:"retained",responses:[{item_kind:"assistant_output",text_body:"I read the result."}],terminal_at:w.tick()});
   }
   terminalizeTurn(w.db,{turn_id:turn,status:"failed",terminal_at:w.tick()});
   expect(items(reports(w.db)[0]!).find(item=>item.kind==="owed_notice")!.current).toMatchObject(history==="kept"?
    {state:"resolved",code:"counting_delivery"}:{state:"informational",code:attempt===3?"delivery_exhausted":"notice_owed"});
  }
  expect(reports(w.db)[0]!.resolved).toBe(true); assertFrozen(w.db);
 });
 it("two reopens retain separate immutable boundaries; resolving an old Turn does not consume a new one", async () => {
  const w=await world(), first=addTurn(w,CAPTAIN_HANDLE,"first"); startUnansweredModelCall(w,first,"first"); recover(w);
  const original=reports(w.db)[0]!, old=items(original)[0]!;
  command(w,{command_type:"turn.abandon_interrupted",client_command_id:"first_abandon",conversation_id:CAPTAIN_HANDLE.conversationId,turn_id:first,expected_retryable_event_seq:old.boundary_ref.event_seq!});
  const second=addTurn(w,CAPTAIN_HANDLE,"second"); startUnansweredModelCall(w,second,"second"); recover(w,"2030-01-03T00:00:00.000Z");
  expect(readSessionReopenReportsSync(w.db).reports.map(report=>items(report).map(item=>item.object_id))).toEqual([[second]]);
  expect(reports(w.db).map(report=>[report.report_id,report.resolved])).toEqual([[expect.any(Number),false],[original.report_id,true]]);
  expect(items(reports(w.db)[1]!)[0]!.at_generation).toEqual(old.at_generation);
 });
 it("two still-open reports stay grouped by reopen and resolution of one cannot consume the other",async()=>{
  const w=await world(),captainTurn=addTurn(w,CAPTAIN_HANDLE,"old_captain"); startUnansweredModelCall(w,captainTurn,"old_captain"); recover(w);
  const old=items(reports(w.db)[0]!)[0]!;
  const teammate=addTeammate(w,"new_owner"),turn=addTurn(w,teammate,"new_owner"); startUnansweredModelCall(w,turn,"new_owner");
  recover(w,"2030-01-03T00:00:00.000Z");
  expect(readSessionReopenReportsSync(w.db).reports.map(report=>items(report).map(item=>item.object_id))).toEqual([[turn],[captainTurn]]);
  expect((await readSessionList({db:w.db,sessionId:w.db.session.session_id} as AppServerContext)).sessions[0]).toMatchObject({reopen_report_open_item_count:2});
  command(w,{command_type:"turn.abandon_interrupted",client_command_id:"old_only",conversation_id:CAPTAIN_HANDLE.conversationId,turn_id:captainTurn,expected_retryable_event_seq:old.boundary_ref.event_seq!});
  expect(readSessionReopenReportsSync(w.db).reports.map(report=>items(report).map(item=>item.object_id))).toEqual([[turn]]);
 });
 it("settled members are retained even if an existing action resolves them before sealing",async()=>{
  const w=await world(),turn=addTurn(w,CAPTAIN_HANDLE,"fast");startUnansweredModelCall(w,turn,"fast");
  const {sample}=recover(w,REOPEN,false),frozen=structuredClone(sample.items);
  command(w,{command_type:"turn.abandon_interrupted",client_command_id:"before_seal",conversation_id:CAPTAIN_HANDLE.conversationId,turn_id:turn,expected_retryable_event_seq:frozen[0]!.boundary_ref.event_seq!});
  sealSessionReopenReport(w.db,sample);
  expect(items(reports(w.db)[0]!)[0]).toMatchObject({at_generation:frozen[0]!.snapshot,current:{state:"resolved"}});
 });
 it("an unsealed startup contributes its still-open original members on the next reopen", async () => {
  const w=await world(), turn=addTurn(w,CAPTAIN_HANDLE,"unsealed"); startUnansweredModelCall(w,turn,"unsealed"); queueCaptainMessage(w,"unsealed_queue");
  const {sample:first}=recover(w,REOPEN,false);
  expect(reports(w.db)).toEqual([]);
  const boundary=events(w.db,"turn.interrupted_retryable")[0]!.event_seq;
  recover(w,"2030-01-03T00:00:00.000Z");
  expect(keys(w.db)).toEqual(first.items.map(item=>[item.kind,item.object_id]));
  expect(items(reports(w.db)[0]!).find(item=>item.object_id===turn)!.boundary_ref.event_seq).toBe(boundary);
  expect(reports(w.db)[0]!.ended_epoch_id).toBe(first.opened_epoch_id);
 });
 it("offline fired reminder from an unsealed startup survives the following idle epoch",async()=>{
  const w=await world(),turn=addTurn(w,CAPTAIN_HANDLE,"carry_reminder"),reminder=scheduleReminder(w,turn,"carry_reminder",1);
  finishTurn(w,turn,CAPTAIN_HANDLE.conversationId);recover(w,REOPEN,false);
  expect(reports(w.db)).toEqual([]);recover(w,"2030-01-03T00:00:00.000Z");
  expect(items(reports(w.db)[0]!).filter(item=>item.kind==="due_reminder").map(item=>item.object_id)).toEqual([reminder]);
 });
 it("initiator first line truncates at 300 Unicode characters without splitting a code point",async()=>{
  const w=await world();
  const result=submitCommand(w.db,{command_type:"captain.send_message",client_command_id:"unicode",conversation_id:CAPTAIN_HANDLE.conversationId,input:{text:"🙂".repeat(301)+"\nsecond line"},now:w.tick()});
  if(result.kind!=="accepted") throw new Error(JSON.stringify(result));
  applyQueuedCommand(w.db,result.command.command_id,{turn_id:"unicode"},w.tick());startTurn(w.db,"unicode",w.tick());startUnansweredModelCall(w,"unicode","unicode");recover(w);
  expect(items(reports(w.db)[0]!)[0]!.initiator).toMatchObject({first_line:"🙂".repeat(300),truncated:true});
 });
 it("GET and pure copy use one read snapshot, reject bad parameters and cause zero writes/requests", async () => {
  const w=await world(), turn=addTurn(w,CAPTAIN_HANDLE,"readonly"); startUnansweredModelCall(w,turn,"readonly"); recover(w);
  const context={db:w.db,sessionId:w.db.session.session_id} as AppServerContext;
  const changes=()=>w.db.sqlite.prepare("SELECT total_changes() n").get();
  const before=changes(), eventRows=events(w.db,"runtime_epoch.reopen_reported");
  const result=await handleAppServerHttpReadRequest(context,{method:"GET",path:`/sessions/${context.sessionId}/reopen-reports?include_resolved=true`});
  expect(result?.statusCode).toBe(200);
  expect(getSessionReopenReportsRoute(context,{sessionId:"missing"}).http_status).toBe(404);
  expect((await handleAppServerHttpReadRequest(context,{method:"GET",path:`/sessions/${context.sessionId}/reopen-reports?include_resolved=maybe`}))?.statusCode).toBe(400);
  const report=reports(w.db)[0]!; const text=renderReopenReportText(report);
  expect(text.startsWith("Generating, viewing or copying this report does not rerun anything.\n")).toBe(true);
  expect(text).toContain("Work for readonly."); expect(text).toContain("boundary model");
  expect(getSessionReopenReportsRoute(context,{sessionId:context.sessionId}).body).toMatchObject({reports:[{copy_text:text}]});
  expect(changes()).toEqual(before); expect(events(w.db,"runtime_epoch.reopen_reported")).toEqual(eventRows);
  expect(w.db.sqlite.prepare("SELECT COUNT(*) n FROM model_calls").get()).toEqual({n:1});
 });
});
