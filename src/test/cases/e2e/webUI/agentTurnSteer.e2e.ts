import { testTime } from "../../../support/common/testTime";
import { executeConversationAction } from "../../../tooling/replay/engine/conversationActions";
import { ReplayWatchConversation } from "../../../tooling/replay/commands/replayWatchConversation";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type Locator, type Page, type Response, type Route } from "@playwright/test";
import { drainRoutes, test } from "../../../support/e2e/browserTest";
import type { ViteDevServer } from "vite";
import { readConversationPage, startNimblingsServer, type StartedNimblingsServer, type TeammateReadDTO } from "../../../../server";
import type { AdapterStreamInput, ModelRequest, ModelStreamEvent } from "../../../../model";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { compileGraph } from "../../../../graph";
import { createGraphWithSnapshot, readCommandQueueStateSync, readTurnSteersSync, submitQueueManagementCommand } from "../../../../storage";
import { deliverTeammateRuntimeNotices, deliverCaptainRuntimeNotices } from "../../../../execution";
import { addTeammate, addTurn, endChild, endShell, finishTurn, CAPTAIN_HANDLE, spawnNotifyChild, startAsyncShell } from "../../../support/fixtures/storage/teammateIdleFacts";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { ORDERED_INPUT_PNG } from "../../../support/fixtures/orderedInput.support";
import { graphPayloadFixture, graphSnapshotDocument } from "../../../support/builders/graphSnapshotDocument";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { CAPTAIN_AVATAR_IDS, NIMBLING_AVATAR_IDS, TEAMMATE_AVATAR_IDS } from "../../../../webUI/components/identityAvatarPolicy";

const output = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? `artifacts/test-runs/agent-guide-${process.pid}`);
let workspace: string, host: StartedNimblingsServer | undefined, vite: ViteDevServer | undefined;
let provider: TeammateProvider, baseUrl: string;
const listeners: string[] = [];

class TeammateProvider extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	delegate = false;
	holdCaptain = false;
	nextNimblingTask?: { prompt: string; marker: string; actorId?: string };
	release = () => {};
	private held = false;
	constructor() { super({ id: "teammate-guide-browser", scripts: [{ script_id: "answer", match: {}, events: [{ kind: "text_delta", text: "TEAMMATE ANSWER" }, { kind: "completed" }] }] }); }
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		if (this.nextNimblingTask && input.request.provenance.conversation_id === "conversation_captain"
			&& JSON.stringify(input.request.input).includes(this.nextNimblingTask.marker)) {
			const task = this.nextNimblingTask; this.nextNimblingTask = undefined;
			yield* new FakeProviderAdapter({ id: this.id, scripts: [{ script_id: "nimbling-task", events: [{ kind: "tool_call_completed", tool_call: {
				tool_call_id: "nimbling-task", tool_id: "tool:agent.spawn", arguments_json: { prompt: task.prompt, mode: "background",
					target: task.actorId ? { kind: "agent", actor_id: task.actorId } : { kind: "new" } },
			} }] }] }).stream(input);
			return;
		}
		if (this.delegate && input.request.provenance.conversation_id === "conversation_captain") {
			this.delegate = false;
			yield* new FakeProviderAdapter({ id: this.id, scripts: [{ script_id: "spawn", events: [{ kind: "tool_call_completed", tool_call: {
				tool_call_id: "foreground", tool_id: "tool:agent.spawn", arguments_json: { prompt: "TEAMMATE FOREGROUND", target: { kind: "teammate", teammate_id: "reviewer" } },
			} }] }] }).stream(input);
			return;
		}
		if (!this.held && (this.holdCaptain || input.request.provenance?.conversation_id !== "conversation_captain")) {
			this.held = true;
			await new Promise<void>(done => { this.release = done; input.cancellation?.onAbort(() => done()); });
		}
		yield* super.stream(input);
	}
}
async function message(page: Page, text?: string) {
	if (text !== undefined) await page.locator(".agent-message-composer textarea").fill(text);
	const received = page.waitForResponse(response => response.request().method() === "POST" && /\/(agent-messages|messages)$/.test(new URL(response.url()).pathname));
	await page.getByRole("button", { name: "Send", exact: true }).click();
	const response = await received;
	expect(response.ok(), await response.text()).toBe(true);
	return response;
}
async function controlTeammateRead(page: Page, mode: "hold" | "abort") {
	const gate = Promise.withResolvers<void>();
	let holding = true, observed = 0;
	await page.route("**/sessions/*/teammates/reviewer", async route => {
		if (route.request().method() !== "GET") return route.continue();
		const response = await route.fetch();
		const body = await response.json() as TeammateReadDTO;
		if (body.status === "ok" && body.teammate.runtime_actor?.primary_conversation_id) {
			observed++;
			if (mode === "abort") return route.abort("failed");
			if (holding) await gate.promise;
		}
		await route.fulfill({ response });
	});
	return {
		observed: () => observed,
		release: () => { holding = false; gate.resolve(); },
	};
}

for (const theme of ["classic", "notebook"] as const) test.describe(`Agent inputs (${theme})`, () => {
test.beforeEach(async ({ page }) => {
	workspace = await mkdtemp(join(tmpdir(), "nimblings-teammate-guide-browser-"));
	await mkdir(output, { recursive: true }); listeners.length = 0; provider = new TeammateProvider();
	host = await startNimblingsServer({ workspaceRoot: workspace, globalConfigPath: join(workspace, "global.json"), skillUserHome: join(workspace, "home"),
		host: "127.0.0.1", port: 0, liveProviderCalls: false, generateSessionTitles: false,
		modelAdapters: [provider], model: { provider_id: provider.id, model_id: "scripted" } });
	listeners.push(host.url);
	const teammate = await host.context.teammateRegistry!.create({ projectRoot: workspace, id: "reviewer", name: "Guide Reviewer", description: "Review", prompt: "Review the task" }, { projectRoot: workspace });
	const roomTransition = test.info().title.startsWith("Room transition");
	const builder = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start");
	if (roomTransition) builder.inputNode("gate", { prompt: "OPEN TEAMMATE ROOM" }).edge("gate-in", "start", "gate");
	const draft = builder.aiNode("worker", { context_mode: "fresh", initial_prompt: "NODE TASK", teammate_ref: { teammateId: "reviewer" } }).end("end")
		.edge("in", roomTransition ? "gate" : "start", "worker").edge("out", "worker", "end").build();
	const compiled = await compileGraph({ draft, actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true }, projectRoot: workspace }, {
		teammateResolver: { resolveTeammateRef: async ref => ({ ok: true, ref: { teammateId: ref.teammateId, definitionHash: teammate.definitionHash, displayName: teammate.name } }) },
	});
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
	createGraphWithSnapshot(host.db, { graph_id: "guide_graph", graph_snapshot_id: "guide_version",
		graph_json: graphSnapshotDocument(graphPayloadFixture({ contract: compiled.compiled.contract, nodes: compiled.compiled.nodes, edges: compiled.compiled.edges }), { name: "Teammate Guide graph" }) });
	const proxy = await startViteProxy(host.url, "workspace"); vite = proxy.server; baseUrl = proxy.baseUrl; listeners.push(baseUrl);
	await page.addInitScript(() => window.addEventListener("error", event => {
		if (event instanceof ErrorEvent && event.message.startsWith("ResizeObserver loop")) { event.preventDefault(); event.stopImmediatePropagation(); }
	}, true));
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await page.goto(`${baseUrl}/ui?session=${encodeURIComponent(host.sessionId)}`);
	if (roomTransition) {
		await page.locator('.tree-title[data-tree-kind="graph"]').first().click();
		await page.getByRole("button", { name: "Run", exact: true }).click();
		await expect.poll(() => host!.db.sqlite.prepare("SELECT count(*) AS n FROM input_requests WHERE status='pending'").get()).toEqual({ n: 1 });
	}
	if (test.info().title.startsWith("Repeated Nimbling")) return;
	if (test.info().title.startsWith("Avatar presentation")) return;
	if (test.info().title.startsWith("First message")) {
		await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
		await expect(page.getByRole("textbox", { name: "Message Guide Reviewer", exact: true })).toBeVisible();
		return;
	}
	if (test.info().title.startsWith("Nimbling")) {
		await page.getByRole("button", { name: "New Nimbling", exact: true }).click();
		await message(page, "NIMBLING ORIGINAL");
		await expect.poll(() => provider.requests.length).toBe(1);
	} else if (test.info().title.startsWith("Foreground")) {
		provider.delegate = true;
		await page.locator(".composer textarea").fill("CAPTAIN DELEGATE"); await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect.poll(() => provider.requests.length).toBe(2);
		await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
	} else {
		await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
		await message(page, "TEAMMATE ORIGINAL");
		await expect.poll(() => provider.requests.length).toBe(1);
	}
});

async function expectFullPortrait(portrait: Locator, size: number, assetSize = 320) {
	await expect(portrait).toBeVisible();
	const avatarId = await portrait.getAttribute("data-avatar-id");
	const captainIndex = CAPTAIN_AVATAR_IDS.findIndex(id => id === avatarId);
	const nimblingIndex = NIMBLING_AVATAR_IDS.findIndex(id => id === avatarId);
	const columns = 4;
	const index = captainIndex >= 0 ? captainIndex : nimblingIndex >= 0 ? nimblingIndex : avatarId ? TEAMMATE_AVATAR_IDS.indexOf(avatarId) : 0;
	expect(index).toBeGreaterThanOrEqual(0);
	const source = captainIndex >= 0 ? "/felt-navigators.png" : nimblingIndex >= 0 ? "/nimbling-avatars.png" : `/sheets/0${Math.floor(index / 16) + 1}.png`;
	const result = await portrait.evaluate(async (element, { assetSize, columns, index, source }) => {
		const image = element instanceof HTMLImageElement ? element : element.querySelector("img")!;
		await image.decode();
		const isSheet = image !== element;
		const column = isSheet ? index % columns : 0;
		const row = isSheet ? Math.floor(index % (columns * columns) / columns) : 0;
		const canvas = document.createElement("canvas");
		canvas.width = canvas.height = assetSize;
		const context = canvas.getContext("2d")!;
		context.drawImage(image, column * assetSize, row * assetSize, assetSize, assetSize, 0, 0, assetSize, assetSize);
		const pixels = context.getImageData(0, 0, assetSize, assetSize).data;
		let left = assetSize, top = assetSize, right = -1, bottom = -1;
		for (let y = 0; y < assetSize; y++) for (let x = 0; x < assetSize; x++) {
			if (pixels[(y * assetSize + x) * 4 + 3] < 16) continue;
			left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
		}
		const bounds = element.getBoundingClientRect();
		const imageBounds = image.getBoundingClientRect();
		const container = element.closest(".tree-title, .tab-trigger, .workspace-brand, .session-browser-title, .agent-heading")!.getBoundingClientRect();
		return {
			assetWidth: image.naturalWidth, assetHeight: image.naturalHeight, width: bounds.width, height: bounds.height,
			cropMatches: !isSheet || (getComputedStyle(element).overflow === "hidden"
				&& imageBounds.width === bounds.width * columns && imageBounds.height === bounds.height * columns
				&& imageBounds.left + column * bounds.width === bounds.left
				&& imageBounds.top + row * bounds.height === bounds.top),
			sourceMatches: !isSheet || new URL(image.currentSrc).pathname.endsWith(source),
			contained: bounds.left >= Math.max(0, container.left) && bounds.top >= Math.max(0, container.top)
				&& bounds.right <= Math.min(innerWidth, container.right) && bounds.bottom <= Math.min(innerHeight, container.bottom),
			gutter: Math.min(left, top, assetSize - right - 1, assetSize - bottom - 1),
			paintedSize: Math.max(right - left + 1, bottom - top + 1) * bounds.width / assetSize,
		};
	}, { assetSize, columns, index, source });
	const sheetSize = avatarId ? assetSize * columns : assetSize;
	expect(result).toMatchObject({ assetWidth: sheetSize, assetHeight: sheetSize, width: size, height: size, cropMatches: true, sourceMatches: true, contained: true });
	expect(result.gutter).toBeGreaterThan(5);
	expect(result.paintedSize).toBeGreaterThanOrEqual(size * 0.7);
}

test("Avatar presentation shows the mascot and full portraits while real Teammate and Nimbling turns complete", async ({ page }) => {
	await page.setViewportSize(theme === "classic" ? { width: 1280, height: 800 } : { width: 720, height: 900 });
	await page.goto(`${baseUrl}/index.html`);
	const favicon = page.locator('link[rel="icon"][type="image/png"]');
	const href = await favicon.getAttribute("href");
	expect(href).toContain("nimblings-128.png");
	expect((await page.request.get(new URL(href!, baseUrl).href)).headers()["content-type"]).toContain("image/png");
	await expectFullPortrait(page.locator(".workspace-brand .nimblings-logo"), 40, 128);
	await expectFullPortrait(page.locator(".agent-heading .identity-avatar"), 36);
	await page.getByRole("button", { name: "Session history", exact: true }).click();
	await expectFullPortrait(page.locator(".session-browser-title .nimblings-logo"), 48, 128);

	await page.goto(`${baseUrl}/ui?session=${encodeURIComponent(host!.sessionId)}`);
	await expectFullPortrait(page.locator(".workspace-brand .nimblings-logo"), 40, 128);
	await expectFullPortrait(page.locator('[data-tree-kind="captain"] .identity-avatar'), 30);
	await expectFullPortrait(page.locator(".tab-kind-captain .identity-avatar"), 26);
	const brandLabel = (await page.locator(".workspace-brand .session-title").boundingBox())!;
	const actions = (await page.locator(".workspace-header .panel-actions").boundingBox())!;
	expect(brandLabel.width).toBeGreaterThan(110);
	expect(actions.y).toBeGreaterThanOrEqual(brandLabel.y + brandLabel.height);
	const teammate = page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" });
	await expectFullPortrait(teammate.locator(".identity-avatar"), 30);
	const teammateLabel = (await teammate.locator(".tree-item-label").boundingBox())!;
	const modelBadge = (await teammate.locator("..").locator(".agent-model-badge").boundingBox())!;
	expect(Math.abs(teammateLabel.y + teammateLabel.height / 2 - modelBadge.y - modelBadge.height / 2)).toBeLessThanOrEqual(2);
	expect(teammateLabel.x + teammateLabel.width).toBeLessThanOrEqual(modelBadge.x);
	await teammate.click();
	await message(page, "CHECK THE TEAMMATE PORTRAIT");
	await expect.poll(() => provider.requests.length).toBe(1);
	provider.release();
	await expect(page.getByText("TEAMMATE ANSWER", { exact: true })).toBeVisible();
	await expectFullPortrait(page.locator(".tab.active .identity-avatar"), 26);

	const conversationIds: string[] = [];
	for (const ordinal of [1, 2]) {
		const treeRefresh = Promise.withResolvers<void>();
		const treeUrl = (url: URL) => url.pathname === `/sessions/${host!.sessionId}/elements/tree`;
		const holdTree = async (route: Route) => { await treeRefresh.promise; await route.continue(); };
		await page.route(treeUrl, holdTree);
		const name = `Nimbling ${ordinal}`;
		const tabs = page.getByRole("tab", { name: new RegExp(`^${name}(?: · |$)`) });
		let conversationId: string;
		try {
			const created = page.waitForResponse(response => response.request().method() === "POST" && /\/nimblings$/.test(new URL(response.url()).pathname));
			await page.getByRole("button", { name: "New Nimbling", exact: true }).click();
			const response = await created;
			expect(response.ok()).toBe(true);
			conversationId = (await response.json()).conversation_id;
			await expect(tabs).toHaveAttribute("aria-selected", "true");
			await expect(page.locator(`[data-conversation-id="${conversationId}"] .agent-message-composer textarea`)).toBeFocused();
		} finally {
			treeRefresh.resolve();
			await page.unroute(treeUrl, holdTree);
		}
		conversationIds.push(conversationId);
		const row = page.locator('.tree-title[data-tree-kind="nimbling"]').filter({ has: page.getByText(name, { exact: true }) });
		await expect(row.locator("..")).toHaveClass(/\bactive\b/);
		const tabId = await tabs.getAttribute("id");
		await page.getByRole("tab", { name: /^Captain agent/ }).click();
		await row.click();
		await expect(tabs).toHaveCount(1);
		await expect(tabs).toHaveAttribute("id", tabId!);
		await expect(tabs).toHaveAttribute("aria-selected", "true");
		await message(page, `CHECK NIMBLING PORTRAIT ${ordinal}`);
		await expect.poll(() => provider.requests.some(request => request.provenance.conversation_id === conversationId)).toBe(true);
		await expect(page.getByText("TEAMMATE ANSWER", { exact: true })).toBeVisible();
		const portrait = row.locator(".identity-avatar");
		await expectFullPortrait(portrait, 30);
		const avatarId = await portrait.getAttribute("data-avatar-id");
		expect(NIMBLING_AVATAR_IDS).toContain(avatarId);
		const tab = page.locator(".tab.active .identity-avatar");
		await expect(tab).toHaveAttribute("data-avatar-id", avatarId!);
		await expectFullPortrait(tab, 26);
	}
	expect(new Set(conversationIds).size).toBe(2);
	const firstNimbling = page.locator('.tree-title[data-tree-kind="nimbling"]').filter({ has: page.getByText("Nimbling 1", { exact: true }) });
	const secondNimbling = page.locator('.tree-title[data-tree-kind="nimbling"]').filter({ has: page.getByText("Nimbling 2", { exact: true }) });
	const otherAvatar = (await firstNimbling.locator(".identity-avatar").getAttribute("data-avatar-id"))!;
	const defaultAvatar = (await secondNimbling.locator(".identity-avatar").getAttribute("data-avatar-id"))!;
	const selectedAvatar = NIMBLING_AVATAR_IDS.find(id => id !== defaultAvatar)!;
	const picker = page.locator(".agent-avatar-picker");
	await page.locator(".conversation-header-toggle").click();
	await picker.locator("summary").click();
	await expect(picker.getByRole("group", { name: "Nimbling avatar" }).getByRole("button")).toHaveCount(16);
	await picker.getByRole("button", { name: `Portrait ${NIMBLING_AVATAR_IDS.indexOf(selectedAvatar) + 1}`, exact: true }).click();
	await expect(secondNimbling.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", selectedAvatar);
	await expect(page.locator(".tab.active .identity-avatar")).toHaveAttribute("data-avatar-id", selectedAvatar);
	await expect(firstNimbling.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", otherAvatar);
	await page.reload();
	await expect(secondNimbling.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", selectedAvatar);
	await secondNimbling.click();
	await expect(page.locator(".tab.active .identity-avatar")).toHaveAttribute("data-avatar-id", selectedAvatar);
	await page.locator(".conversation-header-toggle").click();
	await picker.locator("summary").click();
	await picker.getByRole("button", { name: "Automatic", exact: true }).click();
	await expect(secondNimbling.locator(".identity-avatar")).toHaveAttribute("data-avatar-id", defaultAvatar);
	await page.screenshot({ path: join(output, `${theme}-avatar-presentation.png`), fullPage: true });
});
for (const kind of ["captain", "teammate"] as const) test(`First message shared ${kind} Guide gates both real client commands`, async ({ page }) => {
	if (kind === "captain") { provider.holdCaptain = true; await page.locator('.tree-title[data-tree-kind="captain"]').click(); }
	await page.locator(".ordered-conversation-composer:visible,.agent-message-composer:visible").locator("textarea").fill("HOLD ORIGINAL TURN");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect.poll(() => provider.requests.length).toBe(1);
	const original = provider.requests[0]!.provenance, channel = kind === "captain" ? "captain" : "reviewer";
	const action: WebUIAction = { action_id: "shared-guide-browser", kind: "conversation.message.submit", target: { ref: { type: "turn", scope: "for_channel", channel_id: channel, turn_ordinal: 1 } }, payload: { mode: "guide", text: "  SHARED QUEUED GUIDANCE\n" }, wait_for: { kind: "none" }, timeout_ms: testTime(30000) };
	const controller = new ReplayWatchConversation(page), dispatched: AppServerRequest[] = [];
	try {
		await controller.stage(action);
		const response = await executeConversationAction({ action, session_id: host!.sessionId,
			resolve_channel: () => ({ conversation_id: original.conversation_id!, actor_id: original.actor_id! }),
			resolve_turn: () => ({ conversation_id: original.conversation_id!, turn_id: original.turn_id!, status: "running" }),
			read: async request => { const response = await fetch(host!.url + request.path, { signal: request.signal }); expect(response.ok).toBe(true); return response.json(); },
			request: request => controller.execute({ action, request, observe_dispatch: actual => { dispatched.push(actual); } }),
		});
		expect(response.status).toBe("accepted"); expect(dispatched).toHaveLength(2);
		expect(dispatched[0]!.path).toMatch(kind === "captain" ? /\/captain-turns$/ : /\/agent-messages$/); expect(dispatched[1]!.path).toMatch(/\/queue\/guide$/);
		provider.release();
		await expect.poll(() => readTurnSteersSync(host!.db, original.turn_id!).find(row => row.steer_command_id === response.command_id)?.status).toBe("applied");
		const steer = readTurnSteersSync(host!.db, original.turn_id!).find(row => row.steer_command_id === response.command_id)!;
		const enqueueId = (dispatched[0]!.body as { client_command_id: string }).client_command_id;
		const enqueue = host!.db.sqlite.prepare("SELECT command_id,status,input_item_id FROM commands WHERE client_command_id=?").get(enqueueId);
		expect(enqueue).toMatchObject({ command_id: steer.source_queue_command_id, status: "cancelled", input_item_id: steer.input_item_id });
		await expect.poll(() => provider.requests.length).toBe(2);
		expect(provider.requests.every(request => request.provenance.turn_id === original.turn_id)).toBe(true);
		expect(provider.requests[1]!.input.some(item => "text" in item && item.text?.includes("SHARED QUEUED GUIDANCE"))).toBe(true);
	} finally { provider.release(); await controller.close(); }
});

test.afterEach(async () => {
	provider?.release();
	try {
		if (host) { const previous = host; closeAllConnections(previous.listener.server); await previous.close(); expect(previous.listener.server.listening).toBe(false); host = undefined; }
	} finally {
		closeAllConnections(vite?.httpServer); await vite?.close();
		await writeFile(join(output, `resources-${test.info().testId}.json`), JSON.stringify({ pid: process.pid, workspace, listeners,
			live_provider_calls: false, product_closed: !host, vite_closed: !vite?.httpServer?.listening }));
		await rm(workspace, { recursive: true, force: true });
	}
});

test("First message shows one held Teammate notice input with three sources across reload", async ({ page }) => {
	const world = { db: host!.db, tick: () => new Date().toISOString() };
	const teammate = addTeammate(world, "reviewer"), scope = `conversation:${teammate.conversationId}`;
	expect(submitQueueManagementCommand(world.db, { command_type: "queue.hold", client_command_id: "hold_notice_batch", queue_scope: scope,
		expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq, now: world.tick() })).toMatchObject({ kind: "accepted" });
	// One synchronous source-writing phase: the host cannot scan between the three completions.
	const turn = addTurn(world, teammate, "browser_notice_batch");
	const shells = [1, 2, 3].map(id => startAsyncShell(world, turn, `browser_notice_${id}`));
	for (const shell of shells) endShell(world, shell.processRef);
	finishTurn(world, turn, teammate.conversationId);
	expect(deliverTeammateRuntimeNotices(world.db, world.tick())).toEqual([teammate.conversationId]);
	await page.reload();
	await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel.locator("[data-command-id]")).toHaveCount(1);
	await expect(panel.getByTestId("queue-notice-sources")).toHaveText("3 sources · 3 Shell commands ended");
	await expect(panel.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
	await page.locator('.tree-title[data-tree-kind="captain"]').click();
	await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
	await expect(panel.getByTestId("queue-notice-sources")).toHaveText("3 sources · 3 Shell commands ended");
	await expect(panel.locator("[data-command-id]")).toHaveCount(1);
	await page.screenshot({ path: join(output, `${theme}-teammate-notice-batch.png`), fullPage: true });
});

for (const owner of ["captain", "teammate"] as const) test(`First message shows ${owner}'s mixed Agent notice sources and opens each child`, async ({ page }) => {
	const world = { db: host!.db, tick: () => new Date().toISOString() };
	const handle = owner === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "reviewer"), scope = `conversation:${handle.conversationId}`;
	expect(submitQueueManagementCommand(world.db, { command_type: "queue.hold", client_command_id: "hold_mixed_notice", queue_scope: scope,
		expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq, now: world.tick() })).toMatchObject({ kind: "accepted" });
	// Real writers complete every source synchronously before any host delivery scan can run.
	const caller = addTurn(world, handle, "browser_mixed_caller");
	const children = [1, 2].map(id => spawnNotifyChild(world, handle, caller, `browser_mixed_${id}`));
	const shell = startAsyncShell(world, caller, "browser_mixed_shell");
	finishTurn(world, caller, handle.conversationId);
	endChild(world, children[0]!.childTurnId); endShell(world, shell.processRef); endChild(world, children[1]!.childTurnId);
	expect((owner === "captain" ? deliverCaptainRuntimeNotices : deliverTeammateRuntimeNotices)(world.db, world.tick())).toEqual([handle.conversationId]);
	const dto = await readConversationPage(host!.context, handle.conversationId);
	if (!dto || dto.status !== "ok") throw new Error(JSON.stringify(dto));
	expect(dto.queued_inputs).toHaveLength(1);
	expect(dto.queued_inputs[0]!.item.runtime_notice).toMatchObject({ kind: "runtime_notice", commands: [{ process_ref: shell.processRef }], reminders: [], agents: children.map(child => ({ agent_spawn_id: child.agentSpawnId, child_turn_id: child.childTurnId })) });
	await page.reload();
	const openOwner = async () => {
		if (owner === "captain") await page.locator('.tree-title[data-tree-kind="captain"]').click();
		else await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
	};
	await openOwner();
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel.locator("[data-command-id]")).toHaveCount(1);
	await expect(panel.getByTestId("queue-notice-sources")).toHaveText("3 sources · Shell command ended · 2 Agent results");
	await page.screenshot({ path: join(output, `${theme}-${owner}-mixed-notice-queued.png`), fullPage: true });
	await panel.getByRole("button", { name: "Release queue", exact: true }).click();
	await expect.poll(() => provider.requests.some(request => request.provenance.conversation_id === handle.conversationId)).toBe(true);
	provider.release();
	await expect(panel.locator("[data-command-id]")).toHaveCount(0);
	const card = page.locator(`article[data-runtime-notice="runtime_notice"][data-process-refs="${shell.processRef}"]`);
	await expect(card).toHaveCount(1);
	await expect(card).toContainText("Background task completed");
	for (const child of children) {
		await openOwner();
		await card.getByRole("button", { name: `Open detail for background Agent ${child.agentSpawnId}`, exact: true }).click();
		await expect(page.locator(`article[data-item-id="item_nimbling_browser_mixed_${children.indexOf(child) + 1}"]`)).toBeVisible();
	}
	await openOwner();
	await page.screenshot({ path: join(output, `${theme}-${owner}-mixed-notice-delivered.png`), fullPage: true });
});

test("Repeated Nimbling tasks have their own number and Previous task navigation", async ({ page }) => {
	await page.setViewportSize({ width: 1200, height: 800 });
	const children: ModelRequest[] = [];
	for (const number of [1, 2]) {
		await page.locator('.tree-title[data-tree-kind="captain"]').click();
		const marker = `ASSIGN NIMBLING TASK ${number}`;
		provider.nextNimblingTask = { marker, prompt: `NIMBLING HISTORY TASK ${number}`, ...(children[0] ? { actorId: children[0].provenance.actor_id } : {}) };
		await page.locator(".composer textarea").fill(marker);
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect.poll(() => provider.requests.filter(request => request.provenance.conversation_id !== "conversation_captain").length).toBe(number);
		const child = provider.requests.filter(request => request.provenance.conversation_id !== "conversation_captain")[number - 1]!;
		children.push(child); provider.release();
		await expect.poll(async () => {
			const dto = await readConversationPage(host!.context, child.provenance.conversation_id!);
			return dto?.status === "ok" ? dto.recent_turns.find(turn => turn.turn_id === child.provenance.turn_id)?.status : undefined;
		}).toBe("completed");
	}
	expect(children[1].provenance.actor_id).toBe(children[0].provenance.actor_id);
	expect(children[1].provenance.conversation_id).toBe(children[0].provenance.conversation_id);
	const dto = await readConversationPage(host!.context, children[1].provenance.conversation_id!);
	if (dto?.status !== "ok") throw new Error("Nimbling history unavailable");
	expect(dto.recent_turns.find(turn => turn.turn_id === children[1].provenance.turn_id)?.delegation).toMatchObject({ task_number: 2, previous_task_turn_id: children[0].provenance.turn_id });
	// Spawned task conversations are opened through their actual completion notice.
	await expect(page.locator(".conversation-agent-notice").getByRole("button", { name: "Open detail", exact: true })).toHaveCount(2);
	for (const number of [1, 2]) await expect(page.getByText(`Background task completed · NIMBLING HISTORY TASK ${number}`, { exact: false })).toBeVisible();
	await page.locator(".conversation-agent-notice").getByRole("button", { name: "Open detail", exact: true }).last().click();
	const second = page.locator(`[data-delegation-turn-id="${children[1].provenance.turn_id}"]`).first();
	await expect(second.getByText("Task 2 · same Nimbling", { exact: true })).toBeVisible();
	await second.scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(output, `issue-5-${theme}-1200.png`) });
	await second.getByRole("button", { name: "Previous task", exact: true }).click();
	await expect(page.getByText("Task 1", { exact: true })).toBeVisible();
	await expect(page.getByText("Task 1 · same Nimbling", { exact: true })).toHaveCount(0);
	await expect(page.locator(`[data-delegation-turn-id="${children[1].provenance.turn_id}"]`)).toHaveCount(0);
	await expect(page.locator(`[data-delegation-turn-id="${children[0].provenance.turn_id}"]`).first()).toBeVisible();
	await page.screenshot({ path: join(output, `fix6-3-${theme}-1200.png`) });
});

test("Foreground completed delegated task has no Interrupt button", async ({ page }) => {
	await page.setViewportSize({ width: 1200, height: 800 });
	const child = provider.requests.find(request => request.provenance.conversation_id !== "conversation_captain")!;
	await expect(page.getByRole("button", { name: "Interrupt", exact: true })).toBeDisabled();
	provider.release();
	await expect.poll(async () => {
		const dto = await readConversationPage(host!.context, child.provenance.conversation_id!);
		return dto?.status === "ok" ? dto.recent_turns.find(turn => turn.turn_id === child.provenance.turn_id)?.status : undefined;
	}).toBe("completed");
	await expect(page.locator(`[data-delegation-turn-id="${child.provenance.turn_id}"][data-delegation-status="completed"]`).first()).toBeVisible();
	expect(await page.getByRole("button", { name: "Interrupt", exact: true }).count()).toBe(0);
	await page.screenshot({ path: join(output, `issue-6a-${theme}-1200.png`) });
});

test("Nimbling page owner applies queued Guide in its original Turn", async ({ page }) => {
	const first = provider.requests[0]!;
	await message(page, "NIMBLING BROWSER QUEUED GUIDE");
	// A full page read shows the durable queue even while the first model request is held.
	await page.reload();
	await page.locator('.tree-title[data-tree-kind="nimbling"]').click();
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel.getByText("NIMBLING BROWSER QUEUED GUIDE", { exact: true })).toHaveCount(1);
	const receipt = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/queue/guide"));
	await panel.getByRole("button", { name: "Guide", exact: true }).click();
	const response = await receipt;
	const body = await response.json();
	expect(body, JSON.stringify(body)).toMatchObject({ status: "accepted" });
	const submitted = response.request().postDataJSON();
	expect(submitted.payload.requested_by).toEqual({ actor_id: first.provenance.actor_id, conversation_id: first.provenance.conversation_id });
	provider.release();
	await expect.poll(() => provider.requests.length).toBe(2);
	expect(provider.requests[1]!.provenance.turn_id).toBe(first.provenance.turn_id);
	expect(provider.requests[1]!.input.filter(item => item.text === "NIMBLING BROWSER QUEUED GUIDE")).toHaveLength(1);
	await expect.poll(() => readTurnSteersSync(host!.db, first.provenance.turn_id!).find(steer => steer.steer_command_id === body.command_id)?.status).toBe("applied");
	await expect(panel.getByRole("button", { name: "Guide", exact: true })).toHaveCount(0);
	const applied = readTurnSteersSync(host!.db, first.provenance.turn_id!).find(steer => steer.steer_command_id === body.command_id)!;
	await expect(page.locator(`article.message-row[data-item-id="${applied.input_item_id}"] .conversation-guide-marker`)).toHaveText("Guide");
	await expect(page.locator("article.message-row.user").filter({ hasText: "NIMBLING ORIGINAL" }).locator(".conversation-guide-marker")).toHaveCount(0);
	await page.screenshot({ path: join(output, `${theme}-nimbling-guide-applied.png`), fullPage: true });
});

test("Teammate agent-message queue converts to Guide once, retaining text across navigation", async ({ page }) => {
	await message(page, "BROWSER QUEUED GUIDE");
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel).toHaveCount(1);
	await expect(panel.getByText("BROWSER QUEUED GUIDE", { exact: true })).toHaveCount(1);
	await expect(page.getByText("BROWSER QUEUED GUIDE", { exact: true })).toHaveCount(1);
	await expect(page.getByText("Queued · BROWSER QUEUED GUIDE", { exact: true })).toHaveCount(0);
	await page.locator('.tree-title[data-tree-kind="captain"]').click();
	await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
	await expect(panel).toHaveCount(1);
	await panel.getByRole("button", { name: "Guide", exact: true }).click();
	provider.release();
	await expect.poll(() => provider.requests.length).toBe(2);
	expect(provider.requests[1]!.input.filter(item => item.text === "BROWSER QUEUED GUIDE")).toHaveLength(1);
	const applied = readTurnSteersSync(host!.db, provider.requests[0]!.provenance.turn_id!).find(steer => steer.status === "applied")!;
	const marker = page.locator(`article.message-row[data-item-id="${applied.input_item_id}"] .conversation-guide-marker`);
	await expect(marker).toHaveText("Guide");
	await expect(page.locator("article.message-row.user").filter({ hasText: "TEAMMATE ORIGINAL" }).locator(".conversation-guide-marker")).toHaveCount(0);
	await page.reload();
	await page.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: "Guide Reviewer" }).click();
	await expect(marker).toHaveText("Guide");
	await page.screenshot({ path: join(output, `${theme}-teammate-guide-applied.png`), fullPage: true });
});

test("paused Guide is disabled; a stale target refuses conversion without losing its input", async ({ page }) => {
	await message(page, "STALE BROWSER INPUT");
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel).toHaveCount(1);
	await page.getByRole("button", { name: "Pause Session", exact: true }).click();
	await expect(panel.getByRole("button", { name: "Guide", exact: true })).toBeDisabled();
	await page.getByRole("button", { name: "Continue Session", exact: true }).click();
	await expect(panel.getByRole("button", { name: "Guide", exact: true })).toBeEnabled();
	await panel.getByRole("button", { name: "Hold queue", exact: true }).click();
	await page.route("**/queue/guide", async route => {
		provider.release();
		await expect.poll(() => host!.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(provider.requests[0]!.provenance.turn_id) as { status: string }).toMatchObject({ status: "completed" });
		await route.continue();
	});
	await panel.getByRole("button", { name: "Guide", exact: true }).click();
	await expect(panel.getByText("STALE BROWSER INPUT", { exact: true })).toBeVisible();
	await expect(panel.locator(".command-error")).toBeVisible();
});

test(`Foreground Teammate defaults to Guide while Run now remains disabled (${theme})`, async ({ page }) => {
	await expect(page.locator(".agent-message-composer textarea")).toHaveAttribute(
		"placeholder",
		"Guide this delegated task · it reads this before its next step",
	);
	const sent = await message(page, "FOREGROUND GUIDE");
	expect(await sent.json()).toMatchObject({ status: "accepted", command_type: "turn.steer" });
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel).toHaveCount(1);
	await expect(panel.getByText("FOREGROUND GUIDE", { exact: true })).toBeVisible();
	await expect(panel.getByText("Waiting for the next model request", { exact: true })).toBeVisible();
	provider.release();
	await expect.poll(() => provider.requests.filter(request => request.provenance.conversation_id !== "conversation_captain").length).toBe(2);
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});

test("Run refusal Open queue reveals the real Teammate queue row", async ({ page }) => {
	await message(page, "RUN BLOCKING QUEUED INPUT");
	await page.locator('.tree-title[data-tree-kind="graph"]').first().click();
	await page.getByRole("button", { name: "Run", exact: true }).click();
	await page.getByRole("button", { name: "Open queue", exact: true }).click();
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel).toHaveCount(1);
	await expect(panel.getByText("RUN BLOCKING QUEUED INPUT", { exact: true })).toBeVisible();
	await expect(panel.locator("[data-command-id]")).toHaveCount(1);
});

test("Room transition retains one queue panel, its held input and the unsaved edit draft", async ({ page }) => {
	await message(page, "ROOM QUEUED INPUT");
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel.locator("[data-command-id]")).toHaveCount(1);
	await panel.getByRole("button", { name: "Hold queue", exact: true }).click();
	await panel.getByRole("button", { name: "Edit", exact: true }).click();
	await panel.getByPlaceholder("Edit this queued input").fill("UNSAVED ROOM EDIT");
	const originalEditor = await panel.getByPlaceholder("Edit this queued input").elementHandle();
	// Open the real InputNode gate through its public answer route; the same Teammate
	// conversation subsequently acquires a node room, without fabricating room DTOs.
	const request = host!.db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
	const answering = page.request.post(`${host!.url}/sessions/${host!.sessionId}/input-requests/${request.input_request_id}/answer`, {
		data: { client_command_id: "open-room", payload: { answer: "Proceed", requested_by: { actor_id: "actor_captain" } } },
	});
	provider.release();
	const answered = await answering;
	expect(answered.ok(), await answered.text()).toBe(true);
	await expect.poll(() => provider.requests.some(request => request.provenance.node_run_id !== undefined)).toBe(true);
	await expect(page.locator(".conversation-room-notice")).toBeVisible();
	await expect(panel).toHaveCount(1);
	await expect(panel.locator("[data-command-id]")).toHaveCount(1);
	await expect(panel.getByPlaceholder("Edit this queued input")).toHaveValue("UNSAVED ROOM EDIT");
	expect(await originalEditor!.evaluate(element => element.isConnected)).toBe(true);
	await expect(panel.getByText("Queue on hold", { exact: true })).toBeVisible();
	await page.screenshot({ path: join(output, "teammate-room-draft.png"), fullPage: true });
});

test("First message preserves the next draft when its real Teammate read arrives late", async ({ page }) => {
	const reads = await controlTeammateRead(page, "hold");
	try {
		await message(page, "FIRST TEAMMATE MESSAGE");
		await expect.poll(reads.observed).toBeGreaterThan(0);
		const firstBox = page.getByRole("textbox", { name: "Message Guide Reviewer", exact: true });
		await expect(firstBox).toBeEnabled();
		await firstBox.fill("UNSENT SECOND TEAMMATE MESSAGE");
		await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
		reads.release();
		const ordinaryBox = page.getByRole("textbox", { name: "Message this Agent", exact: true });
		await expect(ordinaryBox).toBeVisible();
		await expect(ordinaryBox).toHaveValue("UNSENT SECOND TEAMMATE MESSAGE");
		await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
		const sent = await message(page);
		expect(sent.request().postDataJSON().payload).toMatchObject({
			input_content: { parts: [{ type: "text", text: "UNSENT SECOND TEAMMATE MESSAGE" }] },
			command_result: true,
		});
		await expect(ordinaryBox).toHaveValue("");
		await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
	} finally {
		reads.release();
		await drainRoutes(page);
	}
});

test("First message leaves the composer usable when the Teammate refresh fails", async ({ page }) => {
	const reads = await controlTeammateRead(page, "abort");
	try {
		await message(page, "FIRST MESSAGE BEFORE FAILED REFRESH");
		await expect.poll(reads.observed).toBeGreaterThan(0);
		const firstBox = page.getByRole("textbox", { name: "Message Guide Reviewer", exact: true });
		await expect(firstBox).toBeEnabled();
		await firstBox.fill("SECOND MESSAGE AFTER FAILED REFRESH");
		await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
		const sent = await message(page);
		expect(sent.request().postDataJSON().payload).toEqual({ message: "SECOND MESSAGE AFTER FAILED REFRESH" });
		await expect(firstBox).toBeEnabled();
		await expect(firstBox).toHaveValue("");
		await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
	} finally {
		reads.release();
		await drainRoutes(page);
	}
});

test("First message is not copied as a second draft when its Teammate read precedes the send receipt", async ({ page }) => {
	const gate = Promise.withResolvers<void>();
	let holding = true;
	let receipt: Promise<Response> | undefined;
	await page.route("**/agent-messages", async route => {
		const response = await route.fetch();
		if (holding) await gate.promise;
		await route.fulfill({ response });
	});
	try {
		await page.getByRole("textbox", { name: "Message Guide Reviewer", exact: true }).fill("FIRST MESSAGE WITH LATE RECEIPT");
		receipt = message(page);
		const ordinaryBox = page.getByRole("textbox", { name: "Message this Agent", exact: true });
		await expect(ordinaryBox).toBeVisible();
		await expect(ordinaryBox).toHaveValue("");
		await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
		holding = false; gate.resolve();
		const sent = await receipt;
		expect(sent.request().postDataJSON().payload).toEqual({ message: "FIRST MESSAGE WITH LATE RECEIPT" });
		await expect(ordinaryBox).toBeEnabled();
		await ordinaryBox.fill("NEW DRAFT AFTER FIRST RECEIPT");
		await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
		await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
	} finally {
		holding = false; gate.resolve();
		await receipt;
		await drainRoutes(page);
	}
});

async function dropPngOnPage(page: Page, allowed = true) {
	const bytes = Array.from(ORDERED_INPUT_PNG);
	await page.evaluate((pngBytes) => {
		const target = document.querySelector(".conversation-history-viewport") ?? document.body;
		const dt = new DataTransfer();
		dt.items.add(new File([new Uint8Array(pngBytes)], "shot.png", { type: "image/png" }));
		target.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
		target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
	}, bytes);
	await expect(page.locator(".page-image-drop-overlay")).toHaveCount(allowed ? 1 : 0);
	await page.evaluate((pngBytes) => {
		const target = document.querySelector(".conversation-history-viewport") ?? document.body;
		const dt = new DataTransfer();
		dt.items.add(new File([new Uint8Array(pngBytes)], "shot.png", { type: "image/png" }));
		target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
	}, bytes);
	await expect(page.locator(".page-image-drop-overlay")).toHaveCount(0);
	await expect(page.locator(".ordered-input-editor img")).toHaveCount(allowed ? 1 : 0);
}

test(`Unified Teammate composer queues above input without flicker, shows Pause notice, and accepts whole-page image drop (${theme})`, async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", error => pageErrors.push(error.message));
	const box = page.locator(".ordered-conversation-composer textarea");
	await expect(box).toHaveAttribute("placeholder", "Message this Agent · queued while working");
	await box.fill("RAPID QUEUE ONE");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(box).toHaveValue("");
	await box.fill("RAPID QUEUE TWO");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(box).toHaveValue("");
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel.getByText("RAPID QUEUE ONE", { exact: true })).toBeVisible();
	await expect(panel.getByText("RAPID QUEUE TWO", { exact: true })).toBeVisible();
	await expect(page.locator(".message-row.user").filter({ hasText: "RAPID QUEUE ONE" })).toHaveCount(0);
	await expect(page.locator(".message-row.user").filter({ hasText: "RAPID QUEUE TWO" })).toHaveCount(0);
	const queueRect = await panel.boundingBox();
	const composerRect = await page.locator(".ordered-conversation-composer").boundingBox();
	expect(queueRect).not.toBeNull();
	expect(composerRect).not.toBeNull();
	expect(queueRect!.y + queueRect!.height).toBeLessThanOrEqual(composerRect!.y + 4);
	await page.getByRole("button", { name: "Pause Session", exact: true }).click();
	await expect(page.locator(".conversation-page").getByText(/Session (pausing|paused)/)).toBeVisible();
	await dropPngOnPage(page);
	expect(pageErrors).toEqual([]);
});

test(`Nimbling unified composer queues above input without flicker, shows Pause notice, and ignores whole-page image drop (${theme})`, async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", error => pageErrors.push(error.message));
	const sent = await message(page, "NIMBLING QUEUED UNIFIED");
	expect(await sent.json()).toMatchObject({ status: "accepted", command_type: "ainode.send_message" });
	const panel = page.locator(".conversation-queue-panel");
	await expect(panel.getByText("NIMBLING QUEUED UNIFIED", { exact: true })).toBeVisible();
	await expect(page.locator(".message-row.user").filter({ hasText: "NIMBLING QUEUED UNIFIED" })).toHaveCount(0);
	await expect(page.locator(".agent-pending-messages").filter({ hasText: "NIMBLING QUEUED UNIFIED" })).toHaveCount(0);
	const queueRect = await panel.boundingBox();
	const composerRect = await page.locator(".ordered-conversation-composer").boundingBox();
	expect(queueRect).not.toBeNull();
	expect(composerRect).not.toBeNull();
	expect(queueRect!.y + queueRect!.height).toBeLessThanOrEqual(composerRect!.y + 4);
	await page.getByRole("button", { name: "Pause Session", exact: true }).click();
	await expect(page.locator(".conversation-page").getByText(/Session (pausing|paused)/)).toBeVisible();
	await expect(page.getByTestId("session-file-input")).toHaveCount(0);
	await expect(page.getByLabel("Upload to project")).toHaveCount(0);
	const uploads: string[] = [];
	page.on("request", request => {
		if (/\/(input-images|input-uploads|explorer\/uploads)(?:\/|$)/.test(request.url())) uploads.push(request.url());
	});
	await dropPngOnPage(page, false);
	const editor = page.locator(".ordered-conversation-composer textarea").first();
	const textAllowed = await editor.evaluate(target => {
		const files = new DataTransfer();
		files.items.add(new File(["note"], "note.txt", { type: "text/plain" }));
		files.items.add(new File(["image"], "shot.png", { type: "image/png" }));
		target.dispatchEvent(new DragEvent("drop", { dataTransfer: files, bubbles: true, cancelable: true }));
		target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: files, bubbles: true, cancelable: true }));
		const text = new DataTransfer();
		text.setData("text/plain", "hello");
		return target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: text, bubbles: true, cancelable: true }));
	});
	expect(textAllowed).toBe(true);
	await expect(page.locator(".ordered-conversation-composer .attachment-card, .ordered-conversation-composer .ordered-input-image")).toHaveCount(0);
	expect(uploads).toEqual([]);
	expect(pageErrors).toEqual([]);
});
});
