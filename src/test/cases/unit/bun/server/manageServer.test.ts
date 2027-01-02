import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureWorkspaceStoragePaths, resolveNimblingsHome } from "../../../../../config";
import { writeCredentialsFileAtomic } from "../../../../../config/credentialsStore";
import { createManageHandler, startNimblingsManageServer } from "../../../../../server/http/manageServer";
import { openSessionDbSync } from "../../../../../storage";
import { publishTestArtifact } from "../../../../support/harnesses/storageHarness";

vi.mock("../../../../../tools/scratch/scratchDirectoryManager", async original => ({
	...await original<typeof import("../../../../../tools/scratch/scratchDirectoryManager")>(),
	cleanupDeadScratchNamespaces: () => ({ removedNamespaces: ["pid-123-a"], freedBytes: 12, skippedAlive: [], errors: [] }),
}));

it("binds only to loopback and serves the management URL", async () => {
	const server = await startNimblingsManageServer();
	onTestFinished(() => server.close());
	expect(server.host).toBe("127.0.0.1");
	expect(server.manageUrl).toBe(server.url + "/?manage=1");
	expect(await (await fetch(server.url + "/api/auth/status")).json()).toMatchObject({ authenticated: true });
});

it("serves management routes, rejects cross-site changes and protects open sessions", async () => {
	const root = mkdtempSync(join(tmpdir(), "manage-http-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "assets"));
	writeFileSync(join(root, "index.html"), "management");
	writeFileSync(join(root, "assets", "main.js"), "script");
	const nimblingsHome = resolveNimblingsHome();
	const handler = createManageHandler({ nimblingsHome, staticWebDir: root }, () => 4567);
	const origin = "http://127.0.0.1:4567";
	async function mutate(url: string, method = "DELETE", body?: unknown, headers = {}) {
		const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
			url, method, headers: { host: "127.0.0.1:4567", origin, ...headers },
		});
		const chunks: Buffer[] = [];
		let status = 0;
		const res = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
		Object.assign(res, { setHeader() {}, writeHead(code: number) { status = code; } });
		await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
		return new Response(Buffer.concat(chunks), { status });
	}
	const get = (url: string) => mutate(url, "GET");
	expect((await get("/")).status).toBe(302);
	expect(await (await get("/?manage=1")).text()).toBe("management");
	expect(await (await get("/assets/main.js")).text()).toBe("script");
	expect((await get("/sessions")).status).toBe(404);
	for (const auth of ["/auth/status", "/api/auth/status"])
		expect(await (await get(auth)).json()).toEqual({ authenticated: true, required: false });

	const { workspaceId } = ensureWorkspaceStoragePaths(root);
	const orphan = "ws_aaaaaaaaaaaaaaaa";
	const block = { providers: { example: "private" } };
	writeCredentialsFileAtomic(join(nimblingsHome, "credentials.json"), { version: 1, workspaces: { [workspaceId]: block, [orphan]: block } });
	const base = "/api/manage/workspaces";
	const path = base + "/" + workspaceId;
	const cleanup = "/api/manage/scratch/cleanup";
	expect((await mutate(path, "DELETE", undefined, { origin: "https://example.org" })).status).toBe(403);
	expect((await mutate(cleanup, "POST", {}, { "sec-fetch-site": "cross-site" })).status).toBe(403);
	expect(await (await mutate(cleanup, "POST")).json()).toMatchObject({ freedBytes: 12 });
	const session_id = "test";
	const { db } = openSessionDbSync({ project_root: root, session_id });
	let artifact_id: string;
	try {
		artifact_id = publishTestArtifact(db, { artifact_kind: "file", mime: "text/plain", bytes: Buffer.alloc(42), storage_preference: "file" }).artifact_id;
		expect(await (await get(base)).json()).toMatchObject({ workspaces: expect.arrayContaining([expect.objectContaining({ workspace_id: workspaceId, active_lock: true })]) });
		expect((await mutate(path)).status).toBe(409);
		expect((await mutate(path + "/sessions/test")).status).toBe(409);
	} finally { db.close(); }
	expect(await (await get(path + "/storage")).json()).toMatchObject({ total_artifact_bytes: 42 });
	expect(await (await mutate(path + "/storage/delete", "POST", { items: [{ session_id, artifact_id }] })).json()).toMatchObject({ failed: [], freed_bytes: 42 });
	expect((await mutate(path + "/sessions/test")).status).toBe(200);
	expect((await mutate(base + "/" + orphan + "/credentials")).status).toBe(200);
	expect(await (await mutate(path + "?credentials=1")).json()).toMatchObject({ credentials_removed: true });
	expect((await mutate(path)).status).toBe(404);
});
