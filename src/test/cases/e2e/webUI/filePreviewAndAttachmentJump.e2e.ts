import { testTime } from "../../../support/common/testTime";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, type Page } from "@playwright/test";
import { startNimblingsWebDevServer, type StartedNimblingsWebServer } from "../../../../launcher/productDevServer";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { test } from "../../../support/e2e/browserTest";

const PROVIDER_ID = "fake-preview-e2e";
const MODEL_ID = "deterministic";

const MINIMAL_PDF = Buffer.from(
	"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n",
	"utf8",
);

function makeSilentWav(): Buffer {
	const numSamples = 800;
	const dataSize = numSamples * 2;
	const buf = Buffer.alloc(44 + dataSize);
	buf.write("RIFF", 0);
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write("WAVE", 8);
	buf.write("fmt ", 12);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(8000, 24);
	buf.writeUInt32LE(16000, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36);
	buf.writeUInt32LE(dataSize, 40);
	return buf;
}

function attachDiagnostics(page: Page) {
	const errors: string[] = [];
	const cspViolations: string[] = [];
	page.on("pageerror", error => errors.push(`pageerror: ${error.message}`));
	page.on("console", msg => {
		const text = msg.text();
		if (msg.type() !== "error" || text.includes("ResizeObserver")) return;
		if (text.includes("http://127.0.0.1:1/blocked") && text.includes("Content Security Policy")) {
			cspViolations.push(text);
			return;
		}
		errors.push(`console.error: ${text}`);
	});
	return { errors, cspViolations };
}

let workspaceRoot = "";
let fixtureDir = "";
let appServer: StartedNimblingsWorkspaceServer | undefined;
let webServer: StartedNimblingsWebServer | undefined;
let baseUrl = "";

test.beforeAll(async () => {
	workspaceRoot = await mkdtemp(join(tmpdir(), "nimblings-preview-e2e-ws-"));
	fixtureDir = await mkdtemp(join(tmpdir(), "nimblings-preview-e2e-fx-"));
	await mkdir(join(workspaceRoot, "samples"), { recursive: true });

	await writeFile(
		join(workspaceRoot, "samples", "page.html"),
		"\u00A0<!doctype html><!-- <head> --><html><head><title>Demo</title></head><body><h1 id='title'>Sandboxed HTML Preview</h1><pre id='isolation'></pre><script>(async()=>{const out=[];try{void window.parent.document.title;out.push('parent:LEAK');}catch{out.push('parent:blocked');}try{await fetch('http://127.0.0.1:1/blocked');out.push('fetch:LEAK');}catch{out.push('fetch:blocked');}document.getElementById('isolation').textContent=out.join(',');})();</script></body></html>",
	);
	await writeFile(join(workspaceRoot, "samples", "doc.pdf"), MINIMAL_PDF);
	await writeFile(join(workspaceRoot, "samples", "tone.wav"), makeSilentWav());
	await writeFile(join(fixtureDir, "uploaded.html"), "<!doctype html><html><body><h2>Uploaded HTML Attachment</h2></body></html>");
	await writeFile(join(fixtureDir, "uploaded.pdf"), MINIMAL_PDF);

	const adapter = new FakeProviderAdapter({
		id: PROVIDER_ID,
		scripts: [
			{
				script_id: "ack_attachment",
				match: { contains_text: "Check my uploaded files" },
				events: [{ kind: "text_delta", text: "Received your uploaded files." }],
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
	await webServer?.close().catch(() => {});
	await appServer?.close().catch(() => {});
	await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {});
	await rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
});

test("previews workspace HTML/PDF fullscreen and audio inline, and jumps from chat attachment to Files with selection highlight", async ({ page }) => {
	const { errors, cspViolations } = attachDiagnostics(page);

	// 1. Workspace HTML sandboxed preview, fullscreen + Esc, and Source toggle
	await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent("samples/page.html")}`);
	const htmlFrame = page.getByTestId("workspace-file-html");
	await expect(htmlFrame).toBeVisible({ timeout: testTime(15_000) });
	expect(await htmlFrame.getAttribute("sandbox")).toBe("allow-scripts");
	await expect(page.frameLocator('[data-testid="workspace-file-html"]').locator("#title")).toHaveText("Sandboxed HTML Preview");
	await expect(page.frameLocator('[data-testid="workspace-file-html"]').locator("#isolation")).toHaveText("parent:blocked,fetch:blocked");

	await page.getByRole("button", { name: "Fullscreen preview" }).click();
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toHaveCount(0);

	// Even after clicking inside the sandboxed HTML iframe, the visible Exit fullscreen button exits cleanly
	await page.getByRole("button", { name: "Fullscreen preview" }).click();
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toBeVisible();
	await page.frameLocator('[data-testid="workspace-file-html"]').locator("#title").click();
	await page.getByRole("button", { name: "Exit fullscreen" }).click();
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toHaveCount(0);

	await page.getByRole("button", { name: "Source" }).click();
	await expect(htmlFrame).toHaveCount(0);
	await expect(page.locator(".workspace-file-code")).toContainText("Sandboxed HTML Preview");

	// 2. Workspace PDF inline streaming preview + fullscreen
	await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent("samples/doc.pdf")}`);
	const pdfFrame = page.getByTestId("workspace-file-pdf");
	await expect(pdfFrame).toBeVisible({ timeout: testTime(15_000) });
	expect(await pdfFrame.getAttribute("src")).toMatch(/^\/workspace\/explorer\/files\/samples\/doc\.pdf\?preview=1&token=/);
	await page.getByRole("button", { name: "Fullscreen preview" }).click();
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toHaveCount(0);

	// 3. Workspace audio inline player right in the preview pane (no Fullscreen button)
	await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent("samples/tone.wav")}`);
	const audioWrap = page.getByTestId("workspace-file-audio");
	await expect(audioWrap).toBeVisible({ timeout: testTime(15_000) });
	await expect(audioWrap.locator("audio")).toHaveAttribute("controls", "");
	await expect(page.getByRole("button", { name: "Fullscreen preview" })).toHaveCount(0);

	// 4. Upload chat attachments in a session, send message, click attachment card -> jumps to Files with highlighted row & preview
	await page.goto(`${baseUrl}/ui`);
	await page.getByRole("button", { name: "New conversation" }).first().click();
	const composer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
	await expect(composer).toBeVisible({ timeout: testTime(15_000) });
	await composer.fill("Check my uploaded files");
	const fileInput = page.getByTestId("session-file-input");
	await expect(fileInput).toBeAttached({ timeout: testTime(15_000) });
	await fileInput.setInputFiles([
		join(fixtureDir, "uploaded.html"),
		join(fixtureDir, "uploaded.pdf"),
	]);
	await expect(page.locator("progress[aria-label='File upload']")).toHaveCount(0, { timeout: testTime(30_000) });
	await expect(page.getByTestId("file-card")).toHaveCount(2, { timeout: testTime(15_000) });
	const sendButton = page.getByRole("button", { name: "Send", exact: true });
	await expect(sendButton).toBeEnabled({ timeout: testTime(15_000) });
	await sendButton.click();
	await expect(page.getByText("Received your uploaded files.")).toBeVisible({ timeout: testTime(15_000) });

	// Click uploaded.html filename in chat -> enters fullscreen preview directly (consistent with HTML Markdown links)
	const htmlCardLink = page.getByRole("link", { name: "uploaded.html" }).first();
	await expect(htmlCardLink).toBeVisible();
	await htmlCardLink.click();

	await page.waitForURL(/files=1.*attachment=/, { timeout: testTime(15_000) });
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toBeVisible({ timeout: testTime(15_000) });
	await expect(page.getByTestId("workspace-file-html")).toBeVisible({ timeout: testTime(15_000) });
	await expect(page.frameLocator('[data-testid="workspace-file-html"]').locator("h2")).toHaveText("Uploaded HTML Attachment");

	// Press Escape to exit fullscreen -> reveals the highlighted uploaded.html row in Chat attachments sidebar
	await page.keyboard.press("Escape");
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toHaveCount(0);
	const attachmentsSection = page.getByTestId("files-attachments-section");
	await expect(attachmentsSection).toBeVisible({ timeout: testTime(15_000) });

	const activeRow = attachmentsSection.locator('[data-testid="files-attachment-row"][aria-current="page"]');
	await expect(activeRow).toHaveCount(1);
	await expect(activeRow).toContainText("uploaded.html");

	// Switch to uploaded.pdf directly inside Files Chat attachments sidebar (preserves native link semantics)
	const pdfRow = attachmentsSection.getByRole("link", { name: /uploaded\.pdf/ });
	await pdfRow.click();
	await expect(attachmentsSection.locator('[data-testid="files-attachment-row"][aria-current="page"]')).toContainText("uploaded.pdf");
	await expect(page.getByTestId("workspace-file-pdf")).toBeVisible({ timeout: testTime(15_000) });

	expect(cspViolations.length).toBeGreaterThanOrEqual(1);
	expect(errors).toEqual([]);
});
