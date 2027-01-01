import {
	parseStoredConversationInput,
	type StoredConversationInput,
} from "../../core";
import type { QueueEditContent, JsonValue } from "../../core";
import { assertConversationAttachmentsAllowedInTx } from "./conversationAttachmentPolicy";
import { readAcceptedInputContentSync } from "./acceptedInputContent";
import { linkAcceptedUserInputArtifactInTx } from "../operations/artifactLinkFactOwner";
import { CommandAdmissionRejectedError } from "./commandStore";
import type { CommandRecord } from "./commandTypes";
import { publishAcceptedInputArtifactInTx } from "../operations/executionArtifactFactOwner";
import { pinStagedInputUpload, storedPartForUpload } from "./inputUploadStaging";
import type { SessionDbHandle, StorageTransaction } from "../types";

/** Resolves only the selected old input or this request's newly staged uploads. */
export function prepareQueueReplacementContent(
	db: SessionDbHandle,
	tx: StorageTransaction,
	input: QueueEditContent,
	source: CommandRecord,
	existingReplacementItemId?: string,
) {
	if (!existingReplacementItemId && source.target_conversation_id)
		assertConversationAttachmentsAllowedInTx(tx, source.target_conversation_id, input);
	const old = source.input_item_id
		? readAcceptedInputContentSync(tx, source.input_item_id)
		: null;
	if (!old)
		throw new CommandAdmissionRejectedError(
			"queue_edit_content_unavailable",
			"The complete original input is unavailable.",
		);
	const accepted = existingReplacementItemId
		? readAcceptedInputContentSync(tx, existingReplacementItemId)
		: null;
	const pins: {
		ordinal: number;
		upload: ReturnType<typeof pinStagedInputUpload>;
	}[] = [];
	const retainedOrdinals: number[] = [];
	const hashParts: JsonValue[] = [];
	let hooked = false;
	try {
		const stored = parseStoredConversationInput({
			parts: input.parts.map((part, ordinal) => {
				if (part.type === "text") {
					hashParts.push(part);
					return part;
				}
				if (part.type === "retained_file") {
					const previous = old.parts[part.part_ordinal];
					if (part.source_item_id !== source.input_item_id || previous?.type !== "file" ||
						previous.artifact_id !== part.artifact_id)
						throw new CommandAdmissionRejectedError("queue_retained_file_mismatch", "Retained file must match the selected input.");
					const { source_item_id, part_ordinal, ...file } = previous;
					retainedOrdinals.push(ordinal);
					hashParts.push({ ...file, type: part.type, source_item_id, part_ordinal });
					return file;
				}
				if (part.type === "retained_image") {
					const previous = old.parts[part.part_ordinal];
					if (
						part.source_item_id !== source.input_item_id ||
						previous?.type !== "image" ||
						previous.artifact_id !== part.artifact_id
					) {
						throw new CommandAdmissionRejectedError(
							"queue_retained_image_mismatch",
							"Retained images must name an exact image part of the selected input.",
						);
					}
					const {
						source_item_id: ignoredSource,
						part_ordinal: ignoredOrdinal,
						...image
					} = previous;
					const next = { ...image, detail: part.detail ?? "auto" };
					retainedOrdinals.push(ordinal);
					hashParts.push({
						...next,
						type: "retained_image",
						source_item_id: part.source_item_id,
						part_ordinal: part.part_ordinal,
					});
					return next;
				}
				let image: StoredConversationInput["parts"][number];
				if (existingReplacementItemId) {
					const previous = accepted?.parts[ordinal];
					if (
						previous?.type !== part.type ||
						previous.artifact_id !== part.artifact_id ||
						(previous.type === "image" && part.type === "image" && previous.detail !== (part.detail ?? "auto"))
					) {
						throw new CommandAdmissionRejectedError(
							"queue_edit_retry_content_mismatch",
							"Input differs from the accepted replacement.",
						);
					}
					const {
						source_item_id: ignoredSource,
						part_ordinal: ignoredOrdinal,
						...descriptor
					} = previous;
					image = descriptor;
				} else {
					const upload = pinStagedInputUpload(
						db,
						part.artifact_id,
						part.upload_token,
					);
					pins.push({ ordinal, upload });
					image = storedPartForUpload(upload, part);
				}
				hashParts.push(image);
				return image;
			}),
		});
		return {
			stored,
			hashParts,
			publish(tx: StorageTransaction, command: CommandRecord) {
				if (!command.input_item_id || !tx.registerTransactionHooks)
					throw new Error(
						"Replacement requires an input and transaction hooks.",
					);
				tx.registerTransactionHooks({
					after_commit: () => {
						for (const pin of pins) pin.upload.release(true);
					},
					after_rollback: () => {
						for (const pin of pins) pin.upload.release(false);
					},
				});
				hooked = true;
				for (const ordinal of retainedOrdinals) {
					const part = stored.parts[ordinal];
					if (part?.type !== "image" && part?.type !== "file")
						throw new Error("Retained image descriptor missing.");
					linkAcceptedUserInputArtifactInTx(tx, part.artifact_id, {
						conversation_item_id: command.input_item_id,
						command_id: command.command_id,
						role: "attachment",
						ordinal,
					});
				}
				for (const { ordinal, upload } of pins)
					publishAcceptedInputArtifactInTx(
						tx,
						{
							artifact_id: upload.image.artifact_id,
							artifact_kind: upload.image.type === "file" ? "user_input_file" : "user_input_image",
							mime: upload.image.mime,
							...upload.publication(),
							created_at: command.created_at,
						},
						{
							conversation_item_id: command.input_item_id,
							command_id: command.command_id,
							ordinal,
						},
					);
			},
			releaseUncommitted() {
				if (!hooked) for (const pin of pins) pin.upload.release(false);
			},
		};
	} catch (error) {
		for (const pin of pins) pin.upload.release(false);
		throw error;
	}
}
