import type {
	AppHttpJsonInvalidRequestBody,
	AppHttpJsonInvalidRequestCode,
	AppHttpJsonResponse,
	AppHttpRequestBody,
	JsonCommandBody,
	ParseJsonCommandBodyResult,
	RouteFacadeResponse,
} from "./types";

const APP_HTTP_JSON_CONTENT_TYPE = "application/json" as const;

export function jsonResponse(
	statusCode: number,
	body: unknown,
	headers: Record<string, string> = {},
): AppHttpJsonResponse {
	return {
		statusCode,
		headers: {
			...headers,
			"content-type": APP_HTTP_JSON_CONTENT_TYPE,
		},
		body: serializeJsonBody(body),
	};
}

export function jsonResponseFromRoute<TBody>(
	response: RouteFacadeResponse<TBody>,
	headers?: Record<string, string>,
): AppHttpJsonResponse {
	return jsonResponse(response.http_status, response.body, headers);
}

export function parseJsonCommandBody(
	request: { body?: AppHttpRequestBody },
): ParseJsonCommandBodyResult {
	const text = requestBodyToText(request.body);
	if (text.trim().length === 0) {
		return invalidJsonCommandBody(
			"malformed_json",
			"Request body must be valid JSON.",
		);
	}

	let decoded: unknown;
	try {
		decoded = JSON.parse(text);
	} catch {
		return invalidJsonCommandBody(
			"malformed_json",
			"Request body must be valid JSON.",
		);
	}

	if (!isRecord(decoded)) {
		return invalidJsonCommandBody(
			"invalid_json_body",
			"JSON request body must be an object.",
		);
	}

	if (!isJsonCommandBody(decoded)) {
		return invalidJsonCommandBody(
			"invalid_command_envelope",
			"JSON command body requires a non-empty client_command_id string and payload object.",
		);
	}

	return {
		status: "ok",
		body: decoded,
	};
}

function invalidJsonCommandBody(
	code: AppHttpJsonInvalidRequestCode,
	message: string,
): Extract<ParseJsonCommandBodyResult, { status: "invalid_request" }> {
	const body: AppHttpJsonInvalidRequestBody = {
		status: "invalid_request",
		code,
		message,
	};
	return {
		status: "invalid_request",
		body,
		response: jsonResponse(400, body),
	};
}

function serializeJsonBody(body: unknown): string {
	const serialized = JSON.stringify(body);
	return serialized === undefined ? "null" : serialized;
}

function requestBodyToText(body: AppHttpRequestBody): string {
	if (body == null) return "";
	if (typeof body === "string") return body;
	return new TextDecoder().decode(body);
}

function isJsonCommandBody(
	value: Record<string, unknown>,
): value is JsonCommandBody {
	return (
		typeof value.client_command_id === "string" &&
		value.client_command_id.length > 0 &&
		isRecord(value.payload)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
