import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { type AppServerContext, readOperationDetail } from "../../../../../server";
import { TOOL_RESULT_IMAGE_LIMITS } from "../../../../../core";
import { readToolResultFollowups } from "../../../../../execution";
import { type ModelRequest, renderToolResultFollowups } from "../../../../../modelContext";
import { createLifecycleMcpManager } from "../../../../../mcp/lifecycleManager";
import { createSdkMcpClientFactory } from "../../../../../mcp/transports/sdkClientFactory";
import type { ExecuteMcpToolResult, McpCatalogSnapshot } from "../../../../../mcp/types";
import { HttpModelProviderAdapter, generateDurableModel } from "../../../../../model";
import {
	type SessionDbHandle,
	createSessionImageResolver,
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	getArtifactSync,
	readArtifactBytesSync,
	startTurn,
} from "../../../../../storage";
import {
	createMcpToolHandlers,
	type McpToolExecutionCapability,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { MAX_INLINE_OUTPUT_PAYLOAD_BYTES } from "../../../../../storage/storagePolicy";

// Actual PNG: two pixels, red followed by blue; valid CRC and compressed scanline.
const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==";
const pngBytes = Buffer.from(png, "base64");
const SERVER_ID = "http_img";

const RESOURCE_A = {
	uri: "shot://a.bin",
	blob: Buffer.from("resource A: first binary payload").toString("base64"),
	mimeType: "application/octet-stream",
};
const RESOURCE_B = {
	uri: "shot://b.bin",
	blob: Buffer.from("resource B: second, longer binary payload").toString("base64"),
	mimeType: "application/octet-stream",
};
const LARGE_TEXT_RESOURCE = {
	uri: "shot://large.txt",
	text: `large-head:${"x".repeat(MAX_INLINE_OUTPUT_PAYLOAD_BYTES)}:large-tail`,
	mimeType: "text/plain",
};
const resourceJsonBytes = (resource: object) => Buffer.from(JSON.stringify(resource), "utf8");
const EXPECTED_ARTIFACT_BYTES: Record<string, Buffer[]> = {
	two_images: [pngBytes, pngBytes],
	two_binary_resources: [resourceJsonBytes(RESOURCE_A), resourceJsonBytes(RESOURCE_B)],
	image_and_large_resource: [pngBytes, resourceJsonBytes(LARGE_TEXT_RESOURCE)],
};

const openServers: Array<() => Promise<void>> = [];
const openManagers: Array<{ stop(): Promise<unknown> }> = [];

afterEach(async () => {
	await Promise.all(openManagers.splice(0).map((manager) => manager.stop()));
	await Promise.all(openServers.splice(0).map((close) => close()));
});

describe("MCP images from a Streamable HTTP server through storage and the model request", () => {
	it("stores the PNG bytes, returns images, sends an image part, and previews it", async () => {
		let db = await openTempSessionDb();
		const tool = await connectHttpTool(db, "screenshot", "openai");
		const execution = await tool.invoke();
		expect(execution.result.ok).toBe(true);
		const image = execution.result.images?.[0];
		expect(image).toMatchObject({
			type: "image",
			mime: "image/png",
			width: 2,
			height: 1,
			size_bytes: pngBytes.length,
			source_tool_invocation_id: tool.toolInvocationId,
			part_ordinal: 1,
		});
		if (!image) throw new Error("Missing image result");
		expect(getArtifactSync(db, image.artifact_id)).toMatchObject({
			artifact_kind: "mcp.tool.result.image",
			mime: "image/png",
			sha256: image.sha256,
		});
		expect(Buffer.from(readArtifactBytesSync(db, image.artifact_id) ?? [])).toEqual(pngBytes);
		// A single Artifact keeps the one slot it always had.
		expect(operationLinks(db, tool.toolInvocationId)).toEqual([
			{ artifact_id: image.artifact_id, role: "tool.result.artifact", ordinal: 0 },
		]);

		db = await reopenTempSessionDb(db);
		const snapshots = readToolResultFollowups(db, tool.owner.turn_id);
		expect(snapshots[0]?.snapshot.images).toEqual([image]);
		const contentItems = (snapshots[0]?.snapshot.structured as { content_items?: unknown[] })
			.content_items;
		expect(contentItems?.[1]).toMatchObject({
			role: "mcp.tool.result.image",
			type: "image",
			artifact_id: image.artifact_id,
		});

		const request: ModelRequest = {
			model: { provider_id: "openai", model_id: "gpt-6-astra" },
			input: renderToolResultFollowups(snapshots.map(({ snapshot }) => snapshot)),
			provenance: tool.owner,
		};
		let wire = {} as { input: Array<{ type?: string; output?: unknown[] }> };
		const fetch = vi.fn(async (ignoredUrl: unknown, init?: RequestInit) => {
			wire = JSON.parse(String(init?.body));
			return new Response(
				`data: ${JSON.stringify({ type: "response.completed", response: { id: "response_image", status: "completed" } })}\n\n`,
			);
		});
		startTurn(db, tool.owner.turn_id);
		const response = await generateDurableModel({
			request,
			adapter: new HttpModelProviderAdapter({
				provider_id: "openai",
				api_key_env: "FIXTURE",
				readEnv: () => "fixture",
				liveProviderCalls: true,
				fetch,
			}),
			persistence: createStorageModelCallPersistence({ db }),
			imageResolver: createSessionImageResolver(db),
			execution: { model_call_id: "model_vision", operation_id: "model_vision" },
		});
		expect(response.status).toBe("completed");
		const output = wire.input.find((item) => item.type === "function_call_output")?.output;
		expect(output).toContainEqual({
			type: "input_image",
			image_url: `data:image/png;base64,${png}`,
			detail: "auto",
		});

		const context: AppServerContext = {
			db,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		expect(await readOperationDetail(context, tool.toolInvocationId)).toMatchObject({
			status: "ok",
			view: {
				kind: "tool",
				mcp: {
					images: [
						{
							artifact_id: image.artifact_id,
							width: 2,
							height: 1,
							content_ordinal: 1,
						},
					],
				},
			},
		});
	});

	it.each([
		["bad_image", "invalid image bytes"],
		["too_many_images", "more images than the batch limit"],
	] as const)("rejects %s (%s) as mcp_image_invalid", async (toolName, ignoredWhat) => {
		const db = await openTempSessionDb();
		const tool = await connectHttpTool(db, toolName, toolName);
		const execution = await tool.invoke();
		expect(execution.result).toMatchObject({
			ok: false,
			error: { code: "mcp_image_invalid" },
		});
	});

	it.each([
		["png_resource", "mcp.tool.result.resource"],
		["png_resource_link", "mcp.tool.result.resource_link"],
	] as const)("does not treat %s with MIME image/png as an inline image", async (toolName, role) => {
		const db = await openTempSessionDb();
		const tool = await connectHttpTool(db, toolName, toolName);
		const execution = await tool.invoke();
		expect(execution.result.ok).toBe(true);
		expect(execution.result.images).toBeUndefined();
		const roles = (
			(execution.result.structured as { content_items?: Array<{ role?: string }> })
				.content_items ?? []
		).map((item) => item.role);
		expect(roles).toContain(role);
	});
});

describe("several Artifact-backed MCP content items in one tool result", () => {
	it.each([
		["two_images", ["mcp.tool.result.image", "mcp.tool.result.image"]],
		["two_binary_resources", ["mcp.tool.result.resource", "mcp.tool.result.resource"]],
		["image_and_large_resource", ["mcp.tool.result.image", "mcp.tool.result.resource"]],
	] as const)("%s: stores each item, links them in result order, and reads them back", async (toolName, roles) => {
		let db = await openTempSessionDb();
		const tool = await connectHttpTool(db, toolName, toolName);
		const execution = await tool.invoke();
		expect(execution.result.ok).toBe(true);
		const items = (
			(execution.result.structured as { content_items?: Array<{ role?: string; artifact_id?: string }> })
				.content_items ?? []
		).filter((item) => item.artifact_id !== undefined);
		expect(items.map((item) => item.role)).toEqual(roles);
		const ids = items.map((item) => item.artifact_id as string);
		expect(new Set(ids).size).toBe(ids.length);

		db = await reopenTempSessionDb(db);
		expect(operationLinks(db, tool.toolInvocationId)).toEqual(
			ids.map((artifactId, ordinal) => ({ artifact_id: artifactId, role: "tool.result.artifact", ordinal })),
		);
		// Each item's full stored bytes, in result order: an image is its PNG bytes; a resource is the
		// current resource JSON encoding ({uri, blob|text, mimeType}) of that resource.
		expect(ids.map((id) => Buffer.from(readArtifactBytesSync(db, id) ?? []).toString("base64"))).toEqual(
			EXPECTED_ARTIFACT_BYTES[toolName].map((bytes) => bytes.toString("base64")),
		);
		const imageIds = items.filter((item) => item.role === "mcp.tool.result.image").map((item) => item.artifact_id);
		const snapshots = readToolResultFollowups(db, tool.owner.turn_id);
		expect(snapshots[0]?.snapshot.images?.map((image) => image.artifact_id) ?? []).toEqual(imageIds);
		const context: AppServerContext = {
			db,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		const detail = (await readOperationDetail(context, tool.toolInvocationId)) as {
			view?: { mcp?: { images?: Array<{ artifact_id: string }> } };
		};
		expect(detail.view?.mcp?.images?.map((image) => image.artifact_id) ?? []).toEqual(imageIds);
	});
});

describe("two stdio-mapped MCP images in one tool result", () => {
	it("stores both through the real storage writer and reads them back in result order after reopening", async () => {
		// The stdio transport's mapping is the shared mapToolResult; this feeds its output to the
		// MCP tool handler directly (no child process) and keeps the real storage persistence.
		const db = await openTempSessionDb();
		const tool = await connectToolHandler(db, "stdio_two_images", () => ({
			ok: true,
			summary: "Captured two frames.",
			content: [
				{ role: "mcp.tool.result.image", mime: "image/png", value: { type: "image", data: png, mimeType: "image/png" } },
				{ role: "mcp.tool.result.image", mime: "image/png", value: { type: "image", data: png, mimeType: "image/png" } },
			],
		}));
		const execution = await tool.invoke();
		expect(execution.result.ok).toBe(true);
		const ids = execution.result.images?.map((image) => image.artifact_id) ?? [];
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
		expect(execution.result.images?.map((image) => image.part_ordinal)).toEqual([0, 1]);

		const reopened = await reopenTempSessionDb(db);
		expect(operationLinks(reopened, tool.toolInvocationId)).toEqual(
			ids.map((artifactId, ordinal) => ({ artifact_id: artifactId, role: "tool.result.artifact", ordinal })),
		);
		for (const id of ids) expect(Buffer.from(readArtifactBytesSync(reopened, id) ?? [])).toEqual(pngBytes);
		const images = readToolResultFollowups(reopened, tool.owner.turn_id)[0]?.snapshot.images;
		expect(images?.map((image) => [image.artifact_id, image.part_ordinal])).toEqual([
			[ids[0], 0],
			[ids[1], 1],
		]);
	});
});

function operationLinks(db: SessionDbHandle, operationId: string) {
	return db.sqlite
		.prepare(
			"SELECT artifact_id, role, ordinal FROM artifact_links WHERE operation_id=? ORDER BY role, ordinal",
		)
		.all(operationId);
}

async function connectHttpTool(db: SessionDbHandle, toolName: string, suffix: string) {
	const endpoint = await startImageMcpServer();
	const manager = createLifecycleMcpManager({
		now: () => "2026-11-14T00:00:00.000Z",
		clientFactory: createSdkMcpClientFactory(),
		servers: [
			{
				server_id: SERVER_ID,
				transport: { kind: "streamable_http", url: endpoint, timeout_ms: 5_000 },
			},
		],
	});
	openManagers.push(manager);
	await manager.start();
	return connectCatalogTool(db, toolName, suffix, manager.getCatalogSnapshot(), (input) =>
		manager.executeTool(input),
	);
}

async function connectToolHandler(
	db: SessionDbHandle,
	toolName: string,
	execute: () => ExecuteMcpToolResult,
) {
	return connectCatalogTool(
		db,
		toolName,
		toolName,
		{ generated_at: "2026-11-14T00:00:00Z", tools: [{ server_id: SERVER_ID, tool_name: toolName }] },
		() => execute(),
	);
}

async function connectCatalogTool(
	db: SessionDbHandle,
	toolName: string,
	suffix: string,
	catalog: McpCatalogSnapshot,
	executeTool: McpToolExecutionCapability,
) {
	const owner = createRunningTestTurnOwner(db, `mcp_http_image_${suffix}`);
	const toolId = `mcp:${SERVER_ID}.${toolName}`;
	const toolCall = {
		tool_call_id: `call_${suffix}`,
		tool_id: toolId,
		arguments_json: {},
		provider_metadata: {
			provider_call_id: `call_${suffix}`,
			provider_tool_name: `mcp_${SERVER_ID}_${toolName}`,
		},
	};
	const modelCallId = `model_${suffix}`;
	const initial = await generateDurableModel({
		request: {
			model: { provider_id: "fake", model_id: "deterministic" },
			provenance: owner,
			input: [
				{
					kind: "history",
					role_hint: "user",
					layer: "owning_actor_history",
					priority: 1,
					text: "Take the screenshot.",
				},
			],
		},
		adapter: new FakeProviderAdapter({
			scripts: [{ script_id: suffix, events: [{ kind: "tool_call_completed", tool_call: toolCall }] }],
		}),
		persistence: createStorageModelCallPersistence({ db }),
		execution: { model_call_id: modelCallId, operation_id: modelCallId },
	});
	expect(initial.status).toBe("completed");
	const service = createToolInvocationService({
		registry: createToolRegistry(
			createMcpToolHandlers({ catalog, executeTool }),
		),
		persistence: createStorageToolInvocationPersistence({ db }),
	});
	const toolInvocationId = `invocation_${suffix}`;
	return {
		owner,
		toolInvocationId,
		invoke: () =>
			service.invokeModelToolCall({
				tool_call: initial.tool_calls?.[0] ?? toolCall,
				surface: "captain_agent_tool_call",
				provenance: { ...owner, model_call_id: modelCallId },
				tool_invocation_id: toolInvocationId,
				operation_id: toolInvocationId,
			}),
	};
}

function createImageMcpServer(): McpServer {
	const server = new McpServer({ name: "image-streamable-http-server", version: "1.0.0" });
	const register = (name: string, result: () => CallToolResult) =>
		server.registerTool(name, { description: name, inputSchema: { note: z.string().optional() } }, async () => result());
	register("screenshot", () => ({
		content: [
			{ type: "text", text: "Current game viewport" },
			{ type: "image", data: png, mimeType: "image/png" },
		],
	}));
	register("bad_image", () => ({
		content: [{ type: "image", data: Buffer.from("not a png").toString("base64"), mimeType: "image/png" }],
	}));
	register("too_many_images", () => ({
		content: Array.from({ length: TOOL_RESULT_IMAGE_LIMITS.maxImages + 1 }, () => ({
			type: "image" as const,
			data: png,
			mimeType: "image/png",
		})),
	}));
	register("png_resource", () => ({
		content: [{ type: "resource", resource: { uri: "shot://embedded.png", blob: png, mimeType: "image/png" } }],
	}));
	register("two_images", () => ({
		content: [
			{ type: "image", data: png, mimeType: "image/png" },
			{ type: "image", data: png, mimeType: "image/png" },
		],
	}));
	register("two_binary_resources", () => ({
		content: [RESOURCE_A, RESOURCE_B].map((resource) => ({ type: "resource" as const, resource })),
	}));
	register("image_and_large_resource", () => ({
		content: [
			{ type: "image", data: png, mimeType: "image/png" },
			{ type: "resource", resource: LARGE_TEXT_RESOURCE },
		],
	}));
	register("png_resource_link", () => ({
		content: [{ type: "resource_link", uri: "shot://linked.png", name: "linked.png", mimeType: "image/png" }],
	}));
	return server;
}

async function startImageMcpServer(): Promise<string> {
	const httpServer = createServer(async (req, res) => {
		if (req.url !== "/mcp" || req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		const body = await readJsonBody(req);
		const mcpServer = createImageMcpServer();
		const transport = new StreamableHTTPServerTransport({
			enableJsonResponse: true,
			sessionIdGenerator: undefined,
		});
		try {
			await mcpServer.connect(transport);
			await transport.handleRequest(req, res, body);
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
		() => new Promise<void>((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve()))),
	);
	return `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	const raw = Buffer.concat(chunks).toString("utf8");
	return raw ? JSON.parse(raw) : undefined;
}
