import { idSchema, materializeUserVisibleRuntimeText } from "../../core";
import { interruptSummaryDTO } from "./interruptPages";
import {
	ACCEPTED_MESSAGE_BODY_MAX_CHARS,
	AcceptedMessageCommandFactError,
	type AcceptedMessageBodyFact,
	readAcceptedMessageDetailFactsSync,
} from "../../storage";
import { commandDetailDTO } from "../runtime/commandPages";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readRouteHttpStatus } from "../readModel/readRouteResponse";
import { detailViewBoundary, isValidSnapshotEventSeq } from "../readModel/detailViewBoundary";
import type {
	AcceptedMessageBodyDTO,
	MessageDetailReadDTO,
	MessageDetailRouteParams,
	MessageDetailRouteResponse,
} from "./messageRouteContracts";
import { conversationInputDisplayParts } from "./conversationInputDtos";

export function readMessageDetail(
	context: AppServerContext,
	messageId: string,
	input: { snapshotEventSeq?: number } = {},
): MessageDetailReadDTO {
	const viewBoundary = detailViewBoundary(input.snapshotEventSeq);
	try {
		const facts = context.db.transaction((tx) =>
			readAcceptedMessageDetailFactsSync(tx, messageId, viewBoundary),
		);
		if (!facts) {
			return {
				status: "not_found",
				session_id: context.sessionId,
				message_id: messageId,
			};
		}
		const commandRead = commandDetailDTO(context, facts.command);
		const { status: ignoredStatus, kind: ignoredKind, session_id: ignoredSession, ...command } =
			commandRead;
		return {
			status: "ok",
			kind: "accepted_message",
			session_id: context.sessionId,
			message_id: facts.message_id,
			item_id: facts.item_id,
			conversation_id: facts.conversation_id,
			item_ordinal: facts.item_ordinal,
			body: toAcceptedMessageBodyDTO(facts.body, context),
			artifacts: facts.artifacts,
			artifacts_truncated: facts.artifacts_truncated,
			publication_event_seq: facts.publication_event_seq,
			...(facts.interrupt ? { interrupt: interruptSummaryDTO(facts.interrupt) } : {}),
			command,
			...(facts.turn ? { turn: facts.turn } : {}),
			created_at: facts.created_at,
			view_boundary: facts.view_boundary,
			target_ref: {
				kind: "message",
				session_id: context.sessionId,
				message_id: facts.message_id,
				conversation_id: facts.conversation_id,
				...(facts.view_boundary.kind === "event_snapshot"
					? { snapshot_event_seq: facts.view_boundary.event_seq }
					: {}),
			},
			related_refs: [
				{
					kind: "conversation",
					session_id: context.sessionId,
					conversation_id: facts.conversation_id,
				},
				commandRead.target_ref,
				...(facts.turn
					? [
							{
								kind: "conversation_turn" as const,
								session_id: context.sessionId,
								conversation_id: facts.conversation_id,
								turn_id: facts.turn.turn_id,
							},
						]
					: []),
				...facts.artifacts.map((artifact) => ({
					kind: "artifact" as const,
					session_id: context.sessionId,
					artifact_id: artifact.artifact_id,
					...(facts.view_boundary.kind === "event_snapshot"
						? { snapshot_event_seq: facts.view_boundary.event_seq }
						: {}),
				})),
			],
		};
	} catch (error) {
		if (!(error instanceof AcceptedMessageCommandFactError)) throw error;
		return {
			status: "stored_fact_error",
			session_id: context.sessionId,
			message_id: messageId,
			error: {
				code: "message_stored_fact_invalid",
				message: "Stored accepted Message facts could not be materialized.",
			},
		};
	}
}

export function getMessageDetailRoute(
	context: AppServerContext,
	params: MessageDetailRouteParams,
): MessageDetailRouteResponse {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				message_id: params.messageId,
			},
		};
	}
	if (
		params.messageId.length > 256 ||
		!idSchema.safeParse(params.messageId).success ||
		!isValidSnapshotEventSeq(params.snapshotEventSeq)
	) {
		return {
			http_status: 400,
			body: {
				status: "invalid_request",
				session_id: context.sessionId,
				message_id: params.messageId,
				error: {
					code: "message_identity_invalid",
					message: "Message id or Event boundary is malformed.",
				},
			},
		};
	}
	const body = readMessageDetail(context, params.messageId, {
		snapshotEventSeq: params.snapshotEventSeq,
	});
	return {
		http_status: readRouteHttpStatus(body.status),
		body,
	} as MessageDetailRouteResponse;
}

function toAcceptedMessageBodyDTO(body: AcceptedMessageBodyFact, context: AppServerContext): AcceptedMessageBodyDTO {
	if (body.kind === "none") return body;
	const materialized = materializeUserVisibleRuntimeText(body.preview);
	const common = {
		truncated: body.truncated || materialized.omitted,
		source_chars: body.source_chars,
		max_chars: ACCEPTED_MESSAGE_BODY_MAX_CHARS,
	};
	return body.kind === "text"
		? { kind: "text", text: materialized.text, ...common, ...(body.parts ? { parts: conversationInputDisplayParts(context.sessionId, context.db, body.parts) } : {}) }
		: { kind: "json", preview: materialized.text, ...common };
}
