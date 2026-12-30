import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { useReadQuery } from "../../../../../webUI/data/readQuery";
import { onlineManager, QueryClient, QueryClientProvider, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disposeReadInvalidations, invalidateReadQueries } from "../../../../../webUI/data/readInvalidation";
import { readContentText } from "../../../../../webUI/data/readClient";
import { readModelSelection } from "../../../../../webUI/settings/modelSelectionClient";
import { queryClient } from "../../../../../webUI/data/queryClient";
import { readQueryFn } from "../../../../../webUI/data/readQueryAttempt";

const key = ["read", "session_refresh", "queue"] as const;
const filter = { queryKey: key, exact: true };
const clients: QueryClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) { client.clear(); client.unmount(); } onlineManager.setOnline(true); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("shared read invalidation scheduling", () => {
	it("does not delay an imperative navigation fallback with observed page-read retries", async () => {
		vi.useFakeTimers();
		const client = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
		client.mount(); clients.push(client);
		const fetch = vi.fn().mockRejectedValue(new TypeError("name read failed"));
		vi.stubGlobal("fetch", fetch);
		let failure: unknown;
		const navigation = client.fetchQuery({ queryKey: ["read", "session_navigation", "teammate"],
			queryFn: readQueryFn(({ readClient }) => readClient.teammate("session_navigation", "teammate_worker")),
		}).catch(error => { failure = error; });
		await vi.advanceTimersByTimeAsync(1);
		expect(failure).toMatchObject({ code: "network" });
		expect(fetch).toHaveBeenCalledTimes(1);
		await navigation;
	});

	it("expires a stuck SessionPage read and retries without blocking a graph update behind it", async () => {
		vi.useFakeTimers();
		const client = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
		client.mount(); clients.push(client);
		const graphKey = ["read", "session_graph", "session"];
		client.setQueryData(graphKey, { status: "ok", graphs: [] });
		let firstSignal: AbortSignal | undefined;
		const fetch = vi.fn().mockImplementationOnce((ignoredUrl: string, init: RequestInit) => {
			firstSignal = init.signal!;
			return new Promise((ignoredResolve, reject) => firstSignal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
		}).mockImplementation(async () => new Response(JSON.stringify({ status: "ok", graphs: [{ graph_id: "created_graph" }] })));
		vi.stubGlobal("fetch", fetch);
		// Exercise the actual observed-read policy, independently of imperative fetchQuery defaults.
		function PageRead() { useReadQuery(graphKey, ({ readClient }) => readClient.sessionPage("session_graph")); return null; }
		renderToString(createElement(QueryClientProvider, { client }, createElement(PageRead)));
		const read = client.getQueryCache().find({ queryKey: graphKey })!;
		const observer = new QueryObserver(client, { ...read.options, queryKey: graphKey, staleTime: Infinity });
		const unsubscribe = observer.subscribe(() => {});
		try {
			const first = invalidateReadQueries(client, { queryKey: graphKey });
			await vi.advanceTimersByTimeAsync(1);
			const graphCreated = invalidateReadQueries(client, { queryKey: graphKey });
			let refreshed = false;
			void Promise.all([first, graphCreated]).then(() => { refreshed = true; });
			await vi.advanceTimersByTimeAsync(31_010);
			expect(firstSignal?.aborted).toBe(true);
			expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
			expect(client.getQueryData(graphKey)).toMatchObject({ graphs: [{ graph_id: "created_graph" }] });
			expect(refreshed).toBe(true);
		} finally { unsubscribe(); }
	});

	it.each(["json", "text", "model"])("allows a slow %s retry to finish after thirty seconds and resets the next fetch to the short deadline", async (kind) => {
		vi.useFakeTimers();
		const client = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
		clients.push(client); client.mount();
		const signals: AbortSignal[] = [];
		let calls = 0;
		vi.stubGlobal("fetch", vi.fn((ignoredUrl: string, init: RequestInit) => {
			const signal = init.signal!; signals.push(signal); calls++;
			return new Promise<Response>((resolve, reject) => {
				const timer = calls === 2 ? setTimeout(() => resolve(Response.json({ status: "ok", graphs: ["fresh"], model_selection: { control: { session_id: "slow-session", conversation_id: "captain" }, marker: "fresh" } })), 34_000) : undefined;
				signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("aborted", "AbortError")); }, { once: true });
			});
		}));
		const options = { queryKey: ["read", "slow-session", kind], staleTime: 0, queryFn: readQueryFn<unknown>(({ readClient, signal, timeoutMs }) => kind === "json"
			? readClient.sessionPage("slow-session") : kind === "text" ? readContentText("/sessions/slow-session/content", signal, timeoutMs)
				: readModelSelection({ sessionId: "slow-session", conversationId: "captain" }, signal, timeoutMs)), retry: 1 };
		const first = client.fetchQuery(options).catch(error => error);
		await vi.advanceTimersByTimeAsync(31_001);
		expect(signals).toHaveLength(2);
		expect(signals[0]!.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(30_001);
		expect(signals[1]!.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(4_000);
		expect(JSON.stringify(await first)).toContain("fresh");
		const next = client.fetchQuery({ ...options, retry: false }).catch(error => error);
		await vi.advanceTimersByTimeAsync(30_001);
		expect(signals[2]!.aborted).toBe(true);
		expect(await next).toBeInstanceOf(Error);
	});

	it("keeps concurrent queries to the same URL on independent deadlines and bounds retries at sixty seconds", async () => {
		vi.useFakeTimers();
		const client = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
		clients.push(client); client.mount();
		const signals: AbortSignal[] = [];
		vi.stubGlobal("fetch", vi.fn((ignoredUrl: string, init: RequestInit) => {
			const signal = init.signal!; signals.push(signal);
			return new Promise((ignoredResolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
		}));
		const queryFn = readQueryFn(({ readClient }) => readClient.sessionPage("shared-url"));
		const retried = client.fetchQuery({ queryKey: ["first"], queryFn, retry: 1 }).catch(error => error);
		await vi.advanceTimersByTimeAsync(31_001);
		expect(signals).toHaveLength(2);
		const independent = client.fetchQuery({ queryKey: ["second"], queryFn, retry: false }).catch(error => error);
		await vi.advanceTimersByTimeAsync(30_001);
		expect(signals[2]!.aborted).toBe(true);
		expect(await independent).toMatchObject({ code: "timeout" });
		expect(signals[1]!.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(signals[1]!.aborted).toBe(true);
		expect(await retried).toMatchObject({ code: "timeout" });
	});

	it("publishes cached-read progress without aborting, then reads updates arriving after each snapshot", async () => {
		const { client, requests, observer, unsubscribe } = delayedRead();
		const values: number[] = [];
		const unwatch = observer.subscribe((result) => { if (result.data !== undefined) values.push(result.data); });
		const receipt = invalidateReadQueries(client, filter);
		await until(() => requests.length === 1);
		const pushes = Array.from({ length: 8 }, () => invalidateReadQueries(client, [filter, { queryKey: ["read", "session_refresh"] }]));
		expect(requests).toHaveLength(1);
		expect(requests[0]?.signal.aborted).toBe(false);
		requests[0]?.resolve(1);
		await until(() => requests.length === 2);
		await receipt;
		expect(client.getQueryData(key)).toBe(1);
		expect(values).toContain(1);
		const later = invalidateReadQueries(client, filter);
		requests[1]?.resolve(2);
		await until(() => requests.length === 3);
		expect(client.getQueryData(key)).toBe(2);
		requests[2]?.resolve(3);
		await Promise.all([receipt, later, ...pushes]);
		expect(client.getQueryData(key)).toBe(3);
		expect(client.getQueryState(key)?.isInvalidated).toBe(false);
		expect(requests.every((request) => !request.signal.aborted)).toBe(true);
		unwatch(); unsubscribe();
	});

	it("does not mistake an existing ordinary request for a post-update snapshot", async () => {
		const { client, observer, requests, unsubscribe } = delayedRead();
		const old = observer.refetch();
		expect(requests).toHaveLength(1);
		const update = invalidateReadQueries(client, filter);
		await tick();
		requests[0]?.resolve(1);
		await old;
		await until(() => requests.length === 2);
		expect(client.getQueryData(key)).toBe(1);
		requests[1]?.resolve(2);
		await update;
		expect(client.getQueryData(key)).toBe(2);
		unsubscribe();
	});

	it("lets an urgent queue finish independently of a slow Captain read", async () => {
		const { client, requests, unsubscribe } = delayedRead();
		const captainKey = ["read", "session_refresh", "element", "captain"];
		client.setQueryData(captainKey, 0);
		const captainRequest = deferred();
		const captainObserver = new QueryObserver(client, { queryKey: captainKey, queryFn: () => captainRequest.promise, staleTime: Infinity });
		const unsubscribeCaptain = captainObserver.subscribe(() => undefined);
		const captainRefresh = invalidateReadQueries(client, { queryKey: captainKey });
		const queueRefresh = invalidateReadQueries(client, filter);
		await until(() => requests.length === 1);
		requests[0]?.resolve(7);
		await queueRefresh;
		expect(client.getQueryData(key)).toBe(7);
		expect(captainObserver.getCurrentResult().isFetching).toBe(true);
		captainRequest.resolve(8); await captainRefresh;
		unsubscribeCaptain(); unsubscribe();
	});

	it("starts queue reads before history in a shared refresh without awaiting either", async () => {
		const client = newClient();
		const started: string[] = [];
		const captainRequest = deferred();
		const queueRequest = deferred();
		const keys = [["read", "session_refresh", "element", "captain"], key];
		const unsubscribes = keys.map((queryKey, index) => {
			client.setQueryData(queryKey, 0);
			return new QueryObserver(client, { queryKey, staleTime: Infinity, queryFn: () => {
				started.push(index === 0 ? "captain" : "queue");
				return index === 0 ? captainRequest.promise : queueRequest.promise;
			} }).subscribe(() => undefined);
		});
		const refresh = invalidateReadQueries(client, { queryKey: ["read", "session_refresh"] });
		await until(() => started.length === 2);
		expect(started).toEqual(["queue", "captain"]);
		captainRequest.resolve(1);
		await until(() => client.getQueryData(keys[0]!) === 1);
		expect(client.getQueryState(key)?.fetchStatus).toBe("fetching");
		queueRequest.resolve(2);
		await refresh;
		expect(client.getQueryData(key)).toBe(2);
		for (const unsubscribe of unsubscribes) unsubscribe();
	});

	it("retains cached data and reports final errors, without an automatic retry loop", async () => {
		const { client, requests, unsubscribe } = delayedRead();
		const first = invalidateReadQueries(client, filter);
		await until(() => requests.length === 1);
		requests[0]?.reject(new Error("read unavailable"));
		await first;
		expect(client.getQueryData(key)).toBe(0);
		expect(client.getQueryState(key)?.status).toBe("error");
		expect(requests).toHaveLength(1);
		const second = invalidateReadQueries(client, filter, { throwOnError: true });
		const rejected = expect(second).rejects.toThrow("still unavailable");
		await until(() => requests.length === 2);
		requests[1]?.reject(new Error("still unavailable"));
		await rejected;
		const retry = invalidateReadQueries(client, filter);
		await until(() => requests.length === 3);
		requests[2]?.resolve(3); await retry;
		expect(client.getQueryData(key)).toBe(3);
		unsubscribe();
	});

	it("serves a pending newer update even when the earlier read fails", async () => {
		const { client, requests, unsubscribe } = delayedRead();
		const first = invalidateReadQueries(client, filter, { throwOnError: true });
		const rejected = expect(first).rejects.toThrow("old request failed");
		await until(() => requests.length === 1);
		const newer = invalidateReadQueries(client, filter);
		requests[0]?.reject(new Error("old request failed"));
		await until(() => requests.length === 2);
		requests[1]?.resolve(2);
		await Promise.all([rejected, newer]);
		expect(client.getQueryData(key)).toBe(2);
		unsubscribe();
	});

	it("invalidates inactive, disabled and static reads without fetching them", async () => {
		const client = newClient();
		const read = vi.fn(async () => 1);
		const disabledKey = [...key, "disabled"];
		const staticKey = [...key, "static"];
		for (const queryKey of [key, disabledKey, staticKey]) client.setQueryData(queryKey, 0);
		const disabled = new QueryObserver(client, { queryKey: disabledKey, queryFn: read, enabled: false });
		const unDisabled = disabled.subscribe(() => undefined);
		const fixed = new QueryObserver(client, { queryKey: staticKey, queryFn: read, staleTime: "static" });
		const unFixed = fixed.subscribe(() => undefined);
		await invalidateReadQueries(client, { queryKey: key });
		expect(read).not.toHaveBeenCalled();
		for (const queryKey of [key, disabledKey, staticKey]) expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
		disabled.setOptions({ queryKey: disabledKey, queryFn: read, enabled: true, staleTime: Infinity });
		await until(() => client.getQueryData(disabledKey) === 1);
		expect(read).toHaveBeenCalledTimes(1);
		unDisabled(); unFixed();
	});

	it("keeps an update stale when a cached request finishes after the observer disables", async () => {
		const { client, requests, observer, queryFn, unsubscribe } = delayedRead();
		const first = invalidateReadQueries(client, filter);
		await until(() => requests.length === 1);
		const next = invalidateReadQueries(client, filter);
		observer.setOptions({ queryKey: key, queryFn, enabled: false, staleTime: Infinity });
		requests[0]?.resolve(1);
		await Promise.all([first, next]);
		expect(requests).toHaveLength(1);
		expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		observer.setOptions({ queryKey: key, queryFn, enabled: true, staleTime: Infinity });
		expect(requests).toHaveLength(2);
		requests[1]?.resolve(2);
		await until(() => client.getQueryData(key) === 2);
		unsubscribe();
	});

	it("leaves offline reads stale and follows a previously paused read after reconnect", async () => {
		const { client, requests, observer, unsubscribe } = delayedRead();
		onlineManager.setOnline(false);
		await invalidateReadQueries(client, filter);
		expect(requests).toHaveLength(0);
		expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		const paused = observer.refetch();
		expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
		await invalidateReadQueries(client, filter);
		expect(requests).toHaveLength(0);
		onlineManager.setOnline(true);
		await until(() => requests.length === 1);
		requests[0]?.resolve(1);
		await paused;
		await until(() => requests.length === 2);
		requests[1]?.resolve(2);
		await until(() => client.getQueryData(key) === 2);
		unsubscribe();
	});

	it.each(["dispose", "remove"])("stops pending trailing work on %s without resurrecting a removed cache", async (action) => {
		const { client, requests, unsubscribe } = delayedRead();
		const first = invalidateReadQueries(client, filter);
		await until(() => requests.length === 1);
		const next = invalidateReadQueries(client, filter);
		if (action === "dispose") disposeReadInvalidations(client, filter);
		else client.removeQueries(filter);
		await Promise.all([first, next]);
		requests[0]?.resolve(1);
		await tick();
		expect(requests).toHaveLength(1);
		if (action === "remove") expect(client.getQueryState(key)).toBeUndefined();
		else expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		unsubscribe();
	});

	it("awaits fresh work after an offline interval instead of reusing its already-settled refresh promise", async () => {
		const { client, requests, unsubscribe } = delayedRead();
		const first = invalidateReadQueries(client, filter);
		await until(() => requests.length === 1);
		onlineManager.setOnline(false);
		await first;
		await invalidateReadQueries(client, filter);
		onlineManager.setOnline(true);
		let settled = false;
		const resumed = invalidateReadQueries(client, filter, { throwOnError: true });
		void resumed.then(() => { settled = true; }, () => { settled = true; });
		const rejected = expect(resumed).rejects.toThrow("reconnected read failed");
		await tick();
		expect(settled).toBe(false);
		requests[0]?.resolve(1);
		await until(() => requests.length === 2);
		expect(settled).toBe(false);
		requests[1]?.reject(new Error("reconnected read failed"));
		await rejected;
		unsubscribe();
	});

	it("can resume immediately after disposal while the original request finishes", async () => {
		const { client, requests, unsubscribe } = delayedRead();
		const first = invalidateReadQueries(client, filter);
		await until(() => requests.length === 1);
		disposeReadInvalidations(client, filter);
		const resumed = invalidateReadQueries(client, filter);
		await first;
		expect(requests).toHaveLength(1);
		requests[0]?.resolve(1);
		await until(() => requests.length === 2);
		requests[1]?.resolve(2);
		await resumed;
		expect(client.getQueryData(key)).toBe(2);
		expect(client.getQueryState(key)?.isInvalidated).toBe(false);
		unsubscribe();
	});
});

function newClient() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
	client.mount(); clients.push(client); return client;
}
function deferred() {
	let resolve!: (value: number) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<number>((done, fail) => { resolve = done; reject = fail; });
	return { promise, resolve, reject };
}
function delayedRead(queryKey: QueryKey = key) {
	const client = newClient();
	client.setQueryData(queryKey, 0);
	const requests: Array<ReturnType<typeof deferred> & { signal: AbortSignal }> = [];
	const queryFn = ({ signal }: { signal: AbortSignal }) => {
		const request = { ...deferred(), signal };
		requests.push(request);
		signal.addEventListener("abort", () => request.reject(new Error("request aborted")), { once: true });
		return request.promise;
	};
	const observer = new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity });
	const unsubscribe = observer.subscribe(() => undefined);
	return { client, observer, queryFn, requests, unsubscribe };
}
async function tick() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
async function until(check: () => boolean) { for (let i = 0; i < 100 && !check(); i++) await Promise.resolve(); expect(check()).toBe(true); }
