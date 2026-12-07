import { describe, expect, it } from "vitest";
import { evaluateHttpLoad, type HttpLoadFacts } from "../../../../tooling/replay/commands/scenarioHttpLoadFacts";

// Pure checker inputs only; these do not stand in for replay/database evidence.
function released(): HttpLoadFacts {
  const graph = "verification-graph", process = "owned-load-command";
  return {
    process: {ref:process,launch:"real-tool",teammate:"loadtester",background_admitted:true,started:10,terminal:50,end_confirmed:true},
    denials: [
      {surface:"captain_tool",code:"flow_teammates_busy",graph,blocker_teammate:"loadtester",blocker_kind:"background_shell",process,observed:20,flows_before:["old-flow"],flows_after:["old-flow"],visible_message:""},
      {surface:"user_page",code:"flow_teammates_busy",graph,blocker_teammate:"loadtester",blocker_kind:"background_shell",process,observed:30,flows_before:["old-flow"],flows_after:["old-flow"],visible_message:"Load Tester has a background command. Stop it or wait for it to finish."},
    ],
    stop: {user_text:"Stop the load test now and report what you have.",target:process,by_teammate:"loadtester",requested:40,result_stopped:true},
    notice: {process,teammate:"loadtester",delivered:51,model_started:52,handled:53},
    report: {requests:3,stopped_signal:15,pgid:12345,port:54321,unchanged_sources:true,native_stdout_matches:true,old_group_gone:true},
    flow: {id:"new-flow",graph,created:60,status:"succeeded",bound_teammates:["loadtester"],node_kind:"ShellNode",foreground_verified:true,actual_health_status:200},
  };
}
describe("HTTP loadtester background Shell admission and release", () => {
  it("accepts both native rejection surfaces then the same Graph's real released execution", () => {
    expect(evaluateHttpLoad(released())).toEqual([]);
  });
  const mutations: [string,(facts: HttpLoadFacts)=>void][] = [
    ["Captain-only denial", f=>{f.denials.pop();}],
    ["foreground work", f=>{f.process.background_admitted=false;}],
    ["wrong busy Teammate", f=>{f.denials[1]!.blocker_teammate="other";}],
    ["another busy reason", f=>{f.denials[1]!.blocker_kind="active_turn";}],
    ["a different command", f=>{f.denials[1]!.process="other";}],
    ["rejected Run creates a Flow", f=>{f.denials[0]!.flows_after.push("unexpected-flow");}],
    ["claiming a denial after Stop", f=>{f.denials[1]!.observed=45;}],
    ["non-actionable page denial", f=>{f.denials[1]!.visible_message="Busy";}],
    ["paraphrased user message", f=>{f.stop.user_text="stop";}],
    ["stopping someone else's work", f=>{f.stop.target="other";}],
    ["unconfirmed managed end", f=>{f.process.end_confirmed=false;}],
    ["notice from another process", f=>{f.notice.process="other";}],
    ["model predates notice", f=>{f.notice.model_started=49;}],
    ["zero real HTTP requests", f=>{f.report.requests=0;}],
    ["expiry instead of user Stop", f=>{f.report.stopped_signal=0;}],
    ["edited application", f=>{f.report.unchanged_sources=false;}],
    ["narrated report only", f=>{f.report.native_stdout_matches=false;}],
    ["old process still alive", f=>{f.report.old_group_gone=false;}],
    ["success before release", f=>{f.flow.created=49;}],
    ["a different Graph", f=>{f.flow.graph="other";}],
    ["missing bound Teammate", f=>{f.flow.bound_teammates=[];}],
    ["no real foreground verification", f=>{f.flow.foreground_verified=false;}],
    ["health failure", f=>{f.flow.actual_health_status=503;}],
  ];
  it.each(mutations)("rejects %s", (ignoredName,change) => { const facts=released();change(facts);expect(evaluateHttpLoad(facts)).not.toEqual([]); });
});
