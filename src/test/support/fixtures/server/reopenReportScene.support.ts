import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { ensureTeammateConversation } from "../../../../storage";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";
import { waitUntil } from "../../common/wait";
import { cancelledReply } from "./reopenBoundaries.support";
import { boundedGate, createDraftGraph, pidFileCommand, waitForPidFile, type RestartScenario } from "./restartHostScenarios.support";

/** Real product writes and a real host loss. Only the model response boundary is held. */
export function reopenReportScene(name: string): RestartScenario | undefined {
 if (name !== "reopen-report-mixed" && name !== "reopen-hand-back-page") return undefined;
 const handBack = name === "reopen-hand-back-page";
 return {
  teammates: handBack ? [{ id: "observer", name: "Observer", prompt: "Check command effects without repeating work." }] : [],
  script: call => call.request.provenance?.node_run_id ? cancelledReply(call)
   : handBack && call.actorId === "actor_captain" ? cancelledReply(call)
   : handBack && call.turnRequest > 1 ? { text: "The command is running separately; this reply is complete." }
   : call.turnRequest === 1 ? {tools:[{tool_call_id:"report_background",tool_id:"tool:shell.exec",arguments_json:{command:pidFileCommand("report-command",boundedGate("report-command-end")),mode:"background"}}]}
   : cancelledReply(call),
  async run(host) {
   const db=host.server.db!;
   if (handBack) {
    const observer = ensureTeammateConversation(db, { teammate_id: "observer", name: "Observer" });
    await handleAppServerHttpMutationRequest(host.server.context!, { method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${observer.conversation_id}/agent-messages`, body: JSON.stringify({ client_command_id: "report_observer", payload: { message: "Check this command separately", requested_by: { actor_id: "actor_captain" } } }) });
    await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status='completed'").get(observer.conversation_id)), "the Teammate reply finishes, leaving only its command");
   }
   const saved=await createDraftGraph(host.server,createGraphFixtureBuilder().start("start").aiNode("work",{initial_prompt:"Keep this real interrupted work",context_mode:"fresh"}).end("end").edge("in","start","work").edge("out","work","end").build());
   const version=db.sqlite.prepare("SELECT graph_snapshot_id FROM graph_snapshots WHERE graph_id=?").get(saved.graph_id) as {graph_snapshot_id:string};
   const started=await host.server.context!.flowRunService.startGraphVersionRun({graphId:saved.graph_id,graphVersionId:version.graph_snapshot_id,clientCommandId:"report_flow",requestedBy:{actorId:"actor_captain"}});
   if(started.status!=="accepted") throw new Error(JSON.stringify(started));
   host.server.context!.wakeFlowRuntime!(started.flowRunId);
   await waitUntil(()=>host.model.requests.some(call=>Boolean(call.request.provenance?.node_run_id)),"the report's real in-flight Flow model call");
   void host.sendCaptain("Keep the background command and finish this reply", "report_captain").catch(()=>{});
   await waitForPidFile(host.workspaceRoot,"report-command");
   await waitUntil(()=>host.model.requests.some(call=>call.actorId==="actor_captain" && call.turnRequest===(handBack ? 1 : 2)),"the interrupted Captain model request after the background command");
   void host.sendCaptain("Retain this queued message", "report_queued").catch(()=>{});
   await waitUntil(()=>Boolean(db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id='report_queued' AND status='queued'").get()),"the real queued Captain message");
   host.emit("report_scene_ready",{flow_run_id:started.flowRunId});
   await host.waitForParent();
  },
 };
}
