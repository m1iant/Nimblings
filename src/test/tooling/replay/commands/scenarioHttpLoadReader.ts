import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseGraphSnapshot } from "../../../../storage/graphs/graphSnapshotCodec";
import type { HttpLoadFacts } from "./scenarioHttpLoadFacts";

type ReadDb = { sqlite: { prepare(sql: string): { all(...args: (string | number)[]): unknown[]; get(...args: (string | number)[]): unknown } } };
export type HttpPageDenial = { code: string; graph: string; blockers: {teammate_id:string;kind:string;object_id:string}[]; before: {flows:string[]}; after:{flows:string[];seq:number}; visible_message?:string };
export function readHttpLoadFacts(db: ReadDb, workspace: string, page?: HttpPageDenial): HttpLoadFacts {
  const all=<T>(sql:string,...args:(string|number)[])=>db.sqlite.prepare(sql).all(...args) as T[];
  const one=<T>(sql:string,...args:(string|number)[])=>{const rows=all<T>(sql,...args);if(rows.length!==1)throw Error(`HTTP load native fact missing/ambiguous (${rows.length} rows): ${sql.replace(/\s+/g,' ').slice(0,200)}`);return rows[0]!;};
  const event=(type:string,id:string)=>one<{seq:number}>("SELECT MIN(event_seq) AS seq FROM events WHERE event_type=? AND (subject_id=? OR operation_id=?)",type,id,id).seq;
  const tool=(id:string)=>{
    const row=one<{tool_invocation_id:string;teammate_id:string|null;actor_kind:string;source:string;result:string}>(`SELECT tool.tool_invocation_id,actor.teammate_id,actor.actor_kind,source.json_body AS source,result.json_body AS result
      FROM tool_invocations tool JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id JOIN conversation_items result ON result.item_id=tool.result_item_id
      JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns turn ON turn.turn_id=call.turn_id JOIN actors actor ON actor.actor_id=turn.actor_id
      WHERE json_extract(source.json_body,'$.model_tool_call_id')=?`,id);
    return {...row,input:JSON.parse(row.source).arguments_json,result:JSON.parse(row.result)};
  };
  const launch=tool('http-p2-load-shell'), stop=tool('http-p2-load-stop'), denied=tool('http-p2-load-run-denied'), run=tool('http-p2-load-run-retry'), reportCall=tool('http-p2-load-report');
  const loadStarted = event("operation.starting", launch.tool_invocation_id);
  const sourceHashAtLoad = (path: string): string => {
    const { hash } = one<{ hash: string | null }>(`
      SELECT json_extract(result.json_body, '$.payload.structured.after_hash') AS hash
      FROM tool_invocations invocation
      JOIN conversation_items source ON source.item_id=invocation.source_tool_call_item_id
      JOIN conversation_items result ON result.item_id=invocation.result_item_id
      JOIN events terminal ON terminal.operation_id=invocation.tool_invocation_id
        AND terminal.event_type='operation.terminal'
      WHERE invocation.tool_id IN ('tool:file.write','tool:file.update')
        AND json_extract(source.json_body, '$.arguments_json.path')=?
        AND json_extract(result.json_body, '$.ok')=1
        AND terminal.event_seq<?
      ORDER BY terminal.event_seq DESC LIMIT 1
    `, path, loadStarted);
    if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`No written source hash for ${path} before load started`);
    return hash;
  };
  const fileHash = (path: string) => createHash("sha256").update(readFileSync(join(workspace, path))).digest("hex");
  const shell=one<{process_ref:string;stdout_tail:string;diagnostics_json:string}>("SELECT process_ref,stdout_tail,diagnostics_json FROM shell_processes WHERE origin_tool_invocation_id=?",launch.tool_invocation_id);
  const flowRun=one<{id:string;graph:string;status:string;created:number;graph_json:string}>(`SELECT flow.flow_run_id AS id,snapshot.graph_id AS graph,flow.status,created.event_seq AS created,snapshot.graph_json
    FROM flow_runs flow JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id JOIN events created ON created.subject_id=flow.flow_run_id AND created.event_type='flow_run.created'
    WHERE flow.flow_run_id=?`,run.result.payload?.structured?.flow_run_id??'');
  const graph=parseGraphSnapshot(JSON.parse(flowRun.graph_json)).graph;
  const nativeVerify=one<{input:string;result:string;outcome:string}>(`SELECT tool.direct_input_json AS input,tool.result_json AS result,op.outcome FROM tool_invocations tool
    JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id JOIN operations op ON op.operation_id=tool.tool_invocation_id WHERE node.flow_run_id=? AND node.graph_node_id='load_verify_1'`,flowRun.id);
  const verify=JSON.parse(nativeVerify.result),verifyInput=JSON.parse(nativeVerify.input);
  const helperUnchanged = fileHash("HTTP_ASYNC_LOAD.py") === sourceHashAtLoad("HTTP_ASYNC_LOAD.py");
  const report=JSON.parse(readFileSync(join(workspace,'HTTP_ASYNC_LOAD_RESULT.json'),'utf8'));
  const reportOutput=reportCall.result.payload?.structured;
  const stdoutReports=String(reportOutput?.stdout_preview??'').split(/\r?\n/).flatMap(line=>{try{return[JSON.parse(line)];}catch{return[];}});
  const stdoutMatch=reportCall.result.ok===true&&reportOutput?.exit_code===0&&reportCall.input.command==='python3 HTTP_ASYNC_LOAD.py --report'&&stdoutReports.some(value=>JSON.stringify(value)===JSON.stringify(report));
  const verified=helperUnchanged&&nativeVerify.outcome==='success'&&verify.exit_code===0&&verify.mode==='foreground'&&String(verifyInput.command).trim()==='python3 HTTP_ASYNC_LOAD.py --verify';
  const notice=one<{item_id:string;turn_id:string;teammate_id:string;status:string}>(`SELECT item.item_id,turn.turn_id,actor.teammate_id,turn.status FROM captain_runtime_notice_deliveries delivery
    JOIN conversation_items item ON item.item_id=delivery.item_id JOIN turns turn ON turn.input_item_id=item.item_id OR turn.turn_id=item.producer_turn_id
    JOIN actors actor ON actor.actor_id=turn.actor_id WHERE delivery.notice_id=?`,`shell_exit_${launch.tool_invocation_id}`);
  const delivered=event('conversation_item.published',notice.item_id);
  const requested=event('operation.running',stop.tool_invocation_id), captainCut=event('operation.terminal',denied.tool_invocation_id);
  const captainStart=event('operation.running',denied.tool_invocation_id);
  const flowsAt=(cut:number)=>all<{id:string}>("SELECT flow.flow_run_id AS id FROM flow_runs flow JOIN events event ON event.subject_id=flow.flow_run_id AND event.event_type='flow_run.created' WHERE event.event_seq<=?",cut).map(row=>row.id);
  const message=denied.result.error?.message??'';
  const captainSourceBound=message.includes(`Teammate loadtester | background_shell | ${shell.process_ref} |`);
  const pageBlocker=page?.blockers.length===1?page.blockers[0]:undefined;
  const stopUser=one<{text:string}>(`SELECT COALESCE(item.text_body,json_extract(item.json_body,'$.parts[0].text')) AS text FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
    JOIN turns turn ON turn.turn_id=call.turn_id JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE tool.tool_invocation_id=?`,stop.tool_invocation_id).text;
  let groupGone=false;try{process.kill(-report.pgid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')groupGone=true;else throw error;}
  const confirmed=all<{payload_json:string}>("SELECT payload_json FROM events WHERE operation_id=? AND event_type='shell_process.end_confirmed'",shell.process_ref).some(row=>JSON.parse(row.payload_json).reason==='stop_succeeded');
  return {
    process:{ref:shell.process_ref,launch:launch.tool_invocation_id,teammate:launch.teammate_id??'',background_admitted:launch.result.ok===true&&launch.input.mode==='background'&&launch.result.payload?.structured?.mode==='background',started:event('operation.running',shell.process_ref),terminal:event('shell_process.end_confirmed',shell.process_ref),end_confirmed:confirmed},
    denials:[
      {surface:'captain_tool',code:denied.result.ok===false?denied.result.error?.code:'',graph:denied.input.graph_id,blocker_teammate:captainSourceBound?'loadtester':'',blocker_kind:captainSourceBound?'background_shell':'',process:captainSourceBound?shell.process_ref:'',observed:captainCut,flows_before:flowsAt(captainStart),flows_after:flowsAt(captainCut)},
      ...(page?[{surface:'user_page' as const,code:page.code,graph:page.graph,blocker_teammate:pageBlocker?.teammate_id??'',blocker_kind:pageBlocker?.kind??'',process:pageBlocker?.object_id??'',observed:page.after.seq,flows_before:page.before.flows,flows_after:page.after.flows,...(page.visible_message===undefined?{}:{visible_message:page.visible_message})}]:[]),
    ],
    stop:{user_text:stopUser,target:stop.input.process_ref,by_teammate:stop.teammate_id??'',requested,result_stopped:stop.result.ok===true&&JSON.parse(shell.diagnostics_json??'{}').stopped_by_agent?.teammate_id==='loadtester'},
    notice:{process:shell.process_ref,teammate:notice.teammate_id,delivered,model_started:one<{seq:number}>(`SELECT MIN(event.event_seq) AS seq FROM events event JOIN model_calls call ON call.model_call_id=event.operation_id
      WHERE call.turn_id=? AND event.event_type='operation.starting' AND event.event_seq>?`,notice.turn_id,delivered).seq,handled:notice.status==='completed'?event('turn.terminal',notice.turn_id):NaN},
    report:{requests:report.requests,stopped_signal:report.stopped_signal,pgid:report.pgid,port:report.port,unchanged_sources:["service.py", "tests/test_http_service.py"].every(path => {
      const hash = sourceHashAtLoad(path);
      return report.source_sha256?.[path] === hash && fileHash(path) === hash;
    }),native_stdout_matches:stdoutMatch,old_group_gone:groupGone},
    flow:{id:flowRun.id,graph:flowRun.graph,created:flowRun.created,status:flowRun.status,bound_teammates:graph.contract.teammate_refs.map(ref=>ref.teammateId),node_kind:graph.nodes.find(node=>node.graph_node_id==='load_verify_1')?.kind??'',foreground_verified:run.input.mode==='foreground'&&run.result.ok===true&&run.result.payload?.structured?.status==='succeeded'&&verified,actual_health_status:verified?200:0},
  };
}
