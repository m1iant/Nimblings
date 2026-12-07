import { afterEach, describe, expect, it } from "vitest";

import { createAINodeExecutionServices } from "../../../../../execution";
import {
	type AdapterStreamInput,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createGraphWithSnapshot } from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	assertIntegrity,
	at,
	teammateDefinition,
	teammateRegistryFor,
	cleanupFlowRuntimeFixtures,
	count,
	freshDb,
	one,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";

afterEach(cleanupFlowRuntimeFixtures);

class CapturingFakeProviderAdapter extends FakeProviderAdapter {
	readonly requests: AdapterStreamInput["request"][] = [];

	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield* super.stream(input);
	}
}

class BlockingSiblingAdapter extends CapturingFakeProviderAdapter {
	private releaseBlockedSibling!: () => void;
	private readonly blockedSiblingGate = new Promise<void>((resolve) => {
		this.releaseBlockedSibling = resolve;
	});
	private markBlockedSiblingStarted!: () => void;
	readonly blockedSiblingStarted = new Promise<void>((resolve) => {
		this.markBlockedSiblingStarted = resolve;
	});

	releaseSibling(): void {
		this.releaseBlockedSibling();
	}

	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		if (
			!renderRequest(input.request).includes("Hold sibling B until released.")
		) {
			yield* super.stream(input);
			return;
		}
		this.requests.push(input.request);
		this.markBlockedSiblingStarted();
		await this.blockedSiblingGate;
		yield { kind: "text_delta", text: "Sibling B finished after release." };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				assistant_text: "Sibling B finished after release.",
				stop_reason: "stop",
			},
		};
	}
}

describe("Flow AINode result handoff resume", () => {
	it("keeps waiting_agent blocked until an accepted child result_handoff resumes the same parent Turn", async () => {
		const db = await freshDb("phase2d_exact_parent_handoff_resume");
		createTeammateParentGraph(db, {
			graphId: "graph_exact_parent_handoff",
			snapshotId: "snapshot_exact_parent_handoff",
			prompt: "SPAWN-ONE-EXACT-CHILD",
		});
		const adapter = new CapturingFakeProviderAdapter({
			scripts: [
				{
					script_id: "parent_complete_from_exact_handoff",
					match: { contains_text: "Exact child implementation is ready." },
					events: [
						completeCall(
							"call_complete_exact_parent",
							"Parent finished from exact child result.",
						),
					],
				},
				{
					script_id: "exact_child_result",
					match: { contains_text: "Implement exact child slice." },
					events: [
						{
							kind: "text_delta",
							text: "Exact child implementation is ready.",
						},
					],
				},
				{
					script_id: "spawn_exact_child",
					match: { contains_text: "SPAWN-ONE-EXACT-CHILD" },
					events: [
						spawnCall("call_spawn_exact_child", "Implement exact child slice."),
					],
				},
			],
		});
		const clock = createDeterministicClock({ now: at(900), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-exact-parent-handoff"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "exact-handoff" },
			adapter,
			teammateRegistry: teammateRegistryFor(
				teammateDefinition("reviewer", "EXACT-PARENT-TEAMMATE"),
			),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_exact_parent_handoff",
			graphVersionId: "snapshot_exact_parent_handoff",
			clientCommandId: "command_exact_parent_handoff",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(count(db, "agent_spawns")).toBe(1);
		const lineage = one<{
			parent_model_turn_id: string;
			child_parent_turn_id: string;
		}>(
			db,
			`SELECT parent_call.turn_id AS parent_model_turn_id,
			        child.parent_turn_id AS child_parent_turn_id
			 FROM agent_spawns spawn
			 JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			 JOIN model_calls parent_call ON parent_call.model_call_id=tool.source_model_call_id
			 JOIN turns child ON child.turn_id=spawn.child_turn_id`,
		);
		expect(lineage.child_parent_turn_id).toBe(lineage.parent_model_turn_id);
		const handoff = one<{
			item_kind: string;
			json_body: string;
			parent_turn_id: string;
		}>(
			db,
			`SELECT item.item_kind, item.json_body, child.parent_turn_id
			 FROM agent_spawns spawn
			 JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			 JOIN conversation_items item ON item.item_id=tool.result_item_id
			 JOIN turns child ON child.turn_id=spawn.child_turn_id`,
		);
		expect(handoff.item_kind).toBe("tool_result");
		expect(handoff.json_body).toContain("Exact child implementation is ready.");
		expect(handoff.parent_turn_id).toBe(lineage.parent_model_turn_id);
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM conversation_items WHERE item_kind='result_handoff'",
			).total,
		).toBe(0);
		expect(
			db.sqlite
				.prepare(
					`SELECT call.turn_id FROM model_calls call
					 JOIN turns turn_row ON turn_row.turn_id=call.turn_id
					 WHERE turn_row.node_run_id IS NOT NULL ORDER BY call.call_ordinal`,
				)
				.all(),
		).toEqual([
			{ turn_id: lineage.parent_model_turn_id },
			{ turn_id: lineage.parent_model_turn_id },
		]);
		const resumedRequest = adapter.requests.find((request) =>
			renderRequest(request).includes("Exact child implementation is ready."),
		);
		expect(resumedRequest).toBeDefined();
		expect(
			resumedRequest?.input.filter(
				(item) =>
					item.kind === "tool_result" &&
					item.text.includes("Exact child implementation is ready."),
			),
		).toHaveLength(1);
		expect(
			one<{ json_body: string }>(
				db,
				`SELECT result.json_body FROM node_results result
				 JOIN node_runs node ON node.node_run_id=result.node_run_id
				 WHERE node.flow_run_id=?`,
				started.flowRunId,
			),
		).toEqual({ json_body: JSON.stringify({ text: "Parent finished from exact child result." }) });
		assertIntegrity(db);
	});

	it("does not resume a parent AINode until all sibling result handoff waits are accepted", async () => {
		const db = await freshDb("phase2d_all_sibling_handoff_join");
		createTeammateParentGraph(db, {
			graphId: "graph_all_sibling_handoff",
			snapshotId: "snapshot_all_sibling_handoff",
			prompt: "SPAWN-TWO-CONTROLLED-SIBLINGS",
		});
		const adapter = new BlockingSiblingAdapter({
			scripts: [
				{
					script_id: "parent_complete_after_both_handoffs",
					match: { contains_text: "Sibling B finished after release." },
					events: [
						completeCall(
							"call_complete_all_siblings",
							"Parent joined every sibling handoff.",
						),
					],
				},
				{
					script_id: "fast_sibling_a",
					match: { contains_text: "Finish sibling A immediately." },
					events: [{ kind: "text_delta", text: "Sibling A finished first." }],
				},
				{
					script_id: "spawn_controlled_siblings",
					match: { contains_text: "SPAWN-TWO-CONTROLLED-SIBLINGS" },
					events: [
						spawnCall(
							"call_spawn_controlled_a",
							"Finish sibling A immediately.",
						),
						spawnCall(
							"call_spawn_controlled_b",
							"Hold sibling B until released.",
						),
					],
				},
			],
		});
		const clock = createDeterministicClock({ now: at(1000), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-all-sibling-handoff"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "all-sibling-handoff" },
			adapter,
			teammateRegistry: teammateRegistryFor(
				teammateDefinition("reviewer", "ALL-SIBLING-TEAMMATE"),
			),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_all_sibling_handoff",
			graphVersionId: "snapshot_all_sibling_handoff",
			clientCommandId: "command_all_sibling_handoff",
			requestedBy: { actorId: "actor_captain" },
		});
		const kick = services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		await adapter.blockedSiblingStarted;
		await waitFor(
			() =>
				one<{ total: number }>(
					db,
					"SELECT COUNT(*) AS total FROM turns WHERE parent_turn_id IS NOT NULL AND status='completed'",
				).total === 1,
		);

		expect(
			one<{ status: string }>(
				db,
				`SELECT turn_row.status FROM turns turn_row
				 JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				 WHERE node.flow_run_id=? AND node.graph_node_id='teammate_parent'`,
				started.flowRunId,
			),
		).toEqual({ status: "waiting_agent" });
		expect(
			db.sqlite
				.prepare(
					"SELECT status FROM turns WHERE parent_turn_id IS NOT NULL ORDER BY status",
				)
				.all(),
		).toEqual([{ status: "completed" }, { status: "running" }]);
		expect(count(db, "agent_spawns")).toBe(2);
		expect(parentModelCallCount(db)).toBe(1);

		adapter.releaseSibling();
		const terminal = await kick;
		expect(terminal.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(parentModelCallCount(db)).toBe(2);
		expect(
			one<{ json_body: string }>(
				db,
				`SELECT result.json_body FROM node_results result
				 JOIN node_runs node ON node.node_run_id=result.node_run_id
				 WHERE node.flow_run_id=?`,
				started.flowRunId,
			),
		).toEqual({ json_body: JSON.stringify({ text: "Parent joined every sibling handoff." }) });
		expect(count(db, "agent_spawns")).toBe(2);
		expect(count(db, "tool_invocations")).toBe(3);
		assertIntegrity(db);
	});
});

function createTeammateParentGraph(
	db: Parameters<typeof createGraphWithSnapshot>[0],
	input: { graphId: string; snapshotId: string; prompt: string },
): void {
	const graph = createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: "reviewer" }] },
	})
		.start("start")
		.aiNode("teammate_parent", {
			context_mode: "fresh",
			initial_prompt: input.prompt,
			teammate_ref: { teammateId: "reviewer" },
		})
		.end("end")
		.edge("edge_start_parent", "start", "teammate_parent")
		.edge("edge_parent_end", "teammate_parent", "end")
		.build();
	const parent = graph.nodes.find(
		(node) => node.graph_node_id === "teammate_parent",
	);
	if (!parent) throw new Error("Teammate parent fixture is missing.");
	parent.ability_request = {
		id: `policy_${input.snapshotId}`,
		profile: "custom",
		tools: {
			toolIds: { allow: ["tool:agent.spawn", "tool:ai_node.complete"] },
		},
	};
	createGraphWithSnapshot(db, {
		graph_id: input.graphId,
		graph_snapshot_id: input.snapshotId,
		graph_json: graphSnapshotDocument(graph),
	});
}

function spawnCall(toolCallId: string, prompt: string) {
	return {
		kind: "tool_call_completed" as const,
		tool_call: {
			tool_call_id: toolCallId,
			tool_id: "tool:agent.spawn",
			arguments_json: {
				prompt,
				target: { kind: "new" },
			},
		},
	};
}

function completeCall(toolCallId: string, handoffText: string) {
	return {
		kind: "tool_call_completed" as const,
		tool_call: {
			tool_call_id: toolCallId,
			tool_id: "tool:ai_node.complete",
			arguments_json: { text: handoffText },
		},
	};
}

function parentModelCallCount(
	db: Parameters<typeof createGraphWithSnapshot>[0],
): number {
	return one<{ total: number }>(
		db,
		`SELECT COUNT(*) AS total FROM model_calls call
		 JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		 WHERE turn_row.node_run_id IS NOT NULL`,
	).total;
}

function renderRequest(request: AdapterStreamInput["request"]): string {
	return request.input.map((item) => item.text).join("\n");
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("Timed out waiting for normalized sibling state.");
}
