import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { testTime } from "../../../../../support/common/testTime";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListResourceTemplatesRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
	McpError,
} from "@modelcontextprotocol/sdk/types.js";

import { loadProjectConfig } from "../../../../../../config";
import {
	createLifecycleMcpManager,
	createSdkMcpClientFactory,
} from "../../../../../../mcp";
import { createWorkspaceMcpRuntime } from "../../../../../../server/runtime/workspaceMcpRuntime";

const root = resolve(
	process.env.NIMBLINGS_TEST_OUTPUT_DIR ??
		"src/test/test-results/public-remote-mcp",
);
const fixtures: string[] = [];
const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	for (const path of fixtures.splice(0)) {
		rmSync(path, { recursive: true, force: true });
		expect(existsSync(path)).toBe(false);
	}
});

function createFixtureDir(): string {
	mkdirSync(root, { recursive: true });
	const dir = mkdtempSync(join(root, "case-"));
	fixtures.push(dir);
	return dir;
}

async function startLocalStreamableHttpServer(options: {
	expectedAuthHeader?: string;
	expectedQueryVersion?: string;
	failResourceTemplatesWithMethodNotFound?: boolean;
	toolDelayMs?: number;
	serverName: string;
}) {
	let inFlight = 0;
	let maxInFlight = 0;
	const httpServer = createServer(async (req, res) => {
		const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
		if (
			options.expectedAuthHeader &&
			req.headers.authorization !== options.expectedAuthHeader
		) {
			res.statusCode = 401;
			res.end("Unauthorized");
			return;
		}
		if (
			options.expectedQueryVersion &&
			parsedUrl.searchParams.get("version") !== options.expectedQueryVersion
		) {
			res.statusCode = 400;
			res.end("Missing version query param");
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body =
			chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;

		const server = new Server(
			{ name: options.serverName, version: "1.0.0" },
			{ capabilities: { tools: {}, resources: {} } },
		);
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{
					name: "ping",
					description: "Returns a greeting.",
					inputSchema: {
						type: "object",
						properties: { tag: { type: "string" } },
					},
				},
			],
		}));
		server.setRequestHandler(ListResourcesRequestSchema, async () => ({
			resources: [],
		}));
		server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
			if (options.failResourceTemplatesWithMethodNotFound) {
				throw new McpError(ErrorCode.MethodNotFound, "Method not found");
			}
			return { resourceTemplates: [] };
		});
		server.setRequestHandler(CallToolRequestSchema, async (request) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			try {
				if (options.toolDelayMs) {
					await new Promise((done) => setTimeout(done, options.toolDelayMs));
				}
				const tag = String(
					(request.params.arguments as { tag?: string } | undefined)?.tag ?? "",
				);
				return {
					content: [{ type: "text", text: `${options.serverName}:${tag}` }],
				};
			} finally {
				inFlight -= 1;
			}
		});

		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
		});
		await server.connect(transport);
		await transport.handleRequest(req, res, body);
		res.on("close", () => {
			void transport.close();
			void server.close();
		});
	});

	await new Promise<void>((done) => httpServer.listen(0, "127.0.0.1", done));
	const address = httpServer.address() as AddressInfo;
	closers.push(
		() =>
			new Promise<void>((done, reject) =>
				httpServer.close((err) => (err ? reject(err) : done())),
			),
	);
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		get maxInFlight() {
			return maxInFlight;
		},
	};
}

describe("streamable HTTP MCP end-to-end with .mcp.json and public remote servers", () => {
	it("loads .mcp.json with query params, env headers, and unsupported resource templates, then executes calls concurrently", async () => {
		const dir = createFixtureDir();
		const alpha = await startLocalStreamableHttpServer({
			serverName: "alpha",
			expectedAuthHeader: "Bearer test-live-header-secret",
			expectedQueryVersion: "2",
			failResourceTemplatesWithMethodNotFound: true,
			toolDelayMs: 80,
		});
		const beta = await startLocalStreamableHttpServer({
			serverName: "beta",
			toolDelayMs: 80,
		});

		const prevToken = process.env.NIMBLINGS_TEST_MCP_HEADER_TOKEN;
		process.env.NIMBLINGS_TEST_MCP_HEADER_TOKEN = "test-live-header-secret";
		closers.push(async () => {
			if (prevToken === undefined)
				delete process.env.NIMBLINGS_TEST_MCP_HEADER_TOKEN;
			else process.env.NIMBLINGS_TEST_MCP_HEADER_TOKEN = prevToken;
		});

		writeFileSync(
			join(dir, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					alpha: {
						type: "http",
						url: `${alpha.url}?version=2`,
						headers: {
							Authorization: "Bearer ${NIMBLINGS_TEST_MCP_HEADER_TOKEN}",
						},
					},
					beta: {
						type: "http",
						url: beta.url,
					},
				},
			}),
		);

		const loaded = await loadProjectConfig({
			projectRoot: dir,
			globalConfigPath: join(createFixtureDir(), "global.json"),
			configPath: join(dir, "project.json"),
		});
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config.mcpServers).toHaveLength(2);

		const runtime = createWorkspaceMcpRuntime({});
		closers.push(() => runtime.close());
		await runtime.configure(loaded.config.mcpServers);
		expect(runtime.read().servers).toEqual([
			{
				server_id: "alpha",
				state: "ready",
				transport_kind: "streamable_http",
				tool_count: 1,
			},
			{
				server_id: "beta",
				state: "ready",
				transport_kind: "streamable_http",
				tool_count: 1,
			},
		]);

		const manager = createLifecycleMcpManager({
			servers: loaded.config.mcpServers,
			clientFactory: createSdkMcpClientFactory(),
		});
		closers.push(() => manager.stop({ failure_mode: "retryable_flow_cleanup" }));
		await manager.start();

		const [r1, r2, r3] = await Promise.all([
			manager.executeTool({
				server_id: "alpha",
				tool_name: "ping",
				arguments_json: { tag: "one" },
			}),
			manager.executeTool({
				server_id: "alpha",
				tool_name: "ping",
				arguments_json: { tag: "two" },
			}),
			manager.executeTool({
				server_id: "beta",
				tool_name: "ping",
				arguments_json: { tag: "three" },
			}),
		]);
		expect(r1).toMatchObject({ ok: true, modelText: "alpha:one" });
		expect(r2).toMatchObject({ ok: true, modelText: "alpha:two" });
		expect(r3).toMatchObject({ ok: true, modelText: "beta:three" });
		expect(alpha.maxInFlight).toBe(2);
	});

	describe.runIf(process.env.NIMBLINGS_LIVE_MCP_TESTS === "1")(
		"live public GitHub & docs Streamable HTTP MCP servers",
		() => {
			it(
				"connects to DeepWiki, GitMCP, Cloudflare Docs, and Context7 via .mcp.json and executes tools in parallel",
				async () => {
					const dir = createFixtureDir();
					writeFileSync(
						join(dir, ".mcp.json"),
						JSON.stringify({
							mcpServers: {
								deepwiki: {
									type: "http",
									url: "https://mcp.deepwiki.com/mcp",
									timeoutMs: testTime(25_000),
								},
								gitmcp: {
									type: "http",
									url: "https://gitmcp.io/docs",
									timeoutMs: testTime(25_000),
								},
								cloudflare_docs: {
									type: "http",
									url: "https://docs.mcp.cloudflare.com/mcp",
									timeoutMs: testTime(25_000),
								},
								context7: {
									type: "http",
									url: "https://mcp.context7.com/mcp",
									timeoutMs: testTime(25_000),
								},
							},
						}),
					);

					const loaded = await loadProjectConfig({
						projectRoot: dir,
						globalConfigPath: join(dir, "global.json"),
						configPath: join(dir, "project.json"),
					});
					expect(loaded.diagnostics).toEqual([]);
					expect(loaded.config.mcpServers).toHaveLength(4);

					const manager = createLifecycleMcpManager({
						servers: loaded.config.mcpServers,
						clientFactory: createSdkMcpClientFactory(),
					});
					closers.push(() =>
						manager.stop({ failure_mode: "retryable_flow_cleanup" }),
					);

					const started = await manager.start();
					expect(
						started.states.map((s) => [s.server_id, s.state]),
					).toEqual([
						["cloudflare_docs", "ready"],
						["context7", "ready"],
						["deepwiki", "ready"],
						["gitmcp", "ready"],
					]);

					const toolIds = started.catalog.tools.map(
						(t) => `${t.server_id}.${t.tool_name}`,
					);
					expect(toolIds).toContain("deepwiki.read_wiki_structure");
					expect(toolIds).toContain(
						"gitmcp.match_common_libs_owner_repo_mapping",
					);
					expect(toolIds).toContain(
						"cloudflare_docs.search_cloudflare_documentation",
					);
					expect(toolIds).toContain("context7.resolve-library-id");

					const [deepwikiRes, gitmcpRes, cfRes, c7Res] = await Promise.all([
						manager.executeTool({
							server_id: "deepwiki",
							tool_name: "read_wiki_structure",
							arguments_json: {
								repoName: "modelcontextprotocol/typescript-sdk",
							},
						}),
						manager.executeTool({
							server_id: "gitmcp",
							tool_name: "match_common_libs_owner_repo_mapping",
							arguments_json: { library: "react" },
						}),
						manager.executeTool({
							server_id: "cloudflare_docs",
							tool_name: "search_cloudflare_documentation",
							arguments_json: { query: "Workers limits" },
						}),
						manager.executeTool({
							server_id: "context7",
							tool_name: "resolve-library-id",
							arguments_json: {
								libraryName: "vitest",
								query: "vitest config",
							},
						}),
					]);

					expect(deepwikiRes.ok).toBe(true);
					expect(gitmcpRes.ok).toBe(true);
					expect(cfRes.ok).toBe(true);
					expect(c7Res.ok).toBe(true);
				},
				testTime(45_000),
			);
		},
	);
});
