import type { ViteDevServer } from "vite";

/** Observe fixture shutdown without changing its promise, deadline or result. */
export function diagnoseViteFixtureClose(
	server: ViteDevServer,
	label: string,
	log: (line: string) => void = console.log,
): void {
	const close = server.close.bind(server);
	server.close = () => {
		const started = performance.now();
		const result = close();
		const report = (value: Record<string, unknown>) => {
			try { log(`[vite-fixture-close] ${JSON.stringify({ label, ...value })}`); } catch { /* diagnostic only */ }
		};
		// Fixed wall-clock observation, not a test timeout or an alternative close.
		const timer = setTimeout(() => {
			const client = server.environments.client;
			const optimizer = client.depsOptimizer;
			const pending = (client as typeof client & { _pendingRequests?: Map<string, unknown> })._pendingRequests;
			report({ status: "pending", elapsedMs: performance.now() - started,
				httpListening: server.httpServer?.listening ?? false,
				wsClients: server.ws.clients.size,
				pendingModules: [...pending?.keys() ?? []], scanInFlight: !!optimizer?.scanProcessing,
				optimized: Object.keys(optimizer?.metadata.optimized ?? {}).length,
				discovered: Object.keys(optimizer?.metadata.discovered ?? {}).length });
		}, 5000);
		timer.unref?.();
		const finish = (status: string) => {
			clearTimeout(timer);
			report({ status, elapsedMs: performance.now() - started });
		};
		void result.then(() => finish("resolved"), () => finish("rejected"));
		return result;
	};
}
