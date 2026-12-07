import { selectModelProviderAdapter } from "./adapterFactory";
import { publishModelTextContentDelta } from "./contentDelta";
import { publishModelToolCallStarted } from "./toolCallActivity";
import { applyModelOutputContractValidation } from "./outputContractValidation";
import {
	consumeModelStreamEvent,
	createFinalizerState,
	finalizeModelStreamState,
} from "./streamFinalizer";
import type {
	ModelProviderAdapter,
} from "./providers/adapter";
import type {
	ModelResponse,
	ModelStreamEvent,
} from "./response";
import type {
	StreamModelCallInput,
} from "./call/callPersistence";

/**
 * One model call that is not persisted (Session titles, model web search). The
 * adapter is picked for the request's provider like the durable path picks it:
 * the last registered adapter with that id wins.
 */
export async function generateAuxiliaryModelResponse(
	adapters: readonly ModelProviderAdapter[],
	input: StreamModelCallInput,
): Promise<ModelResponse> {
	const state = createFinalizerState();
	for await (const event of auxiliaryModelEvents(adapters, input)) {
		consumeModelStreamEvent(state, event);
	}
	return applyModelOutputContractValidation(
		input.request,
		finalizeModelStreamState(state),
	);
}

async function* auxiliaryModelEvents(
	adapters: readonly ModelProviderAdapter[],
	input: StreamModelCallInput,
): AsyncIterable<ModelStreamEvent> {
	const selected = selectModelProviderAdapter(
		adapters,
		input.request.model,
	);
	if (!selected.ok) {
		yield {
			kind: "failed",
			error: selected.error,
		};
		return;
	}

	let sequence = 0;
	for await (const event of selected.adapter.stream({
		request: input.request,
		cancellation: input.cancellation,
	})) {
		if (event.kind === "text_delta") {
			await publishModelTextContentDelta({
				request: input.request,
				execution: input.execution,
				sink: input.sink,
				sequence,
				text: event.text,
				messageId: event.message_id,
				messagePhase: event.message_phase,
			});
			sequence += 1;
		}
		if (event.kind === "tool_call_started") {
			await publishModelToolCallStarted({
				request: input.request,
				execution: input.execution,
				sink: input.sink,
				toolCallId: event.tool_call_id,
				toolId: event.tool_id,
			});
		}
		yield event;
	}
}
