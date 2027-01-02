import type { IncomingMessage } from "node:http";
import { SettingsServiceError, type SettingsService } from "../settings/settingsService";
import type { SetupService } from "../setup/setupService";
import { handleSetupRoute } from "./setupRoutes";
import { jsonResponse } from "./jsonResponse";
import type { AppHttpJsonResponse } from "./types";

const MAX_SETTINGS_BODY_BYTES = 64 * 1024;

/** This host-level route does not resolve or open a Session. */
export async function handleSettingsRoute(
	service: SettingsService | undefined,
	request: Pick<IncomingMessage, "method" | "headers"> &
		AsyncIterable<Uint8Array | string>,
	segments: readonly string[],
	setupService?: SetupService,
): Promise<AppHttpJsonResponse> {
	if (segments[1] === "setup") {
		return handleSetupRoute(setupService, request, segments);
	}
	if (!service)
		return jsonResponse(404, {
			status: "error",
			message: "Settings are unavailable on this host.",
		});
	const method = request.method ?? "GET";
	if (segments.length === 1 && method === "GET") {
		try {
			return jsonResponse(200, await service.read());
		} catch {
			return jsonResponse(400, {
				status: "error",
				message: "Settings could not be read.",
			});
		}
	}
	const isReconnect = segments.length === 3 && segments[1] === "mcp" && segments[2] === "reconnect";
	const isRefreshProviders = segments.length === 3 && segments[1] === "providers" && segments[2] === "refresh";
	if (!isReconnect && !isRefreshProviders && (
		segments.length !== 2 ||
		!["global", "project", "apply"].includes(segments[1] ?? "")
	))
		return jsonResponse(404, {
			status: "error",
			message: "Settings route not found.",
		});
	const isApply = segments[1] === "apply";
	if (method !== (isApply || isReconnect || isRefreshProviders ? "POST" : "PUT"))
		return jsonResponse(405, {
			status: "error",
			message: isRefreshProviders
				? "Refreshing providers requires POST."
				: isApply || isReconnect
					? "Applying settings or reconnecting MCP requires POST."
					: "Settings changes require PUT.",
		});
	const origin = singleHeader(request.headers.origin);
	const host = singleHeader(request.headers.host);
	const contentType = singleHeader(request.headers["content-type"]);
	if (contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json")
		return jsonResponse(400, {
			status: "error",
			message: "Settings changes require application/json.",
		});
	if (origin && !sameOrigin(origin, host))
		return jsonResponse(400, {
			status: "error",
			message: "Settings changes require the same origin.",
		});
	if (singleHeader(request.headers["sec-fetch-site"]) === "cross-site")
		return jsonResponse(400, {
			status: "error",
			message: "Settings changes require the same origin.",
		});
	try {
		const declared = Number(singleHeader(request.headers["content-length"]));
		if (declared > MAX_SETTINGS_BODY_BYTES)
			throw new SettingsServiceError(400, "Settings request is too large.");
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of request) {
			const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			size += bytes.byteLength;
			if (size > MAX_SETTINGS_BODY_BYTES)
				throw new SettingsServiceError(400, "Settings request is too large.");
			chunks.push(bytes);
		}
		let body: unknown;
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			throw new SettingsServiceError(400, "Settings request must contain valid JSON.");
		}
		return jsonResponse(
			200,
			await (isReconnect
				? service.reconnectMcp ? service.reconnectMcp(body) : Promise.reject(new SettingsServiceError(400, "MCP reconnect is unavailable on this host."))
				: isRefreshProviders
				? service.refreshProviders ? service.refreshProviders(body) : service.read()
				: isApply
				? service.apply(body)
				: service.save(segments[1] === "global" ? "global" : "project", body)),
		);
	} catch (error) {
		return jsonResponse(
			error instanceof SettingsServiceError ? error.statusCode : 400,
			{
				status: "error",
				message:
					error instanceof SettingsServiceError
						? error.message
						: "Settings could not be saved.",
			},
		);
	}
}

function sameOrigin(origin: string, host: string | undefined): boolean {
	try {
		const url = new URL(origin);
		return (
			["http:", "https:"].includes(url.protocol) &&
			url.host === host &&
			url.origin === origin
		);
	} catch {
		return false;
	}
}
function singleHeader(value: string | string[] | undefined) {
	return Array.isArray(value) ? undefined : value;
}
