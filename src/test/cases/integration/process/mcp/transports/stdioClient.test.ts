import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";

import { createStdioMcpProtocolClient } from "../../../../../../mcp/transports/stdioClient";
import { createLifecycleMcpManager } from "../../../../../../mcp/lifecycleManager";
import { createSdkMcpClientFactory } from "../../../../../../mcp/transports/sdkClientFactory";
import { testTime } from "../../../../../support/common/testTime";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(
		tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

describe("stdio MCP protocol client", () => {
	it("connects to a local stdio server and normalizes MCP operations", async () => {
		const serverPath = await writeFixtureServer();
		const client = createStdioMcpProtocolClient({
			server_id: "stdio_fixture",
			transport: {
				kind: "stdio",
				command: process.execPath,
				args: [serverPath],
				cwd: process.cwd(),
			},
			discovery: { timeout_ms: 5000 },
		});

		try {
			await expect(client.connect({ timeout_ms: 5000 })).resolves.toMatchObject(
				{
					server_info: {
						name: "nimblings-stdio-fixture",
						version: "1.0.0",
					},
				},
			);

			await expect(client.listTools()).resolves.toMatchObject({
				tools: [
					{
						name: "echo",
						title: "Echo Tool",
						description: "Echoes a message.",
						annotations: { readOnlyHint: true },
					},
					{
						name: "fail",
						description: "Returns an MCP tool error.",
					},
				],
			});

			await expect(
				client.callTool({
					name: "echo",
					arguments_json: { message: "hello" },
				}),
			).resolves.toMatchObject({
				ok: true,
				summary: "echo:hello",
				modelText: "echo:hello",
				structured: {
					echoed: "hello",
				},
				content: [
					{
						role: "mcp.tool.result.text",
						value: "echo:hello",
						mime: "text/plain",
					},
					{
						role: "mcp.tool.result.resource_link",
						value: {
							type: "resource_link",
							uri: "fixture://readme",
							name: "Readme",
							mimeType: "text/plain",
						},
					},
				],
			});

			await expect(
				client.callTool({ name: "fail", arguments_json: {} }),
			).resolves.toMatchObject({
				ok: false,
				code: "mcp_tool_error",
				message: "fixture failure",
				content: [
					{
						role: "mcp.tool.result.text",
						value: "fixture failure",
					},
				],
			});

			await expect(
				client.callTool({
					name: "echo",
					arguments_json: { message: "ignored" },
					cancellation: { aborted: true, reason: "cancelled" },
				}),
			).resolves.toMatchObject({
				ok: false,
				code: "tool_cancelled",
				structured: {
					kind: "mcp.tool_call_cancelled",
					server_id: "stdio_fixture",
					tool_name: "echo",
				},
			});

			await expect(client.listResources()).resolves.toMatchObject({
				resources: [
					{
						uri: "fixture://readme",
						name: "Readme Resource",
						description: "A fixture resource.",
						mime: "text/plain",
					},
				],
			});

			await expect(
				client.readResource({ uri: "fixture://readme" }),
			).resolves.toMatchObject({
				ok: true,
				resource: {
					server_id: "stdio_fixture",
					uri: "fixture://readme",
					mime: "text/plain",
				},
				content: {
					role: "mcp.resource.content",
					value: "Resource body",
					mime: "text/plain",
				},
				summary: "Read MCP resource fixture://readme.",
			});

			await expect(client.listResourceTemplates()).resolves.toMatchObject({
				resourceTemplates: [
					{
						uri_template: "fixture://items/{id}",
						name: "Item Resource",
						description: "A fixture resource template.",
						mime: "text/plain",
					},
				],
			});
		} finally {
			await client.disconnect();
		}
	});

	it("discovers tools from a tools-only stdio server without asking for undeclared resources", async () => {
		const serverPath = await writeFixtureServer(TOOLS_ONLY_FIXTURE_SERVER);
		const requestLog = join(dirname(serverPath), "requests.jsonl");
		await writeFile(requestLog, "", "utf8");
		const manager = createLifecycleMcpManager({
			now: () => "2030-01-01T00:00:00.000Z",
			clientFactory: createSdkMcpClientFactory(),
			servers: [{
				server_id: "stdio_tools_only_discovery",
				transport: { kind: "stdio", command: process.execPath, args: [serverPath, requestLog], cwd: process.cwd() },
				discovery: { timeout_ms: testTime(5000) },
			}],
		});
		try {
			await expect(manager.start()).resolves.toMatchObject({
				states: [{ server_id: "stdio_tools_only_discovery", state: "ready" }],
				catalog: {
					tools: [{ server_id: "stdio_tools_only_discovery", tool_name: "echo", enabled: true }],
					resources: [], resourceTemplates: [],
				},
			});
			expect((await readFile(requestLog, "utf8")).trim().split("\n")).toEqual(["tools/list"]);
		} finally {
			await manager.stop();
		}
	});

	it("returns empty resource lists without sending either request when stdio only advertises tools", async () => {
		const serverPath = await writeFixtureServer(TOOLS_ONLY_FIXTURE_SERVER);
		const requestLog = join(dirname(serverPath), "requests.jsonl");
		await writeFile(requestLog, "", "utf8");
		const client = createStdioMcpProtocolClient({
			server_id: "stdio_tools_only_direct",
			transport: { kind: "stdio", command: process.execPath, args: [serverPath, requestLog], cwd: process.cwd() },
			discovery: { timeout_ms: testTime(5000) },
		});
		try {
			const initialized = await client.connect({ timeout_ms: testTime(5000) });
			expect(initialized.capabilities).toEqual({ tools: {} });
			const results = await Promise.allSettled([client.listResources(), client.listResourceTemplates()]);
			// Both calls have settled, so the server's synchronous request log is complete.
			expect(await readFile(requestLog, "utf8")).toBe("");
			expect(results).toEqual([
				{ status: "fulfilled", value: { resources: [] } },
				{ status: "fulfilled", value: { resourceTemplates: [] } },
			]);
		} finally {
			await client.disconnect();
		}
	});

	it.each(["listTools", "listResources", "listResourceTemplates"] as const)(
		"propagates %s repeated-cursor errors when the cursor text is not supported",
		async (method) => {
			const serverPath = await writeFixtureServer(LIST_ERROR_FIXTURE_SERVER);
			const serverId = `stdio_cursor_${method}`;
			const client = createStdioMcpProtocolClient({
				server_id: serverId,
				transport: { kind: "stdio", command: process.execPath, args: [serverPath, "repeated_cursor"], cwd: process.cwd() },
				discovery: { timeout_ms: testTime(5000) },
			});
			try {
				await client.connect({ timeout_ms: testTime(5000) });
				await expect(client[method]()).rejects.toThrow(`MCP server ${serverId} repeated pagination cursor not supported.`);
			} finally {
				await client.disconnect();
			}
		},
	);

	it("propagates a tools/list error with a non-MethodNotFound code even when its message says not supported", async () => {
		const serverPath = await writeFixtureServer(LIST_ERROR_FIXTURE_SERVER);
		const client = createStdioMcpProtocolClient({
			server_id: "stdio_ordinary_list_error",
			transport: { kind: "stdio", command: process.execPath, args: [serverPath, "ordinary_error"], cwd: process.cwd() },
			discovery: { timeout_ms: testTime(5000) },
		});
		try {
			await client.connect({ timeout_ms: testTime(5000) });
			await expect(client.listTools()).rejects.toMatchObject({
				code: ErrorCode.InternalError,
				message: expect.stringContaining("Inventory format not supported by backend."),
			});
		} finally {
			await client.disconnect();
		}
	});

	it("returns bounded hard-stop evidence when a stdio server ignores SIGTERM", async () => {
		const serverPath = await writeFixtureServer(STICKY_FIXTURE_SERVER);
		const client = createStdioMcpProtocolClient({
			server_id: "stdio_sticky",
			transport: {
				kind: "stdio",
				command: process.execPath,
				args: [serverPath],
				cwd: process.cwd(),
			},
			discovery: { timeout_ms: 5000 },
		});

		await expect(client.connect({ timeout_ms: 5000 })).resolves.toMatchObject({
			server_info: {
				name: "nimblings-stdio-sticky-fixture",
				version: "1.0.0",
			},
		});
		await expect(client.disconnect()).resolves.toMatchObject({
			kind: "mcp_disconnect",
			transport_kind: "stdio",
			status: "killed",
			stop_signal: "SIGTERM",
			escalated: true,
			signal: "SIGKILL",
		});
	});
});

async function writeFixtureServer(source = FIXTURE_SERVER): Promise<string> {
	// Bare package imports in the generated server need the project's node_modules ancestry.
	// Keep concurrent fixtures out of the Git worktree snapshot under its ignored temp root.
	const tempRoot = join(process.cwd(), ".tmp");
	await mkdir(tempRoot, { recursive: true });
	const dir = await mkdtemp(join(tempRoot, "mcp-stdio-"));
	tempDirs.push(dir);
	const serverPath = join(dir, "fixture-server.mjs");
	await writeFile(serverPath, source, "utf8");
	return serverPath;
}

const FIXTURE_SERVER = `
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const server = new McpServer({
	name: "nimblings-stdio-fixture",
	version: "1.0.0",
});

server.registerTool(
	"echo",
	{
		title: "Echo Tool",
		description: "Echoes a message.",
		inputSchema: {
			message: z.string(),
		},
		annotations: {
			readOnlyHint: true,
		},
	},
	async ({ message }) => ({
		content: [
			{ type: "text", text: \`echo:\${message}\` },
			{
				type: "resource_link",
				uri: "fixture://readme",
				name: "Readme",
				mimeType: "text/plain",
			},
		],
		structuredContent: {
			echoed: message,
		},
	}),
);

server.registerTool(
	"fail",
	{
		description: "Returns an MCP tool error.",
	},
	async () => ({
		isError: true,
		content: [{ type: "text", text: "fixture failure" }],
	}),
);

server.registerResource(
	"readme",
	"fixture://readme",
	{
		title: "Readme Resource",
		description: "A fixture resource.",
		mimeType: "text/plain",
	},
	async () => ({
		contents: [
			{
				uri: "fixture://readme",
				text: "Resource body",
				mimeType: "text/plain",
			},
		],
	}),
);

server.registerResource(
	"item",
	new ResourceTemplate("fixture://items/{id}", { list: undefined }),
	{
		title: "Item Resource",
		description: "A fixture resource template.",
		mimeType: "text/plain",
	},
	async (uri, variables) => ({
		contents: [
			{
				uri: uri.href,
				text: \`Item \${variables.id}\`,
				mimeType: "text/plain",
			},
		],
	}),
);

await server.connect(new StdioServerTransport());
`;

const TOOLS_ONLY_FIXTURE_SERVER = `
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, McpError, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const record = (method) => appendFileSync(process.argv[2], method + "\\n", "utf8");
const server = new Server(
	{ name: "nimblings-stdio-tools-only-fixture", version: "1.0.0" },
	{ capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => {
	record("tools/list");
	return { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
});
// There is no resources implementation or capability. Model a server that answers unknown methods with the wrong error code.
server.fallbackRequestHandler = async (request) => {
	record(request.method);
	throw new McpError(ErrorCode.InternalError, "Unexpected unsupported method: " + request.method);
};
await server.connect(new StdioServerTransport());
`;

const LIST_ERROR_FIXTURE_SERVER = `
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, McpError, ListToolsRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
	{ name: "nimblings-stdio-list-error-fixture", version: "1.0.0" },
	{ capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
	if (process.argv[2] === "ordinary_error") {
		throw new McpError(ErrorCode.InternalError, "Inventory format not supported by backend.");
	}
	return { tools: [], nextCursor: "not supported" };
});
server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [], nextCursor: "not supported" }));
server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [], nextCursor: "not supported" }));

await server.connect(new StdioServerTransport());
`;

const STICKY_FIXTURE_SERVER = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);

const server = new McpServer({
	name: "nimblings-stdio-sticky-fixture",
	version: "1.0.0",
});

server.registerTool(
	"noop",
	{ description: "Keeps the server process alive." },
	async () => ({ content: [{ type: "text", text: "noop" }] }),
);

await server.connect(new StdioServerTransport());
`;
