import { failedResponse, fatalAdapterError } from "./errors";
import {
	type ModelRetryBackoffPlan,
	type ModelRetryBackoffPolicy,
	planModelRetryBackoff,
} from "./retryBackoff";
import type {
	ModelCancellationToken,
} from "./providers/adapter";
import type {
	ModelExecutionContext,
} from "./call/liveStreamUpdates";
import type {
	ModelResponse,
} from "./response";
import {
	waitForModelRetry,
	modelRetryCheckpoint,
	type ModelRetryWakeTarget,
} from "./retryWait";

export type ModelRetrySleepInput = {
	delay_ms: number;
	attempt: number;
	next_attempt: number;
	plan: ModelRetryBackoffPlan;
	response: ModelResponse;
};

export type ModelRetrySleep = (
	input: ModelRetrySleepInput,
) => Promise<void> | void;

export type ModelRetryExecutionOptions = {
	policy?: ModelRetryBackoffPolicy;
	sleep?: ModelRetrySleep;
	checkpoint?: () => Promise<void>;
	now?: () => number;
};

export type ModelRetryExecutionEvent =
	| { kind: "retry_cancelled"; attempt: number; response: ModelResponse }
	| {
			kind: "attempt_started";
			attempt: number;
	  }
	| {
			kind: "attempt_completed";
			attempt: number;
			response: ModelResponse;
			retry_plan?: ModelRetryBackoffPlan;
	  }
	| {
			kind: "retry_scheduled";
			attempt: number;
			next_attempt: number;
			delay_ms: number;
			plan: ModelRetryBackoffPlan;
			scheduled_at: number;
	  };

export type ModelRetryControllerInput = {
	retry?: ModelRetryExecutionOptions;
	cancellation?: ModelCancellationToken;
	target?: ModelRetryWakeTarget;
	onReschedule?: (retryAt: number) => Promise<void> | void;
	runAttempt(attempt: number): Promise<ModelResponse>;
};

export type ModelRetryExecutionResult = Readonly<{
	response: ModelResponse;
	attempt: number;
}>;

export async function* executeModelRetry(
	input: ModelRetryControllerInput,
): AsyncIterable<ModelRetryExecutionEvent> {
	let attempt = 1;
	while (true) {
		if (
			!(await modelRetryCheckpoint(input.retry?.checkpoint, input.cancellation))
		) {
			yield {
				kind: "retry_cancelled",
				attempt: Math.max(1, attempt - 1),
				response: cancelledRetryResponse(input.cancellation),
			};
			return;
		}
		yield { kind: "attempt_started", attempt };

		const response = await input.runAttempt(attempt);
		const retryPlan = retryPlanForResponse(
			response,
			attempt,
			input.retry?.policy,
		);
		yield retryPlan
			? {
					kind: "attempt_completed",
					attempt,
					response,
					retry_plan: retryPlan,
				}
			: { kind: "attempt_completed", attempt, response };

		if (!retryPlan?.should_retry) return;

		const delayMs = retryPlan.delay_ms ?? 0;
		const nextAttempt = attempt + 1;
		const scheduledAt = (input.retry?.now ?? Date.now)();
		yield {
			kind: "retry_scheduled",
			attempt,
			next_attempt: nextAttempt,
			delay_ms: delayMs,
			plan: retryPlan,
			scheduled_at: scheduledAt,
		};
		const ready = await waitForModelRetry({
			sleepInput: {
				delay_ms: delayMs,
				attempt,
				next_attempt: nextAttempt,
				plan: retryPlan,
				response,
			},
			target: input.target,
			cancellation: input.cancellation,
			checkpoint: input.retry?.checkpoint,
			sleep: input.retry?.sleep,
			now: input.retry?.now,
			startedAt: scheduledAt,
			onReschedule: input.onReschedule,
		});
		if (!ready) {
			yield {
				kind: "retry_cancelled",
				attempt,
				response: cancelledRetryResponse(input.cancellation),
			};
			return;
		}
		attempt = nextAttempt;
	}
}

export async function collectModelRetryResponse(
	events: AsyncIterable<ModelRetryExecutionEvent>,
): Promise<ModelResponse> {
	return (await collectModelRetryResult(events)).response;
}

export async function collectModelRetryResult(
	events: AsyncIterable<ModelRetryExecutionEvent>,
): Promise<ModelRetryExecutionResult> {
	let result: ModelRetryExecutionResult | undefined;
	for await (const event of events) {
		if (
			event.kind === "attempt_completed" ||
			event.kind === "retry_cancelled"
		) {
			result = { response: event.response, attempt: event.attempt };
		}
	}
	return (
		result ?? {
			attempt: 1,
			response: failedResponse(
				fatalAdapterError(
					"Model retry controller did not execute any attempts.",
				),
			),
		}
	);
}

export function modelRetryExecutionContextForAttempt(
	execution: ModelExecutionContext | undefined,
	attempt: number,
): ModelExecutionContext | undefined {
	if (!execution || attempt <= 1) return execution;
	return {
		...execution,
		...(execution.model_call_id
			? { model_call_id: `${execution.model_call_id}.retry_${attempt}` }
			: {}),
		...(execution.operation_id
			? { operation_id: `${execution.operation_id}.retry_${attempt}` }
			: {}),
	};
}

function retryPlanForResponse(
	response: ModelResponse,
	attempt: number,
	policy: ModelRetryBackoffPolicy | undefined,
): ModelRetryBackoffPlan | undefined {
	if (response.status !== "failed" || !response.error) return undefined;
	return planModelRetryBackoff(
		response.error,
		policy ? { attempt, policy } : { attempt },
	);
}

function cancelledRetryResponse(token?: ModelCancellationToken): ModelResponse {
	return failedResponse({
		code: "cancelled",
		message: token?.reason ?? "Model retry cancelled.",
		retryable: false,
	});
}
