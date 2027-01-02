import type { DictationStatusDTO } from "../../../server";
import {
	getCachedDictationStatus,
	normalizeClientAudioMime,
	readDictationStatus,
	subscribeDictationStatus,
	transcribeDictationAudio,
} from "./dictationClient";
import type { DictationInsertionAnchor } from "./orderedInputDraft";

export type DictationPhase =
	| "idle"
	| "requesting_permission"
	| "recording"
	| "stopping"
	| "transcribing";

export const DICTATION_MAX_RECORDING_SECONDS = 120;

const RECORDING_MIME_CANDIDATES = [
	"audio/webm;codecs=opus",
	"audio/mp4",
	"audio/ogg;codecs=opus",
	"audio/webm",
	"audio/ogg",
] as const;

export type DictationRecorderLike = {
	state: string;
	mimeType: string;
	ondataavailable: ((event: { data: Blob }) => void) | null;
	onstop: (() => void) | null;
	onerror: (() => void) | null;
	start(): void;
	stop(): void;
};

export type DictationRecorderCtorLike = {
	new (stream: MediaStream, options?: { mimeType?: string }): DictationRecorderLike;
	isTypeSupported?(type: string): boolean;
};

export type DictationEnvironment = {
	isSecureContext(): boolean;
	getUserMedia(): ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined;
	getMediaRecorderCtor(): DictationRecorderCtorLike | undefined;
	readStatus: typeof readDictationStatus;
	getCachedStatus: typeof getCachedDictationStatus;
	subscribeStatus: typeof subscribeDictationStatus;
	transcribeAudio: typeof transcribeDictationAudio;
	now: () => number;
};

function defaultEnvironment(): DictationEnvironment {
	return {
		isSecureContext: () =>
			typeof window === "undefined" ? true : window.isSecureContext !== false,
		getUserMedia: () =>
			typeof navigator !== "undefined" &&
			navigator.mediaDevices &&
			typeof navigator.mediaDevices.getUserMedia === "function"
				? (constraints) => navigator.mediaDevices.getUserMedia(constraints)
				: undefined,
		getMediaRecorderCtor: () =>
			typeof MediaRecorder !== "undefined"
				? (MediaRecorder as unknown as DictationRecorderCtorLike)
				: undefined,
		readStatus: readDictationStatus,
		getCachedStatus: getCachedDictationStatus,
		subscribeStatus: subscribeDictationStatus,
		transcribeAudio: transcribeDictationAudio,
		now: () => Date.now(),
	};
}

type ActiveRecorderLock = {
	ownerId: string;
	attemptToken: symbol;
	cancel: () => void;
};

let activeRecorderLock: ActiveRecorderLock | null = null;

export function resetActiveDictationLock(): void {
	activeRecorderLock = null;
}

export function probeSupportedRecordingMime(
	ctor?: DictationRecorderCtorLike,
): string | undefined {
	const target =
		ctor ??
		(typeof MediaRecorder !== "undefined"
			? (MediaRecorder as unknown as DictationRecorderCtorLike)
			: undefined);
	if (!target || typeof target.isTypeSupported !== "function") return undefined;
	for (const candidate of RECORDING_MIME_CANDIDATES) {
		try {
			if (target.isTypeSupported(candidate)) {
				return candidate;
			}
		} catch {
			// Ignore browser-specific probing errors and continue.
		}
	}
	return undefined;
}

function stopMediaStream(stream: MediaStream | null | undefined): void {
	if (!stream) return;
	for (const track of stream.getTracks()) {
		try {
			track.stop();
		} catch {
			// Ignore already-stopped track errors.
		}
	}
}

function describeMicrophoneError(error: unknown): string {
	const name =
		error && typeof error === "object" && "name" in error
			? String((error as { name?: unknown }).name)
			: "";
	if (name === "NotAllowedError" || name === "PermissionDeniedError") {
		return "Microphone permission was denied. Allow microphone access in your browser and try again.";
	}
	if (name === "NotFoundError" || name === "DevicesNotFoundError") {
		return "No microphone was found on this device.";
	}
	if (name === "NotReadableError" || name === "TrackStartError") {
		return "Your microphone is busy or unreadable. Close other apps using it and try again.";
	}
	return "Could not start microphone recording. Check your browser audio permissions.";
}

export type DictationSnapshot = {
	status: DictationStatusDTO | undefined;
	phase: DictationPhase;
	elapsedSeconds: number;
	notice: string | undefined;
};

export type DictationController = {
	getSnapshot(): DictationSnapshot;
	subscribe(listener: () => void): () => void;
	syncStatus(): void;
	setDisabled(disabled: boolean): void;
	setDraftId(draftId: string): void;
	start(): Promise<void>;
	stop(): void;
	cancel(): void;
	clearNotice(): void;
	dispose(): void;
};

export function createDictationController(input: {
	ownerId: string;
	draftId: string;
	disabled?: boolean;
	captureAnchor: () => DictationInsertionAnchor | undefined;
	onTranscript: (text: string, anchor: DictationInsertionAnchor | undefined) => void;
	env?: Partial<DictationEnvironment>;
	maxRecordingSeconds?: number;
}): DictationController {
	const env: DictationEnvironment = { ...defaultEnvironment(), ...input.env };
	const maxRecordingSeconds =
		input.maxRecordingSeconds ?? DICTATION_MAX_RECORDING_SECONDS;

	let status = env.getCachedStatus();
	let phase: DictationPhase = "idle";
	let elapsedSeconds = 0;
	let notice: string | undefined;
	let disabled = Boolean(input.disabled);
	let currentDraftId = input.draftId;
	let disposed = false;

	let generation = 0;
	let starting = false;
	let statusRequestSeq = 0;
	let activeAttemptToken: symbol | null = null;
	let stream: MediaStream | null = null;
	let recorder: DictationRecorderLike | null = null;
	let chunks: Blob[] = [];
	let abortController: AbortController | null = null;
	let anchor: DictationInsertionAnchor | undefined;
	let selectedMime: string | undefined;
	let elapsedTimer: ReturnType<typeof setInterval> | null = null;
	let maxTimer: ReturnType<typeof setTimeout> | null = null;
	let snapshot: DictationSnapshot = { status, phase, elapsedSeconds, notice };

	const listeners = new Set<() => void>();

	function emit() {
		snapshot = { status, phase, elapsedSeconds, notice };
		for (const listener of listeners) {
			listener();
		}
	}

	function clearTimers() {
		if (elapsedTimer !== null) {
			clearInterval(elapsedTimer);
			elapsedTimer = null;
		}
		if (maxTimer !== null) {
			clearTimeout(maxTimer);
			maxTimer = null;
		}
	}

	function releaseLock(token?: symbol | null) {
		const expected = token ?? activeAttemptToken;
		if (expected && activeRecorderLock?.attemptToken === expected) {
			activeRecorderLock = null;
		}
		if (expected && activeAttemptToken === expected) {
			activeAttemptToken = null;
		}
	}

	function cancel() {
		generation += 1;
		starting = false;
		clearTimers();
		abortController?.abort();
		abortController = null;
		const currentRecorder = recorder;
		recorder = null;
		if (currentRecorder) {
			currentRecorder.ondataavailable = null;
			currentRecorder.onstop = null;
			currentRecorder.onerror = null;
			if (currentRecorder.state !== "inactive") {
				try {
					currentRecorder.stop();
				} catch {
					// Ignore stop errors during cancellation.
				}
			}
		}
		stopMediaStream(stream);
		stream = null;
		chunks = [];
		anchor = undefined;
		selectedMime = undefined;
		releaseLock(activeAttemptToken);
		elapsedSeconds = 0;
		phase = "idle";
		emit();
	}

	function stop() {
		if (phase !== "recording") return;
		if (!recorder || recorder.state === "inactive") {
			cancel();
			return;
		}
		clearTimers();
		phase = "stopping";
		emit();
		try {
			recorder.stop();
		} catch {
			cancel();
			notice = "Could not finalize audio recording. Try again.";
			emit();
		}
	}

	async function start(): Promise<void> {
		if (disposed || disabled || phase !== "idle" || starting) return;
		starting = true;
		generation += 1;
		const runGen = generation;
		const startDraftId = currentDraftId;
		notice = undefined;
		emit();

		try {
			let currentStatus = env.getCachedStatus();
			if (!currentStatus?.available) {
				try {
					statusRequestSeq += 1;
					const reqSeq = statusRequestSeq;
					currentStatus = await env.readStatus({ force: Boolean(currentStatus && !currentStatus.available) });
					if (generation !== runGen || disposed || disabled || currentDraftId !== startDraftId) {
						return;
					}
					if (reqSeq === statusRequestSeq) {
						status = currentStatus;
						emit();
					}
				} catch (error) {
					if (generation !== runGen || disposed || currentDraftId !== startDraftId) {
						return;
					}
					notice =
						error instanceof Error
							? error.message
							: "Unable to check voice dictation availability.";
					emit();
					return;
				}
			}
			if (!currentStatus.available) {
				notice = currentStatus.message;
				emit();
				return;
			}

			if (!env.isSecureContext()) {
				notice =
					"Voice input requires localhost or HTTPS. Browsers block microphone access on plain HTTP remote addresses.";
				emit();
				return;
			}
			const getUserMedia = env.getUserMedia();
			const RecorderCtor = env.getMediaRecorderCtor();
			if (!getUserMedia || !RecorderCtor) {
				notice = "Voice recording is not supported in this browser.";
				emit();
				return;
			}

			if (activeRecorderLock && activeRecorderLock.ownerId !== input.ownerId) {
				activeRecorderLock.cancel();
			}
			const attemptToken = Symbol(`dictation:${input.ownerId}:${runGen}`);
			activeAttemptToken = attemptToken;
			activeRecorderLock = { ownerId: input.ownerId, attemptToken, cancel };

			anchor = input.captureAnchor();
			phase = "requesting_permission";
			emit();

			let acquiredStream: MediaStream;
			try {
				acquiredStream = await getUserMedia({ audio: true });
			} catch (error) {
				if (generation !== runGen || disposed) return;
				releaseLock(attemptToken);
				phase = "idle";
				notice = describeMicrophoneError(error);
				emit();
				return;
			}

			if (generation !== runGen || disabled || disposed || currentDraftId !== startDraftId) {
				stopMediaStream(acquiredStream);
				if (generation === runGen) {
					releaseLock(attemptToken);
					if (!disposed) {
						phase = "idle";
						emit();
					}
				}
				return;
			}

			const preferredMime = probeSupportedRecordingMime(RecorderCtor);
			selectedMime = preferredMime;
			let activeRecorder: DictationRecorderLike;
			try {
				activeRecorder = preferredMime
					? new RecorderCtor(acquiredStream, { mimeType: preferredMime })
					: new RecorderCtor(acquiredStream);
			} catch {
				stopMediaStream(acquiredStream);
				releaseLock(attemptToken);
				phase = "idle";
				notice = "Could not initialize browser audio recorder.";
				emit();
				return;
			}

			stream = acquiredStream;
			recorder = activeRecorder;
			chunks = [];
			elapsedSeconds = 0;

			activeRecorder.ondataavailable = (event) => {
				if (generation !== runGen || disposed) return;
				if (event.data && event.data.size > 0) {
					chunks.push(event.data);
				}
			};

			activeRecorder.onerror = () => {
				if (generation !== runGen || disposed) return;
				cancel();
				notice = "Audio recording failed. Try again.";
				emit();
			};

			activeRecorder.onstop = () => {
				if (generation !== runGen || disposed) return;
				clearTimers();
				const toStop = stream;
				stream = null;
				stopMediaStream(toStop);
				recorder = null;

				const rawMime =
					activeRecorder.mimeType ||
					chunks[0]?.type ||
					selectedMime ||
					"audio/webm";
				const normalizedMime = normalizeClientAudioMime(rawMime);
				const blob = new Blob(chunks, {
					type: normalizedMime ?? rawMime,
				});
				chunks = [];
				const capturedAnchor = anchor;
				anchor = undefined;

				if (!normalizedMime) {
					releaseLock(attemptToken);
					phase = "idle";
					notice =
						"This browser recorded an unsupported audio format for voice transcription.";
					emit();
					return;
				}
				if (blob.size <= 0) {
					releaseLock(attemptToken);
					phase = "idle";
					notice = "No audio was captured. Try speaking a bit longer.";
					emit();
					return;
				}

				const controller = new AbortController();
				abortController = controller;
				phase = "transcribing";
				emit();

				void env
					.transcribeAudio(blob, {
						signal: controller.signal,
						mimeType: normalizedMime,
					})
					.then((result) => {
						if (generation !== runGen || disposed) return;
						abortController = null;
						releaseLock(attemptToken);
						elapsedSeconds = 0;
						phase = "idle";
						const text = result.text.trim();
						if (!text) {
							notice = "No speech detected.";
							emit();
							return;
						}
						emit();
						input.onTranscript(text, capturedAnchor);
					})
					.catch((error: unknown) => {
						if (generation !== runGen || disposed) return;
						abortController = null;
						releaseLock(attemptToken);
						elapsedSeconds = 0;
						phase = "idle";
						if (!controller.signal.aborted) {
							notice =
								error instanceof Error
									? error.message
									: "Voice transcription failed. Try again.";
						}
						emit();
					});
			};

			const startedAt = env.now();
			elapsedTimer = setInterval(() => {
				if (generation !== runGen || disposed) return;
				const next = Math.floor((env.now() - startedAt) / 1000);
				if (next !== elapsedSeconds) {
					elapsedSeconds = next;
					emit();
				}
			}, 250);
			maxTimer = setTimeout(() => {
				if (generation === runGen && phase === "recording" && !disposed) {
					stop();
				}
			}, maxRecordingSeconds * 1000);

			try {
				activeRecorder.start();
				phase = "recording";
				emit();
			} catch {
				cancel();
				notice = "Could not start audio recording. Try again.";
				emit();
			}
		} finally {
			if (generation === runGen) {
				starting = false;
			}
		}
	}

	function refreshStatus() {
		statusRequestSeq += 1;
		const reqSeq = statusRequestSeq;
		const cached = env.getCachedStatus();
		if (cached) {
			if (status !== cached) {
				status = cached;
				emit();
			}
			return;
		}
		void env
			.readStatus()
			.then((dto) => {
				if (disposed || reqSeq !== statusRequestSeq) return;
				status = dto;
				emit();
			})
			.catch(() => {
				// Ignore transient status probe failures until user clicks mic.
			});
	}

	let unsubscribeStatus: (() => void) | undefined;

	function syncStatus() {
		disposed = false;
		if (!unsubscribeStatus) {
			unsubscribeStatus = env.subscribeStatus(refreshStatus);
		}
		refreshStatus();
	}

	return {
		getSnapshot: () => snapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		syncStatus,
		setDisabled(nextDisabled) {
			disabled = nextDisabled;
			if (disabled && (phase !== "idle" || starting)) {
				cancel();
			}
		},
		setDraftId(nextDraftId) {
			if (currentDraftId === nextDraftId) return;
			currentDraftId = nextDraftId;
			if (phase !== "idle" || starting) {
				cancel();
			}
			if (notice !== undefined) {
				notice = undefined;
				emit();
			}
		},
		start,
		stop,
		cancel,
		clearNotice() {
			if (notice !== undefined) {
				notice = undefined;
				emit();
			}
		},
		dispose() {
			disposed = true;
			unsubscribeStatus?.();
			unsubscribeStatus = undefined;
			cancel();
		},
	};
}
