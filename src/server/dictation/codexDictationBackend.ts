import { resolveCodexChatGptAuth } from "../../codexAccount";
import {
	DICTATION_MAX_RESPONSE_BYTES,
	DictationServiceError,
	type DictationAudioMime,
	type DictationBackend,
	type DictationBackendTranscribeInput,
	type DictationFetch,
} from "./dictationContracts";

export const CODEX_DICTATION_TRANSCRIBE_URL =
	"https://chatgpt.com/backend-api/transcribe";

function extensionForDictationMime(mime: DictationAudioMime): string {
	switch (mime) {
		case "audio/wav":
			return "wav";
		case "audio/mpeg":
			return "mp3";
		case "audio/mp4":
			return "m4a";
		case "audio/webm":
			return "webm";
		case "audio/ogg":
			return "ogg";
	}
}

function wrapNoRedirectFetch(fetchImpl: DictationFetch): DictationFetch {
	return (input, init) =>
		fetchImpl(input, {
			...(init ?? {}),
			redirect: "manual",
		});
}

async function readBoundedResponseBytes(
	response: Response,
	maxBytes: number,
): Promise<Uint8Array> {
	if (!response.body) {
		const buffer = new Uint8Array(await response.arrayBuffer());
		if (buffer.byteLength > maxBytes) {
			throw new DictationServiceError(
				502,
				"dictation_upstream_response_too_large",
				"Voice transcription response exceeded the allowed size limit.",
			);
		}
		return buffer;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				try {
					await reader.cancel();
				} catch {
					// Ignore cancellation cleanup failures.
				}
				throw new DictationServiceError(
					502,
					"dictation_upstream_response_too_large",
					"Voice transcription response exceeded the allowed size limit.",
				);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return combined;
}

function classifyAbortError(signal: AbortSignal | undefined): DictationServiceError {
	const reason = signal?.reason;
	if (
		reason === "dictation_timeout" ||
		(reason instanceof Error && reason.name === "TimeoutError")
	) {
		return new DictationServiceError(
			504,
			"dictation_timeout",
			"Voice transcription timed out. Try a shorter recording or check your network.",
		);
	}
	return new DictationServiceError(
		499,
		"dictation_cancelled",
		"Voice transcription was cancelled.",
	);
}

export function createCodexDictationBackend(): DictationBackend {
	return {
		id: "codex_chatgpt",
		async transcribe(
			input: DictationBackendTranscribeInput,
		): Promise<{ text: string }> {
			const safeFetch = wrapNoRedirectFetch(input.fetchImpl);
			let authResult: Awaited<ReturnType<typeof resolveCodexChatGptAuth>>;
			try {
				authResult = await resolveCodexChatGptAuth({
					...(input.codexHome ? { codexHome: input.codexHome } : {}),
					fetch: safeFetch,
					signal: input.signal,
					allowRefresh: true,
				});
			} catch (error) {
				if (input.signal?.aborted) {
					throw classifyAbortError(input.signal);
				}
				if (error instanceof DictationServiceError) throw error;
				throw new DictationServiceError(
					401,
					"dictation_auth_unavailable",
					"Codex authentication refresh failed. Run `codex login` and try again.",
				);
			}
			if (!authResult.ok) {
				if (input.signal?.aborted) {
					throw classifyAbortError(input.signal);
				}
				throw new DictationServiceError(
					401,
					"dictation_auth_unavailable",
					"Codex login is missing or expired. Run `codex login` and try again.",
				);
			}

			const extension = extensionForDictationMime(input.mime);
			const form = new FormData();
			const audioBlob = new Blob([new Uint8Array(input.bytes)], {
				type: input.mime,
			});
			form.append("file", audioBlob, `audio.${extension}`);

			const headers: Record<string, string> = {
				authorization: `Bearer ${authResult.auth.accessToken}`,
				accept: "application/json",
			};
			if (authResult.auth.accountId) {
				headers["ChatGPT-Account-ID"] = authResult.auth.accountId;
			}
			if (authResult.auth.residency) {
				headers["x-openai-internal-codex-residency"] =
					authResult.auth.residency;
			}
			if (authResult.auth.isFedrampAccount) {
				headers["X-OpenAI-Fedramp"] = "true";
			}

			let response: Response;
			try {
				response = await safeFetch(CODEX_DICTATION_TRANSCRIBE_URL, {
					method: "POST",
					headers,
					body: form,
					signal: input.signal,
					redirect: "manual",
				});
			} catch (error) {
				if (input.signal?.aborted) {
					throw classifyAbortError(input.signal);
				}
				if (error instanceof DictationServiceError) throw error;
				throw new DictationServiceError(
					502,
					"dictation_network_error",
					"Could not reach the transcription service. Check your network or proxy settings.",
				);
			}

			if (response.status >= 300 && response.status < 400) {
				void response.body?.cancel().catch(() => {});
				throw new DictationServiceError(
					502,
					"dictation_upstream_redirect",
					"Transcription request received an unexpected redirect.",
				);
			}
			if (response.status === 401 || response.status === 403) {
				void response.body?.cancel().catch(() => {});
				throw new DictationServiceError(
					401,
					"dictation_auth_rejected",
					"Codex rejected the transcription request. Run `codex login` and try again.",
				);
			}
			if (response.status === 429) {
				void response.body?.cancel().catch(() => {});
				throw new DictationServiceError(
					429,
					"dictation_rate_limited",
					"Transcription rate limit reached. Wait a moment and try again.",
				);
			}
			if (!response.ok) {
				void response.body?.cancel().catch(() => {});
				throw new DictationServiceError(
					502,
					"dictation_upstream_error",
					"Voice transcription failed upstream. Try again.",
				);
			}

			let rawBytes: Uint8Array;
			try {
				rawBytes = await readBoundedResponseBytes(
					response,
					DICTATION_MAX_RESPONSE_BYTES,
				);
			} catch (error) {
				if (input.signal?.aborted) {
					throw classifyAbortError(input.signal);
				}
				if (error instanceof DictationServiceError) throw error;
				throw new DictationServiceError(
					502,
					"dictation_upstream_error",
					"Voice transcription response could not be read.",
				);
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder().decode(rawBytes));
			} catch {
				throw new DictationServiceError(
					502,
					"dictation_invalid_response",
					"Voice transcription returned an invalid response.",
				);
			}
			if (
				!parsed ||
				typeof parsed !== "object" ||
				Array.isArray(parsed) ||
				typeof (parsed as { text?: unknown }).text !== "string"
			) {
				throw new DictationServiceError(
					502,
					"dictation_invalid_response",
					"Voice transcription returned an unexpected payload.",
				);
			}

			return { text: (parsed as { text: string }).text.trim() };
		},
	};
}
