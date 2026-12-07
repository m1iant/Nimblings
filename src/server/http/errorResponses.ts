import { appHttpMethodNotAllowedResponse } from "./routeUtils";
import { jsonResponse } from "./jsonResponse";
import { type AppHttpJsonResponse } from "./types";
/** 405 written by the single-route Agent, Nimbling and Teammate handlers, which only take POST. */
export function postOnlyMethodNotAllowedResponse(): AppHttpJsonResponse {
	return jsonResponse(405, { status: "method_not_allowed", allowed_methods: ["POST"] });
}

/** 404 written by the single-route Agent, Nimbling and Teammate handlers when the Session is not this one. */
export function bareNotFoundResponse(): AppHttpJsonResponse {
	return jsonResponse(404, { status: "not_found" });
}

/** 405 with an Allow header, written by the workspace, input-delivery, model-retry and model-selection routes. */
export function methodNotAllowedWithAllowHeader(allow: string): AppHttpJsonResponse {
	return jsonResponse(
		405,
		{ status: "error", code: "method_not_allowed" },
		{ allow },
	);
}

export function routeMethodNotAllowedResponse(
	descriptor: import("./publicRouteCatalog").AppServerHttpRouteDescriptor,
	request: { method: string; path: string },
	allowedMethods: readonly string[] = descriptor.methods,
): AppHttpJsonResponse {
	const profile = descriptor.methodError;
	if (profile?.kind === "post_only") return postOnlyMethodNotAllowedResponse();
	if (profile?.kind === "allow") return methodNotAllowedWithAllowHeader(profile.allow);
	return appHttpMethodNotAllowedResponse({ scope: profile?.scope ?? "read", method: request.method, path: request.path, allowedMethods });
}
