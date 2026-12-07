import {
	type ModelCancellationReason,
	type ModelCancellationToken,
	createModelCancellationController,
} from "../../model";
import {
	type ToolCancellationToken,
	createToolCancellationController,
} from "../../tools";

export type FlowRunAINodeModelCancellationScope = {
	flowRunId: string;
	nodeRunId: string;
	turnId: string;
};

export type FlowRunNodeRunToolCancellationScope = {
	flowRunId: string;
	nodeRunId: string;
};

export class FlowRunStoppedError extends Error {
	constructor() {
		super("FlowRun execution was stopped while paused.");
		this.name = "FlowExecutionStoppedError";
	}
}

export type FlowRunModelCancellationRegistry = {
	tokenForAINodeTurn(
		scope: FlowRunAINodeModelCancellationScope,
	): ModelCancellationToken;
	toolTokenForAINodeTurn(
		scope: FlowRunAINodeModelCancellationScope,
	): ToolCancellationToken;
	toolTokenForNodeRun(
		scope: FlowRunNodeRunToolCancellationScope,
	): ToolCancellationToken;
	releaseAINodeTurn(scope: FlowRunAINodeModelCancellationScope): void;
	releaseNodeRunTool(scope: FlowRunNodeRunToolCancellationScope): void;
	requestPause(input: {
		flowRunId: string;
		pauseEventId?: string;
		onQuiescent?: () => Promise<void> | void;
	}): void;
	checkpointAINodeTurn(
		scope: FlowRunAINodeModelCancellationScope,
	): Promise<void>;
	checkpointNodeRunTool(scope: FlowRunNodeRunToolCancellationScope): Promise<void>;
	continueFlowRun(input: { flowRunId: string; pauseEventId?: string }): boolean;
	pauseQuiescent(input: { flowRunId: string }): boolean;
	pauseRequested(input: { flowRunId: string }): boolean;
	/** Something the pause waited on has ended (for example a node execution): try settling it again. */
	retryPauseSettle(input: { flowRunId: string }): void;
	cancelFlowRun(input: {
		flowRunId: string;
		reason?: ModelCancellationReason;
	}): number;
	interruptAINodeTurn(
		input: FlowRunAINodeModelCancellationScope & {
			reason?: ModelCancellationReason;
		},
	): boolean;
	activeCount(input?: { flowRunId?: string }): number;
	cancelAll?(input?: { reason?: ModelCancellationReason }): number;
	bindReplayCancellationSignal?(signal: AbortSignal): void;
};

export function createInMemoryFlowRunModelCancellationRegistry(input?: {
	replayCancellationSignal?: AbortSignal;
}): FlowRunModelCancellationRegistry {
	return new InMemoryFlowRunModelCancellationRegistry(
		input?.replayCancellationSignal,
	);
}

class InMemoryFlowRunModelCancellationRegistry
	implements FlowRunModelCancellationRegistry
{
	private replayCancellationRequested = false;
	private replayCancellationCleanup: (() => void) | undefined;
	private readonly tokensByFlowRun = new Map<
		string,
		Map<string, ReturnType<typeof createModelCancellationController>>
	>();
	private readonly toolTokensByFlowRun = new Map<
		string,
		Map<string, ReturnType<typeof createToolCancellationController>>
	>();
	private readonly executionScopesByFlowRun = new Map<
		string,
		Map<
			string,
			{
				parked: boolean;
				resume?: () => void;
			}
		>
	>();
	private readonly pauseStatesByFlowRun = new Map<
		string,
		{
			requested: boolean;
			stopped: boolean;
			pauseEventId?: string;
			onQuiescent?: () => Promise<void> | void;
			quiescencePromise?: Promise<void>;
		}
	>();

	constructor(replayCancellationSignal?: AbortSignal) {
		if (replayCancellationSignal) {
			this.bindReplayCancellationSignal(replayCancellationSignal);
		}
	}

	tokenForAINodeTurn(
		scope: FlowRunAINodeModelCancellationScope,
	): ModelCancellationToken {
		this.ensureExecutionScope(scope);
		let flowRunTokens = this.tokensByFlowRun.get(scope.flowRunId);
		if (!flowRunTokens) {
			flowRunTokens = new Map();
			this.tokensByFlowRun.set(scope.flowRunId, flowRunTokens);
		}
		const key = cancellationKey(scope);
		let token = flowRunTokens.get(key);
		if (!token) {
			token = createModelCancellationController();
			flowRunTokens.set(key, token);
			if (this.replayCancellationRequested) token.abort("shutdown");
		}
		return token;
	}

	toolTokenForAINodeTurn(
		scope: FlowRunAINodeModelCancellationScope,
	): ToolCancellationToken {
		return this.toolTokenForKey(scope.flowRunId, cancellationKey(scope));
	}

	toolTokenForNodeRun(
		scope: FlowRunNodeRunToolCancellationScope,
	): ToolCancellationToken {
		return this.toolTokenForKey(scope.flowRunId, nodeRunToolKey(scope));
	}

	private toolTokenForKey(
		flowRunId: string,
		key: string,
	): ToolCancellationToken {
		let flowRunTokens = this.toolTokensByFlowRun.get(flowRunId);
		if (!flowRunTokens) {
			flowRunTokens = new Map();
			this.toolTokensByFlowRun.set(flowRunId, flowRunTokens);
		}
		let token = flowRunTokens.get(key);
		if (!token) {
			token = createToolCancellationController();
			flowRunTokens.set(key, token);
			if (this.replayCancellationRequested) token.abort("cancelled");
		}
		return token;
	}

	releaseAINodeTurn(scope: FlowRunAINodeModelCancellationScope): void {
		const flowRunTokens = this.tokensByFlowRun.get(scope.flowRunId);
		const toolTokens = this.toolTokensByFlowRun.get(scope.flowRunId);
		const key = cancellationKey(scope);
		flowRunTokens?.delete(key);
		toolTokens?.delete(key);
		if (flowRunTokens?.size === 0) this.tokensByFlowRun.delete(scope.flowRunId);
		if (toolTokens?.size === 0) {
			this.toolTokensByFlowRun.delete(scope.flowRunId);
		}
		const executionScopes = this.executionScopesByFlowRun.get(scope.flowRunId);
		const executionScope = executionScopes?.get(key);
		executionScope?.resume?.();
		executionScopes?.delete(key);
		if (executionScopes?.size === 0) {
			this.executionScopesByFlowRun.delete(scope.flowRunId);
		}
		// A Turn that let go without parking (its node execution returned on a
		// durable stop, or its late model reply was discarded) also counts toward
		// the pause becoming quiescent.
		void this.notifyPauseQuiescent(scope.flowRunId);
		this.releaseFinishedPauseState(scope.flowRunId);
	}

	releaseNodeRunTool(scope: FlowRunNodeRunToolCancellationScope): void {
		const toolTokens = this.toolTokensByFlowRun.get(scope.flowRunId);
		const key = nodeRunToolKey(scope);
		toolTokens?.delete(key);
		if (toolTokens?.size === 0) {
			this.toolTokensByFlowRun.delete(scope.flowRunId);
		}
		const executionScopes = this.executionScopesByFlowRun.get(scope.flowRunId);
		const executionScope = executionScopes?.get(key);
		executionScope?.resume?.();
		executionScopes?.delete(key);
		if (executionScopes?.size === 0) {
			this.executionScopesByFlowRun.delete(scope.flowRunId);
		}
		void this.notifyPauseQuiescent(scope.flowRunId);
		this.releaseFinishedPauseState(scope.flowRunId);
	}

	requestPause(input: {
		flowRunId: string;
		pauseEventId?: string;
		onQuiescent?: () => Promise<void> | void;
	}): void {
		const existing = this.pauseStatesByFlowRun.get(input.flowRunId);
		if (existing) {
			if (!existing.stopped) {
				// The earlier Pause was continued while an execution stayed alive and
				// kept this state: a Pause request now is a new generation.
				if (!existing.requested) existing.pauseEventId = input.pauseEventId;
				if (
					(input.pauseEventId || existing.pauseEventId) &&
					input.pauseEventId !== existing.pauseEventId
				) {
					return;
				}
				existing.requested = true;
				existing.pauseEventId ??= input.pauseEventId;
				if (input.onQuiescent) existing.onQuiescent = input.onQuiescent;
				void this.notifyPauseQuiescent(input.flowRunId);
			}
			return;
		}
		this.pauseStatesByFlowRun.set(input.flowRunId, {
			requested: true,
			stopped: false,
			pauseEventId: input.pauseEventId,
			onQuiescent: input.onQuiescent,
		});
		void this.notifyPauseQuiescent(input.flowRunId);
	}

	async checkpointAINodeTurn(
		scope: FlowRunAINodeModelCancellationScope,
	): Promise<void> {
		await this.checkpointExecutionScope(
			scope.flowRunId,
			cancellationKey(scope),
		);
	}

	async checkpointNodeRunTool(
		scope: FlowRunNodeRunToolCancellationScope,
	): Promise<void> {
		await this.checkpointExecutionScope(scope.flowRunId, nodeRunToolKey(scope));
	}

	private async checkpointExecutionScope(
		flowRunId: string,
		key: string,
	): Promise<void> {
		const executionScope = this.ensureExecutionScopeByKey(flowRunId, key);
		const pauseState = this.pauseStatesByFlowRun.get(flowRunId);
		if (pauseState?.stopped) throw new FlowRunStoppedError();
		if (!pauseState?.requested) {
			executionScope.parked = false;
			return;
		}

		executionScope.parked = true;
		await this.notifyPauseQuiescent(flowRunId);
		await new Promise<void>((resolve) => {
			executionScope.resume = resolve;
			const current = this.pauseStatesByFlowRun.get(flowRunId);
			if (!current?.requested || current.stopped) resolve();
		});
		executionScope.resume = undefined;
		executionScope.parked = false;
		if (this.pauseStatesByFlowRun.get(flowRunId)?.stopped) {
			throw new FlowRunStoppedError();
		}
	}

	continueFlowRun(input: {
		flowRunId: string;
		pauseEventId?: string;
	}): boolean {
		const pauseState = this.pauseStatesByFlowRun.get(input.flowRunId);
		if (!pauseState || pauseState.stopped || !pauseState.requested)
			return false;
		if (
			(input.pauseEventId || pauseState.pauseEventId) &&
			input.pauseEventId !== pauseState.pauseEventId
		) {
			return false;
		}
		pauseState.requested = false;
		for (const scope of this.executionScopesByFlowRun
			.get(input.flowRunId)
			?.values() ?? []) {
			scope.parked = false;
			scope.resume?.();
		}
		this.releaseFinishedPauseState(input.flowRunId);
		return true;
	}

	pauseQuiescent(input: { flowRunId: string }): boolean {
		if (!this.pauseStatesByFlowRun.get(input.flowRunId)?.requested)
			return false;
		for (const scope of this.executionScopesByFlowRun
			.get(input.flowRunId)
			?.values() ?? []) {
			if (!scope.parked) return false;
		}
		const executionScopes = this.executionScopesByFlowRun.get(input.flowRunId);
		for (const key of this.toolTokensByFlowRun.get(input.flowRunId)?.keys() ??
			[]) {
			if (!key.endsWith(":node_run_tool")) continue;
			const nodeRunId = key.slice(0, -":node_run_tool".length);
			const representedByAiScope = [...(executionScopes?.keys() ?? [])].some(
				(scopeKey) => scopeKey.startsWith(`${nodeRunId}:`),
			);
			if (!representedByAiScope) return false;
		}
		return true;
	}

	pauseRequested(input: { flowRunId: string }): boolean {
		return this.pauseStatesByFlowRun.get(input.flowRunId)?.requested ?? false;
	}

	retryPauseSettle(input: { flowRunId: string }): void {
		this.notifyPauseQuiescent(input.flowRunId).catch((error) => {
			console.error("[nimblings] Retrying the Flow pause settle failed:", error);
		});
	}

	cancelFlowRun(input: {
		flowRunId: string;
		reason?: ModelCancellationReason;
	}): number {
		const pauseState = this.pauseStatesByFlowRun.get(input.flowRunId) ?? {
			requested: false,
			stopped: false,
		};
		pauseState.requested = false;
		pauseState.stopped = true;
		this.pauseStatesByFlowRun.set(input.flowRunId, pauseState);
		for (const scope of this.executionScopesByFlowRun
			.get(input.flowRunId)
			?.values() ?? []) {
			scope.resume?.();
		}
		const flowRunTokens = this.tokensByFlowRun.get(input.flowRunId);
		const toolTokens = this.toolTokensByFlowRun.get(input.flowRunId);
		if (!flowRunTokens && !toolTokens) {
			this.releaseFinishedPauseState(input.flowRunId);
			return 0;
		}
		let aborted = 0;
		for (const token of flowRunTokens?.values() ?? []) {
			if (token.abort(input.reason ?? "cancelled")) aborted += 1;
		}
		for (const token of toolTokens?.values() ?? []) {
			if (
				token.abort(
					input.reason === "interrupted" ? "interrupted" : "cancelled",
				)
			) {
				aborted += 1;
			}
		}
		return aborted;
	}

	interruptAINodeTurn(
		input: FlowRunAINodeModelCancellationScope & {
			reason?: ModelCancellationReason;
		},
	): boolean {
		const token = this.tokensByFlowRun
			.get(input.flowRunId)
			?.get(cancellationKey(input));
		const toolToken = this.toolTokensByFlowRun
			.get(input.flowRunId)
			?.get(cancellationKey(input));
		const modelAborted = token?.abort(input.reason ?? "interrupted") ?? false;
		const toolAborted =
			toolToken?.abort(
				input.reason === "cancelled" ? "cancelled" : "interrupted",
			) ?? false;
		return modelAborted || toolAborted;
	}

	activeCount(input?: { flowRunId?: string }): number {
		if (input?.flowRunId) {
			return (
				(this.tokensByFlowRun.get(input.flowRunId)?.size ?? 0) +
				(this.toolTokensByFlowRun.get(input.flowRunId)?.size ?? 0)
			);
		}
		let count = 0;
		for (const flowRunTokens of this.tokensByFlowRun.values()) {
			count += flowRunTokens.size;
		}
		for (const flowRunTokens of this.toolTokensByFlowRun.values()) {
			count += flowRunTokens.size;
		}
		return count;
	}

	cancelAll(input: { reason?: ModelCancellationReason } = {}): number {
		let aborted = 0;
		for (const flowRunId of new Set([
			...this.tokensByFlowRun.keys(),
			...this.toolTokensByFlowRun.keys(),
		])) {
			aborted += this.cancelFlowRun({
				flowRunId: flowRunId,
				reason: input.reason ?? "shutdown",
			});
		}
		return aborted;
	}

	bindReplayCancellationSignal(signal: AbortSignal): void {
		this.replayCancellationCleanup?.();
		this.replayCancellationCleanup = undefined;
		const cancel = () => {
			this.replayCancellationRequested = true;
			this.cancelAll({ reason: "shutdown" });
		};
		if (signal.aborted) {
			cancel();
			return;
		}
		signal.addEventListener("abort", cancel, { once: true });
		this.replayCancellationCleanup = () =>
			signal.removeEventListener("abort", cancel);
	}

	private ensureExecutionScope(scope: FlowRunAINodeModelCancellationScope): {
		parked: boolean;
		resume?: () => void;
	} {
		return this.ensureExecutionScopeByKey(
			scope.flowRunId,
			cancellationKey(scope),
		);
	}

	private ensureExecutionScopeByKey(
		flowRunId: string,
		key: string,
	): {
		parked: boolean;
		resume?: () => void;
	} {
		let flowRunScopes = this.executionScopesByFlowRun.get(flowRunId);
		if (!flowRunScopes) {
			flowRunScopes = new Map();
			this.executionScopesByFlowRun.set(flowRunId, flowRunScopes);
		}
		let executionScope = flowRunScopes.get(key);
		if (!executionScope) {
			executionScope = { parked: false };
			flowRunScopes.set(key, executionScope);
		}
		return executionScope;
	}

	private releaseFinishedPauseState(flowRunId: string): void {
		const pauseState = this.pauseStatesByFlowRun.get(flowRunId);
		if (!pauseState) return;
		if (pauseState.requested) return;
		if ((this.executionScopesByFlowRun.get(flowRunId)?.size ?? 0) > 0) return;
		if ((this.toolTokensByFlowRun.get(flowRunId)?.size ?? 0) > 0) return;
		this.pauseStatesByFlowRun.delete(flowRunId);
	}

	private notifyPauseQuiescent(flowRunId: string): Promise<void> {
		const pauseState = this.pauseStatesByFlowRun.get(flowRunId);
		if (
			!pauseState?.requested ||
			pauseState.stopped ||
			!pauseState.onQuiescent ||
			!this.pauseQuiescent({ flowRunId: flowRunId })
		) {
			return Promise.resolve();
		}
		if (!pauseState.quiescencePromise) {
			// One attempt at a time. A refused attempt (a sibling node was still
			// ready, or an operation had not yet ended) must not use up the pause:
			// the next quiescent moment tries again. Settling is idempotent.
			const attempt: Promise<void> = Promise.resolve().then(async () => {
				try {
					const settling = pauseState.onQuiescent?.();
					if (settling) await settling;
				} finally {
					// Cleared in the same step as the attempt, leaving no gap.
					if (pauseState.quiescencePromise === attempt) {
						pauseState.quiescencePromise = undefined;
					}
				}
			});
			pauseState.quiescencePromise = attempt;
		}
		return pauseState.quiescencePromise;
	}
}

function cancellationKey(scope: FlowRunAINodeModelCancellationScope): string {
	return `${scope.nodeRunId}:${scope.turnId}`;
}

function nodeRunToolKey(scope: FlowRunNodeRunToolCancellationScope): string {
	return `${scope.nodeRunId}:node_run_tool`;
}
