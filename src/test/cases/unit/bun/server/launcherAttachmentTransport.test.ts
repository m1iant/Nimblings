import { it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { forward, requestBodyLimit } from "../../../../../launcher/appServerForward";

it("limits Session chunk requests independently", () => {
	expect(requestBodyLimit("PATCH", "/sessions/test/input-uploads/upload_1")).toBe(5 * 1024 ** 2);
	expect(requestBodyLimit("PATCH", "/sessions/test/other")).toBe(16 * 1024 ** 2);
});
it.each([
	["GET", "/sessions/test/artifacts/artifact_1/content?snapshot_event_seq=9"],
	["HEAD", "/sessions/test/artifacts/artifact_1/content?snapshot_event_seq=9"],
	["GET", "/workspace/explorer/archive?token=t"],
	["GET", "/sessions/test/messages/item_1/attachments.zip"],
	["GET", "/sessions//test/%6dessages/item_1/attachments%2ezip/"],
	["GET", "/workspace//explorer/%61rchive/?token=t"],
	["GET", "/other"],
])("streams %s %s with no response buffering", async (method,url) => {
	const req = Object.assign(new EventEmitter(), { method, url, headers: { range: "bytes=1-2" } });
	const output: number[] = [];
	const res = Object.assign(new EventEmitter(), {
		writeHead: vi.fn(), flushHeaders: vi.fn(), end: vi.fn(),
		write(bytes: Uint8Array) { output.push(...bytes); queueMicrotask(() => res.emit("drain")); return false; },
	});
	const headers = { ...(url === "/other" && {"content-type":"application/zip; version=1"}), "content-range": "bytes 1-2/5", "content-length": "2", "content-disposition": "attachment" };
	const upstream = new Response(new Uint8Array([2,3]), { status: 206, headers });
	const buffer = vi.spyOn(upstream,"arrayBuffer");
	const fetch = vi.fn(async (_url: string, options: RequestInit) => {
		expect(new Headers(options.headers).get("range")).toBe("bytes=1-2");
		return upstream;
	});
	vi.stubGlobal("fetch",fetch);
	try {
		await forward("http://unused", true, req as unknown as IncomingMessage, res as unknown as ServerResponse);
		expect(res.writeHead).toHaveBeenCalledWith(206,expect.objectContaining(headers));
		expect(buffer).not.toHaveBeenCalled();
		expect(output).toEqual(method === "GET" ? [2,3] : []);
		expect(res.end).toHaveBeenCalled();
	} finally { vi.unstubAllGlobals(); }
});

it.each(["/sessions/test/artifacts/artifact_1/content","/workspace/explorer/archive?token=test",
	"/sessions/test/messages/item_1/attachments.zip"])("cancels %s under backpressure", async url => {
	const req = Object.assign(new EventEmitter(), { method: "GET", url, headers: {} });
	const cancelled = vi.fn();
	const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([1])); }, cancel: cancelled });
	const res = Object.assign(new EventEmitter(), {
		writeHead: vi.fn(), flushHeaders: vi.fn(), end: vi.fn(),
		write() { queueMicrotask(() => res.emit("close")); return false; },
	});
	vi.stubGlobal("fetch", async () => new Response(body));
	try {
		await forward("http://unused", true, req as unknown as IncomingMessage, res as unknown as ServerResponse);
		expect(cancelled).toHaveBeenCalled();
		expect(res.end).not.toHaveBeenCalled();
	} finally { vi.unstubAllGlobals(); }
});
