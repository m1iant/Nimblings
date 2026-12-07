import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpModelProviderAdapter, generateAuxiliaryModelResponse, createModelCancellationController, type ModelProviderFetch, type ModelRequest } from "../../../../../model";

const roots:string[] = [];
afterEach(() => {
	vi.useRealTimers();
	if (roots.length) roots.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
});
function fixture(fetch:ModelProviderFetch) {
	const root=mkdtempSync(join(tmpdir(),"nimblings-auth-reconnect-")); roots.push(root);
	const path=join(root,"auth.json");
	const initial=JSON.stringify({auth_mode:"chatgpt",tokens:{access_token:`e30.${Buffer.from(JSON.stringify({exp:1})).toString("base64url")}.signature`,refresh_token:"synthetic-refresh",account_id:"synthetic-account"}});
	writeFileSync(path,initial);
	const adapter=new HttpModelProviderAdapter({provider_id:"openai",liveProviderCalls:true,authSource:{type:"codex_chatgpt",codex_home:root},fetch,requestTimeoutMs:100});
	const cancellation=createModelCancellationController();
	const request:ModelRequest={model:{provider_id:"openai",model_id:"gpt-6-astra"},input:[{kind:"instruction",role_hint:"user",layer:"node_tasks",priority:1,text:"Hello"}],provenance:{session_id:"auth_test"}};
	return {path,initial,cancellation,run:()=>generateAuxiliaryModelResponse([adapter], {request,cancellation})};
}
async function microtasks() { for(let index=0;index<20;index++) await Promise.resolve(); }

describe("Codex login refresh shares the model request lifetime",()=>{
	it.each(["headers","body"] as const)("Stop aborts stalled refresh %s and never rewrites the login",async stage=>{
		let signal:AbortSignal | undefined; const cancel=vi.fn();
		const test=fixture(async (ignoredUrl,init)=>{
			signal=init?.signal ?? undefined;
			if(stage==="headers") return new Promise<Response>(()=>{});
			return new Response(new ReadableStream({cancel}),{status:200});
		});
		const pending=test.run(); await microtasks();
		expect(signal).toBeInstanceOf(AbortSignal);
		test.cancellation.abort("cancelled");
		expect(await pending).toMatchObject({status:"cancelled",error:{code:"cancelled",retryable:false}});
		expect(signal?.aborted).toBe(true);
		if(stage==="body") expect(cancel).toHaveBeenCalledOnce();
		expect(readFileSync(test.path,"utf8")).toBe(test.initial);
	});
	it.each(["headers","body"] as const)("configured idle deadline covers refresh %s",async stage=>{
		vi.useFakeTimers();
		const test=fixture(async ()=>stage==="headers" ? new Promise<Response>(()=>{}) : new Response(new ReadableStream(),{status:200}));
		const pending=test.run(); await microtasks(); await vi.advanceTimersByTimeAsync(101);
		expect(await pending).toMatchObject({status:"failed",error:{code:"provider_timeout",retryable:true}});
		expect(readFileSync(test.path,"utf8")).toBe(test.initial);
		expect(vi.getTimerCount()).toBe(0);
	});
	it.each([[401,"provider_auth_failed",false],[429,"provider_rate_limited",true],[503,"provider_unavailable",true]] as const)("refresh HTTP %i keeps its retry classification",async(status,code,retryable)=>{
		const test=fixture(async()=>new Response("secret response omitted",{status,headers:{"retry-after":"600"}}));
		const response=await test.run();
		expect(response).toMatchObject({status:"failed",error:{code,retryable,provider_status:status,retry_after_ms:600000}});
		expect(JSON.stringify(response)).not.toContain("secret response");
		expect(readFileSync(test.path,"utf8")).toBe(test.initial);
	});
	it("transient refresh fetch failure remains retryable; malformed JSON is permanent",async()=>{
		const network=fixture(async()=>{throw new TypeError("fetch failed");});
		expect(await network.run()).toMatchObject({status:"failed",error:{code:"provider_unavailable",retryable:true}});
		const malformed=fixture(async()=>new Response("{invalid",{status:200}));
		expect(await malformed.run()).toMatchObject({status:"failed",error:{code:"provider_stream_protocol_error",retryable:false}});
		expect(readFileSync(malformed.path,"utf8")).toBe(malformed.initial);
	});
	it("successful refresh persists credentials and proceeds to the actual model request",async()=>{
		let calls=0;
		const test=fixture(async(url)=>{
			calls++;
			if(String(url).includes("oauth/token")) return Response.json({access_token:"synthetic-new-access",refresh_token:"synthetic-new-refresh"});
			return new Response('data: {"type":"response.completed","response":{"id":"response_auth","status":"completed"}}\n\n',{status:200});
		});
		expect(await test.run()).toMatchObject({status:"completed"});
		expect(calls).toBe(2);
		expect(JSON.parse(readFileSync(test.path,"utf8")).tokens.access_token).toBe("synthetic-new-access");
	});
});
