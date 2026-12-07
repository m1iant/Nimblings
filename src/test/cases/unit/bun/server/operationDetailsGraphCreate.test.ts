import { describe, expect, it } from "vitest";
import {
	type AppServerContext,
	getOperationDetailRoute,
} from "../../../../../server";
import type { JsonValue } from "../../../../../core";
import {
	completeModelCall,
	createGraphSnapshot,
	createGraphWithSnapshot,
	readLatestEventSeq,
	startModelCall,
	startToolInvocation,
	startTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	completeTestModelToolInvocation,
	createRunningTestTurnOwner,
} from "../../../../support/harnesses/storageHarness";

describe("Graph Create operation input", () => {
	it.each(["success", "failure"] as const)(
		"preserves complete authored JSON for a %s invocation",
		async (outcome) => {
			const db = await openTempSessionDb();
			const owner = createRunningTestTurnOwner(db, "graph_input");
			let nested: JsonValue = {
				payload: [null, false, 0, "deep authored value"],
			};
			for (let depth = 0; depth < 10; depth += 1) nested = { nested };
			const input: JsonValue = {
				revision: {
					name: "Complete authored candidate",
					execution_profile: {
						rerun: "safe",
						recovery: "resume",
						reason: "Test",
					},
					draft_graph: {
						nodes: [
							{
								id: "authored_node",
								config: {
									prompt: `${"Complete Graph instruction. ".repeat(4_000)}END_OF_PROMPT`,
									nested,
									values: Array.from({ length: 205 }, (_, index) => index),
								},
							},
						],
						edges: [],
					},
				},
			};
			const id = startInvocation(db, owner.turn_id, "original", input);
			const running = await readDetail(db, id);
			expect(running.operation_status).toBe("starting");
			expect(running.graph_create_input).toEqual(input);
			finishInvocation(db, id, outcome);
			const completed = await readDetail(db, id);
			expect(completed.operation_status).toBe("finished");
			expect(completed.outcome).toBe(outcome);
			expect(JSON.parse(JSON.stringify(completed.graph_create_input))).toEqual(
				input,
			);
			// The dedicated field bypasses the generic value's depth/length bounds.
			expect(completed.input_value_omitted).toBe(true);
			expect(completed.input_value).not.toEqual(input);
			if (outcome === "failure") {
				expect(completed.error).toMatchObject({ code: "graph_compile_failed" });
			}
		},
	);

	it("keeps the exact historical input after another call and a newer selected Graph snapshot", async () => {
		let db = await openTempSessionDb();
		const owner = createRunningTestTurnOwner(db, "graph_history");
		const graph = createGraphFixtureBuilder()
			.start("start")
			.end("end")
			.edge("start_end", "start", "end")
			.build();
		const original: JsonValue = {
			revision: {
				name: "Original authored Graph",
				draft_graph: graph as unknown as JsonValue,
			},
		};
		const originalId = startInvocation(db, owner.turn_id, "original", original);
		const runningBoundary = await readLatestEventSeq(db);
		finishInvocation(db, originalId, "success");
		createGraphWithSnapshot(db, {
			graph_id: "graph_detail_input",
			graph_snapshot_id: "snapshot_detail_original",
			graph_json: graphSnapshotDocument(graph, {
				name: "Original authored Graph",
			}),
		});
		const completedBoundary = await readLatestEventSeq(db);
		startTurn(db, owner.turn_id);
		const later: JsonValue = {
			revision: { name: "Later call must remain separate" },
		};
		const laterId = startInvocation(db, owner.turn_id, "later", later);
		finishInvocation(db, laterId, "failure");
		createGraphSnapshot(db, {
			graph_id: "graph_detail_input",
			graph_snapshot_id: "snapshot_detail_newer",
			graph_json: graphSnapshotDocument(graph, {
				name: "New selected Graph revision",
			}),
			select: true,
		});
		// Reopening also proves this comes from durable call input, not a live object.
		db = await reopenTempSessionDb(db);
		for (const snapshotEventSeq of [
			undefined,
			runningBoundary,
			completedBoundary,
		]) {
			const detail = await readDetail(db, originalId, snapshotEventSeq);
			expect(detail.graph_create_input).toEqual(original);
			expect(detail.operation_status).toBe(
				snapshotEventSeq === runningBoundary ? "starting" : "finished",
			);
		}
		expect((await readDetail(db, laterId)).graph_create_input).toEqual(later);
	});

	it.each(["tool:graph.update", "tool:custom.lookup"])(
		"retains ordinary input materialization for %s",
		async (toolId) => {
			const db = await openTempSessionDb();
			const owner = createRunningTestTurnOwner(db, "other_input");
			const input: JsonValue = {
				secret: "other-tool-private-value",
				text: "x".repeat(70_000),
			};
			const id = startInvocation(db, owner.turn_id, "other", input, toolId);
			const detail = await readDetail(db, id);
			expect(detail.graph_create_input).toBeUndefined();
			expect(detail.input_value_omitted).toBe(true);
			expect(JSON.stringify(detail)).toContain("other-tool-private-value");
			expect(JSON.stringify(detail)).not.toContain("graph_create_input");
		},
	);
});

function startInvocation(
	db: SessionDbHandle,
	turnId: string,
	suffix: string,
	input: JsonValue,
	toolId = "tool:graph.create",
): string {
	const modelCallId = `model_call_graph_detail_${suffix}`;
	const invocationId = `tool_invocation_graph_detail_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turnId,
		provider_id: "fixture",
		model_id: "deterministic",
	});
	const response = completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: `call_graph_detail_${suffix}`,
					tool_id: toolId,
					arguments_json: input,
				},
			},
		],
	});
	startToolInvocation(db, {
		tool_invocation_id: invocationId,
		tool_id: toolId,
		source: {
			model_call_id: modelCallId,
			tool_call_item_id: response.item_ids[0] as string,
		},
	});
	return invocationId;
}

function finishInvocation(
	db: SessionDbHandle,
	id: string,
	outcome: "success" | "failure",
): void {
	completeTestModelToolInvocation(db, {
		tool_invocation_id: id,
		outcome,
		tool_result: {
			ok: outcome === "success",
			summary:
				outcome === "success"
					? "Graph created"
					: "Candidate failed compilation",
			error:
				outcome === "failure"
					? {
							code: "graph_compile_failed",
							message: "Candidate has an invalid node configuration.",
							retryable: false,
						}
					: undefined,
		},
	});
}

async function readDetail(
	db: SessionDbHandle,
	operationId: string,
	snapshotEventSeq?: number,
) {
	const response = await getOperationDetailRoute(
		{ db, sessionId: db.session.session_id } as AppServerContext,
		{
			sessionId: db.session.session_id,
			operationId,
			snapshotEventSeq,
		},
	);
	expect(response.http_status).toBe(200);
	if (response.body.status !== "ok" || response.body.view.kind !== "tool") {
		throw new Error(`Missing tool detail: ${JSON.stringify(response.body)}`);
	}
	return response.body.view;
}
