import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createToolCancellationController,
	createToolInvocationService, createToolRegistry,
	type ToolHandler, type ToolResult,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

/** Far longer than any tool call in these cases takes; nothing may settle or time out by itself in that time. */
const LONG_WAIT_MS = 60_000;
const success: ToolResult = { ok: true, summary: "read completed" };
function deferred() {
	let resolve!: (result: ToolResult) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<ToolResult>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}
function setup(toolId: string, execute: ToolHandler["execute"], readOnly = true) {
	const handler: ToolHandler = { spec: {
		tool_id: toolId, kind: "builtin", description: "Liveness fixture", input_schema: { type: "object" },
		annotations: { read_only: readOnly, mutating: !readOnly },
	}, execute };
	const persistence = createInMemoryToolInvocationPersistence();
	const service = createToolInvocationService({ registry: createToolRegistry([handler]), persistence });
	let sequence = 0;
	return { persistence, service, invoke: (cancellation?: ReturnType<typeof createToolCancellationController>) => service.execute({
		tool_id: toolId, input: {}, surface: "test", provenance: {}, cancellation,
		tool_invocation_id: `liveness_${++sequence}`, operation_id: `operation_liveness_${sequence}`,
	}) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("tool execution liveness", () => {
	it.each(["cancelled", "interrupted", "host_closing"] as const)("settles %s even if the local reader ignores cancellation", async (reason) => {
		const cancellation = createToolCancellationController();
		const test = setup("tool:file.read", () => new Promise(() => {}));
		const execution = test.invoke(cancellation);
		await vi.advanceTimersByTimeAsync(0);
		cancellation.abort(reason);
		const outcome = reason === "host_closing" ? "cancelled" : reason;
		expect((await execution).result.error?.code).toBe(`tool_${outcome}`);
		expect(test.persistence.events.at(-1)?.payload).toMatchObject({ outcome });
		await vi.advanceTimersByTimeAsync(LONG_WAIT_MS);
		expect(test.persistence.events).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["tool:graph.run", "tool:web.fetch", "tool:file.write"])("passes %s straight to its handler with no timer", async (id) => {
		const pending = deferred();
		const test = setup(id, () => pending.promise, id !== "tool:file.write");
		const execution = test.invoke();
		await vi.advanceTimersByTimeAsync(LONG_WAIT_MS * 2);
		expect(test.persistence.events).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
		pending.resolve(success);
		expect((await execution).result.ok).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	// The local reads are the tools the cancel/interrupt race guards. Nothing but a cancel or interrupt may end them early:
	// no time limit, no heartbeat, no timer, however long the handler takes.
	it.each(["tool:file.read", "tool:search.glob", "tool:search.grep"])("leaves %s to its handler with no time limit and no timer until it returns", async (id) => {
		const pending = deferred();
		const test = setup(id, () => pending.promise);
		const execution = test.invoke();
		await vi.advanceTimersByTimeAsync(LONG_WAIT_MS * 2);
		expect(test.persistence.events).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
		pending.resolve(success);
		expect((await execution).result.ok).toBe(true);
		expect(test.persistence.events).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("leaves no timer behind when a handler throws", async () => {
		const test = setup("tool:file.read", () => { throw new Error("read failed"); });
		expect((await test.invoke()).result.ok).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("leaves no timer behind when persistence refuses the start", async () => {
		const execute = vi.fn(() => success);
		const test = setup("tool:file.read", execute);
		test.persistence.appendEvent = () => { throw new Error("start failed"); };
		await expect(test.invoke()).rejects.toThrow();
		expect(execute).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
});
