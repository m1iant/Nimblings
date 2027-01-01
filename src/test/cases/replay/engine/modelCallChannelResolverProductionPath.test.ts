import "./modelCallChannelResolverProductionPathExecution.cases";

import { describe, expect, it } from "vitest";
import { listActiveFlowRunsSync } from "../../../../storage";
import * as resolverApi from "../../../tooling/replay/engine/modelCallChannelResolver";
import { revalidateHistoricalModelCallChannel } from "../../../tooling/replay/engine/modelCallChannelResolver";
import {
	productionSpawnIds,
	productionTerminalSourceIds,
	withGraphOwnerBindingFixture,
	withProductionTerminalSourceFixture,
} from "../../../support/replay/engine/modelCallChannelResolverProductionFixture";
import {
	expectCode,
	legacyTeammateDefinition,
	REAL_INVOCATION_SPAWNS,
	resolve,
	revalidateTerminalSourceCall,
	singleTeammateRegistry,
	startRealInvocationSpawn,
	withProductionResolverFixture,
} from "../../../support/replay/engine/modelCallChannelResolverProductionPathHarness.support";
import {
	ModelCallCoordinateSourceAuthorityError,
	readAgentSpawnByParentToolCall,
} from "../../../tooling/replay/engine/modelCallCoordinateSourceAuthority";
import { testTime } from "../../../support/common/testTime";

function expectMissingAgentSpawn(read: () => unknown): void {
	let failure: unknown;
	try {
		read();
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(ModelCallCoordinateSourceAuthorityError);
	expect(failure).toMatchObject({ reason: "missing" });
}

describe("REPLAY-002 production ModelCall/channel authority", () => {
	it("resolves the Captain and active direct Graph AINode from current owners", async () => {
		await withProductionResolverFixture((fixture) => {
			expect(resolve(fixture, fixture.captainCall)).toMatchObject({
				channel_id: "captain",
				channel_kind: "captain",
				actor_id: "actor_captain",
				turn_ordinal: 1,
				call_ordinal: 1,
			});
			expect(fixture.db.sqlite.prepare(
				"SELECT actor_kind, parent_actor_id, teammate_id FROM actors WHERE actor_id=?",
			).get("actor_graph_host")).toEqual({
				actor_kind: "ordinary", parent_actor_id: "actor_captain", teammate_id: null,
			});
			expect(resolve(fixture, fixture.parentCall)).toMatchObject({
				channel_id: "spawn-parent",
				channel_kind: "graph_ai_node",
				actor_id: "actor_graph_host",
				graph: {
					flow_run_id: "flow_run_parent",
					graph_version_id: "graph_version_parent",
					graph_node_id: "parent_worker_1",
				},
			});
			expect(listActiveFlowRunsSync(fixture.db)).toEqual([
				expect.objectContaining({
					flow_run_id: "flow_run_parent",
					graph_version_id: "graph_version_parent",
				}),
			]);
		});
	});

	it("resolves a default Graph AINode through the closed no-Actor discriminator and creates no spawn", async () => {
		await withGraphOwnerBindingFixture({}, async (fixture) => {
			const resolved = resolverApi.resolveModelCallChannel({
				scenario_input: fixture.scenarioInput,
				request: fixture.call.request,
				call_context: fixture.call.callContext,
				db: fixture.db,
			});
			expect(resolved).toMatchObject({
				channel_id: "graph-owner-binding",
				channel_kind: "graph_ai_node",
				actor_id: null,
				actor_discriminator: "actor_default_ai_node",
			});
			expect(
				fixture.db.sqlite
					.prepare(
						"SELECT count(*) AS count FROM tool_invocations WHERE tool_id='tool:agent.spawn'",
					)
					.get(),
			).toEqual({ count: 0 });
		});
	});

	it("rejects every default-or-Teammate Graph owner binding contradiction", async () => {
		for (const input of [
			{ graphTeammateId: "resolver-host" as const },
			{ runtimeTeammateId: "resolver-host" as const },
			{
				graphTeammateId: "resolver-host" as const,
				runtimeTeammateId: "reviewer" as const,
			},
		]) {
			await withGraphOwnerBindingFixture(input, async (fixture) => {
				expectCode(
					() =>
						resolverApi.resolveModelCallChannel({
							scenario_input: fixture.scenarioInput,
							request: fixture.call.request,
							call_context: fixture.call.callContext,
							db: fixture.db,
						}),
					"TEAMMATE_CAPTURE_MISMATCH",
				);
			});
		}
	});

	it("resolves Teammate Graph and explicit Teammate spawn through their current Teammate ids", async () => {
		await withProductionResolverFixture(async (fixture) => {
			const graphCall = await fixture.startTeammateGraphCall();
			expect(resolve(fixture, graphCall)).toMatchObject({
				channel_id: "teammate-graph",
				channel_kind: "graph_ai_node",
				actor_id: productionSpawnIds.reviewerOrigin.actorId,
				conversation_id: productionSpawnIds.reviewerOrigin.conversationId,
				turn_id: "turn_graph_teammate",
				turn_ordinal: 1,
				graph: {
					graph_version_id: "graph_version_teammate",
					graph_node_id: "teammate_worker_1",
				},
			});
			expect(graphCall.request.provenance.actor_id).toBe(
				fixture.reviewerOriginCall.request.provenance.actor_id,
			);
			expect(graphCall.request.provenance.conversation_id).toBe(
				fixture.reviewerOriginCall.request.provenance.conversation_id,
			);
			expect(
				fixture.db.sqlite.prepare(
					`SELECT turn_ordinal, node_run_id FROM turns WHERE turn_id=?`,
				).get("turn_graph_teammate"),
			).toEqual({ turn_ordinal: 3, node_run_id: "node_run_teammate" });
			expect(listActiveFlowRunsSync(fixture.db)).toEqual([
				expect.objectContaining({ flow_run_id: "flow_run_teammate" }),
			]);
		});

		await withProductionResolverFixture(async (fixture) => {
			const definition = legacyTeammateDefinition(
				fixture.db.session.project_root,
			);
			const started = await startRealInvocationSpawn(fixture, {
				identity: REAL_INVOCATION_SPAWNS.legacyTeammate,
				policyModelCallId:
					REAL_INVOCATION_SPAWNS.legacyTeammate.parentModelCallId,
				toolInput: {
					prompt: "Execute the current Teammate production spawn.",
					target: { kind: "teammate", teammate_id: definition.id },
				},
				actorKey: "legacy-teammate",
				expectedTeammateId: definition.id,
				teammateRegistry: singleTeammateRegistry(definition),
				childModelId: definition.model,
			});
			expect(resolve(fixture, started.childCall, started.scenarioInput)).toMatchObject({
				channel_id: REAL_INVOCATION_SPAWNS.legacyTeammate.channelId,
				actor_id: REAL_INVOCATION_SPAWNS.legacyTeammate.actorId,
				spawn: {
					teammate_id: definition.id,
					child_actor_id: REAL_INVOCATION_SPAWNS.legacyTeammate.actorId,
					child_turn_id: REAL_INVOCATION_SPAWNS.legacyTeammate.turnId,
				},
			});
		}, { alsoBoundTeammates: (projectRoot) => [legacyTeammateDefinition(projectRoot)] });
	});

	it("selects each sibling by exact parent ModelCall and tool-call lineage", async () => {
		await withProductionResolverFixture((fixture) => {
			for (const identity of [
				productionSpawnIds.childA,
				productionSpawnIds.childB,
			] as const) {
				expect(
					readAgentSpawnByParentToolCall(
						fixture.db,
						fixture.parentCall.callContext.model_call_id,
						identity.toolCallId,
					),
				).toMatchObject({
					agent_spawn_id: identity.toolInvocationId,
					child_turn_id: identity.turnId,
					child_actor_id: identity.actorId,
					parent_model_call_id: fixture.parentCall.callContext.model_call_id,
					spawn_tool_call_id: identity.toolCallId,
				});
			}
			expectMissingAgentSpawn(() =>
				readAgentSpawnByParentToolCall(
					fixture.db,
					fixture.parentCall.callContext.model_call_id,
					"spawn-child-unknown",
				),
			);
			expectMissingAgentSpawn(() =>
				readAgentSpawnByParentToolCall(
					fixture.db,
					fixture.captainCall.callContext.model_call_id,
					productionSpawnIds.childA.toolCallId,
				),
			);
		});
	});

	it("starts a same-Teammate Actor round only after the prior child Turn and spawn Tool are terminal", async () => {
		await withProductionResolverFixture(async (fixture) => {
			const original = resolve(fixture, fixture.reviewerOriginCall);
			const laterCall = await fixture.startReviewerReuse("completed");
			const prior = fixture.db.sqlite
				.prepare(`
					SELECT child.status, child.execution_teammate_id,
					       operation.operation_status, operation.outcome,
					       terminal.event_seq AS terminal_event_seq
					FROM turns child
					JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id
					JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
					JOIN events terminal ON terminal.operation_id=spawn.agent_spawn_id
					 AND terminal.event_type='operation.terminal'
					WHERE child.turn_id=?
				`)
				.get(productionSpawnIds.reviewerOrigin.turnId) as {
				status: string;
				execution_teammate_id: string;
				operation_status: string;
				outcome: string;
				terminal_event_seq: number;
			};
			const later = fixture.db.sqlite
				.prepare(
					"SELECT status, execution_teammate_id, ready_event_seq FROM turns WHERE turn_id=?",
				)
				.get(productionSpawnIds.reviewerReuse.turnId) as {
				status: string;
				execution_teammate_id: string;
				ready_event_seq: number;
			};
			expect(prior).toMatchObject({
				status: "completed",
				execution_teammate_id: "reviewer",
				operation_status: "finished",
				outcome: "success",
			});
			expect(later).toMatchObject({
				status: "running",
				execution_teammate_id: "reviewer",
			});
			expect(prior.terminal_event_seq).toBeLessThan(later.ready_event_seq);
			expect(resolve(fixture, laterCall)).toMatchObject({
				channel_id: "reviewer-reuse",
				actor_id: original.actor_id,
				turn_id: productionSpawnIds.reviewerReuse.turnId,
			});
			expect(
				revalidateHistoricalModelCallChannel({
					scenario_input: fixture.scenarioInput,
					model_call_id: fixture.reviewerOriginCall.callContext.model_call_id,
					operation_id: fixture.reviewerOriginCall.callContext.operation_id,
					expected_resolution: original,
					db: fixture.db,
				}),
			).toEqual(original);
		});
	});

	it("keeps one exact authoring missing response while preserving the completed sibling route", async () => {
		await withProductionResolverFixture(async (fixture) => {
			const result = await fixture.startReviewerFailedModelHandoffAndReuse();
			const missing = result.ledgerRows.routes.filter(
				(route) => route.failure_code === "RESPONSE_MISSING",
			);
			expect(result.revalidatedResolution).toEqual(result.completedResolution);
			expect(missing).toEqual([
				expect.objectContaining({
					model_call_id: result.failedCall.callContext.model_call_id,
					channel_id: "reviewer-origin",
					route_status: "missing",
					terminal_status: "pending",
					turn_ordinal: 1,
					call_ordinal: 2,
				}),
			]);
			expect(resolve(fixture, result.reuseCall)).toMatchObject({
				channel_id: "reviewer-reuse",
				actor_id: productionSpawnIds.reviewerOrigin.actorId,
			});
		});
	}, testTime(10_000));

	it("reconstructs terminal sources from the parent response and both normal child rounds", async () => {
		await withProductionTerminalSourceFixture((fixture) => {
			for (const [call, expected] of [
				[
					fixture.parentInitialCall,
					{ channel_id: "terminal-parent", turn_ordinal: 1, call_ordinal: 1 },
				],
				[
					fixture.mainFirstCall,
					{ channel_id: "terminal-main", turn_ordinal: 1, call_ordinal: 1 },
				],
				[
					fixture.mainFinalCall,
					{ channel_id: "terminal-main", turn_ordinal: 1, call_ordinal: 2 },
				],
				[
					fixture.siblingFinalCall,
					{ channel_id: "terminal-sibling", turn_ordinal: 1, call_ordinal: 1 },
				],
			] as const) {
				expect(revalidateTerminalSourceCall(fixture, call, expected)).toMatchObject(
					expected,
				);
			}
			for (const tool of [
				fixture.mainTerminalTool,
				fixture.siblingTerminalTool,
			] as const) {
				expect(tool).toMatchObject({
					source_model_call_id:
						fixture.parentInitialCall.callContext.model_call_id,
					tool_id: "tool:agent.spawn",
					operation_status: "finished",
					outcome: "success",
				});
			}
			const children = fixture.db.sqlite
				.prepare(`
					SELECT child.status, tool.result_item_id,
					       operation.operation_status, operation.outcome
					FROM tool_invocations tool
					JOIN agent_spawns spawn ON spawn.agent_spawn_id=tool.tool_invocation_id
					JOIN turns child ON child.turn_id=spawn.child_turn_id
					JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
					WHERE tool.source_model_call_id=? ORDER BY spawn.child_turn_id
				`)
				.all(fixture.parentInitialCall.callContext.model_call_id);
			expect(children).toEqual([
				expect.objectContaining({
					status: "completed",
					operation_status: "finished",
					outcome: "success",
				}),
				expect.objectContaining({
					status: "completed",
					operation_status: "finished",
					outcome: "success",
				}),
			]);
		});
	});

	it("classifies a reachable but undeclared spawn differently in authoring and strict input", async () => {
		await withProductionResolverFixture((fixture) => {
			expectCode(
				() =>
					resolve(
						fixture,
						fixture.childACall,
						fixture.undeclaredAuthoringInput,
					),
				"CHANNEL_UNDECLARED",
			);
			expectCode(
				() =>
					resolve(
						fixture,
						fixture.childACall,
						fixture.undeclaredStrictInput,
					),
				"UNDECLARED_STRICT_CHANNEL",
			);
		});
	});
});
