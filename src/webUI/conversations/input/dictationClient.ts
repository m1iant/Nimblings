import type {
	DictationStatusDTO,
	DictationTranscribeResultDTO,
} from "../../../server";

const SUPPORTED_AUDIO_MIMES = new Set([
	"audio/webm",
	"audio/mp4",
	"audio/ogg",
	"audio/wav",
	"audio/mpeg",
]);

const STATUS_CACHE_TTL_MS = 30_000;

let cachedStatus: DictationStatusDTO | undefined;
let cachedStatusAt = 0;
let inflightStatus: Promise<DictationStatusDTO> | undefined;
let cacheVersion = 0;
const listeners = new Set<() => void>();

function notifyListeners() {
	for (const listener of listeners) {
		listener();
	}
}

export function normalizeClientAudioMime(mime: string | undefined): string | undefined {
	if (typeof mime !== "string") return undefined;
	const base = mime.split(";", 1)[0]?.trim().toLowerCase();
	if (!base) return undefined;
	return SUPPORTED_AUDIO_MIMES.has(base) ? base : undefined;
}

export function subscribeDictationStatus(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getCachedDictationStatus(): DictationStatusDTO | undefined {
	if (!cachedStatus) return undefined;
	if (Date.now() - cachedStatusAt > STATUS_CACHE_TTL_MS) {
		cachedStatus = undefined;
		cachedStatusAt = 0;
		return undefined;
	}
	return cachedStatus;
}

export function invalidateDictationStatus(): void {
	cacheVersion += 1;
	cachedStatus = undefined;
	cachedStatusAt = 0;
	inflightStatus = undefined;
	notifyListeners();
}

export function resetDictationStatusCache(): void {
	cacheVersion += 1;
	cachedStatus = undefined;
	cachedStatusAt = 0;
	inflightStatus = undefined;
	listeners.clear();
}

export async function readDictationStatus(options?: {
	force?: boolean;
	signal?: AbortSignal;
}): Promise<DictationStatusDTO> {
	const fresh = options?.force ? undefined : getCachedDictationStatus();
	if (fresh) {
		return fresh;
	}
	if (!options?.force && inflightStatus) {
		return inflightStatus;
	}
	const requestVersion = cacheVersion;
	const promise = (async (): Promise<DictationStatusDTO> => {
		const response = await fetch("/workspace/dictation/status", {
			method: "GET",
			headers: { accept: "application/json" },
			signal: options?.signal,
		});
		const body = (await response.json()) as Partial<DictationStatusDTO> & {
			message?: string;
		};
		if (!response.ok || body.status !== "ok") {
			throw new Error(
				body.message ?? `Unable to check voice dictation status (${response.status}).`,
			);
		}
		const dto = body as DictationStatusDTO;
		if (cacheVersion === requestVersion) {
			cachedStatus = dto;
			cachedStatusAt = Date.now();
			notifyListeners();
		}
		return dto;
	})().finally(() => {
		if (inflightStatus === promise) {
			inflightStatus = undefined;
		}
	});
	if (!options?.force) {
		inflightStatus = promise;
	}
	return promise;
}

export async function transcribeDictationAudio(
	blob: Blob,
	options?: { signal?: AbortSignal; mimeType?: string },
): Promise<DictationTranscribeResultDTO> {
	const mime = normalizeClientAudioMime(options?.mimeType ?? blob.type);
	if (!mime) {
		throw new Error(
			"Recorded audio format is not supported by voice transcription.",
		);
	}
	if (blob.size <= 0) {
		throw new Error("Recorded audio is empty. Try speaking a bit longer.");
	}
	const response = await fetch("/workspace/dictation/transcribe", {
		method: "POST",
		headers: {
			"content-type": mime,
			accept: "application/json",
		},
		body: blob,
		signal: options?.signal,
	});
	let body: Record<string, unknown> | undefined;
	try {
		body = (await response.json()) as Record<string, unknown>;
	} catch {
		body = undefined;
	}
	if (!response.ok || body?.status !== "ok" || typeof body?.text !== "string") {
		if (response.status === 401 || response.status === 403) {
			invalidateDictationStatus();
		}
		const message =
			typeof body?.message === "string" && body.message.trim()
				? body.message
				: `Voice transcription failed (${response.status}).`;
		throw new Error(message);
	}
	return {
		status: "ok",
		text: body.text,
		backend: "codex_chatgpt",
	};
}
