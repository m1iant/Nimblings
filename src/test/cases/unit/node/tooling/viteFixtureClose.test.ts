import type { ViteDevServer } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diagnoseViteFixtureClose } from "../../../../support/e2e/viteFixtureClose";

function fixture(log?: (line: string) => void) {
	let resolve!: () => void;
	let reject!: (reason: unknown) => void;
	const original = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
	const close = vi.fn(() => original);
	const optimizerClose = vi.fn();
	const pluginClose = vi.fn();
	const client = { depsOptimizer: { close: optimizerClose, scanProcessing: Promise.resolve(), metadata: { optimized: { react: {} }, discovered: { zod: {} } } },
		_pendingRequests: new Map([["/src/pending.tsx", {}]]), pluginContainer: { close: pluginClose } };
	const server = { close, httpServer: { listening: false }, environments: { client }, ws: { clients: new Set() } } as unknown as ViteDevServer;
	const lines: string[] = [];
	diagnoseViteFixtureClose(server, "constructed", log ?? (line => lines.push(line)));
	const entries = () => lines.map(line => JSON.parse(line.slice("[vite-fixture-close] ".length)));
	return { server, original, close, resolve, reject, optimizerClose, pluginClose, entries };
}

afterEach(() => { vi.useRealTimers(); });

describe("Vite fixture close diagnostics", () => {
	it("preserves the original promise and cancels diagnostics on ordinary close", async () => {
		vi.useFakeTimers();
		const f = fixture();
		expect(f.server.close()).toBe(f.original);
		f.resolve(); await f.original;
		await vi.advanceTimersByTimeAsync(6000);
		expect(f.entries()).toEqual([{ label: "constructed", status: "resolved", elapsedMs: expect.any(Number) }]);
		expect(f.close).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("prints one five-second overview while leaving a stalled close and its rejection unchanged", async () => {
		vi.useFakeTimers();
		const f = fixture();
		const result = f.server.close();
		const failure = new Error("original close failure");
		const rejected = expect(result).rejects.toBe(failure);
		await vi.advanceTimersByTimeAsync(4999);
		expect(f.entries()).toEqual([]);
		await vi.advanceTimersByTimeAsync(10001);
		expect(f.entries()).toEqual([{ label: "constructed", status: "pending", elapsedMs: expect.any(Number), httpListening: false,
			wsClients: 0, pendingModules: ["/src/pending.tsx"], scanInFlight: true, optimized: 1, discovered: 1 }]);
		expect(result).toBe(f.original);
		expect(f.close).toHaveBeenCalledTimes(1);
		expect(f.optimizerClose).not.toHaveBeenCalled();
		expect(f.pluginClose).not.toHaveBeenCalled();
		f.reject(failure); await rejected;
		expect(f.entries().at(-1).status).toBe("rejected");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not let broken logging change a successful close", async () => {
		vi.useFakeTimers();
		const f = fixture(() => { throw new Error("broken output"); });
		const result = f.server.close();
		await vi.advanceTimersByTimeAsync(5000);
		f.resolve(); await result;
		expect(result).toBe(f.original);
		expect(vi.getTimerCount()).toBe(0);
	});
});
