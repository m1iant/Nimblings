import { type AppServerContext } from "../bootstrap/contextTypes";
import { type AppServerHttpMutationRouteFacades } from "./mutationRouter";
import { type AppServerHttpRouteDescriptor, type AppServerHttpRouteParams } from "./publicRouteCatalog";
import { type ParsedAppHttpRouteRequest } from "./routeUtils";
import { jsonResponseFromRoute, parseJsonCommandBody } from "./jsonResponse";
import { type AppHttpJsonResponse, type AppHttpRequestBody, type JsonCommandBody, type RouteFacadeResponse } from "./types";

export type MutationRequest = Omit<ParsedAppHttpRouteRequest, "segments"> & {
	body?: AppHttpRequestBody;
	facades?: AppServerHttpMutationRouteFacades;
};
export type MutationHandler<P> = (context: AppServerContext, params: P, request: MutationRequest) => AppHttpJsonResponse | Promise<AppHttpJsonResponse>;
export type MutationHandlers<C extends readonly AppServerHttpRouteDescriptor[]> = {
	[D in C[number] as D["route"]]: MutationHandler<AppServerHttpRouteParams<D>>;
};

/** Shared command envelope: Session ownership precedes JSON validation. */
export function jsonCommandMutation<P extends Record<string, string>>(
	command: (context: AppServerContext, params: P, body: JsonCommandBody, request: MutationRequest) => RouteFacadeResponse<unknown> | Promise<RouteFacadeResponse<unknown>>,
	options: { hostedSession?: boolean; notFoundIds?: Record<string, keyof P> } = {},
): MutationHandler<P> {
	return async (context, params, request) => {
		if (options.hostedSession !== false && params.sessionId !== context.sessionId) {
			return jsonResponseFromRoute({
				http_status: 404, body: {
					status: "not_found", session_id: params.sessionId,
					...Object.fromEntries(Object.entries(options.notFoundIds ?? {}).map(([field, key]) => [field, params[key]])),
				}
			});
		}
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await command(context, params, body.body, request));
	};
}
