import { describe, expect, it } from "vitest";

import {
	jsonResponseFromRoute,
	parseJsonCommandBody,
} from "../../../../../server/http/jsonResponse";

describe("server HTTP JSON response adapter", () => {
	it("wraps framework-free route facade envelopes as JSON HTTP responses", () => {
		const response = jsonResponseFromRoute({
			http_status: 202,
			body: {
				status: "accepted",
				command_id: "command_run_1",
				read_model_hint: {
					kind: "flow_run_page",
					session_id: "session_http",
					flow_run_id: "flow_run_1",
				},
			},
		});

		expect(response).toEqual({
			statusCode: 202,
			headers: {
				"content-type": "application/json",
			},
			body: JSON.stringify({
				status: "accepted",
				command_id: "command_run_1",
				read_model_hint: {
					kind: "flow_run_page",
					session_id: "session_http",
					flow_run_id: "flow_run_1",
				},
			}),
		});
	});

	it("parses JSON command payloads from framework-neutral request bodies", () => {
		const request = {
			method: "POST",
			path: "/sessions/session_http/captain-turns",
			searchParams: {},
			headers: {
				"content-type": "application/json",
			},
			body: JSON.stringify({
				client_command_id: "client_command_1",
				payload: {
					message_text: "Create a graph preview.",
				},
			}),
		};

		expect(parseJsonCommandBody(request)).toEqual({
			status: "ok",
			body: {
				client_command_id: "client_command_1",
				payload: {
					message_text: "Create a graph preview.",
				},
			},
		});
	});

	it("parses JSON command payloads from byte bodies", () => {
		const bytes = new TextEncoder().encode(
			JSON.stringify({
				client_command_id: "client_command_bytes",
				payload: {},
			}),
		);

		expect(parseJsonCommandBody({ body: bytes })).toEqual({
			status: "ok",
			body: {
				client_command_id: "client_command_bytes",
				payload: {},
			},
		});
	});

	it("returns a deterministic malformed-json response", () => {
		const body = {
			status: "invalid_request",
			code: "malformed_json",
			message: "Request body must be valid JSON.",
		};

		expect(parseJsonCommandBody({ body: "{not json" })).toEqual({
			status: "invalid_request",
			body,
			response: {
				statusCode: 400,
				headers: {
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			},
		});
	});

	it("rejects non-object JSON and non-command envelope bodies at the adapter boundary", () => {
		expect(parseJsonCommandBody({ body: "[]" })).toMatchObject({
			status: "invalid_request",
			body: {
				status: "invalid_request",
				code: "invalid_json_body",
				message: "JSON request body must be an object.",
			},
			response: {
				statusCode: 400,
				headers: {
					"content-type": "application/json",
				},
			},
		});
		expect(
			parseJsonCommandBody({ body: '{"client_command_id":"client_1"}' }),
		).toMatchObject({
			status: "invalid_request",
			body: {
				status: "invalid_request",
				code: "invalid_command_envelope",
				message:
					"JSON command body requires a non-empty client_command_id string and payload object.",
			},
			response: {
				statusCode: 400,
				headers: {
					"content-type": "application/json",
				},
			},
		});
	});
});
