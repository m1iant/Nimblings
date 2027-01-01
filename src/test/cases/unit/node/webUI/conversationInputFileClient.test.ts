import { discardInterruptedUploads } from "../../../../../webUI/conversations/input/uploadRecovery";
import { createHash } from "node:crypto";
import {
	filePrefixDigest,
	sampleFileFingerprint,
	scheduleUpload,
} from "../../../../../webUI/files/chunkedUploadTransfer";
import { it, expect, vi, afterEach } from "vitest";
import {
	releaseDraftFile,
	stagedFileSchema,
	uploadConversationFile,
	uploadProjectFile,
} from "../../../../../webUI/conversations/input/conversationInputFileClient";
import { uploadConversationImage } from "../../../../../webUI/conversations/input/conversationInputImageClient";

afterEach(() => vi.unstubAllGlobals());
const file = new File(["abcdef"], "résumé.pdf", { type: "application/pdf" });
const init = () => Response.json({ upload_id: "upload_1", offset: 0, chunk_bytes: 3 });
const staged = {
	type: "file",
	status: "staged",
	session_id: "s",
	filename: file.name,
	mime: file.type,
	size_bytes: 6,
	artifact_id: "artifact_1",
	upload_token: "upload_1",
	sha256: "a".repeat(64),
	expires_at: "2030-01-01T00:00:00Z",
};

it("slices at server offsets and resynchronizes with HEAD after a conflict", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(init())
		.mockResolvedValueOnce(Response.json({ code: "input_upload_offset_mismatch" }, { status: 409 }))
		.mockResolvedValueOnce(new Response(null, { headers: { "Upload-Offset": "2" } }))
		.mockResolvedValueOnce(
			new Response(null, {
				headers: { "Upload-Offset": "2", "Upload-Digest": createHash("sha256").update("ab").digest("hex") },
			}),
		)
		.mockResolvedValueOnce(Response.json({ offset: 5 }))
		.mockResolvedValueOnce(Response.json({ offset: 6 }))
		.mockResolvedValueOnce(Response.json(staged));
	vi.stubGlobal("fetch", fetch);
	const progress: number[] = [];
	expect(await uploadConversationFile({ sessionId: "s", file, onProgress: (n) => progress.push(n) })).toEqual(staged);
	expect(progress).toEqual([2, 5, 6]);
	expect(fetch.mock.calls.map((c) => c[1].method)).toEqual(["POST", "PATCH", "HEAD", "HEAD", "PATCH", "PATCH", "POST"]);
	expect(fetch.mock.calls[4]![1].headers["Upload-Offset"]).toBe("2");
	expect(await fetch.mock.calls[4]![1].body.text()).toBe("cde");
	expect(fetch.mock.calls[6]![0]).toBe("/sessions/s/input-uploads/upload_1/complete");
});

it("cancels partial data independently of the aborted signal", async () => {
	const controller = new AbortController();
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(init())
		.mockResolvedValueOnce(Response.json({ offset: 3 }))
		.mockResolvedValueOnce(Response.json({}));
	vi.stubGlobal("fetch", fetch);
	await expect(
		uploadConversationFile({ sessionId: "s", file, signal: controller.signal, onProgress: () => controller.abort() }),
	).rejects.toThrow();
	expect(fetch.mock.calls[2]).toEqual(["/sessions/s/input-uploads/upload_1", { method: "DELETE", signal: expect.any(AbortSignal) }]);
});

it("stages zero bytes without PATCH", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(init())
		.mockResolvedValueOnce(Response.json({ ...staged, size_bytes: 0 }));
	vi.stubGlobal("fetch", fetch);
	await uploadConversationFile({ sessionId: "s", file: new File([], file.name) });
	expect(fetch).toHaveBeenCalledTimes(2);
});

it("uses only Explorer create mode and returns its project-relative path", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ upload_id: "u", offset: 0, chunk_size: 10 }))
		.mockResolvedValueOnce(Response.json({ offset: 6 }))
		.mockResolvedValueOnce(Response.json({ path: "trip/résumé.pdf" }));
	vi.stubGlobal("fetch", fetch);
	expect((await uploadProjectFile({ parent: "trip", file })).path).toBe("trip/résumé.pdf");
	expect(fetch.mock.calls.every((c) => c[0].startsWith("/workspace/explorer/uploads"))).toBe(true);
	expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual({ mode: "create" });
});

it("releases completed draft files using the session-bound token", async () => {
	const fetch = vi.fn().mockResolvedValue(Response.json({}));
	vi.stubGlobal("fetch", fetch);
	await releaseDraftFile(stagedFileSchema.parse(staged));
	expect(fetch).toHaveBeenCalledWith("/sessions/s/input-uploads/upload_1", { method: "DELETE", signal: expect.any(AbortSignal) });
});

it("encodes the original image filename", async () => {
	const { type, ...image } = staged;
	const fetch = vi.fn().mockResolvedValue(Response.json({ ...image, mime: "image/png", width: 1, height: 1 }));
	vi.stubGlobal("fetch", fetch);
	await uploadConversationImage({ sessionId: "s", image: new File(["png"], "café.png", { type: "image/png" }) });
	expect(fetch.mock.calls[0]![1].headers["x-input-filename"]).toEqual(encodeURIComponent("café.png"));
});

function storage() {
	const values = new Map<string, string>();
	vi.stubGlobal("sessionStorage", {
		getItem: (key: string) => values.get(key),
		setItem: (k: string, v: string) => values.set(k, v),
		removeItem: (k: string) => values.delete(k),
	});
	return values;
}
const send = () => uploadConversationFile({ sessionId: "s", file });
const sha = (input: string | Buffer) => createHash("sha256").update(input).digest();
const prefix = sha("abc");
const full = sha(Buffer.concat([prefix, Buffer.from("def")]));
it.each(["resume", "restart", "completed"])("validates resumable content before reuse: %s", async (mode) => {
	const records = storage();
	const done = mode === "completed";
	const offset = done ? 6 : 3;
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(init())
		.mockResolvedValueOnce(Response.json({ offset: 3 }));
	if (done) fetch.mockResolvedValueOnce(Response.json({ offset: 6 }));
	fetch.mockRejectedValueOnce(new TypeError("network"));
	if (!done) for (let retry = 0; retry < 3; retry++) fetch.mockRejectedValueOnce(new TypeError("network"));
	vi.stubGlobal("fetch", fetch);
	await expect(send()).rejects.toThrow("network");
	expect(records.size).toBe(1);
	expect(fetch.mock.calls.some((c) => c[1].method === "DELETE")).toBe(false);
	const start = fetch.mock.calls.length;
	fetch
		.mockResolvedValueOnce(
			Response.json({ upload_id: "upload_1", offset, chunk_bytes: 3, state: done ? "complete" : "uploading" }),
		)
		.mockResolvedValueOnce(
			new Response(null, {
				headers: {
					"Upload-Offset": String(offset),
					"Upload-Digest": mode === "restart" ? "bad" : (done ? full : prefix).toString("hex"),
				},
			}),
		);
	if (mode === "restart")
		fetch
			.mockResolvedValueOnce(Response.json({}))
			.mockResolvedValueOnce(init())
			.mockResolvedValueOnce(Response.json({ offset: 3 }));
	if (!done) fetch.mockResolvedValueOnce(Response.json({ offset: 6 }));
	fetch.mockResolvedValueOnce(Response.json(staged));
	expect(await send()).toEqual(staged);
	const id = (i: number) => JSON.parse(fetch.mock.calls[i]![1].body).client_upload_id;
	expect(id(0)).toBe(id(start));
	expect(fetch.mock.calls[start + 1]![0]).toMatch(/digest=1$/);
	const calls = fetch.mock.calls.slice(start + 2);
	if (mode === "restart") {
		expect(calls[0]![1].method).toBe("DELETE");
		expect(id(start + 3)).not.toBe(id(0));
	}
	expect(calls.filter((c) => c[1].method === "PATCH").map((c) => c[1].headers["Upload-Offset"])).toEqual(
		done ? [] : mode === "restart" ? ["0", "3"] : ["3"],
	);
	expect(records.size).toBe(0);
});

it("keeps independent claims for duplicate files across failed attempts", async () => {
	storage();
	const ids: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url, opts) => {
			ids.push(JSON.parse(opts.body).client_upload_id);
			return Response.json({ code: "temporary" }, { status: 503 });
		}),
	);
	for (let i = 0; i < 2; i++) await Promise.allSettled([send(), send()]);
	expect(new Set(ids.slice(0, 2)).size).toBe(2);
	expect(ids.slice(2).sort()).toEqual(ids.slice(0, 2).sort());
});

it("cancels a queued attachment without network activity and admits in FIFO order", async () => {
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	const signal = new AbortController().signal;
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	const starts: number[] = [];
	const jobs = [0, 1, 2, 3, 4].map((i) =>
		scheduleUpload("session:s", signal, async () => {
			starts.push(i);
			await wait;
		}),
	);
	const controller = new AbortController();
	const onQueued = vi.fn();
	const queued = uploadConversationFile({ sessionId: "s", file, signal: controller.signal, onQueued });
	expect(onQueued).toHaveBeenCalledOnce();
	controller.abort();
	await expect(queued).rejects.toMatchObject({ name: "AbortError" });
	expect(starts).toEqual([0, 1, 2]);
	release();
	await Promise.all(jobs);
	expect(starts).toEqual([0, 1, 2, 3, 4]);
	expect(fetch).not.toHaveBeenCalled();
});

it("only retries active slot exhaustion", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ reason: "active_slots" }, { status: 429 }))
		.mockResolvedValueOnce(Response.json({}, { status: 429 }));
	vi.stubGlobal("fetch", fetch);
	await expect(send()).rejects.toThrow("discard interrupted uploads");
	expect(fetch).toHaveBeenCalledTimes(2);
});

it("computes compatible chained prefixes on HTTP and samples bounded slices", async () => {
	const signal = new AbortController().signal;
	vi.stubGlobal("crypto", {});
	expect(await filePrefixDigest(file, 6, 3, signal)).toBe(full.toString("hex"));
	const big = new File([new Uint8Array(1024 ** 2)], "test", { lastModified: 1 });
	const slice = vi.spyOn(big, "slice");
	const hash = await sampleFileFingerprint(big, signal);
	expect(slice.mock.calls.map(([a, b]) => b! - a!)).toEqual([65536, 65536, 65536]);
	vi.unstubAllGlobals();
	expect(await sampleFileFingerprint(big, signal)).toBe(hash);
});

function projectConflict() {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ upload_id: "u", offset: 0, chunk_size: 10 }))
		.mockResolvedValueOnce(Response.json({ offset: 6 }))
		.mockResolvedValueOnce(
			Response.json({ code: "already_exists", target_kind: "file", target_version: "v1" }, { status: 409 }),
		);
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

it.each(["v2", null])("reconfirms changed version or retries create on disappearance (%s)", async (version) => {
	const fetch = projectConflict()
		.mockResolvedValueOnce(Response.json({ code: "target_changed", target_version: version }, { status: 409 }))
		.mockResolvedValueOnce(Response.json({ path: "ok" }));
	await uploadProjectFile({
		file,
		parent: "",
		onConflict: async (info) => ({ mode: "replace", expected_target_version: info.version! }),
	});
	expect(fetch.mock.calls.slice(2).map((c) => JSON.parse(c[1].body))).toEqual([
		{ mode: "create" },
		{ mode: "replace", expected_target_version: "v1" },
		version ? { mode: "replace", expected_target_version: version } : { mode: "create" },
	]);
});
it("keeps the project upload pending until auto-rename", async () => {
	const fetch = projectConflict().mockResolvedValueOnce(Response.json({ path: "new" }));
	await uploadProjectFile({
		file,
		parent: "",
		onConflict: async () => {
			expect(fetch).toHaveBeenCalledTimes(3);
			return { mode: "auto-rename" };
		},
	});
	expect(JSON.parse(fetch.mock.calls[3]![1].body)).toEqual({ mode: "auto-rename" });
});
it("releases the project upload on abort while waiting for a decision", async () => {
	const fetch = projectConflict().mockResolvedValueOnce(Response.json({}));
	const controller = new AbortController();
	await expect(
		uploadProjectFile({
			file,
			parent: "",
			signal: controller.signal,
			onConflict: () => {
				controller.abort();
				return new Promise(() => {});
			},
		}),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(fetch.mock.calls[3]![1].method).toBe("DELETE");
	expect(fetch.mock.calls[3]![1].signal.aborted).toBe(false);
});

it("does not trust unrelated conflicts or unverified forward jumps", async () => {
	for (const code of ["input_upload_complete", "input_upload_offset_mismatch"]) {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(init())
			.mockResolvedValueOnce(Response.json({ code }, { status: 409 }))
			.mockResolvedValueOnce(new Response(null, { headers: { "upload-offset": "6" } }))
			.mockResolvedValueOnce(new Response(null, { headers: { "upload-offset": "6", "upload-digest": "bad" } }));
		vi.stubGlobal("fetch", fetch);
		await expect(send()).rejects.toThrow(code === "input_upload_complete" ? code : "Cannot verify upload offset");
		expect(fetch).toHaveBeenCalledTimes(code === "input_upload_complete" ? 2 : 4);
	}
});
it("explicit project cancellation cleans up without replacing", async () => {
	const fetch = projectConflict().mockResolvedValueOnce(Response.json({}));
	await expect(uploadProjectFile({ file, parent: "", onConflict: async () => "cancel" })).rejects.toMatchObject({
		name: "AbortError",
	});
	expect(fetch.mock.calls[3]![1].method).toBe("DELETE");
});

it("discards interrupted uploads but leaves claimed uploads alone", async () => {
	const records = storage();
	let reject!: (error: Error) => void;
	const pending = new Promise<Response>((_, fail) => { reject = fail; });
	const fetch = vi.fn().mockResolvedValueOnce(init()).mockReturnValueOnce(pending)
		.mockResolvedValueOnce(Response.json({}));
	vi.stubGlobal("fetch", fetch);
	const request = send();
	await vi.waitFor(() => expect([...records.values()].join()).toContain("upload_1"));
	await discardInterruptedUploads("s");
	expect(fetch).toHaveBeenCalledTimes(2);
	reject(new Error("offline"));
	await expect(request).rejects.toThrow("offline");
	await discardInterruptedUploads("s");
	expect(fetch.mock.calls[2]).toEqual(["/sessions/s/input-uploads/upload_1", {method:"DELETE", signal:expect.any(AbortSignal)}]);
	expect(records.size).toBe(0);
});

it("streams project folders under the original name and never deletes after ambiguous completion", async () => {
	const { folderUploadSource } = await import("../../../../../webUI/files/folderUploadSource");
	const folder = folderUploadSource({ name:"project.v2", kind:"directory", skippedCount:0, entries:[{ path:"project.v2/" }] });
	const fetch = vi.fn()
		.mockResolvedValueOnce(Response.json({ upload_id:"u", kind:"folder-zip", offset:0, chunk_size:4194304 }))
		.mockResolvedValueOnce(Response.json({offset:folder.size}))
		.mockRejectedValueOnce(new TypeError("offline"))
		.mockRejectedValueOnce(new TypeError("offline"));
	vi.stubGlobal("fetch",fetch);
	await expect(uploadProjectFile({file:folder,parent:"docs"})).rejects.toThrow("offline");
	expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ parent:"docs", name:"project.v2", kind:"folder-zip", archive_version:1 });
	expect(fetch.mock.calls.map(call => call[1].method)).toEqual(["POST","PATCH","POST","HEAD"]);
});

for (const channel of ["attachment","project"]) {
	it.each(["offline","timeout","502","conflict"])("resumes the second "+channel+" PATCH after %s without DELETE",async failure=>{
		const {UploadTimeoutError} = await import("../../../../../webUI/files/uploadClient");
		const project = channel==="project";
		const fetch = vi.fn().mockResolvedValueOnce(project
			? Response.json({upload_id:"u",offset:0,chunk_size:3}) : init())
			.mockResolvedValueOnce(Response.json({offset:3}));
		if (failure==="502") fetch.mockResolvedValueOnce(new Response("gateway error",{status:502}));
		else if (failure==="conflict") fetch.mockResolvedValueOnce(Response.json({code:project?"offset_mismatch":"input_upload_offset_mismatch",offset:4},{status:409}));
		else fetch.mockRejectedValueOnce(failure==="offline"?new TypeError("offline"):new UploadTimeoutError());
		const at=failure==="conflict"?4:3;
		const digest=at===3?prefix:sha(Buffer.concat([prefix,Buffer.from("d")]));
		fetch.mockResolvedValueOnce(new Response(null,{headers:{"upload-offset":String(at),"upload-length":"6","upload-state":"uploading","upload-digest":digest.toString("hex")}}))
			.mockResolvedValueOnce(Response.json({offset:6})).mockResolvedValueOnce(Response.json(project?{path:"sent"}:staged));
		vi.stubGlobal("fetch",fetch);
		const result=project?await uploadProjectFile({file,parent:""}):await uploadConversationFile({file,sessionId:"s"});
		expect(result).toEqual(project?{path:"sent"}:staged);
		expect(fetch.mock.calls.map(([,r])=>r.method)).toEqual(["POST","PATCH","PATCH","HEAD","PATCH","POST"]);
		expect(fetch.mock.calls[3]![0]).toMatch(/\?digest=1$/);
		expect(fetch.mock.calls[4]![1].headers["Upload-Offset"]).toBe(String(at));
		expect(await fetch.mock.calls[4]![1].body.text()).toBe("abcdef".slice(at));
	});
}
