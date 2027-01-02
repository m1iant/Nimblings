import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { storeZipContents } from "../../../../support/common/storeZipContents";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";
import { handleAppServerNodeHttpRequest } from "../../../../../server/http/server";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import {
	ensureCaptainActorConversation,
	getArtifactSync,
	stageInputImageUpload,
	submitConversationInputCommand,
} from "../../../../../storage";
import { stageSmallInputFile } from "../../../../../storage/commands/inputUploadStaging";

async function invoke(
	url: string,
	options: {
		explorer?: ReturnType<typeof createWorkspaceExplorerRouteHandler>;
		context?: AppServerContext;
		body?: object;
		disconnect?: boolean;
		onWrite?: () => void;
	} = {},
) {
	const req = Object.assign(Readable.from(options.body ? [Buffer.from(JSON.stringify(options.body))] : []), {
		url,
		method: options.body ? "POST" : "GET",
		headers: { host: "localhost", origin: "http://localhost", ...(options.body && { "x-nimblings-explorer": "1" }) },
	}) as unknown as IncomingMessage;
	const chunks: Buffer[] = [];
	const res = Object.assign(new EventEmitter(), {
		status: 0,
		headersSent: false,
		headers: {} as Record<string, string>,
		ended: false,
		setHeader() {},
		writeHead(status: number, headers: Record<string, string>) {
			this.status = status;
			this.headers = headers;
			this.headersSent = true;
		},
		write(bytes: Buffer) {
			chunks.push(Buffer.from(bytes));
			options.onWrite?.();
			queueMicrotask(() => res.emit(options.disconnect ? "close" : "drain"));
			return false;
		},
		end(bytes?: string) {
			if (bytes) chunks.push(Buffer.from(bytes));
			options.onWrite?.();
			this.ended = true;
		},
		destroyed: false,
		destroy() {
			this.destroyed = true;
		},
	});
	await handleAppServerNodeHttpRequest(options.context, req, res as unknown as ServerResponse, {
		workspaceFileRoute: options.explorer,
	});
	return { ...res, bytes: Buffer.concat(chunks), writes: chunks.length };
}
it("binds archive tickets and streams exact safe selections under backpressure", async () => {
	const root = await mkdtemp(join(tmpdir(), "archive-download-"));
	let now = 0,
		login = "one";
	const db = join(root, "a/live");
	const explorer = createWorkspaceExplorerRouteHandler({
		projectRoot: root,
		activeDbPaths: () => [db],
		trustedHosts: new Set(["localhost"]),
		now: () => now,
		authSessionId: () => login,
	});
	try {
		for (const dir of ["a/.git", "a/node_modules", "a/café😀", "a/.NiMbLiNgS", "b"])
			await mkdir(join(root, dir), { recursive: true });
		for (const name of [
			"a/.git/x",
			"a/.env",
			"a/same",
			"b/same",
			"a/.NiMbLiNgS/secret",
			"a/live",
			"a/live-wal",
			"a/live-shm",
			"a/live-journal",
		])
			await writeFile(join(root, name), name);
		await link(db, join(root, "a/alias"));
		await symlink(db, join(root, "a/link"));
		for (let i = 0; i < 1001; i++) await writeFile(join(root, "a/node_modules", String(i)), String(i));
		const issue = (body: object) => invoke("/workspace/explorer/download-token", { explorer, body });
		for (const paths of [["a/link"], ["a/live"], ["a/alias"], ["a/.NiMbLiNgS"], ["../a"], Array(201).fill("a")])
			expect((await issue({ kind: "archive", paths })).status).toBeGreaterThanOrEqual(400);
		const { url, token } = JSON.parse(
			(await issue({ kind: "archive", paths: ["a/same", "a", "a", "b/same"] })).bytes.toString(),
		);
		const get = (path: string) => invoke(path, { explorer });
		expect((await get(url + "&paths=other")).status).toBe(403);
		expect((await get("/workspace/explorer/files/a/same?download=1&token=" + token)).status).toBe(403);
		login = "two";
		expect((await get(url)).status).toBe(403);
		login = "one";
		const output = await get(url);
		expect(output.status).toBe(200);
		expect(Number(output.headers["content-length"])).toBe(output.bytes.length);
		const files = storeZipContents(output.bytes);
		expect(files.size).toBe(1009);
		for (const name of ["a/.git/x", "a/.env", "a/same", "b/same"]) expect(files.get(name)?.toString()).toBe(name);
		expect(files.has("a/café😀/")).toBe(true);
		for (let i = 0; i < 1001; i++) expect(files.get("a/node_modules/" + i)?.toString()).toBe(String(i));
		expect(await invoke(url, { explorer, disconnect: true })).toMatchObject({ writes: 1, ended: false });
		now = 60000;
		expect((await get(url)).status).toBe(403);
	} finally {
		await explorer.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("rechecks live database protection before opening and never appends JSON to a started stream", async () => {
	const root = await mkdtemp(join(tmpdir(), "archive-race-"));
	const active: string[] = [];
	const explorer = createWorkspaceExplorerRouteHandler({
		projectRoot: root,
		trustedHosts: new Set(["localhost"]),
		activeDbPaths: () => active,
	});
	try {
		const file = join(root, "sample");
		await writeFile(file, "private payload");
		const token = await invoke("/workspace/explorer/download-token", {
			explorer,
			body: { kind: "archive", paths: ["sample"] },
		});
		const { url } = JSON.parse(token.bytes.toString());
		const result = await invoke(url, { explorer, onWrite: () => active.push(file) });
		expect(result).toMatchObject({ status: 200, destroyed: true, ended: false, writes: 1 });
		expect(result.bytes.includes("private payload")).toBe(false);
		expect((await invoke(url, { explorer })).status).toBe(403);
	} finally {
		await explorer.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("archives only linked message files and images and rejects missing or foreign content", async () => {
	const db = await openTempSessionDb();
	const sessionId = db.session.session_id;
	const context = { db, sessionId } as AppServerContext;
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		"base64",
	);
	const image = await stageInputImageUpload(
		db,
		(async function* () {
			yield png;
		})(),
		{ contentType: "image/png", filename: "i.png" },
	);
	const stages = ["a", "b"].map((value) =>
		stageSmallInputFile(db, Buffer.from(value), { filename: "f.zip", mime: "application/zip" }),
	);
	const result = submitConversationInputCommand(
		db,
		{
			command_type: "captain.send_message",
			client_command_id: "multi",
			conversation_id: ensureCaptainActorConversation(db).conversation_id,
			input: {},
		},
		{
			parts: [
				...stages.map(({ artifact_id, upload_token }) => ({ type: "file" as const, artifact_id, upload_token })),
				{ type: "image", artifact_id: image.artifact_id, upload_token: image.upload_token },
			],
		},
	);
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	const get = (session = sessionId) =>
		invoke("/sessions/" + session + "/messages/" + result.command.input_item_id + "/attachments.zip", { context });
	expect((await get("foreign")).status).toBe(404);
	const output = await get();
	expect(output.status).toBe(200);
	const files = storeZipContents(output.bytes);
	expect(files.get("f.zip")?.toString()).toBe("a");
	expect(files.get("f (1).zip")?.toString()).toBe("b");
	expect(files.get("i.png")?.equals(png)).toBe(true);
	const path = getArtifactSync(db, image.artifact_id)!.storage_path!;
	await writeFile(path, Buffer.alloc(png.length));
	expect((await get()).status).toBe(500);
	await rm(path);
	const remaining = await get();
	expect(remaining.status).toBe(200);
	expect([...storeZipContents(remaining.bytes).keys()]).toEqual(["f (1).zip", "f.zip"]);
	for (const stage of stages) await rm(getArtifactSync(db, stage.artifact_id)!.storage_path!);
	expect((await get()).status).toBe(410);
});
