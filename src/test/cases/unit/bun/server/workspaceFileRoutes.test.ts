import { IncomingMessage, ServerResponse, createServer, type Server } from "node:http";
import { Socket, createConnection, type AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspaceFileRouteHandler } from "../../../../../server/http/workspaceFileRoutes";

const cleanupDirs: string[] = [];
const activeServers: Server[] = [];

afterEach(async () => {
	while (activeServers.length > 0) {
		const server = activeServers.pop()!;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (cleanupDirs.length > 0) {
		rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
	}
});

async function startFixtureServer(projectRoot: string): Promise<string> {
	const handler = createWorkspaceFileRouteHandler({ projectRoot });
	const server = createServer((req, res) => {
		void handler(req, res).then((handled) => {
			if (!handled) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: "unhandled" }));
			}
		});
	});
	activeServers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	return `http://127.0.0.1:${address.port}`;
}

function makeWorkspace(): { root: string; outside: string } {
	const root = mkdtempSync(join(tmpdir(), "nimblings-ws-files-"));
	const outside = mkdtempSync(join(tmpdir(), "nimblings-ws-outside-"));
	cleanupDirs.push(root, outside);
	mkdirSync(join(root, "examples/assets"), { recursive: true });
	mkdirSync(join(root, "report"), { recursive: true });
	mkdirSync(join(root, ".nimblings/work/case-1"), { recursive: true });
	mkdirSync(join(root, ".nimblings/sessions"), { recursive: true });
	mkdirSync(join(root, ".git"), { recursive: true });

	writeFileSync(join(root, "examples/assets/diagram-1.svg"), "<svg><text>Diagram 1</text></svg>");
	writeFileSync(join(root, "report/index.html"), "<!doctype html><h1>Report</h1>");
	writeFileSync(join(root, "report/notes.md"), "# Title\n\nBody text");
	writeFileSync(join(root, "report/data.json"), JSON.stringify({ ok: true, count: 2 }));
	writeFileSync(join(root, "report/code.ts"), "export const x = 1;\nexport const y = 2;\n");
	writeFileSync(join(root, "report/empty.txt"), "");
	writeFileSync(join(root, "report/user guide.txt"), "hello world 0123456789");
	writeFileSync(join(root, ".nimblings/work/case-1/brief.md"), "Brief content");
	writeFileSync(join(root, ".nimblings/sessions/session_1.sqlite"), "sqlite-secret");
	writeFileSync(join(root, ".env"), "SECRET=1");
	writeFileSync(join(root, ".env.local"), "SECRET=2");
	writeFileSync(join(root, ".git/config"), "[core]");
	writeFileSync(join(outside, "secret.txt"), "outside-secret");
	symlinkSync(join(outside, "secret.txt"), join(root, "report/escaped.txt"));
	return { root, outside };
}

describe("workspaceFileRoutes", () => {
	it("denies control directory segments and resolved aliases before opening a file", async () => {
		const { root } = makeWorkspace();
		symlinkSync(join(root, ".nimblings"), join(root, "alias"));
		const handle = createWorkspaceFileRouteHandler({ projectRoot: root });
		for (const path of [".nimblings/project.json", "%2EnImBlInGs/project.local.json", "report/.nimblings/x", "alias/work/case-1/brief.md", "report/code.ts"]) {
			const request = new IncomingMessage(new Socket());
			request.method = "HEAD";
			request.headers = {};
			request.url = "/workspace/files/" + path;
			const response = new ServerResponse(request);
			expect(await handle(request, response)).toBe(true);
			expect(response.statusCode).toBe(path === "report/code.ts" ? 200 : 403);
		}
	});

	it("serves SVG, HTML, Markdown, JSON, TypeScript and blocks .nimblings files with safe MIME and CSP headers", async () => {
		const { root } = makeWorkspace();
		const baseUrl = await startFixtureServer(root);

		const svg = await fetch(`${baseUrl}/workspace/files/examples/assets/diagram-1.svg`);
		expect(svg.status).toBe(200);
		expect(svg.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
		expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
		expect(svg.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(await svg.text()).toContain("Diagram 1");

		const html = await fetch(`${baseUrl}/workspace/files/report/index.html`);
		expect(html.status).toBe(200);
		expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
		const htmlCsp = html.headers.get("content-security-policy") ?? "";
		expect(htmlCsp).toContain("sandbox");
		expect(htmlCsp).not.toContain("allow-same-origin");

		const md = await fetch(`${baseUrl}/workspace/files/report/notes.md`);
		expect(md.status).toBe(200);
		expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		expect(await md.text()).toBe("# Title\n\nBody text");

		const json = await fetch(`${baseUrl}/workspace/files/report/data.json`);
		expect(json.status).toBe(200);
		expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(await json.json()).toEqual({ ok: true, count: 2 });

		const ts = await fetch(`${baseUrl}/workspace/files/report/code.ts`);
		expect(ts.status).toBe(200);
		expect(ts.headers.get("content-type")).toBe("text/plain; charset=utf-8");

		const brief = await fetch(`${baseUrl}/workspace/files/.nimblings/work/case-1/brief.md`);
		expect(brief.status).toBe(403);
		symlinkSync(join(root, ".nimblings/work/case-1/brief.md"), join(root, "report/alias.md"));
		for (const path of ["report/alias.md", ".NIMBLINGS/project.json", "nested/.nimblings/test.txt", ".nimblings/skills/foo/SKILL.md", ".nimblings/project.local.json"]) {
			expect((await fetch(baseUrl + "/workspace/files/" + path)).status).toBe(403);
		}
	});

	it("supports HEAD, download attachment, empty files, encoded spaces and byte ranges", async () => {
		const { root } = makeWorkspace();
		const baseUrl = await startFixtureServer(root);

		const head = await fetch(`${baseUrl}/workspace/files/report/user%20guide.txt`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe("22");
		expect(await head.text()).toBe("");

		const download = await fetch(`${baseUrl}/workspace/files/report/user%20guide.txt?download=1`);
		expect(download.status).toBe(200);
		expect(download.headers.get("content-disposition")).toContain("attachment;");

		const partial = await fetch(`${baseUrl}/workspace/files/report/user%20guide.txt`, {
			headers: { range: "bytes=0-4" },
		});
		expect(partial.status).toBe(206);
		expect(partial.headers.get("content-range")).toBe("bytes 0-4/22");
		expect(await partial.text()).toBe("hello");

		const badRange = await fetch(`${baseUrl}/workspace/files/report/user%20guide.txt`, {
			headers: { range: "bytes=999-1000" },
		});
		expect(badRange.status).toBe(416);

		const empty = await fetch(`${baseUrl}/workspace/files/report/empty.txt`);
		expect(empty.status).toBe(200);
		expect(empty.headers.get("content-length")).toBe("0");
		expect(await empty.text()).toBe("");
	});

function rawStatus(baseUrl: string, rawPath: string): Promise<number> {
	const url = new URL(baseUrl);
	return new Promise((resolve, reject) => {
		const socket = createConnection({ host: url.hostname, port: Number(url.port) }, () => {
			socket.write(`GET ${rawPath} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
		});
		let responseText = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			responseText += chunk;
		});
		socket.on("end", () => {
			const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(responseText);
			resolve(match ? Number.parseInt(match[1]!, 10) : 0);
		});
		socket.on("error", reject);
	});
}

	it("blocks traversal, escaping symlinks, sensitive files, directories and non-read methods", async () => {
		const { root } = makeWorkspace();
		const baseUrl = await startFixtureServer(root);

		expect(await rawStatus(baseUrl, "/workspace/files")).toBe(400);
		expect(await rawStatus(baseUrl, "/workspace/files/report/%2e%2e/report/notes.md")).toBe(400);
		expect(await rawStatus(baseUrl, "/workspace/files/report/../notes.md")).toBe(400);
		expect(await rawStatus(baseUrl, "/workspace/files/report%2Fnotes.md")).toBe(400);
		expect(await rawStatus(baseUrl, "/workspace/files/report/%ZZ/notes.md")).toBe(400);

		expect((await fetch(`${baseUrl}/workspace/files/report/escaped.txt`)).status).toBe(403);
		expect((await fetch(`${baseUrl}/workspace/files/.env`)).status).toBe(403);
		expect((await fetch(`${baseUrl}/workspace/files/.env.local`)).status).toBe(403);
		expect((await fetch(`${baseUrl}/workspace/files/.git/config`)).status).toBe(403);
		expect((await fetch(`${baseUrl}/workspace/files/.nimblings/sessions/session_1.sqlite`)).status).toBe(403);

		expect((await fetch(`${baseUrl}/workspace/files/report`)).status).toBe(404);
		expect((await fetch(`${baseUrl}/workspace/files/report/missing.md`)).status).toBe(404);

		const post = await fetch(`${baseUrl}/workspace/files/report/notes.md`, { method: "POST" });
		expect(post.status).toBe(405);
		expect(post.headers.get("allow")).toBe("GET, HEAD");
	});
});
