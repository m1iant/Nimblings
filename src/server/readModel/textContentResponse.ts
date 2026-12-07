import { Buffer } from "node:buffer";
import type { AppServerContext } from "../bootstrap/contextTypes";

export function matchesContentSession(context: AppServerContext, sessionId: string): boolean {
	return sessionId === context.sessionId && sessionId === context.db.session.session_id;
}

export function textContentResponse(statusCode: 200 | 404, body: string) {
	return {
		status_code: statusCode,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"content-length": String(Buffer.byteLength(body, "utf8")),
			"cache-control": "private, no-store",
			"x-content-type-options": "nosniff",
		},
		body,
	};
}
