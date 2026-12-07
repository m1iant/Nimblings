import { sessionExecutionTargetStoppedSync, type StorageReader } from "../../storage";
import { ExecutionIntentionalYieldError, SESSION_RUNTIME_CLOSING_MESSAGE } from "../../execution";
import { wakeModelRetries } from "../../model";
import { waitForSessionExecution, type SessionDbHandle } from "../../storage";
import {
	createModelCancellationController,
	type ModelCancellationToken,
} from "../../model";
import {
	createToolCancellationController,
	type ToolCancellationToken,
} from "../../tools";

export class CaptainExecutionStoppedError extends Error {
	constructor() {
		super("Captain Turn was stopped by the user.");
		this.name = "CaptainExecutionStoppedError";
	}
}

export type CaptainExecutionControlHandle = {
	turnId: string;
	modelCancellation: ModelCancellationToken;
	toolCancellation: ToolCancellationToken;
	waitForStop(): Promise<void>;
	checkpoint(): Promise<void>;
	throwIfStopped(): void;
	readonly paused: boolean;
	readonly stopped: boolean;
	readonly closing: boolean;
};

type CaptainExecutionControlEntry = {
	turnId: string;
	modelCancellation: ReturnType<typeof createModelCancellationController>;
	toolCancellation: ReturnType<typeof createToolCancellationController>;
	pauseRequested: boolean;
	paused: boolean;
	stopped: boolean;
	closing: boolean;
	stopBoundary: Promise<void>;
	resolveStopBoundary: () => void;
	resume?: () => void;
	onPaused: () => Promise<void>;
};

export type CaptainExecutionControlRegistry = {
	register(input: {
		turnId: string;
		onPaused: () => Promise<void>;
	}): CaptainExecutionControlHandle;
	release(turnId: string): void;
	requestPause(turnId: string): "accepted" | "already_paused" | "not_running";
	continue(turnId: string): "continued" | "pause_cancelled" | "not_paused";
	stop(turnId: string): boolean;
	shutdown(turnId: string): boolean;
	state(
		turnId: string,
	): "running" | "pausing" | "paused" | "stopped" | "not_running";
};

export function createCaptainExecutionControlRegistry(db?: StorageReader): CaptainExecutionControlRegistry {
	const entries = new Map<string, CaptainExecutionControlEntry>();

	return {
		register(input) {
			if (entries.has(input.turnId)) {
				throw new Error(`Captain Turn ${input.turnId} is already executing.`);
			}
			let resolveStopBoundary!: () => void;
			const stopBoundary = new Promise<void>((resolve) => {
				resolveStopBoundary = resolve;
			});
			const entry: CaptainExecutionControlEntry = {
				turnId: input.turnId,
				modelCancellation: createModelCancellationController(),
				toolCancellation: createToolCancellationController(),
				pauseRequested: false,
				paused: false,
				stopped: false,
				closing: false,
				stopBoundary,
				resolveStopBoundary,
				onPaused: input.onPaused,
			};
			entries.set(input.turnId, entry);
			return {
				turnId: input.turnId,
				modelCancellation: entry.modelCancellation,
				toolCancellation: entry.toolCancellation,
				waitForStop() {
					return entry.stopBoundary;
				},
				async checkpoint() {
					if (entry.closing) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
					if (db) await waitForSessionExecution(db, { stopped: () => entry.closing || entry.stopped || sessionExecutionTargetStoppedSync(db, { turn_id: entry.turnId }) });
					if (entry.closing) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
					if (entry.stopped) throw new CaptainExecutionStoppedError();
					if (!entry.pauseRequested) return;
					if (!entry.paused) {
						entry.paused = true;
						await entry.onPaused();
					}
					await new Promise<void>((resolve) => {
						entry.resume = resolve;
						if (!entry.pauseRequested || entry.stopped || entry.closing) resolve();
					});
					entry.resume = undefined;
					if (entry.closing) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
					if (entry.stopped) throw new CaptainExecutionStoppedError();
				},
				throwIfStopped() {
					if (entry.stopped) throw new CaptainExecutionStoppedError();
				},
				get paused() {
					return entry.paused;
				},
				get stopped() {
					return entry.stopped;
				},
				get closing() { return entry.closing; },
			};
		},
		release(turnId) {
			entries.delete(turnId);
		},
		shutdown(turnId) {
			const entry = entries.get(turnId);
			if (!entry || entry.closing) return false;
			entry.closing = true;
			entry.modelCancellation.abort("shutdown");
			// These waits have their own shutdown owners. In particular, a host
			// close must never become questionnaire cancellation or Flow Stop.
			const specialWait = db?.sqlite.prepare(`SELECT 1 FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
				WHERE COALESCE(model.turn_id,tool.direct_turn_id)=? AND operation.operation_status NOT IN ('finished','crashed') AND tool.tool_id IN ('tool:user.input_request','tool:graph.run','tool:agent.spawn') LIMIT 1`).get(turnId);
			if (!specialWait) entry.toolCancellation.abort("host_closing");
			entry.resume?.();
			wakeModelRetries({session_id:db?.session.session_id,turn_id:turnId},"checkpoint");
			return true;
		},
		requestPause(turnId) {
			const entry = entries.get(turnId);
			if (!entry || entry.stopped) return "not_running";
			if (entry.paused || entry.pauseRequested) return "already_paused";
			entry.pauseRequested = true;
			wakeModelRetries({session_id:db?.session.session_id,turn_id:turnId},"checkpoint");
			return "accepted";
		},
		continue(turnId) {
			const entry = entries.get(turnId);
			if (!entry || entry.stopped || !entry.pauseRequested) return "not_paused";
			const wasPaused = entry.paused;
			entry.pauseRequested = false;
			entry.paused = false;
			entry.resume?.();
			return wasPaused ? "continued" : "pause_cancelled";
		},
		stop(turnId) {
			const entry = entries.get(turnId);
			if (!entry || entry.stopped) return false;
			entry.stopped = true;
			entry.pauseRequested = false;
			entry.modelCancellation.abort("cancelled");
			entry.toolCancellation.abort("interrupted");
			entry.resolveStopBoundary();
			entry.resume?.();
			return true;
		},
		state(turnId) {
			const entry = entries.get(turnId);
			if (!entry) return "not_running";
			if (entry.stopped) return "stopped";
			if (entry.paused) return "paused";
			if (entry.pauseRequested) return "pausing";
			return "running";
		},
	};
}
