import { publishTestArtifact } from "../../../../support/harnesses/storageHarness";
import { Database } from "bun:sqlite";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { startNimblingsWorkspaceServer } from "../../../../../server/bootstrap/start";
import { handleAppServerNodeHttpRequest, type AppServerNodeHttpServerInput } from "../../../../../server/http/server";
import { applyQueuedCommand, startTurn, ensureCaptainActorConversation, submitConversationInputCommand, getArtifactSync, deletePersistedSession, openSessionDbSync, resolveSessionDbRef } from "../../../../../storage";
import { stageSmallInputFile, uploadScope } from "../../../../../storage/commands/inputUploadStaging";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";

// Exercise the product host and real HTTP handlers without binding a TCP port.
let routes: AppServerNodeHttpServerInput;
vi.mock("../../../../../server/http/nodeListener", async original => ({
	...await original<typeof import("../../../../../server/http/nodeListener")>(),
	listenAppServerNodeHttpServer: async (_context: unknown, input: AppServerNodeHttpServerInput) => {
		routes = input;
		return { host: "127.0.0.1", port: 12345, url: "http://127.0.0.1:12345", close: async () => {} };
	},
}));

async function request(path: string, method = "DELETE", headers = {}, payload?: object) {
	const req = Object.assign(Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []), { method, url: path, headers: { host: "127.0.0.1:12345", ...headers } });
	let status = 0;
	let body: unknown;
	const res = { writeHead(code: number) { status = code; }, end(data: string) { body = JSON.parse(data); } };
	await handleAppServerNodeHttpRequest(undefined, req as unknown as IncomingMessage, res as unknown as ServerResponse, routes);
	return { status, body };
}

const roots: string[] = [];
let host: Awaited<ReturnType<typeof startNimblingsWorkspaceServer>> | undefined;
afterEach(async () => {
	await host?.close();
	host = undefined;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-delete-"));
	roots.push(root);
	const paths = ensureWorkspaceStoragePaths(root);
	mkdirSync(paths.sessionsDir, { recursive: true });
	const target = (session_id: string) => ({ project_root: root, session_id });
	async function start(adapter = new FakeProviderAdapter({ imageInput: true }), beforeSessionRuntimeStart?: () => Promise<void>) {
		const globalConfigPath = join(root, "global.json");
		writeFileSync(globalConfigPath, "{}");
		host = await startNimblingsWorkspaceServer({
			workspaceRoot: root, globalConfigPath, beforeSessionRuntimeStart, skillUserHome: join(root, "home"), port: 0,
			liveProviderCalls: false, modelAdapters: [adapter], model: { provider_id: adapter.id, model_id: "offline" },
		});
		return host;
	}
	return { root, paths, target, start };
}

it("counts and removes only the exact Session's database, sidecars, draft state, uploads and artifacts", () => {
	const { paths, root, target } = fixture();
	function seed(id: string) {
		const { db } = openSessionDbSync(target(id));
		const ref = db.session;
		db.close();
		const files = [
			...["-wal", "-shm", "-journal", ".model-selection.json", ".deleted-artifacts.json", ".archived-items.json"].map(s => ref.db_path + s),
			join(paths.sessionsDir, ".draft-delivery", id, "receipt"),
			join(paths.sessionsDir, ".draft-candidates", id, "candidate"),
			join(paths.sessionArtifactsDir(id), "nested", "artifact"),
			join(uploadScope(ref, paths.inputUploadsDir), "upload"),
		];
		for (const file of files) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, id);
		}
		return [...files, ref.db_path, ref.db_path + ".lock"];
	}
	const a = seed("a");
	const b = seed("a.b");
	const admission = join(paths.sessionsDir, ".draft-admission", "a");
	mkdirSync(admission, { recursive: true });
	linkSync(resolveSessionDbRef(target("a")).db_path, join(admission, "accepted.sqlite"));
	const source = join(root, "source.ts");
	writeFileSync(source, "keep");
	const saved = [...b, source].map(file => [file, readFileSync(file)] as const);
	const freed_bytes = a.reduce((sum, file) => sum + statSync(file).size, 0);
	expect(deletePersistedSession(target("a"))).toEqual({ status: "ok", session_id: "a", freed_bytes });
	expect(existsSync(admission)).toBe(false);
	for (const path of a) expect(existsSync(path)).toBe(false);
	for (const [file, contents] of saved) expect(readFileSync(file)).toEqual(contents);
	expect(deletePersistedSession(target("a")).status).toBe("not_found");
});

it("never traverses symlinks to another Session or project files", () => {
	const { root, paths, target } = fixture();
	const file = join(root, "source");
	writeFileSync(file, "keep");
	mkdirSync(paths.artifactsDir, { recursive: true });
	symlinkSync(root, paths.sessionArtifactsDir("a"));
	expect(deletePersistedSession(target("a")).status).toBe("ok");
	expect(readFileSync(file, "utf8")).toBe("keep");
	symlinkSync(root, join(paths.sessionsDir, ".draft-delivery"));
	expect(() => deletePersistedSession(target("a"))).toThrow("Unsafe");
});

it("deletes an incompatible Session directly and enforces origin, identity and missing-session checks", async () => {
	const { target, start } = fixture();
	const server = await start();
	const path = resolveSessionDbRef(target("old")).db_path;
	const sqlite = new Database(path);
	sqlite.exec("CREATE TABLE obsolete(id INTEGER)");
	sqlite.close();
	expect((await request("/sessions", "GET")).body).toMatchObject({ sessions: [{ session_id: "old", unopenable_reason: expect.any(String) }] });
	expect((await request("/sessions/old", "DELETE", { origin: "https://foreign.invalid" })).status).toBe(403);
	expect((await request("/sessions/OLD")).status).toBe(404);
	expect(server.getSessionDb("old")).toBeUndefined();
	const freed_bytes = statSync(path).size;
	expect(await request("/sessions/old")).toEqual({ status: 200, body: { status: "ok", session_id: "old", freed_bytes } });
	expect(existsSync(path)).toBe(false);
	expect((await request("/sessions/old")).status).toBe(404);
});

it("returns 409 while another process owns the lock, preserving the database and artifacts", async () => {
	const { paths, target, start } = fixture();
	await start();
	const path = resolveSessionDbRef(target("busy")).db_path;
	writeFileSync(path, "original");
	mkdirSync(paths.artifactsDir, { recursive: true });
	writeFileSync(paths.sessionArtifactsDir("busy"), "keep");
	const child = Bun.spawn([process.execPath, "-e", `
		import { acquireSessionLifetimeLock } from "./src/storage/sqlite/sessionLifetimeLock";
		const lock = acquireSessionLifetimeLock(${JSON.stringify(path)});
		console.log("locked");
		setTimeout(() => lock.release(), 30000);
	`], { stdout: "pipe" });
	try {
		const ready = await child.stdout.getReader().read();
		expect(new TextDecoder().decode(ready.value)).toContain("locked");
		expect(await request("/sessions/busy")).toMatchObject({ status: 409, body: { code: "session_in_use" } });
		expect(readFileSync(path, "utf8")).toBe("original");
		expect(readFileSync(paths.sessionArtifactsDir("busy"), "utf8")).toBe("keep");
		expect(existsSync(path + ".lock")).toBe(true);
	} finally { child.kill(); await child.exited; }
});

it("closes a loaded runtime, keeps its sibling open and does not reopen the deleted Session", async () => {
	const { target, start } = fixture();
	const server = await start();
	for (const id of ["a", "b"]) {
		openSessionDbSync(target(id)).db.close();
		expect((await request("/sessions/" + id, "GET")).status).toBe(200);
	}
	const path = server.getSessionDb("a")!.session.db_path;
	const sibling = server.getSessionDb("b");
	expect(await request("/sessions/a")).toMatchObject({ status: 200, body: { status: "ok", session_id: "a" } });
	expect(server.getSessionDb("a")).toBeUndefined();
	expect(server.getSessionDb("b")).toBe(sibling);
	expect(existsSync(path)).toBe(false);
	expect(existsSync(path + ".lock")).toBe(false);
	expect((await request("/sessions/a", "GET")).status).toBe(404);
});

it("cancels active Captain work and closes only the deleted Session's live streams", async () => {
	const { start } = fixture();
	let running = false;
	let stopped = false;
	class WaitingAdapter extends FakeProviderAdapter {
		override async *stream(input: Parameters<FakeProviderAdapter["stream"]>[0]) {
			running = true;
			await new Promise<void>(resolve => input.cancellation?.onAbort(() => resolve()));
			stopped = true;
			yield* super.stream(input);
		}
	}
	const server = await start(new WaitingAdapter());
	expect((await request("/sessions/live/captain-turns", "POST", {}, {
		client_command_id: "first", payload: {
			conversation_id: "conversation_captain", message_text: "Run a task",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
		},
	})).status).toBe(200);
	await vi.waitFor(() => expect(running).toBe(true));
	const stream = routes.beginSessionRequest!("live");
	const other = routes.beginSessionRequest!("other");
	const close = vi.fn(), closeOther = vi.fn();
	stream.live(close);
	other.live(closeOther);
	try {
		expect((await request("/sessions/live")).status).toBe(200);
		expect(stopped).toBe(true);
		expect(close).toHaveBeenCalledOnce();
		expect(closeOther).not.toHaveBeenCalled();
		expect(server.getSessionDb("live")).toBeUndefined();
	} finally { stream.end(); other.end(); }
});

it("serializes deletion with opening and rejects new requests until the old runtime closes", async () => {
	const { target, start } = fixture();
	let release!: () => void;
	const barrier = new Promise<void>(resolve => { release = resolve; });
	const opening = vi.fn(() => barrier);
	const server = await start(undefined, opening);
	openSessionDbSync(target("opening")).db.close();
	const read = request("/sessions/opening", "GET");
	await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
	const deleting = request("/sessions/opening");
	try {
		await new Promise(resolve => setImmediate(resolve));
		expect((await request("/sessions/opening", "GET")).status).toBe(409);
		expect((await request("/sessions/opening")).status).toBe(409);
	} finally { release(); }
	await read;
	expect((await deleting).status).toBe(200);
	expect(server.getSessionDb("opening")).toBeUndefined();
	expect((await request("/sessions/opening", "GET")).status).toBe(404);
});

it("keeps old files at startup and supports strict single and mixed batch cleanup of closed sessions", async () => {
	const { start, target } = fixture();
	const { db } = openSessionDbSync(target("archive"));
	const publish = () => publishTestArtifact(db, { artifact_kind: "tool.image.generated", mime: "image/png",
		bytes: Buffer.alloc(128), storage_preference: "file" }).artifact_id;
	const a = publish(), b = publish();
	const path = getArtifactSync(db, a)!.storage_path!;
	const old = new Date(Date.now() - 30 * 86400000);
	utimesSync(path, old, old);
	db.close();
	vi.stubEnv("NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES", "100");
	vi.stubEnv("NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS", "70");
	try {
		const server = await start();
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(existsSync(path)).toBe(true);
		const url = "/sessions/archive/artifacts/" + a;
		const batch = "/workspace/storage/delete";
		const items = [a,b].map(artifact_id => ({ session_id: "archive", artifact_id }));
		expect(await request("/workspace/storage","GET")).toMatchObject({ status: 200, body: { total_artifact_bytes: 256, age_warning: true } });
		expect((await request("/workspace/storage?bad=1","GET")).status).toBe(400);
		expect((await request(url,"DELETE",{origin:"https://other"})).status).toBe(403);
		expect((await request(batch,"POST",{origin:"https://other"},{items})).status).toBe(403);
		for (const invalid of [[], Array(501).fill(items[0]), [items[0],{session_id:"archive",artifact_id:"../bad"}]])
			expect((await request(batch,"POST",{}, {items:invalid})).status).toBe(400);
		expect(await request(url)).toMatchObject({ status: 200, body: { status: "ok", freed_bytes: 128 } });
		expect(existsSync(path)).toBe(false);
		expect((await request(url)).status).toBe(404);
		expect(await request(batch,"POST",{}, {items})).toMatchObject({ status: 200, body: {
			status: "ok", freed_bytes: 128, deleted: [items[1]], failed: [{ ...items[0], status: "not_found" }],
		} });
		expect(server.getSessionDb("archive")).toBeUndefined();
		expect(JSON.parse(readFileSync(db.session.db_path + ".deleted-artifacts.json","utf8")).artifact_ids).toEqual([a,b]);
	} finally { vi.unstubAllEnvs(); }
});

it("returns artifact_in_use for queued input and reports conflicts separately in batches", async () => {
	const { start, target } = fixture();
	const { db } = openSessionDbSync(target("pending"));
	const { conversation_id } = ensureCaptainActorConversation(db);
	const { artifact_id, upload_token } = stageSmallInputFile(db, Buffer.alloc(20), { filename: "keep.txt" });
	const result = submitConversationInputCommand(db, { command_type: "captain.send_message", conversation_id,
		client_command_id: "waiting", input: {} }, { parts: [{ type: "file", artifact_id, upload_token }] });
	expect(result.kind).toBe("accepted");
	db.close();
	await start();
	expect(await request("/sessions/pending/artifacts/" + artifact_id)).toMatchObject({ status: 409, body: { code: "artifact_in_use" } });
	expect(await request("/workspace/storage/delete","POST",{}, {items: [{ session_id:"pending",artifact_id }]}))
		.toMatchObject({ status: 200, body: { deleted: [], failed: [{ code: "artifact_in_use" }], freed_bytes: 0 } });
});

it("checks live protection and updates attachment state without reopening the runtime", async () => {
	const { start, target } = fixture();
	const server = await start();
	openSessionDbSync(target("livefiles")).db.close();
	expect((await request("/sessions/livefiles", "GET")).status).toBe(200);
	const db = server.getSessionDb("livefiles")!;
	const { conversation_id } = ensureCaptainActorConversation(db);
	const { artifact_id, upload_token } = stageSmallInputFile(db, Buffer.alloc(20), { filename: "memo.txt" });
	const result = submitConversationInputCommand(db, { command_type: "captain.send_message", conversation_id,
		client_command_id: "live-upload", input: {} }, { parts: [{ type: "file", artifact_id, upload_token }] });
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	const turn = applyQueuedCommand(db, result.command.command_id).applied_turn_id!;
	const url = "/sessions/livefiles/artifacts/" + artifact_id;
	expect(await request(url)).toMatchObject({ status: 409, body: { code: "artifact_in_use", reason: "Unstarted turn" } });
	startTurn(db, turn);
	expect(await request(url)).toMatchObject({ status: 200, body: { freed_bytes: 20 } });
	expect(await request("/sessions/livefiles/attachments", "GET")).toMatchObject({ status: 200, body: {
		items: [{ artifact_id, filename: "memo.txt", available: false, unavailable_reason: "deleted" }],
	} });
	expect(server.getSessionDb("livefiles")).toBe(db);
});
