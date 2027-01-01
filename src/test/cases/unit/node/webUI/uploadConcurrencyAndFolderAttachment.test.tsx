import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { filePrefixDigest, scheduleUpload, transferChunks } from "../../../../../webUI/files/chunkedUploadTransfer";
import { droppedSources, selectedFolders } from "../../../../../webUI/files/folderSelection";
import { folderUploadSource, chunkBytes } from "../../../../../webUI/files/folderUploadSource";
import { uploadConversationImage } from "../../../../../webUI/conversations/input/conversationInputImageClient";
import { beginDraftFileUpload, createInputDraftFromParts } from "../../../../../webUI/conversations/input/orderedInputDraft";
import { OrderedInputEditor } from "../../../../../webUI/conversations/input/orderedInputEditor";
import { recoverySlot, discardInterruptedUploads } from "../../../../../webUI/conversations/input/uploadRecovery";
import { isUploadTokenConsumed, markUploadTokensConsumed } from "../../../../../webUI/conversations/input/draftStorage";
import { claimUpload } from "../../../../../webUI/files/uploadOwnership";

afterEach(() => vi.unstubAllGlobals());
const signal = new AbortController().signal;
function storage() {
	const values = new Map<string,string>();
	const store = { getItem:(k:string)=>values.get(k), setItem:(k:string,v:string)=>values.set(k,v), removeItem:(k:string)=>values.delete(k) };
	vi.stubGlobal("sessionStorage", store);
	vi.stubGlobal("localStorage", store);
}
it("limits combined traffic including images to four and lends slots during decisions", async () => {
	const gate = Promise.withResolvers<void>();
	const dialog = Promise.withResolvers<void>();
	let active = 0, peak = 0;
	async function run() { peak = Math.max(peak, ++active); await gate.promise; active--; }
	vi.stubGlobal("fetch", vi.fn(async () => {
		await run();
		return Response.json({ status:"staged", session_id:"A", artifact_id:"artifact_1", upload_token:"upload_1", mime:"image/png",
			width:1,height:1,size_bytes:1,sha256:"1".repeat(64),expires_at:"2030-01-01T00:00:00Z" });
	}));
	const pending = scheduleUpload("project",signal, outside => outside(() => dialog.promise));
	const image = uploadConversationImage({sessionId:"A",image:new File(["a"],"a.png",{type:"image/png"})});
	const jobs = ["project","session:A","session:B","project","session:B"].map(scope => scheduleUpload(scope,signal,run));
	await expect.poll(() => active).toBe(4);
	gate.resolve();
	await Promise.all([...jobs,image]);
	dialog.resolve();
	await pending;
	expect(peak).toBe(4);
});

it("retries the buffered chunk and hashes a partial next chunk using the server chain", async () => {
	const file = new File([new Uint8Array(chunkBytes + 25)],"data");
	const source = folderUploadSource({kind:"directory", name:"x", entries:[{path:"x/"},{path:"x/data",file}],skippedCount:0});
	const blobs: Blob[] = [];
	await transferChunks({file:source,signal,chunkSize:chunkBytes,offset:0,patch:async (at,chunk) => {
		blobs.push(chunk);
		if (blobs.length === 1) throw new Error("retry");
		return at + chunk.size;
	},recover:async () => 0});
	expect(blobs[0]).toBe(blobs[1]);
	expect(blobs[1]!.size).toBe(chunkBytes);
	const sha = (data:Buffer) => createHash("sha256").update(data).digest();
	const first = sha(Buffer.from(await blobs[1]!.arrayBuffer()));
	const tail = Buffer.from(await blobs[2]!.slice(0,13).arrayBuffer());
	expect(await filePrefixDigest(source,chunkBytes+13,chunkBytes,signal)).toBe(sha(Buffer.concat([first,tail])).toString("hex"));
});

it("keeps 100 consumed tokens and isolates interrupted uploads by conversation", async () => {
	storage();
	const tokens = Array.from({length:100},(_,i) => "token_"+i);
	markUploadTokensConsumed(tokens);
	expect(tokens.every(isUploadTokenConsumed)).toBe(true);
	const file = new File(["a"],"a");
	const a = recoverySlot("s",file,signal,false,"A");
	await a.save("upload_a");
	a.close(false);
	const b = recoverySlot("s",file,signal,false,"B");
	await b.ready;
	expect(b.previous).toBeUndefined();
	await b.save("upload_b");
	b.close(false);
	const fetch = vi.fn(async () => Response.json({}));
	vi.stubGlobal("fetch",fetch);
	await discardInterruptedUploads("s","B");
	expect(fetch).toHaveBeenCalledExactlyOnceWith("/sessions/s/input-uploads/upload_b",{method:"DELETE",signal:expect.any(AbortSignal)});
	const again = recoverySlot("s",file,signal,false,"A");
	await again.ready;
	expect(again.id).toBe(a.id);
	again.close(true);
});

it("refuses a second owner while another tab holds the upload lock", async () => {
	let held = false;
	vi.stubGlobal("navigator",{locks:{request:async (_:string,opts:unknown,run:(lock:object|null)=>Promise<void>)=>{
		if (held) return run(null);
		held = true;
		try { await run({}); } finally { held=false; }
	}}});
	const release = await claimUpload("one");
	await expect(claimUpload("one")).rejects.toThrow("another tab");
	release();
});

it.each(["drop","picker"])("stages a single ZIP in the editor via %s", async mode => {
	const file = Object.defineProperty(new File(["hello"],"hello"),"webkitRelativePath",{value:"folder/hello"});
	const entry = { name:"folder", isDirectory:true, createReader: () => {
		const pages = [[{ name:"hello",isFile:true,file:(resolve:(f:File)=>void) => resolve(file) }],[]];
		return {readEntries:(resolve:(page:unknown)=>void) => resolve(pages.shift())};
	} };
	const selection = mode === "picker" ? selectedFolders([file]) : await droppedSources({items:[{kind:"file",webkitGetAsEntry:()=>entry}]} as unknown as DataTransfer);
	const root = selection.sources[0]!;
	if (root.kind !== "directory") throw new Error();
	const source = folderUploadSource(root);
	const fetch = vi.fn().mockResolvedValueOnce(Response.json({upload_id:"upload_1",chunk_bytes:chunkBytes,offset:0}))
		.mockResolvedValueOnce(Response.json({offset:source.size}))
		.mockResolvedValueOnce(Response.json({status:"staged",session_id:"s",type:"file",filename:"folder.zip",mime:"application/zip",
			artifact_id:"artifact_1",upload_token:"upload_1",size_bytes:source.size,sha256:"a".repeat(64),expires_at:"2030-01-01T00:00:00Z"}));
	vi.stubGlobal("fetch",fetch);
	const part = beginDraftFileUpload(source,"s","A");
	if (part.source !== "upload" || part.status !== "uploading") throw new Error();
	const html = renderToStaticMarkup(<OrderedInputEditor sessionId="s" value={createInputDraftFromParts([part])} placeholder="" onChange={vi.fn()} onSubmit={vi.fn()} uploadImage={vi.fn()}/>);
	expect(html).toContain("Attach folder");
	expect(html).toContain("webkitdirectory");
	expect(html).toContain("folder.zip");
	expect(await part.request).toMatchObject({ok:true});
	expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({filename:"folder.zip",mime:"application/zip",size_bytes:source.size});
	expect(fetch.mock.calls[1]![1].body.size).toBe(source.size);
	expect(fetch.mock.calls[2]![0]).toBe("/sessions/s/input-uploads/upload_1/complete");
});

it("caps six jobs in one scope at three and admits a fourth in another scope", async () => {
	const gate = Promise.withResolvers<void>();
	let active = 0, same = 0, peak = 0, samePeak = 0;
	const run = (scope: string) => scheduleUpload(scope,signal, async () => {
		peak = Math.max(peak, ++active);
		if (scope === "session:A") samePeak = Math.max(samePeak, ++same);
		await gate.promise;
		active--;
		if (scope === "session:A") same--;
	});
	const jobs = Array.from({length:6}, () => run("session:A"));
	try {
		await expect.poll(() => active).toBe(3);
		jobs.push(run("session:B"));
		await expect.poll(() => active).toBe(4);
	} finally { gate.resolve(); await Promise.all(jobs); }
	expect(samePeak).toBe(3);
	expect(peak).toBe(4);
});
