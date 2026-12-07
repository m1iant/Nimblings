import { describe, expect, it } from "vitest";

import {
	createFlowRun,
	createGraphWithSnapshot,
	createDefaultAINodeConversation,
	createNodeRun,
	getArtifactSync,
	listNodeResultsSync,
	listNodeRunsSync,
	publishArtifact,
	publishOutputNode,
	publishNodeResult,
	readOutputNodeEmissionSync,
	readStoredEventsSync,
	markFlowRunRunning,
	startNodeRun,
	startToolInvocation,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
	startTurnInTx,
	terminalizeTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { setGraphFlowFactOwnerFailureInjectorForTesting } from "../../../../../storage/flowRuns/nodeResultWriter";
import { MAX_INLINE_OUTPUT_PAYLOAD_BYTES } from "../../../../../storage/storagePolicy";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const FLOW_RUN_ID = "flow_run_node_result_ownership";
const GRAPH_VERSION_ID = "graph_snapshot_node_result_ownership";

describe("storage NodeResult and Output ownership", () => {
	it("selects the latest NodeRun Turn by ordinal when timestamps move backward", async () => {
		const db = await openTempSessionDb();
		createFlowFixture(db, "", FLOW_RUN_ID, GRAPH_VERSION_ID);
		const nodeRunId = startFixtureNode(db, FLOW_RUN_ID, "producer", "1");
		const conversation = createDefaultAINodeConversation(db, {
			conversation_id: "conversation_node_turn_order",
			created_at: "2026-08-17T00:00:02.000Z",
		});

		db.transaction((tx) => {
			const firstInput = appendAcceptedItemInTx(tx, {
				item_id: "item_node_turn_order_1",
				conversation_id: conversation.conversation_id,
				item_kind: "user_input",
				text_body: "first",
				created_at: "2026-08-17T00:00:04.000Z",
			});
			createTurnInTx(tx, {
				turn_id: "turn_node_turn_order_1",
				conversation_id: conversation.conversation_id,
				input_item_id: firstInput.item_id,
				actor_discriminator: "actor_default_ai_node",
				node_run_id: nodeRunId,
				created_at: "2026-08-17T00:00:04.000Z",
			});
			startTurnInTx(tx, "turn_node_turn_order_1", "2026-08-17T00:00:04.100Z");
			terminalizeTurnInTx(tx, {
				turn_id: "turn_node_turn_order_1",
				status: "completed",
				terminal_at: "2026-08-17T00:00:04.200Z",
			});
			const secondInput = appendAcceptedItemInTx(tx, {
				item_id: "item_node_turn_order_2",
				conversation_id: conversation.conversation_id,
				item_kind: "user_input",
				text_body: "second",
				created_at: "2026-08-17T00:00:03.000Z",
			});
			createTurnInTx(tx, {
				turn_id: "turn_node_turn_order_2",
				conversation_id: conversation.conversation_id,
				input_item_id: secondInput.item_id,
				actor_discriminator: "actor_default_ai_node",
				node_run_id: nodeRunId,
				created_at: "2026-08-17T00:00:03.000Z",
			});
		});

		expect(
			(await listNodeRunsSync(db, FLOW_RUN_ID)).find(
				(row) => row.node_run_id === nodeRunId,
			),
		).toMatchObject({
			turn_id: "turn_node_turn_order_2",
			conversation_id: conversation.conversation_id,
		});
	});

	it("stores normalized text and Artifact values without copied result ownership", async () => {
		const db = await openTempSessionDb();
		createFlowFixture(db, "", FLOW_RUN_ID, GRAPH_VERSION_ID);
		const exact = "normalized text result";
		const overflow = `head-${"o".repeat(
			MAX_INLINE_OUTPUT_PAYLOAD_BYTES - 9,
		)}-tail`;

		const exactNode = startFixtureNode(db, FLOW_RUN_ID, "producer_exact", "1");
		publishNodeResult(db, {
			node_result_id: "node_result_ownership_1",
			node_run_id: exactNode,
			value: { kind: "text", text: exact },
			created_at: "2026-08-17T00:00:03.000Z",
		});

		const artifactNode = startFixtureNode(
			db,
			FLOW_RUN_ID,
			"producer_artifact",
			"2",
		);
		const artifactOwnerNode = startFixtureNode(
			db,
			FLOW_RUN_ID,
			"artifact_owner",
			"7",
		);
		const tool = startToolInvocation(db, {
			tool_invocation_id: "tool_node_result_artifact",
			tool_id: "tool:test.artifact",
			direct: { node_run_id: artifactOwnerNode, input: {} },
			created_at: "2026-08-17T00:00:05.000Z",
		});
		const artifact = publishArtifact(db, {
			artifact_id: "artifact_node_result_overflow",
			artifact_kind: "node_result_body",
			mime: "text/plain; charset=utf-8",
			bytes: new TextEncoder().encode(overflow),
			links: [
				{
					operation_id: tool.tool_invocation_id,
					role: "output",
					ordinal: 0,
				},
			],
			created_at: "2026-08-17T00:00:06.000Z",
		});
		publishNodeResult(db, {
			node_result_id: "node_result_ownership_2",
			node_run_id: artifactNode,
			value: { kind: "artifact", artifact_id: artifact.artifact_id },
			created_at: "2026-08-17T00:00:08.000Z",
		});

		const physicalRows = db.sqlite
			.prepare(`
				SELECT node_result_id, node_run_id, value_kind, text_body, json_body
				FROM node_results ORDER BY created_at, node_result_id
			`)
			.all();
		expect(physicalRows).toEqual([
			{
				node_result_id: "node_result_ownership_1",
				node_run_id: exactNode,
				value_kind: "text",
				text_body: exact,
				json_body: null,
			},
			{
				node_result_id: "node_result_ownership_2",
				node_run_id: artifactNode,
				value_kind: "artifact",
				text_body: null,
				json_body: null,
			},
		]);
		expect(getArtifactSync(db, artifact.artifact_id)).toMatchObject({
			artifact_kind: "node_result_body",
			mime: "text/plain; charset=utf-8",
			size_bytes: MAX_INLINE_OUTPUT_PAYLOAD_BYTES + 1,
			storage_kind: "file",
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT role, ordinal FROM artifact_links WHERE node_result_id = ?",
				)
				.all("node_result_ownership_2"),
		).toEqual([{ role: "result", ordinal: 0 }]);

		const materialized = await listNodeResultsSync(db, FLOW_RUN_ID);
		expect(materialized.map((row) => row.result_text)).toEqual([
			exact,
			overflow,
		]);
		expect(materialized[1]).toMatchObject({
			artifact_id: artifact.artifact_id,
			artifact_ids: [artifact.artifact_id],
		});
		for (const event of readStoredEventsSync(db).filter(
			(event) => event.event_type === "node_result.published",
		)) {
			expect(event.payload_json).not.toContain("head-");
			expect(event.payload_json).not.toContain(exact);
			expect(event.payload).toEqual({
				node_run_id: expect.any(String),
			});
		}
		expect(() =>
			db.sqlite
				.prepare(
					"UPDATE node_results SET text_body = 'changed' WHERE node_result_id = ?",
				)
				.run("node_result_ownership_1"),
		).toThrow(/immutable/i);
	});

	it("stores Output as a same-Flow source locator and survives physical reopen", async () => {
		let db = await openTempSessionDb();
		createFlowFixture(db, "", FLOW_RUN_ID, GRAPH_VERSION_ID);
		const producerNode = startFixtureNode(db, FLOW_RUN_ID, "producer", "1");
		const result = publishNodeResult(db, {
			node_result_id: "node_result_ownership_source",
			node_run_id: producerNode,
			value: { kind: "text", text: "normalized output" },
			created_at: "2026-08-17T00:00:03.000Z",
		});
		const outputNode = startFixtureNode(db, FLOW_RUN_ID, "output", "2");
		publishOutputNode(db, {
			output_node_run_id: outputNode,
			producer_node_run_id: producerNode,
			source_node_result_id: result.node_result_id,
			created_at: "2026-08-17T00:00:06.000Z",
		});

		const physical = db.sqlite
			.prepare(
				"SELECT * FROM output_node_emissions WHERE output_node_run_id = ?",
			)
			.get(outputNode) as Record<string, unknown>;
		expect(physical).toEqual({
			output_node_run_id: outputNode,
			source_node_result_id: result.node_result_id,
			created_at: "2026-08-17T00:00:06.000Z",
		});
		expect(JSON.stringify(physical)).not.toContain("normalized output");

		const before = await readOutputNodeEmissionSync(db, outputNode);
		expect(before).toMatchObject({
			output_emission_id: outputNode,
			node_run_id: outputNode,
			source_node_result_id: result.node_result_id,
			output_text: "normalized output",
		});
		db = await reopenTempSessionDb(db);
		expect(await readOutputNodeEmissionSync(db, outputNode)).toEqual(before);
	});

	it("rejects a source NodeResult owned by another valid FlowRun through reopen", async () => {
		let db = await openTempSessionDb();
		createFlowFixture(db, "", FLOW_RUN_ID, GRAPH_VERSION_ID);
		const producerNode = startFixtureNode(
			db,
			FLOW_RUN_ID,
			"foreign_producer",
			"1",
		);
		const source = publishNodeResult(db, {
			node_result_id: "node_result_foreign",
			node_run_id: producerNode,
			value: { kind: "text", text: "first Flow only" },
			created_at: "2026-08-17T00:00:03.000Z",
		});
		terminalizeFlowRun(db, {
			flow_run_id: FLOW_RUN_ID,
			status: "succeeded",
			terminal_at: "2026-08-17T00:00:04.000Z",
		});

		createFlowFixture(
			db,
			"_other",
			"flow_run_node_result_other",
			"graph_snapshot_node_result_other",
		);
		const otherOutput = startFixtureNode(
			db,
			"flow_run_node_result_other",
			"output",
			"5",
		);
		expect(() =>
			publishOutputNode(db, {
				output_node_run_id: otherOutput,
				producer_node_run_id: producerNode,
				source_node_result_id: source.node_result_id,
				created_at: "2026-08-17T00:00:06.000Z",
			}),
		).toThrow(/output_emission_(?:owner|source)_fenced/);
		expect(await readOutputNodeEmissionSync(db, otherOutput)).toBeNull();

		db = await reopenTempSessionDb(db);
		expect(await readOutputNodeEmissionSync(db, otherOutput)).toBeNull();
	});

	it("rolls back a NodeResult Artifact link, row, and Events on owner failure", async () => {
		const db = await openTempSessionDb();
		createFlowFixture(db, "", FLOW_RUN_ID, GRAPH_VERSION_ID);
		const nodeRunId = startFixtureNode(
			db,
			FLOW_RUN_ID,
			"producer_failure",
			"1",
		);
		const artifactOwnerNode = startFixtureNode(
			db,
			FLOW_RUN_ID,
			"artifact_owner",
			"7",
		);
		const tool = startToolInvocation(db, {
			tool_invocation_id: "tool_node_result_failure",
			tool_id: "tool:test.artifact",
			direct: { node_run_id: artifactOwnerNode, input: {} },
		});
		const artifact = publishArtifact(db, {
			artifact_id: "artifact_node_result_failure",
			artifact_kind: "node_result_body",
			mime: "text/plain",
			bytes: new TextEncoder().encode("failure fixture"),
			links: [
				{
					operation_id: tool.tool_invocation_id,
					role: "output",
					ordinal: 0,
				},
			],
		});
		const beforeEvents = readStoredEventsSync(db).length;
		setGraphFlowFactOwnerFailureInjectorForTesting((point) => {
			if (point === "after_node_result_artifact_link") {
				throw new Error("injected NodeResult owner failure");
			}
		});
		try {
			expect(() =>
				publishNodeResult(db, {
					node_result_id: "node_result_failure",
					node_run_id: nodeRunId,
					value: { kind: "artifact", artifact_id: artifact.artifact_id },
				}),
			).toThrow("injected NodeResult owner failure");
		} finally {
			setGraphFlowFactOwnerFailureInjectorForTesting(null);
		}
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM node_results WHERE node_result_id = ?",
				)
				.get("node_result_failure"),
		).toEqual({ count: 0 });
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM artifact_links WHERE node_result_id = ?",
				)
				.get("node_result_failure"),
		).toEqual({ count: 0 });
		expect(readStoredEventsSync(db)).toHaveLength(beforeEvents);
		expect(
			(await listNodeRunsSync(db, FLOW_RUN_ID)).find(
				(row) => row.node_run_id === nodeRunId,
			),
		).toMatchObject({ status: "running", result_node_result_id: undefined });
	});
});

function createFlowFixture(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	suffix: string,
	flowRunId: string,
	graphSnapshotId: string,
): void {
	const graph = createGraphFixtureBuilder()
		.start("start")
		.aiNode("producer_exact", {
			initial_prompt: "Produce text",
			context_mode: "fresh",
		})
		.aiNode("producer_artifact", {
			initial_prompt: "Produce Artifact",
			context_mode: "fresh",
		})
		.aiNode("producer", {
			initial_prompt: "Produce output",
			context_mode: "fresh",
		})
		.aiNode("foreign_producer", {
			initial_prompt: "Produce foreign output",
			context_mode: "fresh",
		})
		.aiNode("producer_failure", {
			initial_prompt: "Fail atomically",
			context_mode: "fresh",
		})
		.aiNode("artifact_owner", {
			initial_prompt: "Own Artifact publication",
			context_mode: "fresh",
		})
		.outputNode("output")
		.end("end")
		.edge("e_start_exact", "start", "producer_exact")
		.edge("e_exact_artifact", "producer_exact", "producer_artifact")
		.edge("e_artifact_producer", "producer_artifact", "producer")
		.edge("e_producer_foreign", "producer", "foreign_producer")
		.edge("e_foreign_failure", "foreign_producer", "producer_failure")
		.edge("e_failure_output", "producer_failure", "output")
		.edge("e_output_end", "output", "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: `graph_node_result${suffix}`,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(graphPayloadFixture(graph), {
			name: `NodeResult ownership${suffix}`,
		}),
		created_at: "2026-08-17T00:00:00.000Z",
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: "2026-08-17T00:00:01.000Z",
	});
	markFlowRunRunning(db, flowRunId, "2026-08-17T00:00:01.500Z");
}

function startFixtureNode(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	flowRunId: string,
	graphNodeId: string,
	ordinal: string,
): string {
	const nodeRunId = `node_run_ownership_${graphNodeId}_${ordinal}`;
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: `2026-08-17T00:00:0${ordinal}.000Z`,
	});
	startNodeRun(db, nodeRunId, `2026-08-17T00:00:0${ordinal}.500Z`);
	return nodeRunId;
}
