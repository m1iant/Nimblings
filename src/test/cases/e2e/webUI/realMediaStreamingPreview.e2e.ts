import { testTime } from "../../../support/common/testTime";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";

import { expect, type Page } from "@playwright/test";
import jpeg from "jpeg-js";
import { startNimblingsWebDevServer, type StartedNimblingsWebServer } from "../../../../launcher/productDevServer";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { test } from "../../../support/e2e/browserTest";

const execFileAsync = promisify(execFile);
const PROVIDER_ID = "fake-real-media-e2e";
const MODEL_ID = "deterministic";

// ---------------------------------------------------------------------------
// Real media fixture generators (native arm64 Playwright ffmpeg + pure TS + macOS afconvert)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const out = Buffer.allocUnsafe(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, 4, "ascii");
	out.set(data, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

function encodePngRgb(width: number, height: number, rgb: Uint8Array): Buffer {
	const raw = Buffer.allocUnsafe((width * 3 + 1) * height);
	for (let y = 0; y < height; y++) {
		const rowOffset = y * (width * 3 + 1);
		raw[rowOffset] = 0; // filter: None
		raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), rowOffset + 1);
	}
	const ihdr = Buffer.allocUnsafe(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw, { level: 1 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function makeSolidFrameJpeg(
	width: number,
	height: number,
	color: readonly [number, number, number],
	progressRatio: number,
): Buffer {
	const rgba = Buffer.allocUnsafe(width * height * 4);
	const barYStart = height - 28;
	const barYEnd = height - 10;
	const barXEnd = Math.max(10, Math.round((width - 20) * progressRatio));
	for (let y = 0; y < height; y++) {
		const inBarY = y >= barYStart && y < barYEnd;
		for (let x = 0; x < width; x++) {
			const idx = (y * width + x) * 4;
			if (inBarY && x >= 10 && x < barXEnd) {
				rgba[idx] = 255;
				rgba[idx + 1] = 255;
				rgba[idx + 2] = 255;
			} else {
				rgba[idx] = color[0];
				rgba[idx + 1] = color[1];
				rgba[idx + 2] = color[2];
			}
			rgba[idx + 3] = 255;
		}
	}
	return Buffer.from(jpeg.encode({ data: rgba, width, height }, 80).data);
}

function makeMultiColorPng(width: number, height: number): Buffer {
	const rgb = new Uint8Array(width * height * 3);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const idx = (y * width + x) * 3;
			const left = x < width / 2;
			const top = y < height / 2;
			rgb[idx] = left ? 229 : 30;
			rgb[idx + 1] = top ? 160 : 60;
			rgb[idx + 2] = !left ? 229 : 53;
		}
	}
	return encodePngRgb(width, height, rgb);
}

function makeRealJpeg(width: number, height: number): Buffer {
	const rgba = Buffer.alloc(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const idx = (y * width + x) * 4;
			rgba[idx] = Math.round((x / width) * 255);
			rgba[idx + 1] = Math.round((y / height) * 255);
			rgba[idx + 2] = 140;
			rgba[idx + 3] = 255;
		}
	}
	return Buffer.from(jpeg.encode({ data: rgba, width, height }, 85).data);
}

function makeMelodyWav(durationSec: number, sampleRate = 22050): Buffer {
	const channels = 2;
	const numFrames = Math.round(durationSec * sampleRate);
	const dataSize = numFrames * channels * 2;
	const buf = Buffer.allocUnsafe(44 + dataSize);
	buf.write("RIFF", 0);
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write("WAVE", 8);
	buf.write("fmt ", 12);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(channels, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * channels * 2, 28);
	buf.writeUInt16LE(channels * 2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36);
	buf.writeUInt32LE(dataSize, 40);
	const notes = [440, 554.37, 659.25, 880];
	for (let i = 0; i < numFrames; i++) {
		const t = i / sampleRate;
		const freq = notes[Math.floor((t / durationSec) * notes.length) % notes.length]!;
		const sample = Math.round(Math.sin(2 * Math.PI * freq * t) * 12000);
		const off = 44 + i * 4;
		buf.writeInt16LE(sample, off);
		buf.writeInt16LE(sample, off + 2);
	}
	return buf;
}

function makeMultiPagePdf(): Buffer {
	const pages = [
		{ title: "Page 1: Nimblings Streaming Media Report", color: "0.85 0.22 0.21" },
		{ title: "Page 2: HTTP Range Delivery Verification", color: "0.18 0.56 0.27" },
		{ title: "Page 3: Multi-Page PDF Render Complete", color: "0.12 0.45 0.85" },
	];
	const objects: string[] = [];
	// 1: Catalog, 2: Pages, 3: Helvetica Font
	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	const pageObjIds = pages.map((_, idx) => 4 + idx * 2);
	objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>\nendobj\n`);
	objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
	pages.forEach((page, idx) => {
		const pageId = 4 + idx * 2;
		const streamId = pageId + 1;
		const stream = `${page.color} rg 36 680 540 60 re f 1 1 1 rg BT /F1 18 Tf 52 704 Td (${page.title}) Tj ET\n0 0 0 rg BT /F1 12 Tf 52 630 Td (Section ${idx + 1} of ${pages.length} - verified real PDF content.) Tj ET\n`;
		objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>\nendobj\n`);
		objects.push(`${streamId} 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`);
	});
	const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "utf8")];
	const offsets: number[] = [0];
	let pos = chunks[0]!.length;
	for (const obj of objects) {
		offsets.push(pos);
		const b = Buffer.from(obj, "utf8");
		chunks.push(b);
		pos += b.length;
	}
	const xrefPos = pos;
	const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
	for (let i = 1; i <= objects.length; i++) {
		xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
	}
	const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	chunks.push(Buffer.from(xrefLines.join("") + trailer, "utf8"));
	return Buffer.concat(chunks);
}

async function resolvePlaywrightFfmpeg(): Promise<string> {
	const cacheRoots = [
		...(process.env.PLAYWRIGHT_BROWSERS_PATH ? [process.env.PLAYWRIGHT_BROWSERS_PATH] : []),
		join(homedir(), "Library", "Caches", "ms-playwright"),
		join(homedir(), ".cache", "ms-playwright"),
	];
	for (const root of cacheRoots) {
		if (!existsSync(root)) continue;
		const dirs = await readdir(root);
		for (const dir of dirs) {
			if (!dir.startsWith("ffmpeg-")) continue;
			for (const bin of ["ffmpeg-mac", "ffmpeg-linux", "ffmpeg-win64.exe"]) {
				const candidate = join(root, dir, bin);
				if (existsSync(candidate)) return candidate;
			}
		}
	}
	return "ffmpeg";
}

/**
 * Generates a real 16-second VP8 WebM video (320x240, 10 fps) with distinct
 * solid color chapters:
 *   0-4s:  Red    (229, 57, 53)
 *   4-8s:  Green  (67, 160, 71)
 *   8-12s: Blue   (30, 136, 229)
 *   12-16s: Yellow (253, 216, 53)
 */
async function generateRealLongWebm(outputPath: string): Promise<void> {
	const ffmpegPath = await resolvePlaywrightFfmpeg();
	const width = 320;
	const height = 240;
	const fps = 10;
	const durationSec = 16;
	const totalFrames = fps * durationSec;
	const chapters: readonly (readonly [number, number, number])[] = [
		[229, 57, 53],   // 0-4s Red
		[67, 160, 71],   // 4-8s Green
		[30, 136, 229],  // 8-12s Blue
		[253, 216, 53],  // 12-16s Yellow
	];

	await new Promise<void>((resolve, reject) => {
		const child = spawn(
			ffmpegPath,
			[
				"-y",
				"-f", "image2pipe",
				"-vcodec", "mjpeg",
				"-r", String(fps),
				"-i", "pipe:0",
				"-c:v", "libvpx",
				"-deadline", "realtime",
				"-cpu-used", "8",
				"-b:v", "500k",
				"-g", String(fps * 2),
				outputPath,
			],
			{ stdio: ["pipe", "ignore", "pipe"] },
		);
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
		child.on("error", reject);
		child.on("close", code => {
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
		});
		(async () => {
			try {
				// Pre-encode one animated frame per second (16 frames) and repeat across 10 fps = 16s.
				const secondFrames = Array.from({ length: durationSec }, (_, sec) => {
					const chapter = chapters[Math.min(chapters.length - 1, Math.floor(sec / 4))]!;
					return makeSolidFrameJpeg(width, height, chapter, (sec + 1) / durationSec);
				});
				for (let f = 0; f < totalFrames; f++) {
					const frame = secondFrames[Math.floor(f / fps)]!;
					if (!child.stdin.write(frame)) {
						await new Promise<void>(r => child.stdin.once("drain", r));
					}
				}
				child.stdin.end();
			} catch (err) {
				child.kill();
				reject(err);
			}
		})();
	});
}

async function sampleVideoCenterRgb(page: Page, selector: string): Promise<{ r: number; g: number; b: number }> {
	return await page.locator(selector).evaluate((el) => {
		const video = el as HTMLVideoElement;
		const canvas = document.createElement("canvas");
		canvas.width = video.videoWidth || 320;
		canvas.height = video.videoHeight || 240;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("2d context unavailable");
		ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
		const pixel = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data;
		return { r: pixel[0]!, g: pixel[1]!, b: pixel[2]! };
	});
}

function attachDiagnostics(page: Page) {
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(`pageerror: ${error.message}`));
	page.on("console", msg => {
		const text = msg.text();
		if (msg.type() !== "error" || text.includes("ResizeObserver")) return;
		errors.push(`console.error: ${text}`);
	});
	return errors;
}

let workspaceRoot = "";
let fixtureDir = "";
let appServer: StartedNimblingsWorkspaceServer | undefined;
let webServer: StartedNimblingsWebServer | undefined;
let baseUrl = "";
let hasMacAfconvert = false;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
	test.setTimeout(testTime(90_000));
	workspaceRoot = await mkdtemp(join(tmpdir(), "nimblings-real-media-ws-"));
	fixtureDir = await mkdtemp(join(tmpdir(), "nimblings-real-media-fx-"));
	await mkdir(join(workspaceRoot, "media"), { recursive: true });
	await mkdir(join(workspaceRoot, "audio"), { recursive: true });
	await mkdir(join(workspaceRoot, "images"), { recursive: true });
	await mkdir(join(workspaceRoot, "docs"), { recursive: true });
	await mkdir(join(workspaceRoot, "reports"), { recursive: true });

	// 1. Real 16-second animated VP8 WebM video (+ Matroska .mkv EBML copy + corrupt-codec WebM for bounded recovery test)
	const videoPath = join(workspaceRoot, "media", "long-demo.webm");
	await generateRealLongWebm(videoPath);
	const mkvPath = join(workspaceRoot, "media", "clip.mkv");
	await copyFile(videoPath, mkvPath);
	await writeFile(
		join(workspaceRoot, "media", "corrupt-codec.webm"),
		Buffer.concat([
			Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
			Buffer.from("webm"),
			Buffer.alloc(1024, 0xfe),
		]),
	);

	// 2. Real 6-second stereo melody WAV (+ FLAC via native macOS afconvert when available)
	const wavPath = join(workspaceRoot, "audio", "melody.wav");
	await writeFile(wavPath, makeMelodyWav(6, 48000));
	if (process.platform === "darwin" && existsSync("/usr/bin/afconvert")) {
		await execFileAsync("/usr/bin/afconvert", ["-f", "flac", "-d", "flac", wavPath, join(workspaceRoot, "audio", "lossless.flac")]);
		hasMacAfconvert = true;
	}

	// 3. Real raster PNG, JPEG, and vector SVG
	await writeFile(join(workspaceRoot, "images", "palette.png"), makeMultiColorPng(320, 240));
	await writeFile(join(workspaceRoot, "images", "photo.jpg"), makeRealJpeg(320, 240));
	await writeFile(
		join(workspaceRoot, "images", "graphic.svg"),
		`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240"><rect width="320" height="240" fill="#1e88e5"/><circle cx="160" cy="120" r="70" fill="#fdd835"/></svg>`,
	);

	// 4. Real 3-page PDF & interactive sandboxed HTML
	const pdfBytes = makeMultiPagePdf();
	await writeFile(join(workspaceRoot, "docs", "multi-page-report.pdf"), pdfBytes);
	await writeFile(join(fixtureDir, "uploaded-report.pdf"), pdfBytes);
	await writeFile(
		join(workspaceRoot, "reports", "interactive.html"),
		`<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:system-ui;background:#0f172a;color:#e2e8f0;padding:32px}h1{color:#38bdf8}</style></head><body><h1 id="heading">Interactive Fullscreen HTML Report</h1><p id="status">ready</p></body></html>`,
	);

	const adapter = new FakeProviderAdapter({
		id: PROVIDER_ID,
		scripts: [
			{
				script_id: "share_media_links",
				match: { contains_text: "Show me the media links" },
				events: [
					{
						kind: "text_delta",
						text: [
							"Here are the generated workspace files:",
							"- Video: [long-demo.webm](media/long-demo.webm)",
							"- Audio: [melody.wav](audio/melody.wav)",
							"- Image: [palette.png](images/palette.png)",
							"- PDF: [multi-page-report.pdf](docs/multi-page-report.pdf)",
							"- HTML: [interactive.html](reports/interactive.html)",
						].join("\n"),
					},
				],
			},
			{
				script_id: "ack_media_upload",
				match: { contains_text: "Inspect uploaded video and pdf" },
				events: [{ kind: "text_delta", text: "Received your media attachments." }],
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

test("chat links jump to Files tree location (fullscreen only for HTML/PDF) and stream real 16s video with Range seek + pixel verification", async ({ page }) => {
	test.setTimeout(testTime(60_000));
	const errors = attachDiagnostics(page);
	const mediaResponses: Array<{ url: string; status: number; contentType: string | null; disposition: string | null; csp: string | null }> = [];
	page.on("response", (res) => {
		if (res.url().includes("?preview=1&token=")) {
			mediaResponses.push({
				url: res.url(),
				status: res.status(),
				contentType: res.headers()["content-type"] ?? null,
				disposition: res.headers()["content-disposition"] ?? null,
				csp: res.headers()["content-security-policy"] ?? null,
			});
		}
	});

	await page.goto(`${baseUrl}/ui`);
	await page.getByRole("button", { name: "New conversation" }).first().click();
	const composer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
	await expect(composer).toBeVisible({ timeout: testTime(15_000) });
	await composer.fill("Show me the media links");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Here are the generated workspace files:")).toBeVisible({ timeout: testTime(15_000) });

	// Verify chat link hrefs route to Files location, with fullscreen=1 ONLY for HTML/PDF
	const videoLink = page.getByRole("link", { name: "long-demo.webm" });
	const audioLink = page.getByRole("link", { name: "melody.wav" });
	const imageLink = page.getByRole("link", { name: "palette.png" });
	const pdfLink = page.getByRole("link", { name: "multi-page-report.pdf" });
	const htmlLink = page.getByRole("link", { name: "interactive.html" });

	expect(await videoLink.getAttribute("href")).toMatch(/^\/ui\?files=1&file=media%2Flong-demo\.webm/);
	expect(await videoLink.getAttribute("href")).not.toContain("fullscreen=1");
	expect(await audioLink.getAttribute("href")).not.toContain("fullscreen=1");
	expect(await imageLink.getAttribute("href")).not.toContain("fullscreen=1");
	expect(await pdfLink.getAttribute("href")).toContain("fullscreen=1");
	expect(await htmlLink.getAttribute("href")).toContain("fullscreen=1");

	// 1. Click video link in chat -> jumps to Files tree location (NOT fullscreen) & streams real 16s video
	await videoLink.click();
	await page.waitForURL(/files=1.*file=media%2Flong-demo\.webm/, { timeout: testTime(15_000) });
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toHaveCount(0);

	// Verify sidebar auto-expanded & revealed the exact file row inside the scroll viewport
	const videoTreeRow = page.locator('.files-tree .files-row[data-path="media/long-demo.webm"]');
	await expect(videoTreeRow).toBeVisible({ timeout: testTime(15_000) });
	await expect(videoTreeRow).toBeInViewport({ timeout: testTime(15_000) });
	await expect(videoTreeRow).toHaveAttribute("aria-current", "page");

	// Verify real <video> streaming, duration, dimensions, playback, and visual canvas pixels before & after seek
	const videoEl = page.locator('[data-testid="workspace-file-video"] video');
	await expect(videoEl).toBeVisible({ timeout: testTime(15_000) });
	const videoSrc = await videoEl.getAttribute("src");
	expect(videoSrc).toMatch(/^\/workspace\/explorer\/files\/media\/long-demo\.webm\?preview=1&token=/);

	// Verify explicit nonzero HTTP Range delivery matches exact bytes on disk
	const diskVideoBytes = await readFile(join(workspaceRoot, "media", "long-demo.webm"));
	const midStart = Math.min(4096, Math.floor(diskVideoBytes.length / 2));
	const midEnd = Math.min(midStart + 4095, diskVideoBytes.length - 1);
	const explorerRangeRes = await page.request.get(`${baseUrl}${videoSrc!}`, {
		headers: { Range: `bytes=${midStart}-${midEnd}` },
	});
	expect(explorerRangeRes.status()).toBe(206);
	expect(explorerRangeRes.headers()["content-range"]).toBe(`bytes ${midStart}-${midEnd}/${diskVideoBytes.length}`);
	expect(Buffer.from(await explorerRangeRes.body())).toEqual(diskVideoBytes.subarray(midStart, midEnd + 1));

	await page.waitForFunction(() => {
		const v = document.querySelector<HTMLVideoElement>('[data-testid="workspace-file-video"] video');
		return Boolean(v && v.readyState >= 2 && Number.isFinite(v.duration) && v.duration >= 15 && v.videoWidth === 320 && v.videoHeight === 240);
	}, undefined, { timeout: testTime(15_000) });

	// Play at ~0.5s (Red chapter) and verify visual pixel color
	await videoEl.evaluate(async (el) => {
		const v = el as HTMLVideoElement;
		v.muted = true;
		v.currentTime = 0.5;
		await v.play();
	});
	await page.waitForFunction(() => {
		const v = document.querySelector<HTMLVideoElement>('[data-testid="workspace-file-video"] video');
		return Boolean(v && v.currentTime >= 0.7 && v.readyState >= 2 && !v.error);
	}, undefined, { timeout: testTime(15_000) });
	const redFrame = await sampleVideoCenterRgb(page, '[data-testid="workspace-file-video"] video');
	expect(redFrame.r).toBeGreaterThan(170);
	expect(redFrame.g).toBeLessThan(100);
	expect(redFrame.b).toBeLessThan(100);

	// Seek far ahead to t = 10.0s (Blue chapter) -> proves HTTP Range seek + visual frame change
	await videoEl.evaluate(async (el) => {
		const v = el as HTMLVideoElement;
		v.pause();
		await new Promise<void>((resolve, reject) => {
			v.addEventListener("seeked", () => resolve(), { once: true });
			v.addEventListener("error", () => reject(new Error("video seek error")), { once: true });
			v.currentTime = 10.0;
		});
	});
	const blueFrame = await sampleVideoCenterRgb(page, '[data-testid="workspace-file-video"] video');
	expect(blueFrame.b).toBeGreaterThan(170);
	expect(blueFrame.r).toBeLessThan(100);

	// Verify streaming HTTP 206 Partial Content Range response was served
	expect(mediaResponses.some(r => r.url.includes("long-demo.webm") && r.status === 206 && r.contentType === "video/webm")).toBe(true);

	// 2. Return to Chat via ← Chat and click HTML link -> enters Fullscreen directly, Esc exits to Files tree
	await page.locator(".files-chat").first().click();
	await expect(htmlLink).toBeVisible({ timeout: testTime(15_000) });
	await htmlLink.click();
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toBeVisible({ timeout: testTime(15_000) });
	await expect(page.frameLocator('[data-testid="workspace-file-html"]').locator("#heading")).toHaveText("Interactive Fullscreen HTML Report");
	await page.keyboard.press("Escape");
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toHaveCount(0);
	expect(page.url()).not.toContain("fullscreen=1");
	await expect(page.locator('.files-tree .files-row[data-path="reports/interactive.html"]')).toBeVisible();

	// 3. Return to Chat and click PDF link -> enters Fullscreen directly with real 3-page PDF streaming URL & non-sandbox CSP
	await page.locator(".files-chat").first().click();
	await expect(pdfLink).toBeVisible({ timeout: testTime(15_000) });
	await pdfLink.click();
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toBeVisible({ timeout: testTime(15_000) });
	const pdfFrame = page.getByTestId("workspace-file-pdf");
	await expect(pdfFrame).toBeVisible({ timeout: testTime(15_000) });
	const pdfSrc = await pdfFrame.getAttribute("src");
	expect(pdfSrc).toMatch(/^\/workspace\/explorer\/files\/docs\/multi-page-report\.pdf\?preview=1&token=/);
	const pdfBox = await pdfFrame.boundingBox();
	expect(pdfBox && pdfBox.width > 500 && pdfBox.height > 400).toBe(true);
	const pdfDirect = await page.request.get(`${baseUrl}${pdfSrc!}`, {
		headers: { Range: "bytes=0-63" },
	});
	expect(pdfDirect.status()).toBe(206);
	expect(pdfDirect.headers()["content-type"]).toBe("application/pdf");
	expect(pdfDirect.headers()["content-disposition"]).toContain("inline;");
	expect(pdfDirect.headers()["content-security-policy"]).toBe("frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
	expect((await pdfDirect.body()).toString("utf8").startsWith("%PDF-1.4")).toBe(true);
	await page.keyboard.press("Escape");
	await expect(page.locator('.workspace-file-page[data-fullscreen="true"]')).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("plays real audio formats (WAV/FLAC) & MKV video, decodes real images (PNG/JPEG/SVG), and streams uploaded video & PDF chat attachments via ?inline=1", async ({ page }) => {
	test.setTimeout(testTime(60_000));
	const errors = attachDiagnostics(page);

	// 1. Audio formats: WAV (+ FLAC when encoded on macOS)
	const audioCases: Array<{ path: string; expectedMime: string }> = [
		{ path: "audio/melody.wav", expectedMime: "audio/wav" },
		...(hasMacAfconvert ? [{ path: "audio/lossless.flac", expectedMime: "audio/flac" }] : []),
	];
	for (const audioCase of audioCases) {
		await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent(audioCase.path)}`);
		const audioEl = page.locator('[data-testid="workspace-file-audio"] audio');
		await expect(audioEl).toBeVisible({ timeout: testTime(15_000) });
		await page.waitForFunction(() => {
			const a = document.querySelector<HTMLAudioElement>('[data-testid="workspace-file-audio"] audio');
			return Boolean(a && a.readyState >= 2 && Number.isFinite(a.duration) && a.duration >= 5.5 && !a.error);
		}, undefined, { timeout: testTime(15_000) });
		// Actually play, verify clock advances, then seek to 3.5s and verify resumed playback
		await audioEl.evaluate(async (el) => {
			const a = el as HTMLAudioElement;
			a.muted = true;
			await a.play();
		});
		await page.waitForFunction(() => {
			const a = document.querySelector<HTMLAudioElement>('[data-testid="workspace-file-audio"] audio');
			return Boolean(a && a.currentTime >= 0.15 && !a.error);
		}, undefined, { timeout: testTime(10_000) });
		await audioEl.evaluate(async (el) => {
			const a = el as HTMLAudioElement;
			await new Promise<void>((resolve, reject) => {
				a.addEventListener("seeked", () => resolve(), { once: true });
				a.addEventListener("error", () => reject(new Error("audio seek error")), { once: true });
				a.currentTime = 3.5;
			});
		});
		await page.waitForFunction(() => {
			const a = document.querySelector<HTMLAudioElement>('[data-testid="workspace-file-audio"] audio');
			return Boolean(a && a.currentTime >= 3.65 && !a.error);
		}, undefined, { timeout: testTime(10_000) });
		await audioEl.evaluate((el) => (el as HTMLAudioElement).pause());
	}

	// 1b. Expanded Matroska (.mkv) container with VP8 stream
	await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent("media/clip.mkv")}`);
	const mkvVideo = page.locator('[data-testid="workspace-file-video"] video');
	await expect(mkvVideo).toBeVisible({ timeout: testTime(15_000) });
	await page.waitForFunction(() => {
		const v = document.querySelector<HTMLVideoElement>('[data-testid="workspace-file-video"] video');
		return Boolean(v && v.readyState >= 2 && v.duration >= 15 && v.videoWidth === 320 && !v.error);
	}, undefined, { timeout: testTime(15_000) });

	// 1c. Corrupt-codec WebM with valid EBML+webm header must bound media-token recovery (no infinite loop) and show fallback
	let corruptTokenRequests = 0;
	const countCorruptTokens = (req: { url(): string; method(): string }) => {
		if (req.method() === "POST" && req.url().includes("/workspace/explorer/media-token")) {
			corruptTokenRequests++;
		}
	};
	page.on("request", countCorruptTokens);
	await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent("media/corrupt-codec.webm")}`);
	await expect(page.getByText("This video format cannot be played in this browser. Download this file to open it.")).toBeVisible({
		timeout: testTime(15_000),
	});
	page.off("request", countCorruptTokens);
	expect(corruptTokenRequests).toBeLessThanOrEqual(2);

	// 2. Raster images (PNG & JPEG via streaming media URL) and SVG (sandboxed canvas rasterization)
	for (const imgPath of ["images/palette.png", "images/photo.jpg"]) {
		await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent(imgPath)}`);
		const imgEl = page.locator(".workspace-image-view img");
		await expect(imgEl).toBeVisible({ timeout: testTime(15_000) });
		expect(await imgEl.getAttribute("src")).toContain("?preview=1&token=");
		await page.waitForFunction(() => {
			const img = document.querySelector<HTMLImageElement>(".workspace-image-view img");
			return Boolean(img && img.complete && img.naturalWidth === 320 && img.naturalHeight === 240);
		}, undefined, { timeout: testTime(15_000) });
	}
	await page.goto(`${baseUrl}/ui?files=1&file=${encodeURIComponent("images/graphic.svg")}`);
	const svgImg = page.locator(".workspace-image-view img");
	await expect(svgImg).toBeVisible({ timeout: testTime(15_000) });
	expect(await svgImg.getAttribute("src")).toMatch(/^blob:/);
	await page.waitForFunction(() => {
		const img = document.querySelector<HTMLImageElement>(".workspace-image-view img");
		return Boolean(img && img.complete && img.naturalWidth >= 320 && img.naturalHeight >= 240);
	}, undefined, { timeout: testTime(15_000) });

	// 3. Session Attachment ?inline=1 streaming for real 16s video + 3-page PDF
	const attachmentInlineResponses: Array<{ url: string; status: number; contentType: string | null }> = [];
	page.on("response", (res) => {
		if (res.url().includes("/artifacts/") && res.url().includes("inline=1")) {
			attachmentInlineResponses.push({
				url: res.url(),
				status: res.status(),
				contentType: res.headers()["content-type"] ?? null,
			});
		}
	});

	await page.goto(`${baseUrl}/ui`);
	await page.getByRole("button", { name: "New conversation" }).first().click();
	const composer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
	await expect(composer).toBeVisible({ timeout: testTime(15_000) });
	await composer.fill("Inspect uploaded video and pdf");
	await page.getByTestId("session-file-input").setInputFiles([
		join(workspaceRoot, "media", "long-demo.webm"),
		join(fixtureDir, "uploaded-report.pdf"),
	]);
	await expect(page.locator("progress[aria-label='File upload']")).toHaveCount(0, { timeout: testTime(30_000) });
	await expect(page.getByTestId("file-card")).toHaveCount(2, { timeout: testTime(15_000) });
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Received your media attachments.")).toBeVisible({ timeout: testTime(15_000) });

	await page.getByRole("link", { name: "long-demo.webm" }).first().click();
	await page.waitForURL(/files=1.*attachment=/, { timeout: testTime(15_000) });
	const attVideo = page.locator('[data-testid="workspace-file-video"] video');
	await expect(attVideo).toBeVisible({ timeout: testTime(15_000) });
	const attVideoSrc = await attVideo.getAttribute("src");
	expect(attVideoSrc).toMatch(/^\/sessions\/.+\/artifacts\/.+\/content\?inline=1$/);

	// Verify HTTP-level Artifact ?inline=1 nonzero byte Range returns exact source bytes
	const sourceVideoBytes = await readFile(join(workspaceRoot, "media", "long-demo.webm"));
	const attRangeStart = Math.min(4096, Math.floor(sourceVideoBytes.length / 2));
	const attRangeEnd = Math.min(attRangeStart + 4095, sourceVideoBytes.length - 1);
	const attRangeRes = await page.request.get(`${baseUrl}${attVideoSrc!}`, {
		headers: { Range: `bytes=${attRangeStart}-${attRangeEnd}` },
	});
	expect(attRangeRes.status()).toBe(206);
	expect(attRangeRes.headers()["content-range"]).toBe(`bytes ${attRangeStart}-${attRangeEnd}/${sourceVideoBytes.length}`);
	expect(Buffer.from(await attRangeRes.body())).toEqual(sourceVideoBytes.subarray(attRangeStart, attRangeEnd + 1));

	await page.waitForFunction(() => {
		const v = document.querySelector<HTMLVideoElement>('[data-testid="workspace-file-video"] video');
		return Boolean(v && v.readyState >= 2 && v.duration >= 15 && v.videoWidth === 320 && v.videoHeight === 240);
	}, undefined, { timeout: testTime(15_000) });

	// Seek attachment video to t = 10s (Blue chapter) and verify HTTP 206 streaming + visual pixels
	await attVideo.evaluate(async (el) => {
		const v = el as HTMLVideoElement;
		v.muted = true;
		await new Promise<void>((resolve, reject) => {
			v.addEventListener("seeked", () => resolve(), { once: true });
			v.addEventListener("error", () => reject(new Error("attachment video seek error")), { once: true });
			v.currentTime = 10.0;
		});
	});
	const attBlue = await sampleVideoCenterRgb(page, '[data-testid="workspace-file-video"] video');
	expect(attBlue.b).toBeGreaterThan(170);
	expect(attBlue.r).toBeLessThan(100);
	expect(attachmentInlineResponses.some(r => r.status === 206 && r.contentType === "video/webm")).toBe(true);

	// Switch to uploaded-report.pdf in sidebar and verify streaming ?inline=1 PDF iframe
	const attachmentsSection = page.getByTestId("files-attachments-section");
	await attachmentsSection.getByRole("link", { name: /uploaded-report\.pdf/ }).click();
	const attPdf = page.getByTestId("workspace-file-pdf");
	await expect(attPdf).toBeVisible({ timeout: testTime(15_000) });
	expect(await attPdf.getAttribute("src")).toMatch(/^\/sessions\/.+\/artifacts\/.+\/content\?inline=1$/);
	expect(errors).toEqual([]);
});
