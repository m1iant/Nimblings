import {
	CallToolResultSchema,
	CompatibilityCallToolResultSchema,
	ErrorCode,
	McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only the SDK boundary is synthetic: these tests run the existing public
// Nimblings clients without creating a child, a socket, or a database.
const sdk = vi.hoisted(() => ({
	queues: {} as Record<string, unknown[]>,
	requests: [] as Array<{
		method: string;
		params: unknown;
		options: { timeout?: number; signal?: AbortSignal } | undefined;
		schema?: unknown;
	}>,
	capabilities: { tools: {}, resources: {} } as Record<string, unknown>,
	onRequest: undefined as (() => void) | undefined,
	openClients: 0,
}));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: class {
		// No _process: OwnedStdioClientTransport has no OS child to clean up.
		async start() {}
		async close() {}
	},
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
	StreamableHTTPClientTransport: class {
		protocolVersion = "2025-03-26";
		async start() {}
		async close() {}
	},
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: class {
		private transport?: { start(): Promise<void>; close(): Promise<void> };
		async connect(
			transport: { start(): Promise<void>; close(): Promise<void> },
			options?: { timeout?: number },
		) {
			this.transport = transport;
			await transport.start();
			sdk.openClients++;
			sdk.requests.push({ method: "connect", params: undefined, options });
		}
		async close() {
			if (!this.transport) return;
			await this.transport.close();
			this.transport = undefined;
			sdk.openClients--;
		}
		getServerVersion() {
			return { name: "fixture-sdk", version: "1" };
		}
		getServerCapabilities() {
			return sdk.capabilities;
		}
		listTools(params: unknown, options: RequestOptions) {
			return sdkReply("listTools", params, options);
		}
		listResources(params: unknown, options: RequestOptions) {
			return sdkReply("listResources", params, options);
		}
		listResourceTemplates(params: unknown, options: RequestOptions) {
			return sdkReply("listResourceTemplates", params, options);
		}
		readResource(params: unknown, options: RequestOptions) {
			return sdkReply("readResource", params, options);
		}
		async callTool(
			params: unknown,
			schema: { parse(value: unknown): unknown },
			options: RequestOptions,
		) {
			const value = await sdkReply("callTool", params, options, schema);
			// Exercise the actual schema selected by each client. The list/read
			// stubs deliberately represent already-decoded SDK return values.
			return schema.parse(value);
		}
	},
}));

import {
	createSdkMcpClientFactory,
	createStdioMcpProtocolClient,
	createStreamableHttpMcpClient,
	type McpCallToolInput,
	type McpProtocolClient,
	type McpServerConfig,
} from "../../../../../../mcp";

type Kind = "stdio" | "streamable_http";
type RequestOptions = { timeout?: number; signal?: AbortSignal } | undefined;
type Row = { label: string; value: unknown };

async function sdkReply(
	method: string,
	params: unknown,
	options: RequestOptions,
	schema?: unknown,
): Promise<unknown> {
	sdk.requests.push({ method, params, options, schema });
	sdk.onRequest?.();
	const queue = sdk.queues[method];
	if (!queue?.length) throw new Error(`Unexpected fixture request: ${method}`);
	const value = queue.shift();
	if (value instanceof Error) throw value;
	return value;
}

beforeEach(() => {
	sdk.queues = {};
	sdk.requests = [];
	sdk.capabilities = { tools: {}, resources: {} };
	sdk.onRequest = undefined;
	sdk.openClients = 0;
});

afterEach(() => {
	expect(sdk.openClients).toBe(0);
	vi.restoreAllMocks();
});

const textResource = {
	uri: "fixture://a",
	mimeType: "text/plain",
	text: "body",
	_meta: { tag: "r" },
};
const blobResource = {
	uri: "fixture://b",
	mimeType: "application/octet-stream",
	blob: "AA==",
	_meta: { tag: "b" },
};
const toolResults: Array<{ label: string; value: unknown }> = [
	{
		label: "text-whitespace-and-empty-block",
		value: {
			content: [
				{ type: "text", text: "  alpha\n\tbeta  " },
				{ type: "text", text: "" },
				{ type: "text", text: "gamma" },
			],
		},
	},
	{
		label: "text-long",
		value: { content: [{ type: "text", text: "x".repeat(260) }] },
	},
	{
		label: "image-audio-and-metadata",
		value: {
			content: [
				{
					type: "image",
					data: "AA==",
					mimeType: "image/png",
					annotations: { audience: ["assistant"] },
					_meta: { tag: "i" },
				},
				{
					type: "audio",
					data: "AA==",
					mimeType: "audio/wav",
					annotations: { audience: ["assistant"] },
					_meta: { tag: "a" },
				},
			],
		},
	},
	{
		label: "embedded-text-and-blob",
		value: {
			content: [
				{ type: "resource", resource: textResource },
				{ type: "resource", resource: blobResource },
			],
		},
	},
	{
		label: "resource-link",
		value: {
			content: [
				{
					type: "resource_link",
					uri: "fixture://a",
					name: "protocol-name",
					title: "Display title",
					description: "link",
					mimeType: "text/plain",
					size: 7,
					annotations: { audience: ["assistant"] },
					icons: [{ src: "https://example.com/i.png" }],
					_meta: { tag: "l" },
				},
			],
		},
	},
	{
		label: "structured",
		value: { content: [], structuredContent: { answer: 42 } },
	},
	{
		label: "error-text",
		value: { content: [{ type: "text", text: " boom " }], isError: true },
	},
	{
		label: "error-structured",
		value: { content: [], structuredContent: { answer: 42 }, isError: true },
	},
	{ label: "empty", value: { content: [] } },
	{ label: "empty-error", value: { content: [], isError: true } },
	{
		label: "legacy-with-content",
		value: { toolResult: { answer: 42 }, content: [] },
	},
	// The installed standard SDK schema defaults missing content to [] too.
	// HTTP therefore ignores toolResult and succeeds with empty content; it
	// does not reject this shape. Pin that fact instead of adding compatibility.
	{ label: "legacy-only", value: { toolResult: { answer: 42 } } },
	{ label: "legacy-null", value: { toolResult: null, content: [] } },
];

async function withClient<T>(
	kind: Kind,
	job: (client: McpProtocolClient, initialization: unknown) => Promise<T>,
	options: {
		factory?: boolean;
		connectTimeout?: number;
		transportTimeout?: number;
	} = {},
): Promise<T> {
	const config: McpServerConfig = {
		server_id: "map_fixture",
		transport:
			kind === "stdio"
				? { kind, command: "never-executed" }
				: {
						kind,
						url: "https://example.invalid/mcp",
						timeout_ms: options.transportTimeout,
					},
	};
	const client = options.factory
		? createSdkMcpClientFactory().createClient(config)
		: kind === "stdio"
			? createStdioMcpProtocolClient(config)
			: createStreamableHttpMcpClient(config);
	try {
		const initialization = await client.connect({
			timeout_ms: options.connectTimeout,
		});
		return await job(client, initialization);
	} finally {
		await client.disconnect();
	}
}

// JSON alone hides own undefined fields. Pin those paths as well, without
// sorting the result's keys: their original insertion order is part of this baseline.
function undefinedPaths(
	value: unknown,
	path = "$",
	paths: string[] = [],
): string[] {
	if (value && typeof value === "object") {
		for (const key of Object.keys(value)) {
			const item = (value as Record<string, unknown>)[key];
			const next = `${path}.${key}`;
			if (item === undefined) paths.push(next);
			else undefinedPaths(item, next, paths);
		}
	}
	return paths;
}

function baseline(rows: Row[]): string {
	return rows
		.map(
			({ label, value }) =>
				`${label}\n${JSON.stringify(value)}\nundefined=${JSON.stringify(undefinedPaths(value))}`,
		)
		.join("\n\n");
}

async function toolBaseline(kind: Kind): Promise<string> {
	return withClient(kind, async (client) => {
		const rows: Row[] = [];
		for (const fixture of toolResults) {
			sdk.queues.callTool = [fixture.value];
			rows.push({
				label: fixture.label,
				value: await client.callTool({ name: "echo", arguments_json: {} }),
			});
		}
		expect(
			sdk.requests.filter((request) => request.method === "callTool"),
		).toHaveLength(toolResults.length);
		for (const request of sdk.requests.filter(
			(request) => request.method === "callTool",
		)) {
			expect(request.schema).toBe(
				kind === "stdio"
					? CompatibilityCallToolResultSchema
					: CallToolResultSchema,
			);
		}
		return baseline(rows);
	});
}

async function catalogBaseline(kind: Kind): Promise<string> {
	return withClient(kind, async (client, initialization) => {
		const rows: Row[] = [{ label: "initialization", value: initialization }];
		// Missing schema and own undefined are SDK-seam cases, not claims that
		// a conforming server can send schema-less tools through the real SDK.
		sdk.queues.listTools = [
			{
				tools: [
					{
						name: "echo",
						title: "Direct",
						description: "echo description",
						annotations: { title: "Hint", readOnlyHint: false },
						inputSchema: {
							type: "object",
							properties: { value: { type: "string" } },
						},
					},
					{
						name: "hint-only",
						annotations: { title: "Hint only", readOnlyHint: true },
						inputSchema: { type: "object" },
					},
					{ name: "missing-schema" },
				],
			},
		];
		const tools = await client.listTools();
		rows.push({ label: "tools", value: tools });
		expect(Object.hasOwn(tools.tools[2], "inputSchema")).toBe(true);
		expect(tools.tools[2]).toStrictEqual(
			kind === "stdio"
				? {
						name: "missing-schema",
						inputSchema: { type: "object", additionalProperties: true },
						annotations: {},
					}
				: {
						name: "missing-schema",
						title: undefined,
						description: undefined,
						inputSchema: undefined,
						annotations: { readOnlyHint: undefined },
					},
		);
		sdk.queues.listResources = [
			{
				resources: [
					{
						uri: "fixture://a",
						name: "raw",
						title: "Shown",
						description: "resource description",
						mimeType: "text/plain",
						size: 7,
						annotations: { audience: ["assistant"] },
						icons: [{ src: "https://example.com/r.png" }],
						_meta: { x: 1, omitted: undefined },
					},
					{ uri: "fixture://b", name: "bare" },
				],
			},
		];
		rows.push({ label: "resources", value: await client.listResources() });
		sdk.queues.listResourceTemplates = [
			{
				resourceTemplates: [
					{
						uriTemplate: "fixture://{id}",
						name: "raw-template",
						title: "Shown template",
						description: "template description",
						mimeType: "text/plain",
						annotations: { audience: ["assistant"] },
						icons: [{ src: "https://example.com/t.png" }],
						_meta: { x: 2 },
					},
					{ uriTemplate: "fixture://bare/{id}", name: "bare-template" },
				],
			},
		];
		rows.push({
			label: "templates",
			value: await client.listResourceTemplates(),
		});
		for (const [label, contents] of [
			["read-empty", []],
			[
				"read-text",
				[{ uri: "fixture://a", mimeType: "text/plain", text: "plain" }],
			],
			["read-text-meta", [textResource]],
			["read-blob-meta", [blobResource]],
			["read-multiple", [textResource, blobResource]],
			["read-missing-mime", [{ uri: "fixture://a", text: "untyped" }]],
			["read-uri-fallback-seam", [{ uri: "", text: "empty URI" }]],
		] as const) {
			sdk.queues.readResource = [{ contents }];
			rows.push({
				label,
				value: await client.readResource({ uri: "fixture://a" }),
			});
		}
		return baseline(rows);
	});
}

function requestBaseline(): unknown[] {
	return sdk.requests.map(({ method, params, options, schema }) => ({
		method,
		params,
		options:
			options === undefined
				? "absent"
				: {
						keys: Object.keys(options),
						timeout: options.timeout,
						...(options.signal
							? {
									signal: {
										aborted: options.signal.aborted,
										reason: options.signal.reason,
									},
								}
							: {}),
					},
		...(schema
			? {
					schema:
						schema === CompatibilityCallToolResultSchema
							? "compatibility"
							: schema === CallToolResultSchema
								? "standard"
								: "unexpected",
				}
			: {}),
	}));
}

async function requestAndErrorBaseline(kind: Kind): Promise<string> {
	const rows: Row[] = [];
	await withClient(
		kind,
		async (client) => {
			for (const args of [{ value: "fixed" }, null, [], 1]) {
				sdk.queues.callTool = [{ content: [] }];
				rows.push({
					label: `arguments-${JSON.stringify(args)}`,
					value: await client.callTool({ name: "echo", arguments_json: args }),
				});
			}
			for (const error of [
				new McpError(ErrorCode.InternalError, "fixed failure"),
				new Error("ordinary failure"),
			]) {
				sdk.queues.callTool = [error];
				rows.push({
					label: `call-${error.message}`,
					value: await client.callTool({ name: "echo", arguments_json: {} }),
				});
				sdk.queues.readResource = [error];
				rows.push({
					label: `read-${error.message}`,
					value: await client.readResource({ uri: "fixture://a" }),
				});
			}
			rows.push({
				label: "requests-with-distinct-timeouts",
				value: requestBaseline(),
			});
		},
		{ factory: true, connectTimeout: 111, transportTimeout: 222 },
	);
	return baseline(rows);
}

describe("MCP SDK mapping compatibility before transport deduplication", () => {
	it("pins the existing stdio tool-result mapping byte for byte", async () => {
		expect(await toolBaseline("stdio")).toMatchInlineSnapshot(`
			"text-whitespace-and-empty-block
			{"ok":true,"summary":"alpha beta gamma","modelText":"  alpha\\n\\tbeta  \\n\\ngamma","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[{"role":"mcp.tool.result.text","value":"  alpha\\n\\tbeta  ","mime":"text/plain","storage_preference":"inline"},{"role":"mcp.tool.result.text","value":"","mime":"text/plain","storage_preference":"inline"},{"role":"mcp.tool.result.text","value":"gamma","mime":"text/plain","storage_preference":"inline"}]}
			undefined=[]

			text-long
			{"ok":true,"summary":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx...","modelText":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[{"role":"mcp.tool.result.text","value":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","mime":"text/plain","storage_preference":"inline"}]}
			undefined=[]

			image-audio-and-metadata
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 2 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[{"role":"mcp.tool.result.image","value":{"type":"image","data":"AA==","mimeType":"image/png"},"mime":"image/png","storage_preference":"file"},{"role":"mcp.tool.result.audio","value":{"type":"audio","data":"AA==","mimeType":"audio/wav"},"mime":"audio/wav","storage_preference":"file"}]}
			undefined=["$.modelText"]

			embedded-text-and-blob
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 2 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[{"role":"mcp.tool.result.resource","value":{"uri":"fixture://a","text":"body","mimeType":"text/plain","_meta":{"tag":"r"}},"mime":"text/plain","storage_preference":"file"},{"role":"mcp.tool.result.resource","value":{"uri":"fixture://b","blob":"AA==","mimeType":"application/octet-stream","_meta":{"tag":"b"}},"mime":"application/octet-stream","storage_preference":"file"}]}
			undefined=["$.modelText"]

			resource-link
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 1 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[{"role":"mcp.tool.result.resource_link","value":{"type":"resource_link","uri":"fixture://a","name":"protocol-name","title":"Display title","description":"link","mimeType":"text/plain","size":7,"annotations":{"audience":["assistant"]},"icons":[{"src":"https://example.com/i.png"}],"_meta":{"tag":"l"}},"mime":"text/plain","storage_preference":"inline"}]}
			undefined=["$.modelText"]

			structured
			{"ok":true,"summary":"MCP tool map_fixture.echo returned structured content.","structured":{"answer":42},"content":[]}
			undefined=["$.modelText"]

			error-text
			{"ok":false,"code":"mcp_tool_error","message":"boom","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[{"role":"mcp.tool.result.text","value":" boom ","mime":"text/plain","storage_preference":"inline"}]}
			undefined=[]

			error-structured
			{"ok":false,"code":"mcp_tool_error","message":"MCP tool map_fixture.echo returned structured content.","structured":{"answer":42},"content":[]}
			undefined=[]

			empty
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[]}
			undefined=["$.modelText"]

			empty-error
			{"ok":false,"code":"mcp_tool_error","message":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[]}
			undefined=[]

			legacy-with-content
			{"ok":true,"summary":"MCP tool map_fixture.echo returned a legacy result.","structured":{"kind":"mcp.legacy_tool_result","server_id":"map_fixture","tool_name":"echo","toolResult":{"answer":42}},"content":[{"role":"mcp.tool.result.legacy","value":{"answer":42},"mime":"application/json","storage_preference":"file"}]}
			undefined=[]

			legacy-only
			{"ok":true,"summary":"MCP tool map_fixture.echo returned a legacy result.","structured":{"kind":"mcp.legacy_tool_result","server_id":"map_fixture","tool_name":"echo","toolResult":{"answer":42}},"content":[{"role":"mcp.tool.result.legacy","value":{"answer":42},"mime":"application/json","storage_preference":"file"}]}
			undefined=[]

			legacy-null
			{"ok":true,"summary":"MCP tool map_fixture.echo returned a legacy result.","structured":{"kind":"mcp.legacy_tool_result","server_id":"map_fixture","tool_name":"echo","toolResult":null}}
			undefined=["$.content"]"
		`);
	});
	it("pins the existing HTTP tool-result mapping byte for byte", async () => {
		expect(await toolBaseline("streamable_http")).toMatchInlineSnapshot(`
			"text-whitespace-and-empty-block
			{"ok":true,"summary":"  alpha\\n\\tbeta  \\ngamma","modelText":"  alpha\\n\\tbeta  \\ngamma","uiText":"  alpha\\n\\tbeta  \\ngamma","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":3},"content":[{"role":"mcp.tool.result.text","value":"  alpha\\n\\tbeta  ","mime":"text/plain","storage_preference":"inline"},{"role":"mcp.tool.result.text","value":"","mime":"text/plain","storage_preference":"inline"},{"role":"mcp.tool.result.text","value":"gamma","mime":"text/plain","storage_preference":"inline"}]}
			undefined=[]

			text-long
			{"ok":true,"summary":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","modelText":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","uiText":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":1},"content":[{"role":"mcp.tool.result.text","value":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","mime":"text/plain","storage_preference":"inline"}]}
			undefined=[]

			image-audio-and-metadata
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 2 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":2},"content":[{"role":"mcp.tool.result.image","value":{"type":"image","data":"AA==","mimeType":"image/png","annotations":{"audience":["assistant"]},"_meta":{"tag":"i"}},"mime":"image/png","storage_preference":"file"},{"role":"mcp.tool.result.audio","value":{"type":"audio","data":"AA==","mimeType":"audio/wav","annotations":{"audience":["assistant"]},"_meta":{"tag":"a"}},"mime":"audio/wav","storage_preference":"file"}]}
			undefined=["$.modelText","$.uiText"]

			embedded-text-and-blob
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 2 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":2},"content":[{"role":"mcp.tool.result.resource","value":{"uri":"fixture://a","text":"body","mimeType":"text/plain","_meta":{"tag":"r"}},"mime":"text/plain","storage_preference":"file"},{"role":"mcp.tool.result.resource","value":{"uri":"fixture://b","blob":"AA==","mimeType":"application/octet-stream","_meta":{"tag":"b"}},"mime":"application/octet-stream","storage_preference":"file"}]}
			undefined=["$.modelText","$.uiText"]

			resource-link
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 1 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":1},"content":[{"role":"mcp.tool.result.resource_link","value":{"type":"resource_link","uri":"fixture://a","name":"protocol-name","title":"Display title","description":"link","mimeType":"text/plain","size":7,"annotations":{"audience":["assistant"]},"icons":[{"src":"https://example.com/i.png"}],"_meta":{"tag":"l"}},"mime":"text/plain","storage_preference":"inline"}]}
			undefined=["$.modelText","$.uiText"]

			structured
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"answer":42},"content":[]}
			undefined=["$.modelText","$.uiText"]

			error-text
			{"ok":false,"code":"mcp_tool_error","message":" boom ","content":[{"role":"mcp.tool.result.text","value":" boom ","mime":"text/plain","storage_preference":"inline"}]}
			undefined=["$.structured"]

			error-structured
			{"ok":false,"code":"mcp_tool_error","message":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"answer":42},"content":[]}
			undefined=[]

			empty
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":0},"content":[]}
			undefined=["$.modelText","$.uiText"]

			empty-error
			{"ok":false,"code":"mcp_tool_error","message":"MCP tool map_fixture.echo returned 0 content item(s).","content":[]}
			undefined=["$.structured"]

			legacy-with-content
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":0},"content":[]}
			undefined=["$.modelText","$.uiText"]

			legacy-only
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":0},"content":[]}
			undefined=["$.modelText","$.uiText"]

			legacy-null
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":0},"content":[]}
			undefined=["$.modelText","$.uiText"]"
		`);
	});
	it("pins the existing stdio catalogs and resource reads including own undefined", async () => {
		expect(await catalogBaseline("stdio")).toMatchInlineSnapshot(`
			"initialization
			{"server_info":{"name":"fixture-sdk","version":"1"},"capabilities":{"tools":{},"resources":{}}}
			undefined=[]

			tools
			{"tools":[{"name":"echo","title":"Direct","description":"echo description","inputSchema":{"type":"object","properties":{"value":{"type":"string"}}},"annotations":{"readOnlyHint":false}},{"name":"hint-only","title":"Hint only","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"missing-schema","inputSchema":{"type":"object","additionalProperties":true},"annotations":{}}]}
			undefined=[]

			resources
			{"resources":[{"uri":"fixture://a","name":"Shown","description":"resource description","mime":"text/plain","metadata":{"protocol_name":"raw","title":"Shown","size":7,"annotations":{"audience":["assistant"]},"icons":[{"src":"https://example.com/r.png"}],"_meta":{"x":1}}},{"uri":"fixture://b","name":"bare","metadata":{"protocol_name":"bare"}}]}
			undefined=[]

			templates
			{"resourceTemplates":[{"uri_template":"fixture://{id}","name":"Shown template","description":"template description","mime":"text/plain","metadata":{"protocol_name":"raw-template","title":"Shown template","annotations":{"audience":["assistant"]},"icons":[{"src":"https://example.com/t.png"}],"_meta":{"x":2}}},{"uri_template":"fixture://bare/{id}","name":"bare-template","metadata":{"protocol_name":"bare-template"}}]}
			undefined=[]

			read-empty
			{"ok":false,"code":"mcp_resource_empty","message":"MCP resource map_fixture:fixture://a returned no content.","structured":{"server_id":"map_fixture","uri":"fixture://a"}}
			undefined=[]

			read-text
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a","mime":"text/plain"},"content":{"role":"mcp.resource.content","value":"plain","mime":"text/plain","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=[]

			read-text-meta
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a","mime":"text/plain"},"content":{"role":"mcp.resource.content","value":"body","mime":"text/plain","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=[]

			read-blob-meta
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://b","mime":"application/octet-stream"},"content":{"role":"mcp.resource.content","value":{"uri":"fixture://b","blob":"AA==","mimeType":"application/octet-stream","_meta":{"tag":"b"}},"mime":"application/octet-stream","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=[]

			read-multiple
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a","mime":"text/plain"},"content":{"role":"mcp.resource.content","value":[{"uri":"fixture://a","mime":"text/plain","value":"body"},{"uri":"fixture://b","mime":"application/octet-stream","value":{"uri":"fixture://b","blob":"AA==","mimeType":"application/octet-stream","_meta":{"tag":"b"}}}],"mime":"text/plain","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=[]

			read-missing-mime
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a"},"content":{"role":"mcp.resource.content","value":"untyped","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=["$.resource.mime","$.content.mime"]

			read-uri-fallback-seam
			{"ok":true,"resource":{"server_id":"map_fixture","uri":""},"content":{"role":"mcp.resource.content","value":"empty URI","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=["$.resource.mime","$.content.mime"]"
		`);
	});
	it("pins the existing HTTP catalogs and resource reads including own undefined", async () => {
		expect(await catalogBaseline("streamable_http")).toMatchInlineSnapshot(`
			"initialization
			{"protocol_version":"2025-03-26","server_info":{"name":"fixture-sdk","version":"1"},"capabilities":{"tools":{},"resources":{}}}
			undefined=[]

			tools
			{"tools":[{"name":"echo","title":"Direct","description":"echo description","inputSchema":{"type":"object","properties":{"value":{"type":"string"}}},"annotations":{"readOnlyHint":false}},{"name":"hint-only","title":"Hint only","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"missing-schema","annotations":{}}]}
			undefined=["$.tools.1.description","$.tools.2.title","$.tools.2.description","$.tools.2.inputSchema","$.tools.2.annotations.readOnlyHint"]

			resources
			{"resources":[{"uri":"fixture://a","name":"raw","description":"resource description","mime":"text/plain","metadata":{"title":"Shown","size":7,"annotations":{"audience":["assistant"]},"icons":[{"src":"https://example.com/r.png"}],"_meta":{"x":1}}},{"uri":"fixture://b","name":"bare"}]}
			undefined=["$.resources.1.description","$.resources.1.mime","$.resources.1.metadata"]

			templates
			{"resourceTemplates":[{"uri_template":"fixture://{id}","name":"raw-template","description":"template description","mime":"text/plain","metadata":{"title":"Shown template","annotations":{"audience":["assistant"]},"icons":[{"src":"https://example.com/t.png"}],"_meta":{"x":2}}},{"uri_template":"fixture://bare/{id}","name":"bare-template"}]}
			undefined=["$.resourceTemplates.1.description","$.resourceTemplates.1.mime","$.resourceTemplates.1.metadata"]

			read-empty
			{"ok":false,"code":"mcp_resource_empty","message":"MCP resource map_fixture:fixture://a returned no content.","structured":{"server_id":"map_fixture","uri":"fixture://a"}}
			undefined=[]

			read-text
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a","mime":"text/plain"},"content":{"role":"mcp.resource.content","value":"plain","mime":"text/plain","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=["$.resource.metadata"]

			read-text-meta
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a","mime":"text/plain","metadata":{"_meta":{"tag":"r"}}},"content":{"role":"mcp.resource.content","value":{"uri":"fixture://a","text":"body","mimeType":"text/plain","_meta":{"tag":"r"}},"mime":"text/plain","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=[]

			read-blob-meta
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://b","mime":"application/octet-stream","metadata":{"_meta":{"tag":"b"}}},"content":{"role":"mcp.resource.content","value":{"uri":"fixture://b","blob":"AA==","mimeType":"application/octet-stream","_meta":{"tag":"b"}},"mime":"application/octet-stream","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=[]

			read-multiple
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a","mime":"text/plain","metadata":{"_meta":{"tag":"r"}}},"content":{"role":"mcp.resource.contents","value":[{"uri":"fixture://a","text":"body","mimeType":"text/plain","_meta":{"tag":"r"}},{"uri":"fixture://b","blob":"AA==","mimeType":"application/octet-stream","_meta":{"tag":"b"}}],"mime":"application/json","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=[]

			read-missing-mime
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a"},"content":{"role":"mcp.resource.content","value":"untyped","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=["$.resource.mime","$.resource.metadata","$.content.mime"]

			read-uri-fallback-seam
			{"ok":true,"resource":{"server_id":"map_fixture","uri":"fixture://a"},"content":{"role":"mcp.resource.content","value":"empty URI","storage_preference":"file"},"summary":"Read MCP resource fixture://a."}
			undefined=["$.resource.mime","$.resource.metadata","$.content.mime"]"
		`);
	});
	it("pins stdio arguments, SDK failures and timeout reuse", async () => {
		expect(await requestAndErrorBaseline("stdio")).toMatchInlineSnapshot(`
			"arguments-{"value":"fixed"}
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo"},"content":[]}
			undefined=["$.modelText"]

			arguments-null
			{"ok":false,"code":"mcp_tool_arguments_invalid","message":"MCP tool echo requires object arguments.","structured":{"kind":"mcp.tool_argument_error","tool_name":"echo"}}
			undefined=[]

			arguments-[]
			{"ok":false,"code":"mcp_tool_arguments_invalid","message":"MCP tool echo requires object arguments.","structured":{"kind":"mcp.tool_argument_error","tool_name":"echo"}}
			undefined=[]

			arguments-1
			{"ok":false,"code":"mcp_tool_arguments_invalid","message":"MCP tool echo requires object arguments.","structured":{"kind":"mcp.tool_argument_error","tool_name":"echo"}}
			undefined=[]

			call-MCP error -32603: fixed failure
			{"ok":false,"code":"mcp_tool_call_failed","message":"MCP error -32603: fixed failure","structured":{"kind":"mcp.tool_call_failed","server_id":"map_fixture","tool_name":"echo","sdk_error_code":-32603}}
			undefined=[]

			read-MCP error -32603: fixed failure
			{"ok":false,"code":"mcp_resource_read_failed","message":"MCP error -32603: fixed failure","structured":{"server_id":"map_fixture","uri":"fixture://a","sdk_error_code":-32603}}
			undefined=[]

			call-ordinary failure
			{"ok":false,"code":"mcp_tool_call_failed","message":"ordinary failure","structured":{"kind":"mcp.tool_call_failed","server_id":"map_fixture","tool_name":"echo"}}
			undefined=[]

			read-ordinary failure
			{"ok":false,"code":"mcp_resource_read_failed","message":"ordinary failure","structured":{"server_id":"map_fixture","uri":"fixture://a"}}
			undefined=[]

			requests-with-distinct-timeouts
			[{"method":"connect","options":{"keys":["timeout"],"timeout":111}},{"method":"callTool","params":{"name":"echo","arguments":{"value":"fixed"}},"options":{"keys":["timeout"],"timeout":111},"schema":"compatibility"},{"method":"callTool","params":{"name":"echo","arguments":{}},"options":{"keys":["timeout"],"timeout":111},"schema":"compatibility"},{"method":"readResource","params":{"uri":"fixture://a"},"options":{"keys":["timeout"],"timeout":111}},{"method":"callTool","params":{"name":"echo","arguments":{}},"options":{"keys":["timeout"],"timeout":111},"schema":"compatibility"},{"method":"readResource","params":{"uri":"fixture://a"},"options":{"keys":["timeout"],"timeout":111}}]
			undefined=["$.0.params"]"
		`);
	});
	it("pins HTTP arguments, SDK failures and transport timeout selection", async () => {
		expect(
			await requestAndErrorBaseline("streamable_http"),
		).toMatchInlineSnapshot(`
			"arguments-{"value":"fixed"}
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":0},"content":[]}
			undefined=["$.modelText","$.uiText"]

			arguments-null
			{"ok":true,"summary":"MCP tool map_fixture.echo returned 0 content item(s).","structured":{"kind":"mcp.tool_result","server_id":"map_fixture","tool_name":"echo","content_count":0},"content":[]}
			undefined=["$.modelText","$.uiText"]

			arguments-[]
			{"ok":false,"code":"mcp_invalid_arguments","message":"MCP tool arguments must be a JSON object or null.","structured":{"arguments_json":[]}}
			undefined=[]

			arguments-1
			{"ok":false,"code":"mcp_invalid_arguments","message":"MCP tool arguments must be a JSON object or null.","structured":{"arguments_json":1}}
			undefined=[]

			call-MCP error -32603: fixed failure
			{"ok":false,"code":"mcp_protocol_error","message":"MCP error -32603: fixed failure","structured":{"server_id":"map_fixture","tool_name":"echo"}}
			undefined=[]

			read-MCP error -32603: fixed failure
			{"ok":false,"code":"mcp_protocol_error","message":"MCP error -32603: fixed failure","structured":{"server_id":"map_fixture","uri":"fixture://a"}}
			undefined=[]

			call-ordinary failure
			{"ok":false,"code":"mcp_protocol_error","message":"ordinary failure","structured":{"server_id":"map_fixture","tool_name":"echo"}}
			undefined=[]

			read-ordinary failure
			{"ok":false,"code":"mcp_protocol_error","message":"ordinary failure","structured":{"server_id":"map_fixture","uri":"fixture://a"}}
			undefined=[]

			requests-with-distinct-timeouts
			[{"method":"connect","options":{"keys":["timeout"],"timeout":111}},{"method":"callTool","params":{"name":"echo","arguments":{"value":"fixed"}},"options":{"keys":["timeout"],"timeout":222},"schema":"standard"},{"method":"callTool","params":{"name":"echo"},"options":{"keys":["timeout"],"timeout":222},"schema":"standard"},{"method":"callTool","params":{"name":"echo","arguments":{}},"options":{"keys":["timeout"],"timeout":222},"schema":"standard"},{"method":"readResource","params":{"uri":"fixture://a"},"options":{"keys":["timeout"],"timeout":222}},{"method":"callTool","params":{"name":"echo","arguments":{}},"options":{"keys":["timeout"],"timeout":222},"schema":"standard"},{"method":"readResource","params":{"uri":"fixture://a"},"options":{"keys":["timeout"],"timeout":222}}]
			undefined=["$.0.params","$.2.params.arguments"]"
		`);
	});

	it.each(["stdio", "streamable_http"] as const)(
		"preserves %s pagination request order and timeout for all three catalogs",
		async (kind) => {
			await withClient(
				kind,
				async (client) => {
					const cases = [
						{
							method: "listTools",
							key: "tools",
							entries: [
								{ name: "a", inputSchema: { type: "object" } },
								{ name: "b", inputSchema: { type: "object" } },
							],
						},
						{
							method: "listResources",
							key: "resources",
							entries: [
								{ uri: "fixture://a", name: "a" },
								{ uri: "fixture://b", name: "b" },
							],
						},
						{
							method: "listResourceTemplates",
							key: "resourceTemplates",
							entries: [
								{ uriTemplate: "fixture://a/{id}", name: "a" },
								{ uriTemplate: "fixture://b/{id}", name: "b" },
							],
						},
					] as const;
					for (const { method, key, entries } of cases) {
						sdk.queues[method] = [
							{ [key]: [entries[0]], nextCursor: "c1" },
							{ [key]: [entries[1]] },
						];
						const result = await client[method]();
						expect(
							(result as unknown as Record<string, { name: string }[]>)[
								key
							].map((item) => item.name),
						).toStrictEqual(["a", "b"]);
						const requests = sdk.requests.filter(
							(request) => request.method === method,
						);
						expect(
							requests.map(({ params, options }) => ({ params, options })),
						).toStrictEqual([
							{
								params: undefined,
								options: { timeout: kind === "stdio" ? 111 : 222 },
							},
							{
								params: { cursor: "c1" },
								options: { timeout: kind === "stdio" ? 111 : 222 },
							},
						]);
					}
				},
				{ connectTimeout: 111, transportTimeout: 222 },
			);
		},
	);

	it.each(["listTools", "listResources", "listResourceTemplates"] as const)(
		"rejects a repeated pagination cursor on both transports for %s",
		async (method) => {
			const key =
				method === "listTools"
					? "tools"
					: method === "listResources"
						? "resources"
						: "resourceTemplates";
			for (const kind of ["stdio", "streamable_http"] as const) {
				sdk.requests = [];
				await withClient(kind, async (client) => {
					sdk.queues[method] = [
						{ [key]: [], nextCursor: "c1" },
						{ [key]: [], nextCursor: "c1" },
						{ [key]: [] },
					];
					await expect(client[method]()).rejects.toThrow(
						"MCP server map_fixture repeated pagination cursor c1.",
					);
					expect(
						sdk.requests
							.filter((request) => request.method === method)
							.map((request) => request.params),
					).toStrictEqual([undefined, { cursor: "c1" }]);
				});
			}
		},
	);

	it.each(["stdio", "streamable_http"] as const)(
		"keeps %s capability gating and unsupported-method behavior",
		async (kind) => {
			sdk.capabilities = {};
			await withClient(kind, async (client) => {
				for (const [method, key] of [
					["listTools", "tools"],
					["listResources", "resources"],
					["listResourceTemplates", "resourceTemplates"],
				] as const) {
					sdk.queues[method] = [
						new McpError(ErrorCode.MethodNotFound, "fixed unsupported"),
					];
					expect(await client[method]()).toStrictEqual({ [key]: [] });
					expect(
						sdk.requests.filter((request) => request.method === method),
					).toHaveLength(0);
				}
				sdk.queues.callTool = [{ content: [] }];
				sdk.queues.readResource = [{ contents: [] }];
				if (kind === "streamable_http") {
					expect(
						await client.callTool({ name: "echo", arguments_json: {} }),
					).toStrictEqual({
						ok: false,
						code: "mcp_tools_unsupported",
						message: "MCP server map_fixture does not support tools.",
						structured: { server_id: "map_fixture" },
					});
					expect(
						await client.readResource({ uri: "fixture://a" }),
					).toStrictEqual({
						ok: false,
						code: "mcp_resources_unsupported",
						message: "MCP server map_fixture does not support resources.",
						structured: { server_id: "map_fixture", uri: "fixture://a" },
					});
				} else {
					expect(
						(await client.callTool({ name: "echo", arguments_json: {} })).ok,
					).toBe(true);
					expect(
						await client.readResource({ uri: "fixture://a" }),
					).toStrictEqual({
						ok: false,
						code: "mcp_resource_empty",
						message:
							"MCP resource map_fixture:fixture://a returned no content.",
						structured: { server_id: "map_fixture", uri: "fixture://a" },
					});
				}
				expect(
					sdk.requests.filter((request) => request.method === "callTool"),
				).toHaveLength(kind === "stdio" ? 1 : 0);
				expect(
					sdk.requests.filter((request) => request.method === "readResource"),
				).toHaveLength(kind === "stdio" ? 1 : 0);
			});
		},
	);

	it.each(["stdio", "streamable_http"] as const)(
		"keeps %s mapping failures on their original side of pagination",
		async (kind) => {
			await withClient(kind, async (client) => {
				// A non-finite schema is deliberately injected after SDK decoding.
				// stdio maps each page before requesting the next; HTTP collects first.
				sdk.queues.listTools = [
					{
						tools: [{ name: "bad", inputSchema: { invalid: Number.NaN } }],
						nextCursor: "c1",
					},
					{ tools: [] },
				];
				await expect(client.listTools()).rejects.toThrow(
					kind === "stdio" ? "MCP tool bad schema" : "tool.inputSchema",
				);
				expect(
					sdk.requests.filter((request) => request.method === "listTools"),
				).toHaveLength(kind === "stdio" ? 1 : 2);
			});
		},
	);

	it.each(["stdio", "streamable_http"] as const)(
		"preserves %s absent request options and signal-only options",
		async (kind) => {
			await withClient(kind, async (client) => {
				expect(sdk.requests[0].options).toStrictEqual(
					kind === "stdio" ? undefined : { timeout: undefined },
				);
				sdk.queues.callTool = [{ content: [] }, { content: [] }];
				await client.callTool({ name: "echo", arguments_json: {} });
				const noOptions = sdk.requests.at(-1);
				expect(noOptions?.options).toBeUndefined();
				const cancellation = { aborted: false, onAbort: vi.fn() };
				await client.callTool({
					name: "echo",
					arguments_json: {},
					cancellation,
				});
				const signalOnly = sdk.requests.at(-1)?.options;
				expect(Object.keys(signalOnly ?? {})).toStrictEqual(["signal"]);
				expect(signalOnly?.signal).toBeInstanceOf(AbortSignal);
				expect(signalOnly?.signal?.aborted).toBe(false);
				expect(cancellation.onAbort).toHaveBeenCalledTimes(1);
			});
		},
	);

	it.each(["stdio", "streamable_http"] as const)(
		"keeps %s MethodNotFound handling and propagates message-only errors when capabilities were advertised",
		async (kind) => {
			await withClient(kind, async (client) => {
				for (const [method, key] of [
					["listTools", "tools"],
					["listResources", "resources"],
					["listResourceTemplates", "resourceTemplates"],
				] as const) {
					for (const [error, unsupported] of [
						[new McpError(ErrorCode.MethodNotFound, "fixed unsupported"), true],
						[new Error("fixture does not support this method"), false],
					] as const) {
						sdk.queues[method] = [error];
						if (kind === "stdio" && unsupported) {
							expect(await client[method]()).toStrictEqual({ [key]: [] });
						} else await expect(client[method]()).rejects.toBe(error);
					}
					const failure = new Error("fixed ordinary list failure");
					sdk.queues[method] = [failure];
					await expect(client[method]()).rejects.toBe(failure);
				}
			});
		},
	);

	it.each(["stdio", "streamable_http"] as const)(
		"preserves %s JSON-safe conversion diagnostics",
		async (kind) => {
			await withClient(kind, async (client) => {
				// The real result schema admits unknown values inside structuredContent;
				// Nimblings still performs its own JSON-safe check with a distinct label.
				sdk.queues.callTool = [
					{ content: [], structuredContent: { bad: Number.NaN } },
				];
				const result = await client.callTool({
					name: "echo",
					arguments_json: {},
				});
				expect(result).toStrictEqual(
					kind === "stdio"
						? {
								ok: false,
								code: "mcp_tool_call_failed",
								message: "MCP structuredContent must be JSON-safe",
								structured: {
									kind: "mcp.tool_call_failed",
									server_id: "map_fixture",
									tool_name: "echo",
								},
							}
						: {
								ok: false,
								code: "mcp_protocol_error",
								message: "structuredContent must be JSON-safe",
								structured: { server_id: "map_fixture", tool_name: "echo" },
							},
				);
			});
		},
	);

	it.each(["stdio", "streamable_http"] as const)(
		"preserves %s cancellation options without adding a post-success check",
		async (kind) => {
			await withClient(kind, async (client) => {
				let listener:
					| ((reason: "interrupted" | "cancelled") => void)
					| undefined;
				const cancellation = {
					aborted: false,
					reason: undefined as "interrupted" | "cancelled" | undefined,
					onAbort(next: NonNullable<typeof listener>) {
						listener = next;
					},
				};
				const input: McpCallToolInput = {
					name: "echo",
					arguments_json: {},
					cancellation,
				};
				sdk.queues.callTool = [{ content: [] }];
				sdk.onRequest = () => {
					cancellation.aborted = true;
					cancellation.reason = "interrupted";
					listener?.("interrupted");
				};
				// The SDK completes normally after cancellation. Both current clients
				// normalize that success rather than doing another cancellation check.
				expect((await client.callTool(input)).ok).toBe(true);
				const request = sdk.requests.find(
					(entry) => entry.method === "callTool",
				);
				expect(request?.options?.signal?.aborted).toBe(true);
				expect(request?.options?.signal?.reason).toBe("interrupted");
				sdk.onRequest = undefined;
				expect(await client.callTool(input)).toStrictEqual({
					ok: false,
					code: "tool_interrupted",
					message: "MCP tool call interrupted.",
					structured: {
						kind: "mcp.tool_call_interrupted",
						server_id: "map_fixture",
						tool_name: "echo",
					},
				});
				expect(
					sdk.requests.filter((entry) => entry.method === "callTool"),
				).toHaveLength(1);
			});
		},
	);
});
