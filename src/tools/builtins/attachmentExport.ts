import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { JsonValue } from "../../core";
import { ATTACHMENT_EXPORT_TOOL_DESCRIPTION } from "../../prompts";
import { ATTACHMENT_EXPORT_TOOL_ID } from "../toolIds";
import type { ToolHandler } from "../types";
import { filePathPolicyFailure, resolveFileMutationAccessTarget, type FileSystemToolHandlersInput } from "./filesystemToolSupport";
import { objectArg, optionalBoolean, optionalString, requiredString } from "./toolInputReaders";
import { managedAccess, safeChild, virtualPath } from "./virtualPath";
import { attachmentFailure } from "./attachmentList";
import { copyAttachmentAtomically } from "./attachmentFileCopy";
import { toolFailure } from "./toolActionResult";

export type AttachmentExportInput = { artifact_id: string; path: string; cwd?: string; overwrite: boolean; create_dirs: boolean };
export function validateAttachmentExportInput(value: JsonValue): AttachmentExportInput {
	const id = ATTACHMENT_EXPORT_TOOL_ID;
	const r = objectArg(value, id);
	return { artifact_id: requiredString(r, "artifact_id", id), path: requiredString(r, "path", id),
		cwd: optionalString(r, "cwd", id), overwrite: optionalBoolean(r, "overwrite", false),
		create_dirs: optionalBoolean(r, "create_dirs", true) };
}

export function attachmentExportHandler(input: FileSystemToolHandlersInput = {}): ToolHandler<AttachmentExportInput> {
	return {
		workCountCwd: input.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: ATTACHMENT_EXPORT_TOOL_ID, display_name: "Export Attachment", kind: "file", mutating: true,
			description: ATTACHMENT_EXPORT_TOOL_DESCRIPTION, spec_hash: "attachmentExport",
			annotations: { read_only: false, mutating: true },
			input_schema: { type: "object", required: ["artifact_id","path"], additionalProperties: false, properties: {
				artifact_id: { type: "string" }, path: { type: "string" }, cwd: { type: "string" },
				create_dirs: { type: "boolean" }, overwrite: { type: "boolean" },
			} },
		},
		validate: validateAttachmentExportInput,
		async execute(args, ctx) {
			if (!ctx.attachments) return attachmentFailure();
			const denied = () => toolFailure("file_write_denied", "Choose a safe project, @scratch/ or @run/out/ path.");
			if ([args.path,args.cwd ?? ""].some(s => s.split(/[\\/]/).some(p => p === ".." || p.toLowerCase() === ".nimblings"))) return denied();
			const cwd = args.cwd?.replace(/\/+$/, "");
			const virtual = virtualPath({ ...args, cwd }, ctx, true);
			if (virtual && typeof virtual !== "string") return virtual;
			const root = resolve(input.defaultCwd ?? process.cwd());
			let dest: string;
			let path: string;
			try {
				dest = virtual ?? (await resolveFileMutationAccessTarget(args, input)).path;
				if (virtual) {
					if (await managedAccess(ctx, dest, "write") !== "allowed") return denied();
					path = /^@(run|scratch)\//.test(args.path) ? args.path : cwd + "/" + args.path;
				} else {
					path = relative(root, dest).replaceAll("\\", "/");
					if (!path || isAbsolute(path) || safeChild(root, path) !== dest) return denied();
					const refusal = await filePathPolicyFailure(ctx, "write", dest, input);
					if (refusal) return refusal;
				}
			} catch { return denied(); }
			try {
				const source = await ctx.attachments.open(args.artifact_id);
				try {
					if (args.create_dirs) await mkdir(dirname(dest), { recursive: true });
					await copyAttachmentAtomically(source, dest, args.overwrite, ctx.cancellation, virtual ? "managed" : "project");
				} finally { await source.close(); }
				const { sha256, size_bytes, artifact_id } = source.metadata;
				const shell = path.startsWith("@scratch/") && virtual
					? '"$NIMBLINGS_SCRATCH_DIR/' + path.slice(9).replace(/["$`\\]/g, "\\$&") + '"' : undefined;
				const summary = `Exported ${size_bytes} bytes to ${path}.`;
				return { ok: true, summary, modelText: shell ? summary + " Use " + shell + " in shell.exec." : summary,
					structured: { status: "exported", path, artifact_id, size_bytes, sha256, verified: true, ...(shell ? { shell_path: shell } : {}) } };
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code?.startsWith("attachment_")) return attachmentFailure(error);
				if (code === "EEXIST") return toolFailure("file_exists", "Destination exists. Choose another name or set overwrite=true.");
				if (code === "tool_cancelled") return toolFailure(code, "Export cancelled.");
				return toolFailure("file_write_failed", "Could not save the attachment to the requested destination.");
			}
		},
	};
}
