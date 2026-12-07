import {
	SHELL_CONSOLE_OUTPUT_BYTES,
	type ServerPush,
	ShellConsoleOutputBuffer,
	type ShellConsoleOutputState,
	shellConsoleOutputText,
} from "../../core";

type ContentDeltaPush = Extract<ServerPush, { kind: "content_delta" }>;
type Listener = () => void;

type LiveShellConsole = {
	readonly text: string;
	readonly truncated: boolean;
	/** True until a snapshot is applied, or when chunks were missed and the snapshot must be read again. */
	readonly needsSnapshot: boolean;
};

type StreamState = {
	buffer?: ShellConsoleOutputBuffer;
	/** Chunks that arrived before the snapshot or after a gap, by their first sequence. */
	pending: Map<number, { end: number; text: string }>;
	missed: boolean;
	view: LiveShellConsole;
};

export const EMPTY_LIVE_SHELL_CONSOLE: LiveShellConsole = { text: "", truncated: false, needsSnapshot: true };

/**
 * Running Shell output on the page. A stream starts from the snapshot route
 * (the server's buffer plus the sequence of its next chunk) and continues with
 * content_delta chunks in sequence order; a duplicate is dropped and a gap
 * asks for a new snapshot. The buffer cuts long output exactly as the server
 * does, so the running view matches the saved one. Only streams a component
 * watches are kept.
 */
export function createShellConsoleStore(input: {
	notificationScheduler?: (flush: () => void) => void;
	releaseScheduler?: (release: () => void) => void;
} = {}) {
	const release = input.releaseScheduler ?? ((run: () => void) => setTimeout(run, 0));
	const states = new Map<string, StreamState>();
	const listeners = new Map<string, Set<Listener>>();
	const pending = new Set<string>();
	const schedule = input.notificationScheduler ?? scheduleNotification;
	let scheduled = false;

	const notify = (key: string) => {
		pending.add(key);
		if (scheduled) return;
		scheduled = true;
		schedule(() => {
			scheduled = false;
			const keys = [...pending];
			pending.clear();
			for (const changed of keys) for (const listener of listeners.get(changed) ?? []) listener();
		});
	};

	const refresh = (state: StreamState) => {
		const shown = state.buffer ? shellConsoleOutputText(state.buffer.state()) : undefined;
		state.view = {
			text: shown?.text ?? "",
			truncated: shown?.truncated ?? false,
			needsSnapshot: !state.buffer || state.missed,
		};
	};

	const drain = (state: StreamState) => {
		const buffer = state.buffer;
		if (!buffer) return;
		for (;;) {
			const next = buffer.state().next_sequence;
			let applied = false;
			for (const [start, chunk] of state.pending) {
				if (chunk.end < next) {
					state.pending.delete(start);
				} else if (start === next) {
					buffer.push(chunk.text, chunk.end);
					state.pending.delete(start);
					applied = true;
				} else if (start < next) {
					// Part of a merged chunk is already in the buffer; it cannot be split.
					state.pending.delete(start);
					state.missed = true;
				}
			}
			if (!applied) break;
		}
		if (state.pending.size > 0) state.missed = true;
	};

	return {
		append(push: ContentDeltaPush): void {
			if (push.content_kind !== "shell_stdout" && push.content_kind !== "shell_stderr") return;
			if (push.sequence === undefined) return;
			const key = streamKey(push.session_id, push.stream_id);
			const state = states.get(key);
			if (!state) return;
			const start = push.first_sequence ?? push.sequence;
			// The first chunk of a command needs no snapshot.
			if (!state.buffer && start === 0) state.buffer = new ShellConsoleOutputBuffer(SHELL_CONSOLE_OUTPUT_BYTES);
			state.pending.set(start, { end: push.sequence, text: push.text_delta });
			drain(state);
			refresh(state);
			notify(key);
		},
		applySnapshot(sessionId: string, streamId: string, snapshot: ShellConsoleOutputState): void {
			const key = streamKey(sessionId, streamId);
			const state = states.get(key) ?? newState();
			states.set(key, state);
			const current = state.buffer?.state().next_sequence;
			if (current === undefined || current < snapshot.next_sequence || state.missed) {
				state.buffer = new ShellConsoleOutputBuffer(SHELL_CONSOLE_OUTPUT_BYTES, snapshot);
				state.missed = false;
			}
			drain(state);
			refresh(state);
			notify(key);
		},
		get(sessionId: string, streamId: string): LiveShellConsole {
			return states.get(streamKey(sessionId, streamId))?.view ?? EMPTY_LIVE_SHELL_CONSOLE;
		},
		subscribe(sessionId: string, streamId: string, listener: Listener): () => void {
			const key = streamKey(sessionId, streamId);
			if (!states.has(key)) states.set(key, newState());
			const set = listeners.get(key) ?? new Set<Listener>();
			set.add(listener);
			listeners.set(key, set);
			return () => {
				set.delete(listener);
				if (set.size > 0) return;
				// A component that resubscribes right away keeps what it already has.
				release(() => {
					if ((listeners.get(key)?.size ?? 0) > 0) return;
					listeners.delete(key);
					states.delete(key);
				});
			};
		},
		clearSession(sessionId: string): void {
			const prefix = `${sessionId}\0`;
			for (const key of states.keys()) {
				if (!key.startsWith(prefix)) continue;
				states.set(key, newState());
				notify(key);
			}
		},
	};
}

type ShellConsoleStore = ReturnType<typeof createShellConsoleStore>;

export const shellConsoleStore = createShellConsoleStore();

function newState(): StreamState {
	return { pending: new Map(), missed: false, view: EMPTY_LIVE_SHELL_CONSOLE };
}

function streamKey(sessionId: string, streamId: string): string {
	return `${sessionId}\0${streamId}`;
}

function scheduleNotification(flush: () => void) {
	if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
		window.requestAnimationFrame(() => flush());
		return;
	}
	flush();
}
