import type { Frame, Page, Request, Response } from "@playwright/test";
import type { ScenarioActionResult } from "../engine/runtime";
import type { WebUIAction } from "../webuiActionSchema";

type ConnectionEvent = {
	kind: string;
	at: string;
	state?: string;
	path?: string;
	ready_state?: number;
	connection_id?: string;
	error_type?: string;
	http_status?: number;
	replay_cleanup?: boolean;
};
type PendingRequest = {
	method: string;
	path: string;
	started_at: string;
	response_received_at?: string;
	timing?: ReturnType<Request["timing"]>;
};
type RequestSummary = PendingRequest & {
	status?: number;
	finished_at?: string;
	outcome: "pending" | "finished" | "failed";
	error_type?: string;
	graph_ids?: string[];
	summary_error?: string;
};
type NetworkFailure = {
	at: string;
	method: string;
	path: string;
	url: string;
	status?: number;
	error_type?: string;
	phase:
		| "before_browser_failure"
		| "after_browser_failure"
		| "after_replay_close_started";
	replay_cleanup: boolean;
};
type TargetGraph =
	| { status: "not_applicable" }
	| { status: "unresolved"; graph_binding_id: string }
	| { status: "resolved"; graph_id: string; session_id: string | null };
type ReadSummary = RequestSummary & {
	kind: "session_page" | "navigation_tree";
	contains_target_graph: boolean | "unknown" | "not_applicable";
};
type Snapshot = {
	connection_events: ConnectionEvent[];
	pending_requests: PendingRequest[];
	request_history: RequestSummary[];
	read_requests: ReadSummary[];
	target_graph: TargetGraph;
	diagnostic_errors: string[];
	browser_failure_at?: string;
	replay_close_started_at?: string;
};
type Diagnostics = {
	snapshot(
		action?: WebUIAction,
		state?: ScenarioActionResult,
	): Snapshot;
	networkFailures(): NetworkFailure[];
	markFailure(): void;
	markCleanup(): void;
};
const installed = new WeakMap<Page, Promise<Diagnostics>>();
const collectors = new WeakMap<Page, Diagnostics>();
const HISTORY_LIMIT = 100;
function retain<T>(rows: T[], row: T) {
	rows.push(row);
	if (rows.length > HISTORY_LIMIT) rows.shift();
}
function requestPath(url: string) {
	const parsed = new URL(url);
	return parsed.pathname + parsed.search;
}
function readIdentity(row: PendingRequest) {
	if (row.method !== "GET") return;
	const url = new URL(row.path, "http://diagnostic.invalid");
	const match = /^\/sessions\/([^/]+)(\/elements\/tree)?$/.exec(url.pathname);
	if (!match || (match[2] && url.searchParams.get("view") !== "navigation"))
		return;
	return {
		session_id: decodeURIComponent(match[1]!),
		kind: match[2] ? ("navigation_tree" as const) : ("session_page" as const),
	};
}
function targetGraph(
	action?: WebUIAction,
	state?: ScenarioActionResult,
): TargetGraph {
	function binding(value: unknown): string | undefined {
		if (!value || typeof value !== "object") return;
		const ref = value as Record<string, unknown>;
		if (typeof ref.graph_binding_id === "string") return ref.graph_binding_id;
		for (const key of ["ref", "node", "actor", "operation", "target"]) {
			const found = binding(ref[key]);
			if (found) return found;
		}
	}
	const id = binding(action?.target);
	if (!id) return { status: "not_applicable" };
	const graph = state?.graphs.find((graph) => graph.binding_id === id);
	return graph
		? {
				status: "resolved",
				graph_id: graph.graph_id,
				session_id: state!.session_id,
			}
		: { status: "unresolved", graph_binding_id: id };
}
function graphIds(
	body: unknown,
	kind: "session_page" | "navigation_tree",
): string[] | undefined {
	if (!body || typeof body !== "object") return;
	const dto = body as Record<string, unknown>,
		ids = new Set<string>();
	const add = (value: unknown) => {
		if (
			value &&
			typeof value === "object" &&
			typeof (value as { graph_id?: unknown }).graph_id === "string"
		)
			ids.add((value as { graph_id: string }).graph_id);
	};
	if (kind === "session_page") {
		if (!Array.isArray(dto.graphs)) return;
		for (const graph of [
			...dto.graphs,
			...(Array.isArray(dto.preview_graphs) ? dto.preview_graphs : []),
		])
			add(graph);
	} else {
		if (!Array.isArray(dto.nodes)) return;
		const walk = (nodes: unknown[]) => {
			for (const node of nodes) {
				if (!node || typeof node !== "object") continue;
				const value = node as Record<string, unknown>;
				add(value.target_ref);
				if (Array.isArray(value.children)) walk(value.children);
			}
		};
		walk(dto.nodes);
	}
	return [...ids].sort();
}

/** Runs in each main document. Observe native connections; never initiate, retry or close one. */
function observeConnectionDocument() {
	if (window !== window.top) return;
	const root = window as unknown as {
		__nimblingsReplayLiveDiagnostic?(event: unknown): Promise<void>;
		__nimblingsReplayLiveObserved?: boolean;
		EventSource: typeof EventSource;
	};
	if (root.__nimblingsReplayLiveObserved) return;
	root.__nimblingsReplayLiveObserved = true;
	const send = (event: {
		kind: string;
		at_ms?: number;
		state?: string;
		path?: string;
		ready_state?: number;
		connection_id?: string;
		error_type?: string;
	}) => {
		try {
			void root
				.__nimblingsReplayLiveDiagnostic?.({ at_ms: Date.now(), ...event })
				?.catch(() => {});
		} catch {
			/* observation must not affect the application */
		}
	};
	send({
		kind: "document_start",
		at_ms: performance.timeOrigin,
		path: location.pathname + location.search,
	});
	let serial = 0;
	const openedPaths = new Set<string>();
	if (root.EventSource)
		root.EventSource = new Proxy(root.EventSource, {
			construct(native, args, newTarget) {
				const source = Reflect.construct(
					native,
					args,
					newTarget,
				) as EventSource;
				try {
					const url = new URL(String(args[0]), location.href);
					if (!/\/sessions\/[^/]+\/live$/.test(url.pathname)) return source;
					const fields = {
						path: url.pathname + url.search,
						connection_id: `${performance.timeOrigin}:${++serial}`,
					};
					const report = (kind: string, errorType?: string) =>
						send({
							...fields,
							kind,
							ready_state: source.readyState,
							error_type: errorType,
						});
					report("live_connect");
					source.addEventListener("open", () => {
						report(
							openedPaths.has(fields.path) ? "live_reconnect" : "live_open",
						);
						openedPaths.add(fields.path);
					});
					// EventSource exposes no HTTP status or transport cause on its error event.
					// Independent Playwright request events below supply those when available.
					source.addEventListener("error", (event) =>
						report("live_error", event.type),
					);
					const close = source.close;
					source.close = function () {
						close.call(source);
						report("live_close");
					};
				} catch {
					/* preserve the native constructor result */
				}
				return source;
			},
		});
	let previous: string | undefined;
	const sample = () => {
		const state =
			document.querySelector(".live-pill")?.textContent?.trim() ||
			(document.querySelector(".content-surface") ? "Live" : "Loading");
		if (state === previous) return;
		previous = state;
		send({ kind: "status", state });
	};
	new MutationObserver(sample).observe(document, {
		subtree: true,
		childList: true,
		characterData: true,
		attributes: true,
		attributeFilter: ["class"],
	});
	sample();
}

/** Install before goto. Observer failures are evidence, never a replacement for an action failure. */
export function attachReplayWatchLiveDiagnostics(
	page: Page,
): Promise<Diagnostics> {
	const existing = installed.get(page);
	if (existing) return existing;
	const events: ConnectionEvent[] = [],
		history: RequestSummary[] = [],
		failures: NetworkFailure[] = [],
		errors: string[] = [];
	const pending = new Map<Request, RequestSummary>();
	const requests = new WeakMap<Request, RequestSummary>();
	const timingRequests = new WeakMap<RequestSummary, Request>();
	const browserTiming = (row: RequestSummary) => {
		try {
			const request = timingRequests.get(row);
			// A pending request can still report -1; server receipt/CDP is needed to prove whether it was sent.
			return request && typeof request.timing === "function"
				? { timing: { ...request.timing() } }
				: {};
		} catch {
			return {};
		}
	};
	// Keep five reads per endpoint even when a later burst of asset requests fills general history.
	const recentReads: Record<
		"session_page" | "navigation_tree",
		RequestSummary[]
	> = { session_page: [], navigation_tree: [] };
	let failedAt: string | undefined, cleanupAt: string | undefined;
	const now = () => new Date().toISOString();
	const recordError = (error: unknown) => retain(errors, String(error));
	const connection = (event: ConnectionEvent) =>
		retain(events, { ...event, replay_cleanup: Boolean(cleanupAt) });
	const guard =
		<T extends unknown[]>(fn: (...args: T) => void) =>
		(...args: T) => {
			try {
				fn(...args);
			} catch (error) {
				recordError(error);
			}
		};
	const failure = (
		row: Pick<
			NetworkFailure,
			"method" | "path" | "url" | "status" | "error_type"
		>,
	) =>
		retain(failures, {
			...row,
			at: now(),
			replay_cleanup: Boolean(cleanupAt),
			phase: cleanupAt
				? "after_replay_close_started"
				: failedAt
					? "after_browser_failure"
					: "before_browser_failure",
		});
	const diagnostics: Diagnostics = {
		snapshot(action, state) {
			const target = targetGraph(action, state);
			const reads: ReadSummary[] = [];
			for (const kind of ["session_page", "navigation_tree"] as const) {
				for (const row of recentReads[kind]) {
					const identity = readIdentity(row)!;
					const contains =
						target.status === "not_applicable"
							? "not_applicable"
							: target.status !== "resolved" ||
									identity.session_id !== target.session_id ||
									!row.graph_ids
								? "unknown"
								: row.graph_ids.includes(target.graph_id);
					reads.push({
						...row,
						...browserTiming(row),
						graph_ids: row.graph_ids?.slice(),
						kind,
						contains_target_graph: contains,
					});
				}
			}
			return {
				connection_events: events
					.map((event) => ({ ...event }))
					.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
				pending_requests: [...pending.values()].map((row) => ({
					method: row.method,
					path: row.path,
					started_at: row.started_at,
					...(row.response_received_at
						? { response_received_at: row.response_received_at }
						: {}),
					...browserTiming(row),
				})),
				request_history: history.map((row) => ({
					...row,
					...browserTiming(row),
					graph_ids: row.graph_ids?.slice(),
				})),
				read_requests: reads,
				target_graph: target,
				diagnostic_errors: [...errors],
				browser_failure_at: failedAt,
				replay_close_started_at: cleanupAt,
			};
		},
		networkFailures: () => failures.map((row) => ({ ...row })),
		markFailure: () => {
			failedAt ??= now();
		},
		markCleanup: () => {
			if (!cleanupAt) {
				cleanupAt = now();
				connection({ kind: "replay_close_started", at: cleanupAt });
			}
		},
	};
	collectors.set(page, diagnostics);
	const ready = (async () => {
		try {
			page.on(
				"request",
				guard((request: Request) => {
					const row: RequestSummary = {
						method: request.method(),
						path: requestPath(request.url()),
						started_at: now(),
						outcome: "pending",
					};
					pending.set(request, row);
					requests.set(request, row);
					timingRequests.set(row, request);
					retain(history, row);
					const read = readIdentity(row);
					if (read) {
						const rows = recentReads[read.kind];
						rows.push(row);
						if (rows.length > 5) rows.shift();
					}
					if (pending.size > HISTORY_LIMIT)
						pending.delete(pending.keys().next().value!);
					if (
						request.isNavigationRequest() &&
						request.frame() === page.mainFrame()
					)
						connection({
							kind: "navigation_request",
							at: now(),
							path: row.path,
						});
				}),
			);
			page.on(
				"response",
				guard((response: Response) => {
					const request = response.request(),
						row = requests.get(request);
					if (response.status() === 502)
						failure({
							method: request.method(),
							path: requestPath(request.url()),
							url: request.url(),
							status: 502,
						});
					if (!row) return;
					row.response_received_at = now();
					row.status = response.status();
					if (/\/live(?:\?|$)/.test(row.path))
						connection({
							kind: "live_response",
							at: now(),
							path: row.path,
							http_status: row.status,
						});
					const read = readIdentity(row);
					if (read && row.status >= 200 && row.status < 300) {
						void response
							.json()
							.then((body) => {
								row.graph_ids = graphIds(body, read.kind);
								if (!row.graph_ids)
									row.summary_error = "unrecognized_read_shape";
							})
							.catch(() => {
								row.summary_error = "body_summary_unavailable";
							});
					}
				}),
			);
			const finish = (event: "requestfinished" | "requestfailed") =>
				guard((request: Request) => {
					const row = requests.get(request);
					if (row) {
						row.finished_at = now();
						row.outcome = event === "requestfailed" ? "failed" : "finished";
						pending.delete(request);
						requests.delete(request);
					}
					if (event === "requestfailed") {
						const errorType = request.failure()?.errorText ?? "failed",
							path = requestPath(request.url());
						if (row) row.error_type = errorType;
						failure({
							method: request.method(),
							path,
							url: request.url(),
							error_type: errorType,
						});
						if (/\/live(?:\?|$)/.test(path))
							connection({
								kind: "live_request_failed",
								at: now(),
								path,
								error_type: errorType,
								http_status: row?.status,
							});
					}
				});
			page.on("requestfinished", finish("requestfinished"));
			page.on("requestfailed", finish("requestfailed"));
			page.on(
				"framenavigated",
				guard((frame: Frame) => {
					if (frame === page.mainFrame())
						connection({
							kind: "navigation_committed",
							at: now(),
							path: requestPath(frame.url()),
						});
				}),
			);
			const lifecycle = (kind: string) =>
				guard(() =>
					connection({ kind, at: now(), path: requestPath(page.url()) }),
				);
			page.on("domcontentloaded", lifecycle("domcontentloaded"));
			page.on("load", lifecycle("load"));
			await page.exposeBinding(
				"__nimblingsReplayLiveDiagnostic",
				guard(
					(
						ignoredSource: unknown,
						event: Omit<ConnectionEvent, "at"> & { at_ms: number },
					) => {
						const {
							kind,
							at_ms: atMs,
							state,
							path,
							ready_state: readyState,
							connection_id: connectionId,
							error_type: errorType,
						} = event;
						connection({
							kind,
							at: new Date(atMs).toISOString(),
							state,
							path,
							ready_state: readyState,
							connection_id: connectionId,
							error_type: errorType,
						});
					},
				),
			);
			await page.addInitScript(observeConnectionDocument);
			await page.evaluate(observeConnectionDocument);
		} catch (error) {
			recordError(error);
		}
		return diagnostics;
	})();
	installed.set(page, ready);
	return ready;
}

/** Synchronous markers: no extra browser round-trip or wait on failure/close. */
export function markReplayWatchCleanup(page?: Page) {
	if (page) collectors.get(page)?.markCleanup();
}
export function replayWatchFailureDiagnostics(
	page?: Page,
	action?: WebUIAction,
	state?: ScenarioActionResult,
) {
	const diagnostics = page && collectors.get(page);
	diagnostics && diagnostics.markFailure();
	return (
		diagnostics?.snapshot(action, state) ?? {
			diagnostic_errors: ["No page diagnostics available"],
		}
	);
}
