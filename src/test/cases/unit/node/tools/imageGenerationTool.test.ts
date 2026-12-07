import {
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { testTime } from "../../../../support/common/testTime";

import {
	IMAGE_GENERATION_TOOL_ID,
	type ImageGenerationBackend,
	type ToolCancellationToken,
	type ToolExecutionContext,
	type ToolResult,
	createToolCancellationController,
	createImageGenerationToolHandler,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

const PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const tempRoots: string[] = [];

afterEach(() => {
	vi.useRealTimers();
	for (const root of tempRoots.splice(0)) {
		removeTempRoot(root);
	}
});

describe("tool:image.generate", () => {
	it("generates a PNG Artifact without persisting base64 in the ToolResult", async () => {
		const workspaceRoot = tempWorkspace();
		const requests: Parameters<ImageGenerationBackend["render"]>[0][] = [];
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				createImageGenerationToolHandler({
					workspaceRoot,
					backend: successfulBackend(requests),
				}),
			]),
			persistence,
		});

		const execution = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: { prompt: "A tiny blue robot on a clean white background" },
			surface: "test",
			provenance: { turn_id: "turn_image_1" },
		});

		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			model: "gpt-image-2",
			prompt: "A tiny blue robot on a clean white background",
			references: [],
			turnId: "turn_image_1",
		});
		expect(execution.result).toMatchObject({
			ok: true,
			summary: "Generated an image.",
			structured: {
				kind: "image.generation",
				mode: "generate",
				model: "gpt-image-2",
				artifact_id: "artifact_1",
				mime: "image/png",
				size_bytes: PNG_BYTES.byteLength,
				reference_count: 0,
			},
			contentRefs: ["artifact_1"],
		});
		expect(JSON.stringify(execution.result)).not.toContain(
			Buffer.from(PNG_BYTES).toString("base64"),
		);
		expect(persistence.artifacts[0]).toMatchObject({
			artifact_id: "artifact_1",
			role: "tool.image.generated",
			mime: "image/png",
			storage_preference: "file",
		});
		expect(persistence.artifacts[0]?.bytes).toEqual(PNG_BYTES);
		expect(persistence.events.at(-1)?.artifact_links).toEqual([
			{ artifact_id: "artifact_1", role: "tool.result.artifact" },
		]);
	});

	it("edits an explicit Workspace image and sends its detected MIME", async () => {
		const workspaceRoot = tempWorkspace();
		const referencePath = join(workspaceRoot, "reference.png");
		writeFileSync(referencePath, PNG_BYTES);
		const requests: Parameters<ImageGenerationBackend["render"]>[0][] = [];
		const service = imageService(
			workspaceRoot,
			successfulBackend(requests),
		);

		const execution = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: {
				prompt: "Make the robot red",
				referenced_image_paths: ["reference.png"],
			},
			surface: "test",
			provenance: {},
		});

		expect(execution.result).toMatchObject({
			ok: true,
			structured: { mode: "edit", reference_count: 1 },
		});
		expect(requests[0]?.references).toEqual([
			{
				mime: "image/png",
				bytes: PNG_BYTES,
				name: "reference.png",
			},
		]);
	});

	it("can edit the prior generated Artifact without exposing a storage path", async () => {
		const workspaceRoot = tempWorkspace();
		const requests: Parameters<ImageGenerationBackend["render"]>[0][] = [];
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([
				createImageGenerationToolHandler({
					workspaceRoot,
					backend: successfulBackend(requests),
				}),
			]),
			persistence,
		});
		const first = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: { prompt: "A first image" },
			surface: "test",
			provenance: {},
		});
		const artifactId = (
			first.result.structured as Record<string, unknown>
		).artifact_id;
		if (typeof artifactId !== "string") {
			throw new Error("Expected generated Artifact ID.");
		}
		const second = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: {
				prompt: "A revised image",
				referenced_artifact_ids: [artifactId],
			},
			surface: "test",
			provenance: {},
		});

		expect(artifactId).toBe("artifact_1");
		expect(second.result).toMatchObject({
			ok: true,
			structured: { mode: "edit", reference_count: 1 },
		});
		expect(requests[1]?.references[0]).toMatchObject({
			mime: "image/png",
			name: "artifact_1.png",
		});
	});

	it("rejects reference files that resolve outside the Workspace", async () => {
		const root = tempRoot();
		const workspaceRoot = join(root, "workspace");
		mkdirSync(workspaceRoot);
		writeFileSync(join(root, "outside.png"), PNG_BYTES);
		let backendCalls = 0;
		const service = imageService(workspaceRoot, {
			async render() {
				backendCalls += 1;
				return { mime: "image/png", bytes: PNG_BYTES };
			},
		});

		const execution = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: {
				prompt: "Do not read outside",
				referenced_image_paths: ["../outside.png"],
			},
			surface: "test",
			provenance: {},
		});

		expect(execution.result).toMatchObject({
			ok: false,
			error: { code: "image_reference_outside_workspace" },
		});
		expect(backendCalls).toBe(0);
	});

	it("rejects both reference selectors and more than five references", async () => {
		const workspaceRoot = tempWorkspace();
		const service = imageService(workspaceRoot, successfulBackend([]));
		const both = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: {
				prompt: "Invalid selectors",
				referenced_image_paths: ["a.png"],
				referenced_artifact_ids: ["artifact_1"],
			},
			surface: "test",
			provenance: {},
		});
		const tooMany = await service.execute({
			tool_id: IMAGE_GENERATION_TOOL_ID,
			input: {
				prompt: "Too many",
				referenced_artifact_ids: ["1", "2", "3", "4", "5", "6"],
			},
			surface: "test",
			provenance: {},
		});

		expect(both.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_invalid" },
		});
		expect(tooMany.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_invalid" },
		});
	});

	it("enforces the hard timeout even when the backend ignores AbortSignal", async () => {
		vi.useFakeTimers();
		const workspaceRoot = tempWorkspace();
		const handler = createImageGenerationToolHandler({
			workspaceRoot,
			timeoutMs: 100,
			backend: {
				render() {
					return new Promise(() => undefined);
				},
			},
		});
		const context = {
			tool_invocation_id: "tool_invocation_timeout",
			operation_id: "operation_timeout",
			surface: "test" as const,
			provenance: {},
		};
		const validated = await handler.validate?.(
			{ prompt: "Timeout image" },
			context,
		);
		if (!validated) throw new Error("Expected validated image input.");
		const execution = handler.execute(validated, context);
		await vi.advanceTimersByTimeAsync(100);

		expect(await execution).toMatchObject({
			ok: false,
			error: { code: "image_generation_timeout", retryable: true },
		});
	});
});


const IMAGE_CANCELLED_PIN: ToolResult = {
	ok: false,
	summary: "Image generation was cancelled.",
	modelText: "Image generation was cancelled.",
	error: {
		code: "image_generation_cancelled",
		message: "Image generation was cancelled.",
		retryable: false,
	},
};
const IMAGE_INTERRUPTED_PIN: ToolResult = {
	ok: false,
	summary: "Image generation was interrupted.",
	modelText: "Image generation was interrupted.",
	error: {
		code: "image_generation_interrupted",
		message: "Image generation was interrupted.",
		retryable: false,
	},
};
const IMAGE_ABORT_PINS = [
	{ reason: "cancelled" as const, expected: IMAGE_CANCELLED_PIN },
	{ reason: "interrupted" as const, expected: IMAGE_INTERRUPTED_PIN },
	{ reason: "host_closing" as const, expected: IMAGE_CANCELLED_PIN },
];

describe("Image abort compatibility pins", () => {
	it.each(IMAGE_ABORT_PINS)(
		"pins pre-aborted $reason with timer, subscription, state-read order",
		async ({ reason, expected }) => {
			vi.useFakeTimers();
			const cancellation = createToolCancellationController();
			cancellation.abort(reason);
			const order: string[] = [];
			const token: ToolCancellationToken = {
				get aborted() {
					order.push("read-aborted");
					return cancellation.aborted;
				},
				get reason() { return cancellation.reason; },
				onAbort(listener) {
					order.push("subscribe");
					expect(vi.getTimerCount()).toBe(1);
					return cancellation.onAbort?.(listener);
				},
			};
			const pin = imageAbortPin(token);
			await expectImageAbortPin(pin, expected);
			expect(order).toEqual(["subscribe", "read-aborted"]);
			expect(pin.render).toHaveBeenCalledTimes(0);
		},
		testTime(5_000),
	);

	it.each(IMAGE_ABORT_PINS)(
		"pins in-flight $reason with a non-cooperative backend",
		async ({ reason, expected }) => {
			vi.useFakeTimers();
			const cancellation = createToolCancellationController();
			const pin = imageAbortPin(cancellation);
			await flushImagePinMicrotasks();
			expect(pin.render).toHaveBeenCalledTimes(1);
			cancellation.abort(reason);
			await expectImageAbortPin(pin, expected);
			expect(pin.render.mock.calls[0]?.[1].signal.aborted).toBe(true);
			pin.finishBackend();
			await expectImageAbortPin(pin, expected);
			expect(pin.render).toHaveBeenCalledTimes(1);
		},
		testTime(5_000),
	);

	it("pins the complete Image hard-timeout result with a non-cooperative backend", async () => {
		vi.useFakeTimers();
		const pin = imageAbortPin();
		await flushImagePinMicrotasks();
		expect(pin.render).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(pin.timeoutMs);
		const expected: ToolResult = {
			ok: false,
			summary: "Image generation timed out.",
			modelText: "Image generation timed out.",
			error: {
				code: "image_generation_timeout",
				message: "Image generation timed out.",
				retryable: true,
			},
		};
		await expectImageAbortPin(pin, expected);
		expect(pin.render.mock.calls[0]?.[1].signal.aborted).toBe(true);
		pin.finishBackend();
		await expectImageAbortPin(pin, expected);
		expect(pin.render).toHaveBeenCalledTimes(1);
	}, testTime(5_000));
});

function imageAbortPin(cancellation?: ToolCancellationToken) {
	const timeoutMs = testTime(100);
	let resolveBackend!: (result: Awaited<ReturnType<ImageGenerationBackend["render"]>>) => void;
	const render = vi.fn<ImageGenerationBackend["render"]>(() => new Promise((resolve) => {
		resolveBackend = resolve;
	}));
	const writes = vi.fn(async () => "artifact_image_abort_pin");
	const handler = createImageGenerationToolHandler({
		workspaceRoot: tempWorkspace(),
		timeoutMs,
		backend: { render },
	});
	const context: ToolExecutionContext = {
		tool_invocation_id: "tool_invocation_image_abort_pin",
		operation_id: "operation_image_abort_pin",
		surface: "test",
		provenance: {},
		cancellation,
		writeArtifact: writes,
	};
	const observed: { settled: boolean; result?: ToolResult; error?: unknown } = { settled: false };
	void Promise.resolve(handler.execute({
		prompt: "Pinned image",
		referencedImagePaths: [],
		referencedArtifactIds: [],
	}, context)).then((result) => {
		observed.result = result;
		observed.settled = true;
	}, (error) => {
		observed.error = error;
		observed.settled = true;
	});
	return {
		timeoutMs, render, writes, observed,
		finishBackend: () => resolveBackend({ mime: "image/png", bytes: PNG_BYTES }),
	};
}

async function flushImagePinMicrotasks(): Promise<void> {
	for (let step = 0; step < 64; step++) await Promise.resolve();
}

async function expectImageAbortPin(pin: ReturnType<typeof imageAbortPin>, expected: ToolResult): Promise<void> {
	await flushImagePinMicrotasks();
	// A bounded microtask flush turns a broken abort race into an assertion failure.
	expect(pin.observed).toStrictEqual({ settled: true, result: expected });
	expect(pin.writes).toHaveBeenCalledTimes(0);
	expect(vi.getTimerCount()).toBe(0);
}

function imageService(
	workspaceRoot: string,
	backend: ImageGenerationBackend,
) {
	return createToolInvocationService({
		registry: createToolRegistry([
			createImageGenerationToolHandler({ workspaceRoot, backend }),
		]),
		persistence: createInMemoryToolInvocationPersistence(),
	});
}

function successfulBackend(
	requests: Parameters<ImageGenerationBackend["render"]>[0][],
): ImageGenerationBackend {
	return {
		async render(request) {
			requests.push(request);
			return { mime: "image/png", bytes: PNG_BYTES };
		},
	};
}

function tempWorkspace(): string {
	const root = tempRoot();
	const workspace = join(root, "workspace");
	mkdirSync(workspace);
	return workspace;
}

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "nimblings-image-tool-"));
	tempRoots.push(root);
	return root;
}

function removeTempRoot(root: string): void {
	rmSync(root, { recursive: true, force: true });
}
