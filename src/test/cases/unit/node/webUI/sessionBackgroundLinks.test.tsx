import { describe, expect, it } from "vitest";
import { selectedAsyncRelationship, layoutBackgroundLinks, type BackgroundWorkRowVM } from "../../../../../webUI/sessions/sessionBackground";
import type { TreeItem } from "../../../../../webUI/sessions/sessionTree";
import { renderToStaticMarkup } from "react-dom/server";
import { BackgroundLinksDrawing } from "../../../../../webUI/sessions/sessionBackgroundLinks";
const tree: TreeItem[] = [{id:"captain",kind:"captain",label:"Captain",conversationId:"captain-conv"},{id:"teammates",kind:"group",label:"Teammates",children:[{id:"teammate",kind:"teammate",label:"Dispatcher",conversationId:"caller-conv"},{id:"nimbling",kind:"nimbling",label:"Nimbling",conversationId:"nimbling-conv"},{id:"executor",kind:"teammate",label:"Worker",conversationId:"worker-conv"}]}];
const row = (kind: "shell"|"spawn", caller: string, history = false): BackgroundWorkRowVM => ({id:kind+":exact",kind,label:"Exact task",status:"Running",history,ownerLabel:"Caller",executorTeammateId:"worker",...(kind === "shell" ? {process:{operation_id:"exact",origin:{conversation_id:caller},stopped_by:{kind:"captain",label:"Captain"}} as never} : {agent:{agent_spawn_id:"exact",origin:{conversation_id:caller},child_teammate_id:"worker"} as never})});
describe.each(["classic","notebook"])("selected async ownership (%s)",()=>{
 for(const kind of ["shell","spawn"] as const) for(const history of [false,true]) it(`resolves exact ${kind} caller including history=${history}`,()=>{
  const selected={kind,operationId:"exact"}; const model={rows:[row(kind,"caller-conv",history),{...row(kind,"captain-conv"),id:"other",...(kind==="shell"?{process:{operation_id:"other",origin:{conversation_id:"captain-conv"}} as never}:{agent:{agent_spawn_id:"other",origin:{conversation_id:"captain-conv"}} as never})}]};
  expect(selectedAsyncRelationship(model,selected,tree)).toMatchObject({rowId:kind+":exact",ownerTreeItemId:"teammate",ownerLabel:"Dispatcher",ownerAncestors:["teammates"],kind:"launched"});
 });
 it("uses Captain and Nimbling conversation identity, ignoring who stopped or executes it",()=>{
  for(const [caller,id]of[["captain-conv","captain"],["nimbling-conv","nimbling"]]) expect(selectedAsyncRelationship({rows:[row("shell",caller!)]},{kind:"shell",operationId:"exact"},tree)?.ownerTreeItemId).toBe(id);
 });
 it("keeps unknown owner text but never substitutes another task, executor or matching label",()=>{
  const model={rows:[row("spawn","missing",true)]}; expect(selectedAsyncRelationship(model,{kind:"spawn",operationId:"exact"},tree)).toMatchObject({ownerLabel:"Caller",ownerTreeItemId:undefined});
  expect(selectedAsyncRelationship(model,{kind:"spawn",operationId:"other"},tree)).toBeUndefined();
  expect(selectedAsyncRelationship(model,undefined,tree)).toBeUndefined();
  expect(selectedAsyncRelationship(model,{kind:"shell",operationId:"exact"},tree)).toBeUndefined();
 });
 it("drops invisible or nonfinite endpoints",()=>{
  const target={rowId:"work",label:"Work",kind:"launched" as const,x:30,y:200,visible:true};
  expect(layoutBackgroundLinks({owner:{x:20,y:30,visible:true},targets:[target],width:240,height:700})?.targets).toHaveLength(1);
  for(const owner of [undefined,{x:20,y:30,visible:false},{x:NaN,y:30,visible:true}]) expect(layoutBackgroundLinks({owner,targets:[target],width:240,height:700})).toBeUndefined();
 });
 it("preserves caller text while no endpoint can be drawn",()=>{
  const html=renderToStaticMarkup(<BackgroundLinksDrawing ownerLabel="Missing caller" taskLabel="Historical task"/>);
  expect(html).toContain("Historical task was launched by Missing caller");expect(html).not.toContain("<svg");
 });
 it("rejects invalid canvas dimensions and invisible task endpoints",()=>{
  const owner={x:20,y:30,visible:true},target={rowId:"work",label:"Work",kind:"launched" as const,x:30,y:200,visible:true};
  expect(layoutBackgroundLinks({owner,targets:[target],width:NaN,height:700})).toBeUndefined();
  expect(layoutBackgroundLinks({owner,targets:[target],width:240,height:Infinity})).toBeUndefined();
  expect(layoutBackgroundLinks({owner,targets:[{...target,visible:false}],width:240,height:700})).toBeUndefined();
 });
 it("describes one task launched by its actual caller and draws dashed ownership",()=>{
  const html=renderToStaticMarkup(<BackgroundLinksDrawing ownerLabel="Dispatcher" layout={{owner:{x:20,y:30},width:240,height:700,targets:[{rowId:"work",label:"Exact task",kind:"launched",x:30,y:200}]}}/>);
  expect(html.match(/<path /g)).toHaveLength(1);
  expect(html).toContain("Exact task was launched by Dispatcher");expect(html).toContain('stroke-dasharray="3 3"');expect(html).toContain('data-background-link="work"');
 });
});
