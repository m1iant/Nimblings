import {
	isNormalizedArtifactId,
	listSessionAttachmentsSync,
	resolveSessionAttachmentSync,
	type SessionAttachmentRecord,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { artifactContentPath } from "../readModel/contentUrls";
import { readRouteHttpStatus } from "../readModel/readRouteResponse";
import type {
	SessionAttachmentItemDTO,
	SessionAttachmentListReadDTO,
	SessionAttachmentListRouteParams,
	SessionAttachmentListRouteResponse,
} from "./sessionAttachmentContracts";

function toDto(
	sessionId: string,
	record: SessionAttachmentRecord,
): SessionAttachmentItemDTO {
	return {
		artifact_id: record.artifact_id,
		artifact_kind: record.artifact_kind,
		filename: record.filename,
		mime: record.mime,
		size_bytes: record.size_bytes,
		created_at: record.created_at,
		available: record.available,
		unavailable_reason: record.unavailable_reason,
		content_url: artifactContentPath(sessionId, record.artifact_id),
	};
}

export function readSessionAttachmentList(
	context: AppServerContext,
	input: {
		limit?: number;
		cursor?: string;
		attachmentId?: string;
	} = {},
): SessionAttachmentListReadDTO {
	if (
		input.limit !== undefined &&
		(!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)
	) {
		return {
			status: "invalid_request",
			session_id: context.sessionId,
			error: {
				code: "attachment_limit_invalid",
				message: "Attachment list limit must be an integer between 1 and 100.",
			},
		};
	}
	if (
		input.attachmentId !== undefined &&
		!isNormalizedArtifactId(input.attachmentId)
	) {
		return {
			status: "invalid_request",
			session_id: context.sessionId,
			error: {
				code: "artifact_identity_invalid",
				message: "Attachment id is malformed.",
			},
		};
	}
	try {
		return context.db.transaction((tx) => {
			const page = listSessionAttachmentsSync(tx, {
				limit: input.limit,
				cursor: input.cursor,
			});
			const selected = input.attachmentId
				? resolveSessionAttachmentSync(tx, input.attachmentId)
				: null;
			return {
				status: "ok",
				session_id: context.sessionId,
				items: page.items.map((item) => toDto(context.sessionId, item)),
				...(page.next_cursor ? { next_cursor: page.next_cursor } : {}),
				...(selected ? { selected: toDto(context.sessionId, selected) } : {}),
			};
		});
	} catch (error) {
		if (
			(error as { code?: string } | undefined)?.code ===
			"attachment_cursor_invalid"
		) {
			return {
				status: "invalid_request",
				session_id: context.sessionId,
				error: {
					code: "attachment_cursor_invalid",
					message: "Attachment list cursor is invalid.",
				},
			};
		}
		throw error;
	}
}

export function getSessionAttachmentListRoute(
	context: AppServerContext,
	params: SessionAttachmentListRouteParams,
): SessionAttachmentListRouteResponse {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}
	const body = readSessionAttachmentList(context, {
		limit: params.limit,
		cursor: params.cursor,
		attachmentId: params.attachmentId,
	});
	return {
		http_status: readRouteHttpStatus(body.status),
		body,
	} as SessionAttachmentListRouteResponse;
}
