import { onlineManager, type Query, type QueryClient, type QueryFilters } from "@tanstack/react-query";

type ReadRefresh = {
	generation: number;
	dirty: boolean;
	stopped: boolean;
	stop(): void;
	settle(error?: unknown, throughGeneration?: number): void;
	wait(): Promise<void>;
};
const refreshes = new WeakMap<QueryClient, Map<Query, ReadRefresh>>();

/**
 * Each query can finish its current read. Changes received after that read
 * started require one trailing read; further pushes merge into that boundary.
 * Passing an array deduplicates overlapping families in one update.
 * Inactive/disabled/offline reads stay stale for their next enabled read.
 */
export function invalidateReadQueries(
	client: QueryClient,
	filters: QueryFilters | readonly QueryFilters[],
	options: { throwOnError?: boolean } = {},
): Promise<void> {
	const cache = client.getQueryCache();
	const queries = new Set((Array.isArray(filters) ? filters : [filters]).flatMap((filter) => cache.findAll(filter)));
	let running = refreshes.get(client);
	if (!running) { running = new Map(); refreshes.set(client, running); }
	// Start lightweight interaction reads first within this batch. All reads
	// still start immediately; a slow queue never holds up history or live work.
	const requests = [...queries].sort((a, b) => refreshPriority(a) - refreshPriority(b)).map((query) => {
		query.invalidate();
		const current = running.get(query);
		if (current) { current.dirty = true; current.generation++; return current.wait(); }
		// Also watch an existing request when it is no longer enabled: its old
		// response would otherwise clear the new invalidation on completion.
		if (!canRefresh(query) && query.state.fetchStatus === "idle") return Promise.resolve();
		return schedule(client, running, query);
	});
	const done = Promise.all(requests).then(() => undefined);
	return options.throwOnError ? done : done.catch(() => undefined);
}

function refreshPriority(query: Query): number {
	const key = query.queryKey;
	return key[0] === "read" && (key[2] === "queue" || key[2] === "steers") ? 0 : 1;
}

/** Detach trailing work when a Session is frozen or its live owner is disposed. */
export function disposeReadInvalidations(client: QueryClient, filters: QueryFilters): void {
	const running = refreshes.get(client);
	for (const query of client.getQueryCache().findAll(filters)) running?.get(query)?.stop();
}

function canRefresh(query: Query): boolean {
	return onlineManager.isOnline() && query.isActive() && !query.isDisabled() && !query.isStatic();
}

function schedule(client: QueryClient, running: Map<Query, ReadRefresh>, query: Query): Promise<void> {
	let waiters: Array<{ generation: number; resolve(): void; reject(error: unknown): void }> = [];
	let interrupt: (() => void) | undefined;
	const entry: ReadRefresh = {
		generation: 1, dirty: true, stopped: false,
		wait: () => !canRefresh(query) || entry.stopped || query.state.fetchStatus === "paused"
			? Promise.resolve()
			: new Promise<void>((resolve, reject) => { waiters.push({ generation: entry.generation, resolve, reject }); }),
		settle: (error, throughGeneration = Infinity) => {
			const ready = waiters.filter((waiter) => waiter.generation <= throughGeneration);
			waiters = waiters.filter((waiter) => waiter.generation > throughGeneration);
			for (const waiter of ready) {
				if (error === undefined) waiter.resolve(); else waiter.reject(error);
			}
		},
		stop: () => {
			entry.stopped = true;
			if (running.get(query) === entry) running.delete(query);
			interrupt?.(); entry.settle();
		},
	};
	running.set(query, entry);
	const cache = client.getQueryCache();
	const ownsQuery = () => cache.get(query.queryHash) === query;
	const unsubscribe = cache.subscribe((event) => {
		if (event.query !== query) return;
		if (event.type === "removed") entry.stop();
		// A paused fetch may wait indefinitely. Refresh completion never claims
		// that it succeeded; the query remains invalidated and reconnect retries.
		if (query.state.fetchStatus === "paused") entry.settle();
	});
	const unsubscribeOnline = onlineManager.subscribe((online) => { if (!online) entry.settle(); });
	// One microtask combines synchronous receipt/hint overlap without a debounce
	// or a quiet-period requirement that could starve under continuous updates.
	void Promise.resolve().then(async () => {
		try {
			while (!entry.stopped && ownsQuery()) {
				const existing = query.state.fetchStatus !== "idle";
				if (!canRefresh(query) && !existing) break;
				if (!canRefresh(query) || query.state.fetchStatus === "paused") entry.settle();
				entry.dirty = existing;
				const snapshotGeneration = existing ? 0 : entry.generation;
				const fetched = query.fetch(undefined, { cancelRefetch: false }).then(
					() => ({ error: undefined }), (error: unknown) => ({ error }),
				);
				const interrupted = new Promise<undefined>((resolve) => { interrupt = () => resolve(undefined); });
				if (entry.stopped) interrupt?.();
				const outcome = await Promise.race([fetched, interrupted]);
				interrupt = undefined;
				if (entry.stopped) {
					// Disposing the scheduler does not cancel another owner's read.
					// If it carries an older snapshot, retain the stale flag afterwards.
					if (entry.dirty) void fetched.then(() => { if (ownsQuery()) query.invalidate(); });
					break;
				}
				// Each caller waits only for a read begun after its own update;
				// continuous later pushes cannot retain callers indefinitely.
				entry.settle(outcome?.error, snapshotGeneration);
				if (!entry.dirty) return;
				query.invalidate();
				if (!canRefresh(query)) break;
			}
			if (entry.dirty && ownsQuery()) query.invalidate();
			entry.settle();
		} finally {
			unsubscribe();
			unsubscribeOnline();
			if (running.get(query) === entry) running.delete(query);
		}
	});
	return entry.wait();
}
