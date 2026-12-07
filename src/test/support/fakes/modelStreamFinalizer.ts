import {
	consumeModelStreamEvent,
	createFinalizerState,
	finalizeModelStreamState,
	type ModelResponse,
	type ModelStreamEvent,
} from "../../../model";

export async function finalizeModelStream(
	events: AsyncIterable<ModelStreamEvent> | Iterable<ModelStreamEvent>,
): Promise<ModelResponse> {
	const state = createFinalizerState();
	for await (const event of events) {
		consumeModelStreamEvent(state, event);
	}
	return finalizeModelStreamState(state);
}
