import { idSchema } from "../../core";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { jsonResponse, jsonResponseFromRoute } from "./jsonResponse";
import { APP_SERVER_HTTP_MODEL_RETRY_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { type AppHttpJsonResponse, type RouteFacadeResponse } from "./types";
import { type MutationHandlers } from "./mutationHandlers";
import { wakeModelRetries } from "../../model";
import { readSessionExecutionStateSync } from "../../storage";


export type RetryParams = {
	sessionId: string;
	conversationId: string;
	turnId: string;
};
export type RetryBody = { reason: "manual" | "online" };
export function postModelRetryWakeRoute(
	context: AppServerContext,
	{ sessionId, conversationId, turnId }: RetryParams,
	body: RetryBody,
): RouteFacadeResponse<unknown> {
	if (sessionId !== context.sessionId)
		return {
			http_status: 404,
			body: { status: "error", code: "session_not_found" },
		};
	const turn = context.db.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=? AND conversation_id=?")
		.get(turnId, conversationId) as { status: string } | undefined;
	if (!turn)
		return {
			http_status: 404,
			body: { status: "error", code: "turn_not_found" },
		};
	const allowed =
		![
			"completed",
			"failed",
			"cancelled",
			"interrupted",
			"paused",
			"pausing",
		].includes(turn.status) &&
		readSessionExecutionStateSync(context.db).status === "running";
	return {
		http_status: 200,
		body: {
			status: "ok",
			woken:
				allowed &&
				wakeModelRetries(
					{ session_id: sessionId, turn_id: turnId },
					body.reason,
				) > 0,
		},
	};
}


export type ModelRetryMutationFacade = (
	context: AppServerContext,
	params: RetryParams,
	body: RetryBody,
) => RouteFacadeResponse<unknown> | Promise<RouteFacadeResponse<unknown>>;

/** A wake is only a hint to an existing wait, never a new Turn/ModelCall admission. */

export const modelRetryMutationHandlers = {
	model_retry_wake: async (context, params, request) => {
		const { sessionId, conversationId, turnId } = params;
		if (sessionId !== context.sessionId)
			return jsonResponse(404, { status: "not_found", session_id: sessionId });
		let body: unknown;
		try {
			body = JSON.parse(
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
			typeof body !== "object" ||
			body === null ||
			Array.isArray(body) ||
			Object.keys(body).length !== 1 ||
			!("reason" in body) ||
			(body.reason !== "manual" && body.reason !== "online") ||
			!idSchema.safeParse(conversationId).success ||
			!idSchema.safeParse(turnId).success
		)
			return invalid();
		return jsonResponseFromRoute(
			await (request.facades?.modelRetry ?? postModelRetryWakeRoute)(
				context,
				{ sessionId, conversationId, turnId },
				{ reason: body.reason },
			),
		);
	},
} satisfies Pick<MutationHandlers<typeof APP_SERVER_HTTP_MODEL_RETRY_MUTATION_ROUTE_CATALOG>, "model_retry_wake">;

function invalid(): AppHttpJsonResponse {
	return jsonResponse(400, {
		status: "invalid_request",
		code: "model_retry_request_invalid",
		message: "An exact Turn and a manual or online wake reason are required.",
	});
}
