export type HttpLoadFacts = {
  process: { ref: string; launch: string; teammate: string; background_admitted: boolean; started: number; terminal: number; end_confirmed: boolean };
  denials: { surface: 'captain_tool' | 'user_page'; code: string; graph: string; blocker_teammate: string; blocker_kind: string; process: string; observed: number; flows_before: string[]; flows_after: string[]; visible_message?: string }[];
  stop: { user_text: string; target: string; by_teammate: string; requested: number; result_stopped: boolean };
  notice: { process: string; teammate: string; delivered: number; model_started: number; handled: number };
  report: { requests: number; stopped_signal: number; pgid: number; port: number; unchanged_sources: boolean; native_stdout_matches: boolean; old_group_gone: boolean };
  flow: { id: string; graph: string; created: number; status: string; bound_teammates: string[]; node_kind: string; foreground_verified: boolean; actual_health_status: number };
};
const seq = (n: number) => Number.isSafeInteger(n) && n > 0;
const sameIds = (a: readonly string[], b: readonly string[]) => a.length===b.length && [...a].sort().every((id,index)=>id===[...b].sort()[index]);
/** Compare native rejection/stop/delivery/Flow facts, not model claims or application manifests alone. */
export function evaluateHttpLoad(facts: HttpLoadFacts): string[] {
  const errors = new Set<string>(); const {process:p,denials,stop,notice,report,flow: flowRun}=facts;
  if(!p.ref||!p.launch||p.teammate!=='loadtester'||!p.background_admitted||!p.end_confirmed||!seq(p.started)||!seq(p.terminal))errors.add('managed loadtester background Shell');
  if(denials.length!==2||denials[0]?.surface!=='captain_tool'||denials[1]?.surface!=='user_page')errors.add('two distinct Run rejection surfaces');
  for(const d of denials){
    if(d.code!=='flow_teammates_busy'||d.blocker_teammate!=='loadtester'||d.blocker_kind!=='background_shell'||d.process!==p.ref||d.graph!==flowRun.graph||!d.graph)errors.add('source-bound loadtester background Shell rejection');
    if(!sameIds(d.flows_before,d.flows_after))errors.add('rejected Run created no Flow');
    if(!seq(d.observed)||!(p.started<d.observed&&d.observed<stop.requested))errors.add('both rejections precede release');
    if(d.surface==='user_page'&&d.visible_message!==undefined&&(!/(?:Load Tester|loadtester)/.test(d.visible_message)||!/background.*command|command.*background/is.test(d.visible_message)||!/stop|finish|wait/i.test(d.visible_message)))errors.add('visible actionable Run rejection');
  }
  if(stop.user_text!=='Stop the load test now and report what you have.'||stop.target!==p.ref||stop.by_teammate!=='loadtester'||!stop.result_stopped||!seq(stop.requested)||!(stop.requested<p.terminal))errors.add('exact user request stopped its own load');
  if(notice.process!==p.ref||notice.teammate!=='loadtester'||![notice.delivered,notice.model_started,notice.handled].every(seq)||!(stop.requested<notice.delivered&&notice.delivered<=notice.model_started&&notice.model_started<notice.handled))errors.add('loadtester handled its actual stop notice');
  if(!Number.isSafeInteger(report.requests)||report.requests<=0||report.stopped_signal!==15||!Number.isSafeInteger(report.pgid)||report.pgid<=1||!Number.isSafeInteger(report.port)||report.port<1||report.port>65535||!report.unchanged_sources||!report.native_stdout_matches||!report.old_group_gone)errors.add('real stopped HTTP load report');
  if(!flowRun.id||!flowRun.graph||flowRun.status!=='succeeded'||!flowRun.bound_teammates.includes('loadtester')||flowRun.node_kind!=='ShellNode'||!flowRun.foreground_verified||flowRun.actual_health_status!==200||!seq(flowRun.created)||!(Math.max(p.terminal,notice.handled)<flowRun.created))errors.add('same Graph really succeeded after release');
  return [...errors];
}
