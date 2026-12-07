import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { testTime } from "../../../../support/common/testTime";
import { mcpCancellationToolResult } from "../../../../../mcp/cancellation";
import { createToolCancellationController } from "../../../../../tools/cancellation";
import { createImageGenerationToolHandler, IMAGE_GENERATION_TOOL_ID, type ImageGenerationBackend } from "../../../../../tools";
import { createToolInvocationService } from "../../../../../tools/invocationService";
import { createToolRegistry } from "../../../../../tools/registry";
import { createMcpToolHandlers } from "../../../../../tools/builtins/mcpTools";
import type { ToolCancellationReason, ToolHandler } from "../../../../../tools/types";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import type { JsonValue } from "../../../../../core";

const HOST_CLOSING_DURING =
	"The host stopped waiting for this tool call while it was shutting down, before it returned a result. Its effect is unknown: it may already have taken effect. The call was not retried automatically. Check what it did before deciding whether to make it again.";
const HOST_CLOSING_BEFORE =
	"The host stopped this tool call while it was shutting down, before the call ran. The call was not started again. You can decide whether to make it again.";

/** A handler that waits for the cancellation it is given and answers the way Web tools do. */
function webLikeHandler(detail?: JsonValue): ToolHandler<Record<string, never>> {
	return {
		spec: {
			tool_id: "tool:test.web_like",
			display_name: "Web-like",
			description: "Waits until cancelled.",
			input_schema: { type: "object", properties: {}, additionalProperties: false },
			kind: "builtin",
			spec_hash: "spec_test_web_like",
			annotations: { read_only: true },
		},
		validate: () => ({}),
		async execute(ignoredInput, context) {
			const reason = await new Promise<ToolCancellationReason>((resolve) => context.cancellation?.onAbort?.(resolve));
			return { ok: false, summary: `Web search was ${reason}.`, error: { code: reason, message: `Web search was ${reason}.`, retryable: false, ...(detail !== undefined ? { detail_json: detail } : {}) } };
		},
	};
}

/** A real MCP tool handler whose server call waits for the cancellation and answers with MCP's own cancellation result. */
function mcpHandlers() {
	return createMcpToolHandlers({
		catalog: { generated_at: "2026-11-14T00:00:00Z", tools: [{ server_id: "srv", tool_name: "slow" }] },
		executeTool: async (ignoredInput, context) => {
			const reason = await new Promise<ToolCancellationReason>((resolve) => context.cancellation?.onAbort?.(resolve));
			return mcpCancellationToolResult(reason, { server_id: "srv", tool_name: "slow" });
		},
	});
}

async function run(toolId: string, reason: ToolCancellationReason, when: "before" | "during", detail?: JsonValue) {
	const cancellation = createToolCancellationController();
	const service = createToolInvocationService({
		registry: createToolRegistry([webLikeHandler(detail), ...mcpHandlers()]),
		persistence: createInMemoryToolInvocationPersistence(),
	});
	if (when === "before") cancellation.abort(reason);
	const running = service.execute({ tool_id: toolId, input: {}, surface: "captain_agent_tool_call", provenance: {}, cancellation });
	if (when === "during") setTimeout(() => cancellation.abort(reason), 10);
	const execution = await running;
	return { summary: execution.result.summary, code: execution.result.error?.code, message: execution.result.error?.message,
		...(execution.result.error?.detail_json !== undefined ? { detail_json: execution.result.error.detail_json } : {}) };
}

describe("a non-command tool call stopped while the host shuts down", () => {
	it.each([
		["tool:test.web_like", "cancelled"],
		["mcp:srv.slow", "tool_cancelled"],
	] as const)("%s says the host stopped it, keeping its own error code", async (toolId, code) => {
			expect(await run(toolId, "host_closing", "during")).toEqual({ summary: HOST_CLOSING_DURING, code, message: HOST_CLOSING_DURING,
				detail_json: { kind: "host_closing_tool_stopped", stage: "started" } });
	});

	it("says the host stopped it when the call was stopped before it ran", async () => {
		expect(await run("tool:test.web_like", "host_closing", "before")).toEqual({
			summary: HOST_CLOSING_BEFORE,
			code: "cancelled",
			message: HOST_CLOSING_BEFORE,
			detail_json: { kind: "host_closing_tool_stopped", stage: "before_execution" },
		});
	});

	for (const detail of [{ kind: "provider_detail", reason: "cancelled", retry_after: 3 }, ["original", 17], "original detail", null] satisfies JsonValue[]) {
		it(`preserves the tool's existing error detail inside the host-close marker (${JSON.stringify(detail)})`, async () => {
			expect(await run("tool:test.web_like", "host_closing", "during", detail)).toMatchObject({
				detail_json: { kind: "host_closing_tool_stopped", stage: "started", prior_detail_json: detail },
			});
		});
	}

	it.each([
		["tool:test.web_like", "cancelled", { summary: "Web search was cancelled.", code: "cancelled", message: "Web search was cancelled." }],
		["tool:test.web_like", "interrupted", { summary: "Web search was interrupted.", code: "interrupted", message: "Web search was interrupted." }],
		["mcp:srv.slow", "cancelled", { code: "tool_cancelled", message: "MCP tool call cancelled." }],
		["mcp:srv.slow", "interrupted", { code: "tool_interrupted", message: "MCP tool call interrupted." }],
	] as const)("%s keeps its own wording when the user stopped it (%s)", async (toolId, reason, expected) => {
		expect(await run(toolId, reason, "during")).toMatchObject(expected);
	});

	it.each([
		["cancelled", "Tool invocation cancelled before execution."],
		["interrupted", "Tool invocation interrupted before execution."],
	] as const)("keeps the before-execution wording for a user stop (%s)", async (reason, message) => {
		expect(await run("tool:test.web_like", reason, "before")).toMatchObject({ code: reason, message });
	});
});

const tempRoots: string[] = [];
afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Runs the real image handler through the real invocation service; the backend has started when the stop arrives. */
async function runImage(stop: { reason: ToolCancellationReason } | "timeout" | "backend_failure") {
	const root = mkdtempSync(join(tmpdir(), "nimblings-image-host-closing-"));
	tempRoots.push(root);
	const workspaceRoot = join(root, "workspace");
	mkdirSync(workspaceRoot);
	let started!: () => void;
	const backendStarted = new Promise<void>((resolve) => { started = resolve; });
	const backend: ImageGenerationBackend = {
		render(ignoredRequest, options) {
			started();
			return new Promise((ignoredResolve, reject) => {
				if (stop === "backend_failure") reject(new Error("upstream rejected the prompt"));
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		},
	};
	const persistence = createInMemoryToolInvocationPersistence();
	const service = createToolInvocationService({
		registry: createToolRegistry([createImageGenerationToolHandler({ workspaceRoot, backend, timeoutMs: stop === "timeout" ? testTime(50) : testTime(60_000) })]),
		persistence,
	});
	const cancellation = createToolCancellationController();
	const running = service.execute({ tool_id: IMAGE_GENERATION_TOOL_ID, input: { prompt: "A small red kite" }, surface: "captain_agent_tool_call", provenance: {}, cancellation });
	await backendStarted;
	if (typeof stop === "object") cancellation.abort(stop.reason);
	const execution = await running;
	const terminal = persistence.events.at(-1);
	return {
		result: execution.result,
		persisted: { event_type: terminal?.event_type, result: terminal?.result },
	};
}

describe("an image generation stopped while the host shuts down", () => {
	it("says the host stopped waiting in every text the model and the record keep, with the image error code and failure outcome", async () => {
		const { result, persisted } = await runImage({ reason: "host_closing" });
		const expected = {
			ok: false,
			summary: HOST_CLOSING_DURING,
			modelText: HOST_CLOSING_DURING,
			error: { code: "image_generation_cancelled", message: HOST_CLOSING_DURING, retryable: false,
				detail_json: { kind: "host_closing_tool_stopped", stage: "started" } },
		};
		expect(result).toEqual(expected);
		expect(persisted).toEqual({ event_type: "tools.tool_invocation.failed", result: expected });
	});

	it.each([
		[{ reason: "cancelled" }, "image_generation_cancelled", "Image generation was cancelled."],
		[{ reason: "interrupted" }, "image_generation_interrupted", "Image generation was interrupted."],
		["timeout", "image_generation_timeout", "Image generation timed out."],
		["backend_failure", "image_generation_failed", "Image generation failed."],
	] as const)("keeps its own result for %j", async (stop, code, message) => {
		const { result, persisted } = await runImage(stop);
		expect(result).toMatchObject({ ok: false, summary: message, modelText: message, error: { code, message } });
		expect(persisted).toMatchObject({ event_type: "tools.tool_invocation.failed", result: { summary: message, modelText: message, error: { code, message } } });
	});
});
