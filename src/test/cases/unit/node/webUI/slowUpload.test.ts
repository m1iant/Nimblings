import { afterEach, expect, it, vi } from "vitest";
import { transferChunks } from "../../../../../webUI/files/chunkedUploadTransfer";
import { chunkBytes, folderUploadSource } from "../../../../../webUI/files/folderUploadSource";
import { sendPatch, UploadTimeoutError } from "../../../../../webUI/files/patchTransport";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function startPatch() {
	vi.useFakeTimers();
	const controller = new AbortController();
	const progress = vi.fn();
	const xhr = {
		upload: { onprogress: null as null | ((event: { loaded:number }) => void) },
		onload: null as null | (() => void),
		abort: vi.fn(),
		open: vi.fn(),
		setRequestHeader: vi.fn(),
		send: vi.fn(),
		responseText: '{"offset":10}',
		status: 200,
	};
	vi.stubGlobal("window",{});
	vi.stubGlobal("fetch",new Proxy(globalThis.fetch,{}));
	vi.stubGlobal("XMLHttpRequest",function FakeRequest() { return xhr; });
	const result = sendPatch("/patch",{"Upload-Offset":"0"},new Blob(["0123456789"]),controller.signal,progress);
	expect(xhr.open).toHaveBeenCalledWith("PATCH","/patch");
	expect(xhr.setRequestHeader).toHaveBeenCalledWith("Upload-Offset","0");
	return { xhr, progress, controller, result };
}

it("keeps a PATCH alive for more than a minute while upload bytes advance",async () => {
	const {xhr,progress,controller,result} = startPatch();
	for (const loaded of [1,4,11]) {
		vi.advanceTimersByTime(45000);
		xhr.upload.onprogress!({loaded});
	}
	expect(progress.mock.calls).toEqual([[1],[4],[10]]);
	xhr.onload!();
	expect(await (await result).json()).toEqual({offset:10});
	controller.abort();
	expect(xhr.abort).not.toHaveBeenCalled();
	expect(xhr.upload.onprogress).toBeNull();
	expect(vi.getTimerCount()).toBe(0);
});

it.each([0,1])("aborts a PATCH stalled at %i bytes despite duplicate events", async loaded => {
	const {xhr,result} = startPatch();
	xhr.upload.onprogress!({loaded});
	vi.advanceTimersByTime(59000);
	xhr.upload.onprogress!({loaded});
	vi.advanceTimersByTime(1000);
	await expect(result).rejects.toBeInstanceOf(UploadTimeoutError);
	expect(xhr.abort).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it("immediately aborts the request on cancellation and detaches handlers",async () => {
	const {xhr,controller,result} = startPatch();
	controller.abort();
	await expect(result).rejects.toBe(controller.signal.reason);
	expect(xhr.abort).toHaveBeenCalledOnce();
	expect(xhr.upload.onprogress).toBeNull();
	expect(vi.getTimerCount()).toBe(0);
});

it.each(["slow","timeout"])("adapts %s PATCHes without restarting a folder stream", async mode => {
	const file = new File([new Uint8Array(chunkBytes * 2 + 31).fill(42)],"data");
	const source = folderUploadSource({kind:"directory",name:"d",entries:[{path:"d/"},{path:"d/data",file}],skippedCount:0});
	const signal = new AbortController().signal;
	const expected = Buffer.concat(await Array.fromAsync(source.open(signal)));
	const open = vi.spyOn(source,"open");
	let now = 0, confirmed = 0, attempts = 0;
	vi.spyOn(performance,"now").mockImplementation(()=>now);
	const sizes:number[] = [], events:number[] = [];
	const chunks: Buffer[] = [];
	await transferChunks({file:source,signal,offset:0,chunkSize:chunkBytes,
		progress:n=>events.push(n),
		async patch(at,piece,progress) {
			expect(at).toBe(confirmed);
			sizes.push(piece.size);
			progress(Math.min(100,piece.size));
			attempts++;
			if(attempts===1 && mode==="timeout") throw new UploadTimeoutError();
			now += attempts === 1 ? 80000 : 1000;
			chunks.push(Buffer.from(await piece.arrayBuffer()));
			confirmed+=piece.size;
			return confirmed;
		},
		recover:async () => confirmed,
	});
	expect(open).toHaveBeenCalledOnce();
	expect(sizes.slice(0,3)).toEqual([chunkBytes,512*1024,1024*1024]);
	expect(events.slice(0,2)).toEqual([100,mode==="timeout"?0:chunkBytes]);
	expect(Buffer.concat(chunks).equals(expected)).toBe(true);
});
