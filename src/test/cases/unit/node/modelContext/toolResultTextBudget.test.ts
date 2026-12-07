import { describe, expect, it } from "vitest";
import { resolveModelLimits, toolOutputByteLimit } from "../../../../../core";
import { renderBoundedToolResultFollowup, toolResultProviderBytes, toolResultProviderOutput } from "../../../../../modelContext/toolResultProjection";

describe("conservative tool-result text budget", () => {
	it.each([
		["dense JSON/HTML", JSON.stringify({ html: '<a href="x">&amp;</a>'.repeat(4000), reset_html: "[]{}\\\"".repeat(4000) })],
		["multibyte", "かき😀\\n".repeat(8000)],
		["prose", "ordinary tool output ".repeat(5000)],
	])("bounds %s deterministically and leaves the durable source unchanged", (ignoredName, modelText) => {
		const source = { toolId: "tool:shell.exec", ok: true, modelText, toolArguments: { command: "print" },
			providerMetadata: { provider_call_id: "call_budget", provider_tool_name: "shell_exec" } };
		const original = JSON.stringify(source);
		const maxBytes = toolOutputByteLimit(resolveModelLimits({ model_id: "gpt-6.1-sol" }));
		const result = renderBoundedToolResultFollowup(source, { maxBytes });
		expect(Buffer.byteLength(toolResultProviderOutput(result.followup))).toBeLessThanOrEqual(10_000);
		expect(result).toEqual(renderBoundedToolResultFollowup(source, { maxBytes }));
		expect(JSON.stringify(source)).toBe(original);
	});

	it.each([256, 512, 1024])("does not silently raise a %i-token setting to a 4 KiB floor", (maxBytes) => {
		const source = { toolId: "tool:file.read", toolCallId: "call_small", ok: false, summary: "read failed", modelText: "x".repeat(20_000),
			structured: { path: `/${"long".repeat(500)}`, sha256: "a".repeat(64), size_bytes: 20_000, range: { start_byte: 0, end_byte: 20_000, start_line: 1 } },
			toolArguments: { path: "file.txt" }, providerMetadata: { provider_call_id: "call_small", provider_tool_name: "file_read" } };
		const { followup } = renderBoundedToolResultFollowup(source, { maxBytes });
		expect(followup.toolArguments).toEqual(source.toolArguments);
		expect(followup.ok).toBe(false);
		expect(Buffer.byteLength(toolResultProviderOutput(followup))).toBeLessThanOrEqual(maxBytes);
		expect(toolResultProviderOutput(followup)).toMatch(/shortened|omitted/);
	});

	it.each(["tool:file.read", "tool:flow.variables.get"])("also fits a plain %s result at the smallest supported setting", (toolId) => {
		const source = { toolId, toolCallId: "call_review", ok: false, summary: "failed",
			modelText: "x".repeat(20_000) };
		const result = renderBoundedToolResultFollowup(source, { maxBytes: 256 });
		expect(result.followup.toolCallId).toBe(source.toolCallId);
		expect(result.followup.ok).toBe(false);
		expect(result.followup.modelText).toContain("omitted");
		expect(toolResultProviderBytes(result.followup, result.segment)).toBeLessThanOrEqual(256);
	});
});
