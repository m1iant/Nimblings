import {
	AttachmentContentMissingError,
	type ModelAttachmentPart,
	conversationInputText,
	isAttachmentInputPart,
	inspectInputImage,
	parseModelInputContent,
	parseStoredConversationInput,
	parseToolResultImages,
	type InputImageResolver,
	type ModelInputContentPart,
	type StoredConversationInput,
} from "../../core";
import { ArtifactFactError } from "../operations/artifactFactReader";
import { probeArtifactContentSync, readNodeInputArtifactSync } from "../operations/artifactContentFactReader";
import { getArtifactSync } from "../operations/artifactStore";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { assertNormalizedToolResultImage } from "../operations/toolResultImages";

export type AcceptedInputContent = {
	item_id: string;
	conversation_id: string;
	text: string;
	parts: ModelInputContentPart[];
	stored_parts?: StoredConversationInput["parts"];
};

/** Does not select history: callers still own the actual applied-Turn cutoff. */
export function readAcceptedInputContentSync(
	db: StorageReader,
	itemId: string,
): AcceptedInputContent | null {
	const item = db.sqlite
		.prepare(
			"SELECT conversation_id,item_kind,text_body,json_body FROM conversation_items WHERE item_id=?",
		)
		.get(itemId) as
		| {
				conversation_id: string;
				item_kind: string;
				text_body: string | null;
				json_body: string | null;
		  }
		| undefined;
	if (item?.item_kind !== "user_input") return null;
	if (item.text_body !== null)
		return {
			item_id: itemId,
			conversation_id: item.conversation_id,
			text: item.text_body,
			parts: [{ type: "text", text: item.text_body }],
		};
	if (item.json_body === null) return null;
	const json: unknown = JSON.parse(item.json_body);
	// Pre-CONTENT arbitrary user JSON remains under its existing reader contract.
	if (!json || typeof json !== "object" || !Object.hasOwn(json, "parts"))
		return null;
	const stored = parseStoredConversationInput(json);
	const links = db.sqlite
		.prepare(
			"SELECT artifact_id,ordinal FROM artifact_links WHERE conversation_item_id=? AND role='attachment' ORDER BY ordinal",
		)
		.all(itemId) as { artifact_id: string; ordinal: number }[];
	if (
		links.length !== stored.parts.filter(isAttachmentInputPart).length
	)
		throw new Error("Input image link count is inconsistent.");
	const parts: ModelInputContentPart[] = stored.parts.map((part, ordinal) => {
		if (part.type === "text") return part;
		if (part.type === "restart_report") return {type:"text",text:part.text};
		const link = links.find((candidate) => candidate.ordinal === ordinal);
		const artifact = getArtifactSync(db, part.artifact_id);
		const published = db.sqlite
			.prepare(
				"SELECT COUNT(*) AS count FROM events WHERE event_type='artifact.published' AND subject_kind='artifact' AND subject_id=?",
			)
			.get(part.artifact_id) as { count: number };
		if (
			!link ||
			link.artifact_id !== part.artifact_id ||
			!artifact ||
			artifact.storage_kind !== "file" ||
			artifact.artifact_kind !== (part.type === "image" ? "user_input_image" : "user_input_file") ||
			artifact.sha256 !== part.sha256 ||
			artifact.mime !== part.mime ||
			artifact.size_bytes !== part.size_bytes ||
			published.count !== 1
		)
			throw new Error("Input image reference is inconsistent.");
		return { ...part, source_item_id: itemId, part_ordinal: ordinal };
	});
	return {
		item_id: itemId,
		conversation_id: item.conversation_id,
		text: conversationInputText(parts),
		stored_parts: stored.parts,
		parts,
	};
}

export function createSessionImageResolver(
	db: StorageReader,
): InputImageResolver {
	function verify(image: ModelAttachmentPart) {
		if ("source_tool_invocation_id" in image) {
			parseToolResultImages([image]);
			assertNormalizedToolResultImage(db, image);
		} else {
			parseModelInputContent([image]);
			const content = readAcceptedInputContentSync(db, image.source_item_id);
			const original = content?.parts[image.part_ordinal];
			if (
				original?.type !== image.type ||
				Object.keys(image).some(
					(key) =>
						image[key as keyof typeof image] !==
						original[key as keyof typeof original],
				)
			)
				throw new Error(
					"Image locator does not match this Session's accepted input.",
				);
		}
	}
	const resolve: InputImageResolver = async (image) => {
		verify(image);
		let bytes: Uint8Array;
		try {
			bytes = readNodeInputArtifactSync(db, image.artifact_id, image.size_bytes).bytes;
		} catch (error) {
			if (error instanceof ArtifactFactError && error.code === "artifact_content_missing")
				throw new AttachmentContentMissingError("Image content is missing.");
			throw error;
		}
		const actual = inspectInputImage(bytes);
		if (
			actual.mime !== image.mime ||
			actual.width !== image.width ||
			actual.height !== image.height
		)
			throw new Error("Accepted image dimensions or MIME changed.");
		return {
			bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
			artifact_id: image.artifact_id,
			sha256: image.sha256,
			mime: image.mime,
			size_bytes: image.size_bytes,
			...("source_item_id" in image ? { source_item_id: image.source_item_id } : { source_tool_invocation_id: image.source_tool_invocation_id }),
			part_ordinal: image.part_ordinal,
		};
	};
	// Budgeting needs only presence. Authority is verified separately for every wire part.
	function missing(part: ModelAttachmentPart) {
		try {
			probeArtifactContentSync(db, part.artifact_id);
			return false;
		} catch (error) {
			if (error instanceof ArtifactFactError && error.code === "artifact_content_missing") return true;
			throw error;
		}
	}
	resolve.imageMissing = missing;
	resolve.probeAttachment = part => {
		verify(part);
		return missing(part) ? "missing" : "available";
	};
	return resolve;
}
