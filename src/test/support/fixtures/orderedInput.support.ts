import type { TransportConversationInput } from "../../../core/contracts/conversationInput";
import type { SessionDbHandle } from "../../../storage";
import { stageInputImageUpload } from "../../../storage/commands/inputUploadStaging";

export const ORDERED_INPUT_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

export async function stageOrderedInputFixture(db: SessionDbHandle): Promise<TransportConversationInput> {
	const first = await stageInputImageUpload(db, (async function* () { yield ORDERED_INPUT_PNG; })());
	const second = await stageInputImageUpload(db, (async function* () { yield ORDERED_INPUT_PNG; })());
	return { parts: [
		{ type: "text", text: "Compare the first" },
		{ type: "image", artifact_id: first.artifact_id, upload_token: first.upload_token, detail: "low" },
		{ type: "text", text: "with the second" },
		{ type: "image", artifact_id: second.artifact_id, upload_token: second.upload_token, detail: "high" },
	] };
}
