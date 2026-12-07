import { idSchema } from "../../core";
import { cancelInputDelivery, readInputDeliverySync } from "../../storage";
import type { InputDeliveryState } from "../../storage";
import type { CommandDetailDTO } from "../runtime/commandRouteContracts";
import { readCommandDetail } from "../runtime/commandPages";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { RouteFacadeResponse } from "../http/types";

export type InputDeliveryReceiptDTO =
	| { status:"found" | "accepted"; command:CommandDetailDTO }
	| { status:"not_found" | "cancelled"; client_command_id:string; conversation_id:string; snapshot_event_seq:number; command_id?:string };

export type InputDeliveryParams = {sessionId:string; conversationId:string; clientCommandId:string};

export function getInputDeliveryRoute(context:AppServerContext, params:InputDeliveryParams): RouteFacadeResponse<unknown> {
	return deliveryRoute(context, params, false);
}
export function postCancelInputDeliveryRoute(context:AppServerContext, params:InputDeliveryParams): RouteFacadeResponse<unknown> {
	return deliveryRoute(context, params, true);
}
function deliveryRoute(context:AppServerContext, params:InputDeliveryParams, cancel:boolean): RouteFacadeResponse<unknown> {
	if (params.sessionId !== context.sessionId) return failure(404,"session_not_found","Session is not hosted by this context.");
	if (!idSchema.safeParse(params.conversationId).success || params.conversationId.length > 256 ||
		!params.clientCommandId.trim() || params.clientCommandId.length > 2048)
		return failure(400,"input_delivery_identity_invalid","Exact conversation and client command identities are required.");
	const state = cancel ? cancelInputDelivery(context.db,params.conversationId,params.clientCommandId)
		: context.db.transaction(tx => readInputDeliverySync(tx,params.conversationId,params.clientCommandId));
	return deliveryResponse(context,params,state,cancel);
}
function deliveryResponse(context:AppServerContext, params:InputDeliveryParams, state:InputDeliveryState, cancel:boolean): RouteFacadeResponse<unknown> {
	if (state.status === "conflict") return failure(409,"input_delivery_identity_conflict","This client command belongs to another input or conversation.");
	if (state.status === "conversation_not_found") return failure(404,"conversation_not_found","Conversation does not exist.");
	if (state.status === "found") {
		const command = readCommandDetail(context,state.command.command_id);
		if (command.status !== "ok") return failure(500,"input_delivery_receipt_unavailable","Accepted input receipt could not be read.");
		return {http_status:200,body:{status:cancel ? "accepted" : "found",command} satisfies InputDeliveryReceiptDTO};
	}
	return {http_status:200,body:{...state,client_command_id:params.clientCommandId,conversation_id:params.conversationId} satisfies InputDeliveryReceiptDTO};
}
function failure(httpStatus:number, code:string, message:string): RouteFacadeResponse<unknown> {
	return {http_status: httpStatus,body:{status:"error",code,message}};
}
