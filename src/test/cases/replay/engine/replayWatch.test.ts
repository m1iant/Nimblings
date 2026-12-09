import { assertReplayPageActionRequest } from "../../../tooling/replay/commands/replayPageActionGate";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";
import { graphActionScenario } from "../../../support/replay/engine/runtimeHarness.support";
import { executeScenarioActions } from "../../../tooling/replay/engine/runtime";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { chromium, type Browser, type Page } from "@playwright/test";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import {
	directAINodeGraphSelector,
	flowRunTarget,
	parseReplayWatchOptions,
	REPLAY_THEME_STORAGE_KEY,
	ReplayWatchController,
	replayThemeInitScript,
	replayWatchDelayMs,
	replayWatchRuntimeDelayMs,
	waitForReplayWatchCaptainConversation,
	waitForReplayWatchLive,
} from "../../../tooling/replay/commands/replayWatch";
import { testTime } from "../../../support/common/testTime";
import { attachReplayWatchLiveDiagnostics } from "../../../tooling/replay/commands/replayWatchLiveDiagnostics";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";

describe("Captain queue full wire comparison", () => {
 const text = "Exact prompt\nwith a second line.";
 const payload = { conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" }, input_content: { parts: [{ type: "text", text }] } };
 const expected: AppServerRequest = { method: "POST", path: "/sessions/exact/captain-turns", body: { client_command_id: "normalized", payload } };
 it("permits only a different nonempty browser command ID", () => {
  const actual = { ...expected, body: { client_command_id: "browser", payload: structuredClone(payload) } };
  expect(() => assertReplayPageActionRequest(expected, actual)).not.toThrow();
  expect(actual.body.client_command_id).toBe("browser");
 });
 it.each([
  { ...payload, input_content: { parts: [{ type: "text", text: "different" }] } },
  { ...payload, input_content: { parts: [{ type: "text", text }, { type: "text", text: "extra" }] } },
  { ...payload, input_content: { parts: text.split("\n").map(text => ({ type: "text", text })) } },
  { ...payload, input_content: { parts: [{ type: "image", artifact_id: "image", upload_token: "token" }] } },
  { ...payload, input_content: { parts: [{ type: "text", text, extra: true }] } },
  { ...payload, conversation_id: "other" },
  { ...payload, extra: true },
  { ...payload, message_text: text },
  { conversation_id: payload.conversation_id, requested_by: payload.requested_by, message_text: text },
  { ...payload, requested_by: { actor_id: "other", conversation_id: "conversation_captain" } },
  { ...payload, requested_by: { ...payload.requested_by, turn_id: "extra" } },
 ])("rejects a changed or legacy payload: %j", actual => {
  expect(() => assertReplayPageActionRequest(expected, { ...expected, body: { client_command_id: "browser", payload: actual } })).toThrow();
 });
 it("keeps method, path/query and nonempty identity strict", () => {
  for (const actual of [{ ...expected, method: "GET" as const }, { ...expected, path: expected.path + "?extra=true" }, { ...expected, body: { client_command_id: "", payload } }]) {
   expect(() => assertReplayPageActionRequest(expected, actual)).toThrow();
  }
 });
});

describe("replay-watch CLI", () => {
	it("parses an arbitrary Scenario with a generated run ID and speed", () => {
		const options = parseReplayWatchOptions(
			["--scenario", "example-3-parallel-audit", "--speed", "fast"],
			"/project",
		);
		expect(options).not.toBe("help");
		if (options === "help") return;
		expect(options).toMatchObject({
			scenarioId: "example-3-parallel-audit",
			inputRoot: "/project/src/test/data/scenarios",
			artifactRoot: "/project/artifacts/test-runs",
			speed: "fast",
			theme: "classic",
		});
		expect(options.runId).toMatch(/^example-3-parallel-audit-watch-classic-\d{14}-\d+$/);
	});

	it("presets the Notebook theme only in an empty product-origin slot", () => {
		const options = parseReplayWatchOptions(
			["--scenario", "example-3-parallel-audit", "--theme", "notebook"],
			"/project",
		);
		if (options === "help") throw new Error("unexpected help");
		expect(options.theme).toBe("notebook");
		expect(options.runId).toMatch(/^example-3-parallel-audit-watch-notebook-/);
		expect(() =>
			parseReplayWatchOptions(["--scenario", "example-3-parallel-audit", "--theme", "dark"]),
		).toThrow("Invalid --theme");

		const { content } = replayThemeInitScript("notebook", "http://127.0.0.1:5173");
		const run = (origin: string, stored: string | null) => {
			const store = new Map<string, string>();
			if (stored !== null) store.set(REPLAY_THEME_STORAGE_KEY, stored);
			const window = {
				location: { origin },
				localStorage: {
					getItem: (key: string) => store.get(key) ?? null,
					setItem: (key: string, value: string) => void store.set(key, value),
				},
			};
			new Function("window", content)(window);
			return store.get(REPLAY_THEME_STORAGE_KEY);
		};
		expect(run("http://127.0.0.1:5173", null)).toBe("notebook");
		expect(run("http://127.0.0.1:5173", "classic")).toBe("classic");
		expect(run("http://127.0.0.1:9000", null)).toBeUndefined();
	});

	it("supports manual and timed speed presets and rejects invalid values", () => {
		expect(replayWatchDelayMs("manual")).toBeNull();
		expect(replayWatchDelayMs("slow")).toBe(3_000);
		expect(replayWatchDelayMs("normal")).toBe(1_200);
		expect(replayWatchDelayMs("fast")).toBe(350);
		expect(replayWatchRuntimeDelayMs("manual")).toBe(1_600);
		expect(replayWatchRuntimeDelayMs("slow")).toBe(1_600);
		expect(replayWatchRuntimeDelayMs("normal")).toBe(700);
		expect(replayWatchRuntimeDelayMs("fast")).toBe(180);
		expect(() =>
			parseReplayWatchOptions([
				"--scenario",
				"example-3-parallel-audit",
				"--speed",
				"instant",
			]),
		).toThrow("Invalid --speed");
	});

	it("finds the stable AINode graph node only for direct conversation actions", () => {
		const target = {
			ref: {
				type: "pending_input",
				node: {
					type: "graph_node",
					graph_binding_id: "graph-gallery",
					name: "orchestrate_gallery",
				},
			},
		};
		expect(
			directAINodeGraphSelector({ kind: "input.answer", target }),
		).toEqual({
			graph_binding_id: "graph-gallery",
			graph_node_id: "orchestrate_gallery",
		});
		expect(
			directAINodeGraphSelector({
				kind: "conversation.message.submit",
				target,
			}),
		).toEqual({
			graph_binding_id: "graph-gallery",
			graph_node_id: "orchestrate_gallery",
		});
		expect(
			directAINodeGraphSelector({ kind: "captain.prompt.submit", target }),
		).toBeNull();
	});

	it("distinguishes preview Run from a confirmed GraphVersion rerun", () => {
		expect(
			flowRunTarget({
				kind: "graph.run.start",
				target: {
					ref: {
						type: "preview",
						scope: "latest",
						graph_binding_id: "graph-one",
					},
				},
			}),
		).toEqual({ type: "preview", graph_binding_id: "graph-one" });
		expect(
			flowRunTarget({
				kind: "graph.run.start",
				target: {
					ref: {
						type: "graph_version",
						scope: "current",
						graph_binding_id: "graph-two",
					},
				},
			}),
		).toEqual({ type: "graph_version", graph_binding_id: "graph-two" });
		expect(flowRunTarget({ kind: "captain.prompt.submit" })).toBeNull();
	});
});

describe("replay-watch Captain navigation boundary", () => {
	let browser: Browser;
	let page: Page;
	let browserPids: number[] = [];
	let profiles: string[] = [];
	function recordFixtureEvidence(facts: Record<string, unknown>) {
		const line = JSON.stringify(facts);
		console.log(line);
		const evidencePath = process.env.NIMBLINGS_REPLAY_WATCH_TEST_EVIDENCE;
		if (evidencePath) appendFileSync(evidencePath, `${line}\n`);
	}
	const commandResult = {
		status: "completed",
		result_ref: {
			kind: "graph_preview",
			graph_id: "graph-one",
			graph_preview_id: "preview-five",
		},
	};
	const knownSignature = JSON.stringify(["previous response"]);

	beforeAll(async () => {
		const previousEntries = new Set(readdirSync(tmpdir()));
		browser = await chromium.launch({ headless: true });
		profiles = readdirSync(tmpdir())
			.filter(
				(name) => !previousEntries.has(name) && name.startsWith("playwright_"),
			)
			.map((name) => `${tmpdir()}/${name}`);
		const cdp = await browser.newBrowserCDPSession();
		const processes = await cdp.send("SystemInfo.getProcessInfo");
		browserPids = processes.processInfo.map((entry) => entry.id);
		await cdp.detach();
		recordFixtureEvidence({
			runnerPid: process.pid,
			parentPid: process.ppid,
			browserPids,
			profiles,
			tmpdir: tmpdir(),
		});
	});
	beforeEach(async () => {
		page = await browser.newPage();
		await page.route("**/*", (route) => route.abort());
	});
	it("stages the entire slow playback message when the composer loses focus between frames", async () => {
		await page.setContent('<textarea id="draft"></textarea><textarea id="other"></textarea>');
		await page.locator("#draft").evaluate(element => {
			element.addEventListener("input", () => {
				setTimeout(() => document.querySelector<HTMLTextAreaElement>("#other")!.focus(), 0);
			}, { once: true });
		});
		const text = "Keep the final blank line.\n".repeat(25);
		const controller = new ReplayWatchController("slow", process.cwd());
		await controller["stageText"](page.locator("#draft"), {
			action_id: "captain-prompt",
			kind: "captain.prompt.submit",
			payload: { text },
			target: { ref: { type: "session", scope: "current" } },
			wait_for: { kind: "none" },
			timeout_ms: testTime(5000),
		});
		expect(await page.locator("#draft").inputValue()).toBe(text);
		expect(await page.locator("#other").inputValue()).toBe("");
	});
	afterEach(async () => {
		const cdp = await browser.newBrowserCDPSession();
		const processes = await cdp.send("SystemInfo.getProcessInfo");
		browserPids = [
			...new Set([
				...browserPids,
				...processes.processInfo.map((entry) => entry.id),
			]),
		];
		await cdp.detach();
		await page.close();
	});
	afterAll(async () => {
		await browser?.close();
		const remainingPids = browserPids.filter((pid) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		});
		const remainingProfiles = profiles.filter(existsSync);
		recordFixtureEvidence({ browserPids, remainingPids, remainingProfiles });
		expect(remainingPids).toEqual([]);
		expect(remainingProfiles).toEqual([]);
	});

	it("accepts Live after the mounted app removes its connection warning", async () => {
		page.setDefaultTimeout(testTime(1_000));
		await page.setContent('<div class="top-bar"><div class="live-pill">Refreshing</div></div><div class="content-surface">Mounted app</div>');
		await page.evaluate(() => { setTimeout(() => document.querySelector(".live-pill")?.remove(), 100); });
		await waitForReplayWatchLive(page, testTime(1_000));
	}, testTime(3_000));

	it.each(["unmounted", "reconnecting"])("rejects %s instead of assuming an absent connected pill proves Live", async state => {
		page.setDefaultTimeout(testTime(200));
		await page.setContent(state === "unmounted" ? '<main>Loading</main>' : '<div class="top-bar"><div class="live-pill">Reconnecting</div></div>');
		await expect(waitForReplayWatchLive(page, testTime(200))).rejects.toThrow();
	}, testTime(10_000));

	async function fixture(
		options: {
			lateNavigation?: boolean;
			response?: "new" | "empty" | "unchanged";
			initialGraph?: string;
			initialPreview?: string;
		} = {},
	) {
		await page.setContent(`
			<nav class="tree-nav"><button class="tree-title" data-tree-item-id="captain">Captain agent</button></nav>
			<button role="tab" id="nimblings-tab-captain" aria-selected="false">Captain agent</button>
			<button role="tab" id="graph-tab" aria-selected="true">Graph</button>
			<main></main>
		`);
		await page.evaluate((settings) => {
			const requiredElement = (selector: string) => {
				const element = document.querySelector(selector);
				if (!element)
					throw new Error(`Missing navigation fixture element: ${selector}`);
				return element;
			};
			const main = requiredElement("main");
			const captainTab = requiredElement("#nimblings-tab-captain");
			const graphTab = requiredElement("#graph-tab");
			const showGraph = (graphId = "graph-one", previewId = "preview-five") => {
				captainTab.setAttribute("aria-selected", "false");
				graphTab.setAttribute("aria-selected", "true");
				main.innerHTML = `<div class="graph-runtime-page" data-graph-id="${graphId}" data-graph-preview-id="${previewId}">Graph</div>`;
			};
			showGraph(settings.initialGraph, settings.initialPreview);
			let clicks = 0;
			requiredElement(".tree-title").addEventListener("click", () => {
				clicks += 1;
				document.body.dataset.captainClicks = String(clicks);
				captainTab.setAttribute("aria-selected", "true");
				graphTab.setAttribute("aria-selected", "false");
				main.innerHTML =
					'<form class="ordered-conversation-composer"><textarea></textarea></form><div class="message-list"></div>';
				if (settings.lateNavigation && clicks === 1) {
					queueMicrotask(() => {
						showGraph();
						document.body.dataset.lateNavigation = "applied";
					});
				} else if (settings.response !== "empty") {
					const response = document.createElement("article");
					response.className = "conversation-turn assistant";
					response.textContent =
						settings.response === "unchanged"
							? "previous response"
							: "new actual response";
					requiredElement(".message-list").append(response);
				}
			});
		}, options);
	}

	it("accepts the current mounted connected page without a connection pill", async () => {
		await page.setContent('<main class="content-surface">Connected Session</main>');
		await waitForReplayWatchLive(page, testTime(500));
	});

	it.each(["published", "another preview", "wrong graph", "unpublished"] as const)(
		"checks product publication before browser confirmation: %s", async fault => {
			const session = "published-session";
			const graph = { binding_id: "graph-primary", graph_id: "graph-one", graph_preview_id: "preview-five", graph_version_id: null, flow_run_id: null };
			const state = { status: "completed" as const, session_id: session, graphs: [graph], executed_action_ids: [], observation_evidence: [] };
			const action: WebUIAction = { action_id: "confirm-published", kind: "graph.preview.confirm",
				target: { ref: { type: "preview", graph_binding_id: graph.binding_id, scope: "latest" } },
				payload: {}, wait_for: { kind: "none" }, timeout_ms: testTime(15_000) };
			const posts: string[] = [];
			let runRegistered = false;
			const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/ui") return new Response(`
					<nav class="tree-nav"><button class="tree-title" data-tree-item-id="graph:graph-one">Graph</button></nav>
					<main class="graph-runtime-page" data-graph-id="graph-one" data-graph-version-id="published-version">
					<button onclick='fetch("/sessions/${session}/graph-versions/published-version/runs", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({client_command_id:"visible-run",payload:{graph_id:"graph-one",requested_by:{actor_id:"actor_captain",conversation_id:"conversation_captain"}}})})'>Run</button></main>`, { headers: { "content-type": "text/html" } });
				if (request.method === "POST") {
					expect(runRegistered).toBe(true);
					posts.push(path);
					return Response.json({ status: "accepted", target_ref: { kind: "flow_run", flow_run_id: "page-run" } });
				}
				if (path.endsWith("/graph-previews/preview-five")) return Response.json({
					status: "ok", session_id: session, graph_id: "graph-one", graph_preview_id: "preview-five", preview_hash: "preview-hash",
					confirmed_graph_version_id: fault === "unpublished" ? undefined : fault === "another preview" ? "another-version" : "published-version",
				});
				if (path.endsWith("/graph-versions/published-version")) return Response.json({
					status: "ok", session_id: session, graph_id: fault === "wrong graph" ? "other-graph" : "graph-one", graph_version_id: "published-version",
				});
				return new Response("Not found", { status: 404 });
			} });
			try {
				await page.unroute("**/*");
				await page.goto(`${server.url}ui`);
				const controller = new ReplayWatchController("fast", process.cwd());
				Object.assign(controller, { page });
				if (fault !== "published") {
					await expect(controller.beforeAction(action, state, 0)).rejects.toThrow("published GraphVersion");
					expect(posts).toEqual([]);
					return;
				}
				await controller.beforeAction(action, state, 0);
                let confirmations = 0;
                const scenario = graphActionScenario();
                const result = await executeScenarioActions({ scenario_input: scenario, resolve_graph_binding: () => "graph-one",
                 request: async request => {
                  if (request.path === "/sessions") return { status: "completed", result_ref: { session_id: session } };
                  if (request.path.endsWith("/captain-turns")) return { status: "completed", result_ref: { kind: "graph_preview", graph_id: "graph-one", graph_preview_id: "preview-five" } };
                  if (request.path.endsWith("/graph-previews/confirm")) { confirmations++; throw new Error("Published preview must not invent a confirmation POST."); }
                  expect(request.method).toBe("GET");
                  return (await fetch(new URL(request.path, server.url))).json();
                 },
                 before_action_boundary: async (action, state) => { if (["graph.preview.confirm", "graph.run.start"].includes(action.kind)) await controller.beforeAction(action, state, 0); },
                 execute_action_command: command => controller.executeActionCommand({ ...command, observe_dispatch: actual => {
                  command.observe_dispatch?.(actual);
                  if (command.action.kind === "graph.run.start") { expect((actual.body as { client_command_id: string }).client_command_id).toBe("visible-run"); runRegistered = true; }
                 } }),
                });
                expect(confirmations).toBe(0);
                expect(result.graphs[0]).toMatchObject({ graph_version_id: "published-version", flow_run_id: "page-run" });
                expect(posts).toEqual([`/sessions/${session}/graph-versions/published-version/runs`]);
			} finally { await server.stop(true); }
		}, testTime(20_000));

	it("does not mistake an unmounted page for a connected Session", async () => {
		await page.setContent('<main>Loading</main>');
		await expect(waitForReplayWatchLive(page, testTime(100))).rejects.toThrow(".content-surface");
	});

	it("keeps a reconnecting page unready", async () => {
		await page.setContent('<main class="content-surface">Session</main><div class="live-pill">Reconnecting</div>');
		await expect(waitForReplayWatchLive(page, testTime(100))).rejects.toThrow(".live-pill");
	});
	it("records connection transitions, refresh times and unfinished requests when reconnect times out", async () => {
		const diagnosticPage = await browser.newPage();
		let release!: () => void;
		const pending = new Promise<void>(resolve => { release = resolve; });
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
			if (new URL(request.url).pathname === "/unfinished-reconnect") { await pending; return new Response("done"); }
			return new Response('<main class="content-surface">Session</main><div class="live-pill">Reconnecting</div>', { headers: { "content-type": "text/html" } });
		} });
		try {
			const diagnostics = await attachReplayWatchLiveDiagnostics(diagnosticPage);
			await diagnosticPage.goto(String(server.url));
			await diagnosticPage.locator(".live-pill").evaluate(element => { element.textContent = "Reload needed"; });
			await expect.poll(() => diagnostics.snapshot().connection_events.some(event => event.state === "Reload needed")).toBe(true);
			await diagnosticPage.reload();
			await diagnosticPage.evaluate(() => { void fetch("/unfinished-reconnect", { method: "POST" }).catch(() => {}); });
			await expect.poll(() => diagnostics.snapshot().pending_requests.some(request => request.path === "/unfinished-reconnect")).toBe(true);
			const error = await waitForReplayWatchLive(diagnosticPage, testTime(200)).then(() => { throw new Error("Expected reconnect timeout"); }, error => error as Error);
			expect(error.message).toContain("Replay connection diagnostics: ");
			const evidence = JSON.parse(error.message.split("Replay connection diagnostics: ")[1]!) as {
				connection_events: { kind: string; at: string; state?: string }[];
				pending_requests: { method: string; path: string; started_at: string }[];
			};
			expect(evidence.connection_events.filter(event => event.kind === "status").map(event => event.state)).toEqual(expect.arrayContaining(["Reconnecting", "Reload needed"]));
			expect(evidence.connection_events.filter(event => event.kind === "document_start").length).toBeGreaterThanOrEqual(2);
			expect(evidence.connection_events.some(event => event.kind === "navigation_request")).toBe(true);
			for (const event of evidence.connection_events) expect(Number.isNaN(Date.parse(event.at))).toBe(false);
			expect(evidence.pending_requests).toContainEqual(expect.objectContaining({ method: "POST", path: "/unfinished-reconnect", started_at: expect.any(String) }));
			expect(Number.isNaN(Date.parse(evidence.pending_requests.find(request => request.path === "/unfinished-reconnect")!.started_at))).toBe(false);
		} finally { release(); await diagnosticPage.close(); await server.stop(true); }
	});

	it("waits for the actual connection warning to disappear", async () => {
		await page.setContent('<main class="content-surface">Session</main><div class="live-pill">Reconnecting</div><button onclick="document.querySelector(\'.live-pill\').remove()">Connect</button>');
		const ready = waitForReplayWatchLive(page, testTime(500));
		await page.getByRole("button", { name: "Connect", exact: true }).click();
		await ready;
		expect(await page.locator(".live-pill").count()).toBe(0);
	});

	it("recovers when late Graph navigation replaces Captain after the first click", async () => {
		await fixture({ lateNavigation: true });
		await waitForReplayWatchCaptainConversation(page, {
			commandResult,
			knownSignature,
			timeoutMs: 1_000,
		});
		expect(
			await page.locator("body").getAttribute("data-late-navigation"),
		).toBe("applied");
		expect(await page.locator("body").getAttribute("data-captain-clicks")).toBe(
			"2",
		);
		expect(await page.locator(".ordered-conversation-composer textarea").isVisible()).toBe(
			true,
		);
		expect(
			await page.locator(".conversation-turn.assistant").textContent(),
		).toBe("new actual response");
	});

	it.each([
		{ initialGraph: "another-graph", initialPreview: "preview-five" },
		{ initialGraph: "graph-one", initialPreview: "older-preview" },
	])(
		"returns to current Captain without assuming the command opened its Preview: %j",
		async (initial) => {
			await fixture(initial);
			const started = Date.now();
			await waitForReplayWatchCaptainConversation(page, {
					commandResult,
					knownSignature,
					timeoutMs: 1_000,
				});
			expect(Date.now() - started).toBeLessThan(1_500);
			expect(
				await page.locator("body").getAttribute("data-captain-clicks"),
			).toBe("1");
			expect(await page.locator(".ordered-conversation-composer textarea").isVisible()).toBe(true);
			expect(await page.locator(".conversation-turn.assistant").textContent()).toBe("new actual response");
		},
	);

	it.each(["empty", "unchanged"] as const)(
		"preserves a real %s-response failure after recovering Captain",
		async (response) => {
			await fixture({ lateNavigation: true, response });
			const started = Date.now();
			await expect(
				waitForReplayWatchCaptainConversation(page, {
					commandResult,
					knownSignature,
					timeoutMs: 500,
				}),
			).rejects.toThrow("Captain conversation response did not become visible");
			expect(Date.now() - started).toBeLessThan(1_500);
			expect(await page.locator(".ordered-conversation-composer textarea").isVisible()).toBe(
				true,
			);
			expect(await page.locator(".conversation-turn.assistant").count()).toBe(
				response === "empty" ? 0 : 1,
			);
		},
	);
});
