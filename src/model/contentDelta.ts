import type {
	ModelContentDelta,
	ModelExecutionContext,
	ModelStreamSink,
} from "./call/liveStreamUpdates";
import type {
	ModelRequest,
} from "../modelContext";

const MODEL_TEXT_CONTENT_KIND = "model_text" as const;

export type CreateModelTextContentDeltaInput = {
	request: ModelRequest;
	execution?: ModelExecutionContext;
	modelCallId?: string;
	sequence: number;
	text: string;
	messageId?: string;
	messagePhase?: "commentary" | "final_answer";
	/** Defaults to assistant text; reasoning summaries stream on their own kind. */
	contentKind?: "model_text" | "model_reasoning";
};

export type PublishModelTextContentDeltaInput =
	CreateModelTextContentDeltaInput & {
		sink?: ModelStreamSink;
	};

function modelTextContentStreamId(modelCallId: string): string {
	return `model:${modelCallId}:text`;
}

export function modelStreamTarget(
	request: ModelRequest,
	execution?: ModelExecutionContext,
): ModelContentDelta["target"] {
	return {
		conversation_id: request.provenance.conversation_id,
		turn_id: request.provenance.turn_id,
		actor_id: execution?.owner_actor_id ?? request.provenance.actor_id,
		flow_run_id: request.provenance.flow_run_id,
		node_run_id: request.provenance.node_run_id,
		graph_version_id: request.provenance.graph_version_id,
		graph_node_id: request.provenance.graph_node_id,
	};
}

function createModelTextContentDelta(
	input: CreateModelTextContentDeltaInput,
): ModelContentDelta | undefined {
	const modelCallId = input.modelCallId ?? input.execution?.model_call_id;
	if (!modelCallId || (input.text.length === 0 && !(input.messageId && input.messagePhase))) return undefined;
	return {
		session_id:
			input.execution?.session_id ?? input.request.provenance.session_id,
		model_call_id: modelCallId,
		stream_id: modelTextContentStreamId(modelCallId),
		content_kind: input.contentKind ?? MODEL_TEXT_CONTENT_KIND,
		text_delta: input.text,
		...(input.messageId ? { message_id: input.messageId } : {}),
		...(input.messagePhase ? { message_phase: input.messagePhase } : {}),
		text: input.text,
		target: modelStreamTarget(input.request, input.execution),
		sequence: input.sequence,
	};
}

export async function publishModelTextContentDelta(
	input: PublishModelTextContentDeltaInput,
): Promise<void> {
	if (!input.sink?.contentDelta) return;
	const delta = createModelTextContentDelta(input);
	if (!delta) return;
	try {
		await input.sink.contentDelta(delta);
	} catch {
		// Best-effort live painting must not change ModelCall source-of-truth.
	}
}
