import { graphSourceArgs } from "./graphSource";
import {
	hashModelRequest,
	type ModelRecording,
	type ModelRequest,
	type ModelToolCall,
} from "../../../model";
import type { DraftGraph } from "../../../graph";

export type CaptainGraphGeneratorRecordingInput = {
	recordingId: string;
	requestMatchKey: string;
	toolCallId: string;
	graphName: string;
	executionProfile: {
		rerun: "safe" | "conditional" | "not_recommended" | "unknown";
		recovery: "resume" | "restart" | "manual" | "unknown";
		reason: string;
	};
	draftGraph: DraftGraph;
	includeRequestHash?: boolean;
	normalizedRequest?: ModelRequest;
};

export function createCaptainGraphGeneratorRecording(
	input: CaptainGraphGeneratorRecordingInput,
): ModelRecording {
	const request = input.normalizedRequest ?? captainModelRequest(input.requestMatchKey);
	const toolCall: ModelToolCall = {
		tool_call_id: input.toolCallId,
		tool_id: "tool:graph.create",
		arguments_json: graphSourceArgs({ name: input.graphName, execution_profile: input.executionProfile, draft_graph: input.draftGraph }),
	};
	return {
		recording_schema_version: 1,
		recording_id: input.recordingId,
		request_match: {
			provider_id: "recorded",
			model_id: "fixture",
			request_match_key: input.requestMatchKey,
			...(input.includeRequestHash
				? { request_hash: hashModelRequest(request) }
				: {}),
		},
		...(input.includeRequestHash ? { normalized_request: request } : {}),
		stream_events: [
			{ kind: "tool_call_completed", tool_call: toolCall },
			{
				kind: "completed",
				response: { status: "completed", stop_reason: "tool_calls" },
			},
		],
		final_response: {
			status: "completed",
			tool_calls: [toolCall],
			stop_reason: "tool_calls",
		},
	};
}

export function createCaptainGraphGeneratorFollowupRecording(input: {
	recordingId: string;
	requestMatchKey: string;
	assistantMessage: string;
}): ModelRecording {
	return {
		recording_schema_version: 1,
		recording_id: input.recordingId,
		request_match: {
			provider_id: "recorded",
			model_id: "fixture",
			request_match_key: input.requestMatchKey,
		},
		stream_events: [
			{ kind: "text_delta", text: input.assistantMessage },
			{
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			},
		],
		final_response: {
			status: "completed",
			assistant_text: input.assistantMessage,
			stop_reason: "stop",
		},
	};
}

function captainModelRequest(requestMatchKey: string): ModelRequest {
	return {
		model: { provider_id: "recorded", model_id: "fixture" },
		input: [
			{
				kind: "instruction",
				role_hint: "system",
				layer: "base_instructions",
				title: "Captain Graph tool recording",
				text: `Replay the explicit Captain Graph tool action for ${requestMatchKey}.`,
				priority: 0,
			},
		],
		provenance: {
			session_id: "session_fixture_model_replay",
			conversation_id: "conversation_fixture_model_replay",
			turn_id: "turn_fixture_model_replay",
			actor_id: "actor_captain",
		},
		recording: { request_match_key: requestMatchKey },
	};
}
