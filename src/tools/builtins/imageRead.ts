import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";

import { IMAGE_READ_TOOL_DESCRIPTION } from "../../prompts";
import { CONVERSATION_INPUT_LIMITS, type JsonValue } from "../../core";
import { IMAGE_READ_TOOL_ID } from "../toolIds";
import type { ToolHandler, ToolResult } from "../types";
import {
	type FileSystemToolHandlersInput,
	type ImageReadInput,
	resolveFileReadAccessTarget,
	filePathPolicyFailure,
	validateImageReadInput,
} from "./filesystemToolSupport";
import { virtualPath } from "./virtualPath";
import { attachmentFailure } from "./attachmentList";
import { toolFailure } from "./toolActionResult";
import { inspectToolImageBytes, persistToolResultImage } from "./mcpImages";

const EXTENSION_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
};
const FORMAT_NAME: Record<string, string> = {
	"image/png": "PNG",
	"image/jpeg": "JPEG",
	"image/webp": "WebP",
};

/**
 * Reads one workspace image and returns its real pixels as ToolResult.images.
 * The bytes are stored as this call's own snapshot Artifact first.
 */
export function imageReadHandler(
	input: FileSystemToolHandlersInput = {},
): ToolHandler<ImageReadInput> {
	return {
		workCountCwd: input.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: IMAGE_READ_TOOL_ID,
			display_name: "Read Image",
			description: IMAGE_READ_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				properties: {
					artifact_id: { type: "string" },
					path: { type: "string" },
					cwd: { type: "string" },
				},
				additionalProperties: false,
			},
			kind: "file",
			spec_hash: "imageRead",
			annotations: { read_only: true, mutating: false },
		},
		validate: validateImageReadInput,
		async execute(readInput, context) {
			if (input.modelAcceptsImages?.(context) === false) {
				return toolFailure(
					"image_input_unsupported",
					"The current model does not accept images, so image.read cannot show this file to it. Describe the check you need to the user instead, or ask them to switch this conversation to a model that reads images.",
					{ ...readInput },
				);
			}
			if ("artifact_id" in readInput) {
				if (!context.attachments) return attachmentFailure();
				const id = readInput.artifact_id;
				let image: ReturnType<typeof inspectToolImageBytes>;
				try {
					const bytes = await context.attachments.readBytes(id, CONVERSATION_INPUT_LIMITS.maxImageBytes);
					image = inspectToolImageBytes(Buffer.from(bytes));
				} catch (error) { return attachmentFailure(error); }
				const part = await persistToolResultImage(image, context, 0, "tool.image.read.snapshot");
				const summary = `Read attachment ${id} (${image.width}×${image.height} ${image.mime}).`;
				return { ok: true, summary, modelText: summary, images: [part], contentRefs: [part.artifact_id],
					structured: { kind: "image.read", artifact_id: id, mime: image.mime, width: image.width, height: image.height, size_bytes: image.bytes.length } };
			}
			const path =
				virtualPath(readInput, context) ??
				resolveFileReadAccessTarget(readInput, input).path;
			if (typeof path !== "string") return path;
			const denied = await filePathPolicyFailure(context, "read", path, input);
			if (denied) return denied;
			const failure = (code: string, message: string, extra: Record<string, JsonValue> = {}) =>
				toolFailure(code, message, { path, ...extra });
			let info: Awaited<ReturnType<typeof stat>>;
			try { info = await stat(path); }
			catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "EACCES" || code === "EPERM")
					return failure("file_permission_denied", `No permission to read ${path}. Ask the user to make it readable, or copy the image somewhere readable first.`);
				return failure("file_not_found", `Image not found: ${path}. Check the path (a relative path resolves against cwd) or locate the file with tool:search.glob.`, { exists: false });
			}
			if (!info.isFile())
				return failure("file_not_regular", `Not a regular file: ${path} (a directory or special file). Use tool:search.glob to find the image files inside.`);
			const extension = extname(path).toLowerCase();
			const declared = EXTENSION_MIME[extension];
			if (!declared)
				return failure("image_format_unsupported", `${path} is not a PNG, JPEG or WebP file (extension ${extension || "none"}). Convert it to PNG, JPEG or WebP first, for example by saving a new screenshot as PNG.`);
			if (info.size > CONVERSATION_INPUT_LIMITS.maxImageBytes)
				return failure("image_too_large", `${path} is ${info.size} bytes; image.read accepts at most ${CONVERSATION_INPUT_LIMITS.maxImageBytes} bytes (20 MiB). Save a smaller or compressed copy and read that.`, { size_bytes: info.size });
			let bytes: Buffer;
			try { bytes = await readFile(path); }
			catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				return code === "EACCES" || code === "EPERM"
					? failure("file_permission_denied", `No permission to read ${path}. Ask the user to make it readable, or copy the image somewhere readable first.`)
					: failure("file_read_failed", `Could not read ${path}. Check that it still exists and try again.`);
			}
			let image: ReturnType<typeof inspectToolImageBytes>;
			try { image = inspectToolImageBytes(bytes); }
			catch (error) {
				const reason = error instanceof Error ? error.message : "The image could not be decoded.";
				const oversized = /exceed/i.test(reason);
				return failure(
					oversized ? "image_too_large" : "image_invalid",
					oversized
						? `${path}: ${reason} Save a smaller copy and read that.`
						: `${path} is not a readable ${FORMAT_NAME[declared]} image: ${reason} Regenerate or re-save the file, then read it again.`,
					{ size_bytes: bytes.byteLength },
				);
			}
			if (image.mime !== declared)
				return failure("image_extension_mismatch", `${path} is named ${extension} but contains ${FORMAT_NAME[image.mime]} data. Rename it to a matching extension, or re-save it in the format its name says, then read it again.`, { detected_mime: image.mime });
			const part = await persistToolResultImage(image, context, 0, "tool.image.read.snapshot");
			const format = FORMAT_NAME[image.mime] ?? image.mime;
			const result: ToolResult = {
				ok: true,
				summary: `Read image ${path} (${image.width}×${image.height} ${format}, ${image.bytes.byteLength} bytes).`,
				modelText: `Image ${path}: ${image.width}x${image.height} ${format}, ${image.bytes.byteLength} bytes. The image itself is attached to this result.`,
				structured: {
					kind: "image.read",
					path,
					mime: image.mime,
					width: image.width,
					height: image.height,
					size_bytes: image.bytes.byteLength,
				},
				images: [part],
				contentRefs: [part.artifact_id],
			};
			return result;
		},
	};
}
