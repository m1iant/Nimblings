import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveStrictMediaPreview } from "../../../../../core";
import { matchesMediaSignature } from "../../../../../server/http/mediaSignature";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";

const VALID_PDF = Buffer.from(
	"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n%%EOF\n",
	"utf8",
);

const VALID_PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const VALID_WEBM = Buffer.concat([
	Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
	Buffer.from("webm"),
	Buffer.alloc(4096, 0x42),
]);

const VALID_FLAC = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(1024, 0x11)]);

describe("media signature & strict MIME registry", () => {
	it("rejects active formats (html/svg) and validates passive media magic bytes", () => {
		expect(resolveStrictMediaPreview("index.html")).toBeUndefined();
		expect(resolveStrictMediaPreview("vector.svg")).toBeUndefined();
		expect(resolveStrictMediaPreview("notes.txt")).toBeUndefined();

		const pdf = resolveStrictMediaPreview("doc.pdf");
		expect(pdf).toEqual({ kind: "pdf", mime: "application/pdf" });
		expect(matchesMediaSignature(VALID_PDF, pdf!)).toBe(true);
		expect(matchesMediaSignature(Buffer.from("<html>not pdf</html>"), pdf!)).toBe(false);

		const webm = resolveStrictMediaPreview("clip.webm");
		expect(webm).toEqual({ kind: "video", mime: "video/webm" });
		expect(matchesMediaSignature(VALID_WEBM, webm!)).toBe(true);
		expect(matchesMediaSignature(Buffer.from("RIFF....WAVE"), webm!)).toBe(false);

		const flac = resolveStrictMediaPreview("song.flac");
		expect(flac).toEqual({ kind: "audio", mime: "audio/flac" });
		expect(matchesMediaSignature(VALID_FLAC, flac!)).toBe(true);
		expect(matchesMediaSignature(Buffer.from("not flac"), flac!)).toBe(false);

		// Strict MIME mismatch & active extension rejection
		expect(resolveStrictMediaPreview("doc.pdf", "text/html")).toBeUndefined();
		expect(resolveStrictMediaPreview("doc.pdf", "application/octet-stream")).toEqual(pdf);
		expect(resolveStrictMediaPreview("clip.mp4", "video/webm")).toBeUndefined();
		expect(resolveStrictMediaPreview("page.html", "image/png")).toBeUndefined();
		expect(resolveStrictMediaPreview("icon.svg", "image/png")).toBeUndefined();
		expect(resolveStrictMediaPreview("clip.ogv", "application/ogg")).toEqual({ kind: "video", mime: "video/ogg" });
		// Stricter container signatures reject bare EBML without webm/matroska or bare ftyp without known brands
		expect(matchesMediaSignature(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]), webm!)).toBe(false);
		const avif = resolveStrictMediaPreview("photo.avif");
		expect(matchesMediaSignature(Buffer.from("\x00\x00\x00\x14ftypisom\x00\x00\x00\x00"), avif!)).toBe(false);
		expect(matchesMediaSignature(Buffer.from("\x00\x00\x00\x14ftypavif\x00\x00\x00\x00"), avif!)).toBe(true);
	});
});

describe("workspaceExplorerRoutes streaming media tickets", () => {
	let root = "";
	let server: Server | undefined;
	let handler: ReturnType<typeof createWorkspaceExplorerRouteHandler> | undefined;

	afterEach(async () => {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		server = undefined;
		await handler?.close();
		handler = undefined;
		if (root) await rm(root, { recursive: true, force: true });
		root = "";
	});

	async function startServer(options?: { now?: () => number; authSession?: () => string | undefined }) {
		root = await mkdtemp(join(tmpdir(), "nimblings-media-route-"));
		await mkdir(join(root, "media"), { recursive: true });
		await writeFile(join(root, "media", "doc.pdf"), VALID_PDF);
		await writeFile(join(root, "media", "clip.webm"), VALID_WEBM);
		await writeFile(join(root, "media", "song.flac"), VALID_FLAC);
		await writeFile(join(root, "media", "pic.png"), VALID_PNG);
		await writeFile(join(root, "media", "spoof.pdf"), "<html><script>alert(1)</script></html>");
		await writeFile(join(root, "media", "page.html"), "<!doctype html><h1>hi</h1>");
		await writeFile(join(root, "media", "icon.svg"), "<svg></svg>");

		const trustedHosts = new Set<string>();
		handler = createWorkspaceExplorerRouteHandler({
			projectRoot: root,
			trustedHosts,
			now: options?.now,
			authSessionId: options?.authSession ? () => options.authSession?.() : undefined,
		});
		server = createServer(async (req, res) => {
			if (!(await handler!(req, res))) {
				res.writeHead(404);
				res.end();
			}
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const host = `127.0.0.1:${port}`;
		trustedHosts.add(host);
		return `http://${host}`;
	}

	it("issues media tickets with HTTP Range 206, HEAD, inline disposition, and distinct PDF vs passive-media CSP", async () => {
		const baseUrl = await startServer();

		const postHeaders = { "X-Nimblings-Explorer": "1", "Content-Type": "application/json", Origin: baseUrl };

		// PDF ticket -> non-sandbox PDF CSP + inline disposition
		const pdfTokenRes = await fetch(`${baseUrl}/workspace/explorer/media-token`, {
			method: "POST",
			headers: postHeaders,
			body: JSON.stringify({ path: "media/doc.pdf" }),
		});
		expect(pdfTokenRes.status).toBe(200);
		const pdfTicket = (await pdfTokenRes.json()) as { url: string; kind: string; mime: string; version: string };
		expect(pdfTicket.kind).toBe("pdf");
		expect(pdfTicket.mime).toBe("application/pdf");
		expect(pdfTicket.version).toBeTruthy();

		const pdfGet = await fetch(`${baseUrl}${pdfTicket.url}`);
		expect(pdfGet.status).toBe(200);
		expect(pdfGet.headers.get("content-type")).toBe("application/pdf");
		expect(pdfGet.headers.get("content-disposition")).toContain("inline;");
		expect(pdfGet.headers.get("content-security-policy")).toBe("frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
		expect(pdfGet.headers.get("content-security-policy")).not.toContain("sandbox");
		expect(Buffer.from(await pdfGet.arrayBuffer())).toEqual(VALID_PDF);

		// WebM ticket -> 206 Range + HEAD + strict passive-media CSP
		const videoTokenRes = await fetch(`${baseUrl}/workspace/explorer/media-token`, {
			method: "POST",
			headers: postHeaders,
			body: JSON.stringify({ path: "media/clip.webm" }),
		});
		expect(videoTokenRes.status).toBe(200);
		const videoTicket = (await videoTokenRes.json()) as { url: string };

		const headRes = await fetch(`${baseUrl}${videoTicket.url}`, {
			method: "HEAD",
			headers: { Range: "bytes=100-599" },
		});
		expect(headRes.status).toBe(200);
		expect(headRes.headers.get("accept-ranges")).toBe("bytes");
		expect(headRes.headers.get("content-length")).toBe(String(VALID_WEBM.byteLength));
		expect(headRes.headers.get("content-security-policy")).toContain("sandbox");

		// Unknown range unit is ignored per RFC 9110 §14.2 -> full 200
		const unknownUnitRes = await fetch(`${baseUrl}${videoTicket.url}`, {
			headers: { Range: "items=0-5" },
		});
		expect(unknownUnitRes.status).toBe(200);
		expect(unknownUnitRes.headers.get("content-length")).toBe(String(VALID_WEBM.byteLength));

		const rangeRes = await fetch(`${baseUrl}${videoTicket.url}`, {
			headers: { Range: "bytes=100-599" },
		});
		expect(rangeRes.status).toBe(206);
		expect(rangeRes.headers.get("content-range")).toBe(`bytes 100-599/${VALID_WEBM.byteLength}`);
		expect(rangeRes.headers.get("content-type")).toBe("video/webm");
		expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(VALID_WEBM.subarray(100, 600));

		// Invalid Range -> 416 with Content-Range
		const badRange = await fetch(`${baseUrl}${videoTicket.url}`, {
			headers: { Range: "bytes=999999-1000000" },
		});
		expect(badRange.status).toBe(416);
		expect(badRange.headers.get("content-range")).toBe(`bytes */${VALID_WEBM.byteLength}`);

		// FLAC ticket works
		const flacTokenRes = await fetch(`${baseUrl}/workspace/explorer/media-token`, {
			method: "POST",
			headers: postHeaders,
			body: JSON.stringify({ path: "media/song.flac" }),
		});
		expect(flacTokenRes.status).toBe(200);
		const flacTicket = (await flacTokenRes.json()) as { url: string };
		const flacGet = await fetch(`${baseUrl}${flacTicket.url}`);
		expect(flacGet.status).toBe(200);
		expect(flacGet.headers.get("content-type")).toBe("audio/flac");
	});

	it("enforces security boundaries: rejects html/svg/spoofed magic, file edits, cross-site, extra query params, and session mismatch", async () => {
		let currentTime = 1_000_000;
		let currentSession: string | undefined = "sess-A";
		const baseUrl = await startServer({ now: () => currentTime, authSession: () => currentSession });

		const postHeaders = { "X-Nimblings-Explorer": "1", "Content-Type": "application/json", Origin: baseUrl };

		for (const badPath of ["media/page.html", "media/icon.svg", "media/spoof.pdf"]) {
			const res = await fetch(`${baseUrl}/workspace/explorer/media-token`, {
				method: "POST",
				headers: postHeaders,
				body: JSON.stringify({ path: badPath }),
			});
			expect(res.status).toBe(415);
			if (badPath === "media/spoof.pdf") {
				const errJson = (await res.json()) as { size_bytes?: number; version?: string };
				expect(errJson.size_bytes).toBeGreaterThan(0);
				expect(typeof errJson.version).toBe("string");
			}
		}

		const pngTokenRes = await fetch(`${baseUrl}/workspace/explorer/media-token`, {
			method: "POST",
			headers: postHeaders,
			body: JSON.stringify({ path: "media/pic.png" }),
		});
		expect(pngTokenRes.status).toBe(200);
		const pngTicket = (await pngTokenRes.json()) as { url: string };

		// Extra query param rejected
		const extraParam = await fetch(`${baseUrl}${pngTicket.url}&download=1`);
		expect(extraParam.status).toBe(403);

		// Cross-site request rejected
		const crossSite = await fetch(`${baseUrl}${pngTicket.url}`, {
			headers: { "Sec-Fetch-Site": "cross-site" },
		});
		expect(crossSite.status).toBe(403);

		// Different auth session rejected
		currentSession = "sess-B";
		const wrongSession = await fetch(`${baseUrl}${pngTicket.url}`);
		expect(wrongSession.status).toBe(403);
		currentSession = "sess-A";

		// Modifying file invalidates ticket version
		await writeFile(join(root, "media", "pic.png"), Buffer.concat([VALID_PNG, Buffer.from([1, 2, 3, 4])]));
		const stale = await fetch(`${baseUrl}${pngTicket.url}`);
		expect(stale.status).toBe(403);

		// Re-issue and verify idle TTL expiry
		const freshRes = await fetch(`${baseUrl}/workspace/explorer/media-token`, {
			method: "POST",
			headers: postHeaders,
			body: JSON.stringify({ path: "media/pic.png" }),
		});
		const fresh = (await freshRes.json()) as { url: string };
		currentTime += 3 * 60 * 60 * 1000;
		const expired = await fetch(`${baseUrl}${fresh.url}`);
		expect(expired.status).toBe(403);
	});
});
