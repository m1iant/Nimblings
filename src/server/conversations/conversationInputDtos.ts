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
	| {
			type: "image";
			artifact_id: string;
			content_url: string;
			mime: InputImageMime;
			width: number;
			height: number;
			detail: InputImageDetail;
	  };

export function conversationInputDisplayParts(
	sessionId: string,
	parts: readonly (ModelInputContentPart | StoredConversationInput["parts"][number])[],
): ConversationInputDisplayPart[] {
	return parts.map((part) =>
		part.type !== "image"
			? { ...part }
			: {
					type: "image",
					artifact_id: part.artifact_id,
					content_url: artifactContentPath(sessionId, part.artifact_id),
					mime: part.mime,
					width: part.width,
					height: part.height,
					detail: part.detail,
				},
	);
}
