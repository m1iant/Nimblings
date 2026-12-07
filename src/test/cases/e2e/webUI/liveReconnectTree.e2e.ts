import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page, type Request as BrowserRequest } from "@playwright/test";
import type { AdapterStreamInput, ModelStreamEvent } from "../../../../model";
import { buildSourceLinearDraftGraph, graphSourceArgs } from "../../../support/builders/graphSource";
import { testTime } from "../../../support/common/testTime";
import { test } from "../../../support/e2e/browserTest";
import { StabilizationAdapter, StabilizationBrowserHarness } from "../../../support/harnesses/uiStabilizationBrowser";

const gate = () => Promise.withResolvers<void>();
type Observation = { at: number; kind: string; [key: string]: unknown };

/** Only delays provider output. Graph creation and its result both belong to the product. */
class GraphAdapter extends StabilizationAdapter {
	readonly entered = gate();
	readonly announce = gate();
	readonly create = gate();
	graphId = "";
	override finishStream() { this.announce.resolve(); this.create.resolve(); }
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push({ at: new Date().toISOString(), call: input.call_context, request: structuredClone(input.request) });
		let event: ModelStreamEvent;
		if (this.requests.length === 1) {
			this.entered.resolve();
			await this.announce.promise;
			yield { kind: "text_delta", text: "Preparing the requested Graph. " };
			await this.create.promise;
			const draft = buildSourceLinearDraftGraph();
			event = { kind: "tool_call_completed", tool_call: {
				tool_call_id: "create_after_live_gap", tool_id: "tool:graph.create", arguments_json: graphSourceArgs({
					name: "Graph created across live gap", draft_graph: draft,
					execution_profile: { rerun: "safe", recovery: "restart", reason: "Deterministic output only." },
				}),
			} };
		} else {
			const actualInput = input.request.input.map(item => item.text).join("\n");
			this.graphId = [...actualInput.matchAll(/"graph_id"\s*:\s*"([^"\n]+)"/g)].at(-1)?.[1] ?? "";
			if (!this.graphId) throw new Error(`Actual graph.create result missing graph_id: ${actualInput.slice(-2_000)}`);
			event = { kind: "text_delta", text: "The actual Graph is saved." };
		}
		this.outputs.push({ call: input.call_context, event });
		yield event;
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}
class GraphHarness extends StabilizationBrowserHarness { override readonly adapter = new GraphAdapter(); }

/** Transport-only fault: native EventSource receives real AppServer bytes, or an actual socket close. */
class LiveRelay {
	readonly events: Observation[] = [];
	private readonly connections = new Map<ServerResponse, AbortController>();
	private readonly tasks = new Set<Promise<void>>();
	private admission = gate();
	private delivery = gate();
	private held = false;
	private readonly server = createServer((request, response) => {
		const controller = new AbortController();
		this.connections.set(response, controller);
		response.on("close", () => { controller.abort(); this.connections.delete(response); });
		const task = this.forward(request.url ?? "/", response, controller.signal);
		this.tasks.add(task);
		void task.finally(() => this.tasks.delete(task));
	});
	url = "";
	get openConnections() { return this.connections.size; }
	constructor(private readonly upstream: string) { this.admission.resolve(); this.delivery.resolve(); }
	async start() {
		await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
		this.note("relay-started", { pid: process.pid, url: this.url, upstream: this.upstream });
	}
	note(kind: string, detail: Record<string, unknown> = {}) { this.events.push({ at: Date.now(), kind, ...detail }); }
	stall() { if (!this.held) { this.held = true; this.delivery = gate(); } this.note("delivery-held"); }
	resumeBytes() { this.held = false; this.delivery.resolve(); this.note("delivery-released"); }
	disconnect() {
		this.admission = gate();
		this.note("sockets-destroyed");
		for (const [response, controller] of this.connections) { controller.abort(); response.destroy(); }
	}
	reconnect() { this.admission.resolve(); this.note("connections-released"); }
	private async wait(promise: Promise<void>, signal: AbortSignal) {
		if (signal.aborted) return;
		await new Promise<void>(resolve => {
			const finish = () => { signal.removeEventListener("abort", finish); resolve(); };
			signal.addEventListener("abort", finish, { once: true });
			void promise.then(finish);
		});
	}
	private async forward(path: string, response: ServerResponse, signal: AbortSignal) {
		try {
			await this.wait(this.admission.promise, signal);
			if (signal.aborted) return;
			this.note("upstream-connect", { path });
			const upstream = await fetch(`${this.upstream}${path}`, { signal });
			if (!upstream.ok || !upstream.body) throw new Error(`SSE upstream ${upstream.status}`);
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "access-control-allow-origin": "*" });
			response.flushHeaders();
			const reader = upstream.body.getReader();
			try {
				// Forward the actual opening comment even when all subsequent event bytes are held.
				let opening = "";
				while (!opening.includes("\n\n")) {
					const chunk = await reader.read();
					if (chunk.done) throw new Error("SSE ended before its opening comment");
					opening += new TextDecoder().decode(chunk.value);
				}
				const boundary = opening.indexOf("\n\n") + 2;
				const comment = opening.slice(0, boundary);
				if (!comment.startsWith(":")) throw new Error("Expected actual AppServer opening comment");
				response.write(comment);
				this.note("opening-forwarded", { path, bytes: Buffer.byteLength(comment) });
				const forward = async (bytes: Uint8Array) => {
					this.note("upstream-bytes", { bytes: bytes.byteLength });
					await this.wait(this.delivery.promise, signal);
					if (signal.aborted) return;
					response.write(bytes);
					this.note("bytes-forwarded", { bytes: bytes.byteLength });
				};
				if (opening.length > boundary) await forward(Buffer.from(opening.slice(boundary)));
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) break;
					await forward(chunk.value);
					if (signal.aborted) return;
				}
				response.end();
			} finally { await reader.cancel().catch(() => {}); }
		} catch (error) {
			if (!signal.aborted) { this.note("relay-error", { error: String(error) }); response.destroy(); }
		}
	}
	async stop() {
		this.admission.resolve(); this.resumeBytes();
		for (const [response, controller] of this.connections) { controller.abort(); response.destroy(); }
		if (this.server.listening) await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
		await Promise.all(this.tasks);
		this.note("relay-stopped", { listening: this.server.listening, connections: this.connections.size });
	}
}

type NativeEvent = { at: number; kind: string; url: string; cursor?: string; readyState: number };
const nativeEvents = (page: Page) => page.evaluate(() => (window as typeof window & { liveObservations: NativeEvent[] }).liveObservations);

async function observeNativeSource(page: Page, relay: LiveRelay) {
	await page.addInitScript(({ relayUrl }) => {
		const observations: NativeEvent[] = [];
		(window as typeof window & { liveObservations: NativeEvent[] }).liveObservations = observations;
		const sources: EventSource[] = [];
		(window as typeof window & { liveSources: EventSource[] }).liveSources = sources;
		const fetchReads: Observation[] = [];
		(window as typeof window & { liveFetchReads: Observation[] }).liveFetchReads = fetchReads;
		// This init script runs in Chromium; Bun's extra fetch.preconnect API is absent there.
		const browserWindow = window as unknown as { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
		const nativeFetch = browserWindow.fetch.bind(window);
		browserWindow.fetch = (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input), location.href).href;
			const isRead = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "GET" && /\/sessions\/[^/?]+(?:\?|$|\/elements\/tree\?view=navigation)/.test(url);
			if (isRead) fetchReads.push({ at: Date.now(), kind: "fetch-start", url });
			const result = nativeFetch(input, init);
			if (isRead) void result.then(response => {
				fetchReads.push({ at: Date.now(), kind: "fetch-headers", url, status: response.status, cacheControl: response.headers.get("cache-control") });
			}, error => fetchReads.push({ at: Date.now(), kind: "fetch-error", url, error: String(error) }));
			return result;
		};
		const NativeSource = window.EventSource;
		window.EventSource = class extends NativeSource {
			constructor(url: string | URL, options?: EventSourceInit) {
				const actual = new URL(url, location.href);
				// Redirect transport only; the product supplies the original path and cursor unchanged.
				super(`${relayUrl}${actual.pathname}${actual.search}`, options);
				sources.push(this);
				for (const kind of ["open", "error", "target_updated", "content_delta", "model_activity", "server_notice", "heartbeat"]) {
					this.addEventListener(kind, event => observations.push({
						at: Date.now(), kind, url: actual.href, readyState: this.readyState,
						...("lastEventId" in event ? { cursor: String(event.lastEventId) } : {}),
					}));
				}
			}
		};
	}, { relayUrl: relay.url });
}

for (const scenario of ["known cursor", "no cursor", "old read", "read retry", "silent stream"] as const) {
	test(`Graph navigation after a live gap: ${scenario}`, async ({ page, browser }) => {
		test.setTimeout(testTime(120_000));
		const harness = new GraphHarness();
		let relay: LiveRelay | undefined;
		const reads: Observation[] = [];
		const pending = new Set<BrowserRequest>();
		const network: Observation[] = [];
		const cdp = await page.context().newCDPSession(page);
		await cdp.send("Network.enable");
		cdp.on("Network.requestWillBeSent", event => network.push({ at: Date.now(), kind: "request", id: event.requestId, url: event.request.url }));
		cdp.on("Network.requestServedFromCache", event => network.push({ at: Date.now(), kind: "cache", id: event.requestId }));
		cdp.on("Network.responseReceived", event => network.push({ at: Date.now(), kind: "response", id: event.requestId, url: event.response.url, disk: event.response.fromDiskCache, worker: event.response.fromServiceWorker }));
		let sessionPath = "";
		const isRead = (request: BrowserRequest) => request.method() === "GET" && (
			new URL(request.url()).pathname === sessionPath || request.url().includes("/elements/tree?view=navigation"));
		page.on("request", request => { if (isRead(request)) { pending.add(request); reads.push({ at: Date.now(), kind: "read-start", url: request.url() }); } });
		const finish = (request: BrowserRequest) => { if (pending.delete(request)) reads.push({ at: Date.now(), kind: "read-finished", url: request.url() }); };
		page.on("requestfinished", finish); page.on("requestfailed", finish);
		const oldRead = gate();
		try {
			await harness.start();
			await harness.browserEvidence(browser);
			relay = new LiveRelay(harness.host!.url);
			await relay.start();
			if (scenario === "no cursor") relay.stall();
			await observeNativeSource(page, relay);
			if (scenario === "silent stream") await page.clock.install();
			await page.goto(harness.url);
			await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill("Create one saved Graph, without running it.");
			await page.getByRole("button", { name: "Send", exact: true }).click();
			await harness.adapter.entered.promise;
			await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBeTruthy();
			const sid = new URL(page.url()).searchParams.get("session")!;
			sessionPath = `/sessions/${sid}`;
			await expect.poll(async () => (await nativeEvents(page)).filter(event => event.kind === "open").length).toBe(1);
			await expect(page.locator(".live-pill")).toHaveCount(0);
			await expect.poll(() => pending.size).toBe(0);
			harness.adapter.announce.resolve();
			if (scenario !== "no cursor") await expect.poll(async () => (await nativeEvents(page)).some(event => !!event.cursor)).toBe(true);
			await expect.poll(() => pending.size).toBe(0);
			const before = await (await page.request.get(`${harness.host!.url}${sessionPath}`)).json();
			expect(before.preview_graphs).toHaveLength(0);
			await expect(page.locator('[data-tree-kind="graph"]')).toHaveCount(0);
			if (scenario === "silent stream") await page.clock.pauseAt(new Date(Date.now() + 1_000));
			relay.stall();
			if (scenario === "old read") {
				const captured = gate();
				let held = false;
				await page.route(`**${sessionPath}`, async route => {
					if (held) { await route.continue(); return; }
					held = true;
					const response = await route.fetch();
					const body = await response.json();
					expect(body.preview_graphs).toHaveLength(0);
					reads.push({ at: Date.now(), kind: "old-read-held" }); captured.resolve();
					await oldRead.promise;
					await route.fulfill({ response });
					reads.push({ at: Date.now(), kind: "old-read-released" });
				});
				await page.evaluate(() => window.dispatchEvent(new Event("nimblings:refresh")));
				await captured.promise;
				expect([...pending].some(request => new URL(request.url()).pathname === sessionPath)).toBe(true);
			}
			if (scenario !== "silent stream") {
				relay.disconnect();
				await expect.poll(async () => (await nativeEvents(page)).filter(event => event.kind === "error").length).toBe(1);
			}
			const faultStarted = Date.now();
			harness.adapter.create.resolve();
			await expect.poll(() => harness.adapter.requests.length).toBeGreaterThanOrEqual(2);
			expect(harness.adapter.graphId).not.toBe("");
			const actual = await (await page.request.get(`${harness.host!.url}${sessionPath}`)).json();
			expect(actual.preview_graphs.some((graph: { graph_id: string }) => graph.graph_id === harness.adapter.graphId)).toBe(true);
			relay.note("graph-readable", { graphId: harness.adapter.graphId });
			const row = page.locator(`[data-tree-item-id="graph:${harness.adapter.graphId}"]`);
			await expect(row).toHaveCount(0);
			if (scenario === "silent stream") {
				const delivered = relay.events.filter(event => event.kind === "bytes-forwarded").length;
				// Advance production's real 45-second contract, without a new timing setting.
				await page.clock.runFor(45_001);
				expect(await page.evaluate(() => (window as typeof window & { liveSources: EventSource[] }).liveSources[0]!.readyState)).toBe(2);
				expect((await nativeEvents(page)).filter(event => event.kind === "error")).toHaveLength(0);
				// Silence already waited 45 seconds: a replacement must start without another five.
				await expect.poll(async () => (await nativeEvents(page)).filter(event => event.kind === "open").length).toBe(2);
				await page.clock.resume();
				await expect(row).toBeVisible();
				await expect(page.locator(".live-pill")).toHaveCount(0);
				const lastOpen = (await nativeEvents(page)).filter(event => event.kind === "open").at(-1)!;
				const fetches = await page.evaluate(() => (window as typeof window & { liveFetchReads: Observation[] }).liveFetchReads);
				expect(fetches.some(event => event.kind === "fetch-start" && event.at >= lastOpen.at && String(event.url).endsWith(sessionPath))).toBe(true);
				expect(relay.events.filter(event => event.kind === "bytes-forwarded")).toHaveLength(delivered);
				expect(relay.events.some(event => event.kind === "delivery-released")).toBe(false);
				relay.note("graph-visible");
				await harness.capture(page, "graph-recovered-by-silence-watchdog");

			} else {
				let failures = 0;
				if (scenario === "read retry") await page.route(`**${sessionPath}`, async route => {
					if (failures < 4) {
						failures++;
						reads.push({ at: Date.now(), kind: "temporary-503", attempt: failures });
						await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"test-only temporary read failure"}' });
					} else { reads.push({ at: Date.now(), kind: "read-restored" }); await route.continue(); }
				});
				relay.reconnect();
				await expect.poll(async () => (await nativeEvents(page)).filter(event => event.kind === "open").length).toBe(2);
				const lastOpen = (await nativeEvents(page)).filter(event => event.kind === "open").at(-1)!;
				const cursor = new URL(lastOpen.url).searchParams.get("after_server_message_id");
				expect(!!cursor).toBe(scenario !== "no cursor");
				oldRead.resolve();
				// Event bodies remain held: the native open-triggered authoritative read must suffice.
				await expect(row).toBeVisible({ timeout: testTime(25_000) });
				relay.note("graph-visible");
				await expect(page.locator(".live-pill")).toHaveCount(0);
				if (scenario === "read retry") {
					expect(failures).toBe(4);
					const failed = reads.filter(event => event.kind === "temporary-503").at(-1)!;
					const restored = reads.find(event => event.kind === "read-restored")!;
					expect(restored.at - failed.at).toBeGreaterThanOrEqual(4_900);
				}
				// Chromium sees the Session request even when Playwright's Request listener omits it.
				// Assert both the actual fetch and uncached wire response, not only a request callback.
				const fetches = await page.evaluate(() => (window as typeof window & { liveFetchReads: Observation[] }).liveFetchReads);
				for (const suffix of [sessionPath, "/elements/tree?view=navigation"]) {
					expect(fetches.some(event => event.kind === "fetch-start" && event.at >= lastOpen.at && String(event.url).endsWith(suffix))).toBe(true);
					expect(network.some(event => event.kind === "response" && event.at >= lastOpen.at && String(event.url).endsWith(suffix) && !event.disk && !event.worker)).toBe(true);
				}

				await harness.capture(page, "graph-recovered-on-open");
				await harness.record("recovery-result", { scenario, graphId: harness.adapter.graphId, elapsed: Date.now() - faultStarted, lastOpen, failures });
			}
		} finally {
			oldRead.resolve(); harness.adapter.finishStream();
			await harness.record("network", network);
			await harness.record("native-events", page.isClosed() ? [] : await nativeEvents(page).catch(() => []));
			await harness.record("browser-fetch-reads", page.isClosed() ? [] : await page.evaluate(() => (window as typeof window & { liveFetchReads: Observation[] }).liveFetchReads).catch(() => []));
			try { await page.close(); await relay?.stop(); }
			finally {
				await harness.record("live-timeline", { scenario, relay: relay?.events ?? [], reads });
				await harness.stop();
			}
		}
	});
}
