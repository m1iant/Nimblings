import type { IncomingMessage } from "node:http";
import {
	DICTATION_MAX_AUDIO_BYTES,
	DICTATION_TIMEOUT_MS,
	DictationServiceError,
	normalizeDictationAudioMime,
} from "../dictation/dictationContracts";
import type {
	DictationService,
	DictationTranscriptionLease,
} from "../dictation/dictationService";
import { methodNotAllowedWithAllowHeader } from "./errorResponses";
import { jsonResponse } from "./jsonResponse";
import type { ParsedAppHttpRouteRequest } from "./routeUtils";
import { readNodeRequestBytes } from "./server";
import type { AppHttpJsonResponse } from "./types";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

async function readAudioUploadWithDeadline(
	request: IncomingMessage,
	maxBytes: number,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<Buffer | AppHttpJsonResponse> {
	let timedOut = false;
	let aborted = false;
	const onAbort = () => {
		aborted = true;
		request.destroy();
	};
	if (signal) {
		if (signal.aborted) {
			return jsonResponse(
				499,
				{
					status: "error",
					code: "dictation_cancelled",
					message: "Voice transcription upload was cancelled.",
				},
				NO_STORE_HEADERS,
			);
		}
		signal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		request.destroy();
	}, timeoutMs);

	try {
		const raw = await readNodeRequestBytes(request, maxBytes);
		if (timedOut) {
			return jsonResponse(
				408,
				{
					status: "error",
					code: "dictation_upload_timeout",
					message: "Audio upload timed out. Try a shorter recording.",
				},
				NO_STORE_HEADERS,
			);
		}
		if (aborted) {
			return jsonResponse(
				499,
				{
					status: "error",
					code: "dictation_cancelled",
					message: "Voice transcription upload was cancelled.",
				},
				NO_STORE_HEADERS,
			);
		}
		return raw;
	} catch {
		if (timedOut) {
			return jsonResponse(
				408,
				{
					status: "error",
					code: "dictation_upload_timeout",
					message: "Audio upload timed out. Try a shorter recording.",
				},
				NO_STORE_HEADERS,
			);
		}
		if (aborted) {
			return jsonResponse(
				499,
				{
					status: "error",
					code: "dictation_cancelled",
					message: "Voice transcription upload was cancelled.",
				},
				NO_STORE_HEADERS,
			);
		}
		return jsonResponse(
			400,
			{
				status: "error",
				code: "dictation_upload_failed",
				message: "Audio upload did not complete.",
			},
			NO_STORE_HEADERS,
		);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function dictationErrorResponse(error: DictationServiceError): AppHttpJsonResponse {
	return jsonResponse(
		error.statusCode,
		{
			status: "error",
			code: error.code,
			message: error.message,
		},
		NO_STORE_HEADERS,
	);
}

export async function handleWorkspaceDictationRoute(
	dictationService: DictationService | undefined,
	request: IncomingMessage,
	route: ParsedAppHttpRouteRequest,
	signal?: AbortSignal,
): Promise<AppHttpJsonResponse | undefined> {
	const s = route.segments;
	if (s[0] !== "workspace" || s[1] !== "dictation") return undefined;

	if (s.length === 3 && s[2] === "status") {
		if (route.method !== "GET") {
			return methodNotAllowedWithAllowHeader("GET");
		}
		if (route.query.size > 0) {
			return jsonResponse(
				400,
				{
					status: "invalid_request",
					code: "dictation_invalid_request",
					message: "Dictation status does not accept query parameters.",
				},
				NO_STORE_HEADERS,
			);
		}
		if (!dictationService) {
			return jsonResponse(
				200,
				{
					status: "ok",
					available: false,
					backend: null,
					reason: "offline_replay",
					message: "Voice dictation is unavailable on this host.",
				},
				NO_STORE_HEADERS,
			);
		}
		return jsonResponse(200, await dictationService.status(), NO_STORE_HEADERS);
	}

	if (s.length === 3 && s[2] === "transcribe") {
		if (route.method !== "POST") {
			return methodNotAllowedWithAllowHeader("POST");
		}
		if (route.query.size > 0) {
			return jsonResponse(
				400,
				{
					status: "invalid_request",
					code: "dictation_invalid_request",
					message: "Dictation transcribe does not accept query parameters.",
				},
				NO_STORE_HEADERS,
			);
		}
		if (!dictationService) {
			return jsonResponse(
				503,
				{
					status: "error",
					code: "dictation_unavailable",
					message: "Voice dictation is unavailable on this host.",
				},
				NO_STORE_HEADERS,
			);
		}
		const contentTypeHeader =
			typeof request.headers["content-type"] === "string"
				? request.headers["content-type"]
				: undefined;
		if (!normalizeDictationAudioMime(contentTypeHeader)) {
			return jsonResponse(
				415,
				{
					status: "error",
					code: "dictation_unsupported_media_type",
					message:
						"Unsupported audio format. Supported formats: audio/webm, audio/mp4, audio/ogg, audio/wav, audio/mpeg.",
				},
				NO_STORE_HEADERS,
			);
		}

		let lease: DictationTranscriptionLease;
		try {
			lease = await dictationService.acquireTranscriptionSlot();
		} catch (error) {
			if (error instanceof DictationServiceError) {
				return dictationErrorResponse(error);
			}
			throw error;
		}

		try {
			const raw = await readAudioUploadWithDeadline(
				request,
				DICTATION_MAX_AUDIO_BYTES,
				DICTATION_TIMEOUT_MS,
				signal,
			);
			if (!Buffer.isBuffer(raw)) {
				return {
					...raw,
					headers: { ...(raw.headers ?? {}), ...NO_STORE_HEADERS },
				};
			}

			const result = await dictationService.transcribe({
				contentType: contentTypeHeader,
				bytes: raw,
				signal,
				lease,
			});
			return jsonResponse(200, result, NO_STORE_HEADERS);
		} catch (error) {
			if (error instanceof DictationServiceError) {
				return dictationErrorResponse(error);
			}
			throw error;
		} finally {
			lease.release();
		}
	}

	return jsonResponse(
		404,
		{ status: "not_found", message: "Dictation route not found." },
		NO_STORE_HEADERS,
	);
}
