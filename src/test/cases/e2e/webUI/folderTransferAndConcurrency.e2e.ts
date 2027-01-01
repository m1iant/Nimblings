import { testTime } from "../../../support/common/testTime";
import { storeZipContents } from "../../../support/common/storeZipContents";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, type Page } from "@playwright/test";
import { startNimblingsWebDevServer, type StartedNimblingsWebServer } from "../../../../launcher/productDevServer";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { test } from "../../../support/e2e/browserTest";

const PROVIDER_ID = "fake-workspace-files";
const MODEL_ID = "deterministic";
let workspaceRoot = "";
let fixtureDir = "";
let appServer: StartedNimblingsWorkspaceServer | undefined;
let webServer: StartedNimblingsWebServer | undefined;
let baseUrl = "";

test.beforeAll(async () => {
	workspaceRoot = await mkdtemp(join(tmpdir(), "nimblings-files-e2e-ws-"));
	fixtureDir = await mkdtemp(join(tmpdir(), "nimblings-files-e2e-fixtures-"));
	const adapter = new FakeProviderAdapter({
		id: PROVIDER_ID,
		scripts: [{ script_id: "reply", events: [{ kind: "text_delta", text: "Folders received." }] }],
	});
	appServer = await startNimblingsWorkspaceServer({
		workspaceRoot,
		globalConfigPath: join(workspaceRoot, "global.json"),
		skillUserHome: join(workspaceRoot, "home"),
		trashDir: join(fixtureDir, "Trash"),
		host: "127.0.0.1",
		port: 0,
		liveProviderCalls: false,
		modelAdapters: [adapter],
		model: { provider_id: PROVIDER_ID, model_id: MODEL_ID },
		graphGeneratorModel: { provider_id: PROVIDER_ID, model_id: MODEL_ID },
	});
	webServer = await startNimblingsWebDevServer({
		sourceRoot: process.cwd(),
		liveUpdates: false,
		host: "127.0.0.1",
		port: 0,
		appServerUrl: appServer.url,
		cacheDir: join(await realpath(fixtureDir), "vite-cache"),
	});
	const address = webServer.httpServer?.address() as AddressInfo | null;
	if (!address || typeof address === "string") throw new Error("Web server failed to bind.");
	appServer.addTrustedHost(`127.0.0.1:${address.port}`);
	appServer.addTrustedHost(`localhost:${address.port}`);
	baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
	await Promise.allSettled([webServer?.close(), appServer?.close()]);
	if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
	if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
});

async function fixture(name: string) {
	const folder = join(fixtureDir, name);
	await mkdir(join(folder, "nested"), { recursive: true });
	await writeFile(join(folder, "nested", "café😀.txt"), name);
	return folder;
}

async function download(page: Page, click: () => Promise<void>) {
	const [file] = await Promise.all([page.waitForEvent("download"), click()]);
	return storeZipContents(await readFile(await file.path()));
}

async function selectFolder(tab: Page, target: ReturnType<Page["locator"]>, folder: string) {
	await tab.bringToFront();
	await target.setInputFiles(folder);
}

test("Explorer and chat transfer folders concurrently, download ZIPs and isolate agent tabs", async ({
	page,
	context,
	request,
}) => {
	test.setTimeout(testTime(120000));
	const errors: string[] = [];
	context.on("page", (tab) => tab.on("pageerror", (err) => errors.push(err.message)));
	page.on("pageerror", (err) => errors.push(err.message));
	for (const name of ["Alpha", "Beta"]) {
		const created = await request.post(appServer!.url + "/workspace/teammates", {
			data: {
				client_command_id: "create-" + name,
				teammate: { name, description: "Check files", prompt: "Review uploaded files." },
			},
		});
		expect(created.ok()).toBe(true);
	}
	const explorer = await context.newPage();
	await explorer.goto(baseUrl + "/ui?files=1");
	await page.goto(baseUrl + "/ui");
	await page.getByRole("button", { name: "New conversation" }).first().click();
	const composer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
	await expect(composer).toBeVisible();
	const hold = Promise.withResolvers<void>(),
		started = Promise.withResolvers<void>();
	let heldPatch = false;
	await explorer.route("**/workspace/explorer/uploads/*", async (route) => {
		if (!heldPatch && route.request().method() === "PATCH") {
			heldPatch = true;
			started.resolve();
			await hold.promise;
		}
		await route.continue();
	});
	const pick = (tab: Page) => tab.locator(".files-tools input[webkitdirectory]");
	await selectFolder(explorer, pick(explorer), await fixture("tree"));
	try {
		await started.promise;
		await selectFolder(page, page.getByLabel("Attach folder", { exact: true }), await fixture("bundle"));
		await expect(page.getByTestId("file-card")).toContainText("bundle.zip");
		await expect(page.locator("progress[aria-label='File upload']")).toHaveCount(0);
	} finally {
		hold.resolve();
	}
	await explorer.bringToFront();
	const tree = explorer.locator('button.files-row-dir[data-folder="tree"]');
	await expect(tree).toBeVisible();
	await tree.click({ button: "right" });
	const files = await download(explorer, () => explorer.getByRole("menuitem", { name: "Download as ZIP" }).click());
	expect(files.get("tree/nested/café😀.txt")?.toString()).toBe("tree");
	await page.bringToFront();
	await page.getByRole("button", { name: "Upload to project" }).click();
	await selectFolder(page, page.getByLabel("Choose project folder"), await fixture("project"));
	await expect(page.getByRole("group", { name: "Ordered message input" }).locator("textarea").last()).toHaveValue(/project/);
	expect(await readFile(join(workspaceRoot, "project/nested/café😀.txt"), "utf8")).toBe("project");
	await page
		.getByTestId("session-file-input")
		.setInputFiles({ name: "extra.txt", mimeType: "text/plain", buffer: Buffer.from("extra") });
	await expect(page.getByTestId("file-card")).toHaveCount(2);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	const all = page.getByRole("link", { name: "Download all (.zip)" }).first();
	await expect(all).toBeVisible({ timeout: testTime(30000) });
	const bundle = await download(page, () => page.locator('a[download="bundle.zip"]').first().click());
	expect(bundle.get("bundle/nested/café😀.txt")?.toString()).toBe("bundle");
	const zip = await download(page, () => all.click());
	expect(zip.get("extra.txt")?.toString()).toBe("extra");
	expect(storeZipContents(zip.get("bundle.zip")!).get("bundle/nested/café😀.txt")?.toString()).toBe("bundle");
	await expect(page).toHaveURL(/session=/);
	const second = await context.newPage();
	await second.goto(baseUrl + "/ui?files=1");
	const duplicate = await fixture("duplicate");
	const dupHold = Promise.withResolvers<void>(),
		dupStarted = Promise.withResolvers<void>();
	let heldComplete = false;
	await explorer.route("**/workspace/explorer/uploads/*/complete", async (route) => {
		if (!heldComplete) {
			heldComplete = true;
			dupStarted.resolve();
			await dupHold.promise;
		}
		await route.continue();
	});
	try {
		await selectFolder(explorer, pick(explorer), duplicate);
		await dupStarted.promise;
		await selectFolder(second, pick(second), duplicate);
	} finally {
		dupHold.resolve();
	}
	const winner = await Promise.race(
		[second, explorer].map(async (tab) => {
			await tab.getByRole("button", { name: "Auto-rename" }).waitFor();
			return tab;
		}),
	);
	await winner.bringToFront();
	await winner.getByRole("button", { name: "Auto-rename" }).click();
	await expect
		.poll(() => readFile(join(workspaceRoot, "duplicate (1)/nested/café😀.txt"), "utf8").catch(() => ""))
		.toBe("duplicate");
	const url = page.url();
	const teammateTabs: Array<{ name: string; tab: Page; folder: string }> = [
		{ name: "Alpha", tab: explorer, folder: await fixture("Alpha") },
		{ name: "Beta", tab: second, folder: await fixture("Beta") },
	];
	await Promise.all(
		teammateTabs.map(async ({ name, tab }) => {
			await tab.goto(url);
			await tab.locator('.tree-title[data-tree-kind="teammate"]').filter({ hasText: name }).click();
			await expect(tab.getByRole("textbox", { name: "Message " + name, exact: true })).toBeVisible();
		}),
	);
	for (const { tab, folder } of teammateTabs) {
		await selectFolder(tab, tab.getByLabel("Attach folder", { exact: true }), folder);
	}
	await Promise.all(
		teammateTabs.map(async ({ name, tab }) => {
			await expect(tab.getByTestId("file-card")).toContainText(name + ".zip");
			await expect(tab.locator("progress[aria-label='File upload']")).toHaveCount(0);
			await expect(tab.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
			await expect(tab.locator(".ordered-input-error")).toHaveCount(0);
		}),
	);
	await page.bringToFront();
	await page.getByRole("button", { name: "New Nimbling", exact: true }).click();
	const nimbling = page.locator(".agent-message-composer:visible");
	await expect(nimbling.locator("textarea")).toBeVisible();
	await expect(
		nimbling.locator('input[type="file"], [aria-label="Upload to project"], [aria-label="Attach folder"]'),
	).toHaveCount(0);
	const uploads: string[] = [];
	page.on("request", (req) => {
		if (/\/input-(uploads|images)|explorer\/uploads/.test(req.url())) uploads.push(req.url());
	});
	await nimbling.locator("textarea").evaluate((node) => {
		const dataTransfer = new DataTransfer();
		dataTransfer.items.add(new File(["x"], "blocked.txt", { type: "text/plain" }));
		node.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
	});
	await expect(nimbling.getByTestId("file-card")).toHaveCount(0);
	expect(uploads).toEqual([]);
	expect(errors).toEqual([]);
});
