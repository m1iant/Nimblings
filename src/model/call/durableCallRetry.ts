import { TurnSteerSelectionStaleError, getTurnSteerSelection, setTurnSteerSelection } from "../../core";
import { prepareModelRequestForDispatch } from "../../modelContext";
import { failedResponse } from "../errors";
import { type ModelResponse } from "../response";
import {
	type ModelRetryExecutionEvent,
	collectModelRetryResponse,
	executeModelRetry,
	modelRetryExecutionContextForAttempt,
} from "../retryExecution";
import { type ModelRetryState, attachModelRetryEpisode } from "../retryState";
import {
	type DurableGenerateModelWithRetryInput,
	type DurableStreamModelCallInput,
	type ModelCallIds,
	type ModelCallPersistence,
} from "./callPersistence";
import { generateDurableModel, throwIfHostClosing } from "./durableCall";
import { toJsonValue } from "./providerDebugArtifacts";


/** A new attempt started: no longer waiting, so the wait times go. */
export function retryStateAttemptStarted(state: ModelRetryState, modelCallId: string): ModelRetryState {
	const { retry_at: _, not_before: __, ...previous } = state;
	return { ...previous, current_model_call_id: modelCallId, attempts_started: state.attempts_started + 1, phase: "retrying" };
}

/** The wake time moved (for example after the host resumed a wait). */
export function retryStateRescheduled(state: ModelRetryState, retryAt: number): ModelRetryState {
	return { ...state, retry_at: new Date(retryAt).toISOString() };
}

/** A retry was scheduled; the first one opens the episode under the failed call's id. */
export function retryStateWaiting(
	state: ModelRetryState | undefined,
	failedModelCallId: string,
	event: Extract<ModelRetryExecutionEvent, { kind: "retry_scheduled" }>,
): ModelRetryState {
	return {
		...(state ?? { episode_id: failedModelCallId, first_model_call_id: failedModelCallId, current_model_call_id: failedModelCallId, first_failed_at: new Date(event.scheduled_at).toISOString(), attempts_started: 1 }),
		phase: "waiting", retry_at: new Date(event.scheduled_at + event.delay_ms).toISOString(),
		...(event.plan.not_before_ms === undefined ? {} : { not_before: new Date(event.scheduled_at + event.plan.not_before_ms).toISOString() }),
	};
}

/** The episode ended; the wait times go. */
export function retryStateClosed(state: ModelRetryState, closeReason: NonNullable<ModelRetryState["close_reason"]>): ModelRetryState {
	const { retry_at: _, not_before: __, ...previous } = state;
	return { ...previous, phase: "closed", close_reason: closeReason };
}

/** Why the episode ended, from the attempt that ended it or the cancelled wait. */
export function retryCloseReason(
	event: Extract<ModelRetryExecutionEvent, { kind: "attempt_completed" | "retry_cancelled" }>,
): NonNullable<ModelRetryState["close_reason"]> {
	return event.response.status === "completed" ? "succeeded" : event.response.status === "cancelled" || event.response.status === "interrupted" ? "cancelled" : event.kind === "attempt_completed" && event.retry_plan?.reason === "attempts_exhausted" ? "exhausted" : "permanent_failure";
}


export async function* generateDurableModelRetryEvents(
	input: DurableGenerateModelWithRetryInput,
): AsyncIterable<ModelRetryExecutionEvent> {
	throwIfHostClosing(input);
	let request = input.request;
	let currentIds: ModelCallIds | undefined;
	let state: ModelRetryState | undefined;
	const persistence: ModelCallPersistence = {
		resolveModelSelection: input.persistence.resolveModelSelection?.bind(input.persistence),
		allocateIds: (value) => input.persistence.allocateIds(value),
		writeArtifact: (value) => input.persistence.writeArtifact(value),
		async appendEvent(event) {
			await input.persistence.appendEvent(event);
			if (event.event_type === "model.model_call.started") {
				currentIds = { model_call_id: event.model_call_id, operation_id: event.operation_id };
				if (state) state = retryStateAttemptStarted(state, event.model_call_id);
			}
		},
	};
	const writeState = async () => {
		if (!state || !currentIds || !request.provenance.turn_id) return;
		await input.persistence.appendEvent({ event_type: "model.model_call.retry_state", ...currentIds, provenance: request.provenance, payload: toJsonValue(state, "Model retry state") });
	};
	const controllerInput = {
		retry: input.retry, cancellation: input.cancellation, target: input.request.provenance,
		async onReschedule(retryAt: number) {
			if (state?.phase !== "waiting") return;
			state = retryStateRescheduled(state, retryAt);
			await writeState();
		},
		async runAttempt(attempt: number) {
			const previousId = currentIds?.model_call_id;
			let refreshed = attempt > 1 && Boolean(input.prepareRetryRequest);
			while (true) {
				if (refreshed && input.prepareRetryRequest) request = await input.prepareRetryRequest(request, attempt);
				throwIfHostClosing(input);
				if (input.cancellation?.aborted) return failedResponse({code:"cancelled",message:"Model retry cancelled.",retryable:false});
				const attemptInput = attemptDurableGenerateInput({ ...input, request, persistence }, attempt, refreshed ? undefined : previousId);
				if (state) attachModelRetryEpisode(attemptInput.request, state.episode_id);
				try { return await generateDurableModel(attemptInput); }
				catch (error) {
					if (!(error instanceof TurnSteerSelectionStaleError) || !input.prepareRetryRequest || !currentIds) throw error;
					// A first start that never committed belongs to the outer Turn owner:
					// it can settle an existing answer after the last Guide is cancelled.
					// Failed start admission rolled back; refresh the same attempt identity.
					refreshed = true;
					await input.retry?.checkpoint?.();
				}
			}
		},
	};
	try {
		for await (const event of executeModelRetry(controllerInput)) {
			if (event.kind === "retry_cancelled") throwIfHostClosing(input);
			if (event.kind === "retry_scheduled" && currentIds) {
				state = retryStateWaiting(state, currentIds.model_call_id, event);
				await writeState();
			} else if (state && (event.kind === "retry_cancelled" || (event.kind === "attempt_completed" && !event.retry_plan?.should_retry))) {
				state = retryStateClosed(state, retryCloseReason(event));
				await writeState();
			}
			yield event;
		}
	} catch (error) {
		if (state && state.phase !== "closed") {
			state = retryStateClosed(state, input.cancellation?.aborted ? "cancelled" : "permanent_failure");
			await writeState();
		}
		throw error;
	}
}

export async function generateDurableModelWithRetry(
	input: DurableGenerateModelWithRetryInput,
): Promise<ModelResponse> {
	return collectModelRetryResponse(generateDurableModelRetryEvents(input));
}

function attemptDurableGenerateInput(
	input: DurableGenerateModelWithRetryInput,
	attempt: number,
	previousModelCallId?: string,
): DurableStreamModelCallInput {
	const attemptInput: DurableStreamModelCallInput = {
		request: input.request,
		prepareRequest: input.prepareRequest,
		adapter: input.adapter,
		persistence: input.persistence,
		shouldYieldForHostClose: input.shouldYieldForHostClose,
	};
	const execution = modelRetryExecutionContextForAttempt(
		input.execution,
		attempt,
	);
	const selection = getTurnSteerSelection(input.request);
	if (selection && attempt > 1 && previousModelCallId) {
		const request = prepareModelRequestForDispatch(input.request);
		setTurnSteerSelection(request, { ...selection, retry_of_model_call_id: previousModelCallId });
		attemptInput.request = request;
	}
	if (execution) attemptInput.execution = execution;
	if (input.cancellation) attemptInput.cancellation = input.cancellation;
	if (input.sink) attemptInput.sink = input.sink;
	if (input.imageResolver) attemptInput.imageResolver = input.imageResolver;
	if (input.persistProviderDebugPayloads !== undefined) {
		attemptInput.persistProviderDebugPayloads =
			input.persistProviderDebugPayloads;
	}
	return attemptInput;
}
