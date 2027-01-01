import { testTime } from "../../../support/common/testTime";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, type Page } from "@playwright/test";
import { startNimblingsWebDevServer, type StartedNimblingsWebServer } from "../../../../launcher/productDevServer";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { test } from "../../../support/e2e/browserTest";

const PROVIDER_ID = "fake-workspace-files";
const MODEL_ID = "deterministic";
const SCREENSHOT_DIR = resolve(process.cwd(), "artifacts/test-runs/workspace-files-e2e/screenshots");

let workspaceRoot = "";
let fixtureDir = "";
let appServer: StartedNimblingsWorkspaceServer | undefined;
let webServer: StartedNimblingsWebServer | undefined;
let baseUrl = "";

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function makeBinaryFixture(sizeBytes: number, seed: number): Buffer {
	const buf = Buffer.allocUnsafe(sizeBytes);
	for (let i = 0; i < sizeBytes; i++) {
		buf[i] = (i * 31 + seed) & 0xff;
	}
	return buf;
}

function attachDiagnostics(page: Page, allowStatuses: number[] = []) {
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(`pageerror: ${error.message}`));
	page.on("console", msg => {
		const text = msg.text();
		if (msg.type() !== "error" || text.includes("ResizeObserver")) return;
		if (allowStatuses.some(status => text.includes(`status of ${status}`))) return;
		errors.push(`console.error: ${text}`);
	});
	return errors;
}

test.beforeAll(async () => {
	workspaceRoot = await mkdtemp(join(tmpdir(), "nimblings-files-e2e-ws-"));
	fixtureDir = await mkdtemp(join(tmpdir(), "nimblings-files-e2e-fixtures-"));
	await mkdir(SCREENSHOT_DIR, { recursive: true });
	await mkdir(join(workspaceRoot, "src"), { recursive: true });
	await mkdir(join(workspaceRoot, "docs"), { recursive: true });
	await mkdir(join(workspaceRoot, ".nimblings"), { recursive: true });

	await writeFile(join(workspaceRoot, "Makefile"), "all:\n\t@echo building nimblings\n");
	await writeFile(join(workspaceRoot, "src", "app.ts"), "export function greet(name: string): string {\n\treturn 'Hello, ' + name + '!';\n}\n");
	await writeFile(join(workspaceRoot, "docs", "README.md"), "# Explorer Docs\n\nWorkspace **file browser** verification.\n");
	await writeFile(join(workspaceRoot, ".env"), "SECRET_TOKEN=local-dev-only\n");
	await writeFile(join(workspaceRoot, ".nimblings", "notes.json"), JSON.stringify({ note: "visible-in-explorer" }, null, 2));
	await writeFile(join(workspaceRoot, "conflict.txt"), "original-v1");
	await symlink(join(workspaceRoot, "docs", "README.md"), join(workspaceRoot, "link-to-readme"));

	const adapter = new FakeProviderAdapter({
		id: PROVIDER_ID,
		scripts: [
			{
				script_id: "chat_during_upload",
				match: { contains_text: "Reply during upload" },
				events: [{ kind: "text_delta", text: "Chat replied before the upload resumed." }],
			},
			{
				script_id: "chat_tab_second",
				match: { contains_text: "Still responsive alongside Files" },
				events: [{ kind: "text_delta", text: "Yes, dual tabs work smoothly." }],
			},
			{
				script_id: "chat_tab_first",
				match: { contains_text: "Hello from Chat tab" },
				events: [{ kind: "text_delta", text: "Chat tab is live and responsive." }],
			},
		],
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

test("dual-tab Chat + Explorer isolation, tree navigation, Shiki highlighting, mkdir, reference mode & mobile drawer", async ({ context, page }) => {
	test.setTimeout(testTime(60_000));
	const chatErrors = attachDiagnostics(page);
	await page.goto(`${baseUrl}/ui`);
	await expect(page.getByRole("link", { name: "Files" })).toBeVisible();
	await page.getByRole("button", { name: "New conversation" }).first().click();
	await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill("Hello from Chat tab");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Chat tab is live and responsive.")).toBeVisible();

	const filesLink = page.getByRole("link", { name: "Files" });
	await expect(filesLink).toHaveAttribute("target", "_blank");
	await expect(filesLink).toHaveAttribute("rel", /noopener/);

	const filesSseRequests: string[] = [];
	context.on("request", req => {
		if (req.url().includes("/events") && req.frame().page() !== page) filesSseRequests.push(req.url());
	});
	const [filesPage] = await Promise.all([
		context.waitForEvent("page"),
		filesLink.click(),
	]);
	const filesErrors = attachDiagnostics(filesPage);

	await filesPage.waitForLoadState("networkidle");
	expect(new URL(filesPage.url()).searchParams.get("files")).toBe("1");
	await expect(filesPage.getByRole("link", { name: "Makefile" })).toBeVisible();
	await expect(filesPage.getByRole("link", { name: ".env" })).toBeVisible();
	await expect(filesPage.getByRole("button", { name: ".nimblings" })).toBeVisible();
	await expect(filesPage.locator('.files-row[aria-disabled="true"]', { hasText: "link-to-readme" })).toBeVisible();

	// Open src/app.ts via lazy tree and verify Shiki highlight + URL pushState
	await filesPage.getByRole("button", { name: "src", exact: true }).click();
	await filesPage.getByRole("link", { name: "app.ts", exact: true }).click();
	await expect(filesPage).toHaveURL(/files=1&file=src%2Fapp\.ts/);
	await expect(filesPage.locator("code")).toContainText("export function greet");
	await expect(filesPage.locator(".source-code-viewer").getByText("export", { exact: true })).toHaveAttribute("style", /--sdm-c:\s*#[a-f\d]/i);
	await filesPage.screenshot({ path: join(SCREENSHOT_DIR, "01-files-code-preview.png") });

	// Open Makefile (extensionless) and .env (allowed in Explorer, blocked on legacy /workspace/files/.env)
	await filesPage.getByRole("link", { name: "Makefile", exact: true }).click();
	await expect(filesPage.locator("code")).toContainText("building nimblings");
	await filesPage.getByRole("link", { name: ".env", exact: true }).click();
	await expect(filesPage.locator("code")).toContainText("SECRET_TOKEN=local-dev-only");

	const legacyEnv = await filesPage.request.get(`${baseUrl}/workspace/files/.env`);
	expect(legacyEnv.status()).toBe(403);

	// Back/Forward history navigation
	await filesPage.goBack();
	await expect(filesPage).toHaveURL(/file=Makefile/);
	await filesPage.goForward();
	await expect(filesPage).toHaveURL(/file=\.env/);

	// Create a new folder via UI
	await filesPage.locator('.files-tools [data-workspace-root="true"]').click();
	await filesPage.getByRole("button", { name: "New folder" }).click();
	await filesPage.getByLabel("Folder name").fill("uploads");
	await filesPage.getByRole("button", { name: "Create", exact: true }).click();
	await expect(filesPage.getByRole("button", { name: "uploads", exact: true })).toBeVisible();

	// Reference mode (/ui?file=src/app.ts&line=2) opens collapsed with zero /tree requests
	const refPage = await context.newPage();
	const refErrors = attachDiagnostics(refPage);
	const refTreeRequests: string[] = [];
	refPage.on("request", req => {
		if (req.url().includes("/workspace/explorer/tree")) refTreeRequests.push(req.url());
	});
	await refPage.goto(`${baseUrl}/ui?file=src%2Fapp.ts&line=2`);
	await expect(refPage.locator("code")).toContainText("export function greet");
	expect(refTreeRequests).toEqual([]);
	await refPage.getByRole("button", { name: "Toggle files" }).click();
	await expect(refPage.getByRole("link", { name: "Makefile" })).toBeVisible();
	await refPage.close();

	// Mobile drawer layout check
	await filesPage.setViewportSize({ width: 390, height: 844 });
	await filesPage.screenshot({ path: join(SCREENSHOT_DIR, "04-mobile-drawer.png") });
	await filesPage.keyboard.press("Escape");
	await expect(filesPage.locator(".files-sidebar")).toBeHidden();

	// Tab 1 (Chat) remains fully responsive while Tab 2 is open
	await page.bringToFront();
	await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill("Still responsive alongside Files");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Yes, dual tabs work smoothly.")).toBeVisible();

	expect(filesSseRequests).toEqual([]);
	expect(chatErrors).toEqual([]);
	expect(filesErrors).toEqual([]);
	expect(refErrors).toEqual([]);
	await filesPage.close();
});

test("chunked upload (0-byte + 9 MiB), 409 conflict auto-rename & replace without re-upload, streaming download & reload recovery", async ({ page }) => {
	test.setTimeout(testTime(60_000));
	const errors = attachDiagnostics(page, [409]);
	await page.goto(`${baseUrl}/ui?files=1`);
	await expect(page.getByRole("link", { name: "Makefile" })).toBeVisible();

	const emptyPath = join(fixtureDir, "empty.txt");
	const bigBytes = makeBinaryFixture(9 * 1024 * 1024, 17);
	const bigPath = join(fixtureDir, "big.bin");
	const conflictV2Path = join(fixtureDir, "conflict.txt");
	await writeFile(emptyPath, "");
	await writeFile(bigPath, bigBytes);

	const patchRequests: { url: string; offset: string | undefined }[] = [];
	page.on("request", req => {
		if (req.method() === "PATCH" && req.url().includes("/workspace/explorer/uploads/")) {
			patchRequests.push({ url: req.url(), offset: req.headers()["upload-offset"] });
		}
	});

	const fileInput = page.locator('.files-tools input[type="file"]:not([webkitdirectory])');

	// 1. 0-byte upload (0 PATCH calls)
	await fileInput.setInputFiles(emptyPath);
	const emptyRow = page.locator(".files-uploads li", { hasText: "empty.txt" });
	await expect(emptyRow).toContainText("Completed");
	expect(patchRequests).toHaveLength(0);
	expect((await readFile(join(workspaceRoot, "empty.txt"))).length).toBe(0);

	// 2. 9 MiB multi-chunk binary upload (3 chunks: 0, 4 MiB, 8 MiB)
	const chat = await page.context().newPage();
	await chat.goto(`${baseUrl}/ui`);
	await chat.getByRole("button", { name: "New conversation" }).first().click();
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const continued = Promise.withResolvers<void>();
	let heldOnce = false;
	const uploadPattern = "**/workspace/explorer/uploads/*";
	await page.route(uploadPattern, async route => {
		if (!heldOnce && route.request().method() === "PATCH") {
			heldOnce = true;
			held.resolve();
			await release.promise;
			await route.continue();
			continued.resolve();
			return;
		}
		await route.continue();
	});
	try {
		await fileInput.setInputFiles(bigPath);
		await held.promise;
		await chat.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill("Reply during upload");
		await chat.getByRole("button", { name: "Send", exact: true }).click();
		await expect(chat.getByText("Chat replied before the upload resumed.")).toBeVisible();
	} finally {
		release.resolve();
		if (heldOnce) await continued.promise;
		await page.unroute(uploadPattern);
		await chat.close();
	}
	const bigRow = page.locator(".files-uploads li", { hasText: "big.bin" });
	await expect(bigRow).toContainText("Completed", { timeout: testTime(20_000) });
	expect(patchRequests.map(r => r.offset)).toEqual(["0", String(4 * 1024 * 1024), String(8 * 1024 * 1024)]);
	const writtenBig = await readFile(join(workspaceRoot, "big.bin"));
	expect(sha256(writtenBig)).toBe(sha256(bigBytes));

	// Staging directory has no leftover .part files and is never exposed in Explorer tree
	const stagingFiles = await readdir(join(workspaceRoot, ".nimblings", "tmp", "file-uploads"));
	expect(stagingFiles.filter(name => name.endsWith(".part"))).toEqual([]);

	// 3. Streaming download via 60s token matches exact 9 MiB SHA-256
	await page.getByRole("link", { name: "big.bin", exact: true }).click();
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		page.getByRole("button", { name: "Download" }).click(),
	]);
	const downloadedPath = await download.path();
	if (!downloadedPath) throw new Error("Expected downloaded file path.");
	expect(sha256(await readFile(downloadedPath))).toBe(sha256(bigBytes));

	// 4. 409 Conflict: Auto-rename & Replace without re-uploading chunks
	await writeFile(conflictV2Path, "new-v2");
	const patchesBeforeConflict = patchRequests.length;
	await fileInput.setInputFiles(conflictV2Path);
	const conflictRow = page.locator(".files-uploads li", { hasText: "conflict.txt" }).last();
	await expect(conflictRow).toContainText("Conflict");
	await expect(conflictRow).toContainText("Name already exists.");
	await page.screenshot({ path: join(SCREENSHOT_DIR, "02-upload-conflict.png") });
	const patchesAfterConflictUpload = patchRequests.length;
	expect(patchesAfterConflictUpload).toBe(patchesBeforeConflict + 1);

	await conflictRow.getByRole("button", { name: "Auto-rename" }).click();
	const renamedRow = page.locator(".files-uploads li", { hasText: "conflict (1).txt" });
	await expect(renamedRow).toContainText("Completed");
	expect(patchRequests.length).toBe(patchesAfterConflictUpload);
	expect(await readFile(join(workspaceRoot, "conflict.txt"), "utf8")).toBe("original-v1");
	expect(await readFile(join(workspaceRoot, "conflict (1).txt"), "utf8")).toBe("new-v2");

	await writeFile(conflictV2Path, "replaced-v3");
	await fileInput.setInputFiles(conflictV2Path);
	const replaceRow = page.locator(".files-uploads li", { hasText: "conflict.txt" }).last();
	await expect(replaceRow).toContainText("Conflict");
	const patchesBeforeReplaceDecision = patchRequests.length;
	await replaceRow.getByRole("button", { name: "Replace" }).click();
	await expect(replaceRow).toContainText("Completed");
	expect(patchRequests.length).toBe(patchesBeforeReplaceDecision);
	expect(await readFile(join(workspaceRoot, "conflict.txt"), "utf8")).toBe("replaced-v3");

	// 5. Reload recovery: interrupt after chunk 1, reload, reject wrong file, resume original from 4 MiB offset
	const resumeBytes = makeBinaryFixture(9 * 1024 * 1024, 99);
	const resumePath = join(fixtureDir, "resume.bin");
	const wrongPath = join(fixtureDir, "wrong.bin");
	await writeFile(resumePath, resumeBytes);
	await writeFile(wrongPath, makeBinaryFixture(1024, 5));

	let onSecondChunk!: () => void;
	const secondChunkReached = new Promise<void>(resolveReached => { onSecondChunk = resolveReached; });
	let abortSecondChunk!: () => void;
	const releaseAbort = new Promise<void>(resolveAbort => { abortSecondChunk = resolveAbort; });
	let pausedOnce = false;
	await page.route("**/workspace/explorer/uploads/*", async route => {
		const req = route.request();
		if (req.method() === "PATCH" && req.headers()["upload-offset"] === String(4 * 1024 * 1024) && !pausedOnce) {
			pausedOnce = true;
			onSecondChunk();
			await releaseAbort;
			await route.abort().catch(() => {});
			return;
		}
		await route.continue();
	});

	await fileInput.setInputFiles(resumePath);
	await secondChunkReached;
	const resumeRow = page.locator(".files-uploads li", { hasText: "resume.bin" });
	await resumeRow.getByRole("button", { name: "Pause" }).click();
	abortSecondChunk();
	await expect(resumeRow).toContainText("Paused");
	await page.unroute("**/workspace/explorer/uploads/*");

	await page.reload();
	const recoveredRow = page.locator(".files-uploads li", { hasText: "resume.bin" });
	await expect(recoveredRow).toContainText("Resume upload");
	await expect(recoveredRow).toContainText("4.0 MB / 9.0 MB");
	await page.screenshot({ path: join(SCREENSHOT_DIR, "03-reload-recovery.png") });

	// Reject mismatched file
	const resumeInput = recoveredRow.locator('input[type="file"]');
	await resumeInput.setInputFiles(wrongPath);
	await expect(recoveredRow).toContainText("original file");

	// Resume with original file — must ONLY send remaining chunks (4 MiB and 8 MiB, NOT offset 0!)
	const patchesBeforeResume = patchRequests.length;
	await resumeInput.setInputFiles(resumePath);
	await expect(recoveredRow).toContainText("Completed", { timeout: testTime(20_000) });
	expect(patchRequests.slice(patchesBeforeResume).map(r => r.offset)).toEqual([
		String(4 * 1024 * 1024),
		String(8 * 1024 * 1024),
	]);
	expect(sha256(await readFile(join(workspaceRoot, "resume.bin")))).toBe(sha256(resumeBytes));
	expect(errors).toEqual([]);
});

test("editing protects dirty buffers, restores drafts, compares, rechecks overwrite and recreates files", async ({ page }) => {
	const path = join(workspaceRoot, "edit.txt");
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const editor = page.locator(".files-editor .cm-content");
	const focus = () => page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await writeFile(path, "\uFEFFfirst\r\nsecond");
	await page.goto(`${baseUrl}/ui?files=1&file=edit.txt`);
	await button("Edit").click();
	await expect(editor).toContainText("first");
	await writeFile(path, "\uFEFFfresh\r\nsecond");
	await focus();
	await expect(editor).toContainText("fresh");
	await editor.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
	await page.keyboard.type("!");
	await button("Save").click();
	await expect(button("Save")).toBeDisabled();
	await expect.poll(() => readFile(path, "utf8")).toBe("\uFEFFfresh\r\nsecond!");
	await editor.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
	await page.keyboard.type("draft");
	page.once("dialog", dialog => dialog.dismiss());
	await page.getByRole("link", { name: "Makefile", exact: true }).click();
	await expect(editor).toContainText("draft");
	page.once("dialog", dialog => dialog.dismiss());
	await page.getByRole("link", { name: "Chat", exact: true }).click();
	await expect(editor).toContainText("draft");
	await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some(k => k.startsWith("nimblings.files.draft:")))).toBe(true);
	await page.reload();
	await button("Restore draft").click();
	await expect(editor).toContainText("draft");
	await writeFile(path, "changed");
	await focus();
	await button("Compare").click();
	await expect(page.locator(".files-diff")).toContainText("changed");
	await expect(page.locator(".files-diff")).toContainText("draft");
	for (const width of [1440, 1024, 390]) {
		await page.setViewportSize({ width, height: 840 });
		expect(await page.locator(".files-content").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
	}
	await writeFile(path, "changed again");
	await button("Overwrite").click();
	await expect(editor).toBeVisible();
	expect(await readFile(path, "utf8")).toBe("changed again");
	await button("Overwrite").click();
	await expect.poll(() => readFile(path, "utf8")).toContain("draft");
	await expect(button("Overwrite")).toHaveCount(0);
	await editor.press("End");
	await page.keyboard.type("mine");
	await writeFile(path, "reload me");
	await button("Save").click();
	await button("Reload from disk").click();
	await expect(editor).toContainText("reload me");
	await editor.press("End");
	await page.keyboard.type("copy");
	await rm(path);
	await button("Save").click();
	await button("Recreate file").click();
	await expect(button("Recreate file")).toHaveCount(0);
	expect(await readFile(path, "utf8")).toContain("copy");
	await editor.press("End");
	await page.keyboard.type("other");
	await writeFile(path, "original");
	await button("Save").click();
	await button("Save as copy").click();
	await expect(page.locator(".workspace-file-filename")).toHaveText("edit (edited).txt");
	expect(await readFile(path, "utf8")).toBe("original");
	expect(await readFile(join(workspaceRoot, "edit (edited).txt"), "utf8")).toContain("other");
	expect(errors).toEqual([]);
});

test("checks read-only files on focus, polls only in Edit, and discards a recovered draft", async ({ page }) => {
	const path = join(workspaceRoot, "poll.ts");
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const editor = page.locator(".files-editor .cm-content");
	let heads = 0;
	page.on("request", request => {
		if (request.method() === "HEAD" && request.url().endsWith("/files/poll.ts")) heads++;
	});
	await page.clock.install();
	await writeFile(path, "const original = true;");
	await page.goto(`${baseUrl}/ui?files=1&file=poll.ts`);
	await expect(button("Edit")).toBeVisible();
	await page.clock.fastForward(25000);
	expect(heads).toBe(0);
	await writeFile(path, "const fresh = true;");
	await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
	await page.clock.fastForward(600);
	await expect(page.locator(".workspace-file-code")).toContainText("fresh");
	await button("Edit").click();
	await expect(editor).toContainText("fresh");
	await writeFile(path, "const polled = true;");
	await page.clock.fastForward(12500);
	await expect(editor).toContainText("polled");
	await editor.press("ControlOrMeta+f");
	await expect(page.locator(".cm-search")).toBeVisible();
	await page.keyboard.press("Escape");
	await editor.press("Home");
	await page.keyboard.type("//");
	await editor.press("ControlOrMeta+s");
	await expect.poll(() => readFile(path, "utf8")).toContain("//");
	await expect(button("Save")).toBeDisabled();
	await editor.press("Home");
	await page.keyboard.type("draft");
	await page.clock.fastForward(900);
	await page.reload();
	await button("Discard draft").click();
	await expect(button("Edit")).toBeVisible();
	await page.reload();
	await expect(button("Edit")).toBeVisible();
	await expect(button("Restore draft")).toHaveCount(0);
});

test("tree menus, rename, virtual clipboard, duplicate, drag and confirmed deletion", async ({ page }) => {
	test.setTimeout(testTime(60_000));
	const errors = attachDiagnostics(page, [409]);
	const trash = join(fixtureDir, "Trash");
	await mkdir(trash);
	await writeFile(join(workspaceRoot, "item.txt"), "from tree");
	await mkdir(join(workspaceRoot, "target"));
	await page.goto(baseUrl + "/ui?files=1&file=item.txt");
	const tree = page.locator(".files-tree");
	const file = (name: string) => tree.getByRole("link", { name, exact: true });
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const choose = (name: string) => page.getByRole("menuitem", { name, exact: true }).click();
	const target = tree.getByRole("button", { name: "target", exact: true });
	await file("item.txt").click({ button: "right", modifiers: ["Shift"] });
	await expect(page.getByRole("menu")).toHaveCount(0);
	await file("item.txt").click({ button: "right" });
	await expect(page.getByRole("menuitem", { name: "Open", exact: true })).toBeFocused();
	await page.keyboard.press("End");
	await expect(page.getByRole("menuitem", { name: "Delete" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(file("item.txt")).toBeFocused();
	await file("item.txt").hover();
	await tree.getByTitle("More actions for item.txt").click();
	await choose("Rename");
	const input = page.getByLabel("New name");
	await expect(input).toHaveValue("item.txt");
	expect(await input.evaluate((node: HTMLInputElement) => node.selectionEnd)).toBe(4);
	await input.fill("Makefile");
	await input.press("Enter");
	await expect(page.getByRole("dialog").getByRole("alert")).toContainText("already exists");
	await input.fill("renamed.txt");
	await input.press("Enter");
	await expect(page).toHaveURL(/file=renamed.txt/);
	await expect(file("renamed.txt")).toHaveAttribute("aria-current", "page");
	await file("renamed.txt").click({ button: "right" });
	await choose("Copy");
	await page.reload();
	await expect(page.locator(".files-clipboard")).toContainText("Copied: renamed.txt");
	await target.click({ button: "right" });
	await choose("Paste");
	await expect(file("renamed.txt")).toHaveCount(2);
	await button("Clear").click();
	await file("renamed.txt").first().click({ button: "right" });
	await choose("Duplicate");
	await expect(file("renamed (copy).txt")).toBeVisible();
	await file("renamed (copy).txt").press("Control+x");
	await expect(file("renamed (copy).txt")).toHaveAttribute("data-cut", "true");
	await page.locator("[data-workspace-root]").click();
	await tree.focus();
	await tree.press("Control+v");
	await expect(page.locator(".files-clipboard")).toHaveCount(0);
	await expect.poll(() => readFile(join(workspaceRoot, "renamed (copy).txt"), "utf8").catch(() => "")).toBe("from tree");
	await file("renamed (copy).txt").dragTo(target);
	await expect.poll(() => readFile(join(workspaceRoot, "target/renamed (copy).txt"), "utf8").catch(() => "")).toBe("from tree");
	await file("renamed (copy).txt").press("Delete");
	await button("Move to Trash").click();
	await expect(file("renamed (copy).txt")).toHaveCount(0);
	expect(await readFile(join(trash, "renamed (copy).txt"), "utf8")).toBe("from tree");
	await rm(trash, { recursive: true });
	await file("renamed.txt").last().click({ button: "right" });
	await choose("Delete");
	await button("Move to Trash").click();
	await expect(page.getByRole("dialog")).toContainText("Trash is unavailable. Permanently delete renamed.txt? This cannot be undone.");
	expect(await readFile(join(workspaceRoot, "renamed.txt"), "utf8")).toBe("from tree");
	await button("Delete permanently").click();
	await expect(page).toHaveURL(/\?files=1$/);
	await expect(file("renamed.txt")).toHaveCount(1);
	await expect(readFile(join(workspaceRoot, "renamed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(errors).toEqual([]);
});

test("guards unsaved descendant edits and follows the renamed folder", async ({ page }) => {
	await mkdir(join(workspaceRoot, "before"));
	await writeFile(join(workspaceRoot, "before/note.txt"), "saved");
	await page.goto(baseUrl + "/ui?files=1&file=before%2Fnote.txt");
	const editor = page.locator(".files-editor .cm-content");
	await page.getByRole("button", { name: "Edit", exact: true }).click();
	await editor.press("End");
	await page.keyboard.type(" draft");
	await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
	await page.locator(".files-tree").getByRole("button", { name: "before", exact: true }).press("F2");
	const input = page.getByLabel("New name");
	await input.fill("after");
	page.once("dialog", prompt => prompt.dismiss());
	await input.press("Enter");
	await expect(editor).toContainText("draft");
	expect(await readFile(join(workspaceRoot, "before/note.txt"), "utf8")).toBe("saved");
	page.once("dialog", prompt => prompt.accept());
	await input.press("Enter");
	await expect(page).toHaveURL(/file=after%2Fnote.txt/);
	await expect(page.locator('.files-row[aria-current="page"]')).toHaveText("note.txt");
	expect(await readFile(join(workspaceRoot, "after/note.txt"), "utf8")).toBe("saved");
});

test("filters whole-word regex results and recovers from invalid syntax", async ({ page }) => {
	for (const file of ["src/words.ts", "src/words.test.ts", "outside.ts"]) {
		await writeFile(join(workspaceRoot, file), "before ".repeat(20) + "Alpha23 alpha23 Alpha23more");
	}
	await page.goto(baseUrl + "/ui?files=1");
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await button("Search").click();
	for (const name of ["Text", "Match Case", "Match Whole Word", "Use Regular Expression", "Toggle Search Details"]) await button(name).click();
	await page.getByLabel("files to include").fill("src");
	await page.getByLabel("files to exclude").fill("*.test.ts");
	const query = page.getByLabel("Search workspace", { exact: true });
	await query.fill("(");
	await expect(page.locator(".files-results [role=alert]")).toContainText("Invalid regular expression");
	await query.fill("Alpha[0-9]+");
	await expect(page.locator(".files-hit")).toHaveCount(1);
	await expect(page.locator(".files-results strong")).toHaveText("words.ts");
	await expect(page.locator(".files-results mark")).toHaveText("Alpha23");
	for (const width of [1440, 1024, 390]) {
		await page.setViewportSize({ width, height: 840 });
		expect(await page.locator(".files-search").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
		await expect(page.locator(".files-results mark")).toBeInViewport({ ratio: 1 });
	}
	await button("Collapse all").click();
	await expect(page.locator(".files-hit")).toHaveCount(0);
	await button("Expand all").click();
	await expect(page.locator(".files-hit")).toHaveCount(1);
	await query.press("Escape");
	await expect(query).toHaveValue("");
});

test("fits, zooms and pans a PNG in the image preview", async ({ page }) => {
	const png = await page.evaluate(() => {
		const canvas = document.createElement("canvas");
		canvas.width = 1920;
		canvas.height = 1080;
		return canvas.toDataURL().split(",")[1];
	});
	await writeFile(join(workspaceRoot, "large.png"), Buffer.from(png, "base64"));
	await page.goto(baseUrl + "/ui?files=1&file=large.png");
	const stage = page.locator(".workspace-file-media");
	const button = (name: string) => stage.getByRole("button", { name, exact: true });
	const image = stage.getByRole("img");
	const view = stage.locator(".workspace-image-view");
	await expect(stage).toContainText("1920 × 1080");
	await expect(button("Fit")).toHaveAttribute("aria-pressed", "true");
	await expect(button("Reset zoom")).toHaveText(/^\d+%$/);
	await image.dblclick();
	await expect(button("Reset zoom")).toHaveText("100%");
	await button("Zoom in").click();
	await expect(button("Reset zoom")).toHaveText("125%");
	await button("Zoom out").click();
	await expect(button("Reset zoom")).toHaveText("100%");
	await button("Fit").click();
	await expect(button("Fit")).toHaveAttribute("aria-pressed", "true");
	await button("100%").click();
	await expect(image).toHaveCSS("width", "1920px");
	const before = await view.evaluate(el => el.scrollLeft);
	await view.hover();
	await page.mouse.down();
	await page.mouse.move(450, 300, { steps: 4 });
	await page.mouse.up();
	expect(await view.evaluate(el => el.scrollLeft)).toBeGreaterThan(before);
	await view.dispatchEvent("wheel", { ctrlKey: true, deltaY: -100, clientX: 480, clientY: 320 });
	await expect(button("Reset zoom")).toHaveText("125%");
	await view.press("0");
	await expect(button("Fit")).toHaveAttribute("aria-pressed", "true");
	for (const width of [1440, 1024, 390]) {
		await page.setViewportSize({ width, height: 840 });
		expect(await view.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
		expect(await stage.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
	}
});

test("reveals a search result beyond the first directory page", async ({ page }) => {
	const folder = join(workspaceRoot, "paginated");
	await mkdir(folder);
	await Promise.all(Array.from({ length: 505 }, (_, i) => writeFile(join(folder, i + ".txt"), "")));
	await writeFile(join(folder, "last.txt"), "jump");
	await page.goto(baseUrl + "/ui?files=1");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	await page.getByLabel("Search workspace", { exact: true }).fill("last.txt");
	const nextPage = page.waitForRequest(request => new URL(request.url()).searchParams.has("cursor"));
	await page.getByRole("button", { name: "Reveal paginated/last.txt in Files" }).click();
	await nextPage;
	const row = page.getByRole("link", { name: "last.txt", exact: true });
	await expect(row).toBeFocused();
	await expect(row).toBeInViewport();
	await page.setViewportSize({ width: 390, height: 840 });
	await row.click();
	await page.getByRole("button", { name: "Reveal in Files", exact: true }).click();
	await expect(row).toBeFocused();
});

test("selects visible ranges and checkboxes, copies and retries a partial cut", async ({ page }) => {
	const errors = attachDiagnostics(page, [409]);
	for (const dir of ["batch-src", "batch-dst", "batch-next"]) await mkdir(join(workspaceRoot, dir));
	for (const name of ["a", "b", "c"]) await writeFile(join(workspaceRoot, "batch-src", name), name);
	await writeFile(join(workspaceRoot, "batch-next/b"), "existing");
	await page.goto(baseUrl + "/ui?files=1");
	const row = (path: string) => page.locator('.files-row[data-path="' + path + '"]');
	const bar = page.locator(".files-selection");
	const clip = page.locator(".files-clipboard");
	const toggle = page.getByTitle("Select multiple items");
	await row("batch-src").click({ modifiers: ["Control"] });
	await expect(row("batch-src")).toHaveAttribute("aria-expanded", "false");
	await expect(bar).toContainText("1 selected");
	await page.keyboard.press("Escape");
	await row("batch-src").click();
	await row("batch-src/a").click({ modifiers: ["Meta"] });
	await row("batch-src/c").click({ modifiers: ["Shift"] });
	await expect(bar).toContainText("3 selected");
	await expect(row("batch-src/a")).toHaveAttribute("draggable", "false");
	await expect(page).toHaveURL(/files=1$/);
	await row("batch-src/b").click({ button: "right" });
	await expect(page.getByRole("menuitem", { name: "Copy 3 items" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(bar).toBeVisible();
	await row("batch-src/b").hover();
	await row("batch-src/b").locator("..").getByTitle("More actions for b").click();
	await expect(page.getByRole("menuitem", { name: "Cut 3 items" })).toBeVisible();
	await page.keyboard.press("Escape");
	await row("batch-src/b").press("Control+c");
	await expect(clip).toContainText("Copied: 3 items");
	await row("batch-dst").press("Control+v");
	await expect(row("batch-dst/c")).toBeVisible();
	await expect(clip).toBeVisible();
	await toggle.click();
	await page.getByRole("checkbox", { name: "Select a", exact: true }).last().click();
	await page.getByRole("checkbox", { name: "Select c", exact: true }).last().click({ modifiers: ["Shift"] });
	await expect(bar).toContainText("3 selected");
	for (const width of [1440, 1024, 390, 292, 1024]) {
		await page.setViewportSize({ width, height: 840 });
		await expect(bar).toBeVisible();
		for (const selector of [".files-sidebar", ".files-tree", ".files-selection", ".files-tools-bar"]) {
			expect(await page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth), selector + " at " + width).toBe(true);
		}
	}
	await bar.getByTitle("Cut").click();
	await row("batch-next").click();
	await clip.getByText("Paste here").click();
	await expect(page.locator(".files-toast")).toContainText("1 failed");
	await expect(clip).toContainText("Cut: b");
	expect(await readFile(join(workspaceRoot, "batch-next/b"), "utf8")).toBe("existing");
	await expect(row("batch-next/a")).toBeVisible();
	await expect(row("batch-next/c")).toBeVisible();
	await page.locator("[data-workspace-root]").click();
	await clip.getByText("Paste here").click();
	await expect(clip).toHaveCount(0);
	await toggle.click();
	await row("batch-next").click();
	await row("batch-next/a").click({ modifiers: ["Control"] });
	await expect(bar).toContainText("1 selected");
	await row("batch-next").click();
	await expect(bar).toHaveCount(0);
	await row("batch-next").click({ modifiers: ["Meta"] });
	await expect(bar).toContainText("1 selected");
	await page.getByRole("button", { name: "Search", exact: true }).click();
	await page.locator(".files-switch").getByText("Files").click();
	await expect(toggle).toHaveAttribute("aria-pressed", "false");
	await expect(bar).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("batch delete confirms unsaved edits once and retries only unavailable Trash paths", async ({ page }) => {
	const trash = join(fixtureDir, "Trash");
	await mkdir(trash, { recursive: true });
	await mkdir(join(workspaceRoot, ".nimblings/tmp/file-uploads"), { recursive: true });
	const long = "x".repeat(255);
	// A collision requires a Trash suffix that exceeds the filesystem name limit.
	await writeFile(join(trash, long), "keep");
	await writeFile(join(workspaceRoot, long), "retry");
	await writeFile(join(workspaceRoot, "batch-note.txt"), "saved");
	await page.goto(baseUrl + "/ui?files=1&file=batch-note.txt");
	const requests: { paths: string[]; permanent: boolean }[] = [];
	page.on("request", request => {
		if (request.url().endsWith("/batch-delete")) requests.push(request.postDataJSON());
	});
	await page.getByRole("button", { name: "Edit", exact: true }).click();
	await page.locator(".files-editor .cm-content").press("End");
	await page.keyboard.type(" draft");
	await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
	const paths = ["batch-note.txt", ".nimblings", long];
	for (const path of paths) await page.locator('.files-row[data-path="' + path + '"]').click({ modifiers: ["Control"] });
	await page.locator('.files-row[data-path="batch-note.txt"]').press("Delete");
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("Move 3 items to Trash?");
	let prompts = 0;
	page.on("dialog", prompt => { prompts++; void prompt.accept(); });
	await dialog.getByText("Move to Trash").click();
	await expect(dialog).toContainText("Permanently delete 1 item?");
	await expect(dialog).not.toContainText(".nimblings");
	await expect(page).toHaveURL(/files=1$/);
	expect(await readFile(join(trash, "batch-note.txt"), "utf8")).toBe("saved");
	expect(await readFile(join(workspaceRoot, long), "utf8")).toBe("retry");
	await dialog.getByRole("button", { name: "Delete permanently" }).click();
	await expect(dialog).toHaveCount(0);
	expect(prompts).toBe(1);
	expect(requests).toEqual([{ paths, permanent: false }, { paths: [long], permanent: true }]);
	await expect(page.locator(".files-selection")).toContainText("1 selected");
	await expect(page.locator(".files-toast")).toContainText("1 failed: .nimblings");
	expect(await readFile(join(trash, long), "utf8")).toBe("keep");
	await expect(readFile(join(workspaceRoot, long))).rejects.toMatchObject({ code: "ENOENT" });
});

test("creates new files from toolbar and context menu, and previews SVG safely with Rendered/Source toggle and zoom", async ({ page }) => {
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await mkdir(join(workspaceRoot, "graphics"), { recursive: true });
	await page.goto(baseUrl + "/ui?files=1");

	// 1. Toolbar New file creates an empty file and opens it immediately; switching to New folder clears input; duplicate reports conflict
	await page.getByRole("button", { name: "New file", exact: true }).click();
	const createInput = page.getByLabel("File name in /");
	await expect(createInput).toBeFocused();
	await createInput.fill("draft-name");
	await page.getByRole("button", { name: "New folder", exact: true }).click();
	await expect(page.getByLabel("Folder name in /")).toHaveValue("");
	await page.getByRole("button", { name: "New file", exact: true }).click();
	await expect(page.getByLabel("File name in /")).toHaveValue("");
	await page.getByLabel("File name in /").fill("notes.md");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await expect(page).toHaveURL(/file=notes\.md/);
	await expect(page.locator('.files-row[data-path="notes.md"]')).toBeVisible();
	expect(await readFile(join(workspaceRoot, "notes.md"), "utf8")).toBe("");

	// Duplicate collision surfaces inline alert
	await page.getByRole("button", { name: "New file", exact: true }).click();
	await page.getByLabel("File name in /").fill("notes.md");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await expect(page.locator('.files-tools [role="alert"]')).toContainText("exists");
	await page.keyboard.press("Escape");

	// 2. Folder context menu New file creates an SVG inside graphics/, edit & save SVG containing a <script> tag
	await page.locator('.files-row[data-path="graphics"]').click({ button: "right" });
	await page.getByRole("menuitem", { name: "New file", exact: true }).click();
	await page.getByLabel("File name in /graphics").fill("diagram.svg");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await expect(page).toHaveURL(/file=graphics%2Fdiagram\.svg/);
	// Empty SVG has no Rendered/Source toggle yet
	await expect(page.getByRole("button", { name: "Source", exact: true })).toHaveCount(0);

	const svgMarkup = [
		'<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140" viewBox="0 0 240 140">',
		'  <script>window.__svgXssExecuted = true;</script>',
		'  <rect x="8" y="8" width="224" height="124" rx="16" fill="#2f5249" />',
		'  <circle cx="120" cy="70" r="36" fill="#f7f4ee" />',
		"</svg>",
	].join("\n");
	await page.getByRole("button", { name: "Edit", exact: true }).click();
	await page.locator(".files-editor .cm-content").click();
	await page.keyboard.insertText(svgMarkup);
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
	await page.getByRole("button", { name: "Exit", exact: true }).click();

	// 3. Saved SVG renders safely as a rasterized image/png blob: <img> (raw SVG blob never exposed in DOM) and never executes <script>
	const svgImg = page.locator(".workspace-image-view img");
	await expect(svgImg).toBeVisible();
	const blobSrc = await svgImg.getAttribute("src");
	expect(blobSrc).toMatch(/^blob:/);
	expect(await page.evaluate(async url => (await (await fetch(url)).blob()).type, blobSrc!)).toBe("image/png");
	expect(await page.evaluate(() => (window as { __svgXssExecuted?: boolean }).__svgXssExecuted)).toBeUndefined();
	// Verify true >=2x Retina rasterization while Fit keeps logical 240x140 CSS dimensions
	const dims = await svgImg.evaluate(el => {
		const img = el as HTMLImageElement;
		const rect = img.getBoundingClientRect();
		return { naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, cssWidth: Math.round(rect.width), cssHeight: Math.round(rect.height) };
	});
	expect(dims.naturalWidth).toBeGreaterThanOrEqual(480);
	expect(dims.naturalHeight).toBeGreaterThanOrEqual(280);
	expect(dims.cssWidth).toBe(240);
	expect(dims.cssHeight).toBe(140);
	await expect(page.locator(".workspace-image-tools")).toContainText("240 × 140");
	await page.getByRole("button", { name: "Zoom in" }).click();
	await expect(page.getByRole("button", { name: "Reset zoom" })).toHaveText("125%");
	await page.screenshot({ path: join(SCREENSHOT_DIR, "06-svg-rendered-preview.png") });

	// 4. Toggle to Source view shows highlighted SVG XML, and back to Rendered restores safe image viewer
	await page.getByRole("button", { name: "Source", exact: true }).click();
	await expect(page.locator(".workspace-file-code")).toContainText("<rect");
	await page.screenshot({ path: join(SCREENSHOT_DIR, "07-svg-source-view.png") });
	await page.getByRole("button", { name: "Rendered", exact: true }).click();
	await expect(svgImg).toBeVisible();

	// 5. Malformed SVG surfaces an explicit error fallback with one-click View source
	await writeFile(join(workspaceRoot, "graphics/broken.svg"), "<svg><unclosed");
	await page.goto(baseUrl + "/ui?files=1&file=graphics%2Fbroken.svg");
	await expect(page.getByText("SVG preview unavailable")).toBeVisible();
	await page.getByRole("button", { name: "View source", exact: true }).click();
	await expect(page.locator(".workspace-file-code")).toContainText("<unclosed");
	expect(errors).toEqual([]);
});

test("preserves 600 KiB drafts, does not resurrect explicitly discarded drafts, and guards create-file across viewer generations", async ({ page }) => {
	const errors = attachDiagnostics(page);
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const editor = page.locator(".files-editor .cm-content");
	await page.setViewportSize({ width: 1440, height: 840 });

	// P2-01: explicitly discarding unsaved edits on navigation must NOT resurrect the draft on unmount.
	await writeFile(join(workspaceRoot, "discard-a.txt"), "alpha");
	await writeFile(join(workspaceRoot, "discard-b.txt"), "beta");
	await page.goto(`${baseUrl}/ui?files=1&file=discard-a.txt`);
	await button("Edit").click();
	await expect(editor).toContainText("alpha");
	await editor.press("End");
	await page.keyboard.type("-dirty");
	await expect(editor).toContainText("alpha-dirty");
	page.once("dialog", dialog => dialog.accept());
	await page.getByRole("link", { name: "discard-b.txt", exact: true }).click();
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-b.txt");
	await page.getByRole("link", { name: "discard-a.txt", exact: true }).click();
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-a.txt");
	await expect(button("Restore draft")).toHaveCount(0);

	// P1-01: 600 KiB editable text file preserves its full unsaved draft across reload.
	const bigLines = Array.from({ length: 14000 }, (_, i) => `line-${String(i).padStart(5, "0")}-${"x".repeat(36)}`).join("\n");
	expect(Buffer.byteLength(bigLines, "utf8")).toBeGreaterThan(600 * 1024);
	await writeFile(join(workspaceRoot, "big-edit.txt"), bigLines);
	await page.goto(`${baseUrl}/ui?files=1&file=big-edit.txt`);
	await button("Edit").click();
	await expect(editor).toContainText("line-00000");
	await page.keyboard.type("TOP_EDIT_");
	await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some(k => k.endsWith(":big-edit.txt")))).toBe(true);
	await page.reload();
	await expect(button("Restore draft")).toBeVisible();
	const storedBigDraft = await page.evaluate(() => {
		const k = Object.keys(sessionStorage).find(key => key.endsWith(":big-edit.txt"));
		return k ? JSON.parse(sessionStorage.getItem(k) ?? "null")?.content as string : "";
	});
	expect(storedBigDraft).toBe(`TOP_EDIT_${bigLines}`);
	await button("Restore draft").click();
	await expect(editor).toContainText("TOP_EDIT_line-00000");
	await button("Save").click();
	await expect(button("Save")).toBeDisabled();
	expect(await readFile(join(workspaceRoot, "big-edit.txt"), "utf8")).toBe(`TOP_EDIT_${bigLines}`);

	// P1-01 (delayed workspaceRoot): pre-existing draft must NOT be silently erased when file preview returns before tree metadata.
	await writeFile(join(workspaceRoot, "delayed-draft.txt"), "disk-v1");
	await page.evaluate((root) => {
		sessionStorage.setItem(
			`nimblings.files.draft:${root}:delayed-draft.txt`,
			JSON.stringify({ content: "preserved-draft-before-tree", baseVersion: "v0", savedAt: Date.now() }),
		);
	}, workspaceRoot);
	let releaseTree!: () => void;
	const treeGate = new Promise<void>(resolve => { releaseTree = resolve; });
	await page.route("**/workspace/explorer/tree*", async route => {
		await treeGate;
		await route.continue();
	}, { times: 1 });
	await page.goto(`${baseUrl}/ui?files=1&file=delayed-draft.txt`);
	await expect(page.locator(".workspace-file-filename")).toHaveText("delayed-draft.txt");
	await expect(page.locator(".workspace-file-code")).toContainText("disk-v1");
	// Edit must stay unavailable until workspace identity resolves and draft lookup finishes.
	await expect(button("Edit")).toHaveCount(0);
	releaseTree();
	await expect(button("Restore draft")).toBeVisible();
	await button("Restore draft").click();
	await expect(editor).toContainText("preserved-draft-before-tree");
	page.once("dialog", dialog => dialog.accept());
	await button("Exit").click();
	await expect(button("Edit")).toBeVisible();

	// P2-03: navigating A -> B -> A while create-file is pending must not auto-open the created file.
	let releaseCreate!: () => void;
	const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
	await page.route("**/workspace/explorer/create-file", async route => {
		await createGate;
		await route.continue();
	}, { times: 1 });
	await page.goto(`${baseUrl}/ui?files=1&file=discard-a.txt`);
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-a.txt");
	await page.getByRole("button", { name: "New file", exact: true }).click();
	await page.getByLabel("File name in /").fill("late-created.txt");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await page.getByRole("link", { name: "discard-b.txt", exact: true }).click();
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-b.txt");
	await page.getByRole("link", { name: "discard-a.txt", exact: true }).click();
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-a.txt");
	releaseCreate();
	await expect(page.locator(".files-toast")).toContainText("Created late-created.txt");
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-a.txt");

	// P2-03 (Reload file): clicking Reload while create-file is pending advances viewerGeneration and blocks auto-open.
	let releaseCreate2!: () => void;
	const createGate2 = new Promise<void>(resolve => { releaseCreate2 = resolve; });
	await page.route("**/workspace/explorer/create-file", async route => {
		await createGate2;
		await route.continue();
	}, { times: 1 });
	await page.getByRole("button", { name: "New file", exact: true }).click();
	await page.getByLabel("File name in /").fill("late-reload.txt");
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await page.getByRole("button", { name: "Reload", exact: true }).click();
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-a.txt");
	releaseCreate2();
	await expect(page.locator(".files-toast")).toContainText("Created late-reload.txt");
	await expect(page.locator(".workspace-file-filename")).toHaveText("discard-a.txt");
	expect(errors).toEqual([]);
});
