import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
	McpServer,
	ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	ListResourceTemplatesRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { createLifecycleMcpManager } from "../../../../../../mcp/lifecycleManager";
import { createSdkMcpClientFactory } from "../../../../../../mcp/transports/sdkClientFactory";
import { createStreamableHttpMcpClient } from "../../../../../../mcp/transports/streamableHttpClient";

const openServers: Array<() => Promise<void>> = [];

afterEach(async () => {
	const closeServers = openServers.splice(0);
	await Promise.all(closeServers.map((close) => close()));
});

describe("streamable HTTP MCP protocol client", () => {
	it("connects through Streamable HTTP and normalizes tools/resources/templates", async () => {
		const endpoint = await startFakeStreamableHttpServer();
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			clientFactory: createSdkMcpClientFactory(),
			servers: [
				{
					server_id: "http_test",
					transport: {
						kind: "streamable_http",
						url: endpoint.url,
						headers: { Authorization: "Bearer local-test-token" },
						timeout_ms: 5_000,
					},
				},
			],
		});

		await expect(manager.start()).resolves.toMatchObject({
			states: [{ server_id: "http_test", state: "ready" }],
			catalog: {
				tools: [
					{
						server_id: "http_test",
						tool_name: "echo",
						display_name: "Echo",
						description: "Echoes a message.",
						enabled: true,
						read_only: true,
					},
				],
				resources: [
					{
						server_id: "http_test",
						uri: "repo://readme",
						name: "readme",
						mime: "text/plain",
					},
					{
						server_id: "http_test",
						uri: "repo://src/index.ts",
						name: "src/index.ts",
						mime: "text/plain",
					},
				],
				resourceTemplates: [
					{
						server_id: "http_test",
						uri_template: "repo://{path}",
						name: "repo-file",
						mime: "text/plain",
					},
				],
			},
		});

		await expect(
			manager.executeTool({
				server_id: "http_test",
				tool_name: "echo",
				arguments_json: { message: "hello" },
			}),
		).resolves.toMatchObject({
			ok: true,
			summary: "echo: hello",
			modelText: "echo: hello",
			structured: { echoed: "hello" },
			content: [{ role: "mcp.tool.result.text", value: "echo: hello" }],
		});

		await expect(
			manager.readResource({
				server_id: "http_test",
				uri: "repo://readme",
			}),
		).resolves.toMatchObject({
			ok: true,
			resource: {
				server_id: "http_test",
				uri: "repo://readme",
				mime: "text/plain",
			},
			content: {
				role: "mcp.resource.content",
				value: "README over Streamable HTTP",
				mime: "text/plain",
			},
		});

		await expect(
			manager.listResourceTemplates({ server_id: "http_test" }),
		).resolves.toMatchObject([
			{
				server_id: "http_test",
				uri_template: "repo://{path}",
			},
		]);

		expect(endpoint.authorizationHeaders).toContain("Bearer local-test-token");
		await manager.stop();
	});

	it("rejects non-object tool arguments before sending a tools/call request", async () => {
		const endpoint = await startFakeStreamableHttpServer();
		const client = createStreamableHttpMcpClient({
			server_id: "http_test",
			transport: { kind: "streamable_http", url: endpoint.url },
		});

		await client.connect({ timeout_ms: 5_000 });
		await expect(
			client.callTool({ name: "echo", arguments_json: "not-an-object" }),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_invalid_arguments",
		});
		await expect(
			client.callTool({
				name: "echo",
				arguments_json: { message: "ignored" },
				cancellation: { aborted: true, reason: "interrupted" },
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "tool_interrupted",
			structured: {
				kind: "mcp.tool_call_interrupted",
				server_id: "http_test",
				tool_name: "echo",
			},
		});
		await client.disconnect();
	});

	it("collects every page of tools, resources, and templates in order", async () => {
		const pages = createPagedMcpServerState(["p2", "p3", undefined]);
		const endpoint = await startFakeStreamableHttpServer(() =>
			createPagedMcpServer(pages),
		);
		const client = createStreamableHttpMcpClient({
			server_id: "http_paged",
			transport: { kind: "streamable_http", url: endpoint.url },
		});
		await client.connect({ timeout_ms: 5_000 });

		expect((await client.listTools()).tools.map((item) => item.name)).toStrictEqual([
			"tool-1",
			"tool-2",
			"tool-3",
		]);
		expect(
			(await client.listResources()).resources.map((item) => item.name),
		).toStrictEqual(["resource-1", "resource-2", "resource-3"]);
		expect(
			(await client.listResourceTemplates()).resourceTemplates.map(
				(item) => item.name,
			),
		).toStrictEqual(["template-1", "template-2", "template-3"]);
		expect(pages.cursors).toStrictEqual({
			tools: [undefined, "p2", "p3"],
			resources: [undefined, "p2", "p3"],
			resourceTemplates: [undefined, "p2", "p3"],
		});
		await client.disconnect();
	});

	it("rejects a server that keeps returning the same pagination cursor", async () => {
		// The server repeats cursor "same" up to the cap, then ends the listing, so
		// a client without the check finishes instead of hanging the test.
		const cap = 10;
		const pages = createPagedMcpServerState([
			...Array.from({ length: cap - 1 }, () => "same"),
			undefined,
		]);
		const endpoint = await startFakeStreamableHttpServer(() =>
			createPagedMcpServer(pages),
		);
		const client = createStreamableHttpMcpClient({
			server_id: "http_loop",
			transport: { kind: "streamable_http", url: endpoint.url },
		});
		await client.connect({ timeout_ms: 5_000 });

		const message = "MCP server http_loop repeated pagination cursor same.";
		const outcomes = [];
		for (const list of [
			() => client.listTools(),
			() => client.listResources(),
			() => client.listResourceTemplates(),
		]) {
			outcomes.push(
				await list().then(
					() => "resolved",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				),
			);
		}
		expect(outcomes).toStrictEqual([message, message, message]);
		expect(pages.cursors).toStrictEqual({
			tools: [undefined, "same"],
			resources: [undefined, "same"],
			resourceTemplates: [undefined, "same"],
		});
		await client.disconnect();
	});
});

type PagedListKind = "tools" | "resources" | "resourceTemplates";

type PagedMcpServerState = {
	/** nextCursor returned by the Nth request of each listing; undefined ends it. */
	readonly nextCursors: readonly (string | undefined)[];
	/** Cursor each listing request carried, in arrival order. */
	readonly cursors: Record<PagedListKind, (string | undefined)[]>;
};

function createPagedMcpServerState(
	nextCursors: readonly (string | undefined)[],
): PagedMcpServerState {
	return {
		nextCursors,
		cursors: { tools: [], resources: [], resourceTemplates: [] },
	};
}

function createPagedMcpServer(state: PagedMcpServerState): Server {
	const server = new Server(
		{ name: "paged-streamable-http-server", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} } },
	);
	const page = (kind: PagedListKind, cursor: string | undefined) => {
		const seen = state.cursors[kind];
		seen.push(cursor);
		const index = seen.length - 1;
		const nextCursor = state.nextCursors[index];
		return { number: index + 1, ...(nextCursor ? { nextCursor } : {}) };
	};
	server.setRequestHandler(ListToolsRequestSchema, (request) => {
		const { number, ...rest } = page("tools", request.params?.cursor);
		return {
			tools: [{ name: `tool-${number}`, inputSchema: { type: "object" } }],
			...rest,
		};
	});
	server.setRequestHandler(ListResourcesRequestSchema, (request) => {
		const { number, ...rest } = page("resources", request.params?.cursor);
		return {
			resources: [{ uri: `paged://resource-${number}`, name: `resource-${number}` }],
			...rest,
		};
	});
	server.setRequestHandler(ListResourceTemplatesRequestSchema, (request) => {
		const { number, ...rest } = page("resourceTemplates", request.params?.cursor);
		return {
			resourceTemplates: [
				{ uriTemplate: `paged://template-${number}/{id}`, name: `template-${number}` },
			],
			...rest,
		};
	});
	return server;
}

async function startFakeStreamableHttpServer(
	createMcpServer: () => McpServer | Server = createFakeMcpServer,
): Promise<{
	url: string;
	authorizationHeaders: string[];
}> {
	const authorizationHeaders: string[] = [];
	const httpServer = createServer(async (req, res) => {
		if (req.url !== "/mcp") {
			res.writeHead(404).end("Not Found");
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
			return;
		}

		const authorization = req.headers.authorization;
		if (authorization) authorizationHeaders.push(authorization);
		const body = await readJsonBody(req);
		const mcpServer = createMcpServer();
		const transport = new StreamableHTTPServerTransport({
			enableJsonResponse: true,
			sessionIdGenerator: undefined,
		});

		try {
			await mcpServer.connect(transport);
			await transport.handleRequest(req, res, body);
		} catch (error) {
			if (!res.headersSent) {
				res.writeHead(500, { "Content-Type": "application/json" }).end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: null,
						error: {
							code: -32603,
							message: error instanceof Error ? error.message : String(error),
						},
					}),
				);
			}
		} finally {
			await transport.close();
			await mcpServer.close();
		}
	});

	await new Promise<void>((resolve, reject) => {
		httpServer.once("error", reject);
		httpServer.listen(0, "127.0.0.1", () => {
			httpServer.off("error", reject);
			resolve();
		});
	});
	openServers.push(
		() =>
			new Promise<void>((resolve, reject) => {
				httpServer.close((error) => (error ? reject(error) : resolve()));
			}),
	);
	const address = httpServer.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		authorizationHeaders,
	};
}

function createFakeMcpServer(): McpServer {
	const server = new McpServer({
		name: "fake-streamable-http-server",
		version: "1.0.0",
	});
	server.registerTool(
		"echo",
		{
			title: "Echo",
			description: "Echoes a message.",
			inputSchema: { message: z.string() },
			annotations: { readOnlyHint: true },
		},
		async ({ message }) => ({
			content: [{ type: "text", text: `echo: ${message}` }],
			structuredContent: { echoed: message },
		}),
	);
	server.registerResource(
		"readme",
		"repo://readme",
		{
			title: "README",
			description: "Repository README.",
			mimeType: "text/plain",
		},
		async () => ({
			contents: [
				{
					uri: "repo://readme",
					mimeType: "text/plain",
					text: "README over Streamable HTTP",
				},
			],
		}),
	);
	server.registerResource(
		"repo-file",
		new ResourceTemplate("repo://{path}", {
			list: async () => ({
				resources: [
					{
						uri: "repo://src/index.ts",
						name: "src/index.ts",
						mimeType: "text/plain",
					},
				],
			}),
		}),
		{
			title: "Repo file",
			description: "Repository file by path.",
			mimeType: "text/plain",
		},
		async (uri) => ({
			contents: [
				{
					uri: uri.href,
					mimeType: "text/plain",
					text: `content for ${uri.href}`,
				},
			],
		}),
	);
	return server;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	const raw = Buffer.concat(chunks).toString("utf8");
	return raw ? JSON.parse(raw) : undefined;
}
