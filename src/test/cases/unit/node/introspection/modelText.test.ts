import {describe,expect,it} from "vitest";
import {buildIntrospectionResult} from "../../../../../introspection/result";
import {readContent} from "../../../../../introspection/contentRead";
import {openAiInputPayloads,anthropicInputPayloads} from "../../../../../model/providers/http/inputItemPayloads";
import type {ModelInputItem} from "../../../../../model";

describe("Introspection human structure and provider plain text",()=>{
 it("keeps business values structured for UI and readable as text in both provider protocols",()=>{
  const value={total:0,confirmed:false,note:null,items:[{name:"Tea",qty:12}],available:false,snapshot_event_seq:7,empty:{},lines:[],text:""};
  const result=buildIntrospectionResult("flow","results",{content:readContent(value)},42);
  expect(result.structured).toMatchObject({data:{content:{value}}});
  // A whole value is indented JSON for the model; line reads and grep still use the YAML text.
  expect(result.modelText).toContain('"total": 0');expect(result.modelText).toContain('"confirmed": false');expect(result.modelText).toContain('"note": null');expect(result.modelText).toContain('"available": false');expect(result.modelText).toContain('"snapshot_event_seq": 7');expect(result.modelText).toContain('"name": "Tea",');expect(result.modelText).toContain('"qty": 12');expect(result.modelText).toContain('"text": ""');expect(result.modelText).not.toContain("total: 0");
  const item:ModelInputItem={kind:"tool_result",layer:"owning_actor_history",priority:1,text:"",tool_result:{...result,toolCallId:"call",toolId:"tool:introspection.flow",providerMetadata:{provider_call_id:"call",provider_tool_name:"introspection_flow"}}};
  const openai=openAiInputPayloads([item]) as Array<{type:string;output?:string}>;expect(openai.find(item=>item.type==="function_call_output")?.output).toBe(result.modelText);
  const anthropic=anthropicInputPayloads([item]);expect(anthropic.messages[1]?.content).toEqual([{type:"tool_result",tool_use_id:"call",content:result.modelText}]);
 });
 it("preserves authored source text even when it is JSON, instead of interpreting business keys as metadata",()=>{
  const source='{ "available": true, "value": "exact source" }';
  const result=buildIntrospectionResult("query","messages",{content:readContent(source)},1);
  expect(result.modelText).toContain(source);
 });
});
