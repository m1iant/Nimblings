import { publishDirectory } from "../../../../../server/http/workspaceDirectoryPublish";
import { symlink, lstat, mkdir, mkdtemp, readFile, rm, link, writeFile, rename } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { planStoreZip, streamStoreZip } from "../../../../../core/archive/storeZip";
import { listenAppServerNodeHttpServer, type AppServerNodeHttpListener } from "../../../../../server/http/nodeListener";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";

let root: string;
let host: AppServerNodeHttpListener | undefined;
let explorer: ReturnType<typeof createWorkspaceExplorerRouteHandler>;
async function start() {
	const trustedHosts = new Set<string>();
	explorer = createWorkspaceExplorerRouteHandler({ projectRoot: root, trustedHosts, activeDbPaths: () => [join(root,"db","app.sqlite")] });
	if (process.env.NIMBLINGS_TEST_NO_LISTEN) { trustedHosts.add("localhost"); return; }
	host = await listenAppServerNodeHttpServer(undefined, { workspaceFileRoute: explorer });
	trustedHosts.add(new URL(host.url).host);
}
async function stop() {
	await explorer.close();
	await host?.close();
}
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(),"folder-http-"));
	await start();
});
afterEach(async () => {
	await stop();
	await rm(root,{ recursive: true, force: true });
});
async function request(path: string, value?: object, method = "POST") {
	const origin = host?.url ?? "http://localhost";
	const url = new URL("/workspace/explorer/uploads" + path,origin);
	const headers = { "x-nimblings-explorer": "1", origin, "content-type": "application/json", "upload-offset": "0" };
	const body = Buffer.isBuffer(value) ? Uint8Array.from(value) : JSON.stringify(value);
	if (host) return fetch(url, { method, headers, body });
	const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
		method, url: url.pathname, headers: { ...headers, host: url.host },
	});
	const output = new Headers();
	let status = 0, content: string | undefined;
	const res = {
		setHeader(key: string, value: string) { output.set(key,String(value)); },
		writeHead(code: number, values: Record<string,string>) {
			status = code;
			for (const [k,v] of Object.entries(values)) this.setHeader(k,v);
		},
		end(text?: string) { content = text; },
	};
	await explorer(req as unknown as IncomingMessage,res as unknown as ServerResponse);
	return new Response(content, { status, headers: output });
}
const config = { kind: "folder-zip", archive_version: 1, name: "project.v2", parent: "", total_bytes: 0 };
async function upload(parent = "") {
	const plan = planStoreZip([{ path: "project.v2/", size: 0n },
		{ path: "project.v2/file", size: 2n, async *open() { yield Buffer.from("ok"); } }]);
	const data = Buffer.concat(await Array.fromAsync(streamStoreZip(plan)));
	const init = await request("",{ ...config, parent, total_bytes: data.length });
	expect(init.status).toBe(201);
	const { upload_id } = await init.json();
	expect((await request("/" + upload_id, data, "PATCH")).ok).toBe(true);
	return "/" + upload_id;
}
it("restores folder kind after PATCH, retains staging across conflicts and publishes without clobbering", async () => {
	const id = await upload();
	await stop();
	await start();
	expect((await request(id,undefined,"HEAD")).headers.get("upload-kind")).toBe("folder-zip");
	const save = (mode: string) => request(id + "/complete",{ mode });
	expect((await save("replace")).status).toBe(400);
	expect((await request(id + "/complete",{ kind: "file" })).status).toBe(400);
	await mkdir(join(root,"project.v2"));
	expect((await save("create")).status).toBe(409);
	const stage = join(root,".nimblings/tmp/file-uploads",id + ".extracting");
	await writeFile(join(stage,"rogue"),"unexpected");
	await link(join(stage,"file"), join(root,"alias"));
	expect((await request("/../files/alias",undefined,"GET")).status).toBe(403);
	await rm(join(root,"alias"));
	await rm(join(stage,"file"));
	await symlink(join(root,"project.v2"),join(stage,"file"));
	const response = await save("auto-rename");
	const result = await response.json();
	expect(result).toMatchObject({ kind: "directory", path: "project.v2 (1)", file_count: 1, directory_count: 1, extracted_bytes: 2 });
	expect((await lstat(join(root,result.path,"file"))).isFile()).toBe(true);
	await expect(lstat(join(root,result.path,"rogue"))).rejects.toMatchObject({code:"ENOENT"});
	expect(await readFile(join(root,result.path,"file"),"utf8")).toBe("ok");
	expect((await save("replace")).status).toBe(400);
	await stop();
	await start();
	expect(await (await save("auto-rename")).json()).toEqual(result);
});
it("recovers publication after rename and before receipt without touching the destination", async () => {
	const id = await upload();
	await writeFile(join(root,"project.v2"),"keep");
	expect((await request(id + "/complete",{})).status).toBe(409);
	await stop();
	const base = join(root,".nimblings/tmp/file-uploads",id);
	const { dev, ino } = await lstat(base + ".extracting");
	const name = "project.v2 (1)";
	const result = { status:"completed", kind:"directory", name, path:name, size:123, mtime_ms:1,
		archive_bytes:123, extracted_bytes:2, file_count:1, directory_count:1, skipped_count:0 };
	await writeFile(base + ".publishing.json",JSON.stringify({dev,ino,mode:"auto-rename",result}));
	await rename(base + ".extracting",join(root,name));
	await start();
	expect((await request(id,undefined,"HEAD")).headers.get("upload-state")).toBe("completed");
	expect(await (await request(id + "/complete",{mode:"auto-rename"})).json()).toEqual(result);
	expect((await request(id,undefined,"DELETE")).status).toBe(409);
	expect(await readFile(join(root,"project.v2"),"utf8")).toBe("keep");
	expect(await readFile(join(root,name,"file"),"utf8")).toBe("ok");
});
it("serializes competing destinations and allows independent parents", async () => {
	await mkdir(join(root,"other"));
	const ids = await Promise.all([upload(),upload(),upload("other")]);
	const saves = await Promise.all(ids.map(id => request(id + "/complete",{})));
	expect(saves.map(r => r.status).sort()).toEqual([200,200,409]);
	const loser = ids[saves.findIndex(r => r.status === 409)]!;
	expect((await request(loser,undefined,"DELETE")).ok).toBe(true);
	expect(await readFile(join(root,"project.v2/file"),"utf8")).toBe("ok");
});
it("enforces archive identity, protected parents and DB paths", async () => {
	for (const change of [{parent:".NIMBLINGS"}, {name:".nimblings"}, {name:"db"}, {archive_version:2}]) {
		expect((await request("",{ ...config,...change })).ok).toBe(false);
	}
	const data = { ...config, client_upload_id: "same" };
	expect((await request("",data)).status).toBe(201);
	expect((await request("",{ ...data, kind:"file", archive_version:undefined })).status).toBe(409);
});

it("pins the verified parent and distinguishes syscall failures from name conflicts", async () => {
	const parent = join(root,"parent"), stage = join(root,"stage");
	await mkdir(parent);
	await mkdir(stage);
	const original = await lstat(parent);
	await rename(parent,parent+"-old");
	await mkdir(parent);
	const dest = join(parent,"target");
	await expect(publishDirectory(stage,dest,original)).rejects.toMatchObject({code:"parent_changed"});
	const current = await lstat(parent);
	await publishDirectory(stage,dest,current);
	expect((await lstat(dest)).isDirectory()).toBe(true);
	await expect(publishDirectory(stage,dest,current)).rejects.toMatchObject({code:"publish_failed"});
});

it("releases invalid uploads immediately and removes orphan extraction state on startup", async () => {
	const dir = join(root,".nimblings/tmp/file-uploads");
	await mkdir(dir,{recursive:true});
	const orphan = join(dir,crypto.randomUUID());
	await mkdir(orphan+".extracting");
	await writeFile(orphan+".publishing.json","{}");
	for (let i=0;i<10;i++) {
		const init = await request("",{...config,total_bytes:3});
		expect(init.status).toBe(201);
		const id = "/" + (await init.json()).upload_id;
		await request(id,Buffer.from("bad"),"PATCH");
		expect((await request(id+"/complete",{})).status).toBe(400);
		expect((await request(id,undefined,"HEAD")).status).toBe(404);
	}
	for (const ext of [".extracting",".publishing.json"]) await expect(lstat(orphan+ext)).rejects.toMatchObject({code:"ENOENT"});
});
