import { renderToolResultFollowups } from "../../../../../modelContext/builder";
import type { ModelRequest } from "../../../../../modelContext/types";
import { describe, expect, it } from "vitest";
import { asObject, readContent } from "../../../../../introspection/contentRead";
import { normalizeIntrospectionRequest, introspectionInputSchema } from "../../../../../introspection/contract";
import { grepIntrospectionValue } from "../../../../../introspection/grep";
import { buildIntrospectionResult } from "../../../../../introspection/result";
import { introspectionProjector } from "../../../../../modelContext/toolResultProjection";
import { renderBoundedToolResultFollowup } from "../../../../../modelContext/toolResultProjection";
import { markToolResultBatch } from "../../../../../modelContext/historyCompactionMetadata";
import { refreshProjectedReadProgress, registerReadProgressScope, renderToolReadProgressWarning } from "../../../../../modelContext/toolReadProgress";
import type { JsonValue } from "../../../../../core";

const data = (value:ReturnType<typeof buildIntrospectionResult>) => asObject(asObject(value.structured).data);
describe("Introspection shared search and output contracts", () => {
	it("offers the same grep options on every view and rejects the retired match spelling", () => {
		for (const domain of ["graph","flow","query","overview"] as const) {
			const schema = asObject(introspectionInputSchema(domain));
			const branches = Array.isArray(schema.anyOf) ? schema.anyOf : [schema];
			for (const branch of branches) {
				const props = asObject(asObject(branch).properties);
				expect(props.grep).toBeDefined(); expect(props.max_output_tokens).toBeDefined();
			}
		}
		expect(() => normalizeIntrospectionRequest("query", {view:"messages",conversation_id:"c",filter:{match:"needle"}})).toThrow("filter.match");
		expect(normalizeIntrospectionRequest("query", {view:"messages",conversation_id:"c",grep:{query:"needle"}})).toEqual({view:"messages",conversation_id:"c",grep:{query:"needle"}});
		expect(() => normalizeIntrospectionRequest("overview",{grep:{query:"[",regex:true}})).toThrow("grep.query");
		expect(() => normalizeIntrospectionRequest("query",{view:"messages",conversation_id:"c",filter:{match:"a"},grep:{query:"b"}})).toThrow();
	});
	it("searches selected original lines, merging context without crossing object boundaries", () => {
		const first = {message_id:"one",body:readContent("outside\n🌱 first\nNeedle.*\nneedle.*\nlast",{start_line:2,max_lines:3})};
		const second = {message_id:"two",body:readContent("needle.*\nsecond")};
		const value = asObject(grepIntrospectionValue({items:[first,second],complete:true},{query:"NEEDLE.*",ignore_case:true,context_lines:1,max_matches:2}));
		expect(value).toMatchObject({matched_lines:3,returned:2,selection_complete:false});
		const matches = value.matches as JsonValue[];
		expect(matches).toHaveLength(1);
		expect(matches[0]).toMatchObject({object_id:"one",lines:[{line:2,start_char:8,text:"🌱 first",matched:false},{line:3,start_char:16,text:"Needle.*",matched:true},{line:4,text:"needle.*",matched:true}]});
	});
	it("matches after old previews and list limits but never searches an unselected body", () => {
		const rows = Array.from({length:100},(_,i)=>({invocation_id:`t${i}`,target:i===90 ? "x".repeat(100)+"special_target" : `file${i}`}));
		const found = buildIntrospectionResult("query","tools",{items:rows,complete:true},1,{view:"tools",grep:{query:"special_target"}});
		expect(data(found)).toMatchObject({matched_lines:1,matches:[{object_id:"t90"}]});
		const empty = buildIntrospectionResult("graph","structure",{nodes:[{id:"n",name:"worker",prompt_chars:30000}]},1,{view:"structure",grep:{query:"secret prompt"}});
		expect(data(empty)).toMatchObject({matched_lines:0,scan_complete:true});
		const incomplete = asObject(grepIntrospectionValue({items:[],complete:false,scan_complete:false},{query:"absent"}));
		expect(incomplete.scan_complete).toBe(false); expect(incomplete.selection_complete).toBe(false);
	});
	it("preserves field correction evidence", () => {
		const result = buildIntrospectionResult("query","tools",{content:{available:false,reason:"Not applicable",supported_fields:["content","input"],saved_preview:"old saved evidence"}},1);
		expect(result.modelText).toContain("supported fields"); expect(result.modelText).toContain("old saved evidence");
	});
	it("evaluates the final projected excerpts and forgets evidence removed from context", () => {
		const sources = Array.from({length:5},(_,i)=>markToolResultBatch({
			...buildIntrospectionResult("query","tools",{invocation_id:"old",content:readContent("prefix ".repeat(1700)+i)},i,{view:"tools",max_output_tokens:64000}),
			toolId:"tool:introspection.query",toolCallId:`call${i}`,toolArguments:{view:"tools",invocation_id:"old",field:"content"},
		},`model${i}`));
		expect(renderToolReadProgressWarning(sources)).toHaveLength(0);
		const request:ModelRequest = {model:{provider_id:"test",model_id:"test"},provenance:{},input:[{kind:"instruction",role_hint:"system",layer:"base_instructions",text:"Base",priority:1},...renderToolResultFollowups(sources,4096)]};
		registerReadProgressScope(request,sources);
		const refreshed = refreshProjectedReadProgress(request);
		expect(refreshed.input.filter((item)=>item.provenance?.ref === "runtime-tool-read-progress")).toHaveLength(1);
		const forgotten = refreshProjectedReadProgress({...refreshed,input:[refreshed.input[0]!,...refreshed.input.slice(-1)]});
		expect(forgotten.input.filter((item)=>item.provenance?.ref === "runtime-tool-read-progress")).toHaveLength(0);
	});

	it("uses bounded RE2 regular expressions per line and literal patterns by default", () => {
		const selected = {content:readContent("a.b\naxb\nAXXb")};
		expect(asObject(grepIntrospectionValue(selected,{query:"a.b"})).matched_lines).toBe(1);
		expect(asObject(grepIntrospectionValue(selected,{query:"^a.*b$",regex:true,ignore_case:true})).matched_lines).toBe(3);
	});
	it("matches adversarial repetition without backtracking and leaves later host work unaffected", () => {
		expect(grepIntrospectionValue({content:readContent("a".repeat(100_000)+"!")},{query:"^(a+)+$",regex:true})).toMatchObject({matched_lines:0,scan_complete:true});
		for (const query of ["(?<=a)b", "(a)\\1"]) expect(() => normalizeIntrospectionRequest("overview",{grep:{query,regex:true}})).toThrow("RE2");
		// The former Bun VM timeout leaked into host work after successful matching.
		const started=performance.now();
		while(performance.now()-started<180) Math.sqrt(performance.now());
		expect(grepIntrospectionValue({content:readContent("ready")},{query:"^ready$",regex:true})).toMatchObject({matched_lines:1});
	});
	it("keeps valid small/deep/null values and reports requested ranges separately", () => {
		for (const value of [null,false,0,""]) expect(readContent(value)).toMatchObject({value,selection_complete:true,complete:true});
		expect(readContent("a\nb\nc",{start_line:2,max_lines:1})).toMatchObject({complete:false,selection_complete:true,lines:[{line:2,text:"b"}]});
		expect(readContent("a🌱c",{start_char:1,max_chars:1})).toMatchObject({text:"🌱",start_char:1,end_char:2,selection_complete:true,complete:false});
		const deep = {a:{b:{c:{d:{e:{f:{g:{h:"kept"}}}}}}}};
		expect(data(buildIntrospectionResult("query","tools",{content:readContent(deep)},1)).content).toMatchObject({value:deep});
	});
	it("long single lines return partial success with a useful Unicode continuation", () => {
		const original = "🌱".repeat(20000)+"END";
		const result = buildIntrospectionResult("query","tools",{invocation_id:"i",content:readContent(original,{start_line:1,max_lines:1})},1,{view:"tools",max_output_tokens:1000});
		expect(result.ok).toBe(true); expect(Buffer.byteLength(result.modelText!)).toBeLessThanOrEqual(4000);
		const content = asObject(data(result).content); const first = asObject((content.lines as JsonValue[])[0]);
		expect(content.selection_complete).toBe(false); expect(first.partial).toBe(true);
		expect(first.end_char).toBe(Array.from(String(first.text)).length);
		expect(content.end_char).toBe(first.end_char);
		const next = asObject(readContent(original,{start_char:Number(first.end_char),max_chars:2}));
		expect(next.text).toBe("🌱🌱"); expect(Number(next.end_char)).toBeGreaterThan(Number(first.end_char));
	});
	it("model projection preserves the saved body and updates its actual returned range", () => {
		const saved = buildIntrospectionResult("query","tools",{invocation_id:"i",content:readContent("abcdefghij".repeat(10000))},3,{view:"tools",max_output_tokens:64000});
		const source = {...saved,toolId:"tool:introspection.query",toolCallId:"c"}; const old = JSON.stringify(saved);
		const narrowed = introspectionProjector(source)!(4096)!;
		const body = asObject(asObject(asObject(narrowed.structured).data).content);
		expect(body.end_char).toBe(Array.from(String(body.text)).length);
		expect(body.selection_complete).toBe(false); expect(JSON.stringify(saved)).toBe(old);
		const wire = renderBoundedToolResultFollowup(source,{maxBytes:8192});
		expect(wire.segment.text).not.toContain('Structured: {"kind":"introspection.result"');
		expect(wire.segment.text).toContain("query · tools");
	});
	it("warns when budgets or requested ranges change but actual returned information repeats", () => {
		const reads = Array.from({length:5},(_,i)=>markToolResultBatch({toolId:"tool:introspection.query",toolCallId:`c${i}`,ok:true,
			toolArguments:{view:"tools",invocation_id:"i",field:"content",max_output_tokens:1000+i,read:{start_char:i,max_chars:100+i}},
			structured:{kind:"introspection.result",domain:"query",view:"tools",output:{max_output_tokens:1000+i},data:{invocation_id:"i",content:{available:true,text:"same",start_char:0,end_char:4,total_chars:500,selection_complete:false}}},
		},`m${i}`));
		expect(renderToolReadProgressWarning(reads)).toHaveLength(1);
		const next = markToolResultBatch({...reads[4]!,toolCallId:"next",structured:{kind:"introspection.result",domain:"query",view:"tools",data:{invocation_id:"i",content:readContent("same NEW",{start_char:4,max_chars:4})}}},"m6");
		expect(renderToolReadProgressWarning([...reads,next])).toHaveLength(0);
	});
});
