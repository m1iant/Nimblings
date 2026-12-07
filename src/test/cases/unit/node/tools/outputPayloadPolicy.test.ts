import { describe, expect, it } from "vitest";

import {
	boundedUtf8TextPreview,
	jsonValueUtf8Bytes,
	writeToolArtifact,
} from "../../../../../tools";
import type {
	ToolArtifactWriteInput,
	ToolExecutionContext,
} from "../../../../../tools";

describe("tools output payload policy", () => {
	it.each(["head", "head_tail"] as const)("WP06 bounds a lone-surrogate preview in %s mode", (mode) => {
		const text = "\ud8000123456789";
		const preview = boundedUtf8TextPreview(text, 9, {
			mode,
			omissionMarker: () => "...",
		});
		expect(new TextEncoder().encode(preview.text).length).toBeLessThanOrEqual(9);
		expect(preview.omittedBytes).toBeGreaterThanOrEqual(0);
	});

	it("builds bounded UTF-8 previews with byte metadata", () => {
		const preview = boundedUtf8TextPreview("abcdef", 3);

		expect(preview).toEqual({
			text: "abc",
			bytes: 6,
			truncated: true,
			omittedBytes: 3,
		});
		expect(boundedUtf8TextPreview("abc", 3)).toEqual({
			text: "abc",
			bytes: 3,
			truncated: false,
		});
	});

	it("does not split UTF-8 characters and can render head/tail previews", () => {
		expect(boundedUtf8TextPreview("aあb", 2)).toEqual({
			text: "a",
			bytes: 5,
			truncated: true,
			omittedBytes: 4,
		});

		const preview = boundedUtf8TextPreview("0123456789", 9, {
			mode: "head_tail",
			omissionMarker: () => "...",
		});

		expect(preview).toEqual({
			text: "012...789",
			bytes: 10,
			truncated: true,
			omittedBytes: 4,
		});
	});

	it("writes Artifacts with file storage when the inline byte limit is exceeded", async () => {
		const writes: ToolArtifactWriteInput[] = [];
		const context = toolContext((input) => {
			writes.push(input);
			return `artifact_${writes.length}`;
		});

		const ref = await writeToolArtifact(context, {
			role: "tool.test.large",
			value: "abcd",
			mime: "text/plain",
			inlineByteLimit: 3,
		});

		expect(ref).toBe("artifact_1");
		expect(writes).toEqual([
			{
				role: "tool.test.large",
				value: "abcd",
				mime: "text/plain",
				storage_preference: "file",
			},
		]);
	});

	it("preserves an explicit storage preference", async () => {
		const writes: ToolArtifactWriteInput[] = [];
		const context = toolContext((input) => {
			writes.push(input);
			return "artifact_json";
		});

		const ref = await writeToolArtifact(context, {
			role: "tool.test.json",
			value: { ok: true },
			mime: "application/json",
			storagePreference: "inline",
			inlineByteLimit: 1,
		});

		expect(ref).toBe("artifact_json");
		expect(jsonValueUtf8Bytes({ ok: true })).toBe(11);
		expect(writes[0]?.storage_preference).toBe("inline");
	});

	it("returns undefined when no content writer is available", async () => {
		const ref = await writeToolArtifact(toolContext(), {
			role: "tool.test.missing",
			value: "value",
		});

		expect(ref).toBeUndefined();
	});
});

function toolContext(
	writeArtifact?: (input: ToolArtifactWriteInput) => string,
): ToolExecutionContext {
	return {
		tool_invocation_id: "tool_invocation_content_overflow",
		operation_id: "operation_content_overflow",
		surface: "test",
		provenance: {},
		writeArtifact,
	};
}
