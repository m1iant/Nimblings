
import { type JsonValue, type ServerPush, serverPushSchema } from "../../core";
import { stableJson } from "../../storage";
import type { ServerPushReadModelHint, ServerPushRuntimeRef } from "../bootstrap/contextTypes";

export function createTargetUpdatedPush(input: {
	sessionId: string;
	serverMessageId: string;
	sentAt?: string;
	latestEventSeq: number;
	affectedTargets: ServerPushRuntimeRef[];
	affectedRefs?: ServerPushRuntimeRef[];
	readModelHints: ServerPushReadModelHint[];
}): ServerPush {
	return serverPushSchema.parse({
		kind: "target_updated",
		session_id: input.sessionId,
		server_message_id: input.serverMessageId,
		sent_at: input.sentAt ?? new Date().toISOString(),
		latest_event_seq: input.latestEventSeq,
		affected_targets: input.affectedTargets,
		affected_refs: input.affectedRefs,
		read_model_hints: input.readModelHints,
	});
}

export function createContentDeltaPush(input: {
	sessionId: string;
	serverMessageId: string;
	sentAt?: string;
	streamId: string;
	contentKind: "model_text" | "model_reasoning" | "shell_stdout" | "shell_stderr";
	sequence?: number;
	/** Set when a push carries several merged chunks: the sequence of the first one. */
	firstSequence?: number;
	textDelta: string;
	messageId?: string;
	messagePhase?: "commentary" | "final_answer";
}): ServerPush {
	return serverPushSchema.parse({
		kind: "content_delta",
		session_id: input.sessionId,
		server_message_id: input.serverMessageId,
		sent_at: input.sentAt ?? new Date().toISOString(),
		stream_id: input.streamId,
		content_kind: input.contentKind,
		sequence: input.sequence,
		...(input.firstSequence !== undefined && input.firstSequence !== input.sequence
			? { first_sequence: input.firstSequence }
			: {}),
		text_delta: input.textDelta,
		...(input.messageId ? { message_id: input.messageId } : {}),
		...(input.messagePhase ? { message_phase: input.messagePhase } : {}),
	});
}

export function createModelActivityPush(input: {
	sessionId: string;
	serverMessageId: string;
	sentAt?: string;
	modelCallId: string;
	toolCallId: string;
	toolId: string;
}): ServerPush {
	return serverPushSchema.parse({
		kind: "model_activity",
		session_id: input.sessionId,
		server_message_id: input.serverMessageId,
		sent_at: input.sentAt ?? new Date().toISOString(),
		model_call_id: input.modelCallId,
		tool_call_id: input.toolCallId,
		tool_id: input.toolId,
		status: "preparing",
	});
}

export function createHeartbeatPush(input: {
	sessionId: string;
	serverMessageId: string;
	sentAt?: string;
	latestEventSeq: number;
}): ServerPush {
	return serverPushSchema.parse({
		kind: "heartbeat",
		session_id: input.sessionId,
		server_message_id: input.serverMessageId,
		sent_at: input.sentAt ?? new Date().toISOString(),
		latest_event_seq: input.latestEventSeq,
	});
}

export function createServerNoticePush(input: {
	sessionId: string;
	serverMessageId: string;
	sentAt?: string;
	code:
		| "reload_required"
		| "client_too_slow"
		| "content_stream_unavailable"
		| "projection_rebuilding"
		| "server_restarted";
	message?: string;
	readModelHint?: ServerPushReadModelHint;
}): ServerPush {
	return serverPushSchema.parse({
		kind: "server_notice",
		session_id: input.sessionId,
		server_message_id: input.serverMessageId,
		sent_at: input.sentAt ?? new Date().toISOString(),
		code: input.code,
		message: input.message,
		read_model_hint: input.readModelHint,
	});
}

export function runtimeRefsFromReadModelHint(
	hint: ServerPushReadModelHint,
): ServerPushRuntimeRef[] {
	switch (hint.kind) {
		case "element_tree":
		case "session_page":
		case "session_timeline":
		case "session_processes":
		case "session_list":
		case "graph_list":
			return [{ kind: "session", session_id: hint.session_id }];
		case "graph_detail":
			return [
				{
					kind: "graph",
					session_id: hint.session_id,
					graph_id: hint.graph_id,
				},
			];
		case "conversation_page":
			return [
				{
					kind: "conversation",
					session_id: hint.session_id,
					conversation_id: hint.conversation_id,
				},
			];
		case "conversation_turn":
			return [
				{
					kind: "conversation_turn",
					session_id: hint.session_id,
					conversation_id: hint.conversation_id,
					turn_id: hint.turn_id,
				},
			];
		case "message":
			return [
				hint.conversation_id
					? {
							kind: "message",
							session_id: hint.session_id,
							message_id: hint.message_id,
							conversation_id: hint.conversation_id,
						}
					: {
							kind: "message",
							session_id: hint.session_id,
							message_id: hint.message_id,
						},
			];
		case "teammate_list":
			return [{ kind: "session", session_id: hint.session_id }];
		case "teammate_detail":
			return [
				{
					kind: "teammate",
					session_id: hint.session_id,
					teammate_id: hint.teammate_id,
				},
			];
		case "graph_preview_page":
			return [];
		case "graph_version_page":
			return [
				{
					kind: "graph_version",
					session_id: hint.session_id,
					graph_version_id: hint.graph_version_id,
				},
			];
		case "flow_run_page":
		case "flow_run_timeline":
			return [
				{
					kind: "flow_run",
					session_id: hint.session_id,
					flow_run_id: hint.flow_run_id,
				},
			];
		case "operation_detail":
			return [
				{
					kind: "operation",
					session_id: hint.session_id,
					operation_id: hint.operation_id,
				},
			];
		case "skill_catalog_page":
			return hint.catalog_id
				? [
						{
							kind: "skill_catalog",
							session_id: hint.session_id,
							catalog_id: hint.catalog_id,
						},
					]
				: [{ kind: "session", session_id: hint.session_id }];
		case "skill_catalog_entry":
			return [
				{
					kind: "skill_catalog_entry",
					session_id: hint.session_id,
					catalog_id: hint.catalog_id,
					skill_id: hint.skill_id,
				},
			];
		case "skill_catalog_resource":
			return [
				{
					kind: "skill_catalog_resource",
					session_id: hint.session_id,
					catalog_id: hint.catalog_id,
					skill_id: hint.skill_id,
					relative_path: hint.relative_path,
				},
			];
		case "input_request":
			return [
				{
					kind: "input_request",
					session_id: hint.session_id,
					input_request_id: hint.input_request_id,
				},
			];
	}
}

export function uniqueServerPushRuntimeRefs(
	refs: ServerPushRuntimeRef[],
): ServerPushRuntimeRef[] {
	return uniqueByStableJson(refs);
}

export function uniqueReadModelHints(
	hints: ServerPushReadModelHint[],
): ServerPushReadModelHint[] {
	return uniqueByStableJson(hints);
}

function uniqueByStableJson<T>(items: T[]): T[] {
	const seen = new Set<string>();
	const unique: T[] = [];
	for (const item of items) {
		const key = stableJson(item as JsonValue);
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(item);
	}
	return unique;
}
