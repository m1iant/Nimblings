import {
	IMAGE_GENERATION_TOOL_DESCRIPTION,
	IMAGE_GENERATION_TOOL_MANUAL,
} from "../../prompts";
import { safeChild, virtualPath } from "../builtins/virtualPath";
import { filePathPolicyFailure } from "../builtins/filesystemToolSupport";
import {
	mkdirSync,
	writeFileSync,
	existsSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import {
	dirname,
	basename,
	extname,
	isAbsolute,
	relative,
	resolve,
} from "node:path";

import type {
	ToolArtifactReadResult,
	ToolExecutionContext,
	ToolHandler,
	ToolResult,
	ToolSpec,
} from "../types";
import {
	IMAGE_ARTIFACT_ID_MAX_CHARS,
	IMAGE_GENERATION_TIMEOUT_MS,
	IMAGE_MAX_REFERENCES,
	IMAGE_PATH_MAX_CHARS,
	IMAGE_PROMPT_MAX_CHARS,
	IMAGE_REFERENCE_MAX_BYTES,
	IMAGE_REFERENCE_TOTAL_MAX_BYTES,
	IMAGE_GENERATION_TOOL_ID,
	ImageGenerationError,
	type ImageGenerationBackend,
	type ImageGenerationInput,
	type ImageReference,
	OPENAI_IMAGE_MODEL,
	imageAbortError,
	imageFailureResult,
	validateImageGenerationInput,
} from "./contracts";

export function createImageGenerationToolHandler(input: {
	backend: ImageGenerationBackend;
	workspaceRoot: string;
	model?: string;
	timeoutMs?: number;
}): ToolHandler<ImageGenerationInput> {
	const workspaceRoot = realpathSync(input.workspaceRoot);
	return {
		spec: createImageGenerationToolSpec(),
		validate: validateImageGenerationInput,
		async execute(validated, context) {
			const bounded = createImageAbort(
				context,
				input.timeoutMs ?? IMAGE_GENERATION_TIMEOUT_MS,
			);
			try {
				let target: string | undefined;
				let managed = false;
				if (validated.outputPath) {
					const virtual = virtualPath(
						{ path: validated.outputPath },
						context,
						true,
					);
					managed = virtual !== undefined;
					let path: string | ToolResult;
					try {
						path = virtual ?? safeChild(workspaceRoot, validated.outputPath);
					} catch (error) {
						throw new ImageGenerationError({
							code: "image_export_path_invalid",
							message: `Invalid output_path: ${error instanceof Error ? error.message : String(error)}`,
						});
					}
					if (typeof path !== "string") return path;
					const denied = await filePathPolicyFailure(context, "write", path, {
						defaultCwd: workspaceRoot,
					});
					if (denied) return denied;
					if (existsSync(path))
						throw new ImageGenerationError({
							code: "image_export_exists",
							message: "output_path already exists. Choose a new file.",
						});
					target = path;
				}
				const references = await loadReferences(
					validated,
					context,
					workspaceRoot,
				);
				const model = input.model ?? OPENAI_IMAGE_MODEL;
				const result = await boundedImageRender(
					input.backend,
					{
						model,
						prompt: validated.prompt,
						references,
						turnId: context.provenance.turn_id ?? context.tool_invocation_id,
					},
					bounded.signal,
				);
				if (bounded.signal.aborted) {
					throw imageAbortError(bounded.reason());
				}
				const saved = await persistImageResult(
					validated,
					references,
					result,
					context,
					model,
				);
				if (target && validated.outputPath) {
					try {
						const verified =
							virtualPath({ path: validated.outputPath }, context, true) ??
							safeChild(workspaceRoot, validated.outputPath);
						if (verified !== target) throw new Error("Export path changed");
						mkdirSync(dirname(target), {
							recursive: true,
							...(managed ? { mode: 0o700 } : {}),
						});
						writeFileSync(target, result.bytes, {
							flag: "wx",
							...(managed ? { mode: 0o600 } : {}),
						});
						const note = " Exported to " + validated.outputPath;
						return {
							...saved,
							summary: saved.summary + note,
							modelText: saved.modelText + note,
							uiText: saved.uiText + note,
							structured: {
								...(saved.structured as object),
								output_path: validated.outputPath,
							},
						};
					} catch {
						return {
							...saved,
							ok: false,
							summary: "Image saved as an Artifact but export failed.",
							error: {
								code: "image_export_failed",
								message: "Image export failed.",
								retryable: false,
							},
						};
					}
				}
				return saved;
			} catch (error) {
				return bounded.signal.aborted
					? imageFailureResult(imageAbortError(bounded.reason()))
					: imageFailureResult(error);
			} finally {
				bounded.finish();
			}
		},
	};
}

function boundedImageRender(
	backend: ImageGenerationBackend,
	request: Parameters<ImageGenerationBackend["render"]>[0],
	signal: AbortSignal,
): Promise<Awaited<ReturnType<ImageGenerationBackend["render"]>>> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (
			outcome:
				| {
						kind: "resolved";
						value: Awaited<ReturnType<ImageGenerationBackend["render"]>>;
				  }
				| { kind: "rejected"; error: unknown },
		) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			if (outcome.kind === "resolved") resolve(outcome.value);
			else reject(outcome.error);
		};
		const onAbort = () =>
			finish({
				kind: "rejected",
				error: imageAbortError("cancelled"),
			});
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		Promise.resolve()
			.then(() => backend.render(request, { signal }))
			.then(
				(value) => finish({ kind: "resolved", value }),
				(error: unknown) => finish({ kind: "rejected", error }),
			);
	});
}

export function createImageGenerationToolSpec(): ToolSpec {
	return {
		tool_id: IMAGE_GENERATION_TOOL_ID,
		display_name: "Generate or edit an image",
		description: IMAGE_GENERATION_TOOL_DESCRIPTION,
		manual: IMAGE_GENERATION_TOOL_MANUAL,
		spec_version: 1,
		namespace: "image_gen",
		phase: "phase2",
		input_schema: {
			type: "object",
			additionalProperties: false,
			required: ["prompt"],
			properties: {
				prompt: {
					type: "string",
					minLength: 1,
					maxLength: IMAGE_PROMPT_MAX_CHARS,
				},
				output_path: {
					type: "string",
					minLength: 1,
					maxLength: IMAGE_PATH_MAX_CHARS,
				},
				referenced_image_paths: {
					type: "array",
					maxItems: IMAGE_MAX_REFERENCES,
					items: {
						type: "string",
						minLength: 1,
						maxLength: IMAGE_PATH_MAX_CHARS,
					},
				},
				referenced_artifact_ids: {
					type: "array",
					maxItems: IMAGE_MAX_REFERENCES,
					items: {
						type: "string",
						minLength: 1,
						maxLength: IMAGE_ARTIFACT_ID_MAX_CHARS,
					},
				},
			},
		},
		kind: "image",
		mutating: true,
		source: { component: "tools", ref: "image/image-generation-tool" },
		annotations: {
			read_only: false,
			mutating: true,
			parallel_safe: false,
		},
	};
}

async function loadReferences(
	input: ImageGenerationInput,
	context: ToolExecutionContext,
	workspaceRoot: string,
): Promise<ImageReference[]> {
	const references = input.referencedImagePaths.length
		? await Promise.all(
				input.referencedImagePaths.map((path) =>
					loadWorkspaceReference(path, workspaceRoot, context),
				),
			)
		: await Promise.all(
				input.referencedArtifactIds.map((artifactId) =>
					loadArtifactReference(artifactId, context),
				),
			);
	const totalBytes = references.reduce(
		(total, reference) => total + reference.bytes.byteLength,
		0,
	);
	if (totalBytes > IMAGE_REFERENCE_TOTAL_MAX_BYTES) {
		throw new ImageGenerationError({
			code: "image_references_too_large",
			message: `Reference images exceed the ${IMAGE_REFERENCE_TOTAL_MAX_BYTES}-byte total limit.`,
		});
	}
	return references;
}

async function loadWorkspaceReference(
	rawPath: string,
	workspaceRoot: string,
	context: ToolExecutionContext,
): Promise<ImageReference> {
	const virtual = virtualPath({ path: rawPath }, context);
	let targetPath = rawPath;
	if (virtual) {
		if (typeof virtual !== "string")
			throw new ImageGenerationError({
				code: "image_reference_unavailable",
				message: virtual.summary,
			});
		targetPath = virtual;
	}
	const candidate = isAbsolute(targetPath)
		? targetPath
		: resolve(workspaceRoot, targetPath);
	let normalized: string;
	let allowedRoot = workspaceRoot;
	try {
		if (virtual) allowedRoot = realpathSync(dirname(targetPath));
		normalized = realpathSync(candidate);
	} catch {
		throw new ImageGenerationError({
			code: "image_reference_unavailable",
			message: `Reference image is unavailable: ${rawPath}`,
		});
	}
	assertWithinWorkspace(normalized, allowedRoot);
	const denied = await filePathPolicyFailure(context, "read", normalized, {
		defaultCwd: workspaceRoot,
	});
	if (denied) {
		throw new ImageGenerationError({
			code: "image_reference_denied",
			message: denied.summary,
		});
	}
	const stat = statSync(normalized);
	if (!stat.isFile()) {
		throw new ImageGenerationError({
			code: "image_reference_not_file",
			message: `Reference image is not a regular file: ${rawPath}`,
		});
	}
	if (stat.size > IMAGE_REFERENCE_MAX_BYTES) {
		throw new ImageGenerationError({
			code: "image_reference_too_large",
			message: `Reference image exceeds ${IMAGE_REFERENCE_MAX_BYTES} bytes: ${rawPath}`,
		});
	}
	const bytes = Uint8Array.from(readFileSync(normalized));
	return validatedReference(bytes, basename(normalized));
}

async function loadArtifactReference(
	artifactId: string,
	context: ToolExecutionContext,
): Promise<ImageReference> {
	if (context.attachments) {
		const meta = context.attachments.resolve(artifactId);
		if (!meta) throw new ImageGenerationError({ code: "attachment_not_accessible", message: "Reference attachment unavailable." });
		if (meta.size_bytes > IMAGE_REFERENCE_MAX_BYTES)
			throw new ImageGenerationError({ code: "image_reference_too_large", message: "Reference image exceeds the byte limit." });
		let bytes: Uint8Array;
		try { bytes = await context.attachments.readBytes(artifactId, IMAGE_REFERENCE_MAX_BYTES); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "attachment_content_missing")
				throw new ImageGenerationError({ code: "attachment_content_missing", message: "Reference image expired or missing. Ask for another upload." });
			throw new ImageGenerationError({ code: "attachment_content_invalid", message: "Cannot verify the reference image." });
		}
		return validatedArtifactReference({ ...meta, bytes });
	}
	if (!context.readArtifact) {
		throw new ImageGenerationError({
			code: "image_artifact_reader_unavailable",
			message: "Artifact-backed image editing is unavailable.",
		});
	}
	const artifact = await context.readArtifact(artifactId);
	if (!artifact) {
		throw new ImageGenerationError({
			code: "image_reference_artifact_missing",
			message: `Reference Artifact was not found: ${artifactId}`,
		});
	}
	if (artifact.size_bytes > IMAGE_REFERENCE_MAX_BYTES) {
		throw new ImageGenerationError({
			code: "image_reference_too_large",
			message: `Reference Artifact exceeds ${IMAGE_REFERENCE_MAX_BYTES} bytes: ${artifactId}`,
		});
	}
	return validatedArtifactReference(artifact);
}

function validatedArtifactReference(
	artifact: ToolArtifactReadResult,
): ImageReference {
	const reference = validatedReference(
		artifact.bytes,
		`${artifact.artifact_id}${extensionForMime(artifact.mime)}`,
	);
	if (reference.mime !== artifact.mime) {
		throw new ImageGenerationError({
			code: "image_reference_mime_mismatch",
			message: `Reference Artifact MIME does not match its bytes: ${artifact.artifact_id}`,
		});
	}
	return reference;
}

function validatedReference(bytes: Uint8Array, name: string): ImageReference {
	if (bytes.byteLength === 0) {
		throw new ImageGenerationError({
			code: "image_reference_empty",
			message: `Reference image is empty: ${name}`,
		});
	}
	const mime = imageMime(bytes);
	if (!mime) {
		throw new ImageGenerationError({
			code: "image_reference_type_unsupported",
			message: `Reference image must be PNG, JPEG, or WebP: ${name}`,
		});
	}
	return { mime, bytes, name: safeImageName(name, mime) };
}

function imageMime(bytes: Uint8Array): ImageReference["mime"] | undefined {
	if (
		bytes.length >= 8 &&
		[137, 80, 78, 71, 13, 10, 26, 10].every(
			(byte, index) => bytes[index] === byte,
		)
	)
		return "image/png";
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xff &&
		bytes[1] === 0xd8 &&
		bytes[2] === 0xff
	)
		return "image/jpeg";
	if (
		bytes.length >= 12 &&
		String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
		String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
	)
		return "image/webp";
	return undefined;
}

function persistImageResult(
	input: ImageGenerationInput,
	references: readonly ImageReference[],
	result: Readonly<{ mime: "image/png"; bytes: Uint8Array }>,
	context: ToolExecutionContext,
	model: string,
): Promise<ToolResult> | ToolResult {
	if (!context.writeArtifact) {
		throw new ImageGenerationError({
			code: "image_artifact_writer_unavailable",
			message: "Generated image persistence is unavailable.",
		});
	}
	return Promise.resolve(
		context.writeArtifact({
			role: "tool.image.generated",
			value: null,
			mime: result.mime,
			bytes: result.bytes,
			storage_preference: "file",
		}),
	).then((artifactId) => {
		const mode = references.length > 0 ? "edit" : "generate";
		return {
			ok: true,
			summary:
				mode === "edit" ? "Generated an edited image." : "Generated an image.",
			modelText: `Generated PNG Artifact ${artifactId}. To edit this image in a later call, pass referenced_artifact_ids: [${JSON.stringify(artifactId)}].`,
			uiText:
				mode === "edit" ? "Generated an edited image." : "Generated an image.",
			structured: {
				kind: "image.generation",
				mode,
				model,
				artifact_id: artifactId,
				mime: result.mime,
				size_bytes: result.bytes.byteLength,
				reference_count: references.length,
				prompt_chars: input.prompt.length,
			},
			contentRefs: [artifactId],
		};
	});
}

function createImageAbort(
	context: ToolExecutionContext,
	timeoutMs: number,
): {
	signal: AbortSignal;
	reason(): "cancelled" | "interrupted" | "timeout" | undefined;
	finish(): void;
} {
	const controller = new AbortController();
	let reason: "cancelled" | "interrupted" | "timeout" | undefined;
	const abort = (next: "cancelled" | "interrupted" | "timeout") => {
		if (controller.signal.aborted) return;
		reason = next;
		controller.abort();
	};
	const timer = setTimeout(() => abort("timeout"), timeoutMs);
	context.cancellation?.onAbort?.((next) =>
		abort(next === "host_closing" ? "cancelled" : next),
	);
	if (context.cancellation?.aborted) {
		abort(
			context.cancellation.reason === "interrupted"
				? "interrupted"
				: "cancelled",
		);
	}
	return {
		signal: controller.signal,
		reason: () => reason,
		finish: () => clearTimeout(timer),
	};
}

function assertWithinWorkspace(path: string, workspaceRoot: string): void {
	const relativePath = relative(workspaceRoot, path);
	if (
		relativePath === "" ||
		(!relativePath.startsWith("..") && !isAbsolute(relativePath))
	)
		return;
	throw new ImageGenerationError({
		code: "image_reference_outside_workspace",
		message: "Reference images must be inside the Workspace.",
	});
}

function safeImageName(name: string, mime: ImageReference["mime"]): string {
	const base = basename(name)
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.slice(0, 180);
	const extension = extensionForMime(mime);
	return extname(base).toLowerCase() === extension
		? base
		: `${base}${extension}`;
}

function extensionForMime(mime: string): string {
	if (mime === "image/jpeg") return ".jpg";
	if (mime === "image/webp") return ".webp";
	return ".png";
}
