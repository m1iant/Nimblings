import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "../../../../../core";
import { renderToolResultFollowups } from "../../../../../modelContext/builder";
import { toolResultProviderBytes } from "../../../../../modelContext/toolResultProjection";
import { createToolCancellationController, createToolInvocationService, createToolRegistry } from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { fileReadHandler } from "../../../../../tools/builtins/filesystemFileTools";
import { readBoundedUtf8File } from "../../../../../tools/builtins/filesystemRead";

vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return { ...original, open: vi.fn(original.open) };
});

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });
function setup(text: string) {
	const cwd = mkdtempSync(join(tmpdir(), "nimblings-slice18-file-")); dirs.push(cwd);
	const path = join(cwd, "source.txt"); writeFileSync(path, text);
	const persistence = createInMemoryToolInvocationPersistence();
	const service = createToolInvocationService({ registry: createToolRegistry([fileReadHandler({ defaultCwd: cwd })]), persistence });
	let call = 0;
	return { path, persistence, read: async (args: Record<string, JsonValue> = {}) => {
		call++;
		return (await service.execute({ tool_id: "tool:file.read", input: { path, ...args }, surface: "test",
			tool_invocation_id: `read_${call}`, operation_id: `operation_${call}`, provenance: {} })).result;
	} };
}
function data(value: unknown): Record<string, JsonValue> { return value as Record<string, JsonValue>; }

describe("bounded File reads and source-fenced continuation", () => {
	it("closes a handle that finishes opening after cancellation", async () => {
		const test = setup("content");
		const cancellation = createToolCancellationController();
		const originalOpen = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open;
		let handle!: Awaited<ReturnType<typeof originalOpen>>;
		vi.mocked(fsPromises.open).mockImplementationOnce(async (...args) => {
			handle = await originalOpen(...args);
			cancellation.abort();
			return handle;
		});
		const result = await readBoundedUtf8File(test.path, { path: test.path, start_line: 1, max_bytes: 65536, max_lines: 2000 }, cancellation);
		expect(result.error?.code).toBe("tool_cancelled");
		expect(handle.fd).toBe(-1);
	});

	it("clamps an actual 6 MiB single line despite an 8 MiB / 50000-line request, without archiving unread bytes", async () => {
		const text = "x".repeat(6 * 1024 * 1024), test = setup(text);
		const result = await test.read({ max_bytes: 8 * 1024 * 1024, max_lines: 50_000 });
		expect(result.ok).toBe(true);
		expect(Buffer.byteLength(result.modelText ?? "")).toBe(65536);
		expect(result.structured).toMatchObject({ size_bytes: text.length, line_count: 1,
			limits: { requested_max_bytes: 8388608, effective_max_bytes: 65536, requested_max_lines: 50000, effective_max_lines: 2000 },
			range: { start_byte: 0, end_byte: 65536, start_line: 1, line_count: 1 },
			continuation: { start_byte: 65536, expected_sha256: createHash("sha256").update(text).digest("hex") } });
		expect(test.persistence.artifacts).toEqual([]);
		expect(result.contentRefs).toBeUndefined();
	});

	it("reconstructs a multibyte single line from the actual model-visible cursor without skipped bytes", async () => {
		const text = "😀アé".repeat(14_000), test = setup(text);
		let args: Record<string, JsonValue> = {}, reconstructed = "", priorOffset = 0;
		for (let page = 0; page < 30; page++) {
			const result = await test.read(args);
			expect(result.ok).toBe(true);
			const item = renderToolResultFollowups([{ ...result, toolId: "tool:file.read", toolCallId: `call_${page}` }])[0];
			if (!item?.tool_result?.modelText) throw new Error("Missing projected file page");
			// The budget is what the provider receives (arguments plus the output text); the durable
			// structured facts stay beside it in the item but never travel (RUNTIME-TOOL-RESULT-PROJECTION-20261019).
			expect(toolResultProviderBytes(item.tool_result as Parameters<typeof toolResultProviderBytes>[0])).toBeLessThanOrEqual(65536);
			const projected = item.tool_result, metadata = data(projected.structured), range = data(metadata.range);
			// The execution header is one JSON line, followed by the exact retained file bytes.
			const modelText = item.tool_result.modelText;
			const body = modelText.slice(modelText.indexOf("\n") + 1);
			expect(body).not.toContain("�");
			expect(range.start_byte).toBe(priorOffset);
			expect(range.end_byte).toBe(priorOffset + Buffer.byteLength(body));
			reconstructed += body;
			priorOffset = Number(range.end_byte);
			if (!metadata.continuation) break;
			args = data(metadata.continuation);
			expect(Number(args.start_byte)).toBeGreaterThan(Number(range.start_byte));
		}
		expect(reconstructed).toBe(text);
	});

	it("rejects a stale cursor and a byte offset inside a UTF8 scalar", async () => {
		const test = setup("😀abc");
		const first = await test.read({ max_bytes: 4 });
		const continuation = data(data(first.structured).continuation);
		expect((await test.read({ ...continuation, start_byte: 1 })).error?.code).toBe("file_read_invalid_cursor");
		writeFileSync(test.path, "😀changed");
		const stale = await test.read(continuation);
		expect(stale.ok).toBe(false);
		expect(stale.error?.code).toBe("file_hash_mismatch");
		expect(stale.modelText).toBeUndefined();
	});

	it("rejects a source changed after the initial file snapshot", async () => {
		const test = setup("a".repeat(256 * 1024));
		const originalOpen = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open;
		vi.mocked(fsPromises.open).mockImplementationOnce(async (...args) => {
			const handle = await originalOpen(...args);
			const stat = handle.stat.bind(handle);
			vi.spyOn(handle, "stat").mockImplementationOnce(async () => {
				const before = await stat();
				appendFileSync(test.path, "changed");
				return before;
			});
			return handle;
		});
		const result = await test.read();
		expect(result.ok).toBe(false);
		expect(result.error?.code).toBe("file_changed_during_read");
		expect(result.modelText).toBeUndefined();
	});

	it("rejects too-small byte limits and ambiguous/missing continuation coordinates", async () => {
		const test = setup("😀tail");
		expect((await test.read({ max_bytes: 3 })).error?.code).toBe("file_read_byte_limit_too_small");
		expect((await test.read({ start_byte: 0 })).ok).toBe(false);
		expect((await test.read({ start_byte: 0, expected_sha256: "a".repeat(64), start_line: 1 })).ok).toBe(false);
	});

	it("caps lines while preserving raw CRLF and honest selected ranges", async () => {
		const test = setup("line\r\n".repeat(2500));
		const result = await test.read({ max_lines: 50_000 });
		expect(result.modelText).toBe("line\r\n".repeat(2000));
		expect(result.structured).toMatchObject({ line_count: 2501, range: { start_line: 1, line_count: 2000, start_byte: 0, end_byte: 12000 }, continuation: { start_byte: 12000 } });
		const next = await test.read(data(data(result.structured).continuation));
		expect(next.modelText).toBe("line\r\n".repeat(500));
		expect(next.structured).toMatchObject({ range: { start_line: 2001, start_byte: 12000, end_byte: 15000 } });
		expect(data(next.structured).continuation).toBeUndefined();
	});

	it.each(["", "a\n", "a\r\nb\r", "\ufefffirst\n"])("preserves empty/trailing-delimiter/BOM content: %j", async (text) => {
		const result = await setup(text).read();
		expect(result.modelText).toBe(text);
		expect(data(result.structured).continuation).toBeUndefined();
	});

	it("keeps ordinary 1-based start_line reads and EOF coordinates", async () => {
		const test = setup("a\nb\nc\n");
		expect((await test.read({ start_line: 2, max_lines: 1 })).structured).toMatchObject({ preview: "b\n", range: { start_line: 2, line_count: 1, start_byte: 2, end_byte: 4 } });
		expect((await test.read({ start_line: 100 })).structured).toMatchObject({ preview: "", range: { start_line: 4, line_count: 0, start_byte: 6, end_byte: 6 } });
	});

	it("does not invent a continuation when the bounded model projection still fits the complete file", async () => {
		const result = await setup("a".repeat(10_000)).read();
		const projected = renderToolResultFollowups([{ ...result, toolId: "tool:file.read" }])[0]?.tool_result;
		expect(projected).toBeDefined();
		expect(data(projected?.structured).range).toMatchObject({ start_byte: 0, end_byte: 10_000 });
		expect(data(projected?.structured).continuation).toBeUndefined();
		expect(data(projected?.structured).truncated).toBe(false);
	});
});
