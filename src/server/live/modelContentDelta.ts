import { type ModelContentDelta, type ModelStreamSink, type ModelToolCallActivity } from "../../model";
import { createContentDeltaPush, createModelActivityPush } from "./pushEvents";
import { type ServerPushBus } from "./serverPushBus";
import { type ShellOutputChunk, type ShellOutputChunkSink } from "../../tools";
import { shellOutputStreamId } from "../readModel/detailDtos";


export type CreateShellContentDeltaPublisherInput = {
	sessionId: string;
	bus?: ServerPushBus;
	now?: () => string;
	serverMessageId?: (chunk: ShellOutputChunk) => string;
};

export function createShellContentDeltaPublisher(
	input: CreateShellContentDeltaPublisherInput,
): ShellOutputChunkSink {
	return (chunk) => publishShellOutputContentDelta(input, chunk);
}

export function publishShellOutputContentDelta(
	input: CreateShellContentDeltaPublisherInput,
	chunk: ShellOutputChunk,
): void {
	if (chunk.text.length === 0) return;
	// One stream per process: stdout and stderr share its sequence, so the page
	// keeps their arrival order. The content kind still names the source stream.
	if (input.bus) {
		input.bus.publish(
			createContentDeltaPush({
				sessionId: input.sessionId,
				serverMessageId:
					input.serverMessageId?.(chunk) ??
					`shell_delta:${chunk.process_ref}:${chunk.sequence}`,
				sentAt: input.now?.(),
				streamId: shellOutputStreamId(chunk.process_ref),
				contentKind:
					chunk.stream === "stdout" ? "shell_stdout" : "shell_stderr",
				sequence: chunk.sequence,
				textDelta: chunk.text,
			}),
		);
	}
}


export type CreateModelContentDeltaPublisherInput = {
	sessionId: string;
	bus?: ServerPushBus;
	now?: () => string;
	serverMessageId?: (delta: ModelContentDelta) => string;
};

export function createModelContentDeltaPublisher(
	input: CreateModelContentDeltaPublisherInput,
): ModelStreamSink {
	return {
		contentDelta: (delta) => publishModelContentDelta(input, delta),
		toolCallStarted: (activity) => publishModelToolCallActivity(input, activity),
	};
}

export function publishModelContentDelta(
	input: CreateModelContentDeltaPublisherInput,
	delta: ModelContentDelta,
): void {
	if (!input.bus || (delta.text_delta.length === 0 && !(delta.message_id && delta.message_phase))) return;
	input.bus.publish(
		createContentDeltaPush({
			sessionId: input.sessionId,
			serverMessageId:
				input.serverMessageId?.(delta) ??
				`model_delta:${delta.model_call_id}:${delta.sequence ?? "unknown"}`,
			sentAt: input.now?.(),
			streamId: delta.stream_id,
			contentKind: delta.content_kind,
			sequence: delta.sequence,
			textDelta: delta.text_delta,
			messageId: delta.message_id,
			messagePhase: delta.message_phase,
		}),
	);
}

export function publishModelToolCallActivity(
	input: CreateModelContentDeltaPublisherInput,
	activity: ModelToolCallActivity,
): void {
	if (!input.bus) return;
	input.bus.publish(
		createModelActivityPush({
			sessionId: input.sessionId,
			serverMessageId: `model_activity:${activity.model_call_id}:${activity.tool_call_id}`,
			sentAt: input.now?.(),
			modelCallId: activity.model_call_id,
			toolCallId: activity.tool_call_id,
			toolId: activity.tool_id,
		}),
	);
}
