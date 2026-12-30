import { type ServerPush, LIVE_SILENCE_TIMEOUT_MS } from "../../core";
import { networkRetryDelay } from "./networkRetry";

export type LiveStatus =
	| "Live"
	| "Refreshing"
	| "Reconnecting"
	| "Reload needed"
	| "Snapshot"
	| "Offline";
type LiveSource = {
	close(): void;
	addEventListener(type: string, listener: (event: Event) => void): void;
};

/** One connection and retry timer. A closed/frozen source can never publish into its replacement. */
export function createLiveConnection(input: {
	sessionId: string;
	initialCursor?: string;
	onCursorChange?(cursor: string | undefined): void;
	connect(url: string): LiveSource;
	status(status: LiveStatus): void;
	refresh(): Promise<unknown>;
	push(push: ServerPush): void;
	clear(): void;
}) {
	let source: LiveSource | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;
	let silenceTimer: ReturnType<typeof setTimeout> | undefined;
	let cursor: string | undefined = input.initialCursor;
	const setCursor = (next: string | undefined) => {
		cursor = next;
		input.onCursorChange?.(next);
	};
	let frozen = false;
	let disposed = false;
	let connected = false;
	let failures = 0;
	let epoch = 0;
	let refreshFailures = 0;
	let refreshing = false;
	let refreshQueued = false;
	const clearTimer = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};
	const clearRefreshTimer = () => {
		if (refreshTimer !== undefined) clearTimeout(refreshTimer);
		refreshTimer = undefined;
	};
	const clearSilenceTimer = () => {
		if (silenceTimer !== undefined) clearTimeout(silenceTimer);
		silenceTimer = undefined;
	};
	const close = () => {
		epoch++;
		connected = false;
		clearRefreshTimer();
		clearSilenceTimer();
		const old = source;
		source = undefined;
		old?.close();
	};
	const refresh = () => {
		if (frozen || disposed) return;
		if (refreshing) {
			refreshQueued = true;
			return;
		}
		clearRefreshTimer();
		refreshing = true;
		const startedAtEpoch = epoch;
		if (connected) input.status("Refreshing");
		void Promise.resolve()
			.then(input.refresh)
			.then(
				() => {
					if (frozen || disposed || startedAtEpoch !== epoch) return;
					refreshFailures = 0;
					if (connected) input.status("Live");
				},
				() => {
					if (frozen || disposed || startedAtEpoch !== epoch) return;
					input.status("Reconnecting");
					refreshTimer = setTimeout(
						refresh,
						networkRetryDelay(++refreshFailures),
					);
				},
			)
			.finally(() => {
				refreshing = false;
				if (refreshQueued) {
					refreshQueued = false;
					if (!frozen && !disposed) refresh();
				}
			});
	};
	const open = () => {
		if (disposed || frozen || source) return;
		clearTimer();
		input.status("Reconnecting");
		const suffix = cursor
			? `?after_server_message_id=${encodeURIComponent(cursor)}`
			: "";
		let current: LiveSource;
		try {
			current = input.connect(
				`/sessions/${encodeURIComponent(input.sessionId)}/live${suffix}`,
			);
		} catch {
			timer = setTimeout(open, networkRetryDelay(++failures));
			return;
		}
		source = current;
		const owns = () => source === current && !frozen && !disposed;
		const reconnect = () => {
			if (!owns()) return;
			close();
			input.status("Reconnecting");
			timer = setTimeout(open, networkRetryDelay(++failures));
		};
		const received = () => {
			if (!owns()) return;
			clearSilenceTimer();
			silenceTimer = setTimeout(() => {
				if (!owns()) return;
				close();
				// Silence already waited; preserve native-error failures without adding backoff.
				open();
			}, LIVE_SILENCE_TIMEOUT_MS);
		};
		received();
		current.addEventListener("open", () => {
			if (!owns()) return;
			connected = true;
			failures = 0;
			received();
			refresh();
		});
		for (const kind of [
			"target_updated",
			"content_delta",
			"model_activity",
			"heartbeat",
			"server_notice",
		] as const) {
			current.addEventListener(kind, (raw) => {
				if (!owns()) return;
				received();
				let push: ServerPush;
				try {
					push = JSON.parse((raw as MessageEvent<string>).data) as ServerPush;
				} catch {
					return;
				}
				if (
					!push ||
					push.session_id !== input.sessionId ||
					typeof push.server_message_id !== "string"
				)
					return;
				if (push.kind === "heartbeat") return;
				setCursor(push.server_message_id);
				if (push.kind === "server_notice") {
					input.clear();
					setCursor(undefined);
					input.status("Reload needed");
					refresh();
				} else input.push(push);
			});
		}
		// Native EventSource does not expose SSE comments; construction anchors the deadline.
		current.addEventListener("message", received);
		current.addEventListener("error", reconnect);
	};
	open();
	return {
		refresh,
		freeze() {
			frozen = true;
			clearTimer();
			close();
			input.status("Snapshot");
		},
		resume() {
			if (disposed) return;
			frozen = false;
			open();
			refresh();
		},
		online() {
			if (!frozen) {
				open();
				if (connected) refresh();
			}
		},
		offline() {
			if (frozen || disposed) return;
			clearTimer();
			close();
			input.status("Offline");
		},
		dispose() {
			disposed = true;
			clearTimer();
			close();
		},
	};
}
