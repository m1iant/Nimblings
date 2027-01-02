export const DICTATION_SUPPORTED_MIMES = [
	"audio/webm",
	"audio/mp4",
	"audio/ogg",
	"audio/wav",
	"audio/mpeg",
] as const;

export type DictationAudioMime = (typeof DICTATION_SUPPORTED_MIMES)[number];

export const DICTATION_MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const DICTATION_MAX_RESPONSE_BYTES = 64 * 1024;
export const DICTATION_TIMEOUT_MS = 30_000;

export type DictationBackendId = "codex_chatgpt";

export type DictationUnavailableReason =
	| "not_admitted"
	| "login_required"
	| "login_expired"
	| "offline_replay"
	| "proxy_invalid"
	| "config_invalid";

export type DictationStatusDTO =
	| {
			status: "ok";
			available: true;
			backend: DictationBackendId;
			max_audio_bytes: number;
	  }
	| {
			status: "ok";
			available: false;
			backend: null;
			reason: DictationUnavailableReason;
			message: string;
	  };

export type DictationTranscribeResultDTO = {
	status: "ok";
	text: string;
	backend: DictationBackendId;
};

export type DictationFetch = (
	input: string | URL,
	init?: RequestInit,
) => Promise<Response>;

export type DictationBackendTranscribeInput = {
	mime: DictationAudioMime;
	bytes: Uint8Array;
	signal?: AbortSignal;
	codexHome?: string;
	fetchImpl: DictationFetch;
};

export type DictationBackend = {
	readonly id: DictationBackendId;
	transcribe(input: DictationBackendTranscribeInput): Promise<{ text: string }>;
};

export class DictationServiceError extends Error {
	readonly statusCode: number;
	readonly code: string;

	constructor(statusCode: number, code: string, message: string) {
		super(message);
		this.name = "DictationServiceError";
		this.statusCode = statusCode;
		this.code = code;
	}
}

export function normalizeDictationAudioMime(
	contentType: string | undefined,
): DictationAudioMime | undefined {
	if (typeof contentType !== "string") return undefined;
	const base = contentType.split(";", 1)[0]?.trim().toLowerCase();
	if (!base) return undefined;
	return (DICTATION_SUPPORTED_MIMES as readonly string[]).includes(base)
		? (base as DictationAudioMime)
		: undefined;
}
