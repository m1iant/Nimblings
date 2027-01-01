import {
	resolveModelLimits,
} from "../core";
import { capModelRetryAttempts } from "../model";
import {
	contextItemIsRequired,
	estimateContextItemTokens,
	estimateModelRequestInputTokens,
	fitModelRequestToBudget,
} from "../modelContext";
import type {
	ModelProviderRef,
	ModelRequest,
	ModelResponse,
	ModelRetryExecutionOptions,
} from "../model";
import {
	modelRetryExecutionContextForAttempt,
} from "../model";
import { contextItemIds, requestFitsBudget, selectContextCompactionRequest } from "./contextCompaction";
import { callTurnModel } from "./turnModelCall";
import { mapTurnCompactionError, readTurnCompactionResponse } from "./turnCompaction";
import type {
	CaptainProjectContext,
} from "./captainProjectContext";
import {
	CaptainModelCallError,
	type CaptainTurnService,
	type CaptainTurnServiceConfig,
	type CaptainTurnServiceInput,
	buildCaptainModelRequest,
	interpretCaptainResponse,
} from "./captainModelRequest";

export function createCaptainService(
	baseConfig: CaptainTurnServiceConfig,
): CaptainTurnService {
	const limits = baseConfig.limits ?? resolveModelLimits(baseConfig.model);
	const config: CaptainTurnServiceConfig = { ...baseConfig, limits };
	return {
		model: config.model,
		limits,
		inference: config.inference,
		supportsTurnSteer: true,
		resolveProjectContext: (input) => resolveProjectContext(config, input),
		async runTurn(input) {
			let budgetInput = input;
			let request = buildCaptainModelRequest(config, {
				...input,
				// A caller that resolved the project context (even to nothing) owns that snapshot for this request.
				projectContext: Object.hasOwn(input, "projectContext") ? input.projectContext : await resolveProjectContext(config, input),
			});
			const durableInput = {
				request,
				prepareRequest(selected: ModelRequest) {
					// Never drops history: a request whose history no longer fits throws history_exceeds_budget and the Turn compacts.
					request = fitModelRequestToBudget(selected, {
						...budgetInput.contextCalibration?.(selected.model),
						imageMissing: config.imageResolver?.imageMissing,
						requiredItemIds: budgetInput.contextRequiredItemIds,
					});
					return request;
				},
				adapter: config.adapter,
				persistence: config.persistence,
				imageResolver: config.imageResolver,
				execution: {
					session_id: input.sessionId,
					owner_actor_id: input.requestedBy.actorId,
					model_call_id: input.modelCallId,
				},
				sink: config.modelStreamSink,
				cancellation: input.modelCancellation ?? config.modelCancellation,
				shouldYieldForHostClose: input.shouldYieldForHostClose,
				persistProviderDebugPayloads: config.persistProviderDebugPayloads,
			};
			const interpret = (response: ModelResponse, modelCallId?: string) => {
				try { return interpretCaptainResponse(response, modelCallId); }
				catch (error) {
					if (error instanceof CaptainModelCallError && error.modelError?.code === "provider_context_length") error.contextInputTokens = estimateModelRequestInputTokens(request, config.imageResolver?.imageMissing);
					throw error;
				}
			};
			const terminal = await callTurnModel({
				...durableInput,
				retry: { ...remainingCaptainModelRetry(config.modelRetry ?? {}, input.maxModelAttempts), checkpoint: input.executionCheckpoint },
				...(input.refreshRetryContext ? { prepareRetryRequest: async () => {
					const refreshed = { ...input, ...await input.refreshRetryContext?.() };
					budgetInput = refreshed;
					return buildCaptainModelRequest(config, { ...refreshed,
						projectContext: Object.hasOwn(refreshed, "projectContext") ? refreshed.projectContext : await resolveProjectContext(config, refreshed) });
				} } : {}),
				noAttemptsMessage: "Model retry controller did not execute any attempts.",
			});
			const terminalModelCallId = modelRetryExecutionContextForAttempt(
				durableInput.execution,
				terminal.attempt,
			)?.model_call_id;
			return interpret(terminal.response, terminalModelCallId);
		},
		async compactContext(input) {
			const request = buildCaptainModelRequest(config, {
				...input,
				projectContext: Object.hasOwn(input, "projectContext") ? input.projectContext : await resolveProjectContext(config, input),
			});
			const calibration = (model: ModelProviderRef) => input.contextCalibration?.(model) ?? {};
			const selected = selectContextCompactionRequest({
				request,
				latestResponseIds: input.latestResponseIds,
				afterContextFailure: input.afterContextFailure,
				fits: (candidate) => requestFitsBudget(config.persistence.resolveModelSelection?.(candidate) ?? candidate, calibration, config.imageResolver?.imageMissing),
			});
			if (selected.kind === "failed") return selected;
			const retained = new Set(input.retainItemIds);
			for (const item of selected.leftOut) for (const id of contextItemIds(item)) retained.add(id);
			// Reminders the runtime adds (Graph repair, read progress) are not history.
			const summarised = request.input.filter((item) => item.layer === "owning_actor_history" && !RUNTIME_REMINDER_REFS.has(item.provenance?.ref ?? "") &&
				!selected.leftOut.has(item) && !contextItemIds(item).some((id) => retained.has(id)));
			// The current message is restated in every request; a checkpoint needs earlier history beside it.
			if (!summarised.some((item) => !contextItemIsRequired(item))) {
				return { kind: "failed", reason: "there is no earlier history to summarise" };
			}
			const execution = {
				session_id: input.sessionId,
				owner_actor_id: input.requestedBy.actorId,
				model_call_id: input.modelCallId,
			};
			let terminal: Awaited<ReturnType<typeof callTurnModel>>;
			try {
				terminal = await callTurnModel({
					request: selected.compactionRequest,
					prepareRequest: (candidate: ModelRequest) => fitModelRequestToBudget(candidate, { ...calibration(candidate.model), imageMissing: config.imageResolver?.imageMissing }),
					adapter: config.adapter,
					persistence: config.persistence,
					imageResolver: config.imageResolver,
					execution,
					sink: config.modelStreamSink,
					cancellation: input.modelCancellation ?? config.modelCancellation,
					shouldYieldForHostClose: input.shouldYieldForHostClose,
					persistProviderDebugPayloads: config.persistProviderDebugPayloads,
					retry: { ...remainingCaptainModelRetry(config.modelRetry ?? {}, input.maxModelAttempts), checkpoint: input.executionCheckpoint },
					noAttemptsMessage: "Model retry controller did not execute any attempts.",
				});
			} catch (error) {
				return mapTurnCompactionError(error, false);
			}
			const checkpoint = readTurnCompactionResponse(terminal.response,
				(response) => `the compaction call ended ${response.status}${response.error?.message ? `: ${response.error.message}` : ""}`);
			if (checkpoint.kind === "failed") return checkpoint;
			const { checkpointText } = checkpoint;
			return {
				kind: "compacted",
				checkpointText,
				modelCallId: modelRetryExecutionContextForAttempt(execution, terminal.attempt)?.model_call_id,
				sourceItemIds: summarised.flatMap((item) => contextItemIds(item).slice(0, 1)),
				sourceTokens: summarised.reduce((sum, item) => sum + estimateContextItemTokens(item, config.imageResolver?.imageMissing), 0),
				retainedItemIds: [...retained],
			};
		},
	};
}

const RUNTIME_REMINDER_REFS = new Set(["captain-graph-repair", "runtime-tool-read-progress"]);

async function resolveProjectContext(
	config: Pick<
		CaptainTurnServiceConfig,
		"projectContext" | "projectContextProvider"
	>,
	input: CaptainTurnServiceInput,
): Promise<CaptainProjectContext | undefined> {
	const value =
		(await config.projectContextProvider?.({
			sessionId: input.sessionId,
			projectRoot: input.projectRoot,
			messageText: input.messageText,
			requestedBy: input.requestedBy,
			modelCallId: input.modelCallId,
		})) ?? config.projectContext;
	if (typeof value === "string") {
		const text = value.trim();
		return text ? { text } : undefined;
	}
	if (!value?.text.trim()) return undefined;
	return { ...value, text: value.text.trim() };
}

function remainingCaptainModelRetry(retry: ModelRetryExecutionOptions, remaining: number | undefined): ModelRetryExecutionOptions {
	if (remaining === undefined) return retry;
	if (!Number.isSafeInteger(remaining) || remaining < 1) throw new Error("Captain ModelCall attempt budget is exhausted.");
	return { ...retry, policy: { ...retry.policy, max_attempts: capModelRetryAttempts(retry.policy, remaining) } };
}
