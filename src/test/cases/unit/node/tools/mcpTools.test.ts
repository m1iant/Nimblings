

import { describe, expect, it } from "vitest";
import { createFixtureMcpClientFactory, type FixtureMcpServer } from "../../../../support/fakes/mcpFixtureClient";

import { createLifecycleMcpManager, type McpCancellationSignal } from "../../../../../mcp";
import {
	MAX_INLINE_OUTPUT_PAYLOAD_BYTES,
	MODEL_VISIBLE_TEXT_LIMIT,
} from "../../../../../storage/storagePolicy";
import {
	createMcpToolHandlers,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { createNoContentToolInvocationPersistence } from "../../../../support/harnesses/toolsHarness";

describe("tools invocation service: MCP tools", () => {
	it("normalizes MCP tool input schemas before registry exposure", () => {
		const handlers = createMcpToolHandlers({
			catalog: {
				generated_at: "2026-05-18T00:00:00.000Z",
				tools: [
					{
						server_id: "fixture",
						tool_name: "empty_object",
						input_schema: { type: "object" },
					},
					{
						server_id: "fixture",
						tool_name: "boolean_schema",
						input_schema: true,
					},
					{
						server_id: "fixture",
						tool_name: "const_schema",
						input_schema: {
							type: "object",
							properties: {
								mode: { const: "fast" },
							},
						},
					},
				],
			},
			executeTool() {
				return { ok: true, summary: "unused" };
			},
		});

		expect(handlers.map((handler) => handler.spec.input_schema)).toEqual([
			{ type: "object", properties: {} },
			{ type: "object", properties: {}, additionalProperties: true },
			{
				type: "object",
				properties: {
					mode: { enum: ["fast"], type: "string" },
				},
			},
		]);
	});

	it("forwards cancellation into MCP execution and records interrupted ToolInvocations", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const cancellation = createToolCancellationController();
		const started = deferred<void>();
		const aborted = deferred<string>();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createMcpToolHandlers({
					catalog: {
						generated_at: "2026-05-18T00:00:00.000Z",
						tools: [
							{
								server_id: "github",
								tool_name: "issues.search",
								input_schema: {
									type: "object",
									properties: { q: { type: "string" } },
								},
							},
						],
					},
					async executeTool(input) {
						started.resolve();
						const reason = await waitForMcpCancellation(input.cancellation);
						aborted.resolve(reason);
						return {
							ok: false,
							code:
								reason === "interrupted"
									? "tool_interrupted"
									: "tool_cancelled",
							message:
								reason === "interrupted"
									? "MCP tool interrupted."
									: "MCP tool cancelled.",
						};
					},
				}),
			),
			persistence,
		});

		const execution = service.execute({
			tool_id: "mcp:github.issues.search",
			input: { q: "bug" },
			surface: "test",
			tool_invocation_id: "tool_invocation_mcp_interrupted",
			operation_id: "operation_mcp_interrupted",
			provenance: { actor_id: "actor_captain" },
			cancellation,
		});
		await started.promise;
		cancellation.abort("interrupted");
		const result = await execution;

		expect(await aborted.promise).toBe("interrupted");
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_interrupted" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.interrupted",
		]);
	});

	it("routes normalized MCP tool ids through injected MCP execution", async () => {
		const manager = createMcpTestManager({
			servers: [
				{
					server_id: "github",
					tools: [
						{
							tool_name: "issues.search",
							description: "Search GitHub issues.",
							input_schema: {
								type: "object",
								required: ["q"],
								properties: { q: { type: "string" } },
								additionalProperties: false,
							},
							result(input) {
								return {
									ok: true,
									summary: "Found 1 issue.",
									structured: {
										kind: "mcp.fixture_result",
										query: (input.arguments_json as { q?: string }).q ?? "",
									},
									content: [
										{
											role: "mcp.tool.result.items",
											value: [{ number: 1, title: "Bug" }],
											mime: "application/json",
											field: "items_ref",
										},
									],
								};
							},
						},
					],
				},
			],
		});
		try {
			await manager.start();
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry(
					createMcpToolHandlers({
						catalog: manager.getCatalogSnapshot(),
						executeTool: (input) => manager.executeTool(input),
					}),
				),
				persistence,
			});

			const result = await service.execute({
				tool_id: "mcp:github.issues.search",
				input: { q: "bug" },
				surface: "test",
				tool_invocation_id: "tool_invocation_mcp_search",
				operation_id: "operation_mcp_search",
				provenance: { actor_id: "actor_captain" },
			});

			expect(result.result).toMatchObject({
				ok: true,
				structured: {
					kind: "mcp.tool_result",
					server_id: "github",
					tool_name: "issues.search",
					body_kind: "content_items",
					content_items: [
						{
							role: "mcp.tool.result.items",
							mime: "application/json",
							value: [{ number: 1, title: "Bug" }],
						},
						{
							role: "mcp.tool.result.structured",
							mime: "application/json",
							value: {
								kind: "mcp.fixture_result",
								query: "bug",
							},
						},
					],
				},
			});
			expect(result.result.modelText).toBeUndefined();
			expect(result.result.contentRefs).toBeUndefined();
			expect(persistence.artifacts).toEqual([]);
			expect(persistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
			expect(persistence.events[0]?.request_identity).toMatchObject({
				tool_kind: "mcp",
				tool_id: "mcp:github.issues.search",
				input: { q: "bug" },
			});
			expect(service.getSpec("mcp:github.issues.search")).toMatchObject({
				namespace: "mcp",
				spec_version: 1,
				phase: "phase1",
				annotations: expect.objectContaining({
					read_only: true,
					parallel_safe: true,
				}),
			});
		} finally {
			await manager.stop();
		}
	});

	it("preserves non-record MCP structured results instead of coercing arrays", async () => {
		const manager = createMcpTestManager({
			servers: [
				{
					server_id: "github",
					tools: [
						{
							tool_name: "issues.list",
							result: {
								ok: true,
								summary: "Listed issues.",
								structured: [{ number: 1 }, { number: 2 }],
							},
						},
					],
				},
			],
		});
		try {
			await manager.start();
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry(
					createMcpToolHandlers({
						catalog: manager.getCatalogSnapshot(),
						executeTool: (input) => manager.executeTool(input),
					}),
				),
				persistence,
			});

			const result = await service.execute({
				tool_id: "mcp:github.issues.list",
				input: {},
				surface: "test",
				tool_invocation_id: "tool_invocation_mcp_array_structured",
				operation_id: "operation_mcp_array_structured",
				provenance: { actor_id: "actor_captain" },
			});

			expect(result.result).toMatchObject({
				ok: true,
				summary: "Listed issues.",
				structured: {
					kind: "mcp.tool_result",
					body_kind: "structured",
					structured: [{ number: 1 }, { number: 2 }],
				},
			});
			expect(persistence.artifacts).toEqual([]);
		} finally {
			await manager.stop();
		}
	});

	it("keeps exact-1-MiB structured observations inline and artifacts 1 MiB + 1", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const manager = createMcpTestManager({
			servers: [
				{
					server_id: "github",
					tools: [
						{
							tool_name: "issues.boundary",
							result: {
								ok: true,
								summary: "Returned boundary result.",
								structured: "x".repeat(
									MAX_INLINE_OUTPUT_PAYLOAD_BYTES,
								),
							},
						},
						{
							tool_name: "issues.overflow",
							result: {
								ok: true,
								summary: "Returned overflow result.",
								structured: `head-${"x".repeat(
									MAX_INLINE_OUTPUT_PAYLOAD_BYTES - 9,
								)}-tail`,
							},
						},
					],
				},
			],
		});
		try {
			await manager.start();
			const service = createToolInvocationService({
				registry: createToolRegistry(
					createMcpToolHandlers({
						catalog: manager.getCatalogSnapshot(),
						executeTool: (input) => manager.executeTool(input),
					}),
				),
				persistence,
			});

			const boundary = await service.execute({
				tool_id: "mcp:github.issues.boundary",
				input: {},
				surface: "test",
				tool_invocation_id: "tool_invocation_mcp_boundary",
				operation_id: "operation_mcp_boundary",
				provenance: { actor_id: "actor_captain" },
			});
			expect(boundary.result).toMatchObject({
				ok: true,
				structured: {
					kind: "mcp.tool_result",
					body_kind: "structured",
				},
			});
			expect(boundary.result.contentRefs).toBeUndefined();
			expect(persistence.artifacts).toEqual([]);

			const overflow = await service.execute({
				tool_id: "mcp:github.issues.overflow",
				input: {},
				surface: "test",
				tool_invocation_id: "tool_invocation_mcp_overflow",
				operation_id: "operation_mcp_overflow",
				provenance: { actor_id: "actor_captain" },
			});
			expect(overflow.result).toMatchObject({
				ok: true,
				contentRefs: ["artifact_1"],
				structured: {
					kind: "mcp.tool_result",
					body_kind: "structured",
					structured: {
						role: "mcp.tool.result.structured",
						artifact_id: "artifact_1",
						preview_truncated: true,
					},
				},
			});
			const overflowStructured = overflow.result.structured as {
				structured: { preview: string };
			};
			expect(Buffer.byteLength(overflowStructured.structured.preview, "utf8")).toBeLessThanOrEqual(
				MODEL_VISIBLE_TEXT_LIMIT,
			);
			expect(overflowStructured.structured.preview).toContain("head-");
			expect(overflowStructured.structured.preview).toContain("-tail");
			expect(persistence.artifacts).toEqual([
				{
					artifact_id: "artifact_1",
					role: "mcp.tool.result.structured",
					value: expect.stringMatching(/^head-/),
					mime: "application/json",
					storage_preference: "file",
				},
			]);
		} finally {
			await manager.stop();
		}
	});

	it("fails closed when a required MCP Artifact cannot be persisted", async () => {
		const manager = createMcpTestManager({
			servers: [
				{
					server_id: "github",
					tools: [
						{
							tool_name: "issues.large",
							result: {
								ok: true,
								summary: "Returned many issues.",
								structured: "x".repeat(
									MAX_INLINE_OUTPUT_PAYLOAD_BYTES + 1,
								),
							},
						},
					],
				},
			],
		});
		try {
			await manager.start();
			const persistence = createNoContentToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry(
					createMcpToolHandlers({
						catalog: manager.getCatalogSnapshot(),
						executeTool: (input) => manager.executeTool(input),
					}),
				),
				persistence,
			});

			const result = await service.execute({
				tool_id: "mcp:github.issues.large",
				input: {},
				surface: "test",
				tool_invocation_id: "tool_invocation_mcp_large_structured_no_content",
				operation_id: "operation_mcp_large_structured_no_content",
				provenance: { actor_id: "actor_captain" },
			});

			expect(result.result).toMatchObject({
				ok: false,
				error: {
					code: "mcp_result_artifact_persistence_unavailable",
				},
				structured: {
					kind: "mcp.tool_result.persistence_failed",
					server_id: "github",
					tool_name: "issues.large",
				},
			});
			expect(result.result.contentRefs).toBeUndefined();
			expect(persistence.events[1]?.event_type).toBe(
				"tools.tool_invocation.failed",
			);
		} finally {
			await manager.stop();
		}
	});

	it("always artifacts binary MCP content and stores duplicate model text once", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createMcpToolHandlers({
					catalog: {
						generated_at: "2026-08-17T00:00:00.000Z",
						tools: [{ server_id: "media", tool_name: "render" }],
					},
					executeTool() {
						return {
							ok: true,
							summary: "Rendered media.",
							modelText: "visible once",
							content: [
								{
									role: "mcp.tool.result.text",
									value: "visible once",
									mime: "text/plain",
								},
								{
									role: "mcp.tool.result.image",
									value: { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==" },
									mime: "image/png",
								},
							],
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "mcp:media.render",
			input: {},
			surface: "test",
			tool_invocation_id: "tool_invocation_mcp_binary",
			operation_id: "operation_mcp_binary",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			contentRefs: ["artifact_1"],
			structured: {
				body_kind: "content_items",
				content_items: [
					{ role: "mcp.tool.result.text", value: "visible once" },
					{
						role: "mcp.tool.result.image",
						artifact_id: "artifact_1",
					},
				],
			},
		});
		expect(result.result.modelText).toBeUndefined();
		expect(JSON.stringify(result.result.structured).match(/visible once/g)).toHaveLength(1);
		expect(persistence.artifacts).toEqual([
			{
				artifact_id: "artifact_1",
				role: "mcp.tool.result.image",
					bytes: Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==", "base64")),
				mime: "image/png",
				storage_preference: "file",
			},
		]);
	});

	it("records MCP fixture failures as failed ToolInvocations", async () => {
		const manager = createMcpTestManager({
			servers: [
				{
					server_id: "github",
					tools: [
						{
							tool_name: "issues.search",
							result: {
								ok: false,
								code: "mcp_rate_limited",
								message: "MCP server rate limited the request.",
								structured: { retry_after_ms: 1000 },
							},
						},
					],
				},
			],
		});
		try {
			await manager.start();
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry(
					createMcpToolHandlers({
						catalog: manager.getCatalogSnapshot(),
						executeTool: (input) => manager.executeTool(input),
					}),
				),
				persistence,
			});

			const result = await service.execute({
				tool_id: "mcp:github.issues.search",
				input: {},
				surface: "test",
				tool_invocation_id: "tool_invocation_mcp_failure",
				operation_id: "operation_mcp_failure",
				provenance: {},
			});

			expect(result.result).toMatchObject({
				ok: false,
				error: { code: "mcp_rate_limited" },
				structured: {
					kind: "mcp.tool_result",
					body_kind: "structured",
					structured: { retry_after_ms: 1000 },
				},
			});
			expect(persistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.failed",
			]);
		} finally {
			await manager.stop();
		}
	});
});

async function waitForMcpCancellation(
	input: McpCancellationSignal | undefined,
): Promise<"cancelled" | "interrupted"> {
	if (!input) return "cancelled";
	if (input.aborted) return input.reason === "interrupted" ? "interrupted" : "cancelled";
	return new Promise((resolve) => input.onAbort?.((reason) => resolve(reason === "interrupted" ? "interrupted" : "cancelled")));
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}

function createMcpTestManager(input: { servers: readonly FixtureMcpServer[] }) {
	return createLifecycleMcpManager({
		servers: input.servers.map((server) => ({
			server_id: server.server_id,
			display_name: server.display_name,
			enabled: server.enabled,
			transport: { kind: "stdio", command: "never-executed" },
			tool_deny: (server.tools ?? []).filter((tool) => tool.enabled === false).map((tool) => tool.tool_name),
		})),
		clientFactory: createFixtureMcpClientFactory(input),
		now: () => "2026-05-18T00:00:00.000Z",
	});
}
