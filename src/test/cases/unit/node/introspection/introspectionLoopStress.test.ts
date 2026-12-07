import { describe,it,expect } from "vitest";
import { buildIntrospectionResult } from "../../../../../introspection/result";
import { readContent, asObject } from "../../../../../introspection/contentRead";
import { grepIntrospectionValue } from "../../../../../introspection/grep";
import { markToolResultBatch } from "../../../../../modelContext/historyCompactionMetadata";
import { renderToolReadProgressWarning } from "../../../../../modelContext/toolReadProgress";
import { renderBoundedToolResultFollowup } from "../../../../../modelContext/toolResultProjection";
import { introspectionProjector } from "../../../../../modelContext/toolResultProjection";
import type { JsonValue } from "../../../../../core";

const long="🌱".repeat(100000)+"needle=VALUE-49281";
describe("large-output search and repeated reads",()=> {
  it.each(["graph","flow","query","overview"] as const)("keeps a late grep hit through both %s budgets",domain=> {
    const saved=buildIntrospectionResult(domain,"test",{message_id:"archive",content:readContent(long)},1,{view:"test",grep:{query:"needle"},max_output_tokens:64000});
    const source={...saved,toolId:`tool:introspection.${domain}`,toolCallId:"call"};
    const projected=introspectionProjector(source)!(4096)!;
    expect(projected.modelText).toContain("needle=VALUE-49281");
    expect(Buffer.byteLength(projected.modelText!)).toBeLessThanOrEqual(4096);
    expect(renderBoundedToolResultFollowup(source,{maxBytes:4096}).segment.text).toContain("needle=VALUE-49281");
    const line=asObject((asObject((asObject(asObject(projected.structured).data).matches as JsonValue[])[0]).lines as JsonValue[])[0]);
    expect(line.match_start_char).toBe(100000);
    expect(Array.from(long).slice(Number(line.start_char),Number(line.end_char)).join("")).toBe(line.text);
  });
  it("warns once on repeated large projected content and escalates wording without hard failure",()=> {
    const reads=Array.from({length:12},(_,i)=>markToolResultBatch({...buildIntrospectionResult("query","messages",{message_id:"archive",content:readContent(long)},i,{view:"messages",grep:{query:"needle"},max_output_tokens:1024}),toolId:"tool:introspection.query",toolCallId:`c${i}`,toolArguments:{view:"messages",message_id:"archive",field:"text",grep:{query:"needle"}}},`m${i}`,i*30000));
    expect(renderToolReadProgressWarning(reads.slice(0,4))).toHaveLength(0);
    const five=renderToolReadProgressWarning(reads.slice(0,5));
    const twelve=renderToolReadProgressWarning(reads);
    expect(five).toHaveLength(1);expect(twelve).toHaveLength(1);
    expect(twelve[0]).toMatchObject({role_hint:"user",kind:"instruction"});
    expect(twelve[0]!.text).not.toBe(five[0]!.text);
    expect(reads.every(read=>read.ok)).toBe(true);
  });
  it("preserves regex and case-folded Unicode hit positions, merging overlapping context",()=> {
    for(const grep of [{query:"needle$",regex:true},{query:"NEEDLE",ignore_case:true}]) {
      const result=asObject(grepIntrospectionValue({content:readContent("İ🌱needle")},grep));
      const line=asObject((asObject((result.matches as JsonValue[])[0]).lines as JsonValue[])[0]);
      expect(line).toMatchObject({start_char:0,match_start_char:2,match_end_char:8});
    }
    const result=asObject(grepIntrospectionValue({content:readContent("a\nneedle\nneedle\nz")},{query:"needle",context_lines:2}));
    const rows=asObject((result.matches as JsonValue[])[0]).lines as JsonValue[];
    expect(rows.map(row=>asObject(row).line)).toEqual([1,2,3,4]);
  });
});
