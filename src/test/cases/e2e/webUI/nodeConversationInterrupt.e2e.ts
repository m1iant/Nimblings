import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { ViteDevServer } from "vite";
import { startNimblingsServer, type StartedNimblingsServer } from "../../../../server";
import { compileGraph } from "../../../../graph";
import type { AdapterStreamInput, ModelRequest, ModelStreamEvent } from "../../../../model";
import { createGraphWithSnapshot, readConversationRoomSync, submitCommand } from "../../../../storage";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { graphPayloadFixture, graphSnapshotDocument } from "../../../support/builders/graphSnapshotDocument";
import { testTime } from "../../../support/common/testTime";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

const output = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? `artifacts/test-runs/node-interrupt-${process.pid}`);
let workspace: string, host: StartedNimblingsServer | undefined, vite: ViteDevServer | undefined, relay: Server | undefined, baseUrl: string;
let releaseCleanup: () => void, failCleanup = false, provider: NodeProvider;
const listeners: string[] = [];

class NodeProvider extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(waitingReply = false) { super({ id: "node-interrupt-browser", scripts: [
		{ script_id: "reply", match: { contains_text: "NEW USER DIRECTION" }, events: [{ kind: "tool_call_completed", tool_call: {
			tool_call_id: "finish", tool_id: "tool:ai_node.complete", arguments_json: { text: "DONE" },
		} }] },
		{ script_id: "initial", match: { contains_text: "ORIGINAL TASK FRAME" }, events: waitingReply ? [{ kind: "text_delta", text: "Which direction should I take?" }] : [{ kind: "tool_call_completed", tool_call: {
			tool_call_id: "command", tool_id: "tool:shell.exec", arguments_json: { command: "echo ready > entered; while :; do sleep 0.02; done" },
		} }] },
	] }); }
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield* super.stream(input);
	}
	get nodeRequests() { return this.requests.filter(request => request.provenance?.node_run_id); }
}
async function openHost(sessionId?: string) {
	host = await startNimblingsServer({ workspaceRoot: workspace, ...(sessionId ? { sessionId } : {}),
		globalConfigPath: join(workspace, "global.json"), skillUserHome: join(workspace, "home"),
		host: "127.0.0.1", port: 0, liveProviderCalls: false, generateSessionTitles: false,
		modelAdapters: [provider], model: { provider_id: provider.id, model_id: "scripted" },
	});
	listeners.push(host.url);
}
async function stopHost() {
	const previous = host!;
	closeAllConnections(previous.listener.server);
	await previous.close();
	expect(previous.listener.server.listening).toBe(false);
	host = undefined;
}
async function openNode(page: Page) {
	const title = page.locator('.tree-title[data-tree-kind="graph"]');
	await title.first().click();
	await Promise.all([
		page.waitForResponse(async response => {
			const provenance = provider.nodeRequests[0]?.provenance;
			if (response.request().method() !== "GET" || !response.ok() || !provenance?.flow_run_id || !provenance.node_run_id ||
				new URL(response.url()).pathname !== `/sessions/${encodeURIComponent(host!.sessionId)}/flow-runs/${encodeURIComponent(provenance.flow_run_id)}`) return false;
			const flowRun = await response.json() as import("../../../../server").FlowRunPageDTO;
			return flowRun.status === "ok" && flowRun.flow_run_id === provenance.flow_run_id &&
				flowRun.nodes.some(node => node.graph_node_id === "worker" && node.node_run_id === provenance.node_run_id);
		}, { timeout: testTime(5000) }),
		(async () => {
			await page.getByRole("button", { name: "Run", exact: true }).click();
			if (test.info().title.includes("waiting_reply")) {
				await expect.poll(() => {
					const id = provider.nodeRequests[0]?.provenance?.conversation_id;
					return id ? readConversationRoomSync(host!.db, id).kind : undefined;
				}).toBe("waiting_reply");
			} else await expect.poll(() => existsSync(join(workspace, "entered"))).toBe(true);
		})(),
	]);
	const worker = page.locator('.react-flow__node[data-id="worker"]');
	await expect(worker.locator(".graph-node")).toHaveClass(/(?:^|\s)current(?:\s|$)/);
	await worker.dblclick({ timeout: testTime(5000) });
	await expect(page.getByRole("tabpanel").locator(".conversation-room-notice")).toContainText(test.info().title.includes("waiting_reply") ? "Waiting" : "Working");
}
test.beforeEach(async ({ page }) => {
	workspace = await mkdtemp(join(tmpdir(), "nimblings-node-interrupt-browser-"));
	await mkdir(output, { recursive: true });
	provider = new NodeProvider(test.info().title.includes("waiting_reply")); failCleanup = false; listeners.length = 0;
	await openHost();
	const teammate = await host!.context.teammateRegistry!.create({ projectRoot: workspace, id: "reviewer", name: "Reviewer", description: "Review", prompt: "Review the task" }, { projectRoot: workspace });
	const named = test.info().title.startsWith("Teammate");
	const draft = createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: teammate.id }] : [] } }).start("start")
		.aiNode("worker", { label: "Worker", context_mode: "fresh", initial_prompt: "ORIGINAL TASK FRAME", ...(named ? { teammate_ref: { teammateId: teammate.id } } : {}) })
		.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
	const compiled = await compileGraph({ draft, actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true }, projectRoot: workspace }, {
		teammateResolver: { resolveTeammateRef: async ref => ({ ok: true, ref: { teammateId: ref.teammateId, definitionHash: teammate.definitionHash, displayName: teammate.name } }) },
	});
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
	createGraphWithSnapshot(host!.db, { graph_id: "graph_node_interrupt", graph_snapshot_id: "version_node_interrupt",
		graph_json: graphSnapshotDocument(graphPayloadFixture({
			contract: compiled.compiled.contract, nodes: compiled.compiled.nodes, edges: compiled.compiled.edges }), { name: "Node Interrupt acceptance" }) });
	const gate = new Promise<void>(resolveGate => { releaseCleanup = resolveGate; });
	const service = host!.context.toolInvocationService!;
	const settle = service.waitForInvocationsToSettle!.bind(service);
	service.waitForInvocationsToSettle = async input => {
		await gate;
		if (failCleanup) throw new Error("test-owned foreground cleanup failure");
		return settle(input);
	};
	// A real streaming relay keeps the browser origin stable while each product
	// host is reopened on port 0. Every request still reaches the actual product.
	relay = createServer((request, response) => {
		if (!host) { response.writeHead(503).end(); return; }
		const upstream = httpRequest(new URL(request.url ?? "/", host.url), { method: request.method, headers: request.headers }, result => {
			response.writeHead(result.statusCode ?? 502, result.headers); result.pipe(response);
		});
		upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
		response.on("close", () => upstream.destroy()); request.pipe(upstream);
	});
	await new Promise<void>(resolveListen => relay!.listen(0, "127.0.0.1", resolveListen));
	const address = relay.address(); if (!address || typeof address === "string") throw new Error("Relay did not bind");
	listeners.push(`http://127.0.0.1:${address.port}`);
	const proxy = await startViteProxy(`http://127.0.0.1:${address.port}`, "workspace");
	vite = proxy.server; baseUrl = proxy.baseUrl; listeners.push(baseUrl);
	await page.addInitScript(() => window.addEventListener("error", event => {
		if (event.message.startsWith("ResizeObserver loop")) { event.preventDefault(); event.stopImmediatePropagation(); }
	}, true));
	await page.goto(`${baseUrl}/ui?session=${encodeURIComponent(host!.sessionId)}`);
});
test.afterEach(async () => {
	releaseCleanup?.();
	try { if (host) await stopHost(); }
	finally {
		closeAllConnections(vite?.httpServer); await vite?.close();
		if (relay) { closeAllConnections(relay); await new Promise<void>(resolveClose => relay!.close(() => resolveClose())); }
		await writeFile(join(output, `resources-${test.info().testId}.json`), JSON.stringify({ pid: process.pid, workspace, listeners,
			live_provider_calls: false, product_closed: !host, vite_closed: !vite?.httpServer?.listening, relay_closed: !relay?.listening }));
		await rm(workspace, { recursive: true, force: true });
	}
});

for (const theme of ["classic", "notebook"] as const) {
	test(`Teammate ${theme} working: Interrupt control starts the next node Turn`, async ({ page }) => {
		await page.evaluate(value => localStorage.setItem("nimblings:theme", value), theme);
		await page.reload(); await openNode(page);
		await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Reviewer" }).first().click();
		const panel = page.locator(".teammate-conversation-page"), first = provider.nodeRequests[0]!.provenance!;
		await panel.locator("textarea").first().fill("NEW USER DIRECTION");
		await panel.getByRole("button", { name: "Interrupt", exact: true }).click(); releaseCleanup();
		await expect.poll(() => readConversationRoomSync(host!.db, first.conversation_id!).kind).toBe("waiting_reply");
		await expect(panel.locator(".conversation-room-notice")).toContainText("Interrupted · waiting for your reply");
		await panel.getByRole("button", { name: "Send", exact: true }).click();
		await expect.poll(() => provider.nodeRequests.length, { timeout: testTime(10_000) }).toBe(2);
		expect(provider.nodeRequests[1]!.provenance).toMatchObject({ node_run_id: first.node_run_id, conversation_id: first.conversation_id });
		expect(JSON.stringify(provider.nodeRequests[1]!.input)).toContain("NEW USER DIRECTION");
	});
}

for (const theme of ["classic", "notebook"] as const) for (const state of ["working", "waiting_reply"] as const) {
	test(`Teammate ${theme} ${state}: Run now uses the displayed node target`, async ({ page }) => {
		await page.evaluate(value => localStorage.setItem("nimblings:theme", value), theme);
		await page.reload(); await openNode(page);
		await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Reviewer" }).first().click();
		const first = provider.nodeRequests[0]!.provenance!;
		// Submit an ordinary input through the public writer without waking automatic delivery.
		const submitted = submitCommand(host!.db, { command_type: "ainode.send_message", client_command_id: "node-browser-followup",
			conversation_id: first.conversation_id!, input: { text: "NEW USER DIRECTION" } });
		if (submitted.kind !== "accepted") throw new Error(JSON.stringify(submitted));
		await page.reload();
		await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Reviewer" }).first().click();
		const panel = page.locator(".teammate-conversation-page"), runNow = panel.getByRole("button", { name: "Run now", exact: true });
		await expect(runNow).toBeVisible(); await expect(runNow).toBeEnabled();
		await page.screenshot({ path: join(output, `${theme}-${state}-run-now.png`) });
		const response = page.waitForResponse(value => value.request().method() === "POST" && value.url().endsWith("/queue/run-now"), { timeout: testTime(5_000) });
		releaseCleanup(); await runNow.click();
		const written = await response, body = await written.json();
		expect(written.status(), JSON.stringify(body)).toBe(200); expect(body.status).not.toBe("failed");
		expect(written.request().postDataJSON().payload).toMatchObject({ target_command_id: submitted.command.command_id,
			expected_turn_id: state === "working" ? first.turn_id : null, expected_node_run_id: first.node_run_id });
		await expect.poll(() => provider.nodeRequests.some(request => request.input.some(item => item.text?.includes("NEW USER DIRECTION"))), { timeout: testTime(10_000) }).toBe(true);
	});
}

for (const reopenAt of ["prepared", "pending"] as const) {
	test(`typed node draft, refresh and private-host reopen at ${reopenAt}`, async ({ page }) => {
		await openNode(page);
		const editor = page.getByRole("tabpanel").locator("textarea").first();
		await editor.pressSequentially("NEW USER DIRECTION");
		await page.getByRole("tabpanel").getByRole("button", { name: "Interrupt", exact: true }).click();
		await expect(page.getByRole("tabpanel").locator(".conversation-room-notice")).toContainText("Interrupting…");
		await expect(editor).toHaveValue("NEW USER DIRECTION");
		await expect(page.getByRole("tabpanel").getByRole("button", { name: "Send", exact: true })).toBeDisabled();
		await page.reload();
		await page.locator('.tree-title[data-tree-kind="captain"]').click();
		await page.getByRole("region", { name: "AINodes needing attention" }).getByRole("button", { name: "Open conversation", exact: true }).click();
		await expect(page.getByRole("tabpanel").locator(".conversation-room-notice")).toContainText("Interrupting…");
		await expect(editor).toHaveValue("NEW USER DIRECTION");
		if (reopenAt === "prepared") {
			releaseCleanup();
			await expect.poll(() => readConversationRoomSync(host!.db, provider.requests[0]!.provenance!.conversation_id!).kind).toBe("waiting_reply");
			await expect(page.getByRole("tabpanel").locator(".conversation-room-notice")).toContainText("Interrupted · waiting for your reply");
		}
		const sessionId = host!.sessionId, calls = provider.nodeRequests.length;
		await stopHost(); releaseCleanup(); await openHost(sessionId);
		await page.reload();
		await page.locator('.tree-title[data-tree-kind="captain"]').click();
		if (reopenAt === "pending") await expect(page.getByRole("region", { name: "AINodes needing attention" })).toContainText("Cleanup unconfirmed after restart");
		await page.locator(".tab.tab-kind-graph").click();
		await expect(page.locator(".graph-runtime-strip").getByRole("button", { name: "Continue", exact: true })).toBeVisible();
		await page.locator(".graph-runtime-strip").getByRole("button", { name: "Continue", exact: true }).click();
		await page.locator('.react-flow__node[data-id="worker"]').dblclick({ timeout: testTime(5000) });
		await expect(page.getByRole("tabpanel").locator(".conversation-room-notice")).toContainText("Interrupted · waiting for your reply");
		expect(provider.nodeRequests).toHaveLength(calls);
		await expect(editor).toHaveValue("NEW USER DIRECTION");
		await page.screenshot({ path: join(output, `${reopenAt}.png`) });
		await page.getByRole("tabpanel").getByRole("button", { name: "Send", exact: true }).click();
		await expect.poll(() => provider.nodeRequests.length, { timeout: testTime(10_000) }).toBe(calls + 1);
		expect(JSON.stringify(provider.nodeRequests.at(-1)!.input)).toContain("NEW USER DIRECTION");
		expect(provider.nodeRequests.at(-1)!.provenance?.node_run_id).toBe(provider.nodeRequests[0]!.provenance?.node_run_id);
	});
}

test("Teammate page retains a typed draft through real cleanup failure and Retry", async ({ page }) => {
	await openNode(page);
	await page.locator('.tree-title[data-tree-kind="teammate"]', { hasText: "Reviewer" }).first().click();
	const panel = page.locator(".teammate-conversation-page");
	const editor = panel.locator("textarea").first();
	await editor.pressSequentially("NEW USER DIRECTION");
	failCleanup = true;
	await panel.getByRole("button", { name: "Interrupt", exact: true }).click();
	releaseCleanup();
	await expect(panel.locator(".conversation-room-notice")).toContainText("Interrupt could not finish");
	await expect(editor).toHaveValue("NEW USER DIRECTION");
	await page.reload();
	await page.locator('.tree-title[data-tree-kind="captain"]').click();
	await page.getByRole("region", { name: "AINodes needing attention" }).getByRole("button", { name: "Open conversation", exact: true }).click();
	await expect(panel.locator(".conversation-room-notice")).toContainText("Interrupt could not finish");
	await expect(editor).toHaveValue("NEW USER DIRECTION");
	failCleanup = false;
	await panel.getByRole("button", { name: "Retry Interrupt", exact: true }).click();
	await expect(panel.locator(".conversation-room-notice")).toContainText("Interrupted · waiting for your reply");
	await expect(editor).toHaveValue("NEW USER DIRECTION");
	await page.locator('.tree-title[data-tree-kind="captain"]').click();
	await expect(page.getByText("1 AINode needs attention", { exact: true })).toBeVisible();
});
