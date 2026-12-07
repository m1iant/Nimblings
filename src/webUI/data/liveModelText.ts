import { useSyncExternalStore } from "react";

import type { ServerPush } from "../../core";

type ModelTextDeltaPush = Extract<ServerPush, { kind: "content_delta" }>;
type Listener = () => void;
type NotificationScheduler = (flush: () => void, delayMs: number) => void;

export type LiveModelMessage = {
	id: string;
	/** Readable reasoning summary streamed before the message or tool call it precedes. */
	kind?: "reasoning";
	phase?: "commentary" | "final_answer";
	text: string;
};

export type LiveModelTextSnapshot = {
	/** Visible assistant text only; reasoning summaries are in `messages`. */
	readonly text: string;
	readonly messages: readonly LiveModelMessage[];
	/** Local receipt time of accepted visible text, never a provider liveness claim. */
	readonly lastVisibleDeltaAt?: number;
	/** Server clock, used only to order against durable phase timestamps. */
	readonly lastVisibleDeltaSentAt?: number;
	/** Server clock of the latest readable reasoning summary chunk. */
	readonly lastReasoningDeltaSentAt?: number;
};

type LiveModelTextState = {
	text: string;
	messages: LiveModelMessage[];
	snapshot: LiveModelTextSnapshot;
	serverMessageIds: Set<string>;
	lastSequence?: number;
};

export type LiveModelTextStore = {
	append(push: ModelTextDeltaPush): void;
	clear(sessionId: string, streamId: string): void;
	clearSession(sessionId: string): void;
	get(sessionId: string, streamId: string): string;
	getSnapshot(sessionId: string, streamId: string): LiveModelTextSnapshot;
	subscribe(
		sessionId: string,
		streamId: string,
		listener: Listener,
	): () => void;
};

const DEFAULT_MAX_STREAM_TEAMMATES = 8 * 1024 * 1024;
const EMPTY_SNAPSHOT: LiveModelTextSnapshot = { text: "", messages: [] };

export function modelTextStreamId(modelCallId: string): string {
	return `model:${modelCallId}:text`;
}

export function createLiveModelTextStore(
	input: {
		maxStreamCharacters?: number;
		notificationScheduler?: NotificationScheduler;
		now?: () => number;
	} = {},
): LiveModelTextStore {
	const maxStreamCharacters = Math.max(
		1,
		Math.floor(input.maxStreamCharacters ?? DEFAULT_MAX_STREAM_TEAMMATES),
	);
	const stateByKey = new Map<string, LiveModelTextState>();
	const now = input.now ?? (() => Date.now());
	const listenersByKey = new Map<string, Set<Listener>>();
	const pendingNotificationKeys = new Set<string>();
	const notificationScheduler =
		input.notificationScheduler ?? scheduleModelTextNotification;
	let notificationScheduled = false;

	const notify = (key: string, textLength: number) => {
		pendingNotificationKeys.add(key);
		if (notificationScheduled) return;
		notificationScheduled = true;
		notificationScheduler(() => {
			notificationScheduled = false;
			const keys = [...pendingNotificationKeys];
			pendingNotificationKeys.clear();
			for (const pendingKey of keys) notifyKeyNow(pendingKey);
		}, modelTextNotificationDelay(textLength));
	};
	const notifyKeyNow = (key: string) => {
		pendingNotificationKeys.delete(key);
		for (const listener of listenersByKey.get(key) ?? []) listener();
	};

	return {
		append(push) {
			const reasoning = push.content_kind === "model_reasoning";
			if (!reasoning && push.content_kind !== "model_text") return;
			if (push.text_delta.length === 0 && !(push.message_id && push.message_phase)) return;
			if (reasoning && !push.message_id) return;
			const key = streamKey(push.session_id, push.stream_id);
			const current = stateByKey.get(key) ?? {
				text: "",
				messages: [],
				snapshot: EMPTY_SNAPSHOT,
				serverMessageIds: new Set<string>(),
			};
			if (current.serverMessageIds.has(push.server_message_id)) return;
			if (
				push.sequence !== undefined &&
				current.lastSequence !== undefined &&
				push.sequence < current.lastSequence
			) {
				return;
			}
			const nextText = reasoning ? current.text : `${current.text}${push.text_delta}`;
			const streamedTeammates = current.messages.reduce((total, message) => total + message.text.length, 0) + push.text_delta.length;
			if (streamedTeammates > maxStreamCharacters) return;
			current.text = nextText;
			const messageId = push.message_id ?? "legacy";
			const messageIndex = current.messages.findIndex((message) => message.id === messageId);
			if (push.text_delta.length === 0 && messageIndex < 0) return;
			current.messages = messageIndex >= 0
				? current.messages.map((message, index) => index === messageIndex
					? { ...message, phase: push.message_phase ?? message.phase, text: message.text + push.text_delta }
					: message)
				: [...current.messages, {
					id: messageId, ...(reasoning ? { kind: "reasoning" as const } : {}), phase: push.message_phase, text: push.text_delta,
				}];
			const visibleDelta = !reasoning && push.text_delta.trim().length > 0;
			current.snapshot = {
				text: nextText,
				messages: current.messages,
				lastVisibleDeltaAt: visibleDelta ? now() : current.snapshot.lastVisibleDeltaAt,
				lastVisibleDeltaSentAt: visibleDelta ? Date.parse(push.sent_at) : current.snapshot.lastVisibleDeltaSentAt,
				lastReasoningDeltaSentAt: reasoning && push.text_delta.length > 0
					? Date.parse(push.sent_at) : current.snapshot.lastReasoningDeltaSentAt,
			};
			current.serverMessageIds.add(push.server_message_id);
			if (push.sequence !== undefined) current.lastSequence = push.sequence;
			stateByKey.set(key, current);
			notify(key, streamedTeammates);
		},
		clear(sessionId, streamId) {
			const key = streamKey(sessionId, streamId);
			if (!stateByKey.delete(key)) return;
			notifyKeyNow(key);
		},
		clearSession(sessionId) {
			const prefix = `${sessionId}\0`;
			for (const key of stateByKey.keys()) {
				if (!key.startsWith(prefix)) continue;
				stateByKey.delete(key);
				notifyKeyNow(key);
			}
		},
		get: (sessionId, streamId) =>
			stateByKey.get(streamKey(sessionId, streamId))?.text ?? "",
		getSnapshot: (sessionId, streamId) =>
			stateByKey.get(streamKey(sessionId, streamId))?.snapshot ??
			EMPTY_SNAPSHOT,
		subscribe(sessionId, streamId, listener) {
			const key = streamKey(sessionId, streamId);
			let listeners = listenersByKey.get(key);
			if (!listeners) {
				listeners = new Set();
				listenersByKey.set(key, listeners);
			}
			listeners.add(listener);
			return () => {
				listeners?.delete(listener);
				if (listeners?.size === 0) listenersByKey.delete(key);
			};
		},
	};
}

export const liveModelTextStore = createLiveModelTextStore();

export function useLiveModelTextSnapshot(
	sessionId: string,
	modelCallId: string,
): LiveModelTextSnapshot {
	const streamId = modelTextStreamId(modelCallId);
	return useSyncExternalStore(
		(listener) => liveModelTextStore.subscribe(sessionId, streamId, listener),
		() => liveModelTextStore.getSnapshot(sessionId, streamId),
		() => liveModelTextStore.getSnapshot(sessionId, streamId),
	);
}

function streamKey(sessionId: string, streamId: string): string {
	return `${sessionId}\0${streamId}`;
}

function modelTextNotificationDelay(textLength: number): number {
	if (textLength >= 64 * 1024) return 160;
	if (textLength >= 32 * 1024) return 100;
	if (textLength >= 16 * 1024) return 50;
	return 0;
}

function scheduleModelTextNotification(flush: () => void, delayMs: number) {
	if (
		typeof window !== "undefined" &&
		typeof window.requestAnimationFrame === "function"
	) {
		if (delayMs > 0) window.setTimeout(flush, delayMs);
		else window.requestAnimationFrame(() => flush());
		return;
	}
	flush();
}
