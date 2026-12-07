import { jsonResponse } from "./jsonResponse";
import type { AppHttpJsonResponse } from "./types";

export type AppHttpRouteRequest = {
	method: string;
	path: string;
	query?:
		| URLSearchParams
		| string
		| Record<string, string | string[] | undefined>;
};

export type ParsedAppHttpRouteRequest = {
	method: string;
	path: string;
	segments: string[];
	query: URLSearchParams;
};

export function parseAppHttpRouteRequest(
	request: AppHttpRouteRequest,
): ParsedAppHttpRouteRequest {
	const url = new URL(request.path, "http://server.local");
	const path = normalizePath(url.pathname);
	const query = new URLSearchParams(url.search);
	for (const [key, value] of appHttpQueryEntries(request.query)) {
		query.delete(key);
		for (const item of value) query.append(key, item);
	}
	return {
		method: request.method.trim().toUpperCase(),
		path,
		segments: pathSegments(path),
		query,
	};
}

export function appHttpRouteNotFoundResponse(input: {
	scope: string;
	method: string;
	path: string;
}): AppHttpJsonResponse {
	return jsonResponse(404, {
		status: "not_found",
		code: "route_not_found",
		method: input.method,
		path: input.path,
		message: `No AppServer ${input.scope} route matches ${input.path}.`,
	});
}

export function appHttpMethodNotAllowedResponse(input: {
	scope: string;
	method: string;
	path: string;
	allowedMethods: readonly string[];
}): AppHttpJsonResponse {
	return jsonResponse(405, {
		status: "method_not_allowed",
		code: "method_not_allowed",
		method: input.method,
		path: input.path,
		allowed_methods: Array.from(input.allowedMethods),
		message: `Method ${input.method} is not supported by AppServer ${input.scope} route ${input.path}.`,
	});
}

function normalizePath(pathname: string): string {
	const normalized = pathname.length > 1 ? pathname.replace(/\/+$/g, "") : "/";
	return normalized.length === 0 ? "/" : normalized;
}

function pathSegments(path: string): string[] {
	return path
		.split("/")
		.filter(Boolean)
		.map((segment) => decodeURIComponent(segment));
}

function appHttpQueryEntries(
	query: AppHttpRouteRequest["query"],
): Array<[string, string[]]> {
	if (!query) return [];
	if (typeof query === "string") {
		return Array.from(new URLSearchParams(query)).map(([key, value]) => [
			key,
			[value],
		]);
	}
	if (query instanceof URLSearchParams) {
		return Array.from(query).map(([key, value]) => [key, [value]]);
	}
	return Object.entries(query).flatMap(([key, value]) => {
		if (value === undefined) return [];
		return [[key, Array.isArray(value) ? value : [value]]];
	});
}
