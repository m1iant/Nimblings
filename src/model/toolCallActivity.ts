import type {
	ModelExecutionContext,
	ModelStreamSink,
	ModelToolCallActivity,
} from "./call/liveStreamUpdates";
import type {
	ModelRequest,
} from "../modelContext";
import { modelStreamTarget } from "./contentDelta";

export async function publishModelToolCallStarted(input: {
	request: ModelRequest;
	execution?: ModelExecutionContext;
	sink?: ModelStreamSink;
	modelCallId?: string;
	toolCallId: string;
	toolId: string;
}): Promise<void> {
	if (!input.sink?.toolCallStarted) return;
	const activity = createModelToolCallActivity(input);
	if (!activity) return;
	try {
		await input.sink.toolCallStarted(activity);
	} catch {
		// Live activity is transient; durable ModelCall state remains authoritative.
	}
}

function createModelToolCallActivity(input: {
	request: ModelRequest;
	execution?: ModelExecutionContext;
	modelCallId?: string;
	toolCallId: string;
	toolId: string;
}): ModelToolCallActivity | undefined {
	const modelCallId = input.modelCallId ?? input.execution?.model_call_id;
	if (!modelCallId) return undefined;
	return {
		session_id:
			input.execution?.session_id ?? input.request.provenance.session_id,
		model_call_id: modelCallId,
		tool_call_id: input.toolCallId,
		tool_id: input.toolId,
		target: modelStreamTarget(input.request, input.execution),
	};
}
