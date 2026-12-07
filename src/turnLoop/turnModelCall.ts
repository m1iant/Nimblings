import {
	type DurableGenerateModelWithRetryInput,
	type ModelResponse,
	failedResponse,
	fatalAdapterError,
	generateDurableModelRetryEvents,
	modelRetryExecutionContextForAttempt,
} from "../model";

/** Collect one owner's ordinary durable call without changing its retry inputs. */
export async function callTurnModel(
	input: DurableGenerateModelWithRetryInput & { noAttemptsMessage: string },
) {
	let response: ModelResponse | undefined;
	let attempt = 1;
	let attemptsStarted = 0;
	for await (const event of generateDurableModelRetryEvents(input)) {
		if (event.kind === "attempt_started") {
			attemptsStarted += 1;
		}
		if (event.kind === "attempt_completed" || event.kind === "retry_cancelled") {
			response = event.response;
			attempt = event.attempt;
		}
	}
	const terminalExecution = modelRetryExecutionContextForAttempt(
		input.execution,
		Math.max(1, attemptsStarted),
	);
	return {
		response: response ?? failedResponse(fatalAdapterError(input.noAttemptsMessage)),
		attempt,
		attemptsStarted,
		modelCallId: terminalExecution?.model_call_id,
		operationId: terminalExecution?.operation_id,
	};
}
