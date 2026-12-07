export type AppHttpRequestBody = string | Uint8Array | null | undefined;

export type AppHttpResponseHeaders = Record<string, string>;

export type AppHttpJsonResponse = {
	statusCode: number;
	headers: AppHttpResponseHeaders & {
		"content-type": "application/json";
	};
	body: string;
};

export type RouteFacadeResponse<TBody = unknown> = {
	http_status: number;
	body: TBody;
};

export type JsonCommandBody = {
	client_command_id: string;
	payload: Record<string, unknown>;
};

export type AppHttpJsonInvalidRequestCode =
	| "malformed_json"
	| "invalid_json_body"
	| "invalid_command_envelope";

export type AppHttpJsonInvalidRequestBody = {
	status: "invalid_request";
	code: AppHttpJsonInvalidRequestCode;
	message: string;
};

export type ParseJsonCommandBodyResult =
	| {
			status: "ok";
			body: JsonCommandBody;
	  }
	| {
			status: "invalid_request";
			body: AppHttpJsonInvalidRequestBody;
			response: AppHttpJsonResponse;
	  };
