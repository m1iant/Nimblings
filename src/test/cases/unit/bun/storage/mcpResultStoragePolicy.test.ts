import { describe, expect, it } from "vitest";
import { createFixtureMcpClientFactory, type FixtureMcpServer } from "../../../../support/fakes/mcpFixtureClient";

import { createLifecycleMcpManager } from "../../../../../mcp";
import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageToolInvocationPersistence,
	getArtifactSync,
	readToolInvocationSync,
	markFlowRunRunning,
	startNodeRun,
	type SessionDbHandle,
} from "../../../../../storage";
import { MAX_INLINE_OUTPUT_PAYLOAD_BYTES } from "../../../../../storage/storagePolicy";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createMcpToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("storage MCP result ownership policy", () => {
	it("keeps an exact-1-MiB observation inline and artifacts 1 MiB + 1 with a bounded locator", async () => {
		let db = await openTempSessionDb();
		const owners = createDirectNodeOwners(db, "mcp_boundary", [
			"exact",
			"overflow",
		]);
		const exactBody = "e".repeat(MAX_INLINE_OUTPUT_PAYLOAD_BYTES);
		const overflowBody = `head-${"o".repeat(
			MAX_INLINE_OUTPUT_PAYLOAD_BYTES - 9,
		)}-tail`;
		const fixture: { servers: readonly FixtureMcpServer[] } = {
			servers: [
				{
					server_id: "storage",
					tools: [
						{
							tool_name: "exact",
							result: {
								ok: true,
								summary: "Exact MCP observation.",
								structured: exactBody,
							},
						},
						{
							tool_name: "overflow",
							result: {
								ok: true,
								summary: "Overflow MCP observation.",
								structured: overflowBody,
							},
						},
					],
				},
			],
		};
		const manager = createLifecycleMcpManager({
			servers: [{ server_id: "storage", transport: { kind: "stdio", command: "never-executed" } }],
			clientFactory: createFixtureMcpClientFactory(fixture),
			now: () => "2026-05-18T00:00:00.000Z",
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
				persistence: createStorageToolInvocationPersistence({ db }),
			});

			const itemCountBefore = conversationItemCount(db);
			await executeMcp(service, "exact", owners.exact);
			const exactResult = readToolInvocationSync(
				db,
				"tool_invocation_mcp_exact",
			);
			expect(exactResult?.result_item_id).toBeUndefined();
			expect(exactResult?.result_json).toMatchObject({
				kind: "mcp.tool_result",
				server_id: "storage",
				tool_name: "exact",
				body_kind: "structured",
			});
			expect(
				(exactResult?.result_json as { structured?: unknown } | undefined)
					?.structured,
			).toBe(exactBody);
			const exactRow = directResultRow(db, "tool_invocation_mcp_exact");
			expect(exactRow.result_item_id).toBeNull();
			expect(
				(JSON.parse(exactRow.result_json) as { structured?: unknown }).structured,
			).toBe(exactBody);
			expect(conversationItemCount(db)).toBe(itemCountBefore);
			expect(
				db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifacts").get(),
			).toEqual({ count: 0 });

			const itemCountBeforeOverflow = conversationItemCount(db);
			await executeMcp(service, "overflow", owners.overflow);
			const overflowResult = readToolInvocationSync(
				db,
				"tool_invocation_mcp_overflow",
			);
			expect(overflowResult?.result_json).toMatchObject({
				kind: "mcp.tool_result",
				body_kind: "structured",
				structured: {
					role: "mcp.tool.result.structured",
					artifact_id: expect.any(String),
					size_bytes: MAX_INLINE_OUTPUT_PAYLOAD_BYTES + 1,
					preview_truncated: true,
				},
			});
			const contentRefs = overflowResult?.artifact_ids;
			const artifactId = Array.isArray(contentRefs) ? contentRefs[0] : undefined;
			expect(artifactId).toEqual(expect.any(String));
			if (typeof artifactId !== "string") {
				throw new Error("Missing MCP overflow Artifact locator.");
			}
			const artifact = getArtifactSync(db, artifactId);
			expect(artifact).toMatchObject({
				artifact_kind: "mcp.tool.result.structured",
				mime: "application/json",
				storage_kind: "file",
			});
			const overflowRow = directResultRow(
				db,
				"tool_invocation_mcp_overflow",
			);
			expect(overflowRow.result_item_id).toBeNull();
			expect(overflowRow.result_json).not.toContain(overflowBody);
			expect(overflowRow.result_json).toContain(artifactId);
			expect(conversationItemCount(db)).toBe(itemCountBeforeOverflow);
			expect(
				db.sqlite
					.prepare(
						"SELECT COUNT(*) AS count FROM artifact_links WHERE artifact_id = ?",
					)
					.get(artifactId),
			).toEqual({ count: 1 });

			const beforeRebuild = readToolInvocationSync(
				db,
				"tool_invocation_mcp_overflow",
			);
			db = await reopenTempSessionDb(db);
			expect(
				readToolInvocationSync(db, "tool_invocation_mcp_overflow"),
			).toEqual(beforeRebuild);
			expect(getArtifactSync(db, artifactId)).toEqual(artifact);
		} finally {
			await manager.stop();
		}
	});

	it("always stores binary MCP content as a file Artifact", async () => {
		const db = await openTempSessionDb();
		const owner = createDirectNodeOwners(db, "mcp_binary", ["binary"]).binary;
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createMcpToolHandlers({
					catalog: {
						generated_at: "2026-08-17T00:00:00.000Z",
						tools: [{ server_id: "storage", tool_name: "binary" }],
					},
					executeTool() {
						return {
							ok: true,
							summary: "Binary MCP observation.",
							content: [
								{
									role: "mcp.tool.result.image",
									mime: "image/png",
									value: { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==" },
								},
							],
						};
					},
				}),
			),
			persistence: createStorageToolInvocationPersistence({ db }),
		});

		const execution = await service.execute({
			tool_id: "mcp:storage.binary",
			input: {},
			surface: "tool_node",
			tool_invocation_id: "tool_invocation_mcp_binary_storage",
			operation_id: "tool_invocation_mcp_binary_storage",
			provenance: owner,
		});

		const artifactId = execution.result.contentRefs?.[0];
		expect(artifactId).toEqual(expect.any(String));
		expect(getArtifactSync(db, artifactId as string)).toMatchObject({
			artifact_kind: "mcp.tool.result.image",
			mime: "image/png",
			storage_kind: "file",
		});
		expect(JSON.stringify(execution.result.structured)).not.toContain("AA==");
		expect(
			directResultRow(db, "tool_invocation_mcp_binary_storage")
				.result_item_id,
		).toBeNull();
		expect(conversationItemCount(db)).toBe(0);
	});
});

async function executeMcp(
	service: ReturnType<typeof createToolInvocationService>,
	toolName: "exact" | "overflow",
	provenance: DirectNodeOwner,
): Promise<void> {
	await service.execute({
		tool_id: `mcp:storage.${toolName}`,
		input: {},
		surface: "tool_node",
		tool_invocation_id: `tool_invocation_mcp_${toolName}`,
		operation_id: `tool_invocation_mcp_${toolName}`,
		provenance,
	});
}

function directResultRow(
	db: SessionDbHandle,
	toolInvocationId: string,
): {
	result_item_id: string | null;
	result_json: string;
} {
	const row = db.sqlite
		.prepare(
			"SELECT result_item_id, result_json FROM tool_invocations WHERE tool_invocation_id = ?",
		)
		.get(toolInvocationId) as
		| {
				result_item_id: string | null;
				result_json: string;
		  }
		| undefined;
	if (!row) throw new Error(`Missing direct Tool result for ${toolInvocationId}.`);
	return row;
}

function conversationItemCount(db: SessionDbHandle): number {
	return (
		db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items").get() as {
			count: number;
		}
	).count;
}

type DirectNodeOwner = {
	flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
};

function createDirectNodeOwners(
	db: SessionDbHandle,
	suffix: string,
	graphNodeIds: string[],
): Record<string, DirectNodeOwner> {
	const graphId = `graph_${suffix}`;
	const snapshotId = `snapshot_${suffix}`;
	const flowRunId = `flow_${suffix}`;
	const builder = createGraphFixtureBuilder().start("start");
	for (const graphNodeId of graphNodeIds)
		builder.toolNode(graphNodeId, { tool_name: `mcp:storage.${graphNodeId}` });
	builder.end("end");
	for (let index = 0; index <= graphNodeIds.length; index += 1) {
		const source = index === 0 ? "start" : graphNodeIds[index - 1];
		const target = graphNodeIds[index] ?? "end";
		builder.edge(`edge_${source}_${target}`, source as string, target);
	}
	createGraphWithSnapshot(db, {
		graph_id: graphId,
		graph_snapshot_id: snapshotId,
		graph_json: graphSnapshotDocument(builder.build()),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: snapshotId,
	});
	markFlowRunRunning(db, flowRunId);
	return Object.fromEntries(
		graphNodeIds.map((graphNodeId) => {
			const nodeRunId = `node_${suffix}_${graphNodeId}`;
			createNodeRun(db, {
				node_run_id: nodeRunId,
				flow_run_id: flowRunId,
				graph_node_id: graphNodeId,
				status: "ready",
			});
			startNodeRun(db, nodeRunId);
			return [
				graphNodeId,
				{
					flow_run_id: flowRunId,
					node_run_id: nodeRunId,
					graph_node_id: graphNodeId,
				},
			];
		}),
	);
}
