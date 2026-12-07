import type { SessionStopPreviewDTO, SessionStopRouteBody } from "../../server";
import { describeStopResult } from "./sessionStopView";

type Kind = "stop" | "kill";

/**
 * The order of a Session Stop or Kill: read what it would do, ask, and only a confirm sends the command. Cancel sends nothing.
 * The client command id is made when the preview opens and kept until the box closes, so a Confirm whose answer was lost and
 * pressed again is the same command and cannot apply twice. Cancel is for before the command is sent; once it is sent, Cancel does
 * nothing and the answer is always handled.
 */
export type SessionStopFlowRunState =
	| { phase: "idle" }
	| { phase: "loading"; kind: Kind }
	| { phase: "error"; kind: Kind; message: string }
	| { phase: "confirming"; kind: Kind; preview: SessionStopPreviewDTO; clientCommandId: string; error?: string }
	| { phase: "submitting"; kind: Kind; preview: SessionStopPreviewDTO; clientCommandId: string }
	| { phase: "done"; kind: Kind; tone: "ok" | "error"; text: string };

export type SessionStopFlowRunDeps = {
	readPreview(kind: Kind): Promise<SessionStopPreviewDTO>;
	post(kind: Kind, clientCommandId: string): Promise<SessionStopRouteBody>;
	newCommandId(): string;
	/** Called after a command has been answered, for the page to read again. */
	onAnswered?: (body: SessionStopRouteBody) => void;
};

export type SessionStopFlowRun = {
	readonly state: SessionStopFlowRunState;
	subscribe(listener: (state: SessionStopFlowRunState) => void): () => void;
	open(kind: Kind): Promise<void>;
	confirm(): Promise<void>;
	cancel(): void;
	dismiss(): void;
};

export function createSessionStopFlowRun(deps: SessionStopFlowRunDeps): SessionStopFlowRun {
	let state: SessionStopFlowRunState = { phase: "idle" };
	const listeners = new Set<(state: SessionStopFlowRunState) => void>();
	let generation = 0;
	const set = (next: SessionStopFlowRunState) => {
		state = next;
		for (const listener of listeners) listener(next);
	};
	const message = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
	return {
		get state() { return state; },
		subscribe(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		async open(kind) {
			const mine = ++generation;
			set({ phase: "loading", kind });
			try {
				const preview = await deps.readPreview(kind);
				if (mine !== generation) return;
				set({ phase: "confirming", kind, preview, clientCommandId: deps.newCommandId() });
			} catch (error) {
				if (mine !== generation) return;
				set({ phase: "error", kind, message: message(error, "Could not read the preview of what this would do.") });
			}
		},
		async confirm() {
			const current = state;
			if (current.phase !== "confirming" || current.preview.kill_in_progress) return;
			const mine = generation;
			set({ phase: "submitting", kind: current.kind, preview: current.preview, clientCommandId: current.clientCommandId });
			try {
				const body = await deps.post(current.kind, current.clientCommandId);
				if (mine !== generation) return;
				const result = describeStopResult(body);
				set({ phase: "done", kind: current.kind, ...result });
				deps.onAnswered?.(body);
			} catch (error) {
				if (mine !== generation) return;
				set({ phase: "confirming", kind: current.kind, preview: current.preview, clientCommandId: current.clientCommandId, error: message(error, "The request failed.") });
			}
		},
		cancel() {
			// Once the command is on its way it cannot be taken back, so its answer (or its failure) must still be shown and the
			// page read again: Cancel does nothing then, and the box keeps Cancel greyed.
			if (state.phase === "submitting") return;
			generation++;
			set({ phase: "idle" });
		},
		dismiss() {
			if (state.phase === "done" || state.phase === "error") set({ phase: "idle" });
		},
	};
}

/**
 * Release all: for each queue a Stop or Kill held, read its current snapshot and release it. A queue that cannot be released
 * (stale, gone) is reported and the others still go ahead.
 */
export async function releaseHeldQueues(input: {
	scopes: readonly string[];
	readSnapshotSeq(scope: string): Promise<number>;
	release(scope: string, snapshotEventSeq: number): Promise<void>;
}): Promise<{ released: string[]; failed: Array<{ scope: string; message: string }> }> {
	const released: string[] = [];
	const failed: Array<{ scope: string; message: string }> = [];
	for (const scope of input.scopes) {
		try {
			await input.release(scope, await input.readSnapshotSeq(scope));
			released.push(scope);
		} catch (error) {
			failed.push({ scope, message: error instanceof Error ? error.message : "Could not release the queue." });
		}
	}
	return { released, failed };
}
