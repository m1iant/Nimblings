import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUploadQueue, type UploadTask } from "../../../../../webUI/files/uploadQueue";
import * as uploadQueue from "../../../../../webUI/files/uploadQueue";
import WorkspaceFilesPage, { PreviewBoundary } from "../../../../../webUI/files/workspaceFilesPage";
import { droppedSources } from "../../../../../webUI/files/folderSelection";
import { WorkspaceUploadPanel } from "../../../../../webUI/files/workspaceUploadPanel";

const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const base = "/workspace/explorer/uploads";
const file = (content = "abcd", name = "a", lastModified = 42) => new File([content], name, { lastModified });
const init = (offset = 0, total_bytes = 4) => Response.json({ upload_id: id, chunk_size: 2, offset, total_bytes });
const patch = (offset: number) => Response.json({ offset });
const head = (offset: number, state = "uploading", digest?: string) => new Response(null, { headers: {
	"upload-offset": String(offset), "upload-length": "4", "upload-state": state,
	...(digest ? { "upload-digest": digest } : {}),
} });
// SHA-256("ab") for verifying resumed 2-byte prefix of "abcd".
const abDigest = "fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603";
const result = { status: "completed", path: "docs/a", name: "a", size: 4, mtime_ms: 22 };
const done = () => Response.json(result);
const conflict = (code: string, details: object = {}) => Response.json({ code, ...details }, { status: 409 });
const refresh = vi.fn();
const send = vi.fn<(url: string, request: RequestInit) => Promise<Response>>();
let queue: ReturnType<typeof createUploadQueue>;
let storage: Map<string, string>;

beforeEach(() => {
	storage = new Map();
	vi.stubGlobal("sessionStorage", {
		getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value),
		removeItem: (key: string) => storage.delete(key),
	});
	vi.stubGlobal("fetch", send);
	queue = createUploadQueue(refresh, undefined, "/workspace/a");
});
afterEach(() => {
	queue.stop();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});
function respond(...responses: Response[]) {
	for (const response of responses) send.mockResolvedValueOnce(response);
}
function methods() { return send.mock.calls.map(([, req]) => req.method); }
function pending(_url: string, request: RequestInit) {
	return new Promise<Response>((_, reject) => request.signal?.addEventListener("abort", () => reject(request.signal?.reason)));
}
function task(index = 0) { return queue.snapshot()[index]; }
async function state(expected: UploadTask["state"], index = 0) {
	await expect.poll(() => task(index)?.state, { interval: 5 }).toBe(expected);
}
function panel() {
	return renderToStaticMarkup(createElement(WorkspaceUploadPanel, { queue, open: () => {} }));
}

it("serializes files, locks the parent, sends raw slices, skips empty PATCH and refreshes only completed targets", async () => {
	const receipt = Promise.withResolvers<Response>();
	respond(init(), patch(2), patch(4));
	send.mockReturnValueOnce(receipt.promise);
	respond(init(0, 0), Response.json({ ...result, path: "other/empty", name: "empty", size: 0 }));
	queue.enqueue([file()], "docs");
	queue.enqueue([file("", "empty")], "other");
	await state("saving");
	expect(task(1).state).toBe("queued");
	expect(panel()).toContain("Saving…");
	expect(refresh).not.toHaveBeenCalled();
	expect(send.mock.calls[0][0]).toBe(base);
	expect(JSON.parse(String(send.mock.calls[0][1].body))).toEqual({
		parent: "docs", name: "a", total_bytes: 4, client_upload_id: task().clientUploadId,
	});
	for (const index of [1, 2]) {
		const [url, req] = send.mock.calls[index];
		expect(url).toBe(`${base}/${id}`);
		expect(req.headers).toMatchObject({ "Upload-Offset": String((index - 1) * 2) });
		expect(await (req.body as Blob).text()).toBe(index === 1 ? "ab" : "cd");
	}
	receipt.resolve(done());
	await state("completed", 1);
	expect(methods()).toEqual(["POST", "PATCH", "PATCH", "POST", "POST", "POST"]);
	expect(refresh.mock.calls).toEqual([["docs"], ["other"]]);
	expect(panel()).toContain("Copy path");
	expect(panel()).toContain("Open");
	queue.clearCompleted(["doc"]);
	expect(queue.snapshot()).toHaveLength(2);
	queue.clearCompleted(["docs"]);
	expect(queue.snapshot().map(t => t.result?.path)).toEqual(["other/empty"]);
	queue.clearCompleted(["other/empty"]);
	expect(panel()).not.toContain("Open");
	for (const [, req] of send.mock.calls) expect(req.headers).toMatchObject({ "X-Nimblings-Explorer": "1" });
});

it("pauses without DELETE and resumes at the server-committed offset", async () => {
	respond(init());
	send.mockImplementationOnce(pending);
	respond(head(2, "uploading", abDigest), patch(4), done());
	queue.enqueue([file()], "");
	await state("uploading");
	queue.pause(task());
	expect(task().state).toBe("paused");
	expect(task().uploadedBytes).toBe(0);
	queue.resume(task());
	await state("completed");
	expect(methods()).toEqual(["POST", "PATCH", "HEAD", "PATCH", "POST"]);
	expect(send.mock.calls[3][1].headers).toMatchObject({ "Upload-Offset": "2" });
});

it("resyncs transient failures using HEAD and follows authoritative 409 offsets", async () => {
	respond(init());
	send.mockRejectedValueOnce(new TypeError("network"));
	respond(head(0), conflict("offset_mismatch", { offset: 2 }), head(2, "uploading", abDigest), patch(4), done());
	queue.enqueue([file()], "");
	await state("completed");
	expect(methods()).toEqual(["POST", "PATCH", "HEAD", "PATCH", "HEAD", "PATCH", "POST"]);
	expect(send.mock.calls[5][1].headers).toMatchObject({ "Upload-Offset": "2" });
});

it.each([413, 507, 404])("stops without automatic retries on %i", async status => {
	respond(init(), Response.json({ code: "failure" }, { status }));
	queue.enqueue([file()], "");
	await state("error");
	expect(methods()).toEqual(["POST", "PATCH"]);
});

it("bounds repeated offset conflicts", async () => {
	respond(init(), ...Array.from({ length: 4 }, () => conflict("offset_mismatch", { offset: 0 })));
	queue.enqueue([file()], "");
	await state("error");
	expect(send).toHaveBeenCalledTimes(5);
});

it("requires reconfirmation for changed targets and saves without re-upload", async () => {
	respond(init(), patch(2), patch(4), conflict("already_exists", { target_kind: "file", target_version: "1:1" }),
		conflict("target_changed", { target_version: "2:2" }), conflict("target_changed", { target_version: null }), done());
	queue.enqueue([file()], "docs");
	await state("conflict");
	for (const expected_target_version of ["1:1", "2:2"]) {
		expect(task().targetVersion).toBe(expected_target_version);
		queue.save(task(), { mode: "replace", expected_target_version });
		await state("conflict");
		expect(send.mock.lastCall?.[1].body).toBe(JSON.stringify({ mode: "replace", expected_target_version }));
	}
	expect(panel()).toContain("Retry save");
	queue.save(task(), { mode: "create" });
	await state("completed");
	expect(methods().filter(method => method === "PATCH")).toHaveLength(2);
});

it("disables replace for directories and shows the actual auto-renamed path", async () => {
	respond(init(4), conflict("already_exists", { target_kind: "dir", target_version: null }),
		Response.json({ ...result, path: "docs/a (1)" }));
	queue.enqueue([file()], "docs");
	await state("conflict");
	expect(panel()).toMatch(/disabled=""[^>]*>Replace/);
	queue.save(task(), { mode: "auto-rename" });
	await state("completed");
	expect(panel()).toContain("docs/a (1)");
	expect(methods()).toEqual(["POST", "POST", "POST"]);
});

it("reconciles a DELETE racing COMPLETE via its actual receipt", async () => {
	respond(init(4));
	send.mockImplementationOnce(pending);
	respond(conflict("already_completed"), conflict("already_completed", { result }));
	queue.enqueue([file()], "docs");
	await state("saving");
	queue.cancel(task());
	await state("completed");
	expect(methods()).toEqual(["POST", "POST", "DELETE", "POST"]);
	expect(task().result).toEqual(result);
});

async function recover(response: Response) {
	respond(init());
	send.mockImplementationOnce(pending);
	queue.enqueue([file()], "docs");
	await state("uploading");
	queue.stop();
	queue = createUploadQueue(refresh, undefined, "/workspace/a");
	respond(response);
	queue.restore();
}

it("recovers only matching files and removes finished metadata", async () => {
	await recover(head(2));
	await state("choose");
	for (const wrong of [file("abc"), file("abcd", "b"), file("abcd", "a", 51)]) {
		queue.resume(task(), wrong);
		expect(task().message).toContain("original file");
	}
	respond(head(2, "uploading", abDigest), patch(4), done());
	queue.resume(task(), file());
	await state("completed");
	expect(storage.size).toBe(0);
	expect(methods()).toEqual(["POST", "PATCH", "HEAD", "HEAD", "PATCH", "POST"]);
});

it("rejects resume when selected file has matching metadata but different prefix content", async () => {
	await recover(head(2));
	await state("choose");
	respond(head(2, "uploading", abDigest));
	queue.resume(task(), file("xxcd"));
	await expect.poll(() => task().message ?? "", { interval: 5 }).toContain("content differs");
	expect(task().state).toBe("choose");
	expect(methods()).toEqual(["POST", "PATCH", "HEAD", "HEAD"]);
});

it("restores 100%-uploaded conflicts after reload without requiring local file re-selection", async () => {
	await recover(head(4));
	respond(conflict("already_exists", { target_kind: "file", target_version: "v1" }));
	await state("conflict");
	expect(methods()).toEqual(["POST", "PATCH", "HEAD", "POST"]);
});

it("parks overflow tasks in waiting on upload_quota_exceeded and auto-resumes when a slot frees", async () => {
	const secondId = "11111111-2222-3333-4444-555555555555";
	respond(
		init(4),
		conflict("already_exists", { target_kind: "file", target_version: "v1" }),
		conflict("upload_quota_exceeded"),
	);
	queue.enqueue([file("abcd", "a"), file("abcd", "b")], "docs");
	await state("conflict", 0);
	await state("waiting", 1);
	expect(panel()).toContain("Waiting for slot");
	respond(done(), Response.json({ upload_id: secondId, chunk_size: 2, offset: 4, total_bytes: 4 }), done());
	queue.save(task(0), { mode: "replace", expected_target_version: "v1" });
	await state("completed", 0);
	await state("completed", 1);
});

it.each([404, 200])("clears expired or completed recovery records (%i)", async status => {
	await recover(status === 404 ? new Response(null, { status }) : head(4, "completed"));
	await expect.poll(() => queue.snapshot().length).toBe(0);
	expect(storage.size).toBe(0);
});

it("works without storage and treats DELETE 404 as gone", async () => {
	vi.stubGlobal("sessionStorage", undefined);
	queue.restore("/workspace/a");
	respond(init(4), conflict("already_exists"), new Response(null, { status: 404 }));
	queue.enqueue([file()], "");
	await state("conflict");
	queue.cancel(task());
	await expect.poll(() => queue.snapshot().length).toBe(0);
});

it("isolates upload recovery per workspace scope and ignores legacy global records", async () => {
	storage.set("nimblings:uploads", JSON.stringify([{
		uploadId: id, clientUploadId: "legacy", parent: "docs", name: "legacy.bin", totalBytes: 4, lastModified: 1, chunkSize: 2,
	}]));
	// Unknown scope never restores legacy or scoped entries
	const unscoped = createUploadQueue(refresh);
	unscoped.restore();
	expect(unscoped.snapshot()).toEqual([]);

	// Workspace A starts an upload and pauses on reload
	respond(init());
	send.mockImplementationOnce(pending);
	queue.enqueue([file()], "docs");
	await state("uploading");
	queue.stop();

	// Workspace B on the same origin does not see A's upload and cannot wipe A's storage
	const queueB = createUploadQueue(refresh);
	queueB.restore("/workspace/b");
	expect(queueB.snapshot()).toEqual([]);
	expect(storage.has("nimblings:uploads:v2:/workspace/a")).toBe(true);
	queueB.stop();

	// Returning to Workspace A restores A's task cleanly
	queue = createUploadQueue(refresh);
	respond(head(2));
	queue.restore("/workspace/a");
	await state("choose");
	expect(task().name).toBe("a");
	expect(task().targetDirectory).toBe("docs");
});

it("preserves already-enqueued tasks when workspace identity binds late on the same queue instance", async () => {
	// Pre-populate duplicate saved records in both /workspace/a and /workspace/b so dedup is verified on every restore path
	const priorA = {
		uploadId: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee", clientUploadId: "prior-client", parent: "docs", name: "prior.bin",
		totalBytes: 4, lastModified: 1, chunkSize: 2,
	};
	const priorB = {
		uploadId: "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee", clientUploadId: "b-client", parent: "docs", name: "other.bin",
		totalBytes: 4, lastModified: 1, chunkSize: 2,
	};
	storage.set("nimblings:uploads:v2:/workspace/a", JSON.stringify([priorA, priorA]));
	storage.set("nimblings:uploads:v2:/workspace/b", JSON.stringify([priorB, priorB]));
	const lateQueue = createUploadQueue(refresh);
	send.mockImplementationOnce(pending);
	lateQueue.enqueue([file("abcd", "fresh.bin")], "uploads");
	expect(lateQueue.snapshot().map(item => item.name)).toEqual(["fresh.bin"]);

	// Late-binding workspace scope must keep the in-flight/queued upload and merge deduplicated saved tasks
	lateQueue.restore("/workspace/a");
	expect(lateQueue.snapshot().map(item => item.name)).toEqual(["fresh.bin", "prior.bin"]);

	// Switching to a different workspace scope resets, isolates, and still deduplicates recovered tasks
	lateQueue.restore("/workspace/b");
	expect(lateQueue.snapshot().map(item => item.name)).toEqual(["other.bin"]);
	lateQueue.stop();
});

it("keeps files and folders in a mixed drop", async () => {
	const valid = file();
	const data = { items: [
		{ kind: "file", webkitGetAsEntry: () => ({ name: "empty", isDirectory: true, createReader: () => ({ readEntries: (done: Function) => done([]) }) }) },
		{ kind: "file", getAsFile: () => valid },
	] } as unknown as DataTransfer;
	expect(await droppedSources(data)).toMatchObject({ sources: [
		{ kind: "directory", name: "empty", entries: [{ path: "empty/" }] }, { kind: "file", file: valid },
	], skippedCount: 0 });
});

it("keeps independent upload controls during a preview failure", async () => {
	respond(init());
	send.mockImplementationOnce(pending);
	queue.enqueue([file()], "");
	await state("uploading");
	vi.stubGlobal("location", { search: "?files=1&file=broken.md" });
	vi.spyOn(uploadQueue, "createUploadQueue").mockReturnValue(queue);
	const render = PreviewBoundary.prototype.render;
	vi.spyOn(PreviewBoundary.prototype, "render").mockImplementation(function (this: PreviewBoundary) {
		this.state = PreviewBoundary.getDerivedStateFromError();
		return render.call(this);
	});
	const html = renderToStaticMarkup(createElement(WorkspaceFilesPage));
	expect(html).toContain("Preview unavailable");
	expect(html).toContain("Pause");
	expect(send.mock.lastCall?.[1].signal?.aborted).toBe(false);
});

it("retries only cancellation when DELETE fails and never replays a save", async () => {
	respond(init(4), conflict("already_exists"), Response.json({}, { status: 503 }), Response.json({ status: "cancelled" }));
	queue.enqueue([file()], "docs");
	await state("conflict");
	queue.cancel(task());
	await state("cancel-error");
	expect(panel()).toContain("Retry cancellation");
	queue.cancel(task());
	await expect.poll(() => queue.snapshot().length).toBe(0);
	expect(methods()).toEqual(["POST", "POST", "DELETE", "DELETE"]);
});

it("retries a 503 at most three times and checks the server before every retry", async () => {
	respond(init());
	for (let i = 0; i < 4; i++) {
		if (i) respond(head(0));
		respond(Response.json({}, { status: 503 }));
	}
	queue.enqueue([file()], "docs");
	await expect.poll(() => task().state, { timeout: 5000 }).toBe("error");
	expect(methods()).toEqual(["POST", "PATCH", "HEAD", "PATCH", "HEAD", "PATCH", "HEAD", "PATCH"]);
});

it("removes queued tasks locally without interrupting the active upload", async () => {
	respond(init());
	send.mockImplementationOnce(pending);
	queue.enqueue([file(), file("other")], "docs");
	await state("uploading");
	queue.cancel(task(1));
	expect(queue.snapshot()).toHaveLength(1);
	expect(send.mock.lastCall?.[1].signal?.aborted).toBe(false);
	expect(methods()).toEqual(["POST", "PATCH"]);
});

it("reconciles cancellation during INIT using the same client upload id", async () => {
	send.mockImplementationOnce(pending);
	respond(init(), Response.json({ status: "cancelled" }));
	queue.enqueue([file()], "docs");
	queue.cancel(task());
	await expect.poll(() => queue.snapshot().length).toBe(0);
	expect(methods()).toEqual(["POST", "POST", "DELETE"]);
	expect(send.mock.calls[1][1].body).toBe(send.mock.calls[0][1].body);
	expect(send.mock.calls[2][0]).toBe(`${base}/${id}`);
});

it("times out a stalled PATCH and retries after HEAD", async () => {
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	const clock = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 60000 ? 5 : ms));
	respond(init());
	send.mockImplementationOnce(pending);
	respond(head(2, "uploading", abDigest), patch(4), done());
	queue.enqueue([file()], "");
	await state("completed");
	expect(clock).toHaveBeenCalledWith(30000);
	expect(methods()).toEqual(["POST", "PATCH", "HEAD", "PATCH", "POST"]);
	expect(send.mock.calls[3][1].headers).toMatchObject({ "Upload-Offset": "2" });
});

it("does not advance past an offset mismatch with different bytes", async () => {
	respond(init(), conflict("offset_mismatch",{offset:2}), head(2,"uploading","bad"));
	queue.enqueue([file()],"");
	await state("error");
	expect(methods()).toEqual(["POST","PATCH","HEAD"]);
	expect(task().verifyResume).toBe(true);
});

it("retries quota waits without a local completion", async () => {
	respond(conflict("upload_quota_exceeded"), init(), patch(2), patch(4), done());
	queue.enqueue([file()],"");
	await state("waiting");
	await expect.poll(() => task()?.state, {timeout:3000}).toBe("completed");
});

it("wakes a quota waiter on a matching workspace notification", async () => {
	let notify: ((event: {data:string}) => void) | undefined;
	vi.stubGlobal("window", {});
	vi.stubGlobal("navigator", { locks: { request: (_name: string, _options: unknown, run: (lock: object) => Promise<void>) => run({}) } });
	vi.stubGlobal("BroadcastChannel", class {
		set onmessage(fn: typeof notify) { notify = fn; }
		postMessage() {}
		close() {}
	});
	respond(conflict("upload_quota_exceeded"), init(), patch(2), patch(4), done());
	queue.enqueue([file()],"");
	await state("waiting");
	notify!({ data: "/workspace/b" });
	expect(task().state).toBe("waiting");
	notify!({ data: "/workspace/a" });
	await state("completed");
});

it("persists folder identity, hides Replace on file collision and replays complete after timeout", async () => {
	const { folderUploadSource } = await import("../../../../../webUI/files/folderUploadSource");
	const folder = folderUploadSource({ kind:"directory", name:"a", entries:[{path:"a/"}], skippedCount:1 });
	respond(Response.json({upload_id:id, kind:"folder-zip", chunk_size:4194304, offset:0, total_bytes:folder.size}),
		patch(folder.size), conflict("already_exists",{target_kind:"file",target_version:"v"}));
	queue.enqueue([folder],"docs");
	await state("conflict");
	expect(JSON.parse(String(send.mock.calls[0]![1].body))).toMatchObject({ name:"a",kind:"folder-zip",archive_version:1,skipped_count:1 });
	expect([...storage.values()].join("")).toContain("folder-zip");
	expect(panel()).not.toContain("Replace");
	send.mockRejectedValueOnce(new TypeError("connection lost"));
	respond(new Response(null,{headers:{"upload-state":"completed","upload-length":String(folder.size),"upload-offset":String(folder.size)}}),
		Response.json({...result,kind:"directory",path:"docs/a (1)"}));
	queue.save(task(),{mode:"auto-rename"});
	await state("completed");
	expect(methods()).toEqual(["POST","PATCH","POST","POST","HEAD","POST"]);
	expect(task().result?.path).toBe("docs/a (1)");
});

it("finishes restored folder uploads without a File after the last PATCH", async () => {
	storage.set("nimblings:uploads:v2:/workspace/a",JSON.stringify([{
		uploadId:id, clientUploadId:"client", kind:"folder-zip", parent:"docs", name:"a",
		totalBytes:123, chunkSize:4194304, lastModified:0,
	}]));
	respond(new Response(null,{headers:{"upload-state":"uploading","upload-kind":"folder-zip","upload-length":"123","upload-offset":"123"}}),
		Response.json({...result,kind:"directory"}));
	queue.restore();
	await state("completed");
	expect(methods()).toEqual(["HEAD","POST"]);
	expect(task().result?.kind).toBe("directory");
});
