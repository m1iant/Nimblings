import { describe, expect, it } from "vitest";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { handleAppServerHttpReadRequest } from "../../../../../server/http/readRouter";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { applyQueuedCommand, createActorConversation, ensureCaptainActorConversation, submitCommand, submitConversationInputCommand } from "../../../../../storage";
import { cancelInputDelivery, readInputDeliverySync } from "../../../../../storage/commands/inputDelivery";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

async function fixture() {
	const db = await openTempSessionDb("delivery");
	ensureCaptainActorConversation(db);
	return {db,sessionId:db.session.session_id,projectRoot:db.session.project_root} as AppServerContext;
}
const conversationId = "conversation_captain";
function request(clientId:string) {
	return {client_command_id:clientId,command_type:"captain.send_message" as const,conversation_id:conversationId,input:{text:"Retained input"}};
}
function rows(context:AppServerContext, table:string) {
	return (context.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {n:number}).n;
}

describe("Unconfirmed conversation input delivery", () => {
	it("missing receipt has no side effects; original identity admits once after a lost response", async () => {
		const context = await fixture();
		const before = rows(context,"events");
		expect(readInputDeliverySync(context.db,conversationId,"lost").status).toBe("not_found");
		expect(rows(context,"events")).toBe(before);
		const accepted = submitCommand(context.db,request("lost"));
		expect(accepted.kind).toBe("accepted");
		expect(submitCommand(context.db,request("lost")).kind).toBe("idempotent");
		const receipt = await handleAppServerHttpReadRequest(context,{method:"GET",path:"/sessions/delivery/commands/by-client/lost?conversation_id=conversation_captain"});
		expect(receipt.statusCode).toBe(200);
		expect(JSON.parse(receipt.body)).toMatchObject({status:"found",command:{command_status:"queued",target:{conversation_id:conversationId}}});
		expect(rows(context,"commands")).toBe(1);
		expect(rows(context,"conversation_items")).toBe(1);
	});
	it("cancel before arrival durably fences the delayed POST even after reopen", async () => {
		const context = await fixture();
		const path = "/sessions/delivery/commands/by-client/delayed/cancel";
		const response = await handleAppServerHttpMutationRequest(context,{method:"POST",path,body:JSON.stringify({conversation_id:conversationId})});
		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({status:"cancelled",client_command_id:"delayed"});
		const events = rows(context,"events");
		expect(cancelInputDelivery(context.db,conversationId,"delayed").status).toBe("cancelled");
		expect(rows(context,"events")).toBe(events);
		context.db = await reopenTempSessionDb(context.db);
		expect(submitCommand(context.db,request("delayed"))).toMatchObject({kind:"rejected",code:"input_delivery_cancelled"});
		expect(rows(context,"commands")).toBe(0);
		expect(rows(context,"conversation_items")).toBe(0);
		expect(readInputDeliverySync(context.db,conversationId,"delayed").status).toBe("cancelled");
	});
	it("fence is checked before stale image content is prepared", async () => {
		const context = await fixture();
		cancelInputDelivery(context.db,conversationId,"image");
		const result = submitConversationInputCommand(context.db,request("image"),{parts:[{type:"text",text:"Retained input"},{type:"image",artifact_id:"missing_upload",upload_token:"expired_token"}]});
		expect(result).toMatchObject({kind:"rejected",code:"input_delivery_cancelled"});
		expect(rows(context,"commands")).toBe(0);
	});
	it("accepted queued input cancels in place; applied work remains the authoritative Turn", async () => {
		const context = await fixture();
		const first = submitCommand(context.db,request("queued"));
		if (first.kind !== "accepted") throw new Error("fixture not accepted");
		expect(cancelInputDelivery(context.db,conversationId,"queued")).toMatchObject({status:"cancelled",command_id:first.command.command_id});
		const second = submitCommand(context.db,request("applied"));
		if (second.kind !== "accepted") throw new Error("fixture not accepted");
		applyQueuedCommand(context.db,second.command.command_id);
		const response = await handleAppServerHttpMutationRequest(context,{method:"POST",path:"/sessions/delivery/commands/by-client/applied/cancel",body:JSON.stringify({conversation_id:conversationId})});
		expect(JSON.parse(response.body)).toMatchObject({status:"accepted",command:{command_status:"applied"}});
		expect(rows(context,"turns")).toBe(1);
	});
	it("rejects wrong conversation identities, duplicate query keys and malformed cancellation", async () => {
		const context = await fixture();
		expect(cancelInputDelivery(context.db,"absent","id").status).toBe("conversation_not_found");
		const read = await handleAppServerHttpReadRequest(context,{method:"GET",path:"/sessions/delivery/commands/by-client/id?conversation_id=conversation_captain&conversation_id=other"});
		expect(read.statusCode).toBe(400);
		const response = await handleAppServerHttpMutationRequest(context,{method:"POST",path:"/sessions/delivery/commands/by-client/id/cancel",body:JSON.stringify({conversation_id:conversationId,extra:true})});
		expect(response.statusCode).toBe(400);
		expect(rows(context,"commands")).toBe(0);
	});
	it("fences delayed POST /agent-messages (command_result: true) after cancel-before-arrival", async () => {
		const context = await fixture();
		context.agentRuntime = { drainReadyTurns: async () => undefined } as unknown as AppServerContext["agentRuntime"];
		const nimbling = createActorConversation(context.db, { actor_kind: "nimbling", parent_actor_id: "actor_captain" });
		const cancel = await handleAppServerHttpMutationRequest(context, {
			method: "POST",
			path: "/sessions/delivery/commands/by-client/delayed-agent/cancel",
			body: JSON.stringify({ conversation_id: nimbling.conversation_id }),
		});
		expect(cancel.statusCode).toBe(200);
		expect(JSON.parse(cancel.body)).toMatchObject({ status: "cancelled", client_command_id: "delayed-agent" });
		const delayed = await handleAppServerHttpMutationRequest(context, {
			method: "POST",
			path: `/sessions/delivery/conversations/${nimbling.conversation_id}/agent-messages`,
			body: JSON.stringify({
				client_command_id: "delayed-agent",
				payload: {
					input_content: { parts: [{ type: "text", text: "Late agent message" }] },
					command_result: true,
				},
			}),
		});
		expect(delayed.statusCode).toBe(409);
		expect(JSON.parse(delayed.body)).toMatchObject({ status: "failed", error: { code: "input_delivery_cancelled" } });
		expect(rows(context, "commands")).toBe(0);
		expect(rows(context, "conversation_items")).toBe(0);
	});
});
