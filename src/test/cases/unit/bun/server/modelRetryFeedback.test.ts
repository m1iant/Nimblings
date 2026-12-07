import { describe, expect, it } from "vitest";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { generateDurableModelWithRetry, type AdapterStreamInput, type ModelRequest, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { applyQueuedCommand, createStorageModelCallPersistence, ensureCaptainActorConversation, startTurn, submitCommand, terminalizeTurn } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Conversation retry feedback uses current durable Turn facts",()=>{
	it.each([false,true])("shows one current episode and clears it after success or terminal cancellation (%s)",async stop=>{
		const db=await openTempSessionDb("feedback"); ensureCaptainActorConversation(db);
		const admitted=submitCommand(db,{client_command_id:"feedback_send",command_type:"captain.send_message",conversation_id:"conversation_captain",input:{text:"Retain this task"}});
		if(admitted.kind!=="accepted") throw new Error("Input not admitted");
		const command=applyQueuedCommand(db,admitted.command.command_id);
		const turnId=command.applied_turn_id;
		if(!turnId)throw new Error("Turn missing");
		startTurn(db,turnId);
		const context={db,sessionId:db.session.session_id,projectRoot:db.session.project_root} as AppServerContext;
		const request:ModelRequest={model:{provider_id:"fake",model_id:"deterministic"},input:[{kind:"instruction",role_hint:"user",layer:"node_tasks",priority:1,text:"Retain this task"}],provenance:{session_id:"feedback",actor_id:"actor_captain",conversation_id:"conversation_captain",turn_id:turnId}};
		let calls=0;
		const adapter=new class extends FakeProviderAdapter {
			override async *stream(ignoredInput:AdapterStreamInput):AsyncIterable<ModelStreamEvent>{
				calls++;
				if(calls<3)yield{kind:"failed",error:{code:"provider_unavailable",message:"Offline",retryable:true}};
				else yield{kind:"completed",response:{status:"completed",assistant_text:"Recovered"}};
			}
		}();
		const feedback=async()=>{
			const page=await readConversationPage(context,"conversation_captain");
			if(page?.status!=="ok")throw new Error("Conversation page unavailable");
			return page.recent_turns.find(turn=>turn.turn_id===turnId)?.model_retry;
		};
		const snapshots:unknown[]=[];
		let clock=Date.parse("2026-09-23T00:00:00.000Z");
		await generateDurableModelWithRetry({request,adapter,persistence:createStorageModelCallPersistence({db}),retry:{now:()=>clock,sleep:async({delay_ms: delayMs})=>{
			const current=await feedback(); snapshots.push(current);
			expect(current).toMatchObject({phase:"waiting",attempts_started:calls,first_failed_at:"2026-09-23T00:00:00.000Z"});
			if(stop&&calls===1){
				terminalizeTurn(db,{turn_id:turnId,status:"cancelled"});
				expect(await feedback()).toBeUndefined();
				throw new Error("Stopped fixture boundary");
			}
			clock+=delayMs;
		}}}).catch(error=>{if(!stop || !(error instanceof Error) || error.message!=="Stopped fixture boundary")throw error;});
		expect(snapshots).toHaveLength(stop?1:2);
		expect(await feedback()).toBeUndefined();
		if(stop){
			const response=await handleAppServerHttpMutationRequest(context,{method:"POST",path:`/sessions/feedback/conversations/conversation_captain/turns/${turnId}/retry-connection`,body:JSON.stringify({reason:"manual"})});
			expect(JSON.parse(response.body)).toEqual({status:"ok",woken:false});
		}
	});
});
