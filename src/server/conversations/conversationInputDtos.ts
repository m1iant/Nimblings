import { artifactUnavailableReason, probeArtifactContentSync, type SessionDbHandle } from "../../storage";
import type {
	InputImageDetail,
	InputImageMime,
	ModelInputContentPart,
	StoredConversationInput,
	StoredRestartReportPart,
} from "../../core";
import { artifactContentPath } from "../readModel/contentUrls";

export type ConversationInputDisplayPart =
	| { type: "text"; text: string }
	| StoredRestartReportPart
	| { type: "file"; available?: boolean; unavailable_reason?: "deleted" | "missing"; filename: string; mime: string; size_bytes: number; artifact_id: string; content_url: string }
	| {
			type: "image";
			available?: boolean; unavailable_reason?: "deleted" | "missing";
			size_bytes?: number;
			filename?: string;
			artifact_id: string;
			content_url: string;
			mime: InputImageMime;
			width: number;
			height: number;
			detail: InputImageDetail;
	  };

export function conversationInputDisplayParts(
	sessionId: string, db: SessionDbHandle,
	parts: readonly (ModelInputContentPart | StoredConversationInput["parts"][number])[],
): ConversationInputDisplayPart[] {
	function availability(id: string) {
		try { probeArtifactContentSync(db, id); return {}; }
		catch {
			return { available: false, unavailable_reason: artifactUnavailableReason(db.session.db_path, id) };
		}
	}
	return parts.map((part) =>
		part.type === "file"
			? { type: "file", ...availability(part.artifact_id), filename: part.filename, mime: part.mime, size_bytes: part.size_bytes,
				artifact_id: part.artifact_id, content_url: artifactContentPath(sessionId, part.artifact_id) }
			: part.type !== "image"
			? { ...part }
			: {
					type: "image", ...availability(part.artifact_id), size_bytes: part.size_bytes,
					...(part.filename ? { filename: part.filename } : {}),
					artifact_id: part.artifact_id,
					content_url: artifactContentPath(sessionId, part.artifact_id),
					mime: part.mime,
					width: part.width,
					height: part.height,
					detail: part.detail,
				},
	);
}
