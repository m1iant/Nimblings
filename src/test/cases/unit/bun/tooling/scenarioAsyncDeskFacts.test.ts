import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readAsyncDeskFacts } from "../../../../tooling/replay/commands/scenarioAsyncDeskChecks";
import { readBusyBoundary, readBusyTeammateFacts, type BusyBoundaries } from "../../../../tooling/replay/commands/scenarioBusyTeammateFacts";
import { evaluateAsyncDeskBusyTeammate } from "../../../../tooling/replay/commands/scenarioAsyncDeskChecks";
import { busyTeammateFacts } from "../../../../support/replay/engine/busyTeammateFacts.support";
import type { SessionDbHandle } from "../../../../../storage";
import type { LoadedScenarioInput } from "../../../../tooling/replay/engine/scenarioInput";

vi.mock("../../../../tooling/replay/engine/modelCallChannelResolver", () => ({
	resolveScenarioToolInvocation: () => ({ tool_id: "tool:shell.exec", tool_invocation_id: "launch" }),
}));

describe("busy Shell stop and notice native reads", () => {
	it.each(["system", "user_input", "queued before end confirmation", "missing end confirmation", "other stopping agent", "unhandled notice"])("checks the actual recorded lifecycle: %s", change => {
		const sqlite = new Database(":memory:");
		try {
			sqlite.exec(`CREATE TABLE shell_processes(process_ref TEXT,origin_tool_invocation_id TEXT,diagnostics_json TEXT);
				CREATE TABLE tool_invocations(tool_invocation_id TEXT,source_model_call_id TEXT);
				CREATE TABLE model_calls(model_call_id TEXT,turn_id TEXT);
				CREATE TABLE turns(turn_id TEXT,actor_id TEXT,input_item_id TEXT,status TEXT);
				CREATE TABLE actors(actor_id TEXT,teammate_id TEXT);
				CREATE TABLE captain_runtime_notice_deliveries(delivery_id INTEGER,notice_id TEXT,item_id TEXT);
				CREATE TABLE conversation_items(item_id TEXT,item_kind TEXT,producer_turn_id TEXT);
				CREATE TABLE events(event_seq INTEGER,event_type TEXT,subject_id TEXT,operation_id TEXT,payload_json TEXT);
				CREATE TABLE flow_runs(flow_run_id TEXT);
				INSERT INTO tool_invocations VALUES('launch','call'); INSERT INTO model_calls VALUES('call','source');
				INSERT INTO model_calls VALUES('notice-call','handled');
				INSERT INTO actors VALUES('editor-actor','editor');
				INSERT INTO turns VALUES('source','editor-actor','source-input','interrupted');
				INSERT INTO flow_runs VALUES('flow');
				INSERT INTO captain_runtime_notice_deliveries VALUES(1,'shell_exit_launch','notice');`);
			sqlite.query("INSERT INTO shell_processes VALUES(?,?,?)").run("process", "launch", JSON.stringify({ code: "shell_stop_requested", stopped_by_agent: { kind: "teammate", teammate_id: change === "other stopping agent" ? "other" : "editor" } }));
			const carrier = change === "user_input" ? "user_input" : "system";
			sqlite.query("INSERT INTO conversation_items VALUES(?,?,?)").run("notice", carrier, carrier === "system" ? "handled" : null);
			sqlite.query("INSERT INTO turns VALUES(?,?,?,?)").run("handled", "editor-actor", carrier === "user_input" ? "notice" : "new-user-input", change === "unhandled notice" ? "running" : "completed");
			for (const [seq,type,subject,operation,payload] of [
				[10,"operation.running",null,"process",{}], [30,"turn.terminal","source",null,{status:"interrupted"}],
				[50,"operation.terminal",null,"process",{}], [60,"shell_process.end_confirmed",null,"process",{reason:"stop_succeeded"}],
				[change === "queued before end confirmation" ? 55 : 70,"conversation_item.published","notice",null,{}],
				[75,"operation.starting",null,"notice-call",{}], [80,"turn.terminal","handled",null,{status:"completed"}],
				[90,"flow_run.created","flow",null,{}],
			] as const) {
				if (change === "missing end confirmation" && seq === 60) continue;
				sqlite.query("INSERT INTO events VALUES(?,?,?,?,?)").run(seq,type,subject,operation,JSON.stringify(payload));
			}
			const source = { channel_id: "editor-direct", turn_ordinal: 2, call_ordinal: 1, tool_call_id: "actual-call" };
			const scenario = { scenario: { actions: [{ action_id: "wait-busy-background", wait_for: { kind: "tool.status", source, status: "running" } }] } } as unknown as LoadedScenarioInput;
			const boundaries: BusyBoundaries = new Map([20,40].map(seq => [`refusal-${seq}`, { before: { flow_ids: [], event_seq: seq-1, processes: [] }, after: { flow_ids: [], event_seq: seq, processes: [] } }]));
			boundaries.set("editor-interrupt", { after: { flow_ids: [], event_seq: 30, processes: [{ process_ref: "process", operation_status: "running" }] } });
			const receipts = busyTeammateFacts("books").rejections.map((receipt,i) => ({ ...receipt, action_id: `refusal-${i ? 40 : 20}` }));
			const facts = readBusyTeammateFacts({ sqlite } as unknown as SessionDbHandle, scenario, boundaries, receipts);
			const failures = evaluateAsyncDeskBusyTeammate(facts);
			if (["system", "user_input", "queued before end confirmation"].includes(change)) { expect(failures).toEqual([]); expect(facts.notices[0]?.carrier).toBe(carrier); }
			else expect(failures).toContain(change === "unhandled notice" ? "busy_order" : "busy_stop");
		} finally { sqlite.close(); }
	});
});

describe("busy Run native boundaries", () => {
	it("reads actual Flow ids and process states without substituting equal counts", () => {
		const sqlite = new Database(":memory:");
		try {
			sqlite.exec(`CREATE TABLE flow_runs(flow_run_id TEXT); CREATE TABLE events(event_seq INTEGER);
				CREATE TABLE shell_processes(process_ref TEXT); CREATE TABLE operations(operation_id TEXT,operation_status TEXT);
				INSERT INTO events VALUES(10); INSERT INTO shell_processes VALUES('background'); INSERT INTO operations VALUES('background','running');`);
			expect(readBusyBoundary({ sqlite })).toEqual({ flow_ids: [], event_seq: 10, processes: [{ process_ref: "background", operation_status: "running" }] });
			sqlite.exec("INSERT INTO flow_runs VALUES('unexpected-flow'); INSERT INTO events VALUES(20); UPDATE operations SET operation_status='finished'");
			expect(readBusyBoundary({ sqlite })).toEqual({ flow_ids: ["unexpected-flow"], event_seq: 20, processes: [{ process_ref: "background", operation_status: "finished" }] });
		} finally { sqlite.close(); }
	});
});

describe("async desk consumed Decision backedge", () => {
	it.each(["valid", "different edge", "different handoff", "different Flow", "different source", "not consumed"])("reads native result lineage: %s", change => {
		const workspace = mkdtempSync(join(tmpdir(), "nimblings-desk-lineage-"));
		const db = new Database(":memory:");
		try {
			mkdirSync(join(workspace, "data"));
			const csv = "title\n" + Array.from({ length: 10 }, (_, index) => `Book ${index}`).join("\n") + "\n";
			writeFileSync(join(workspace, "data/books.csv"), csv);
			db.exec(`CREATE TABLE turns(turn_id TEXT, node_run_id TEXT, turn_ordinal INTEGER);
				CREATE TABLE node_runs(node_run_id TEXT, flow_run_id TEXT, graph_node_id TEXT, ready_event_seq INTEGER);
				CREATE TABLE node_results(node_result_id TEXT, node_run_id TEXT, json_body TEXT);
				CREATE TABLE conversation_items(producer_turn_id TEXT, json_body TEXT);`);
			db.query("INSERT INTO node_runs VALUES (?, ?, ?, ?)").run("write-second", "flow", "write_1", 4);
			db.query("INSERT INTO node_runs VALUES (?, ?, ?, ?)").run("count", "flow", "count_1", 2);
			db.query("INSERT INTO node_runs VALUES (?, ?, ?, ?)").run("route", change === "different Flow" ? "other-flow" : "flow", "route_1", 3);
			db.exec("INSERT INTO turns VALUES ('write-turn', 'write-second', 2)");
			// A Decision forwards an upstream result. The chosen edge lives in its
			// separate Decision result, just as in the actual async-desk recording.
			db.query("INSERT INTO node_results VALUES (?, ?, ?)").run("handoff", "count", JSON.stringify({ message: "1" }));
			db.query("INSERT INTO node_results VALUES (?, ?, ?)").run("decision", "route", JSON.stringify({
				selected_edge_id: change === "different edge" ? "route_1-review_1" : "route_1-write_1",
				handoff_result_id: change === "different handoff" ? "unrelated-result" : "handoff",
			}));
			db.query("INSERT INTO conversation_items VALUES (?, ?)").run("write-turn", JSON.stringify({
				context_kind: "aiNodeInputs",
				inputs: change === "not consumed" ? [] : [{ edge_id: "route_1-write_1", node_result_id: "handoff", source_node_id: change === "different source" ? "unrelated-node" : "route_1" }],
			}));
			// Other fact readers have their own tests; execute the backedge reader's
			// actual SQL here rather than returning a precomputed backedge list.
			const source = { sqlite: { prepare: (sql: string) => sql.includes("json_each") ? db.query(sql) : { all: () => [] } } };
			const result = readAsyncDeskFacts(source, workspace, { seed_files: [{ relative_path: "data/books.csv", content: csv }] });
			expect(result.backedges).toEqual(change === "valid" ? ["route_1-write_1"] : []);
		} finally {
			db.close();
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});

describe("async desk checker native tool evidence",()=>{
 it.each(["valid","edited prose preserves output","failed grep","missing result","wrong child","failed write","changed record"])("reads actual calls, result items and recorded output: %s",change=>{
  const workspace=mkdtempSync(join(tmpdir(),"nimblings-desk-checker-")), db=new Database(":memory:");
  try{
   mkdirSync(join(workspace,"data"));mkdirSync(join(workspace,"checks"));
   writeFileSync(join(workspace,"data/books.csv"),"title\nExample\n");
   const stdout="Alice walked beside the quiet river with her sister.\n";
   const recorded=change==="changed record"?"Claimed success only.":change==="edited prose preserves output"?"Corrected explanation.\n"+stdout:stdout;
   writeFileSync(join(workspace,"checks/check.md"),recorded);
   db.exec(`CREATE TABLE turns(turn_id TEXT,actor_id TEXT,created_at TEXT);
    CREATE TABLE actors(actor_id TEXT,teammate_id TEXT);
    CREATE TABLE model_calls(model_call_id TEXT,turn_id TEXT,call_ordinal INTEGER);
    CREATE TABLE operations(operation_id TEXT,operation_status TEXT,outcome TEXT);
    CREATE TABLE tool_invocations(tool_invocation_id TEXT,tool_id TEXT,source_model_call_id TEXT,source_tool_call_item_id TEXT,result_item_id TEXT);
    CREATE TABLE conversation_items(item_id TEXT,json_body TEXT);
    INSERT INTO actors VALUES ('checker','checker');
    INSERT INTO turns VALUES ('visit','checker','2026-11-20');
    INSERT INTO model_calls VALUES ('read','visit',1),('write','visit',2);`);
   for(const [id,tool,args,structured] of [
    ['read','tool:shell.exec',{command:"grep -F -- 'Alice walked beside' data/books/1.txt"},{exit_code:change==='failed grep'?1:0,stdout_preview:stdout}],
    ['write','tool:file.write',{path:'checks/check.md',content:stdout},{path:join(workspace,'checks/check.md')}],
   ] as const){
    db.query('INSERT INTO operations VALUES (?,?,?)').run(id,'finished',change==='failed write'&&id==='write'?'error':'success');
    db.query('INSERT INTO tool_invocations VALUES (?,?,?,?,?)').run(id,tool,id,id+'-input',id+'-result');
    db.query('INSERT INTO conversation_items VALUES (?,?)').run(id+'-input',JSON.stringify({arguments_json:args}));
    if(!(change==='missing result'&&id==='read'))db.query('INSERT INTO conversation_items VALUES (?,?)').run(id+'-result',JSON.stringify({ok:true,payload:{structured}}));
   }
   const source={sqlite:{prepare:(sql:string)=>sql.includes('AS checker_turn')?db.query(sql):{all:()=>sql.includes('SELECT child.actor_id, child.turn_id')?[{actor_id:'checker',turn_id:change==='wrong child'?'unrelated':'visit'}]:[]}}};
   const facts=readAsyncDeskFacts(source,workspace,{seed_files:[{relative_path:'data/books.csv',content:'title\nExample\n'}]});
   expect(facts.checker_checks).toHaveLength(change==='missing result'||change==='wrong child'?0:1);
   if(facts.checker_checks[0]){
    expect(facts.checker_checks[0].exit_code).toBe(change==='failed grep'?1:0);
    expect(facts.checker_checks[0].record).toBe(change==='failed write'||change==='changed record'?'':recorded);
   }
  }finally{db.close();rmSync(workspace,{recursive:true,force:true});}
 });
});
