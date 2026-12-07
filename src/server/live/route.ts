import { type ServerPush, serverPushSchema } from "../../core";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { ServerPushSubscription } from "./serverPushBus";

export type ServerPushLiveRouteParams = {
	sessionId: string;
	afterServerMessageId?: string;
	queueLimit?: number;
	contentDeltaMaxBufferedChars?: number;
};

export type ServerPushLiveRouteResponse =
	| {
			http_status: 200;
			body: {
				status: "ok";
				session_id: string;
				stream: ServerPushSubscription;
			};
	  }
	| {
			http_status: 404;
			body: {
				status: "not_found";
				session_id: string;
			};
	  }
	| {
			http_status: 503;
			body: {
				status: "unavailable";
				session_id: string;
				code: "server_push_bus_unavailable";
				message: string;
			};
	  };

export function openSessionLiveRoute(
	context: AppServerContext,
	params: ServerPushLiveRouteParams,
): ServerPushLiveRouteResponse {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}
	if (!context.serverPushBus) {
		return {
			http_status: 503,
			body: {
				status: "unavailable",
				session_id: context.sessionId,
				code: "server_push_bus_unavailable",
				message: "ServerPush live delivery is not configured.",
			},
		};
	}
	return {
		http_status: 200,
		body: {
			status: "ok",
			session_id: context.sessionId,
			stream: context.serverPushBus.subscribe({
				heartbeat: true,
				sessionId: context.sessionId,
				afterServerMessageId: params.afterServerMessageId,
				queueLimit: params.queueLimit,
				contentDeltaMaxBufferedChars: params.contentDeltaMaxBufferedChars,
			}),
		},
	};
}

export function serializeServerPushSseFrame(push: ServerPush): string {
	const parsed = serverPushSchema.parse(push);
	return [
		// Preserve the browser Last-Event-ID across transport-only heartbeats.
		...(parsed.kind === "heartbeat" ? [] : [`id: ${parsed.server_message_id}`]),
		`event: ${parsed.kind}`,
		`data: ${JSON.stringify(parsed)}`,
		"",
		"",
	].join("\n");
}
