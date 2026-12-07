import { useSyncExternalStore } from "react";

import type { ServerPush } from "../../core";

export type LiveModelActivity = Extract<ServerPush, { kind: "model_activity" }>;
type Listener = () => void;

export type LiveModelActivityStore = {
	append(push: LiveModelActivity): void;
	clear(sessionId: string, modelCallId: string): void;
	clearSession(sessionId: string): void;
	get(sessionId: string, modelCallId: string): LiveModelActivity | undefined;
	subscribe(
		sessionId: string,
		modelCallId: string,
		listener: Listener,
	): () => void;
};

export function createLiveModelActivityStore(): LiveModelActivityStore {
	const state = new Map<string, LiveModelActivity>();
	const listeners = new Map<string, Set<Listener>>();
	const notify = (key: string) => {
		for (const listener of listeners.get(key) ?? []) listener();
	};
	return {
		append(push) {
			const key = activityKey(push.session_id, push.model_call_id);
			if (state.get(key)?.server_message_id === push.server_message_id) return;
			state.set(key, push);
			notify(key);
		},
		clear(sessionId, modelCallId) {
			const key = activityKey(sessionId, modelCallId);
			if (state.delete(key)) notify(key);
		},
		clearSession(sessionId) {
			const prefix = `${sessionId}\0`;
			for (const key of state.keys()) {
				if (!key.startsWith(prefix)) continue;
				state.delete(key);
				notify(key);
			}
		},
		get: (sessionId, modelCallId) =>
			state.get(activityKey(sessionId, modelCallId)),
		subscribe(sessionId, modelCallId, listener) {
			const key = activityKey(sessionId, modelCallId);
			const current = listeners.get(key) ?? new Set<Listener>();
			current.add(listener);
			listeners.set(key, current);
			return () => {
				current.delete(listener);
				if (current.size === 0) listeners.delete(key);
			};
		},
	};
}

export const liveModelActivityStore = createLiveModelActivityStore();

export function useLiveModelActivity(
	sessionId: string,
	modelCallId: string,
): LiveModelActivity | undefined {
	return useSyncExternalStore(
		(listener) =>
			liveModelActivityStore.subscribe(sessionId, modelCallId, listener),
		() => liveModelActivityStore.get(sessionId, modelCallId),
		() => liveModelActivityStore.get(sessionId, modelCallId),
	);
}

function activityKey(sessionId: string, modelCallId: string): string {
	return `${sessionId}\0${modelCallId}`;
}
