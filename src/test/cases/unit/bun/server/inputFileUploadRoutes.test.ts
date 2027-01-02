import { it, expect } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createDraftSessionAdmission } from "../../../../../storage";
import { createWorkspaceRouteHandler } from "../../../../../server/http/workspaceRoutes";
import { handleAppServerNodeHttpRequest } from "../../../../../server/http/server";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { HTTP_ROUTE_CHARACTERIZATION_GROUPS } from "../../../../support/fixtures/server/httpRouteCatalogCharacterization";
import { ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { releaseInputUploadCache, pinStagedInputUpload, INPUT_UPLOAD_LIMITS } from "../../../../../storage/commands/inputUploadStaging";
import { readFileSync } from "node:fs";

async function host(draft: boolean) {
	const db = await openTempSessionDb("session_app_server");
	const admission = createDraftSessionAdmission({ project_root: db.session.project_root });
	const workspaceRoute = createWorkspaceRouteHandler({ allowDrafts: draft, admission } as Parameters<typeof createWorkspaceRouteHandler>[0]);
	const context = { db, sessionId: db.session.session_id } as AppServerContext;
	return { db, admission, async request(method: string, url: string, payload: string | Buffer = "", headers: Record<string,string> = {}) {
		const data = Buffer.from(["GET","HEAD"].includes(method) ? "" : payload);
		const req = Object.assign(Readable.from([data]), { method, url, headers: { "content-length": String(data.length), ...headers } }) as unknown as IncomingMessage;
		let status = 0, result = "", responseHeaders: Record<string,string> = {};
		const res = { writeHead(code: number, values: Record<string,string>) { status = code; responseHeaders = values; },
			end(body: string) { result = method === "HEAD" ? "" : body; } } as unknown as ServerResponse;
		await handleAppServerNodeHttpRequest(context, req, res, { workspaceRoute });
		return { status, headers: responseHeaders, body: result };
	} };
}
it.each([false,true])("handles the complete file transport with draft=%s", async draft => {
	const { admission, request } = await host(draft);
	try {
		const root = "/sessions/" + (draft ? "draft" : "session_app_server") + "/input-uploads";
		expect((await request("POST", root.replace("input-uploads","input-images"), "123", { "x-input-filename": "%zz" })).status).toBe(400);
		const input = JSON.stringify({ client_upload_id: "one", filename: "a.pdf", size_bytes: 3 });
		expect((await request("POST", root, input, { origin: "https://wrong", host: "localhost" })).status).toBe(403);
		const created = await request("POST", root, input);
		expect(created.status).toBe(201);
		expect((await request("POST",root,input,{"x-input-scope":"another"})).status).toBe(409);
		expect(JSON.parse(created.body).workspace).toMatch(/^[0-9a-f]{64}$/);
		const path = root + "/" + JSON.parse(created.body).upload_id;
		expect((await request("HEAD", path)).headers["upload-offset"]).toBe("0");
		expect((await request("PATCH", path, "abc", { "upload-offset": "0" })).status).toBe(200);
		expect(await request("PATCH", path, "abc", { "upload-offset": "0" })).toMatchObject({ status: 409, headers: { "upload-offset": "3" } });
		expect((await request("HEAD", path)).headers["upload-offset"]).toBe("3");
		for (const method of ["GET","HEAD"]) {
			const probe = await request(method,path+"?digest=1");
			expect(probe.status).toBe(200);
			expect(probe.headers["upload-state"]).toBe("uploading");
			expect(probe.headers["upload-digest"]).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
			for (const query of ["?digest=0","?digest=1&digest=1","?digest=1&x=1"])
				expect((await request(method,path+query)).status).toBe(400);
		}
		const done = await request("POST", path + "/complete");
		expect(JSON.parse(done.body)).toMatchObject({ status: "staged", filename: "a.pdf", size_bytes: 3 });
		expect((await request("HEAD", path+"?digest=1")).headers["upload-state"]).toBe("complete");
		expect((await request("DELETE", path)).status).toBe(200);
		const second = await request("POST", root, input.replace("one", "two"));
		expect((await request("DELETE", root + "/" + JSON.parse(second.body).upload_id)).status).toBe(200);
	} finally { admission.dispose(); }
});
it.each([false, true])("releases only unpinned image quota immediately with draft=%s", async draft => {
	const { db, admission, request } = await host(draft);
	try {
		const id = draft ? "draft" : "session_app_server";
		const root = "/sessions/" + id + "/input-images";
		const stage = () => request("POST", root, ORDERED_INPUT_PNG, { "content-type": "image/png" });
		const upload = (token: string) => request("POST", root, ORDERED_INPUT_PNG, { "x-input-cancel-token": token });
		expect((await upload("bad!")).status).toBe(400);
		expect((await upload("x".repeat(129))).status).toBe(400);
		expect((await request("DELETE", root + "/early")).status).toBe(200);
		expect(await upload("early")).toMatchObject({ status: 409, body: JSON.stringify({ status: "error", code: "upload_cancelled" }) });
		const late = JSON.parse((await upload("late")).body);
		releaseInputUploadCache(draft ? admission.uploadOwner(id) : db);
		expect((await request("DELETE", root + "/late")).status).toBe(200);
		expect((await request("DELETE", root + "/" + late.upload_token)).status).toBe(404);
		const first = JSON.parse((await stage()).body);
		const path = root + "/" + first.upload_token;
		for (let i = 1; i < INPUT_UPLOAD_LIMITS.maxSessionImages; i++) expect((await stage()).status).toBe(201);
		expect((await stage()).status).toBe(429);
		expect((await request("DELETE", path, "", { "sec-fetch-site": "cross-site" })).status).toBe(403);
		expect((await request("DELETE", path + "?extra=1")).status).toBe(400);
		const owner = draft ? admission.uploadOwner(id) : db;
		const pin = pinStagedInputUpload(owner, first.artifact_id, first.upload_token);
		expect((await request("DELETE", path)).status).toBe(409);
		expect(pin.readBytes()).toEqual(ORDERED_INPUT_PNG);
		pin.release(false);
		expect(await request("DELETE", path)).toMatchObject({ status: 200, body: JSON.stringify({ status: "cancelled" }) });
		expect((await request("DELETE", path)).status).toBe(404);
		const replacement = await stage();
		expect(replacement.status).toBe(201);
		const next = JSON.parse(replacement.body);
		pinStagedInputUpload(owner, next.artifact_id, next.upload_token).release(true);
		expect((await request("DELETE", root + "/" + next.upload_token)).status).toBe(404);
	} finally { admission.dispose(); }
});

it("matches the attachment route catalog without a listener", async () => {
	const { admission, request } = await host(false);
	const path = "src/test/support/fixtures/server/http-route-catalog-characterization.json";
	const old = JSON.parse(readFileSync(path,"utf8"));
	const result: Record<string,unknown> = {};
	for (const group of HTTP_ROUTE_CHARACTERIZATION_GROUPS) {
		if (!/^binary:(input_image_discard|input_upload_|attachment_archive|artifact_content)/.test(group.key)) { result[group.key] = old[group.key]; continue; }
		const cells: Record<string,unknown> = {};
		for (const cell of group.cells) {
			const { status, headers, body } = await request(cell.method, cell.path, cell.body);
			cells[cell.name] = { method: cell.method, path: cell.path, requestBytes: ["GET","HEAD"].includes(cell.method) ? 0 : Buffer.byteLength(cell.body ?? ""),
				status, contentType: headers["content-type"] ?? null, allow: headers.allow ?? null, body };
		}
		result[group.key] = cells;
	}
	expect(result).toEqual(old);
	admission.dispose();
});
