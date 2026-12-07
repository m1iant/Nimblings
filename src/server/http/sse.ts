import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	type ServerPushLiveRouteParams,
	type ServerPushSubscription,
	type ShellLiveOutputAttachRouteParams,
	openSessionLiveRoute,
	openShellLiveOutputRoute,
	serializeServerPushSseFrame,
} from "../live";
import type { ShellLiveOutputSnapshotReadDTO } from "../operations/operationRouteContracts";
import { jsonResponse } from "./jsonResponse";
import type { AppHttpJsonResponse, AppHttpResponseHeaders } from "./types";

export type SessionLiveSseRouteParams = Omit<
	ServerPushLiveRouteParams,
	"afterServerMessageId"
> & {
	afterServerMessageId?: string;
	lastEventId?: string;
};

export type SseStringFrameStream = AsyncIterableIterator<string> & {
	close(): void;
};

export type SessionLiveSseStreamResponse = {
	statusCode: 200;
	headers: AppHttpResponseHeaders;
	body: SseStringFrameStream;
};

export type SessionLiveSseJsonResponse = AppHttpJsonResponse & {
	statusCode: 404 | 503;
};

export type SessionLiveSseRouteResponse =
	| SessionLiveSseStreamResponse
	| SessionLiveSseJsonResponse;

export type ShellLiveOutputSseRouteParams = Omit<
	ShellLiveOutputAttachRouteParams,
	"afterServerMessageId"
> & {
	afterServerMessageId?: string;
	lastEventId?: string;
};

export type ShellLiveOutputSseSnapshotPayload = {
	status: "ok";
	session_id: string;
	operation_id: string;
	snapshot: Extract<ShellLiveOutputSnapshotReadDTO, { status: "ok" }>;
};

export type ShellLiveOutputSseStreamResponse = {
	statusCode: 200;
	headers: AppHttpResponseHeaders;
	body: SseStringFrameStream;
};

export type ShellLiveOutputSseJsonResponse = AppHttpJsonResponse & {
	statusCode: 200 | 404 | 503;
};

export type ShellLiveOutputSseRouteResponse =
	| ShellLiveOutputSseStreamResponse
	| ShellLiveOutputSseJsonResponse;

export const SESSION_LIVE_SSE_HEADERS: AppHttpResponseHeaders = {
	"content-type": "text/event-stream; charset=utf-8",
	"cache-control": "no-cache, no-transform",
	connection: "keep-alive",
	"x-accel-buffering": "no",
};

export const SESSION_LIVE_CONNECTED_SSE_FRAME = ": nimblings-live\n\n";

export const JSON_RESPONSE_HEADERS: AppHttpResponseHeaders = {
	"cache-control": "no-store",
};

export function getSessionLiveSseRoute(
	context: AppServerContext,
	params: SessionLiveSseRouteParams,
): SessionLiveSseRouteResponse {
	const route = openSessionLiveRoute(context, {
		sessionId: params.sessionId,
		afterServerMessageId: params.afterServerMessageId ?? params.lastEventId,
		queueLimit: params.queueLimit,
		contentDeltaMaxBufferedChars: params.contentDeltaMaxBufferedChars,
	});

	if (route.http_status === 404) {
		return jsonResponse(
			404,
			route.body,
			JSON_RESPONSE_HEADERS,
		) as SessionLiveSseJsonResponse;
	}
	if (route.http_status === 503) {
		return jsonResponse(
			503,
			route.body,
			JSON_RESPONSE_HEADERS,
		) as SessionLiveSseJsonResponse;
	}

	return {
		statusCode: 200,
		headers: SESSION_LIVE_SSE_HEADERS,
		body: new ServerPushSseFrameStream(route.body.stream),
	};
}

export async function getShellLiveOutputSseRoute(
	context: AppServerContext,
	params: ShellLiveOutputSseRouteParams,
): Promise<ShellLiveOutputSseRouteResponse> {
	const route = await openShellLiveOutputRoute(context, {
		sessionId: params.sessionId,
		operationId: params.operationId,
		afterServerMessageId: params.afterServerMessageId ?? params.lastEventId,
		queueLimit: params.queueLimit,
		contentDeltaMaxBufferedChars: params.contentDeltaMaxBufferedChars,
	});

	if (route.body.status !== "ok") {
		return jsonResponse(
			route.http_status,
			route.body,
			JSON_RESPONSE_HEADERS,
		) as ShellLiveOutputSseJsonResponse;
	}

	return {
		statusCode: 200,
		headers: SESSION_LIVE_SSE_HEADERS,
		body: new ShellLiveOutputSseFrameStream({
			snapshot: {
				status: "ok",
				session_id: route.body.session_id,
				operation_id: route.body.operation_id,
				snapshot: route.body.snapshot,
			},
			source: route.body.stream,
		}),
	};
}

export function serializeShellLiveOutputSnapshotSseFrame(
	payload: ShellLiveOutputSseSnapshotPayload,
): string {
	return [
		"event: shell_snapshot",
		`data: ${JSON.stringify(payload)}`,
		"",
		"",
	].join("\n");
}

class ServerPushSseFrameStream implements SseStringFrameStream {
	private connectedSent = false;

	constructor(private readonly source: ServerPushSubscription) {}

	[Symbol.asyncIterator](): AsyncIterableIterator<string> {
		return this;
	}

	async next(): Promise<IteratorResult<string>> {
		if (!this.connectedSent) {
			this.connectedSent = true;
			return { done: false, value: SESSION_LIVE_CONNECTED_SSE_FRAME };
		}
		const result = await this.source.next();
		if (result.done) return { done: true, value: undefined as never };
		return {
			done: false,
			value: serializeServerPushSseFrame(result.value),
		};
	}

	async return(): Promise<IteratorResult<string>> {
		this.close();
		return { done: true, value: undefined as never };
	}

	close(): void {
		this.source.close();
	}
}

class ShellLiveOutputSseFrameStream implements SseStringFrameStream {
	private snapshotSent = false;

	constructor(
		private readonly input: {
			snapshot: ShellLiveOutputSseSnapshotPayload;
			source: ServerPushSubscription;
		},
	) {}

	[Symbol.asyncIterator](): AsyncIterableIterator<string> {
		return this;
	}

	async next(): Promise<IteratorResult<string>> {
		if (!this.snapshotSent) {
			this.snapshotSent = true;
			return {
				done: false,
				value: serializeShellLiveOutputSnapshotSseFrame(this.input.snapshot),
			};
		}
		const result = await this.input.source.next();
		if (result.done) return { done: true, value: undefined as never };
		return {
			done: false,
			value: serializeServerPushSseFrame(result.value),
		};
	}

	async return(): Promise<IteratorResult<string>> {
		this.close();
		return { done: true, value: undefined as never };
	}

	close(): void {
		this.input.source.close();
	}
}
