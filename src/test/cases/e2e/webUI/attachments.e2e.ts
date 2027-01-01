import { testTime } from "../../../support/common/testTime";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, type Page } from "@playwright/test";
import type { ModelAttachmentPart } from "../../../../core";
import { startNimblingsWebDevServer, type StartedNimblingsWebServer } from "../../../../launcher/productDevServer";
import { openReadonlySqliteDatabase } from "../../../../storage/sqlite/connection";
import { attachmentStatus, imageEncoder } from "../../../../model/modelInputImages";
import type { AdapterStreamInput, ModelCapabilities, ModelProviderAdapter, ModelStreamEvent, ModelToolCall } from "../../../../model";
import type { ModelProviderRef } from "../../../../modelContext";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { test } from "../../../support/e2e/browserTest";

const PROVIDER_ID = "fake-attachments-e2e";
const MODEL_ID = "deterministic";
const FIFTY_MIB = 50 * 1024 * 1024;
const LARGE_FILE_BYTES = 52 * 1024 * 1024; // 52 MiB (> 50 MiB threshold, 13 chunks of 4 MiB)
const TTL_SECONDS = 70;

const VALID_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function makePatternBuffer(sizeBytes: number, seed: number): Buffer {
	const buf = Buffer.allocUnsafe(sizeBytes);
	const block = Buffer.allocUnsafe(65536);
	for (let i = 0; i < block.length; i++) block[i] = (i * 31 + seed) & 0xff;
	for (let offset = 0; offset < sizeBytes; offset += block.length) {
		block.copy(buf, offset, 0, Math.min(block.length, sizeBytes - offset));
	}
	return buf;
}

async function listArtifactFiles(root: string): Promise<string[]> {
	const out: string[] = [];
	async function walk(dir: string) {
		if (!existsSync(dir)) return;
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (entry.isFile() && entry.name.endsWith(".artifact")) out.push(full);
		}
	}
	await walk(join(root, "workspaces"));
	return out.sort();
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

class AttachmentE2eProviderAdapter implements ModelProviderAdapter {
	readonly id = PROVIDER_ID;
	readonly userIds = new Map<string,string>();
	snapshotId?: string;
	readonly observedMissingIds: string[] = [];
	readonly observedAttachmentIds: string[] = [];

	capabilities(_selection: ModelProviderRef): ModelCapabilities {
		return { image_input: true };
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const allParts: ModelAttachmentPart[] = [];
		for (const item of input.request.input) {
			if (!item.content) continue;
			for (const part of item.content) {
				if (part.type === "image" || part.type === "file") {
					allParts.push(part);
					if (part.filename) this.userIds.set(part.filename,part.artifact_id);
					if (!this.observedAttachmentIds.includes(part.artifact_id)) {
						this.observedAttachmentIds.push(part.artifact_id);
					}
					if (attachmentStatus(input, part) === "missing" && !this.observedMissingIds.includes(part.artifact_id)) {
						this.observedMissingIds.push(part.artifact_id);
					}
				}
			}
		}

		const fullText = input.request.input.map(i => i.text).join("\n");
		const toolResults = input.request.input.filter(i => i.kind === "tool_result");

		if (fullText.includes("Continue after cleanup")) {
			const text = `RECOVERED_AFTER_MISSING: missing=${this.observedMissingIds.length}`;
			yield { kind: "text_delta", text };
			yield { kind: "completed", response: { status: "completed", assistant_text: text, stop_reason: "stop" } };
			return;
		}

		if (fullText.includes("Inspect all attachments")) {
			const png = allParts.find(p => p.type === "image");
			const log = allParts.find(p => p.type === "file" && p.filename?.endsWith(".log"));

			if (toolResults.length === 0 && png && log) {
				const calls: ModelToolCall[] = [
					{
						tool_call_id: "call_list",
						tool_id: "tool:attachment.list",
						arguments_json: {},
						provider_metadata: { provider_tool_name: "attachment_list", provider_call_id: "p_list" },
					},
					{
						tool_call_id: "call_export_png",
						tool_id: "tool:attachment.export",
						arguments_json: { artifact_id: png.artifact_id, path: "exports/café-ticket.png" },
						provider_metadata: { provider_tool_name: "attachment_export", provider_call_id: "p_export_png" },
					},
					{
						tool_call_id: "call_export_log",
						tool_id: "tool:attachment.export",
						arguments_json: { artifact_id: log.artifact_id, path: "@scratch/app-error.log" },
						provider_metadata: { provider_tool_name: "attachment_export", provider_call_id: "p_export_log" },
					},
					{
						tool_call_id: "call_file_read",
						tool_id: "tool:file.read",
						arguments_json: { artifact_id: log.artifact_id },
						provider_metadata: { provider_tool_name: "file_read", provider_call_id: "p_file_read" },
					},
					{
						tool_call_id: "call_image_read",
						tool_id: "tool:image.read",
						arguments_json: { artifact_id: png.artifact_id },
						provider_metadata: { provider_tool_name: "image_read", provider_call_id: "p_image_read" },
					},
				];
				for (const tool_call of calls) yield { kind: "tool_call_completed", tool_call };
				yield { kind: "completed", response: { status: "completed", tool_calls: calls, stop_reason: "tool_calls" } };
				return;
			}

			const result = (call: string, tool: string) => {
				const item = toolResults.find(r => r.tool_result?.toolCallId === call);
				expect(item?.tool_result, call).toMatchObject({ toolId: "tool:" + tool, ok: true });
				return item!;
			};
			const list = result("call_list","attachment.list");
			for (const part of allParts) expect(list.text).toContain(part.artifact_id);
			expect(result("call_export_png","attachment.export").text).toContain("exports/café-ticket.png");
			expect(result("call_export_log","attachment.export").text).toContain("@scratch/app-error.log");
			expect(result("call_file_read","file.read").text).toContain("timeout on node-42");
			const snapshot = result("call_image_read","image.read").tool_result!.images?.[0];
			expect(snapshot).toBeDefined();
			expect(snapshot!.artifact_id).not.toBe(png?.artifact_id);
			expect(imageEncoder(input)(snapshot!)).toBe(VALID_PNG.toString("base64"));
			this.snapshotId = snapshot!.artifact_id;
			const hasShell = toolResults.some(r => r.tool_result?.toolId === "tool:shell.exec");
			if (!hasShell) {
				const calls: ModelToolCall[] = [
					{
						tool_call_id: "call_grep_scratch",
						tool_id: "tool:search.grep",
						arguments_json: { cwd: "@scratch", query: "timeout on node-42" },
						provider_metadata: { provider_tool_name: "search_grep", provider_call_id: "p_grep" },
					},
					{
						tool_call_id: "call_shell_scratch",
						tool_id: "tool:shell.exec",
						arguments_json: { command: 'cat "$NIMBLINGS_SCRATCH_DIR/app-error.log"' },
						provider_metadata: { provider_tool_name: "shell_exec", provider_call_id: "p_shell" },
					},
				];
				for (const tool_call of calls) yield { kind: "tool_call_completed", tool_call };
				yield { kind: "completed", response: { status: "completed", tool_calls: calls, stop_reason: "tool_calls" } };
				return;
			}

			const shellOut = result("call_shell_scratch","shell.exec").text;
			const grepOut = result("call_grep_scratch","search.grep").text;
			for (const output of [shellOut,grepOut]) expect(output).toContain("timeout on node-42");
			const text = `ATTACHMENTS_VERIFIED: shell=${shellOut.includes("timeout on node-42")} grep=${grepOut.includes("timeout on node-42")}`;
			yield { kind: "text_delta", text };
			yield { kind: "completed", response: { status: "completed", assistant_text: text, stop_reason: "stop" } };
			return;
		}

		const fallback = "Default response.";
		yield { kind: "text_delta", text: fallback };
		yield { kind: "completed", response: { status: "completed", assistant_text: fallback, stop_reason: "stop" } };
	}
}

test("real Playwright multi-format & 52 MiB chunked upload, direct-to-project upload, tool export/@scratch/shell/grep, real 70s TTL startup deletion & UI degradation", async ({ page }) => {
	test.setTimeout(testTime(180_000));

	const prevThreshold = process.env.NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES;
	const prevRetention = process.env.NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS;
	process.env.NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES = String(FIFTY_MIB);
	process.env.NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS = String(TTL_SECONDS);

	const nimblingsHome = process.env.NIMBLINGS_HOME!;
	const workspaceRoot = await mkdtemp(join(tmpdir(), "nimblings-att-e2e-ws-"));
	const fixtureDir = await mkdtemp(join(tmpdir(), "nimblings-att-e2e-fix-"));
	const globalConfigPath = join(nimblingsHome, "config.json");
	const skillUserHome = join(fixtureDir, "home");
	const trashDir = join(fixtureDir, "Trash");
	const viteCacheDir = join(await realpath(fixtureDir), "vite-cache");
	const adapter = new AttachmentE2eProviderAdapter();

	let appServer: StartedNimblingsWorkspaceServer | undefined;
	let webServer: StartedNimblingsWebServer | undefined;

	async function startStack(): Promise<string> {
		appServer = await startNimblingsWorkspaceServer({
			workspaceRoot,
			globalConfigPath,
			skillUserHome,
			trashDir,
			host: "127.0.0.1",
			port: 0,
			liveProviderCalls: false,
			modelAdapters: [adapter],
			modelLimits: { [MODEL_ID]: { image_input: true } },
			model: { provider_id: PROVIDER_ID, model_id: MODEL_ID },
			graphGeneratorModel: { provider_id: PROVIDER_ID, model_id: MODEL_ID },
		});
		webServer = await startNimblingsWebDevServer({
			sourceRoot: process.cwd(),
			liveUpdates: false,
			host: "127.0.0.1",
			port: 0,
			appServerUrl: appServer.url,
			cacheDir: viteCacheDir,
		});
		const address = webServer.httpServer?.address() as AddressInfo | null;
		if (!address || typeof address === "string") throw new Error("Web server failed to bind.");
		appServer.addTrustedHost(`127.0.0.1:${address.port}`);
		appServer.addTrustedHost(`localhost:${address.port}`);
		return `http://127.0.0.1:${address.port}`;
	}

	async function stopStack() {
		const w = webServer;
		const a = appServer;
		webServer = undefined;
		appServer = undefined;
		await page.goto("about:blank").catch(() => {});
		await Promise.allSettled([
			w ? Promise.race([w.close(), new Promise<void>(resolve => setTimeout(resolve, testTime(3_000)))]) : Promise.resolve(),
			a?.close() ?? Promise.resolve(),
		]);
	}

	// Prepare real fixture files of diverse formats and sizes
	const pngPath = join(fixtureDir, "café-ticket.png");
	const logContent = Buffer.from("2027-01-12T10:00:00Z INFO startup\n2027-01-12T10:00:05Z ERROR: timeout on node-42\n", "utf8");
	const logPath = join(fixtureDir, "app-error.log");
	const pdfContent = Buffer.concat([Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n", "utf8"), makePatternBuffer(128 * 1024, 7)]);
	const pdfPath = join(fixtureDir, "invoice-2027.pdf");
	const largeContent = makePatternBuffer(LARGE_FILE_BYTES, 19);
	const largePath = join(fixtureDir, "dataset-large.bin");
	const projectFileContent = Buffer.from("Direct project specification v1\nNo session copy expected.\n", "utf8");
	const projectFilePath = join(fixtureDir, "project-spec.txt");

	await mkdir(join(workspaceRoot, "uploads", "specs"), { recursive: true });
	await Promise.all([
		writeFile(pngPath, VALID_PNG),
		writeFile(logPath, logContent),
		writeFile(pdfPath, pdfContent),
		writeFile(largePath, largeContent),
		writeFile(projectFilePath, projectFileContent),
	]);

	const pngSha = sha256(VALID_PNG);
	const logSha = sha256(logContent);
	const pdfSha = sha256(pdfContent);
	const largeSha = sha256(largeContent);
	const projectSha = sha256(projectFileContent);

	try {
		let baseUrl = await startStack();
		const errors = attachDiagnostics(page, [410]);

		await page.goto(`${baseUrl}/ui`);
		await page.getByRole("button", { name: "New conversation" }).first().click();
		const composer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
		await expect(composer).toBeVisible();

		// 1. Direct-to-Project upload from chat composer (must NOT create a session artifact)
		await page.getByRole("button", { name: "Upload to project" }).click();
		await page.getByTestId("project-directory").fill("uploads/specs");
		await page.getByTestId("project-file-input").setInputFiles(projectFilePath);
		await expect(page.getByText("Uploaded to project")).toBeVisible({ timeout: testTime(15_000) });
		const directDiskPath = join(workspaceRoot, "uploads", "specs", "project-spec.txt");
		expect(sha256(await readFile(directDiskPath))).toBe(projectSha);
		expect(await listArtifactFiles(nimblingsHome)).toHaveLength(0);
		await page.getByRole("button", { name: /Insert path · uploads\/specs\/project-spec\.txt/ }).click();
		await expect(composer).toHaveValue(/uploads\/specs\/project-spec\.txt/);

		// 2. Upload 4 diverse session files (PNG image + log + PDF + 52 MiB binary) via real browser inputs
		await composer.fill("Inspect all attachments and verify uploads/specs/project-spec.txt");
		await page.getByTestId("session-file-input").setInputFiles([pngPath, logPath, pdfPath, largePath]);

		// Large-file retention warning must show 50 MiB and 70 seconds
		await expect(page.getByTestId("attachment-retention")).toBeVisible({ timeout: testTime(15_000) });
		await expect(page.getByTestId("attachment-retention")).toContainText("50 MiB");
		await expect(page.getByTestId("attachment-retention")).toContainText("70 seconds");

		// Wait until all 3 generic files finish chunked uploading (no active progress bars) and Send is enabled
		await expect(page.locator("progress[aria-label='File upload']")).toHaveCount(0, { timeout: testTime(60_000) });
		await expect(page.getByTestId("file-card")).toHaveCount(3, { timeout: testTime(15_000) });
		const sendButton = page.getByRole("button", { name: "Send", exact: true });
		await expect(sendButton).toBeEnabled({ timeout: testTime(15_000) });

		await sendButton.click();

		// Wait for Captain's real multi-step tool loop (attachment.list, attachment.export, file.read, image.read, search.grep @scratch, shell.exec @scratch)
		await expect(page.getByText("ATTACHMENTS_VERIFIED: shell=true grep=true")).toBeVisible({ timeout: testTime(30_000) });

		// Verify project export of PNG image is byte-for-byte identical
		const exportedPngPath = join(workspaceRoot, "exports", "café-ticket.png");
		expect(existsSync(exportedPngPath)).toBe(true);
		expect(sha256(await readFile(exportedPngPath))).toBe(pngSha);

		// Verify all 4 session artifacts are stored in canonical shard paths on disk with exact SHA-256 and sizes
		const artifactPaths = await listArtifactFiles(nimblingsHome);
		async function checkArtifact(id: string | undefined, hash: string, length: number, kind: string) {
			expect(id).toBeTruthy();
			const paths = artifactPaths.filter(path => basename(path) === id + ".artifact");
			expect(paths).toHaveLength(1);
			const path = paths[0]!;
			const session = dirname(dirname(path));
			const db = openReadonlySqliteDatabase(join(dirname(dirname(session)), "sessions", basename(session) + ".sqlite"));
			try {
				expect(db.prepare("SELECT artifact_kind FROM artifacts WHERE artifact_id=?").get(id!)).toEqual({ artifact_kind:kind });
			} finally { db.close(); }
			expect((await stat(path)).size).toBe(length);
			expect(sha256(await readFile(path))).toBe(hash);
			return path;
		}
		const largeArtifactPath = await checkArtifact(adapter.userIds.get(basename(largePath)),largeSha,LARGE_FILE_BYTES,"user_input_file");
		const publishedAtMs = (await stat(largeArtifactPath)).mtimeMs;
		const pngArtifactPath = await checkArtifact(adapter.userIds.get(basename(pngPath)),pngSha,VALID_PNG.length,"user_input_image");
		const logArtifactPath = await checkArtifact(adapter.userIds.get(basename(logPath)),logSha,logContent.length,"user_input_file");
		const pdfArtifactPath = await checkArtifact(adapter.userIds.get(basename(pdfPath)),pdfSha,pdfContent.length,"user_input_file");
		const snapshotPath = await checkArtifact(adapter.snapshotId,pngSha,VALID_PNG.length,"tool.image.read.snapshot");

		// Verify browser download link for invoice-2027.pdf streams exact bytes via Launcher proxy
		const pdfHref = await page.locator("a", { hasText: "invoice-2027.pdf" }).first().getAttribute("href");
		expect(pdfHref).toBeTruthy();
		const pdfDownload = await page.request.get(`${baseUrl}${pdfHref}`);
		expect(pdfDownload.status()).toBe(200);
		expect(pdfDownload.headers()["content-disposition"]).toContain("attachment");
		expect(sha256(await pdfDownload.body())).toBe(pdfSha);

		const largeHref = await page.locator("a", { hasText: "dataset-large.bin" }).first().getAttribute("href");
		expect(largeHref).toBeTruthy();
		const conversationUrl = page.url();

		// 3. Check Settings page shows effective retention policy (50 MiB, 70s override)
		await page.getByRole("button", { name: "Settings" }).click();
		await page.getByRole("button", { name: "Attachments" }).click();
		await expect(page.getByText(/On startup, Nimblings deletes session attachments of 50 MiB or more after 70 seconds\./)).toBeVisible({ timeout: testTime(15_000) });
		await expect(page.getByRole("spinbutton", { name: "Large file threshold (MiB)" })).toHaveValue("50");
		await expect(page.getByRole("spinbutton", { name: "Large file retention (days)" })).toHaveValue("7");

		// 4. Wait REAL 70+ seconds wall-clock for TTL expiration, then restart real Nimblings server!
		await page.goto("about:blank");
		const waitMs = Math.max(0, publishedAtMs + (TTL_SECONDS + 2) * 1000 - Date.now());
		await new Promise(resolve => setTimeout(resolve, waitMs));

		await stopStack();
		baseUrl = await startStack();

		// Poll until startup sweep completes and writes attachment-sweep-status.json
		const sweepStatusPath = join(nimblingsHome, "attachment-sweep-status.json");
		let sweepStatus: { deleted_count: number; freed_bytes: number } | undefined;
		const deadline = Date.now() + testTime(20_000);
		while (Date.now() < deadline) {
			if (existsSync(sweepStatusPath)) {
				const parsed = JSON.parse(await readFile(sweepStatusPath, "utf8")) as { deleted_count: number; freed_bytes: number };
				if (parsed.deleted_count >= 1) {
					sweepStatus = parsed;
					break;
				}
			}
			await new Promise(resolve => setTimeout(resolve, 250));
		}
		expect(sweepStatus).toBeDefined();
		expect(sweepStatus!.deleted_count).toBe(1);
		expect(sweepStatus!.freed_bytes).toBe(LARGE_FILE_BYTES);

		// Verify ON DISK: 52 MiB expired artifact is DELETED; small artifacts & direct project file SURVIVE
		expect(existsSync(largeArtifactPath)).toBe(false);
		expect(existsSync(pngArtifactPath)).toBe(true);
		expect(existsSync(logArtifactPath)).toBe(true);
		expect(existsSync(pdfArtifactPath)).toBe(true);
		expect(existsSync(directDiskPath)).toBe(true);

		// 5. Open restarted app in Chromium: verify cleanup banner, HTTP 410 Gone, and missing placeholder
		const restartedConversationUrl = conversationUrl.replace(/^http:\/\/127\.0\.0\.1:\d+/, baseUrl);
		await page.goto(restartedConversationUrl);
		await expect(page.getByTestId("attachment-sweep-banner")).toBeVisible({ timeout: testTime(15_000) });
		await expect(page.getByTestId("attachment-sweep-banner")).toContainText("Removed 1 expired attachment");
		await expect(page.getByTestId("attachment-sweep-banner")).toContainText("52 MiB freed");

		// Expired 52 MiB file renders as muted missing-attachment placeholder
		await expect(page.getByTestId("missing-attachment")).toHaveCount(1, { timeout: testTime(15_000) });
		await expect(page.getByTestId("missing-attachment").first()).toContainText("dataset-large.bin");
		await expect(page.getByTestId("missing-attachment").first()).toContainText("Expired or unavailable");

		// Direct HTTP fetch for expired large artifact returns 410 Gone
		const goneResp = await page.request.get(`${baseUrl}${largeHref}`);
		expect(goneResp.status()).toBe(410);

		// 6. Manually delete the historical PNG artifact from disk too, reload, and prove graceful degradation + continued chatting
		await unlink(pngArtifactPath);
		expect(existsSync(snapshotPath)).toBe(true);
		await page.reload();
		await expect(page.getByTestId("missing-attachment")).toHaveCount(2, { timeout: testTime(15_000) });

		// Send follow-up message in the same conversation — must NOT crash when historical image & file are missing!
		const reopenedComposer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
		await reopenedComposer.fill("Continue after cleanup");
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect(page.getByText(/RECOVERED_AFTER_MISSING: missing=[12]/)).toBeVisible({ timeout: testTime(20_000) });
		expect(adapter.observedMissingIds.length).toBeGreaterThanOrEqual(2);

		// Dismiss cleanup banner and verify dismissal persists across reload
		await page.getByRole("button", { name: "Dismiss cleanup notification" }).click();
		await expect(page.getByTestId("attachment-sweep-banner")).toHaveCount(0);
		await page.reload();
		await expect(page.getByText("ATTACHMENTS_VERIFIED: shell=true grep=true")).toBeVisible({ timeout: testTime(15_000) });
		await expect(page.getByTestId("attachment-sweep-banner")).toHaveCount(0);

		expect(errors).toEqual([]);
	} finally {
		await stopStack();
		if (prevThreshold === undefined) delete process.env.NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES;
		else process.env.NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES = prevThreshold;
		if (prevRetention === undefined) delete process.env.NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS;
		else process.env.NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS = prevRetention;
		await rm(workspaceRoot, { recursive: true, force: true });
		await rm(fixtureDir, { recursive: true, force: true });
	}
});
