import { freezeRestartReportInputInTx } from "../reopening/reopenReportInput";
import {
	ConversationInputError,
	parseStoredConversationInput,
	parseTransportConversationInput,
	type StoredConversationInput,
	type TransportConversationInput,
} from "../../core";
import { readAcceptedInputContentSync } from "./acceptedInputContent";
import { publishAcceptedInputArtifactInTx } from "../operations/executionArtifactFactOwner";
import { pinStagedInputUpload } from "./inputUploadStaging";
import type { CommandRecord } from "./commandTypes";
import type { SessionDbHandle, StorageTransaction } from "../types";

/** The same input publication lifecycle is shared by Send and exact-Turn Steer. */
export function prepareInputContent(
	db: SessionDbHandle,
	tx: StorageTransaction,
	value: TransportConversationInput,
	existingItemId?: string,
	reportConversationId?: string,
	reportTeammateNames?: ReadonlyMap<string, string>,
) {
	const incoming = parseTransportConversationInput(value);
	const previous = existingItemId
		? readAcceptedInputContentSync(tx, existingItemId)
		: null;
	const pins: {
		upload: ReturnType<typeof pinStagedInputUpload>;
		ordinal: number;
	}[] = [];
	let registered = false;
	const mismatch = () => {
		throw new ConversationInputError(
			"INPUT_CONTENT_CONFLICT",
			"Content differs from the accepted input.",
		);
	};
	try {
		if (
			existingItemId &&
			(!previous || previous.parts.length !== incoming.parts.length)
		)
			mismatch();
		const stored: StoredConversationInput = parseStoredConversationInput({
			parts: incoming.parts.map((part, ordinal) => {
				if (existingItemId) {
					const old = (previous?.stored_parts ?? previous?.parts)?.[ordinal];
					if (part.type === "restart_report") {
						if (old?.type !== "restart_report" || JSON.stringify(old.report_ids) !== JSON.stringify(part.report_ids) || old.analysis_only !== (part.analysis_only ?? false)) return mismatch();
						return old;
					}
					if (part.type === "text") {
						if (old?.type !== "text" || old.text !== part.text) mismatch();
						return part;
					}
					if (
						old?.type !== "image" ||
						old.artifact_id !== part.artifact_id ||
						old.detail !== (part.detail ?? "auto")
					)
						return mismatch();
					const {
						source_item_id: ignoredSource,
						part_ordinal: ignoredOrdinal,
						...image
					} = old as typeof old & { source_item_id?: string; part_ordinal?: number };
					return image;
				}
				if (part.type === "text") return part;
                if (part.type === "restart_report") {
                    if (!reportConversationId) throw new ConversationInputError("restart_report_new_message", "Send the report as a new user message to Captain or a Teammate.");
                    return freezeRestartReportInputInTx(tx, part, reportConversationId, reportTeammateNames);
                }
				const upload = pinStagedInputUpload(
					db,
					part.artifact_id,
					part.upload_token,
				);
				pins.push({ upload, ordinal });
				return { ...upload.image, detail: part.detail ?? "auto" };
			}),
		});
		return {
			stored,
			publish(
				publicationTx: StorageTransaction,
				command: CommandRecord,
			) {
				if (!command.input_item_id || !publicationTx.registerTransactionHooks)
					throw new Error(
						"Input publication requires Item and transaction hooks.",
					);
				publicationTx.registerTransactionHooks({
					after_commit: () => {
						for (const pin of pins) pin.upload.release(true);
					},
					after_rollback: () => {
						for (const pin of pins) pin.upload.release(false);
					},
				});
				registered = true;
				for (const { upload, ordinal } of pins)
					publishAcceptedInputArtifactInTx(
						publicationTx,
						{
							artifact_id: upload.image.artifact_id,
							artifact_kind: "user_input_image",
							mime: upload.image.mime,
							bytes: upload.readBytes(),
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
				if (!registered) for (const pin of pins) pin.upload.release(false);
			},
		};
	} catch (error) {
		for (const pin of pins) pin.upload.release(false);
		throw error;
	}
}
