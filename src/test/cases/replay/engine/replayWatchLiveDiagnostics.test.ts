import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import type { Page, Request, Response } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as live from "../../../tooling/replay/commands/replayWatchLiveDiagnostics";
import { ScenarioBrowserChecks } from "../../../tooling/replay/commands/scenarioBrowserChecks";
import {
	ReplayWatchController,
	waitForReplayWatchLive,
} from "../../../tooling/replay/commands/replayWatch";
import { checkScenarios } from "../../../tooling/replay/commands/scenarioCheck";
import * as cli from "../../../tooling/replay/engine/cli";
import * as gallery from "../../../tooling/replay/commands/scenarioGalleryReplay";
import type { ScenarioActionResult } from "../../../tooling/replay/engine/runtime";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";

const state: ScenarioActionResult = {
	status: "completed",
	executed_action_ids: [],
	session_id: "s",
	observation_evidence: [],
	graphs: [
		{
			binding_id: "desk",
			graph_id: "graph-real",
			graph_preview_id: null,
			graph_version_id: null,
			flow_run_id: null,
		},
	],
};
const action = {
	action_id: "open-graph",
	kind: "graph.node.open",
	wait_for: { kind: "command.result", status: "completed" },
	target: {
		ref: { type: "graph_version", scope: "current", graph_binding_id: "desk" },
	},
} as WebUIAction;
function fixture() {
	const bus = new EventEmitter();
	const frame = {};
	let binding!: (ignoredSource: unknown, event: unknown) => void;
	let script!: () => void;
	const page = Object.assign(bus, {
		mainFrame: () => frame,
		url: () => "http://localhost/",
		isClosed: () => false,
		exposeBinding: vi.fn(async (ignoredName, fn) => {
			binding = fn;
		}),
		addInitScript: vi.fn(async (fn) => {
			script = fn;
		}),
		evaluate: vi.fn(async () => {}),
	}) as unknown as Page;
	const request = (path: string, method = "GET") =>
		({
			url: () => `http://localhost${path}`,
			method: () => method,
			isNavigationRequest: () => false,
			frame: () => frame,
			failure: () => ({ errorText: "net::ERR_CONNECTION_CLOSED" }),
		}) as unknown as Request;
	const read = async (path: string, body: unknown, status = 200) => {
		const req = request(path);
		bus.emit("request", req);
		bus.emit("response", {
			request: () => req,
			url: () => req.url(),
			status: () => status,
			json: async () => body,
		} as Response);
		await Promise.resolve();
		await Promise.resolve();
		bus.emit("requestfinished", req);
	};
	return {
		page,
		bus,
		request,
		read,
		report: (event: object) => binding({}, { at_ms: Date.now(), ...event }),
		script: () => script,
	};
}
const roots: string[] = [];
async function checks() {
	const parent = resolve("artifacts/task118");
	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(resolve(parent, "unit-"));
	roots.push(root);
	return { root, checks: new ScenarioBrowserChecks(root) };
}
afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true });
});

describe("page failure connection and read evidence (offline)", () => {
	it("snapshots current browser timing, including unavailable send timing and missing response headers", async () => {
		const f = fixture(), c = await checks();
		await c.checks.attach(f.page);
		const timing = { startTime: Date.now(), domainLookupStart: -1, domainLookupEnd: -1,
			connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: -1, responseStart: -1, responseEnd: -1 };
		const request = Object.assign(f.request("/sessions/s"), { timing: () => timing });
		f.bus.emit("request", request);
		const diagnostics = await live.attachReplayWatchLiveDiagnostics(f.page);
		const beforeSendTiming = diagnostics.snapshot(action, state);
		expect(beforeSendTiming.pending_requests[0]).toMatchObject({ timing: { requestStart: -1 } });
		timing.requestStart = 12;
		expect(beforeSendTiming.pending_requests[0]).toMatchObject({ timing: { requestStart: -1 } });
		c.checks.recordFailure(new Error("graph missing"), f.page, action, state);
		await c.checks.save({ browserFailure: "graph missing" });
		const result = JSON.parse(await readFile(resolve(c.root, "checks.json"), "utf8"));
		expect(result.browserFailureDiagnostics.read_requests[0]).toMatchObject({ timing: { requestStart: 12, responseStart: -1 } });
		expect(result.browserFailureDiagnostics.pending_requests[0]).toMatchObject({ timing: { requestStart: 12, responseStart: -1 } });
	});

	it.each(["before", "command", "after", "final", "outer"])(
		"routes %s failures through scenario-check with the original error and target context",
		async (phase) => {
			const f = fixture(),
				c = await checks(),
				original = new Error("locator.click: sidebar timeout");
			vi.spyOn(
				ReplayWatchController.prototype,
				"beforeAction",
			).mockImplementation(async function (this: ReplayWatchController) {
				Object.assign(this, { page: f.page, lastActionState: state });
				await (
					this as unknown as { checks: { onPage(page: Page): Promise<void> } }
				).checks.onPage(f.page);
				f.report({ kind: "live_open", ready_state: 1 });
				await f.read("/sessions/s", { graphs: [] });
				if (phase === "before") throw original;
			});
			vi.spyOn(
				ReplayWatchController.prototype,
				"executeActionCommand",
			).mockRejectedValue(original);
			vi.spyOn(
				ReplayWatchController.prototype,
				"afterAction",
			).mockRejectedValue(original);
			vi.spyOn(ScenarioBrowserChecks.prototype, "final").mockRejectedValue(
				original,
			);
			vi.spyOn(ReplayWatchController.prototype, "close").mockImplementation(
				async () => {
					live.markReplayWatchCleanup(f.page);
				},
			);
			vi.spyOn(ScenarioBrowserChecks.prototype, "capture").mockResolvedValue();
			vi.spyOn(gallery, "executeGalleryReplayAttempt").mockImplementation(
				async (input) => {
					try {
						await input.test_hooks!.before_action_boundary!(action, state);
						if (phase === "outer") throw original;
						if (phase === "command")
							await input.test_hooks!.execute_action_command!({
								action,
								request: { method: "POST", path: "/offline-command" },
								execute: async () => ({}),
							});
						if (phase === "after")
							await input.test_hooks!.after_action_boundary!(action, state);
					} catch (error) {
						expect(error).toBe(original);
						throw error;
					} finally {
						if (phase !== "outer")
							await input.test_hooks!.before_product_close!();
					}
					return {} as never;
				},
			);
			vi.spyOn(cli, "runReplayCli").mockImplementation(
				async (ignoredMode, ignoredArgs, dependencies) => {
					return (await dependencies!.executeAttempt!({
						scenario_input: {
							scenario: { actions: [action], lifecycle_controls: [] },
						},
						binding: { listener: { port: 1 } },
					} as never)) as never;
				},
			);
			expect(
				await checkScenarios([
					"--scenario",
					"example-3-parallel-audit",
					"--viewport",
					"1200x800",
					"--artifact-root",
					c.root,
					"--run-id",
					"offline",
				]),
			).toBe(1);
			const result = JSON.parse(
				await readFile(
					resolve(
						c.root,
						"offline/example-3-parallel-audit-1200x800-classic/browser/checks.json",
					),
					"utf8",
				),
			);
			expect(result.result.browserFailure).toBe(String(original));
			expect(result.browserFailureDiagnostics).toMatchObject({
				target_graph:
					phase === "final"
						? { status: "not_applicable" }
						: { graph_id: "graph-real" },
				connection_events: expect.arrayContaining([
					expect.objectContaining({ kind: "live_open" }),
				]),
				read_requests: [
					expect.objectContaining({
						contains_target_graph: phase === "final" ? "not_applicable" : false,
					}),
				],
			});
		},
	);
	it("attaches completed SessionPage/navigation reads to an ordinary sidebar click timeout, without retaining bodies", async () => {
		const f = fixture(),
			c = await checks();
		await c.checks.attach(f.page);
		f.report({ kind: "live_open", path: "/sessions/s/live", ready_state: 1 });
		await f.read("/sessions/s", {
			graphs: [],
			preview_graphs: [],
			secret: "NEVER_RETAIN",
		});
		await f.read("/sessions/s/elements/tree?view=navigation", {
			nodes: [{ target_ref: { graph_id: "graph-real" }, children: [] }],
		});
		const error = new Error("locator.click: sidebar timeout");
		expect(c.checks.recordFailure(error, f.page, action, state)).toBe(
			String(error),
		);
		await c.checks.save({ browserFailure: String(error) });
		const wire = await readFile(resolve(c.root, "checks.json"), "utf8");
		const result = JSON.parse(wire);
		expect(result.browserFailureDiagnostics.connection_events).toContainEqual(
			expect.objectContaining({
				kind: "live_open",
				ready_state: 1,
				at: expect.any(String),
			}),
		);
		expect(result.browserFailureDiagnostics.read_requests).toEqual([
			expect.objectContaining({
				kind: "session_page",
				status: 200,
				started_at: expect.any(String),
				response_received_at: expect.any(String),
				finished_at: expect.any(String),
				outcome: "finished",
				graph_ids: [],
				contains_target_graph: false,
			}),
			expect.objectContaining({
				kind: "navigation_tree",
				graph_ids: ["graph-real"],
				contains_target_graph: true,
			}),
		]);
		expect(wire).not.toContain("NEVER_RETAIN");
	});

	it("timestamps pre-failure, post-failure and replay-close network failures (including HTTP 502)", async () => {
		const f = fixture(),
			c = await checks();
		await c.checks.attach(f.page);
		const fail = (path: string) => {
			const req = f.request(path);
			f.bus.emit("request", req);
			f.bus.emit("requestfailed", req);
		};
		fail("/sessions/s/live");
		c.checks.recordFailure(new Error("click failed"), f.page, action, state);
		fail("/sessions/s");
		live.markReplayWatchCleanup(f.page);
		await f.read("/sessions/s/live", {}, 502);
		fail("/sessions/s/live");
		await c.checks.save({ browserFailure: "click failed" });
		const result = JSON.parse(
			await readFile(resolve(c.root, "checks.json"), "utf8"),
		);
		expect(result.browserFailureDiagnostics.connection_events).toContainEqual(
			expect.objectContaining({
				kind: "replay_close_started",
				replay_cleanup: true,
			}),
		);
		expect(
			result.networkFailures.map((row: { phase: string }) => row.phase),
		).toEqual([
			"before_browser_failure",
			"after_browser_failure",
			"after_replay_close_started",
			"after_replay_close_started",
		]);
		expect(result.networkFailures).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					at: expect.any(String),
					status: 502,
					replay_cleanup: true,
				}),
				expect.objectContaining({
					error_type: "net::ERR_CONNECTION_CLOSED",
					replay_cleanup: false,
				}),
			]),
		);
	});

	it.each([false, true])("keeps restart network failures in legacy format unless the check fails (failed=%s)", async (failed) => {
		const f = fixture(), c = await checks();
		await c.checks.attach(f.page);
		await f.read("/sessions/s/live", {}, 502);
		const req = f.request("/sessions/s");
		f.bus.emit("request", req);
		f.bus.emit("requestfailed", req);
		if (failed) c.checks.recordFailure(new Error("click failed"), f.page, action, state);
		await c.checks.save(failed ? { browserFailure: "click failed" } : { ok: true });
		const result = JSON.parse(await readFile(resolve(c.root, "checks.json"), "utf8"));
		if (failed) {
			expect(result.networkFailures).toEqual([
				expect.objectContaining({ at: expect.any(String), method: "GET", url: "http://localhost/sessions/s/live", status: 502, phase: "before_browser_failure" }),
				expect.objectContaining({ at: expect.any(String), method: "GET", url: "http://localhost/sessions/s", error_type: "net::ERR_CONNECTION_CLOSED", phase: "before_browser_failure" }),
			]);
			expect(result).toHaveProperty("browserFailureDiagnostics");
		} else {
			expect(result.networkFailures).toEqual([
				"502 GET http://localhost/sessions/s/live",
				"net::ERR_CONNECTION_CLOSED GET http://localhost/sessions/s",
			]);
			expect(result).not.toHaveProperty("browserFailureDiagnostics");
		}
	});

	it("does not add failure diagnostics to a successful check", async () => {
		const f = fixture(),
			c = await checks();
		await c.checks.attach(f.page);
		await f.read("/sessions/s", { graphs: [{ graph_id: "graph-real" }] });
		await c.checks.save({ ok: true });
		expect(
			JSON.parse(await readFile(resolve(c.root, "checks.json"), "utf8")),
		).not.toHaveProperty("browserFailureDiagnostics");
	});

	it("preserves the original error when diagnostic installation or snapshot fails", async () => {
		const f = fixture(),
			c = await checks();
		f.page.exposeBinding = vi.fn(async () => {
			throw new Error("binding unavailable");
		});
		await expect(c.checks.attach(f.page)).resolves.toBeUndefined();
		const error = new Error("original click failure");
		expect(c.checks.recordFailure(error, f.page, action, state)).toBe(
			String(error),
		);
		await c.checks.save({ browserFailure: String(error) });
		expect(
			JSON.parse(await readFile(resolve(c.root, "checks.json"), "utf8"))
				.browserFailureDiagnostics.diagnostic_errors,
		).toContain("Error: binding unavailable");
		const f2 = fixture(),
			c2 = await checks();
		await c2.checks.attach(f2.page);
		vi.spyOn(
			await live.attachReplayWatchLiveDiagnostics(f2.page),
			"snapshot",
		).mockImplementation(() => {
			throw new Error("broken snapshot");
		});
		expect(c2.checks.recordFailure(error, f2.page, action, state)).toBe(
			String(error),
		);
		await c2.checks.save({ browserFailure: String(error) });
		expect(
			JSON.parse(await readFile(resolve(c2.root, "checks.json"), "utf8"))
				.browserFailureDiagnostics.diagnostic_errors,
		).toContain("Error: broken snapshot");
		f2.page.locator = vi.fn(() => ({
			waitFor: async () => {
				throw error;
			},
		})) as unknown as Page["locator"];
		await expect(waitForReplayWatchLive(f2.page)).rejects.toBe(error);
	});

	it("retains only the last five reads of each kind, and bounded completed/failed history", async () => {
		const f = fixture(),
			diagnostics = await live.attachReplayWatchLiveDiagnostics(f.page);
		for (let i = 0; i < 125; i++)
			await f.read(`/sessions/s?read=${i}`, {
				graphs: [{ graph_id: `g${i}` }],
			});
		for (let i = 0; i < 125; i++) await f.read(`/asset-${i}.js`, {});
		const req = f.request("/sessions/s/elements/tree?view=navigation");
		f.bus.emit("request", req);
		f.bus.emit("requestfailed", req);
		const snapshot = diagnostics.snapshot(action, state);
		expect(snapshot.request_history).toHaveLength(100);
		expect(snapshot.read_requests).toHaveLength(6);
		expect(snapshot.read_requests[0]?.graph_ids).toEqual(["g120"]);
		expect(snapshot.read_requests.at(-1)).toMatchObject({
			outcome: "failed",
			error_type: "net::ERR_CONNECTION_CLOSED",
			contains_target_graph: "unknown",
		});
		expect(snapshot.pending_requests).toEqual([]);
	});

	it("uses explicit target resolution, including preview graphs; absent/unknown/irrelevant are distinct", async () => {
		const f = fixture(),
			diagnostics = await live.attachReplayWatchLiveDiagnostics(f.page);
		await f.read("/sessions/s", {
			graphs: [],
			preview_graphs: [{ graph_id: "graph-real" }],
		});
		expect(
			diagnostics.snapshot(action, state).read_requests[0]
				?.contains_target_graph,
		).toBe(true);
		const nested = {
			...action,
			target: {
				ref: {
					type: "tab",
					target: {
						type: "conversation",
						actor: { node: { graph_binding_id: "desk" } },
					},
				},
			},
		} as unknown as WebUIAction;
		expect(diagnostics.snapshot(nested, state).target_graph).toMatchObject({
			graph_id: "graph-real",
		});
		expect(
			diagnostics.snapshot(
				{ ...action, target: { control: "new_session" } } as WebUIAction,
				state,
			).read_requests[0]?.contains_target_graph,
		).toBe("not_applicable");
		expect(
			diagnostics.snapshot(action, { ...state, graphs: [] }).read_requests[0]
				?.contains_target_graph,
		).toBe("unknown");
		await f.read("/sessions/other", { graphs: [] });
		await f.read("/sessions/s", { error: "not a SessionPage" }, 503);
		expect(
			diagnostics
				.snapshot(action, state)
				.read_requests.slice(-2)
				.map((row) => row.contains_target_graph),
		).toEqual(["unknown", "unknown"]);
	});

	it("observes native EventSource open/error/reopen/close without changing native calls", async () => {
		const f = fixture();
		await live.attachReplayWatchLiveDiagnostics(f.page);
		const reports: Record<string, unknown>[] = [],
			args: unknown[][] = [],
			closes = vi.fn();
		class Source extends EventTarget {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSED = 2;
			readyState = 0;
			close = () => {
				this.readyState = 2;
				closes();
			};
			constructor(...input: unknown[]) {
				super();
				args.push(input);
			}
		}
		const scope = {
			EventSource: Source,
			__nimblingsReplayLiveDiagnostic: async (event: Record<string, unknown>) => {
				reports.push(event);
			},
		};
		Object.assign(scope, { top: scope });
		runInNewContext(`(${f.script().toString()})()`, {
			globalThis: scope,
			window: scope,
			location: { href: "http://localhost/", pathname: "/", search: "" },
			document: { querySelector: () => null },
			performance: { timeOrigin: 1 },
			MutationObserver: class {
				observe() {}
			},
			URL,
			Date,
		});
		const Native = scope.EventSource;
		const source = new Native("/sessions/s/live", { withCredentials: true });
		source.readyState = 1;
		source.dispatchEvent(new Event("open"));
		source.readyState = 0;
		source.dispatchEvent(new Event("error"));
		source.readyState = 1;
		source.dispatchEvent(new Event("open"));
		source.close();
		expect(source).toBeInstanceOf(Source);
		expect(Native.OPEN).toBe(1);
		expect(args).toEqual([["/sessions/s/live", { withCredentials: true }]]);
		expect(closes).toHaveBeenCalledOnce();
		expect(
			reports
				.filter((row) => String(row.kind).startsWith("live_"))
				.map((row) => [row.kind, row.ready_state]),
		).toEqual([
			["live_connect", 0],
			["live_open", 1],
			["live_error", 0],
			["live_reconnect", 1],
			["live_close", 2],
		]);
	});
});
