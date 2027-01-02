import { ConversationInputError } from "../../core";
import type { IncomingMessage } from "node:http";
import { discardUnpinnedImage, createInputFileUploadManager, InputFileUploadError, INPUT_UPLOAD_LIMITS, type InputFileInit, type InputUploadOwner } from "../../storage";
import { jsonResponse } from "./jsonResponse";
import { readNodeRequestBytes } from "./server";
import type { AppHttpJsonResponse } from "./types";
import { parseAppHttpRouteRequest } from "./routeUtils";
import { routeMethodNotAllowedResponse } from "./errorResponses";
import { APP_SERVER_HTTP_BINARY_ROUTE_CATALOG, matchAppServerHttpRouteCatalog } from "./publicRouteCatalog";

export async function inputUploadRoute(request: IncomingMessage, sessionId: string, owner: () => InputUploadOwner): Promise<AppHttpJsonResponse> {
	const route = parseAppHttpRouteRequest({ method: request.method ?? "GET", path: request.url ?? "/" });
	const [match] = matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_BINARY_ROUTE_CATALOG, route.segments);
	if (!match || (route.segments[2] !== "input-uploads" && match.descriptor.route !== "input_image_discard") || route.segments[1] !== sessionId)
		return jsonResponse(404, { status: "not_found", session_id: route.segments[1] });
	if (!match.descriptor.methods.some(method => method === route.method)) return routeMethodNotAllowedResponse(match.descriptor, route);
	const read = route.method === "HEAD" || route.method === "GET";
	if (!read) {
		const csrf = crossOriginMutationError(request);
		if (csrf) return csrf;
	}
	const invalid = () => jsonResponse(400, { status: "invalid_request", code: "input_upload_invalid" });
	const digest = read && route.query.size === 1 && route.query.get("digest") === "1";
	if (route.query.size && !digest) return invalid();
	const id = route.segments[3];
	try {
		const db = owner();
		if (("session" in db ? db.session : db).session_id !== sessionId) return jsonResponse(404, { status: "not_found", session_id: sessionId });
		if (match.descriptor.route === "input_image_discard") {
			const removed = discardUnpinnedImage(db, id);
			if (removed === undefined) throw new InputFileUploadError(404, "input_upload_not_found");
			if (!removed) throw new InputFileUploadError(409, "input_upload_in_use");
			return jsonResponse(200, { status: "cancelled" });
		}
		const manager = createInputFileUploadManager(db);
		if (!id) {
			const raw = await readNodeRequestBytes(request, 4096);
			if (!Buffer.isBuffer(raw)) return raw;
			let input: InputFileInit;
			try { input = JSON.parse(raw.toString("utf8")); } catch { return invalid(); }
			const scope = header(request,"x-input-scope");
			if (scope && scope !== manager.workspace) return jsonResponse(409,{status:"error",code:"input_upload_scope_changed"});
			const state = manager.init(input);
			return jsonResponse(201, { status: "ok", session_id: sessionId, workspace:manager.workspace, ...state });
		}
		if (route.method === "POST")
			return jsonResponse(200, { status: "staged", session_id: sessionId, ...await manager.complete(id) });
		if (route.method === "DELETE") {
			await manager.cancel(id);
			return jsonResponse(200, { status: "cancelled" });
		}
		const offset = request.headers["upload-offset"];
		if (route.method === "PATCH" && (typeof offset !== "string" || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset)))) return invalid();
		const bytes = route.method === "PATCH" ? await readNodeRequestBytes(request, INPUT_UPLOAD_LIMITS.chunkBytes) : undefined;
		if (bytes && !Buffer.isBuffer(bytes)) return bytes;
		const state = bytes ? await manager.patch(id, Number(offset), bytes) : digest ? await manager.digest(id) : manager.head(id);
		return jsonResponse(200, { status: "ok", ...state }, {
			"upload-offset": String(state.offset), "upload-length": String(state.size_bytes),
			...("digest" in state ? { "upload-digest": String(state.digest) } : {}),
			"upload-state": state.state, "cache-control": "no-store",
		});
	} catch (error) {
		if (!(error instanceof InputFileUploadError)) throw error;
		return jsonResponse(error.status, { status: "error", code: error.code, ...(error.slotsFull ? { reason: "active_slots" } : {}), offset: error.offset },
			error.offset === undefined ? {} : { "upload-offset": String(error.offset) });
	}
}

export function crossOriginMutationError(request: IncomingMessage): AppHttpJsonResponse | undefined {
	const origin = header(request, "origin")?.toLowerCase();
	const host = header(request, "host")?.toLowerCase();
	if (origin !== undefined && (!host || (origin !== `http://${host}` && origin !== `https://${host}`))) {
		return jsonResponse(403, {
			status: "forbidden",
			code: "cross_origin_forbidden",
			message: "Cross-origin workspace mutations are not permitted.",
		});
	}
	if (header(request, "sec-fetch-site")?.toLowerCase() === "cross-site") {
		return jsonResponse(403, {
			status: "forbidden",
			code: "cross_origin_forbidden",
			message: "Cross-origin workspace mutations are not permitted.",
		});
	}
	return undefined;
}
function header(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return typeof value === "string" ? value : undefined;
}

export function imageUploadError({ code, message }: ConversationInputError) {
	if (code === "upload_cancelled") return jsonResponse(409, { status: "error", code });
	const status = code === "INPUT_IMAGE_TOO_LARGE" ? 413 : code === "INPUT_UPLOAD_CAPACITY" ? 429 : 400;
	return jsonResponse(status, { status: "invalid_request", code, message });
}

export function decodeInputFilename(value?: string) {
	try { return value ? decodeURIComponent(value) : undefined; }
	catch { throw new ConversationInputError("input_invalid", "Invalid X-Input-Filename encoding."); }
}
