import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { faviconAsset } from "../../../../../../scripts/faviconAsset";
import {
	generateAccessPassword,
	isLoopbackHost,
	startNimblingsServer,
	startNimblingsWorkspaceServer,
	type StartedNimblingsWorkspaceServer,
} from "../../../../../server";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function createTempFixtures() {
	const workspaceRoot = await mkdtemp(join(tmpdir(), "nimblings-remote-ws-"));
	const webDistDir = await mkdtemp(join(tmpdir(), "nimblings-remote-web-"));
	const outsideDir = await mkdtemp(join(tmpdir(), "nimblings-remote-out-"));
	cleanups.push(async () => {
		await Promise.all([
			rm(workspaceRoot, { recursive: true, force: true }),
			rm(webDistDir, { recursive: true, force: true }),
			rm(outsideDir, { recursive: true, force: true }),
		]);
	});

	await writeFile(join(workspaceRoot, "hello.txt"), "workspace-secret-text\n");
	await mkdir(join(webDistDir, "assets"), { recursive: true });
	await writeFile(join(webDistDir, "index.html"), "<!doctype html><html><body>nimblings-spa</body></html>");
	await writeFile(join(webDistDir, "favicon.ico"), Buffer.from([0, 0, 1, 0]));
	await writeFile(join(webDistDir, "assets", "app.js"), "console.log('ok');");
	await writeFile(join(outsideDir, "escape.txt"), "outside-secret");
	await symlink(join(outsideDir, "escape.txt"), join(webDistDir, "assets", "link.txt"));

	return { workspaceRoot, webDistDir };
}

function extractAuthCookie(response: Response): string {
	const setCookie = response.headers.get("set-cookie");
	const cookie = setCookie?.split(";", 1)[0];
	if (!cookie) throw new Error("Missing Set-Cookie header");
	return cookie;
}

describe("remote authentication and single-port static web hosting", () => {
	it("emits and serves the brand favicon at /favicon.ico in build and dev", async () => {
		const expected = await readFile(
			fileURLToPath(new URL("../../../../../webUI/assets/nimblingAvatars/brand/nimblings.ico", import.meta.url)),
		);
		const plugin = faviconAsset();
		const emitted: Array<{ type: string; fileName: string; source: Uint8Array }> = [];
		const generateBundle = plugin.generateBundle as ((this: { emitFile: (asset: { type: string; fileName: string; source: Uint8Array }) => void }) => Promise<void>);
		await generateBundle.call({ emitFile: (asset) => emitted.push(asset) });
		expect(emitted).toHaveLength(1);
		const asset = emitted[0];
		expect(asset?.fileName).toBe("favicon.ico");
		expect(asset && Buffer.from(asset.source).equals(expected)).toBe(true);

		let handler: ((req: { method?: string; url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (body?: Buffer) => void }, next: (err?: unknown) => void) => Promise<void>) | undefined;
		const configureServer = plugin.configureServer as ((server: { middlewares: { use: (fn: typeof handler) => void } }) => void);
		configureServer({ middlewares: { use(fn) { handler = fn; } } });
		if (!handler) throw new Error("Missing dev middleware handler");

		const headers = new Map<string, string>();
		let body: Buffer | undefined;
		let statusCode = 0;
		await handler({ method: "GET", url: "/favicon.ico?v=1" }, {
			set statusCode(code: number) { statusCode = code; },
			get statusCode() { return statusCode; },
			setHeader(k, v) { headers.set(k.toLowerCase(), v); },
			end(chunk) { body = chunk; },
		}, () => { throw new Error("unexpected next"); });
		expect(statusCode).toBe(200);
		expect(headers.get("content-type")).toBe("image/x-icon");
		expect(headers.get("content-length")).toBe(String(expected.byteLength));
		expect(body?.equals(expected)).toBe(true);

		headers.clear();
		body = Buffer.from("sentinel");
		statusCode = 0;
		await handler({ method: "HEAD", url: "/favicon.ico" }, {
			set statusCode(code: number) { statusCode = code; },
			get statusCode() { return statusCode; },
			setHeader(k, v) { headers.set(k.toLowerCase(), v); },
			end(chunk) { body = chunk; },
		}, () => { throw new Error("unexpected next"); });
		expect(statusCode).toBe(200);
		expect(headers.get("content-type")).toBe("image/x-icon");
		expect(headers.get("content-length")).toBe(String(expected.byteLength));
		expect(body).toBeUndefined();

		let nextCalled = false;
		await handler({ method: "POST", url: "/favicon.ico" }, {
			statusCode: 0,
			setHeader() {},
			end() {},
		}, () => { nextCalled = true; });
		expect(nextCalled).toBe(true);
	});

	it("generates readable passwords and detects loopback hosts", () => {
		const pw = generateAccessPassword();
		expect(pw).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
		expect(isLoopbackHost("127.0.0.1")).toBe(true);
		expect(isLoopbackHost("localhost")).toBe(true);
		expect(isLoopbackHost("::1")).toBe(true);
		expect(isLoopbackHost("[::1]")).toBe(true);
		expect(isLoopbackHost("0.0.0.0")).toBe(false);
		expect(isLoopbackHost("192.168.1.5")).toBe(false);
	});

	it("serves single-port static WebUI safely without authentication in local mode", async () => {
		const { workspaceRoot, webDistDir } = await createTempFixtures();
		const server = await startNimblingsWorkspaceServer({
			workspaceRoot,
			host: "127.0.0.1",
			port: 0,
			webDistDir,
			liveProviderCalls: false,
		});
		cleanups.push(() => server.close());

		const uiRes = await fetch(`${server.url}/ui`);
		expect(uiRes.status).toBe(200);
		expect(uiRes.headers.get("content-type")).toContain("text/html");
		expect(await uiRes.text()).toContain("nimblings-spa");

		const assetRes = await fetch(`${server.url}/assets/app.js`);
		expect(assetRes.status).toBe(200);
		expect(assetRes.headers.get("cache-control")).toContain("immutable");
		expect(await assetRes.text()).toContain("console.log('ok')");

		// Symlinks escaping webDistDir and traversal attempts must not be served.
		expect((await fetch(`${server.url}/assets/link.txt`)).status).toBe(404);
		expect((await fetch(`${server.url}/../package.json`)).status).toBe(404);

		// Auth status reports not required locally, and workspace routes work directly.
		const statusRes = await fetch(`${server.url}/auth/status`);
		expect(statusRes.status).toBe(200);
		expect(await statusRes.json()).toEqual({ required: false, authenticated: true });

		const wsRes = await fetch(`${server.url}/workspace`);
		expect(wsRes.status).toBe(200);
	});

	it("protects APIs, files, explorer, and SSE with cookie auth, rate-limits wrong passwords, and revokes on logout", async () => {
		const { workspaceRoot, webDistDir } = await createTempFixtures();
		const server: StartedNimblingsWorkspaceServer = await startNimblingsWorkspaceServer({
			workspaceRoot,
			sessionId: "remote_test",
			host: "127.0.0.1",
			port: 0,
			webDistDir,
			publicUrl: "https://nim.example.com",
			remoteAuth: {
				password: "my-secret-password",
				maxFailedAttempts: 3,
				lockoutMs: 60_000,
			},
			liveProviderCalls: false,
		});
		cleanups.push(() => server.close());

		// WebUI shell & static assets remain accessible so the login page can render.
		expect((await fetch(`${server.url}/ui`)).status).toBe(200);
		expect((await fetch(`${server.url}/assets/app.js`)).status).toBe(200);
		const favRes = await fetch(`${server.url}/favicon.ico`);
		expect(favRes.status).toBe(200);
		expect(favRes.headers.get("content-type")).toBe("image/x-icon");
		expect((await fetch(`${server.url}/favicon.ico`, { method: "HEAD" })).status).toBe(200);
		expect(await (await fetch(`${server.url}/auth/status`)).json()).toEqual({
			required: true,
			authenticated: false,
		});

		// All API, file, explorer, and SSE endpoints reject unauthenticated requests with 401.
		for (const path of [
			"/workspace",
			"/settings",
			"/workspace/files/hello.txt",
			"/workspace/explorer/tree",
			"/sessions/remote_test/live",
		]) {
			const res = await fetch(`${server.url}${path}`);
			expect(res.status).toBe(401);
		}

		// Rate limit after 3 wrong passwords.
		for (let i = 0; i < 3; i += 1) {
			const res = await fetch(`${server.url}/auth/login`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ password: "wrong" }),
			});
			expect(res.status).toBe(401);
		}
		const lockedRes = await fetch(`${server.url}/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ password: "my-secret-password" }),
		});
		expect(lockedRes.status).toBe(429);
		expect(Number(lockedRes.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
	});

	it("authenticates across tabs/files/explorer/SSE with one HttpOnly cookie and revokes SSE + tickets on logout", async () => {
		const { workspaceRoot, webDistDir } = await createTempFixtures();
		const server = await startNimblingsServer({
			workspaceRoot,
			sessionId: "remote_sse",
			host: "127.0.0.1",
			port: 0,
			webDistDir,
			publicUrl: "https://nim.example.com",
			remoteAuth: { password: "correct-horse-battery" },
			liveProviderCalls: false,
		});
		cleanups.push(() => server.close());

		const loginRes = await fetch(`${server.url}/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ password: "correct-horse-battery" }),
		});
		expect(loginRes.status).toBe(200);
		const setCookie = loginRes.headers.get("set-cookie") ?? "";
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Lax");
		expect(setCookie).toContain("Secure");
		const cookie = extractAuthCookie(loginRes);

		// Authenticated status & workspace/file access work with the cookie (simulating new tabs & <img>).
		expect(await (await fetch(`${server.url}/auth/status`, { headers: { cookie } })).json()).toEqual({
			required: true,
			authenticated: true,
		});
		expect((await fetch(`${server.url}/workspace`, { headers: { cookie } })).status).toBe(200);
		expect(await (await fetch(`${server.url}/workspace/files/hello.txt`, { headers: { cookie } })).text()).toBe(
			"workspace-secret-text\n",
		);

		// Public URL host is automatically trusted by Explorer; untrusted hosts are still rejected.
		const explorerOk = await fetch(`${server.url}/workspace/explorer/tree`, {
			headers: {
				cookie,
				host: "nim.example.com",
				"x-nimblings-explorer": "1",
				"sec-fetch-site": "same-origin",
			},
		});
		expect(explorerOk.status).toBe(200);

		const explorerBadHost = await fetch(`${server.url}/workspace/explorer/tree`, {
			headers: {
				cookie,
				host: "evil.example",
				"x-nimblings-explorer": "1",
				"sec-fetch-site": "same-origin",
			},
		});
		expect(explorerBadHost.status).toBe(403);

		// Cross-origin mutations are rejected even with a valid cookie.
		const csrfRes = await fetch(`${server.url}/workspace/explorer/download-token`, {
			method: "POST",
			headers: {
				cookie,
				host: "nim.example.com",
				origin: "https://evil.example",
				"content-type": "application/json",
			},
			body: JSON.stringify({ path: "hello.txt" }),
		});
		expect(csrfRes.status).toBe(403);

		// Issue an Explorer download ticket bound to this authenticated session.
		const ticketRes = await fetch(`${server.url}/workspace/explorer/download-token`, {
			method: "POST",
			headers: {
				cookie,
				host: "nim.example.com",
				origin: "https://nim.example.com",
				"x-nimblings-explorer": "1",
				"sec-fetch-site": "same-origin",
				"content-type": "application/json",
			},
			body: JSON.stringify({ path: "hello.txt" }),
		});
		expect(ticketRes.status).toBe(200);
		const ticketBody = (await ticketRes.json()) as { url: string };

		// Download ticket succeeds while logged in.
		const dlOk = await fetch(`${server.url}${ticketBody.url}`, {
			headers: { cookie, host: "nim.example.com" },
		});
		expect(dlOk.status).toBe(200);
		expect(await dlOk.text()).toBe("workspace-secret-text\n");

		// Open an authenticated SSE stream.
		const sseRes = await fetch(`${server.url}/sessions/remote_sse/live`, {
			headers: { cookie, accept: "text/event-stream" },
		});
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body?.getReader();
		if (!reader) throw new Error("Missing SSE reader");
		const firstChunk = await reader.read();
		expect(firstChunk.done).toBe(false);

		// Logout revokes the cookie AND closes the open SSE stream AND blocks the lingering ticket.
		const logoutRes = await fetch(`${server.url}/auth/logout`, {
			method: "POST",
			headers: { cookie },
		});
		expect(logoutRes.status).toBe(200);

		// Wait for SSE stream to close with EOF.
		let ended = false;
		for (let i = 0; i < 10; i += 1) {
			const next = await reader.read();
			if (next.done) {
				ended = true;
				break;
			}
		}
		expect(ended).toBe(true);

		expect((await fetch(`${server.url}/workspace`, { headers: { cookie } })).status).toBe(401);
		expect(
			(await fetch(`${server.url}${ticketBody.url}`, { headers: { cookie, host: "nim.example.com" } })).status,
		).toBe(401);
	});

	it("allows authenticated Explorer access from any host in --remote mode when --public-url is omitted", async () => {
		const { workspaceRoot, webDistDir } = await createTempFixtures();
		const server = await startNimblingsWorkspaceServer({
			workspaceRoot,
			host: "127.0.0.1",
			port: 0,
			webDistDir,
			remoteAuth: { password: "nat-vps-password" },
			liveProviderCalls: false,
		});
		cleanups.push(() => server.close());

		const loginRes = await fetch(`${server.url}/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ password: "nat-vps-password" }),
		});
		expect(loginRes.status).toBe(200);
		const cookie = extractAuthCookie(loginRes);

		// Simulated NATted public IP Host works once authenticated.
		const explorerRes = await fetch(`${server.url}/workspace/explorer/tree`, {
			headers: {
				cookie,
				host: "203.0.113.42:8080",
				"x-nimblings-explorer": "1",
				"sec-fetch-site": "same-origin",
			},
		});
		expect(explorerRes.status).toBe(200);
	});

	it("actively closes open SSE streams when session TTL expires without follow-up HTTP requests", async () => {
		const { workspaceRoot, webDistDir } = await createTempFixtures();
		const server = await startNimblingsServer({
			workspaceRoot,
			sessionId: "ttl_sse",
			host: "127.0.0.1",
			port: 0,
			webDistDir,
			remoteAuth: { password: "short-ttl-password", sessionTtlMs: 250 },
			liveProviderCalls: false,
		});
		cleanups.push(() => server.close());

		const loginRes = await fetch(`${server.url}/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ password: "short-ttl-password" }),
		});
		expect(loginRes.status).toBe(200);
		const cookie = extractAuthCookie(loginRes);

		const sseRes = await fetch(`${server.url}/sessions/ttl_sse/live`, {
			headers: { cookie, accept: "text/event-stream" },
		});
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body?.getReader();
		if (!reader) throw new Error("Missing SSE reader");
		try {
			const first = await reader.read();
			expect(first.done).toBe(false);

			// Do NOT issue any other HTTP request; SSE must still end once the 250ms TTL elapses.
			const readUntilDone = async (): Promise<boolean> => {
				while (true) {
					const next = await reader.read();
					if (next.done) return true;
				}
			};
			let timeoutId: ReturnType<typeof setTimeout> | undefined;
			const timedOut = new Promise<boolean>((resolve) => {
				timeoutId = setTimeout(() => resolve(false), 3000);
			});
			const ended = await Promise.race([readUntilDone(), timedOut]);
			if (timeoutId) clearTimeout(timeoutId);
			expect(ended).toBe(true);
		} finally {
			await reader.cancel().catch(() => {});
		}
	});
});
