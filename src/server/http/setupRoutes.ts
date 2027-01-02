import type { IncomingMessage } from "node:http";
import { SettingsServiceError } from "../settings/settingsService";
import type { SetupService } from "../setup/setupService";
import { jsonResponse } from "./jsonResponse";
import type { AppHttpJsonResponse } from "./types";

const MAX_SETUP_BODY_BYTES = 32 * 1024;

export async function handleSetupRoute(
	service: SetupService | undefined,
	request: Pick<IncomingMessage, "method" | "headers"> &
		AsyncIterable<Uint8Array | string>,
	segments: readonly string[],
): Promise<AppHttpJsonResponse> {
	if (!service) {
		return jsonResponse(404, {
			status: "error",
			message: "Setup guide is unavailable on this host.",
		});
	}
	const method = request.method ?? "GET";
	if (segments.length === 2 && segments[1] === "setup") {
		if (method !== "GET") {
			return jsonResponse(405, {
				status: "error",
				message: "Reading setup status requires GET.",
			});
		}
		try {
			return jsonResponse(200, await service.read());
		} catch {
			return jsonResponse(400, {
				status: "error",
				message: "Setup status could not be read.",
			});
		}
	}

	const action = segments.length === 3 && segments[1] === "setup" ? segments[2] : undefined;
	if (!action || !["discover", "import-proxy", "complete"].includes(action)) {
		return jsonResponse(404, {
			status: "error",
			message: "Setup route not found.",
		});
	}
	if (method !== "POST") {
		return jsonResponse(405, {
			status: "error",
			message: "Setup actions require POST.",
		});
	}

	const origin = singleHeader(request.headers.origin);
	const host = singleHeader(request.headers.host);
	const contentType = singleHeader(request.headers["content-type"]);
	if (contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
		return jsonResponse(400, {
			status: "error",
			message: "Setup actions require application/json.",
		});
	}
	if (origin && !sameOrigin(origin, host)) {
		return jsonResponse(400, {
			status: "error",
			message: "Setup actions require the same origin.",
		});
	}
	if (singleHeader(request.headers["sec-fetch-site"]) === "cross-site") {
		return jsonResponse(400, {
			status: "error",
			message: "Setup actions require the same origin.",
		});
	}

	try {
		const declared = Number(singleHeader(request.headers["content-length"]));
		if (declared > MAX_SETUP_BODY_BYTES) {
			throw new SettingsServiceError(400, "Setup request is too large.");
		}
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of request) {
			const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			size += bytes.byteLength;
			if (size > MAX_SETUP_BODY_BYTES) {
				throw new SettingsServiceError(400, "Setup request is too large.");
			}
			chunks.push(bytes);
		}
		let body: unknown = {};
		const rawText = Buffer.concat(chunks).toString("utf8").trim();
		if (rawText.length > 0) {
			try {
				body = JSON.parse(rawText);
			} catch {
				throw new SettingsServiceError(400, "Setup request must contain valid JSON.");
			}
		}
		if (action === "discover") {
			return jsonResponse(200, await service.discover());
		}
		if (action === "import-proxy") {
			return jsonResponse(200, await service.importProxy(body));
		}
		return jsonResponse(200, await service.complete(body));
	} catch (error) {
		return jsonResponse(
			error instanceof SettingsServiceError ? error.statusCode : 400,
			{
				status: "error",
				message:
					error instanceof SettingsServiceError
						? error.message
						: "Setup action failed.",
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
