import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { createServer as createViteServer } from "vite";
import { afterEach, expect, it } from "vitest";
import { appServerForwardPlugin } from "../../../../../launcher/appServerForward";
import { listenAppServerNodeHttpServer } from "../../../../../server/http/nodeListener";
import { createSettingsRuntimeGate } from "../../../../../server/settings/settingsRuntime";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function listen(server: Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(() => new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
	}));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function forward(handler: RequestListener) {
	const target = await listen(createServer(handler));
	const proxy = await createViteServer({
		configFile: false,
		appType: "custom",
		logLevel: "silent",
		plugins: [appServerForwardPlugin({ target, prefixes: ["/workspace", "/sessions"] })],
		server: { middlewareMode: true, hmr: false, watch: null },
	});
	cleanup.push(() => proxy.close());
	return listen(createServer(proxy.middlewares));
}

it.each(["/workspace/files/a", "/workspace/explorer/files/a"])("streams %s before EOF and cancels upstream on disconnect", async path => {
	let closed = false;
	const url = await forward((request, response) => {
		const close = () => {
			closed = true;
			response.destroy();
		};
		request.once("aborted", close);
		response.once("close", close);
		response.writeHead(200, { "content-length": "1000000" });
		response.write("first");
	});
	const client = new AbortController();
	try {
		const response = await fetch(`${url}${path}?download=1`, { signal: client.signal });
		expect(response.headers.get("content-length")).toBe("1000000");
		const first = await response.body?.getReader().read();
		expect(new TextDecoder().decode(first?.value)).toBe("first");
	} finally {
		client.abort();
	}
	await expect.poll(() => closed).toBe(true);
});

it("preserves HEAD metadata, partial file headers and unsatisfiable ranges", async () => {
	const origin = await forward((request, response) => {
		response.setHeader("accept-ranges", "bytes");
		response.setHeader("etag", '"v1"');
		response.setHeader("content-disposition", "attachment");
		if (request.method === "HEAD") response.writeHead(200, { "content-length": "10" }).end();
		else if (request.headers.range === "bytes=1-2" && request.headers["if-range"] === '"v1"') {
			response.writeHead(206, { "content-length": "2", "content-range": "bytes 1-2/10" }).end("bc");
		} else response.writeHead(416, { "content-range": "bytes */10" }).end();
	});
	const url = `${origin}/workspace/explorer/files/file.txt`;
	const head = await fetch(url, { method: "HEAD" });
	expect(head.headers.get("content-length")).toBe("10");
	expect(await head.text()).toBe("");
	const partial = await fetch(url, { headers: { range: "bytes=1-2", "if-range": '"v1"' } });
	expect(partial.status).toBe(206);
	expect(partial.headers.get("content-range")).toBe("bytes 1-2/10");
	expect(partial.headers.get("accept-ranges")).toBe("bytes");
	expect(partial.headers.get("etag")).toBe('"v1"');
	expect(partial.headers.get("content-disposition")).toBe("attachment");
	expect(await partial.text()).toBe("bc");
	const invalid = await fetch(url, { headers: { range: "bytes=20-" } });
	expect(invalid.status).toBe(416);
	expect(invalid.headers.get("content-range")).toBe("bytes */10");
	await invalid.text();
});

it("allows a 20 MiB Chat image and a 5 MiB PATCH, rejects oversized declared and unfinished chunked bodies", async () => {
	const mib = 1024 * 1024;
	let forwarded = 0;
	const url = await forward((request, response) => {
		forwarded++;
		let size = 0;
		request.on("data", (chunk: Buffer) => { size += chunk.length; });
		request.on("end", () => response.end(String(size)));
	});
	const patch = "/workspace/explorer/uploads/id?part=1";
	for (const [method, path, size] of [["POST", "/sessions/demo/input-images", 20], ["PATCH", patch, 5]] as const) {
		const response = await fetch(url + path, { method, body: new Uint8Array(size * mib) });
		expect(await response.text()).toBe(String(size * mib));
	}
	for (const [path, framing] of [[patch, "Content-Length: 5242881"], ["/workspace/other", "Content-Length: 16777217"], [patch, "Transfer-Encoding: chunked"]] as const) {
		const socket = createConnection(Number(new URL(url).port), "127.0.0.1");
		try {
			await once(socket, "connect");
			const reply = once(socket, "data");
			socket.write(`PATCH ${path} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n${framing}\r\n\r\n`);
			if (framing.includes("chunked")) {
				socket.write("500001\r\n");
				socket.write(Buffer.alloc(5 * mib + 1));
				socket.write("\r\n");
			}
			expect(String((await reply)[0])).toMatch(/^HTTP\/1\.1 413/);
		} finally {
			socket.destroy();
		}
	}
	expect(forwarded).toBe(2);
});

it("excludes only file namespaces from Settings admission and rejects them during shutdown", async () => {
	const gate = createSettingsRuntimeGate();
	const host = await listenAppServerNodeHttpServer(undefined, {
		settingsRuntimeGate: gate,
		async workspaceFileRoute(_request, response) {
			await gate.apply(async () => {});
			response.end("file");
			return true;
		},
	});
	cleanup.push(() => host.close());
	const paths = ["/workspace/files", "/workspace/files/a", "/workspace/explorer?x=1", "/workspace/explorer/uploads/a"];
	for (const path of paths) expect(await (await fetch(host.url + path)).text()).toBe("file");
	await gate.close();
	for (const path of paths) expect((await fetch(host.url + path)).status).toBe(503);
	for (const path of ["/workspace/files2", "/workspace/explorers", "/workspace"]) {
		expect((await fetch(host.url + path)).status).toBe(409);
	}
});
