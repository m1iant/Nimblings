import { type AppServerContext } from "../bootstrap/contextTypes";
import { postCancelInputDeliveryRoute, type InputDeliveryParams } from "../conversations/inputDelivery";
import { jsonResponse, jsonResponseFromRoute } from "./jsonResponse";
import { APP_SERVER_HTTP_INPUT_DELIVERY_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { type AppHttpJsonResponse, type RouteFacadeResponse } from "./types";
import { type MutationHandlers } from "./mutationHandlers";

export type InputDeliveryMutationFacade = (
	context: AppServerContext,
	params: InputDeliveryParams,
	body: { conversation_id: string },
) => RouteFacadeResponse<unknown> | Promise<RouteFacadeResponse<unknown>>;


export const inputDeliveryMutationHandlers = {
	input_delivery_cancel: async (context, params, request) => {
		if (params.sessionId !== context.sessionId)
			return jsonResponse(404, {
				status: "not_found",
				session_id: params.sessionId,
			});
		let value: unknown;
		try {
			value = JSON.parse(
				typeof request.body === "string"
					? request.body
					: new TextDecoder().decode(request.body ?? undefined),
			);
		} catch {
			return jsonResponse(400, {
				status: "invalid_request",
				code: "malformed_json",
			});
		}
		if (
			request.query.size ||
			typeof value !== "object" ||
			value === null ||
			Array.isArray(value) ||
			Object.keys(value).length !== 1 ||
			!("conversation_id" in value) ||
			typeof value.conversation_id !== "string"
		)
			return invalid();
		return jsonResponseFromRoute(
			await (request.facades?.inputDelivery ?? postCancelInputDeliveryRoute)(
				context,
				{
					sessionId: params.sessionId,
					clientCommandId: params.clientCommandId,
					conversationId: value.conversation_id,
				},
				{ conversation_id: value.conversation_id },
			),
		);
	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_INPUT_DELIVERY_MUTATION_ROUTE_CATALOG>, "input_delivery_cancel">;

function invalid(): AppHttpJsonResponse {
	return jsonResponse(400, {
		status: "invalid_request",
		code: "input_delivery_request_invalid",
		message: "A conversation_id object and no query fields are required.",
	});
}
