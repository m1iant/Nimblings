import { afterEach, describe, expect, it } from "vitest";

import { createAINodeExecutionServices } from "../../../../../execution";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createGraphWithSnapshot, ensureCaptainActorConversation, isGraphAINodeActorConversationInTx } from "../../../../../storage";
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

describe("normalized AINode sibling Agent-spawn admission", () => {
	it("gives a default AINode its own Actor and admits two child Agents", async () => {
		const db = await freshDb("phase2d_default_ai_node_spawn_rejection");
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", title: "Captain", created_at: at(0) });
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("parent", {
				context_mode: "fresh",
				initial_prompt: "DEFAULT-AINODE-SPAWN-REJECTION",
			})
			.end("end")
			.edge("edge_start_parent", "start", "parent")
			.edge("edge_parent_end", "parent", "end")
			.build();
		const parent = graph.nodes.find((node) => node.graph_node_id === "parent");
		if (!parent) throw new Error("Parent fixture is missing.");
		parent.ability_request = {
			id: "policy_default_ainode_spawn_rejection",
			profile: "custom",
			tools: {
				toolIds: { allow: ["tool:agent.spawn", "tool:ai_node.complete"] },
			},
		};
		createGraphWithSnapshot(db, {
			graph_id: "graph_default_ainode_spawn_rejection",
			graph_snapshot_id: "snapshot_default_ainode_spawn_rejection",
			graph_json: graphSnapshotDocument(graph),
		});
		const adapter = new FakeProviderAdapter({
			scripts: [
				{ script_id: "parent_after_children", match: { contains_text: "Child B done." }, events: [{ kind: "tool_call_completed", tool_call: { tool_call_id: "default_parent_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "Both children finished." } } }] },
				{ script_id: "child_a", match: { contains_text: "Child A task" }, events: [{ kind: "text_delta", text: "Child A done." }] },
				{ script_id: "child_b", match: { contains_text: "Child B task" }, events: [{ kind: "text_delta", text: "Child B done." }] },
				{
					script_id: "attempt_two_spawns",
					match: { contains_text: "DEFAULT-AINODE-SPAWN-REJECTION" },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "default_spawn_a",
								tool_id: "tool:agent.spawn",
								arguments_json: { prompt: "Child A task", target: { kind: "new" } },
							},
						},
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "default_spawn_b",
								tool_id: "tool:agent.spawn",
								arguments_json: { prompt: "Child B task", target: { kind: "new" } },
							},
						},
					],
				},
			],
		});
		const clock = createDeterministicClock({ now: at(805), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource(
				"phase2d-default-ainode-spawn-rejection",
			),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "multi-spawn" },
			adapter,
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_default_ainode_spawn_rejection",
			graphVersionId: "snapshot_default_ainode_spawn_rejection",
			clientCommandId: "client_default_ainode_spawn_rejection",
			requestedBy: { actorId: "actor_captain" },
		});
		const result = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(result.result).toMatchObject({ kind: "terminal", status: "succeeded" });
		expect(count(db, "agent_spawns")).toBe(2);
		expect(count(db, "tool_invocations")).toBe(3);
		const actorParent = one<{ actor_id: string; actor_kind: string; parent_actor_id: string }>(db, `SELECT actor.actor_id, actor.actor_kind, actor.parent_actor_id FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE turn_row.node_run_id IS NOT NULL LIMIT 1`);
		expect(actorParent.actor_kind).toBe("ordinary");
		expect(actorParent.actor_id).not.toBe("actor_captain");
		expect(actorParent.parent_actor_id).toBe("actor_captain");
		const aiNodeConversation = one<{ conversation_id: string }>(db, `SELECT conversation_id FROM turns WHERE actor_id=? AND node_run_id IS NOT NULL LIMIT 1`, actorParent.actor_id);
		expect(db.transaction(tx => isGraphAINodeActorConversationInTx(tx, aiNodeConversation.conversation_id))).toBe(true);
		const childConversation = one<{ conversation_id: string }>(db, `SELECT conversation.conversation_id FROM agent_spawns spawn JOIN turns child_turn ON child_turn.turn_id=spawn.child_turn_id JOIN conversations conversation ON conversation.owner_actor_id=child_turn.actor_id LIMIT 1`);
		expect(db.transaction(tx => isGraphAINodeActorConversationInTx(tx, childConversation.conversation_id))).toBe(false);
		expect(db.sqlite.prepare(`SELECT child.parent_actor_id FROM agent_spawns spawn JOIN turns child_turn ON child_turn.turn_id=spawn.child_turn_id JOIN actors child ON child.actor_id=child_turn.actor_id`).all()).toEqual([{ parent_actor_id: actorParent.actor_id }, { parent_actor_id: actorParent.actor_id }]);
		assertIntegrity(db);
	});

	it("returns invalid sibling policy arguments to the same Turn before admitting a corrected batch", async () => {
		const db = await freshDb("phase2d_multi_spawn_policy_correction");
		const graph = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "reviewer" }] },
		})
			.start("start")
			.aiNode("parent", {
				context_mode: "fresh",
				initial_prompt: "REPAIR-SPAWN-BATCH",
				teammate_ref: { teammateId: "reviewer" },
			})
			.end("end")
			.edge("edge_start_parent", "start", "parent")
			.edge("edge_parent_end", "parent", "end")
			.build();
		const parent = graph.nodes.find((node) => node.graph_node_id === "parent");
		if (!parent) throw new Error("Parent fixture is missing.");
		parent.ability_request = {
			id: "policy_spawn_correction_parent",
			profile: "custom",
			tools: {
				toolIds: { allow: ["tool:agent.spawn", "tool:ai_node.complete"] },
			},
		};
		createGraphWithSnapshot(db, {
			graph_id: "graph_spawn_policy_correction",
			graph_snapshot_id: "snapshot_spawn_policy_correction",
			graph_json: graphSnapshotDocument(graph),
		});
		const spawn = (id: string, prompt: string, invalid: boolean) => ({
			kind: "tool_call_completed" as const,
			tool_call: {
				tool_call_id: id,
				tool_id: "tool:agent.spawn",
				arguments_json: {
					prompt,
					target: { kind: "new" },
					...(invalid
						? {
								requested_ability_policy: {
									id: `policy_${id}`,
									files: {
										read: { allow: ["**"] },
										write: { deny: ["**"] },
										delete: { deny: ["**"] },
									},
								},
							}
						: {}),
				},
			},
		});
		const requestTexts: string[] = [];
		class RecordingAdapter extends FakeProviderAdapter {
			override async *stream(
				input: Parameters<FakeProviderAdapter["stream"]>[0],
			) {
				requestTexts.push(
					input.request.input.map((item) => item.text).join("\n"),
				);
				yield* super.stream(input);
			}
		}
		const adapter = new RecordingAdapter({
			scripts: [
				{
					script_id: "complete_after_correction",
					match: { contains_text: "Corrected child B finished." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "complete_corrected_parent",
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Both corrected children finished.",
								},
							},
						},
					],
				},
				{
					script_id: "child_a",
					match: { contains_text: "Corrected child A task" },
					events: [{ kind: "text_delta", text: "Corrected child A finished." }],
				},
				{
					script_id: "child_b",
					match: { contains_text: "Corrected child B task" },
					events: [{ kind: "text_delta", text: "Corrected child B finished." }],
				},
				{
					script_id: "correct_policy",
					match: { contains_text: "requested_ability_policy is invalid" },
					events: [
						spawn("corrected_a", "Corrected child A task", false),
						spawn("corrected_b", "Corrected child B task", false),
					],
				},
				{
					script_id: "invalid_policy",
					match: { contains_text: "REPAIR-SPAWN-BATCH" },
					events: [
						spawn("invalid_a", "Invalid child A task", true),
						spawn("invalid_b", "Invalid child B task", true),
					],
				},
			],
		});
		const clock = createDeterministicClock({ now: at(810), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-multi-spawn-policy-correction"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "multi-spawn" },
			adapter,
			teammateRegistry: teammateRegistryFor(
				teammateDefinition("reviewer", "CORRECT-SPAWN-TEAMMATE-PROMPT"),
			),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_spawn_policy_correction",
			graphVersionId: "snapshot_spawn_policy_correction",
			clientCommandId: "client_spawn_policy_correction",
			requestedBy: { actorId: "actor_captain" },
		});
		const result = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(result.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(requestTexts[1]).toContain(
			"$.requested_ability_policy.files.read.allow[0]",
		);
		expect(requestTexts[1]).toContain(
			"$.requested_ability_policy.files.write.deny[0]",
		);
		expect(requestTexts[1]).toContain(
			"$.requested_ability_policy.files.delete.deny[0]",
		);
		expect(requestTexts[1]).toContain('Use allow: "*" for all files');
		expect(count(db, "agent_spawns")).toBe(2);
		expect(
			db.sqlite
				.prepare(`SELECT operation.outcome FROM tool_invocations tool
			JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			WHERE tool.tool_id='tool:agent.spawn' ORDER BY operation.started_at, tool.tool_invocation_id`)
				.all(),
		).toEqual([
			{ outcome: "invalid" },
			{ outcome: "invalid" },
			{ outcome: "success" },
			{ outcome: "success" },
		]);
		assertIntegrity(db);
	});

	it("atomically admits, drains, and joins two distinct Teammate-AINode siblings", async () => {
		const db = await freshDb("phase2d_multi_spawn_atomic_join");
		const graph = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "reviewer" }] },
		})
			.start("start")
			.aiNode("teammate_parent", {
				context_mode: "fresh",
				initial_prompt: "SPAWN-TWO-SIBLINGS",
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
			id: "policy_multi_spawn_parent",
			profile: "custom",
			tools: {
				toolIds: {
					allow: ["tool:agent.spawn", "tool:ai_node.complete"],
				},
			},
		};
		createGraphWithSnapshot(db, {
			graph_id: "graph_phase2d_multi_spawn",
			graph_snapshot_id: "snapshot_phase2d_multi_spawn",
			graph_json: graphSnapshotDocument(graph),
		});

		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "complete_after_both_siblings",
					match: { contains_text: "Sibling B reviewed the work." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_complete_parent_after_siblings",
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Parent joined both sibling results.",
								},
							},
						},
					],
				},
				{
					script_id: "complete_sibling_a",
					match: { contains_text: "Implement sibling A." },
					events: [
						{ kind: "text_delta", text: "Sibling A implemented the work." },
					],
				},
				{
					script_id: "complete_sibling_b",
					match: { contains_text: "Review as sibling B." },
					events: [
						{ kind: "text_delta", text: "Sibling B reviewed the work." },
					],
				},
				{
					script_id: "two_sibling_spawns",
					match: { contains_text: "SPAWN-TWO-SIBLINGS" },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_spawn_sibling_a",
								tool_id: "tool:agent.spawn",
								arguments_json: {
									prompt: "Implement sibling A.",
									target: { kind: "new" },
								},
							},
						},
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_spawn_sibling_b",
								tool_id: "tool:agent.spawn",
								arguments_json: {
									prompt: "Review as sibling B.",
									target: { kind: "new" },
								},
							},
						},
					],
				},
			],
		});
		const clock = createDeterministicClock({ now: at(800), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("phase2d-multi-spawn-atomic-join"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "multi-spawn" },
			adapter,
			teammateRegistry: teammateRegistryFor(
				teammateDefinition("reviewer", "MULTI-SPAWN-TEAMMATE-PROMPT"),
			),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_phase2d_multi_spawn",
			graphVersionId: "snapshot_phase2d_multi_spawn",
			clientCommandId: "client_phase2d_multi_spawn",
			requestedBy: { actorId: "actor_captain" },
		});
		const result = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});

		expect(result.result).toMatchObject({
			kind: "terminal",
			status: "succeeded",
		});
		expect(count(db, "model_calls")).toBe(4);
		expect(count(db, "tool_invocations")).toBe(3);
		expect(count(db, "agent_spawns")).toBe(2);
		expect(count(db, "actors")).toBe(3);
		expect(count(db, "turns")).toBe(3);
		expect(
			one<{
				flow_status: string;
				node_status: string;
				turn_status: string;
				result_text: string;
			}>(
				db,
				`SELECT flow.status AS flow_status, node.status AS node_status,
				        turn_row.status AS turn_status, json_extract(result.json_body, '$.text') AS result_text
				 FROM flow_runs flow JOIN node_runs node ON node.flow_run_id=flow.flow_run_id
				 JOIN turns turn_row ON turn_row.node_run_id=node.node_run_id
				 JOIN node_results result ON result.node_run_id=node.node_run_id
				 WHERE flow.flow_run_id=? AND node.graph_node_id='teammate_parent'`,
				started.flowRunId,
			),
		).toMatchObject({
			flow_status: "succeeded",
			node_status: "succeeded",
			turn_status: "completed",
			result_text: "Parent joined both sibling results.",
		});
		expect(
			db.sqlite
				.prepare(
					`SELECT tool.source_model_call_id, operation.operation_status, operation.outcome
					 FROM agent_spawns spawn JOIN tool_invocations tool
					   ON tool.tool_invocation_id=spawn.agent_spawn_id
					 JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
					 ORDER BY tool.tool_invocation_id`,
				)
				.all(),
		).toEqual([
			{
				source_model_call_id: expect.any(String),
				operation_status: "finished",
				outcome: "success",
			},
			{
				source_model_call_id: expect.any(String),
				operation_status: "finished",
				outcome: "success",
			},
		]);
		expect(
			db.sqlite
				.prepare(
					`SELECT COUNT(DISTINCT source_model_call_id) AS total
					 FROM tool_invocations WHERE tool_id='tool:agent.spawn'`,
				)
				.get(),
		).toEqual({ total: 1 });
		expect(
			db.sqlite
				.prepare(
					`SELECT COUNT(*) AS total FROM model_calls call
					 JOIN turns turn_row ON turn_row.turn_id=call.turn_id
					 WHERE turn_row.node_run_id IS NOT NULL`,
				)
				.get(),
		).toEqual({ total: 2 });
		assertIntegrity(db);
	});
});
