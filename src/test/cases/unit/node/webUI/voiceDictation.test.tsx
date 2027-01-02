import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DictationStatusDTO } from "../../../../../server";
import type { InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";
import {
	normalizeClientAudioMime,
	resetDictationStatusCache,
} from "../../../../../webUI/conversations/input/dictationClient";
import {
	createDictationController,
	resetActiveDictationLock,
	type DictationRecorderLike,
} from "../../../../../webUI/conversations/input/dictationController";
import {
	captureDictationAnchor,
	createInputDraft,
	insertDraftImages,
	insertDraftTextAtCursor,
	updateDraftText,
	type DraftImagePart,
} from "../../../../../webUI/conversations/input/orderedInputDraft";
import { OrderedInputEditor } from "../../../../../webUI/conversations/input/orderedInputEditor";
import { VoiceDictationButton } from "../../../../../webUI/conversations/input/voiceDictationButton";

function stubUpload(id = "img_1"): InputImageUploadDTO {
	return {
		status: "staged",
		session_id: "session_1",
		artifact_id: id,
		upload_token: `tok_${id}`,
		mime: "image/png",
		sha256: "a".repeat(64),
		size_bytes: 10,
		width: 2,
		height: 2,
		expires_at: "2099-01-01T00:00:00Z",
	};
}

function stubImagePart(id = "img_1"): DraftImagePart {
	return {
		type: "image",
		id,
		detail: "auto",
		source: "staged",
		filename: "shot.png",
		status: "ready",
		uploaded: stubUpload(id),
	};
}

class FakeMediaRecorder implements DictationRecorderLike {
	static supportedTypes = new Set(["audio/webm;codecs=opus", "audio/webm"]);
	static instances: FakeMediaRecorder[] = [];
	static isTypeSupported(type: string) {
		return FakeMediaRecorder.supportedTypes.has(type);
	}

	state: "inactive" | "recording" | "paused" = "inactive";
	mimeType: string;
	ondataavailable: ((event: { data: Blob }) => void) | null = null;
	onstop: (() => void) | null = null;
	onerror: (() => void) | null = null;

	constructor(_stream: MediaStream, options?: { mimeType?: string }) {
		this.mimeType = options?.mimeType ?? "audio/webm;codecs=opus";
		FakeMediaRecorder.instances.push(this);
	}

	start() {
		this.state = "recording";
	}

	stop() {
		if (this.state === "inactive") return;
		this.state = "inactive";
		const data = new Blob([new Uint8Array([1, 2, 3, 4])], {
			type: this.mimeType,
		});
		this.ondataavailable?.({ data });
		this.onstop?.();
	}
}

function makeFakeStream() {
	const stopSpy = vi.fn();
	const stream = {
		getTracks: () => [{ stop: stopSpy }],
	} as unknown as MediaStream;
	return { stream, stopSpy };
}

function flushMicrotasks() {
	return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("voice dictation draft insertion helpers", () => {
	it("inserts at cursor inside mixed text/image drafts without altering surrounding attachments", () => {
		const initial = createInputDraft("Hello world");
		const firstText = initial.parts[0];
		if (!firstText) throw new Error("expected initial text part");
		const draft = insertDraftImages(
			initial,
			[stubImagePart("img_keep")],
			{ partId: firstText.id, start: 5, end: 5 },
		);
		const secondText = draft.parts[2];
		if (!secondText) throw new Error("expected second text part");
		expect(secondText.type).toBe("text");

		const anchor = captureDictationAnchor(draft, {
			partId: secondText.id,
			start: 1,
			end: 6,
		});
		const inserted = insertDraftTextAtCursor(
			draft,
			{ partId: secondText.id, start: 1, end: 6 },
			"Nimblings",
			anchor,
		);
		expect(inserted).toBeDefined();
		expect(inserted?.draft.parts).toHaveLength(3);
		expect(inserted?.draft.parts[0]).toMatchObject({ type: "text", text: "Hello" });
		expect(inserted?.draft.parts[1]).toMatchObject({ type: "image", id: "img_keep" });
		expect(inserted?.draft.parts[2]).toMatchObject({ type: "text", text: " Nimblings" });
	});

	it("handles smart spacing for English and avoids unwanted spaces for kana text", () => {
		const enDraft = createInputDraft("Hello");
		const enPartId = enDraft.parts[0]?.id ?? "";
		const enNext = insertDraftTextAtCursor(
			enDraft,
			{ partId: enPartId, start: 5, end: 5 },
			"world",
		);
		expect(enNext?.draft.parts[0]).toMatchObject({ text: "Hello world" });

		const kanaDraft = createInputDraft("かな");
		const kanaPartId = kanaDraft.parts[0]?.id ?? "";
		const kanaNext = insertDraftTextAtCursor(
			kanaDraft,
			{ partId: kanaPartId, start: 2, end: 2 },
			"もじ",
		);
		expect(kanaNext?.draft.parts[0]).toMatchObject({ text: "かなもじ" });
	});

	it("discards transcript when draft identity changes and avoids overwriting newly typed edits", () => {
		const original = createInputDraft("Start");
		const partId = original.parts[0]?.id ?? "";
		const anchor = captureDictationAnchor(original, {
			partId,
			start: 0,
			end: 5,
		});

		const otherDraft = createInputDraft("Other conversation");
		expect(
			insertDraftTextAtCursor(otherDraft, undefined, "stale voice", anchor),
		).toBeUndefined();

		const edited = updateDraftText(original, partId, "Start plus typed");
		const result = insertDraftTextAtCursor(
			edited,
			{ partId, start: 16, end: 16 },
			"voice",
			anchor,
		);
		expect(result?.draft.parts[0]).toMatchObject({
			text: "Start plus typed voice",
		});
	});
});

describe("voice dictation controller lifecycle", () => {
	beforeEach(() => {
		resetDictationStatusCache();
		resetActiveDictationLock();
		FakeMediaRecorder.instances = [];
	});

	afterEach(() => {
		resetDictationStatusCache();
		resetActiveDictationLock();
	});

	it("stops tracks before transcribing, normalizes MIME, and inserts transcript without auto-submitting", async () => {
		const { stream, stopSpy } = makeFakeStream();
		let tracksStoppedBeforeTranscribe = false;
		let observedMime: string | undefined;
		const transcripts: string[] = [];

		const availableStatus: DictationStatusDTO = {
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
			max_audio_bytes: 10 * 1024 * 1024,
		};

		const controller = createDictationController({
			ownerId: "editor-1",
			draftId: "draft-1",
			captureAnchor: () => ({
				draftId: "draft-1",
				partId: "part-1",
				start: 5,
				end: 5,
				originalText: "Hello",
			}),
			onTranscript: (text) => transcripts.push(text),
			env: {
				isSecureContext: () => true,
				getUserMedia: () => async () => stream,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => availableStatus,
				readStatus: async () => availableStatus,
				subscribeStatus: () => () => {},
				transcribeAudio: async (_blob, options) => {
					tracksStoppedBeforeTranscribe = stopSpy.mock.calls.length > 0;
					observedMime = options?.mimeType;
					return { status: "ok", text: "dictated text", backend: "codex_chatgpt" };
				},
			},
		});

		await controller.start();
		expect(controller.getSnapshot().phase).toBe("recording");

		controller.stop();
		await flushMicrotasks();

		expect(tracksStoppedBeforeTranscribe).toBe(true);
		expect(observedMime).toBe("audio/webm");
		expect(transcripts).toEqual(["dictated text"]);
		expect(controller.getSnapshot().phase).toBe("idle");
		controller.dispose();
	});

	it("shows clear inline guidance without requesting mic when unadmitted or insecure context", async () => {
		const getUserMedia = vi.fn();
		const unadmitted: DictationStatusDTO = {
			status: "ok",
			available: false,
			backend: null,
			reason: "not_admitted",
			message:
				"Enable Codex (ChatGPT) in Settings -> Setup Guide to use voice dictation.",
		};
		const c1 = createDictationController({
			ownerId: "editor-unadmitted",
			draftId: "draft-1",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => true,
				getUserMedia: () => getUserMedia,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => unadmitted,
				readStatus: async () => unadmitted,
				subscribeStatus: () => () => {},
			},
		});
		await c1.start();
		expect(c1.getSnapshot().notice).toContain("Settings -> Setup Guide");
		expect(getUserMedia).not.toHaveBeenCalled();
		c1.dispose();

		const available: DictationStatusDTO = {
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
			max_audio_bytes: 10 * 1024 * 1024,
		};
		const c2 = createDictationController({
			ownerId: "editor-http",
			draftId: "draft-2",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => false,
				getUserMedia: () => getUserMedia,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
			},
		});
		await c2.start();
		expect(c2.getSnapshot().notice).toContain("localhost or HTTPS");
		expect(getUserMedia).not.toHaveBeenCalled();
		c2.dispose();
	});

	it("stops returned tracks if cancelled while waiting for permission and enforces single active recorder", async () => {
		let resolveMic!: (stream: MediaStream) => void;
		const { stream: stream1, stopSpy: stopSpy1 } = makeFakeStream();
		const { stream: stream2, stopSpy: stopSpy2 } = makeFakeStream();
		const available: DictationStatusDTO = {
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
			max_audio_bytes: 10 * 1024 * 1024,
		};

		const c1 = createDictationController({
			ownerId: "editor-a",
			draftId: "draft-a",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => true,
				getUserMedia: () => () =>
					new Promise<MediaStream>((resolve) => {
						resolveMic = resolve;
					}),
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
			},
		});

		const startPromise = c1.start();
		expect(c1.getSnapshot().phase).toBe("requesting_permission");
		c1.cancel();
		expect(c1.getSnapshot().phase).toBe("idle");
		resolveMic(stream1);
		await startPromise;
		expect(stopSpy1).toHaveBeenCalledTimes(1);

		// Single active recorder lock across two mounted editors
		const c2 = createDictationController({
			ownerId: "editor-b",
			draftId: "draft-b",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => true,
				getUserMedia: () => async () => stream2,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
			},
		});
		const c3 = createDictationController({
			ownerId: "editor-c",
			draftId: "draft-c",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => true,
				getUserMedia: () => async () => makeFakeStream().stream,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
			},
		});
		await c2.start();
		expect(c2.getSnapshot().phase).toBe("recording");
		await c3.start();
		expect(c2.getSnapshot().phase).toBe("idle");
		expect(stopSpy2).toHaveBeenCalledTimes(1);
		expect(c3.getSnapshot().phase).toBe("recording");
		c1.dispose();
		c2.dispose();
		c3.dispose();
	});

	it("aborts and discards late transcription when draft identity changes mid-transcription", async () => {
		const { stream } = makeFakeStream();
		const available: DictationStatusDTO = {
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
			max_audio_bytes: 10 * 1024 * 1024,
		};
		let resolveTranscribe!: (res: {
			status: "ok";
			text: string;
			backend: "codex_chatgpt";
		}) => void;
		let aborted = false;
		const onTranscript = vi.fn();

		const controller = createDictationController({
			ownerId: "editor-switch",
			draftId: "draft-A",
			captureAnchor: () => undefined,
			onTranscript,
			env: {
				isSecureContext: () => true,
				getUserMedia: () => async () => stream,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
				transcribeAudio: (_blob, options) =>
					new Promise((resolve) => {
						options?.signal?.addEventListener("abort", () => {
							aborted = true;
						});
						resolveTranscribe = resolve;
					}),
			},
		});

		await controller.start();
		controller.stop();
		expect(controller.getSnapshot().phase).toBe("transcribing");

		controller.setDraftId("draft-B");
		expect(aborted).toBe(true);
		expect(controller.getSnapshot().phase).toBe("idle");

		resolveTranscribe({
			status: "ok",
			text: "belongs to A",
			backend: "codex_chatgpt",
		});
		await flushMicrotasks();
		expect(onTranscript).not.toHaveBeenCalled();
		controller.dispose();
	});

	it("reports 'No speech detected.' when upstream returns empty transcript", async () => {
		const { stream } = makeFakeStream();
		const available: DictationStatusDTO = {
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
			max_audio_bytes: 10 * 1024 * 1024,
		};
		const onTranscript = vi.fn();

		const controller = createDictationController({
			ownerId: "editor-empty",
			draftId: "draft-empty",
			captureAnchor: () => undefined,
			onTranscript,
			env: {
				isSecureContext: () => true,
				getUserMedia: () => async () => stream,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
				transcribeAudio: async () => ({
					status: "ok",
					text: "   ",
					backend: "codex_chatgpt",
				}),
			},
		});

		await controller.start();
		controller.stop();
		await flushMicrotasks();
		expect(onTranscript).not.toHaveBeenCalled();
		expect(controller.getSnapshot().notice).toBe("No speech detected.");
		controller.dispose();
	});

	it("preserves newer recording lock when a stale same-editor permission resolves late, prevents double-start during status lookup, and survives StrictMode reconnect", async () => {
		const { stream: staleStream, stopSpy: staleStopSpy } = makeFakeStream();
		const { stream: liveStream, stopSpy: liveStopSpy } = makeFakeStream();
		const { stream: otherStream } = makeFakeStream();
		const available: DictationStatusDTO = {
			status: "ok",
			available: true,
			backend: "codex_chatgpt",
			max_audio_bytes: 10 * 1024 * 1024,
		};

		let resolveFirstMic!: (s: MediaStream) => void;
		let micCalls = 0;
		const editorA = createDictationController({
			ownerId: "editor-same-retry",
			draftId: "draft-retry",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => true,
				getUserMedia: () => () => {
					micCalls += 1;
					if (micCalls === 1) {
						return new Promise<MediaStream>((resolve) => {
							resolveFirstMic = resolve;
						});
					}
					return Promise.resolve(liveStream);
				},
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
			},
		});

		const editorB = createDictationController({
			ownerId: "editor-other",
			draftId: "draft-other",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => true,
				getUserMedia: () => async () => otherStream,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => available,
				readStatus: async () => available,
				subscribeStatus: () => () => {},
			},
		});

		// 1. Editor A starts -> user cancels -> Editor A starts again and records
		const firstAttempt = editorA.start();
		editorA.cancel();
		await editorA.start();
		expect(editorA.getSnapshot().phase).toBe("recording");

		// 2. First (stale) permission resolves late -> must stop ONLY staleStream and NOT release A's active lock
		resolveFirstMic(staleStream);
		await firstAttempt;
		expect(staleStopSpy).toHaveBeenCalledTimes(1);
		expect(liveStopSpy).not.toHaveBeenCalled();
		expect(editorA.getSnapshot().phase).toBe("recording");

		// 3. Editor B starting must still observe A's lock and cancel A cleanly
		await editorB.start();
		expect(editorA.getSnapshot().phase).toBe("idle");
		expect(liveStopSpy).toHaveBeenCalledTimes(1);
		expect(editorB.getSnapshot().phase).toBe("recording");

		// 4. Double-click during uncached status lookup must only start once and respect draft changes mid-await
		let resolveStatus!: (dto: DictationStatusDTO) => void;
		let statusCalls = 0;
		const raceEditor = createDictationController({
			ownerId: "editor-status-race",
			draftId: "draft-1",
			captureAnchor: () => undefined,
			onTranscript: () => {},
			env: {
				isSecureContext: () => true,
				getUserMedia: () => async () => makeFakeStream().stream,
				getMediaRecorderCtor: () => FakeMediaRecorder,
				getCachedStatus: () => undefined,
				readStatus: () => {
					statusCalls += 1;
					return new Promise<DictationStatusDTO>((resolve) => {
						resolveStatus = resolve;
					});
				},
				subscribeStatus: () => () => {},
			},
		});

		const click1 = raceEditor.start();
		const click2 = raceEditor.start();
		expect(statusCalls).toBe(1);
		raceEditor.setDraftId("draft-2");
		resolveStatus(available);
		await Promise.all([click1, click2]);
		expect(raceEditor.getSnapshot().phase).toBe("idle");

		// 5. StrictMode dispose + syncStatus reconnect still works
		raceEditor.dispose();
		raceEditor.syncStatus();
		resolveStatus(available);
		await flushMicrotasks();
		expect(raceEditor.getSnapshot().status).toEqual(available);

		editorA.dispose();
		editorB.dispose();
		raceEditor.dispose();
	});
});

describe("VoiceDictationButton and OrderedInputEditor SSR markup", () => {
	it("renders voice dictation button even when allowAttachments is false and makes zero fetch calls during SSR", () => {
		const originalFetch = globalThis.fetch;
		const fetchSpy = vi.fn();
		globalThis.fetch = fetchSpy as unknown as typeof fetch;
		try {
			const html = renderToStaticMarkup(
				createElement(OrderedInputEditor, {
					value: createInputDraft(""),
					onChange: () => {},
					onSubmit: () => {},
					uploadImage: async () => stubUpload(),
					placeholder: "Write a message",
					allowAttachments: false,
				}),
			);
			expect(html).toContain('data-testid="voice-dictation-button"');
			expect(html).not.toContain('data-testid="session-file-input"');
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("renders recording timer and transcribing states in VoiceDictationButton", () => {
		const noop = () => {};
		const recordingHtml = renderToStaticMarkup(
			createElement(VoiceDictationButton, {
				dictation: {
					status: {
						status: "ok",
						available: true,
						backend: "codex_chatgpt",
						max_audio_bytes: 10 * 1024 * 1024,
					},
					phase: "recording",
					elapsedSeconds: 65,
					notice: undefined,
					clearNotice: noop,
					start: async () => {},
					stop: noop,
					cancel: noop,
				},
			}),
		);
		expect(recordingHtml).toContain("1:05");
		expect(recordingHtml).toContain("Stop voice recording");

		const transcribingHtml = renderToStaticMarkup(
			createElement(VoiceDictationButton, {
				dictation: {
					status: undefined,
					phase: "transcribing",
					elapsedSeconds: 0,
					notice: undefined,
					clearNotice: noop,
					start: async () => {},
					stop: noop,
					cancel: noop,
				},
			}),
		);
		expect(transcribingHtml).toContain("Transcribing…");
		expect(normalizeClientAudioMime("audio/mp4;codecs=mp4a.40.2")).toBe("audio/mp4");
	});
});
