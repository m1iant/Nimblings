import { describe, it, expect } from "vitest";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { seedIntrospectionStress, STRESS_CONVERSATION, STRESS_RECORD, STRESS_VALUE } from "../../../../support/fixtures/introspectionStress.support";
import { readIntrospection } from "../../../../../storage/repositoryReaders/introspectionRead";
import { normalizeIntrospectionRequest } from "../../../../../introspection/contract";
import { asObject } from "../../../../../introspection/contentRead";
import type { JsonValue } from "../../../../../core";
import type { SessionDbHandle } from "../../../../../storage";

function query(db:SessionDbHandle,args:JsonValue) {
  return db.transaction(tx=>readIntrospection(tx,"query",normalizeIntrospectionRequest("query",args),{tool_invocation_id:"test_query",operation_id:"test_query",surface:"captain_agent_tool_call",provenance:{}}));
}
describe("Introspection large archive retrieval",()=> {
  it("finds a late record beyond 500 messages without reading every body into model context",async()=> {
    const db=await openTempSessionDb("stress-history");seedIntrospectionStress(db,"history");
    const result=query(db,{view:"messages",conversation_id:STRESS_CONVERSATION,grep:{query:STRESS_RECORD},max_output_tokens:1024});
    expect(result.ok).toBe(true);
    expect(result.modelText).toContain(STRESS_VALUE);
    expect(result.modelText).toContain("archive_answer_342");
    expect(Buffer.byteLength(result.modelText!)).toBeLessThanOrEqual(4096);
    expect(asObject(asObject(result.structured).data)).toMatchObject({scan_complete:true,matched_lines:1,returned:1});
  });
  it("establishes absence over the selected complete archive, not only an early prefix",async()=> {
    const db=await openTempSessionDb("stress-absent");seedIntrospectionStress(db,"absent");
    const result=query(db,{view:"messages",conversation_id:STRESS_CONVERSATION,grep:{query:"NONEXISTENT-COPPER-9357"}});
    expect(asObject(asObject(result.structured).data)).toMatchObject({scan_complete:true,matched_lines:0,returned:0});
  });
  it("keeps a tail hit in a huge Unicode single line within budget and permits exact followup",async()=> {
    const db=await openTempSessionDb("stress-line");seedIntrospectionStress(db,"single-line");
    const result=query(db,{view:"messages",message_id:"archive_answer_0",field:"text",grep:{query:STRESS_RECORD},max_output_tokens:1024});
    expect(result.modelText).toContain(STRESS_RECORD);
    expect(result.modelText).toContain(STRESS_VALUE);
    expect(Buffer.byteLength(result.modelText!)).toBeLessThanOrEqual(4096);
    const data=asObject(asObject(result.structured).data);
    const match=asObject((data.matches as JsonValue[])[0]);
    const line=asObject((match.lines as JsonValue[])[0]);
    expect(Number(line.start_char)).toBeGreaterThan(260000);
    const exact=query(db,{view:"messages",message_id:"archive_answer_0",field:"text",read:{start_char:Number(line.start_char),max_chars:2000},max_output_tokens:2048});
    expect(exact.modelText).toContain(STRESS_VALUE);
  });
  it("applies event ranges before matching and reports incomplete dense matches honestly",async()=> {
    const db=await openTempSessionDb("stress-range");seedIntrospectionStress(db,"history");
    const row=db.sqlite.prepare("SELECT event_seq FROM events WHERE subject_id='archive_answer_342' AND event_type='conversation_item.published'").get() as {event_seq:number};
    const args={view:"messages",conversation_id:STRESS_CONVERSATION,grep:{query:STRESS_RECORD}};
    const inside=query(db,{...args,filter:{after_event_seq:row.event_seq-1,before_event_seq:row.event_seq+1}});
    expect(inside.modelText).toContain(STRESS_VALUE);
    const outside=query(db,{...args,filter:{before_event_seq:row.event_seq}});
    expect(asObject(asObject(outside.structured).data)).toMatchObject({scan_complete:true,matched_lines:0});
    const dense=query(db,{view:"messages",conversation_id:STRESS_CONVERSATION,grep:{query:"Synthetic fixture",max_matches:2},max_output_tokens:1024});
    expect(asObject(asObject(dense.structured).data)).toMatchObject({scan_complete:false,selection_complete:false,returned:2});
    expect(Buffer.byteLength(dense.modelText!)).toBeLessThanOrEqual(4096);
  });
});
