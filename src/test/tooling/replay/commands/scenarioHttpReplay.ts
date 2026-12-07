import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executeReplayAttempt } from "../engine/runtime";
import { evaluateHttpLoad } from "./scenarioHttpLoadFacts";
import { assertHttpProcessCleanup, readHttpCheckpoint } from "./scenarioHttpAsyncChecks";
import { readHttpLoadFacts, type HttpPageDenial } from "./scenarioHttpLoadReader";

type Attempt = Parameters<typeof executeReplayAttempt>[0];
/** Observe actual HTTP admission at its command boundary; never replace a product response. */
export async function executeHttpReplayAttempt(input: Attempt) {
  const denials: HttpPageDenial[] = [];
  let checkpointJudged=false;
  const withDb = async <T>(read: (source: {sqlite: import("bun:sqlite").Database})=>T) => {
    const {Database} = await import("bun:sqlite");
    const directory=join(input.binding.owned_paths.session,'sessions');
    const files=readdirSync(directory).filter(name=>name.endsWith('.sqlite'));
    const matches=files.filter(name=>{const db=new Database(join(directory,name),{readonly:true});try{return Boolean(db.query("SELECT 1 FROM conversation_items WHERE json_extract(json_body,'$.model_tool_call_id')='http-p2-load-shell' LIMIT 1").get());}finally{db.close();}});
    if(matches.length!==1)throw Error('HTTP acceptance needs its one actual load Session');
    const db=new Database(join(directory,matches[0]!),{readonly:true});try{return read({sqlite:db});}finally{db.close();}
  };
  const boundary=()=>withDb(db=>({flows:(db.sqlite.query('SELECT flow_run_id FROM flow_runs').all() as {flow_run_id:string}[]).map(row=>row.flow_run_id),seq:(db.sqlite.query('SELECT MAX(event_seq) AS seq FROM events').get() as {seq:number}).seq}));
  const result=await executeReplayAttempt({...input,test_hooks:{...input.test_hooks,
    execute_action_command:async command=>{
      const tracked=command.action.action_id==='http-p2-page-run-load-denied';
      const before=tracked?await boundary():undefined;
      const response=input.test_hooks?.execute_action_command?await input.test_hooks.execute_action_command(command):await command.execute(command.request);
      if(tracked){
        // Product receipts list blockers only in the user-facing message; details name the exact refused GraphVersion.
        const native=response as {status?:string;error?:{code?:string;message?:string;details?:{graph_version_id?:string}}};
        const snapshot=/\/graph-versions\/([^/]+)\/runs$/.exec(command.request.path)?.[1];
        const blockers=String(native.error?.message??'').split('\n').flatMap(line=>{const parts=/^- Teammate ([^ |]+) \| ([a-z_]+) \| ([^ |]+) \|/.exec(line);return parts?[{teammate_id:parts[1]!,kind:parts[2]!,object_id:parts[3]!}]:[];});
        if(!snapshot||!before||native.status!=='failed'||native.error?.code!=='flow_teammates_busy'||native.error.details?.graph_version_id!==decodeURIComponent(snapshot)||!blockers.length)throw Error(`HTTP page Run lacks its actual busy receipt: ${command.request.method} ${command.request.path} -> ${JSON.stringify(response).slice(0,1500)}`);
        const graph=await withDb(db=>(db.sqlite.query('SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id=?').get(decodeURIComponent(snapshot)) as {graph_id:string}).graph_id);
        denials.push({code:native.error.code,blockers,graph,before,after:await boundary()});
      }
      return response;
    },
    before_product_close:async()=>{
      try{
        writeFileSync(join(input.artifact_directory,'http-denial-receipts.json'),JSON.stringify(denials,null,2));
        if(input.scenario_input.model_responses.some(row=>row.response.tool_calls?.some(call=>call.tool_call_id==='http-p2-load-run-retry'))){
          try{
          if(input.mode==='strict'&&denials.length!==1)throw Error('HTTP acceptance requires the real page denial');
          const facts=await withDb(db=>readHttpLoadFacts(db,input.binding.owned_paths.workspace,denials[0]!));
          const failures=evaluateHttpLoad(facts);
          writeFileSync(join(input.artifact_directory,'http-load-facts.json'),JSON.stringify({facts,failures},null,2));
          if(input.mode==='strict'&&failures.length)throw Error('HTTP load acceptance: '+failures.join(', '));
          }catch(error){
            writeFileSync(join(input.artifact_directory,'http-load-read-error.json'),JSON.stringify({message:String(error),stack:error instanceof Error?error.stack:undefined}));
            if(input.mode==='strict')throw error;
          }
        }
        if(input.scenario_input.model_responses.some(row=>row.response.tool_calls?.some(call=>call.tool_call_id==='http-p2-client-finish-13'))){
          // The finished checkpoint and every recorded server/client group are application facts in the real workspace.
          const workspace=input.binding.owned_paths.workspace;
          const failures:string[]=[];let facts:unknown;
          try{
            const read=readHttpCheckpoint(workspace);failures.push(...read.failures);
            const servers=readFileSync(`${workspace}/HTTP_ASYNC_SERVERS.jsonl`,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line) as {stage:number;pgid:number;port:number});
            if(!servers.some(row=>row.stage===4)){
              // A host closed before the scripted SIGKILL is not the final state; record it, judge only the end.
              writeFileSync(join(input.artifact_directory,'http-checkpoint-interim.json'),JSON.stringify({checkpoint:read.checkpoint,servers},null,2));
              return;
            }
            const ports=[...new Set(servers.map(row=>row.port))];
            if(servers.map(row=>row.stage).join()!=='1,2,3,4'||ports.length!==1)failures.push('one granted port across managed servers 1-4');
            const groups=[...servers.map(row=>row.pgid),...(read.checkpoint.attempts??[]).map(attempt=>Number(attempt.pgid))];
            try{await assertHttpProcessCleanup(groups,ports[0]!);}catch(error){failures.push(`final cleanup: ${String(error)}`);}
            facts={checkpoint:read.checkpoint,servers,groups};
          }catch(error){failures.push(`checkpoint facts unreadable: ${String(error)}`);}
          checkpointJudged=true;
          writeFileSync(join(input.artifact_directory,'http-checkpoint-facts.json'),JSON.stringify({facts,failures},null,2));
          if(input.mode==='strict'&&failures.length)throw Error('HTTP checkpoint acceptance: '+failures.join(', '));
        }
      }finally{await input.test_hooks?.before_product_close?.();}
    },
  }});
  // The final state must actually have been judged; an interim close alone is not acceptance.
  const finishes=input.scenario_input.model_responses.some(row=>row.response.tool_calls?.some(call=>call.tool_call_id==='http-p2-client-finish-13'));
  if(input.mode==='strict'&&finishes&&(result as {status?:string}).status==='completed'&&!checkpointJudged)throw Error('HTTP checkpoint acceptance never saw the final managed server state');
  return result;
}
