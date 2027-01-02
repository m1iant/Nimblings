import type { ReadRouteResponse } from "../http/routeSharedContracts";

export type { WorkspaceStorage, WorkspaceStorageItem, ArtifactTarget } from "../../storage";

export type SessionAttachmentItemDTO = {
	artifact_id: string;
	artifact_kind: "user_input_file" | "user_input_image";
	filename: string;
	mime: string;
	size_bytes: number;
	created_at: string;
	available: boolean;
	unavailable_reason?: "deleted" | "missing";
	content_url: string;
};

export type SessionAttachmentListDTO = {
	status: "ok";
	session_id: string;
	items: SessionAttachmentItemDTO[];
	next_cursor?: string;
	selected?: SessionAttachmentItemDTO;
};

export type SessionAttachmentListReadDTO =
	| SessionAttachmentListDTO
	| {
			status: "not_found";
			session_id: string;
	  }
	| {
			status: "invalid_request";
			session_id: string;
			error: {
				code:
					| "attachment_limit_invalid"
					| "attachment_cursor_invalid"
					| "artifact_identity_invalid";
				message: string;
			};
	  };

export type SessionAttachmentListRouteParams = {
	sessionId: string;
	limit?: number;
	cursor?: string;
	attachmentId?: string;
};

export type SessionAttachmentListRouteResponse = ReadRouteResponse<
	SessionAttachmentListReadDTO,
	200 | 400 | 404
>;
