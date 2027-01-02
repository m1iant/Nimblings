import { scheduleUpload } from "../../files/chunkedUploadTransfer";
import { z } from "zod";
import { CONVERSATION_INPUT_LIMITS, type InputImageMime } from "../../../core";
import { idSchema, failure, requestJson, enc, httpFailure } from "./conversationInputTransport";

export type InputImageUploadDTO = Readonly<{
	status: "staged";
	filename?: string;
	session_id: string;
	artifact_id: string;
	upload_token: string;
	mime: InputImageMime;
	sha256: string;
	size_bytes: number;
	width: number;
	height: number;
	expires_at: string;
}>;
const imageUploadSchema = z
	.object({
		status: z.literal("staged"),
		filename: z.string().optional(),
		session_id: idSchema,
		artifact_id: z.string().min(1).max(4096),
		upload_token: z.string().min(1).max(4096),
		mime: z.enum(["image/png", "image/jpeg", "image/webp"]),
		sha256: z.string().regex(/^[a-f0-9]{64}$/),
		size_bytes: z
			.number()
			.int()
			.positive()
			.max(CONVERSATION_INPUT_LIMITS.maxImageBytes),
		width: z.number().int().positive().max(8192),
		height: z.number().int().positive().max(8192),
		expires_at: z.string().datetime({ offset: true }),
	})
	.strict()
	.refine(
		(v) => v.width * v.height <= CONVERSATION_INPUT_LIMITS.maxImagePixels,
	);
export async function releaseDraftImage(upload: Pick<InputImageUploadDTO, "session_id" | "upload_token">) {
	const path = "/sessions/" + enc(upload.session_id) + "/input-images/" + enc(upload.upload_token);
	await requestJson(path, "upload", { method: "DELETE" }).catch(() => undefined);
}

export async function uploadConversationImage(input: {
	sessionId: string;
	image: Blob;
	signal?: AbortSignal;
	cancelToken?: string;
}): Promise<InputImageUploadDTO> {
	if (
		!idSchema.safeParse(input.sessionId).success ||
		!(input.image instanceof Blob) ||
		input.image.size === 0 ||
		input.image.size > CONVERSATION_INPUT_LIMITS.maxImageBytes
	)
		throw failure(
			"upload",
			"rejected",
			input.image?.size > CONVERSATION_INPUT_LIMITS.maxImageBytes
				? "IMAGE_TOO_LARGE"
				: "input_invalid",
			"none",
		);
	const { response, body } = await scheduleUpload("session:" + input.sessionId, input.signal ?? new AbortController().signal, () => requestJson(
		`/sessions/${enc(input.sessionId)}/input-images`,
		"upload",
		{
			method: "POST",
			headers: {
				...(input.cancelToken && { "X-Input-Cancel-Token": input.cancelToken }),
				...("name" in input.image && typeof input.image.name === "string" ? { "x-input-filename": encodeURIComponent(input.image.name) } : {}),
				"content-type": input.image.type || "application/octet-stream",
			},
			body: input.image,
		},
		input,
	));
	if (!response.ok) throw httpFailure("upload", response.status, body);
	const parsed = imageUploadSchema.safeParse(body);
	if (!parsed.success || parsed.data.session_id !== input.sessionId)
		throw failure(
			"upload",
			"invalid_response",
			"invalid_response",
			"retry_upload",
		);
	return Object.freeze(parsed.data);
}
