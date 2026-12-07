import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { ViteDevServer } from "vite";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { CAPTAIN_GRAPH_CREATE_TOOL_ID } from "../../../../turnLoop";
import type { AdapterStreamInput, ModelStreamEvent } from "../../../../model";
import { FakeProviderAdapter, type FakeProviderEvent } from "../../../support/fakes/modelProviderFake";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { graphSourceArgs } from "../../../support/builders/graphSource";
import { createModelRequestGate } from "../../../support/fixtures/server/modelRequestGate.support";
import { startViteProxy, closeAllConnections } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { testTime } from "../../../support/common/testTime";
import { CAPTAIN_AVATAR_IDS, captainAvatarId, nimblingAvatarId } from "../../../../webUI/components/identityAvatarPolicy";
import { teammateIconMeaning } from "../../../../teammateIcons";

let workspace: string, host: StartedNimblingsWorkspaceServer | undefined, vite: ViteDevServer | undefined;
let baseUrl: string, teammateId: string, teammateConversationId: string;
let delegated = createModelRequestGate();
let peer = createModelRequestGate();
test.beforeEach(async () => {
	workspace = await mkdtemp(join(tmpdir(), "nimblings-background61-")); delegated = createModelRequestGate(); peer = createModelRequestGate(); teammateConversationId = "";
	await writeFile(join(workspace, "background-audit.mjs"), `import { existsSync, writeFileSync } from "node:fs";
writeFileSync("own-started", "started");
while (!existsSync("own-release")) await new Promise(resolve => setTimeout(resolve, 50));
`);
	const madeTeammates = new Set<string>();
	let updatedTeammate = false, listedAvatarCatalog = false;
	let createdGraph = false, startedOwn = false, spawned = false, setMoreReminders = false, spawnedPeer = false;
	class Adapter extends FakeProviderAdapter {
		override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
			const text = JSON.stringify(input.request), conversation = input.request.provenance.conversation_id;
			const events: FakeProviderEvent[] = [];
			const teammate = [
				{ marker: "TOOL-CREATE-TEAMMATE", id: "tool-reviewer", name: "Tool reviewer", description: "Review changes", meaning: "review" },
				{ marker: "TOOL-CREATE-WRITER", id: "tool-writer", name: "Tool writer", description: "Write presentations", meaning: "write" },
				{ marker: "TOOL-CREATE-TESTER", id: "tool-tester", name: "Tool tester", description: "Find and reproduce bugs", meaning: "test" },
			].find(candidate => !madeTeammates.has(candidate.id) && text.includes(candidate.marker));
			if (teammate) {
				madeTeammates.add(teammate.id);
				events.push({ kind: "tool_call_completed", tool_call: {
					tool_call_id: `make-${teammate.id}`, tool_id: "tool:teammate.create",
					arguments_json: { id: teammate.id, name: teammate.name, description: teammate.description, prompt: teammate.description, ui: { icon_meaning: teammate.meaning } },
				} });
			} else if (!listedAvatarCatalog && text.includes("TOOL-LIST-AVATARS")) {
				listedAvatarCatalog = true;
				events.push({ kind: "tool_call_completed", tool_call: {
					tool_call_id: "list-avatar-catalog", tool_id: "tool:teammate.list", arguments_json: { view: "icons" },
				} });
			} else if (!updatedTeammate && text.includes("TOOL-UPDATE-TEAMMATE")) {
				updatedTeammate = true;
				events.push({kind:"tool_call_completed",tool_call:{tool_call_id:"update-reviewer",tool_id:"tool:teammate.update",arguments_json:{id:"tool-reviewer",patch:{name:"Tool reviewer updated"}}}});
			} else if (conversation === teammateConversationId && text.includes("PEER-HOLD")) {
				await peer.wait(input.request); events.push({ kind: "text_delta", text: "Peer audit complete." });
			} else if (!spawnedPeer && text.includes("PEER-WORK")) {
				spawnedPeer = true;
				events.push({ kind: "tool_call_completed", tool_call: { tool_call_id: "peer-delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "PEER-HOLD", mode: "background", target: { kind: "teammate", teammate_id: teammateId } } } });
			} else if (conversation === teammateConversationId && text.includes("DELEGATED-HOLD")) {
				await delegated.wait(input.request); events.push({ kind: "text_delta", text: "Delegated audit complete." });
			} else if (!startedOwn && text.includes("OWN-WORK")) {
				startedOwn = true;
				events.push({ kind: "tool_call_completed", tool_call: { tool_call_id: "own-shell", tool_id: "tool:shell.exec", arguments_json: { command: "exec bun background-audit.mjs --checkpoint 8 --server server-3", mode: "background" } } });
				if (conversation === teammateConversationId || conversation === "conversation_captain") events.push({ kind: "tool_call_completed", tool_call: { tool_call_id: "own-reminder", tool_id: "tool:captain.reminder_set", arguments_json: { note: "Check audit progress", delay_seconds: 600 } } });
			} else if (!setMoreReminders && text.includes("MORE-REMINDERS")) {
				setMoreReminders = true;
				for (const suffix of ["A", "B"]) events.push({ kind: "tool_call_completed", tool_call: { tool_call_id: `more-reminder-${suffix}`, tool_id: "tool:captain.reminder_set", arguments_json: { note: `Check output ${suffix}`, delay_seconds: 600 } } });
			} else if (!spawned && text.includes("DELEGATE-WORK")) {
				spawned = true;
				events.push({ kind: "tool_call_completed", tool_call: { tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "DELEGATED-HOLD", mode: "background", target: { kind: "teammate", teammate_id: teammateId } } } });
			} else if (!createdGraph && text.includes("CREATE-GRAPH")) {
				createdGraph = true;
				const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [] } }).start("start_1").shellNode("work_1", { shell: "/bin/sh", command: "printf started > graph-started; while [ ! -f graph-release ]; do sleep 0.05; done", timeout_ms: testTime(30_000) }).end("end_1").edge("in_1", "start_1", "work_1").edge("out_1", "work_1", "end_1").build();
				events.push({ kind: "tool_call_completed", tool_call: { tool_call_id: "graph", tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID, arguments_json: graphSourceArgs({ name: "Background acceptance", execution_profile: { rerun: "safe", recovery: "resume", reason: "Isolated background acceptance" }, draft_graph: graph }) } });
			} else events.push({ kind: "text_delta", text: conversation === teammateConversationId && text.includes("HISTORY-PAD") ? Array.from({ length: 45 }, (_, i) => `Audit context ${i + 1}: retain the prior evidence while the next task is prepared.`).join("\n\n") : "Ready." });
			yield* new FakeProviderAdapter({ scripts: [{ script_id: "response", events }] }).stream(input);
		}
	}
	const adapter = new Adapter({ id: "fake-background61" });
	host = await startNimblingsWorkspaceServer({ workspaceRoot: workspace, globalConfigPath: join(workspace, "global.json"), skillUserHome: join(workspace, "home"), host: "127.0.0.1", port: 0, liveProviderCalls: false, modelAdapters: [adapter], model: { provider_id: adapter.id, model_id: "deterministic" }, graphGeneratorModel: { provider_id: adapter.id, model_id: "deterministic" } });
	const proxy = await startViteProxy(host.url, "workspace"); vite = proxy.server; baseUrl = proxy.baseUrl;
	console.log("wp16 background61 owned", JSON.stringify({ workspace, host: host.url, web: baseUrl }));
});
test.afterEach(async () => {
	delegated.release(); peer.release();
	await Promise.all([writeFile(join(workspace, "own-release"), "release"), writeFile(join(workspace, "graph-release"), "release")]);
	closeAllConnections(host?.listener.server); closeAllConnections(vite?.httpServer);
	try { await Promise.all([host?.close(), vite?.close()]); }
	finally { await rm(workspace, { recursive: true, force: true }); console.log("wp16 background61 closed", JSON.stringify({ workspace, exists: existsSync(workspace) })); host = undefined; vite = undefined; }
});
async function submitCaptainPrompt(page: Page, text: string) {
	const row = page.locator('.tree-title[data-tree-kind="captain"]'); if (await row.count()) await row.click();
	await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(text);
	await page.getByRole("button", { name: "Send", exact: true }).click();
}
for (const theme of ["classic", "notebook"]) test(`real background rows and composer summary (${theme})`, async ({ page, request }) => {
	await page.setViewportSize({ width: 1200, height: 800 });
	const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
	const resizeWarnings: unknown[] = [];
	await page.exposeFunction("recordBackgroundResizeWarning", (warning: unknown) => resizeWarnings.push(warning));
	await page.addInitScript(theme => {
		localStorage.setItem("nimblings:theme", theme);
		// Register before main.tsx's loop-error filter so warnings remain visible.
		// Keep them in the host test across the history-failure recovery reloads.
		window.addEventListener("error", event => { if (event.message.includes("ResizeObserver")) void Reflect.get(window, "recordBackgroundResizeWarning")({ message: event.message, file: event.filename, line: event.lineno }).catch(() => {}); }, true);
	}, theme);
	await page.goto(`${baseUrl}/ui`); await submitCaptainPrompt(page, "CREATE-GRAPH");
	await expect(page.locator('.tree-title[data-tree-kind="graph"]', { hasText: "Background acceptance" })).toBeVisible();
	const sessionId = new URL(page.url()).searchParams.get("session")!;
	const created = await (await request.post(`${host!.url}/workspace/teammates`, { data: { client_command_id: "worker", teammate: { name: "Audit worker", description: "Background acceptance", prompt: "Audit the workspace." } } })).json(); teammateId = created.teammate_id;
	const opened = await (await request.post(`${host!.url}/sessions/${sessionId}/teammates/${teammateId}/conversation`, { data: { client_command_id: "open-worker", payload: {} } })).json(); teammateConversationId = opened.conversation_id;
	await request.post(`${host!.url}/sessions/${sessionId}/conversations/${teammateConversationId}/agent-messages`, { data: { client_command_id: "own-work", payload: { message: "OWN-WORK" } } });
	await expect.poll(() => existsSync(join(workspace, "own-started")), { timeout: testTime(20_000) }).toBe(true);
	await expect.poll(async () => (await (await request.get(`${host!.url}/sessions/${sessionId}/teammates/${teammateId}`)).json()).teammate.participation.active_turn_count).toBe(0);
	for (let i = 0; i < 3; i++) {
		await request.post(`${host!.url}/sessions/${sessionId}/conversations/${teammateConversationId}/agent-messages`, { data: { client_command_id: `pad-${i}`, payload: { message: `HISTORY-PAD-${i}` } } });
		await expect.poll(async () => (await (await request.get(`${host!.url}/sessions/${sessionId}/teammates/${teammateId}`)).json()).teammate.participation.active_turn_count).toBe(0);
	}
	await submitCaptainPrompt(page, "DELEGATE-WORK"); await delegated.entered;
	await page.locator('.tree-title[data-tree-kind="graph"]').click();
	await page.locator(".graph-runtime-strip").getByRole("button", { name: "Run", exact: true }).click();
	await expect.poll(() => existsSync(join(workspace, "graph-started"))).toBe(true);
	const sidebar = page.getByRole("navigation", { name: "Session Tree" });
	await expect(sidebar.locator("[data-background-link]")).toHaveCount(0);
	await expect(sidebar.locator('[data-tree-item-id="processes"]')).toHaveText(/Background/);
	await expect(sidebar).toContainText("Check audit progress"); await expect(sidebar).toContainText("Your FlowRun");
	await expect(sidebar.locator('[data-background-kind="shell"]')).toHaveCount(1);
	await expect(sidebar.locator('[data-background-kind="spawn"]')).toHaveCount(1);
	await expect(sidebar.locator('[data-background-kind="shell"] .background-work-owner')).toHaveText("By Audit worker");
	await expect(sidebar.locator('[data-background-kind="shell"] .background-work-title')).toHaveText("background-audit.mjs");
	await expect(sidebar.locator('[data-background-kind="shell"] .background-work-detail')).toHaveText("--checkpoint 8 --server server-3");
	await expect(sidebar.locator('[data-background-kind="shell"] .background-work-title')).toHaveAttribute("title", "exec bun background-audit.mjs --checkpoint 8 --server server-3");
	await expect(sidebar.locator('[data-background-kind="spawn"] .background-work-owner')).toHaveText("By Captain");
	await expect(sidebar.locator('[data-background-kind="spawn"]')).toContainText("DELEGATED-HOLD");
	await expect(sidebar).not.toContainText("launched by");
	await page.locator('.tree-title[data-tree-kind="captain"]').click();
	await expect(page.getByTestId("session-background-summary")).toContainText(/1.*task/);
	await expect(sidebar.locator('[data-background-link^="agent_spawn:"]')).toHaveCount(1);
	await expect(sidebar.locator('[data-background-link^="process:"], [data-background-link^="background_flow:"]')).toHaveCount(0);
	await expect.poll(() => lineGeometryMatches(page)).toBe(true);
	await expect(sidebar.locator('[data-background-link][data-relation="delegated"]')).toHaveCount(0);
	await page.screenshot({ path: test.info().outputPath(`issue-8-${theme}-1200.png`) });
	await page.screenshot({ path: test.info().outputPath(`bg62-captain-${theme}.png`) });
	await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Audit worker" }).click();
	const summary = page.getByTestId("session-background-summary");
	await expect(summary).toContainText("1 command"); await expect(summary).toContainText("1 reminder"); await expect(summary).toContainText("1 task from Captain");
	await expect(sidebar.locator('[data-background-link^="process:"]')).toHaveCount(1);
	await expect(sidebar.locator('[data-background-link^="reminder:"]')).toHaveCount(1);
	await expect(sidebar.locator('[data-background-link^="agent_spawn:"]')).toHaveCount(0);
	await sidebar.locator('[data-tree-item-id="processes"]').click();
	await expect(sidebar.locator("[data-background-link]")).toHaveCount(0);
	await summary.getByRole("button", { name: "1 command running" }).click();
	await expect(sidebar.locator('[data-background-kind="shell"]')).toHaveClass(/background-selected/);
	await expect(page.locator('.conversation-page[data-conversation-id="' + teammateConversationId + '"]')).toBeVisible();
	await expect(sidebar.locator("[data-background-link]")).toHaveCount(1);
	await expect.poll(() => lineGeometryMatches(page)).toBe(true);
	await sidebar.evaluate(nav => { nav.scrollTop = 12; });
	await expect.poll(() => lineGeometryMatches(page)).toBe(true);
	await page.screenshot({ path: test.info().outputPath(`bg62-teammate-${theme}.png`) });
	await page.setViewportSize({ width: 760, height: 800 });
	await page.getByRole("separator", { name: "Resize navigation" }).press("Home");
	await expect.poll(() => lineGeometryMatches(page)).toBe(true);
	await page.screenshot({ path: test.info().outputPath(`bg62-narrow-${theme}.png`) });
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	await page.setViewportSize({ width: 760, height: 420 });
	await sidebar.evaluate(nav => { nav.scrollTop = nav.scrollHeight; });
	await expect(sidebar.locator("[data-background-link]")).toHaveCount(0);
	await page.setViewportSize({ width: 760, height: 800 });
	await sidebar.evaluate(nav => { nav.scrollTop = 0; });
	await expect(sidebar.locator("[data-background-link]")).toHaveCount(1);
	const olderReads: string[] = [];
	page.on("request", request => { if (request.url().includes(`/conversations/${teammateConversationId}?`) && request.url().includes("before_turn_ordinal=")) olderReads.push(request.url()); });
	// A real reminder's source is durable. Exercise the transport failure branch
	// instead of forging a reminder without its originating tool call.
	await page.locator('.tree-title[data-tree-kind="graph"]').click();
	await page.getByRole("button", { name: "Close Audit worker", exact: true }).click();
	const failHistory = `**/conversations/${teammateConversationId}?*before_turn_ordinal=*`;
	await page.route(failHistory, route => route.abort("failed"));
	await sidebar.locator('[data-background-kind="reminder"]').getByRole("button", { name: "Check audit progress", exact: true }).click();
	await expect(page.locator(".tab.active .tab-label")).toHaveText("Audit worker", { timeout: testTime(1_000) });
	await expect(page.locator(".conversation-tool-focus-status")).toContainText("Could not read earlier history to find this reminder's tool call.");
	await page.screenshot({ path: test.info().outputPath(`bg62-history-error-${theme}.png`) });
	await page.getByRole("button", { name: "Open tool details", exact: true }).click();
	await expect(page.locator(".operation-detail-page")).toContainText("Check audit progress");
	await page.unroute(failHistory);
	await page.reload();
	const failName = `**/sessions/${sessionId}/teammates/${teammateId}`;
	await page.route(failName, route => route.abort("failed"));
	await sidebar.locator('[data-background-kind="reminder"]').getByRole("button", { name: "Check audit progress", exact: true }).click();
	await expect(page.locator(".tab.active .tab-label")).toHaveText(teammateId);
	await page.unroute(failName);
	await page.reload();
	olderReads.length = 0;
	await sidebar.locator('[data-background-kind="reminder"]').getByRole("button", { name: "Check audit progress", exact: true }).click();
	await expect(page.locator('.conversation-page[data-conversation-id="' + teammateConversationId + '"] [data-tool-invocation-id].conversation-jump-target')).toContainText("Check audit progress");
	expect(olderReads.length).toBeGreaterThanOrEqual(2);
	await page.locator('.tree-title[data-tree-kind="graph"]').click();
	await expect(sidebar.locator("[data-background-link]")).toHaveCount(0);
	await sidebar.locator('[data-background-kind="shell"]').getByRole("button", { name: "Stop command" }).click();
	await expect(sidebar.locator('[data-background-kind="shell"] button[aria-label="Stop command"]')).toHaveCount(0);
	await expect(sidebar.locator('[data-background-kind="reminder"]')).toContainText("Check audit progress");
	await expect(sidebar.locator('[data-background-kind="spawn"]')).toBeVisible(); await expect(sidebar.locator('[data-background-kind="flow"]')).toContainText("Your FlowRun");
	await expect(sidebar.locator('[data-tree-item-id="processes:ended"]')).toBeVisible();
	await expect(sidebar.locator('[data-background-kind="shell"]')).toHaveCount(0);
	await sidebar.locator('[data-tree-item-id="processes:ended"]').click();
	await expect(sidebar.locator('[data-background-kind="shell"]')).toHaveCount(1);
	await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Audit worker" }).click();
	const endedShellId = await sidebar.locator('[data-background-kind="shell"]').getAttribute("data-background-id");
	await expect(sidebar.locator('[data-background-kind="shell"]')).toBeVisible();
	await expect(sidebar.locator(`[data-background-link="${endedShellId}"]`)).toHaveCount(0);
	await submitCaptainPrompt(page, "MORE-REMINDERS");
	const sessionSummary = page.getByTestId("session-background-summary");
	await sessionSummary.getByRole("button", { name: /2 reminders/ }).click();
	await sessionSummary.getByRole("button", { name: "Check output B", exact: true }).click();
	await expect(sidebar.locator('[data-background-kind="reminder"]', { hasText: "Check output B" })).toHaveClass(/background-selected/);
	await expect(page.getByPlaceholder("Ask Captain anything, or describe a Graph you want")).toBeVisible();
	await sidebar.locator('[data-background-kind="reminder"]').getByRole("button", { name: "Check output B", exact: true }).click();
	await expect(page.locator('[data-tool-invocation-id].conversation-jump-target')).toContainText("Check output B");
	await expect(page.getByPlaceholder("Ask Captain anything, or describe a Graph you want")).toBeVisible();
	// After Captain's task ends, a different Teammate really dispatches a new task.
	delegated.release();
	await expect.poll(async () => (await (await request.get(`${host!.url}/sessions/${sessionId}/teammates/${teammateId}`)).json()).teammate.participation.active_turn_count).toBe(0);
	// Direct Teammate chats may start background tasks only outside a Flow.
	await sidebar.locator('[data-background-kind="flow"]').getByRole("button", { name: "Stop FlowRun", exact: true }).click();
	await expect(sidebar.locator('[data-background-kind="flow"]')).toHaveCount(0);
	const dispatcher = await (await request.post(`${host!.url}/workspace/teammates`, { data: { client_command_id: "dispatcher", teammate: { name: "Dispatcher", description: "Peer assignment", prompt: "Delegate an audit." } } })).json();
	const dispatcherConversation = await (await request.post(`${host!.url}/sessions/${sessionId}/teammates/${dispatcher.teammate_id}/conversation`, { data: { client_command_id: "open-dispatcher", payload: {} } })).json();
	await request.post(`${host!.url}/sessions/${sessionId}/conversations/${dispatcherConversation.conversation_id}/agent-messages`, { data: { client_command_id: "peer-work", payload: { message: "PEER-WORK" } } });
	await expect.poll(async () => (await (await request.get(`${host!.url}/sessions/${sessionId}/processes`)).json()).agents.some((agent: { task_text?: string; state: string }) => agent.task_text === "PEER-HOLD" && agent.state === "running")).toBe(true);
	await peer.entered;
	const peerRow = sidebar.locator('[data-background-kind="spawn"]', { hasText: "PEER-HOLD" });
	await expect(peerRow).toBeVisible();
	const peerId = await peerRow.getAttribute("data-background-id");
	await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Dispatcher" }).click();
	await expect(sidebar.locator(`[data-background-link="${peerId}"][data-relation="launched"]`)).toHaveCount(1);
	await peerRow.getByRole("button").first().click();
	await expect(sidebar.locator(`[data-background-link="${peerId}"][data-relation="launched"]`)).toHaveCount(1);
	await expect(sidebar.locator(".background-links-description")).toContainText("Dispatcher");
	await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Audit worker" }).click();
	await expect(sidebar.locator(`[data-background-link="${peerId}"]`)).toHaveCount(0);
	await expect(sidebar.locator(`[data-background-link="${endedShellId}"]`)).toHaveCount(0);
	await page.screenshot({ path: test.info().outputPath(`bg62-peer-${theme}.png`) });
	expect(errors).toEqual([]);
	console.log("wp16 background62 ResizeObserver warnings", JSON.stringify(resizeWarnings));
});

async function lineGeometryMatches(page: Page): Promise<boolean> {
	return page.evaluate(() => {
		const svg = document.querySelector<SVGSVGElement>(".session-background-links");
		if (!svg) return false;
		const paths = Array.from(svg.querySelectorAll<SVGPathElement>("[data-background-link]"));
		if (!paths.length) return false;
		return paths.every(path => {
			const row = Array.from(document.querySelectorAll<HTMLElement>("[data-background-id]")).find(row => row.dataset.backgroundId === path.dataset.backgroundLink);
			const matrix = svg.getScreenCTM(); if (!row || !matrix) return false;
			const point = path.getPointAtLength(path.getTotalLength()), screen = new DOMPoint(point.x, point.y).matrixTransform(matrix), rect = row.getBoundingClientRect();
			return Math.abs(screen.y - (rect.top + rect.height / 2)) < 1.5 && Math.abs(screen.x - (rect.left + 8)) < 1.5;
		});
	});
}

for (const theme of ["classic", "notebook"]) test(`background countdown load (${theme})`, async ({ page }) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await page.goto(`${baseUrl}/ui`);
	await page.evaluate(async () => {
		const path = "/src/test/support/harnesses/e2e/webUI/backgroundSidebarPerf.support.tsx";
		const { mountBackgroundSidebarLoad } = await import(/* @vite-ignore */ path);
		Reflect.set(window, "backgroundLoad", mountBackgroundSidebarLoad());
	});
	await expect(page.getByRole("navigation", { name: "Background performance load" }).locator("[data-background-id]")).toHaveCount(303);
	await expect.poll(() => lineGeometryMatches(page)).toBe(true);
	await page.evaluate(() => Reflect.get(window, "backgroundLoad").begin());
	await expect.poll(() => page.evaluate(() => Reflect.get(window, "backgroundLoad").snapshot().countdownChanges), { timeout: testTime(20_000), intervals: [1000] }).toBeGreaterThanOrEqual(10);
	console.log(`wp16 background24 performance ${theme}`, JSON.stringify(await page.evaluate(() => Reflect.get(window, "backgroundLoad").snapshot())));
	expect(await page.evaluate(() => Reflect.get(window, "backgroundLoad").snapshot().unchangingRowUpdates)).toBe(0);
	await page.evaluate(() => Reflect.get(window, "backgroundLoad").close());
});


test("tool-created Teammates get role-matched avatars and retain them after a rename", async ({ page, request }) => {
	const reads: string[] = [];
	page.on("request", request => { if (request.method() === "GET" && /\/sessions\/[^/]+\/teammates$/.test(request.url())) reads.push(request.url()); });
	await page.goto(`${baseUrl}/ui`);
	await submitCaptainPrompt(page, "TOOL-LIST-AVATARS");
	const catalog = page.locator(".transcript-tool-row").filter({ hasText: "Avatar catalog loaded" });
	await expect(catalog).toBeVisible();
	await expect(catalog.getByRole("button", { name: /Expand/ })).toHaveCount(0);
	await expect(catalog).not.toContainText("Choose the meaning");
	const samples = new Map<string, string>();
	for (const [marker, suffix, meaning] of [
		["TOOL-CREATE-TEAMMATE", "reviewer", "review"],
		["TOOL-CREATE-WRITER", "writer", "write"],
		["TOOL-CREATE-TESTER", "tester", "test"],
	]) {
		await submitCaptainPrompt(page, marker);
		const title = page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: `Tool ${suffix}` });
		await expect(title).toBeVisible();
		const sessionId = new URL(page.url()).searchParams.get("session")!;
		const response = await request.get(`${host!.url}/sessions/${sessionId}/teammates/tool-${suffix}`);
		expect(response.ok()).toBe(true);
		const saved = await response.json();
		const icon = saved.teammate.ui.icon as string;
		expect(teammateIconMeaning(icon)).toBe(meaning);
		await expect(title.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", icon);
		samples.set(meaning, icon);
	}
	const count = reads.length;
	await submitCaptainPrompt(page, "TOOL-UPDATE-TEAMMATE");
	const title = page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Tool reviewer updated" });
	await expect(title).toBeVisible();
	await expect.poll(() => reads.length).toBeGreaterThan(count);
	await expect(title.locator(".identity-avatar")).toHaveAttribute("title", "Tool reviewer updated");
	await expect(title.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", samples.get("review")!);
	console.log("Teammate avatar meanings", JSON.stringify(Object.fromEntries(samples)));
});

test("new Sessions and Nimblings draw from their own avatar pools and reopen with the same portraits", async ({ page }) => {
	test.setTimeout(testTime(60_000));
	const sessions = new Map<string, string>();
	const nimblings = new Map<string, { name: string; icon: string }>();
	const draftPortrait = page.locator(".agent-heading .identity-avatar");
	const captain = page.locator('[data-tree-kind="captain"] .identity-avatar');
	const captainTab = page.locator(".tab-kind-captain .identity-avatar");
	await page.goto(`${baseUrl}/ui`);
	for (let index = 0; index < 6; index++) {
		if (index > 0) await page.getByRole("button", { name: "New conversation", exact: true }).click();
		await expect(draftPortrait).toBeVisible();
		const draftIcon = await draftPortrait.getAttribute("data-avatar-id");
		expect(CAPTAIN_AVATAR_IDS).toContain(draftIcon);
		await submitCaptainPrompt(page, `Avatar check ${index + 1}`);
		await expect(page).toHaveURL(/\?session=/);
		const sessionId = new URL(page.url()).searchParams.get("session")!;
		const icon = captainAvatarId(sessionId);
		expect(draftIcon).toBe(icon);
		await expect(captain).toHaveAttribute("data-avatar-id", icon);
		await expect(captainTab).toHaveAttribute("data-avatar-id", icon);
		await expect(captain.locator("img")).toHaveAttribute("src", /\/felt-navigators\.png$/);
		await expect.poll(() => captain.locator("img").evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1280);
		await expect(captain.locator("img")).toHaveCSS("width", "120px");
		sessions.set(sessionId, icon);
	}
	expect(sessions.size).toBe(6);
	for (let index = 0; index < 8; index++) {
		const created = page.waitForResponse(response => response.request().method() === "POST" && /\/nimblings$/.test(new URL(response.url()).pathname));
		await page.getByRole("button", { name: "New Nimbling", exact: true }).click();
		const response = await created;
		expect(response.ok()).toBe(true);
		const { conversation_id: id, name } = await response.json();
		const icon = nimblingAvatarId(id);
		const row = page.locator('[data-tree-kind="nimbling"]').filter({ has: page.getByText(name, { exact: true }) });
		await expect(row.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", icon);
		nimblings.set(id, { name, icon });
	}
	expect(nimblings.size).toBe(8);
	await page.reload();
	for (const { name, icon } of nimblings.values()) {
		const row = page.locator('[data-tree-kind="nimbling"]').filter({ has: page.getByText(name, { exact: true }) });
		await expect(row.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", icon);
	}
	for (const [sessionId, icon] of [Array.from(sessions)[0], Array.from(sessions).at(-1)!]) {
		await page.goto(`${baseUrl}/ui?session=${sessionId}`);
		await expect(captain).toHaveAttribute("data-avatar-id", icon);
		await expect(captainTab).toHaveAttribute("data-avatar-id", icon);
	}
	console.log("Session avatar samples", JSON.stringify({ captain: [...sessions.values()], nimbling: [...nimblings.values()].map(({ icon }) => icon) }));
});


for (const theme of ["classic","notebook"]) test(`initial background Shell opens its exact detail (${theme})`, async ({page}) => {
 await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);
 await page.goto(`${baseUrl}/ui`); await submitCaptainPrompt(page,"OWN-WORK");
 await expect.poll(()=>existsSync(join(workspace,"own-started"))).toBe(true);
 const link = page.locator(".transcript-tool-row").getByRole("button",{name:"Background",exact:true});
 await expect(link).toHaveCount(1);
 const call = link.locator('xpath=ancestor::article');
 await expect(call).not.toContainText("Moved");
 await expect(call.locator('.tool-result')).toHaveAttribute("title","Call succeeded; Background opens task details");
 await link.click();
 await expect(page.getByTestId("process-state")).toHaveText("Running");
 await expect(page.locator('.operation-detail-header h2')).toHaveText("Shell command");
 await expect(page.locator('.shell-detail [data-shell-command]')).toContainText("background-audit.mjs");
 await writeFile(join(workspace,"own-release"),"release");
 await expect(page.getByTestId("process-state")).toHaveText("Exited 0");
 await page.locator('.tree-title[data-tree-kind="captain"]').click();
 await expect(page.locator(".transcript-tool-row").getByRole("button",{name:"Background",exact:true})).toHaveCount(1);
});

for(const theme of ["classic","notebook"]) for(const kind of ["shell","spawn"] as const) for(const history of [false,true])
 test(`selected async owner uses exact ${kind} ${history?"history":"active"} task (${theme})`,async({page,request},info)=>{
  await page.setViewportSize({width:1440,height:900});await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);await page.goto(`${baseUrl}/ui`);
  await submitCaptainPrompt(page,"Ready");const sessionId=new URL(page.url()).searchParams.get("session")!;
  const created=await(await request.post(`${host!.url}/workspace/teammates`,{data:{client_command_id:"owner-reviewer",teammate:{name:"Audit worker",description:"Ownership",prompt:"Review carefully."}}})).json();teammateId=created.teammate_id;
  const opened=await(await request.post(`${host!.url}/sessions/${sessionId}/teammates/${teammateId}/conversation`,{data:{client_command_id:"owner-open",payload:{}}})).json();teammateConversationId=opened.conversation_id;
  if(kind==="shell") {await request.post(`${host!.url}/sessions/${sessionId}/conversations/${teammateConversationId}/agent-messages`,{data:{client_command_id:"owner-shell",payload:{message:"OWN-WORK"}}});await expect.poll(()=>existsSync(join(workspace,"own-started"))).toBe(true);if(history)await writeFile(join(workspace,"own-release"),"release");}
  else {await submitCaptainPrompt(page,"DELEGATE-WORK");await delegated.entered;if(history)delegated.release();}
  const read=async()=>await(await request.get(`${host!.url}/sessions/${sessionId}/processes`)).json();
  if(history)await expect.poll(async()=>{const data=await read();return kind==="shell"?data.processes.some((p:{state:string})=>p.state==="exited"):data.agents.some((a:{state:string})=>a.state==="completed");}).toBe(true);
  const sidebar=page.getByRole("navigation",{name:"Session Tree"});if(history)await sidebar.locator('[data-tree-item-id="processes:ended"]').click();
  const work=sidebar.locator(`[data-background-kind="${kind}"]`).first();await work.getByRole("button").first().click();
  const detailId=(await work.getAttribute("data-background-id"))!.split(":").slice(1).join(":");
  const exactDetail=await request.get(`${host!.url}/sessions/${sessionId}/operations/${detailId}`);
  expect(await exactDetail.json()).toMatchObject({status:"ok",view:{kind:kind==="shell"?"shell":"agent"}});
  await expect(page.locator(kind==="shell"?".async-shell-detail":'[aria-label="Task execution"]')).toBeVisible();
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  const panel=page.locator(".operation-detail-page");
  if(kind==="spawn") {
   expect((await panel.innerText()).match(/DELEGATED-HOLD/g)).toHaveLength(1);
   await expect(panel.locator(".conversation-delegation-label")).toContainText("Task from Captain · background");
   await expect(panel.locator('.conversation-delegation-footer, [data-testid="operation-execution-line"] .operation-launcher-link')).toHaveCount(0);
   await expect(panel.locator(".conversation-turn-ended")).toHaveCount(0);
   if(history) {expect((await panel.innerText()).match(/\bcompleted\b/gi)).toHaveLength(1);await expect(panel).toContainText("Delegated audit complete.");}
  }
  await page.screenshot({path:info.outputPath(`3a-${kind}-${history?"history":"active"}-expanded-${theme}-1440.png`)});
  if(kind==="spawn") {
   await expect(panel.locator(".operation-detail-heading")).toContainText("Background");
   await expect(panel.locator(".operation-parameters dt").filter({hasText:/^mode$/})).toHaveCount(0);
   await expect(panel.locator(".operation-parameters")).toContainText("Audit worker");
  }
  await sidebar.locator(`[data-tree-item-id="${history?"processes:ended":"processes"}"]`).click();
  await page.screenshot({path:info.outputPath(`3a-${kind}-${history?"history":"active"}-folded-${theme}-1440.png`)});
  await sidebar.locator(`[data-tree-item-id="${history?"processes:ended":"processes"}"]`).click();
  await expect(sidebar.locator('[data-background-link]')).toHaveCount(1);
  await expect(sidebar.locator('.background-links-description')).toContainText(`was launched by ${kind==="shell"?"Audit worker":"Captain agent"}`);
 });

for(const theme of ["classic","notebook"]) for(const kind of ["shell","spawn"] as const) for(const history of [false,true])
 test(`async selection synchronizes exact ${kind} ${history?"history":"active"} task (${theme})`,async({page,request},info)=>{
  await page.setViewportSize({width:1440,height:900});await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);await page.goto(`${baseUrl}/ui`);
  await submitCaptainPrompt(page,"Ready");const sessionId=new URL(page.url()).searchParams.get("session")!;
  const created=await(await request.post(`${host!.url}/workspace/teammates`,{data:{client_command_id:"owner-reviewer",teammate:{name:"Audit worker",description:"Ownership",prompt:"Review carefully."}}})).json();teammateId=created.teammate_id;
  const opened=await(await request.post(`${host!.url}/sessions/${sessionId}/teammates/${teammateId}/conversation`,{data:{client_command_id:"owner-open",payload:{}}})).json();teammateConversationId=opened.conversation_id;
  if(kind==="shell") {await request.post(`${host!.url}/sessions/${sessionId}/conversations/${teammateConversationId}/agent-messages`,{data:{client_command_id:"owner-shell",payload:{message:"OWN-WORK"}}});await expect.poll(()=>existsSync(join(workspace,"own-started"))).toBe(true);if(history)await writeFile(join(workspace,"own-release"),"release");}
  else {await submitCaptainPrompt(page,"DELEGATE-WORK");await delegated.entered;if(history)delegated.release();}
  const read=async()=>await(await request.get(`${host!.url}/sessions/${sessionId}/processes`)).json();
  if(history)await expect.poll(async()=>{const data=await read();return kind==="shell"?data.processes.some((p:{state:string})=>p.state==="exited"):data.agents.some((a:{state:string})=>a.state==="completed");}).toBe(true);
  const sidebar=page.getByRole("navigation",{name:"Session Tree"});if(history)await sidebar.locator('[data-tree-item-id="processes:ended"]').click();
  const work=sidebar.locator(`[data-background-kind="${kind}"]`).first();await work.getByRole("button").first().click();
  const detailId=(await work.getAttribute("data-background-id"))!.split(":").slice(1).join(":");
  const exactDetail=await request.get(`${host!.url}/sessions/${sessionId}/operations/${detailId}`);
  expect(await exactDetail.json()).toMatchObject({status:"ok",view:{kind:kind==="shell"?"shell":"agent"}});
  await expect(page.locator(kind==="shell"?".async-shell-detail":'[aria-label="Task execution"]')).toBeVisible();
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await page.screenshot({path:info.outputPath(`3b-${kind}-${history?"history":"active"}-expanded-${theme}-1440.png`)});
  await sidebar.locator(`[data-tree-item-id="${history?"processes:ended":"processes"}"]`).click();
  await page.screenshot({path:info.outputPath(`3b-${kind}-${history?"history":"active"}-folded-${theme}-1440.png`)});
  await sidebar.locator(`[data-tree-item-id="${history?"processes:ended":"processes"}"]`).click();
  await expect(sidebar.locator('[data-background-link]')).toHaveCount(1);
  await expect(sidebar.locator('.background-links-description')).toContainText(`was launched by ${kind==="shell"?"Audit worker":"Captain agent"}`);
  const identity=(await work.getAttribute("data-background-id"))!;const operationId=identity.slice(identity.indexOf(":")+1);
  await work.getByRole("button").first().press("Enter");await expect(sidebar.locator('[data-background-link]')).toHaveCount(0);
  await work.getByRole("button").first().press("Enter");await expect(sidebar.locator('[data-background-link]')).toHaveCount(1);
  await page.keyboard.press("Escape");await expect(sidebar.locator('[data-background-link]')).toHaveCount(0);
  if(kind==="shell")await sidebar.locator('.tree-title[data-tree-kind="teammate"]',{hasText:"Audit worker"}).click();else await sidebar.locator('.tree-title[data-tree-kind="captain"]').click();
  const workGroup=sidebar.locator(`[data-tree-item-id="${history?"processes:ended":"processes"}"]`);
  await workGroup.click();await expect(work).toHaveCount(0);
  const tool=page.locator(`[data-tool-invocation-id="${operationId}"]`);
  const line=kind==="shell"?tool.locator("button.tool-row-toggle"):tool.locator('.agent-tool-summary > .tool-line');
  await line.click();await expect(work).toBeVisible();await expect(work).toHaveClass(/background-selected/);await expect(sidebar.locator('[data-background-link]')).toHaveCount(1);
  await expect(tool).toHaveAttribute("data-async-selected","true");
  // Cancelling from the sidebar must survive opening that task's detail.
  await work.getByRole("button").first().click();await expect(sidebar.locator('[data-background-link]')).toHaveCount(0);
  if(kind==="shell")await sidebar.locator('.tree-title[data-tree-kind="teammate"]',{hasText:"Audit worker"}).click();else await sidebar.locator('.tree-title[data-tree-kind="captain"]').click();
  await line.click();await expect(sidebar.locator('[data-background-link]')).toHaveCount(1);
  await line.click();await expect(sidebar.locator('[data-background-link]')).toHaveCount(0);
  await tool.getByRole("button",{name:"Open detail",exact:true}).click();await expect(sidebar.locator('[data-background-link]')).toHaveCount(1);
  await sidebar.locator('.tree-title[data-tree-kind="captain"]').click();
  await expect(sidebar.locator('[data-background-link]')).toHaveCount(kind === "spawn" && !history ? 1 : 0);
 });

for(const theme of ["classic","notebook"]) for(const kind of ["shell","spawn"] as const) for(const history of [false,true])
 test(`async dashed geometry follows exact ${kind} ${history?"history":"active"} task (${theme})`,async({page,request},info)=>{
  await page.setViewportSize({width:1440,height:900});await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);await page.goto(`${baseUrl}/ui`);
  await submitCaptainPrompt(page,"Ready");const sessionId=new URL(page.url()).searchParams.get("session")!;
  const created=await(await request.post(`${host!.url}/workspace/teammates`,{data:{client_command_id:"owner-reviewer",teammate:{name:"Audit worker",description:"Ownership",prompt:"Review carefully."}}})).json();teammateId=created.teammate_id;
  const opened=await(await request.post(`${host!.url}/sessions/${sessionId}/teammates/${teammateId}/conversation`,{data:{client_command_id:"owner-open",payload:{}}})).json();teammateConversationId=opened.conversation_id;
  if(kind==="shell") {await request.post(`${host!.url}/sessions/${sessionId}/conversations/${teammateConversationId}/agent-messages`,{data:{client_command_id:"owner-shell",payload:{message:"OWN-WORK"}}});await expect.poll(()=>existsSync(join(workspace,"own-started"))).toBe(true);if(history)await writeFile(join(workspace,"own-release"),"release");}
  else {await submitCaptainPrompt(page,"DELEGATE-WORK");await delegated.entered;if(history)delegated.release();}
  const read=async()=>await(await request.get(`${host!.url}/sessions/${sessionId}/processes`)).json();
  if(history)await expect.poll(async()=>{const data=await read();return kind==="shell"?data.processes.some((p:{state:string})=>p.state==="exited"):data.agents.some((a:{state:string})=>a.state==="completed");}).toBe(true);
  const sidebar=page.getByRole("navigation",{name:"Session Tree"});if(history)await sidebar.locator('[data-tree-item-id="processes:ended"]').click();
  const work=sidebar.locator(`[data-background-kind="${kind}"]`).first();await work.getByRole("button").first().click();
  const detailId=(await work.getAttribute("data-background-id"))!.split(":").slice(1).join(":");
  const exactDetail=await request.get(`${host!.url}/sessions/${sessionId}/operations/${detailId}`);
  expect(await exactDetail.json()).toMatchObject({status:"ok",view:{kind:kind==="shell"?"shell":"agent"}});
  await expect(page.locator(kind==="shell"?".async-shell-detail":'[aria-label="Task execution"]')).toBeVisible();
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await page.screenshot({path:info.outputPath(`3c-${kind}-${history?"history":"active"}-expanded-${theme}-1440.png`)});
  await sidebar.locator(`[data-tree-item-id="${history?"processes:ended":"processes"}"]`).click();
  await page.screenshot({path:info.outputPath(`3c-${kind}-${history?"history":"active"}-folded-${theme}-1440.png`)});
  await sidebar.locator(`[data-tree-item-id="${history?"processes:ended":"processes"}"]`).click();
  await expect(sidebar.locator('[data-background-link]')).toHaveCount(1);
  await expect(sidebar.locator('.background-links-description')).toContainText(`was launched by ${kind==="shell"?"Audit worker":"Captain agent"}`);
  const path=sidebar.locator('[data-background-link]');
  const ownerId=(await sidebar.locator(kind==="shell"?'.tree-title[data-tree-kind="teammate"]':'.tree-title[data-tree-kind="captain"]').first().getAttribute("data-tree-item-id"))!;
  const workId=(await work.getAttribute("data-background-id"))!;
  await expect(sidebar.locator('.session-background-links path')).toHaveCount(1);
  await expect(path).toHaveAttribute("stroke-dasharray","3 3");
  await expect(path).toHaveAttribute("data-owner-anchor",ownerId);
  await expect(path).toHaveAttribute("data-work-anchor",workId);
  await expect.poll(()=>selectedGeometryMatches(page)).toBe(true);
  const fold=history?"processes:ended":"processes";
  await sidebar.locator(`[data-tree-item-id="${fold}"]`).click();
  await expect(path).toHaveCount(1);await expect(path).toHaveAttribute("data-work-anchor",fold);
  await expect.poll(()=>selectedGeometryMatches(page)).toBe(true);
  await expect(sidebar.locator('.background-links-description')).toContainText(kind==="shell"?"Audit worker":"Captain agent");
  await sidebar.locator(`[data-tree-item-id="${fold}"]`).click();
  if(kind==="shell") {
   await sidebar.locator('[data-tree-item-id="section:teammates"]').click();
   await expect(path).toHaveAttribute("data-owner-anchor","section:teammates");await expect.poll(()=>selectedGeometryMatches(page)).toBe(true);
   await sidebar.locator('[data-tree-item-id="section:teammates"]').click();
  }
  await sidebar.evaluate(nav=>{nav.scrollTop=10;});await expect.poll(()=>selectedGeometryMatches(page)).toBe(true);
  await page.setViewportSize({width:900,height:800});await page.getByRole("separator",{name:"Resize navigation"}).press("Home");await expect.poll(()=>selectedGeometryMatches(page)).toBe(true);
  await expect(sidebar.locator('.session-background-links')).toHaveCSS("pointer-events","none");
  await page.getByRole("button",{name:"Collapse navigation",exact:true}).click();await expect(path).toHaveCount(0);
  await page.getByRole("button",{name:"Expand navigation",exact:true}).click();await expect(path).toHaveCount(1);await expect.poll(()=>selectedGeometryMatches(page)).toBe(true);

 });

async function selectedGeometryMatches(page: Page): Promise<boolean> {
 return page.evaluate(()=>{
  const svg=document.querySelector<SVGSVGElement>(".session-background-links"),path=svg?.querySelector<SVGPathElement>("[data-background-link]");
  const matrix=svg?.getScreenCTM();if(!svg||!path||!matrix)return false;
  const row=(id:string|undefined)=>id?Array.from(document.querySelectorAll<HTMLElement>("[data-tree-item-id]")).find(element=>element.dataset.treeItemId===id)?.closest<HTMLElement>(".tree-row"):undefined;
  const owner=row(path.dataset.ownerAnchor),work=row(path.dataset.workAnchor);if(!owner||!work)return false;
  return [[owner,0],[work,path.getTotalLength()]] .every(([element,length])=>{
   const rect=(element as HTMLElement).getBoundingClientRect(),point=path.getPointAtLength(length as number),screen=new DOMPoint(point.x,point.y).matrixTransform(matrix);
   return Math.abs(screen.x-(rect.left+8))<=2&&Math.abs(screen.y-(rect.top+rect.height/2))<=2;
  });
 });
}

for(const theme of ["classic","notebook"]) test(`async dashed geometry never invents work for a rejected Nimbling background call (${theme})`,async({page,request})=>{
 await page.setViewportSize({width:1440,height:900});await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);await page.goto(`${baseUrl}/ui`);await submitCaptainPrompt(page,"Ready");
 await page.getByRole("button",{name:"New Nimbling",exact:true}).click();
 await page.locator('.agent-message-composer textarea').fill("OWN-WORK");await page.getByRole("button",{name:"Send",exact:true}).click();
 const tool=page.locator('[data-tool-invocation-id]').first();await expect(tool).toContainText("Shell");
 const id=(await tool.getAttribute("data-tool-invocation-id"))!,sessionId=new URL(page.url()).searchParams.get("session")!;
 await expect.poll(async()=>JSON.stringify(await(await request.get(`${host!.url}/sessions/${sessionId}/operations/${id}`)).json())).toContain("background_not_allowed_for_nimbling");
 expect(existsSync(join(workspace,"own-started"))).toBe(false);
 await expect(page.locator('[data-background-kind="shell"]')).toHaveCount(0);await expect(page.locator('[data-background-link]')).toHaveCount(0);
});
