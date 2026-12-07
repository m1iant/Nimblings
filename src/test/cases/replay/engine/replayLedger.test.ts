import { admitRuntimeReferences, runtimeReferences } from "../../../tooling/replay/engine/runtimeReferenceManifest";
import { createHash } from "node:crypto";
import { responseEntrySha256, scenarioResponseProvenance } from "../../../tooling/replay/engine/responseProvenance";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";

import { assertJsonSafe } from "../../../../core";
import {
	generateDurableModel,
	type ModelCallPersistence,
	type ModelCallPersistenceEvent,
	type ModelProviderAdapter,
	type ModelRequest,
	type ModelResponse,
} from "../../../../model";
import { createInMemoryModelCallPersistence } from "../../../support/fakes/modelCallPersistenceMemory";
import {
	completeAINodeTurn,
	createAINodeTurn,
	createFlowRun,
	createNodeRun,
	createStorageModelCallPersistence,
	readFlowRunSync,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	type SessionDbHandle,
} from "../../../../storage";
import { terminalizeFlowRun } from "../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import {
	productionSpawnIds,
	withProductionResolverFixture as withProductionResolverFixtureBase,
	type ProductionPersistedModelCall,
	type ProductionResolverFixture,
} from "../../../support/replay/engine/modelCallChannelResolverProductionFixture";
import {
	parseScenarioInputDocuments,
	type LoadedScenarioInput,
	type ScenarioModelResponseEntry,
} from "../../../tooling/replay/engine/scenarioInput";
import {
	createReplayLedgerModelCallPersistence,
	exportReplayLedger,
	initializeReplayLedger,
	openReplayLedger,
	recordReplayCausalLink,
	ReplayLedgerError,
	type ReplayLedger,
	type ReplayLedgerFaults,
	type ReplayTerminalStatus,
} from "../../../tooling/replay/engine/replayLedger";

const RUN_ID = "run_replay_ledger";
const SECOND_FLOW_ID = "flow_run_teammate_second";
const SECOND_NODE_RUN_ID = "node_run_teammate_second";
const SECOND_TURN_ID = "turn_graph_teammate_second";

describe("REPLAY-002 restart-safe replay sidecar ledger", () => {
 it("freezes runtime reference evidence through ledger normalization and same-database reopening", async () => {
  await withFixtureAndLedger(async ({fixture,ledgerPath}) => {
   const scenario=fixture.scenarioInput;
   const response=scenario.model_responses.find(row=>row.response.tool_calls?.length)!;
   const manifest={schema_version:1,scenario_id:scenario.scenario.scenario_id,bindings:[{kind:"process_ref",recorded_value:"captured-old",source:{channel_id:response.channel_id,turn_ordinal:response.turn_ordinal,call_ordinal:response.call_ordinal,tool_call_id:response.response.tool_calls![0]!.tool_call_id},result_path:["structured","process_ref"]}]};
   admitRuntimeReferences(scenario,manifest);
   const ledger=initializeReplayLedger({artifact_path:ledgerPath,run_id:RUN_ID,scenario_input:scenario});
   expect(runtimeReferences(ledger.frozenScenarioInput)).toEqual(manifest);ledger.close();
   admitRuntimeReferences(scenario,{...manifest,bindings:[]});
   const reopened=openReplayLedger({artifact_path:ledgerPath,run_id:RUN_ID,product_db:fixture.db});
   try {expect(runtimeReferences(reopened.frozenScenarioInput)).toEqual(manifest);} finally {reopened.close();}
  });
 });

	it("freezes response provenance through sidecar reopen and lists authored consumption separately", async () => {
		await withFixtureAndLedger(async ({ fixture, root, ledgerPath }) => {
			const original = fixture.scenarioInput;
			const manifest = { schema_version: 1, scenario_id: original.scenario.scenario_id, responses: original.conversation.filter(entry => entry.kind === "model_response").map(entry => ({ entry_id: entry.entry_id, sha256: responseEntrySha256(entry), classification: "authored", reason: "Authored native fixture response." })) };
			const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, description: "Authored native fixture. [response-provenance:src/test/scenario-provenance/example-3-parallel-audit.json]" }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"), "registered", () => manifest);
			const ledger = initializeReplayLedger({ artifact_path: ledgerPath, run_id: RUN_ID, scenario_input: scenario });
			expect(scenarioResponseProvenance(ledger.frozenScenarioInput)).toEqual(manifest);
			ledger.close();
			const reopened = openReplayLedger({ artifact_path: ledgerPath, run_id: RUN_ID, product_db: fixture.db });
			try {
				expect(scenarioResponseProvenance(reopened.frozenScenarioInput)).toEqual(manifest);
				exportReplayLedger({ ledger: reopened, output_directory: root });
				const consumption = JSON.parse(readFileSync(join(root, "recording-consumption.json"), "utf8"));
				expect(consumption.response_provenance.counts.authored).toBe(manifest.responses.length);
				expect(consumption.response_provenance.authored_responses.every((row: { consumption_state: string }) => row.consumption_state === "available")).toBe(true);
			} finally { reopened.close(); }
		});
	});
	it("initializes atomically with frozen normalized snapshots, exact source lines, closed shapes, and enforced constraints", async () => {
		await withFixtureAndLedger(async ({ fixture, root, ledgerPath }) => {
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				modelResponse("child-a-response", "child-a", 1, 1, "child A"),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
				now: () => "2026-07-15T01:00:00.000Z",
			});
			ledger.close();

			const raw = openRawLedger(ledgerPath);
			try {
				expect(
					(raw.query("PRAGMA foreign_keys").get() as { foreign_keys: number })
						.foreign_keys,
				).toBe(1);
				const run = raw
					.query(
						`SELECT scenario_id, input_state, status,
						        scenario_snapshot_json, conversation_snapshot_jsonl
						 FROM replay_runs WHERE run_id = ?`,
					)
					.get(RUN_ID) as Record<string, string>;
				expect(run).toMatchObject({
					scenario_id: "example-3-parallel-audit",
					input_state: "authoring",
					status: "running",
				});
				const frozen = parseScenarioInputDocuments(
					run.scenario_snapshot_json,
					run.conversation_snapshot_jsonl,
				);
				expect(frozen.scenario).toEqual(scenario.scenario);
				expect(frozen.conversation).toEqual(scenario.conversation);

				const responses = raw
					.query(
						`SELECT entry_id, source_line, channel_id, turn_ordinal,
						        call_ordinal, response_json, state
						 FROM replay_response_entries
						 WHERE run_id = ? ORDER BY source_line`,
					)
					.all(RUN_ID) as Array<Record<string, unknown>>;
				expect(responses.map((row) => row.source_line)).toEqual([2, 3, 4, 5]);
				expect(JSON.parse(String(responses[3]!.response_json))).toEqual(
					scenario.conversation[4],
				);
				expect(responses.every((row) => row.state === "available")).toBe(true);

				expectSqlConstraint(() =>
					raw
						.query(
							`INSERT INTO replay_channels (
							   run_id, scenario_id, channel_id, channel_kind, actor_key,
							   graph_node_id, status, created_at
							 ) VALUES (?, ?, ?, 'captain', 'captain', ?, 'declared', ?)`,
						)
						.run(
							RUN_ID,
							"example-3-parallel-audit",
							"illegal-root",
							"graph-node-must-be-null",
							"2026-07-15T01:00:01.000Z",
						),
				);
				expectSqlConstraint(() =>
					raw
						.query(
							`INSERT INTO replay_response_entries (
							   run_id, scenario_id, entry_id, source_line, channel_id,
							   turn_ordinal, call_ordinal, response_json, state
							 ) VALUES (?, ?, ?, 99, ?, 1, 1, '{}', 'available')`,
						)
						.run(
							RUN_ID,
							"example-3-parallel-audit",
							"foreign-channel-response",
							"missing-channel",
						),
				);
				expectSqlConstraint(() =>
					raw
						.query(
							`INSERT INTO replay_response_entries (
							   run_id, scenario_id, entry_id, source_line, channel_id,
							   turn_ordinal, call_ordinal, response_json, state
							 ) VALUES (?, ?, ?, 100, 'captain', 1, 1, '{}', 'available')`,
						)
						.run(RUN_ID, "example-3-parallel-audit", "duplicate-coordinate"),
				);
			} finally {
				raw.close();
			}

			const failedPath = join(root, "failed-initialization.sqlite");
			expect(() =>
				initializeReplayLedger({
					artifact_path: failedPath,
					run_id: "run_initialization_fault",
					scenario_input: scenario,
					faults: {
						after_initialization_response_insert() {
							throw new Error("deterministic initialization fault");
						},
					},
				}),
			).toThrow("deterministic initialization fault");
			const failedRaw = openRawLedger(failedPath);
			try {
				expect(
					(
						failedRaw
							.query("SELECT COUNT(*) AS count FROM replay_runs")
							.get() as {
							count: number;
						}
					).count,
				).toBe(0);
			} finally {
				failedRaw.close();
			}
		});
	});

	it("rejects a direct SQL matched-route insert whose response coordinate is crossed", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			ledger.close();
			const raw = openRawLedger(ledgerPath);
			try {
				expectSqlConstraint(() =>
					raw
						.query(
							`INSERT INTO replay_model_call_routes (
							   run_id, scenario_id, model_call_id, operation_id,
							   request_ref, model_call_created_event_seq,
							   channel_id, channel_kind, turn_ordinal, call_ordinal,
							   response_entry_id, route_source, route_status,
							   terminal_status, actor_id, conversation_id, turn_id,
							   resolution_json, observed_at
							 ) VALUES (?, ?, ?, ?, ?, 1, 'captain', 'captain', 1, 2,
							           'response-captain-1', 'captain', 'matched', 'pending',
							           'actor', 'conversation', 'turn', '{}', ?)`,
						)
						.run(
							RUN_ID,
							"example-3-parallel-audit",
							"model_call_crossed",
							"operation_crossed",
							"content_crossed",
							"2026-07-15T01:01:00.000Z",
						),
				);
			} finally {
				raw.close();
			}
		});
	});

	it("uses two real sidecar connections to race one coordinate and lets exactly one claim win", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			let arrivals = 0;
			let release!: () => void;
			const bothArrived = new Promise<void>((resolve) => {
				release = resolve;
			});
			const barrier = async () => {
				arrivals += 1;
				if (arrivals === 2) release();
				await bothArrived;
			};
			const faults: ReplayLedgerFaults = { before_claim_transaction: barrier };
			const first = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
				faults,
			});
			const second = openReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				product_db: fixture.db,
				faults,
			});
			try {
				const outcomes = await Promise.allSettled([
					claim(first, fixture, fixture.captainCall),
					claim(second, fixture, fixture.captainCall),
				]);
				expect(
					outcomes.filter((outcome) => outcome.status === "fulfilled"),
				).toHaveLength(1);
				const rejected = outcomes.find(
					(outcome): outcome is PromiseRejectedResult =>
						outcome.status === "rejected",
				);
				if (!(rejected?.reason instanceof ReplayLedgerError)) {
					throw new Error("Expected one Replay claim rejection.");
				}
				expect(rejected.reason.code).toBe("RESPONSE_ALREADY_CLAIMED");
			} finally {
				first.close();
				second.close();
			}

			const raw = openRawLedger(ledgerPath);
			try {
				expect(
					(
						raw
							.query(
								"SELECT COUNT(*) AS count FROM replay_response_entries WHERE state = 'claimed'",
							)
							.get() as { count: number }
					).count,
				).toBe(1);
			} finally {
				raw.close();
			}
		});
	});

	it("rebinds frozen export authority only to the exact reopened Session", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			try {
				await claim(ledger, fixture, fixture.captainCall);
				ledger.finalizeModelCall({
					model_call_id: fixture.captainCall.callContext.model_call_id,
					operation_id: fixture.captainCall.callContext.operation_id,
					product_db: fixture.db,
				});
				const reopened = await fixture.reopenDb();
				ledger.bindPostQuiescenceProductDb(reopened);
				expect(ledger.readRowsForExport().routes).toEqual([
					expect.objectContaining({
						model_call_id: fixture.captainCall.callContext.model_call_id,
						route_status: "matched",
						terminal_status: "completed",
					}),
				]);

				const wrongSession = {
					...reopened,
					session: {
						...reopened.session,
						session_id: "different-session",
					},
				} as SessionDbHandle;
				expect(() =>
					ledger.bindPostQuiescenceProductDb(wrongSession),
				).toThrowError(
					expect.objectContaining({
						code: "PRODUCT_MODEL_CALL_INVALID",
					}),
				);
			} finally {
				ledger.close();
			}
		});
	});

	it("claims Graph calls by stable node and carries the same node across sequential FlowRuns", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const firstFlowCall = await fixture.startTeammateGraphCall();
			const scenarioBeforeSecondFlow = withAdditionalResponses(
				fixture.scenarioInput,
				[
					modelResponse(
						"teammate-flow-one-response",
						"teammate-graph",
						1,
						1,
						"first FlowRun",
					),
				],
			);
			const frozenScenario = withAdditionalResponses(scenarioBeforeSecondFlow, [
				modelResponse(
					"teammate-flow-two-call-one-response",
					"teammate-graph",
					2,
					1,
					"second FlowRun call one",
				),
				modelResponse(
					"teammate-flow-two-call-two-response",
					"teammate-graph",
					2,
					2,
					"second FlowRun call two",
				),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: frozenScenario,
			});
			await claim(ledger, fixture, firstFlowCall, frozenScenario);

			await terminalizeFlow(
				fixture.db,
				"flow_run_teammate",
				"2026-07-15T01:10:00.000Z",
			);
			const secondRequest = await appendSecondTeammateGraphTurn(
				fixture.db,
				firstFlowCall.request,
			);
			expect(secondRequest.provenance).toMatchObject({
				actor_id: firstFlowCall.request.provenance.actor_id,
				conversation_id: firstFlowCall.request.provenance.conversation_id,
				turn_id: SECOND_TURN_ID,
				flow_run_id: SECOND_FLOW_ID,
				node_run_id: SECOND_NODE_RUN_ID,
			});
			expect(
				fixture.db.sqlite.prepare(
					`SELECT turn_ordinal FROM turns WHERE turn_id=?`,
				).get(SECOND_TURN_ID),
			).toEqual({ turn_ordinal: 4 });
			const callOne = await persistStartingModelCall(fixture.db, {
				request: secondRequest,
				modelCallId: "model_call_teammate_second_1",
				now: "2026-07-15T01:10:04.000Z",
			});
			await persistProductTerminal(fixture.db, callOne, "completed", {
				now: "2026-07-15T01:10:04.500Z",
			});
			const callTwo = await persistStartingModelCall(fixture.db, {
				request: secondRequest,
				modelCallId: "model_call_teammate_second_2",
				now: "2026-07-15T01:10:05.000Z",
			});
			await persistProductTerminal(fixture.db, callTwo, "completed", {
				now: "2026-07-15T01:10:07.000Z",
			});

			const secondClaim = await claim(ledger, fixture, callTwo, frozenScenario);
			const firstClaim = await claim(ledger, fixture, callOne, frozenScenario);
			expect(secondClaim).toMatchObject({
				channel_id: "teammate-graph",
				turn_ordinal: 2,
				call_ordinal: 2,
			});
			expect(firstClaim).toMatchObject({
				channel_id: "teammate-graph",
				turn_ordinal: 2,
				call_ordinal: 1,
			});
			ledger.close();

			const raw = openRawLedger(ledgerPath);
			try {
				const routes = raw
					.query(
						`SELECT turn_ordinal, call_ordinal, graph_node_id,
						        graph_version_id, flow_run_id, node_run_id
						 FROM replay_model_call_routes
						 WHERE channel_id = 'teammate-graph'
						 ORDER BY turn_ordinal, call_ordinal`,
					)
					.all() as Array<Record<string, unknown>>;
				expect(routes).toEqual([
					expect.objectContaining({
						turn_ordinal: 1,
						call_ordinal: 1,
						graph_node_id: "teammate_worker_1",
						flow_run_id: "flow_run_teammate",
						node_run_id: "node_run_teammate",
					}),
					expect.objectContaining({
						turn_ordinal: 2,
						call_ordinal: 1,
						graph_node_id: "teammate_worker_1",
						flow_run_id: SECOND_FLOW_ID,
						node_run_id: SECOND_NODE_RUN_ID,
					}),
					expect.objectContaining({
						turn_ordinal: 2,
						call_ordinal: 2,
						graph_node_id: "teammate_worker_1",
						flow_run_id: SECOND_FLOW_ID,
						node_run_id: SECOND_NODE_RUN_ID,
					}),
				]);
			} finally {
				raw.close();
			}
		});
	});

	it("keeps sibling child Agents distinct by exact spawn lineage", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				modelResponse("child-b-response", "child-b", 1, 1, "child B"),
				modelResponse("child-a-response", "child-a", 1, 1, "child A"),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			const childB = await claim(ledger, fixture, fixture.childBCall, scenario);
			const childA = await claim(ledger, fixture, fixture.childACall, scenario);
			expect(childB.channel_id).toBe("child-b");
			expect(childA.channel_id).toBe("child-a");
			ledger.close();

			const raw = openRawLedger(ledgerPath);
			try {
				const routes = raw
					.query(
						`SELECT channel_id, spawn_model_tool_call_id,
						        spawn_tool_invocation_id, child_input_item_id,
						        child_actor_id
						 FROM replay_model_call_routes
						 WHERE channel_id IN ('child-a', 'child-b')
						 ORDER BY channel_id`,
					)
					.all();
				expect(routes).toEqual([
					expect.objectContaining({
						channel_id: "child-a",
						spawn_model_tool_call_id: productionSpawnIds.childA.toolCallId,
						spawn_tool_invocation_id:
							productionSpawnIds.childA.toolInvocationId,
						child_input_item_id: productionSpawnIds.childA.spawnInputMessageId,
						child_actor_id: productionSpawnIds.childA.actorId,
					}),
					expect.objectContaining({
						channel_id: "child-b",
						spawn_model_tool_call_id: productionSpawnIds.childB.toolCallId,
						spawn_tool_invocation_id:
							productionSpawnIds.childB.toolInvocationId,
						child_input_item_id: productionSpawnIds.childB.spawnInputMessageId,
						child_actor_id: productionSpawnIds.childB.actorId,
					}),
				]);
			} finally {
				raw.close();
			}
		});
	});

	it.each([
		{
			name: "invisible",
			code: "TOOL_NOT_VISIBLE",
			response: modelResponse("parent-invisible", "spawn-parent", 1, 1, null, [
				{
					tool_call_id: "invisible-call",
					tool_id: "tool:not-visible",
					arguments_json: {},
				},
			]),
		},
		{
			name: "invalid schema",
			code: "TOOL_ARGUMENT_SCHEMA_INVALID",
			response: modelResponse("parent-invalid", "spawn-parent", 1, 2, null, [
				{
					tool_call_id: "invalid-spawn",
					tool_id: "tool:agent.spawn",
					arguments_json: {},
				},
			]),
		},
	] as const)(
		"rejects $name tools before claiming or executing",
		async (testCase) => {
			await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
				let call = fixture.parentCall;
				const parentResponses: ScenarioModelResponseEntry[] = [];
				if (testCase.name === "invalid schema") {
					await fixture.resumeParentAfterInitialChildren();
					const request = cloneRequest(fixture.parentCall.request);
					request.tools = [spawnModelTool()];
					call = await persistStartingModelCall(fixture.db, {
						request,
						modelCallId: "model_call_invalid_tool_schema",
						now: "2026-07-15T01:19:00.000Z",
					});
					parentResponses.push(parentScenarioResponse(fixture));
				}
				parentResponses.push(testCase.response);
				const scenario = graphOnlyScenario(
					fixture.scenarioInput,
					parentResponses,
				);
				const ledger = initializeReplayLedger({
					artifact_path: ledgerPath,
					run_id: `${RUN_ID}_${testCase.name.replaceAll(" ", "_")}`,
					scenario_input: scenario,
				});
				const beforeInvocations = tableCount(fixture.db, "tool_invocations");
				await expectLedgerCode(
					() =>
						ledger.claimResponse({
							scenario_input: scenario,
							request: call.request,
							call_context: call.callContext,
							product_db: fixture.db,
						}),
					testCase.code,
				);
				expect(tableCount(fixture.db, "tool_invocations")).toBe(
					beforeInvocations,
				);
				ledger.close();
				const raw = openRawLedger(ledgerPath);
				try {
					expect(
						(
							raw
								.query(
									"SELECT state FROM replay_response_entries WHERE channel_id = 'spawn-parent'",
								)
								.get() as { state: string }
						).state,
					).toBe("available");
					expect(
						(
							raw.query("SELECT status FROM replay_runs").get() as {
								status: string;
							}
						).status,
					).toBe("failed");
				} finally {
					raw.close();
				}
			});
		},
	);

	it("rejects duplicate visible tools before claiming or executing", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			await fixture.resumeParentAfterInitialChildren();
			const duplicateRequest = cloneRequest(fixture.parentCall.request);
			const spawnTool = spawnModelTool();
			duplicateRequest.tools = [spawnTool, structuredClone(spawnTool)];
			const duplicateCall = await persistStartingModelCall(fixture.db, {
				request: duplicateRequest,
				modelCallId: "model_call_duplicate_visible_tool",
				now: "2026-07-15T01:20:00.000Z",
			});
			const scenario = graphOnlyScenario(fixture.scenarioInput, [
				parentScenarioResponse(fixture),
				modelResponse("parent-duplicate-visible", "spawn-parent", 1, 2, null, [
					{
						tool_call_id: "duplicate-visible-spawn",
						tool_id: "tool:agent.spawn",
						arguments_json: {
							prompt: "duplicate visible tool",
							target: { kind: "new" },
						},
					},
				]),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			await expectLedgerCode(
				() =>
					ledger.claimResponse({
						scenario_input: scenario,
						request: duplicateCall.request,
						call_context: duplicateCall.callContext,
						product_db: fixture.db,
					}),
				"TOOL_VISIBLE_AMBIGUOUS",
			);
			ledger.close();
		});
	});

	it("fails closed for a missing cross-claim response", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			await expectLedgerCode(
				() => claim(ledger, fixture, fixture.childACall),
				"RESPONSE_MISSING",
			);
			ledger.close();
		});
	});

	it("fails closed for an already claimed response", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			const raw = openRawLedger(ledgerPath);
			try {
				raw
					.query(
						`UPDATE replay_response_entries
						 SET state = 'claimed', claimed_at = ?
						 WHERE channel_id = 'captain' AND turn_ordinal = 1 AND call_ordinal = 1`,
					)
					.run("2026-07-15T01:30:00.000Z");
			} finally {
				raw.close();
			}
			await expectLedgerCode(
				() => claim(ledger, fixture, fixture.captainCall),
				"RESPONSE_ALREADY_CLAIMED",
			);
			ledger.close();
		});
	});

	it("fails closed for a terminal response", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			const raw = openRawLedger(ledgerPath);
			try {
				raw
					.query(
						`UPDATE replay_response_entries
							 SET state = 'completed', claimed_at = ?, terminal_at = ?
							 WHERE channel_id = 'captain' AND turn_ordinal = 1 AND call_ordinal = 1`,
					)
					.run("2026-07-15T01:30:59.000Z", "2026-07-15T01:31:00.000Z");
			} finally {
				raw.close();
			}
			await expectLedgerCode(
				() => claim(ledger, fixture, fixture.captainCall),
				"RESPONSE_TERMINAL",
			);
			ledger.close();
		});
	});

	it("fails closed for a duplicate ModelCall claim", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			await claim(ledger, fixture, fixture.captainCall);
			const raw = openRawLedger(ledgerPath);
			try {
				raw
					.query(
						`UPDATE replay_response_entries
						 SET state = 'available', claimed_at = NULL
						 WHERE channel_id = 'captain' AND turn_ordinal = 1 AND call_ordinal = 1`,
					)
					.run();
			} finally {
				raw.close();
			}
			await expectLedgerCode(
				() => claim(ledger, fixture, fixture.captainCall),
				"DUPLICATE_MODEL_CALL",
			);
			ledger.close();
		});
	});

	it("rejects changed input and preserves the frozen response", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			const changed = replaceResponseContent(
				fixture.scenarioInput,
				"response-spawn-parent-1",
				"changed but still normalizedly valid response content",
			);
			await expectLedgerCode(
				() =>
					ledger.claimResponse({
						scenario_input: changed,
						request: fixture.captainCall.request,
						call_context: fixture.captainCall.callContext,
						product_db: fixture.db,
					}),
				"SCENARIO_INPUT_CHANGED",
			);
			ledger.close();
			const raw = openRawLedger(ledgerPath);
			try {
				const frozen = raw
					.query(
						"SELECT response_json FROM replay_response_entries WHERE entry_id = 'response-captain-1'",
					)
					.get() as { response_json: string };
				expect(JSON.parse(frozen.response_json)).toEqual(
					fixture.scenarioInput.conversation.find(
						(entry) => entry.entry_id === "response-captain-1",
					),
				);
			} finally {
				raw.close();
			}
		});
	});

	it("fails a reopened run after claim-before-product-terminal and never makes the response available again", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const starting = await persistAdditionalCaptainStartingCall(
				fixture,
				"preterminal",
			);
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				captainResponse("captain-response-preterminal", 2),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			await claim(ledger, fixture, starting, scenario);
			ledger.close();

			expect(() =>
				openReplayLedger({
					artifact_path: ledgerPath,
					run_id: RUN_ID,
					product_db: fixture.db,
				}),
			).toThrowError(
				expect.objectContaining({ code: "CLAIMED_WITHOUT_PRODUCT_TERMINAL" }),
			);
			const raw = openRawLedger(ledgerPath);
			try {
				expect(raw.query("SELECT status FROM replay_runs").get()).toEqual({
					status: "failed",
				});
				expect(
					(
						raw
							.query(
								"SELECT state FROM replay_response_entries WHERE entry_id = 'captain-response-preterminal'",
							)
							.get() as { state: string }
					).state,
				).toBe("claimed");
			} finally {
				raw.close();
			}
		});
	});

	it("reopens after a durable product terminal and completes sidecar finalization without an adapter", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const starting = await persistAdditionalCaptainStartingCall(
				fixture,
				"postterminal",
			);
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				captainResponse("captain-response-postterminal", 2),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			await claim(ledger, fixture, starting, scenario);
			await persistProductTerminal(fixture.db, starting, "completed", {
				now: "2026-07-15T01:40:00.000Z",
			});
			ledger.close();

			const reopened = openReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				product_db: fixture.db,
			});
			reopened.close();
			const raw = openRawLedger(ledgerPath);
			try {
				expect(
					raw
						.query(
							`SELECT terminal_status FROM replay_model_call_routes
							 WHERE model_call_id = ?`,
						)
						.get(starting.callContext.model_call_id),
				).toEqual({ terminal_status: "completed" });
				expect(
					raw
						.query(
							"SELECT state FROM replay_response_entries WHERE entry_id = 'captain-response-postterminal'",
						)
						.get(),
				).toEqual({ state: "completed" });
			} finally {
				raw.close();
			}
		});
	});

	it("rolls back both sidecar terminal updates at the intra-transaction fault and reconciles them on reopen", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const starting = await persistAdditionalCaptainStartingCall(
				fixture,
				"rollback",
			);
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				captainResponse("captain-response-rollback", 2),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
				faults: {
					after_route_terminal_update() {
						throw new Error("deterministic intra-sidecar crash");
					},
				},
			});
			await claim(ledger, fixture, starting, scenario);
			await persistProductTerminal(fixture.db, starting, "completed", {
				now: "2026-07-15T01:41:00.000Z",
			});
			expect(() =>
				ledger.finalizeModelCall({
					model_call_id: starting.callContext.model_call_id,
					operation_id: starting.callContext.operation_id,
					product_db: fixture.db,
				}),
			).toThrow("deterministic intra-sidecar crash");
			ledger.close();

			const rawBefore = openRawLedger(ledgerPath);
			try {
				expect(
					rawBefore
						.query(
							`SELECT terminal_status FROM replay_model_call_routes
							 WHERE model_call_id = ?`,
						)
						.get(starting.callContext.model_call_id),
				).toEqual({ terminal_status: "pending" });
				expect(
					rawBefore
						.query(
							"SELECT state FROM replay_response_entries WHERE entry_id = 'captain-response-rollback'",
						)
						.get(),
				).toEqual({ state: "claimed" });
			} finally {
				rawBefore.close();
			}

			const reopened = openReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				product_db: fixture.db,
			});
			reopened.close();
			const rawAfter = openRawLedger(ledgerPath);
			try {
				expect(
					rawAfter
						.query(
							`SELECT terminal_status FROM replay_model_call_routes
							 WHERE model_call_id = ?`,
						)
						.get(starting.callContext.model_call_id),
				).toEqual({ terminal_status: "completed" });
				expect(
					rawAfter
						.query(
							"SELECT state FROM replay_response_entries WHERE entry_id = 'captain-response-rollback'",
						)
						.get(),
				).toEqual({ state: "completed" });
			} finally {
				rawAfter.close();
			}
		});
	});

	it("treats a fully committed reopen as validation-only and leaves sidecar bytes and state unchanged", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			await claim(ledger, fixture, fixture.captainCall);
			ledger.finalizeModelCall({
				model_call_id: fixture.captainCall.callContext.model_call_id,
				operation_id: fixture.captainCall.callContext.operation_id,
				product_db: fixture.db,
			});
			ledger.close();
			const beforeBytes = sha256File(ledgerPath);
			const beforeState = ledgerState(ledgerPath);

			const reopened = openReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				product_db: fixture.db,
			});
			reopened.close();
			expect(sha256File(ledgerPath)).toBe(beforeBytes);
			expect(ledgerState(ledgerPath)).toBe(beforeState);
		});
	});

	it("rejects unexplained claims during reopen", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			ledger.close();
			const raw = openRawLedger(ledgerPath);
			try {
				raw
					.query(
						`UPDATE replay_response_entries
						 SET state = 'claimed', claimed_at = ?
						 WHERE entry_id = 'response-captain-1'`,
					)
					.run("2026-07-15T01:49:00.000Z");
			} finally {
				raw.close();
			}
			expect(() =>
				openReplayLedger({
					artifact_path: ledgerPath,
					run_id: RUN_ID,
					product_db: fixture.db,
				}),
			).toThrowError(
				expect.objectContaining({ code: "UNEXPLAINED_CLAIMED_RESPONSE" }),
			);
			const failed = openRawLedger(ledgerPath);
			try {
				expect(
					failed.query("SELECT status, failure_code FROM replay_runs").get(),
				).toEqual({
					status: "failed",
					failure_code: "UNEXPLAINED_CLAIMED_RESPONSE",
				});
			} finally {
				failed.close();
			}
		});
	});

	const terminals = [
		"completed",
		"failed",
		"cancelled",
		"interrupted",
	] as const satisfies readonly ReplayTerminalStatus[];
	it.each(terminals)(
		"maps %s and permits only exact repeated finalization",
		async (terminal) => {
			const terminalIndex = terminals.indexOf(terminal);
			await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
				const starting = await persistAdditionalCaptainStartingCall(
					fixture,
					terminal,
				);
				const entryId = `captain-response-${terminal}`;
				const scenario = withAdditionalResponses(fixture.scenarioInput, [
					captainResponse(entryId, 2),
				]);
				const ledger = initializeReplayLedger({
					artifact_path: ledgerPath,
					run_id: `${RUN_ID}_${terminal}`,
					scenario_input: scenario,
				});
				await claim(ledger, fixture, starting, scenario);
				await persistProductTerminal(fixture.db, starting, terminal, {
					now: `2026-07-15T01:${50 + terminalIndex}:00.000Z`,
				});
				expect(
					ledger.finalizeModelCall({
						model_call_id: starting.callContext.model_call_id,
						operation_id: starting.callContext.operation_id,
						product_db: fixture.db,
					}),
				).toEqual(
					expect.objectContaining({
						kind: "finalized",
						terminal_status: terminal,
					}),
				);
				const beforeRepeat = ledgerState(ledgerPath);
				expect(
					ledger.finalizeModelCall({
						model_call_id: starting.callContext.model_call_id,
						operation_id: starting.callContext.operation_id,
						product_db: fixture.db,
					}),
				).toEqual(
					expect.objectContaining({
						kind: "already_finalized",
						terminal_status: terminal,
					}),
				);
				expect(ledgerState(ledgerPath)).toBe(beforeRepeat);

				const raw = openRawLedger(ledgerPath);
				try {
					raw
						.query(
							`UPDATE replay_model_call_routes SET terminal_at = ?
							 WHERE model_call_id = ?`,
						)
						.run(
							"2099-01-01T00:00:00.000Z",
							starting.callContext.model_call_id,
						);
				} finally {
					raw.close();
				}
				expect(() =>
					ledger.finalizeModelCall({
						model_call_id: starting.callContext.model_call_id,
						operation_id: starting.callContext.operation_id,
						product_db: fixture.db,
					}),
				).toThrowError(
					expect.objectContaining({ code: "SIDECAR_FINALIZATION_CONFLICT" }),
				);
				ledger.close();
			});
		},
	);

	it("delegates nonterminal model facts without accessing terminal sidecar state", async () => {
		const events: ModelCallPersistenceEvent[] = [];
		const delegate = createInMemoryModelCallPersistence();
		const decorated = createReplayLedgerModelCallPersistence({
			delegate: {
				allocateIds: (input) => delegate.allocateIds(input),
				writeArtifact: (input) => delegate.writeArtifact(input),
				appendEvent(event) { events.push(event); },
			},
			ledger() { throw new Error("Nonterminal facts must not access the ledger"); },
			product_db() { throw new Error("Nonterminal facts must not resolve product terminal state"); },
		});
		for (const eventType of [
			"model.model_call.started", "model.model_call.progress",
			"model.model_call.hosted_activity", "model.model_call.retry_state",
		] as const) {
			const event: ModelCallPersistenceEvent = {
				event_type: eventType, model_call_id: "model_nonterminal", operation_id: "operation_nonterminal",
				provenance: { session_id: "session_nonterminal" }, payload: { fact: eventType },
			};
			await decorated.appendEvent(event);
			expect(events.at(-1)).toBe(event);
		}
		expect(events).toHaveLength(4);
	});

	it("preserves pending sidecar state when product persistence fails", async () => {
		await withFixtureAndLedger(async ({ fixture, ledgerPath }) => {
			const starting = await persistAdditionalCaptainStartingCall(
				fixture,
				"product-persistence-failure",
			);
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				captainResponse("captain-response-product-persistence-failure", 2),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			await claim(ledger, fixture, starting, scenario);
			const delegate = createStorageModelCallPersistence({ db: fixture.db });
			const throwingDelegate: ModelCallPersistence = {
				allocateIds: (input) => delegate.allocateIds(input),
				writeArtifact: (input) => delegate.writeArtifact(input),
				appendEvent(event) {
					if (event.event_type !== "model.model_call.started") {
						throw new Error("deterministic product persistence failure");
					}
					return delegate.appendEvent(event);
				},
			};
			const decorated = createReplayLedgerModelCallPersistence({
				delegate: throwingDelegate,
				ledger,
				product_db: fixture.db,
			});
			const terminalEvent = await buildTerminalEvent(
				decorated,
				starting,
				"completed",
			);
			await expect(decorated.appendEvent(terminalEvent)).rejects.toThrow(
				"deterministic product persistence failure",
			);
			ledger.close();
			const raw = openRawLedger(ledgerPath);
			try {
				expect(
					raw
						.query(
							`SELECT terminal_status FROM replay_model_call_routes
							 WHERE model_call_id = ?`,
						)
						.get(starting.callContext.model_call_id),
				).toEqual({ terminal_status: "pending" });
			} finally {
				raw.close();
			}
		});
	});

	it("exports deterministic truthful ledgers and constrains causal storage without fabricating PASS", async () => {
		await withFixtureAndLedger(async ({ fixture, root, ledgerPath }) => {
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: fixture.scenarioInput,
			});
			const output = join(root, "exports");
			const first = exportReplayLedger({ ledger, output_directory: output });
			const firstBytes = Object.fromEntries(
				first.files.map((path) => [
					path,
					readFileSync(join(output, path), "utf8"),
				]),
			);
			const second = exportReplayLedger({ ledger, output_directory: output });
			const secondBytes = Object.fromEntries(
				second.files.map((path) => [
					path,
					readFileSync(join(output, path), "utf8"),
				]),
			);
			expect(secondBytes).toEqual(firstBytes);
			expect(readdirSync(output).sort()).toEqual([
				"causal-links.json",
				"channel-routes.json",
				"recording-consumption.json",
			]);
			const causal = JSON.parse(firstBytes["causal-links.json"]!) as Record<
				string,
				unknown
			>;
			expect(causal).toMatchObject({
				response_ledger_status: "running",
				result: "incomplete",
				links: [],
			});
			expect(causal).not.toHaveProperty("run_status");
			const channels = JSON.parse(firstBytes["channel-routes.json"]!) as Record<
				string,
				unknown
			>;
			expect(channels).toMatchObject({
				response_ledger_status: "running",
				result: "incomplete",
			});
			expect(channels).not.toHaveProperty("run_status");
			const consumption = JSON.parse(
				firstBytes["recording-consumption.json"]!,
			) as Record<string, unknown>;
			expect(consumption).toMatchObject({
				response_ledger_status: "running",
				result: "incomplete",
			});
			expect(consumption).not.toHaveProperty("run_status");

			recordReplayCausalLink({
				ledger,
				link_id: "caller-supplied-unrecognized-link",
				link_kind: "caller_declared_future_kind",
				source_kind: "arbitrary_source",
				source_id: "arbitrary-source-id",
				target_kind: "arbitrary_target",
				target_id: "arbitrary-target-id",
				status: "verified",
				verified_event_seq: 1,
			});
			const afterCallerLink = exportReplayLedger({
				ledger,
				output_directory: output,
			});
			const causalAfterCallerLink = JSON.parse(
				readFileSync(join(output, afterCallerLink.files[2]), "utf8"),
			) as Record<string, unknown>;
			expect(causalAfterCallerLink).toMatchObject({
				result: "incomplete",
				links: [
					expect.objectContaining({ link_kind: "caller_declared_future_kind" }),
				],
			});
			const raw = openRawLedger(ledgerPath);
			try {
				expectSqlConstraint(() =>
					raw
						.query(
							`INSERT INTO replay_causal_links (
							   run_id, link_id, link_kind, source_kind, source_id,
							   target_kind, target_id, status
							 ) VALUES (?, 'unverified', 'future', 'source', 's',
							           'target', 't', 'pending')`,
						)
						.run(RUN_ID),
				);
			} finally {
				raw.close();
			}
			ledger.close();
		});
	});

	it("keeps authoring open after response consumption until successful runtime completion is explicit", async () => {
		await withFixtureAndLedger(async ({ fixture, root, ledgerPath }) => {
			const scenario = captainOnlyScenario(fixture.scenarioInput);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			await claim(ledger, fixture, fixture.captainCall, scenario);
			ledger.finalizeModelCall({
				model_call_id: fixture.captainCall.callContext.model_call_id,
				operation_id: fixture.captainCall.callContext.operation_id,
				product_db: fixture.db,
			});
			ledger.close();
			const reopened = openReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				product_db: fixture.db,
			});
			const output = join(root, "consumption-complete-export");
			exportReplayLedger({ ledger: reopened, output_directory: output });
			const channelRoutes = JSON.parse(
				readFileSync(join(output, "channel-routes.json"), "utf8"),
			) as Record<string, unknown>;
			const consumption = JSON.parse(
				readFileSync(join(output, "recording-consumption.json"), "utf8"),
			) as Record<string, unknown>;
			const causal = JSON.parse(
				readFileSync(join(output, "causal-links.json"), "utf8"),
			) as Record<string, unknown>;
			expect(channelRoutes).toMatchObject({
				response_ledger_status: "running",
				result: "incomplete",
			});
			expect(consumption).toMatchObject({
				response_ledger_status: "running",
				result: "incomplete",
				counts: { completed: 1 },
			});
			expect(causal).toMatchObject({
				response_ledger_status: "running",
				result: "incomplete",
				links: [],
			});
			for (const document of [channelRoutes, consumption, causal]) {
				expect(document).not.toHaveProperty("run_status");
				expect(JSON.stringify(document)).not.toMatch(
					/"result":"complete"|PASS/u,
				);
			}

			reopened.completeSuccessfulAuthoringRun();
			const completedOutput = join(root, "runtime-completed-export");
			exportReplayLedger({
				ledger: reopened,
				output_directory: completedOutput,
			});
			expect(
				JSON.parse(
					readFileSync(join(completedOutput, "channel-routes.json"), "utf8"),
				),
			).toMatchObject({
				response_ledger_status: "completed",
				result: "routes_complete",
			});
			expect(
				JSON.parse(
					readFileSync(
						join(completedOutput, "recording-consumption.json"),
						"utf8",
					),
				),
			).toMatchObject({
				response_ledger_status: "completed",
				result: "responses_complete",
				counts: { completed: 1 },
			});

			recordReplayCausalLink({
				ledger: reopened,
				link_id: "arbitrary-verified-after-consumption",
				link_kind: "not_a_validator_attestation",
				source_kind: "caller",
				source_id: "caller-source",
				target_kind: "caller",
				target_id: "caller-target",
				status: "verified",
				verified_event_seq: 1,
			});
			exportReplayLedger({ ledger: reopened, output_directory: output });
			const causalAfterArbitraryRow = JSON.parse(
				readFileSync(join(output, "causal-links.json"), "utf8"),
			) as Record<string, unknown>;
			expect(causalAfterArbitraryRow).toMatchObject({ result: "incomplete" });
			reopened.close();
		});
	});

	it("round-trips existing-Agent and Teammate spawn projections", async () => {
		await withFixtureAndLedger(async ({ fixture, root, ledgerPath }) => {
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				modelResponse(
					"existing-agent-response",
					"existing-agent",
					1,
					1,
					"existing Agent",
				),
				modelResponse(
					"reviewer-origin-response",
					"reviewer-origin",
					1,
					1,
					"Teammate origin",
				),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			for (const call of [fixture.existingCall, fixture.reviewerOriginCall]) {
				await claim(ledger, fixture, call, scenario);
				ledger.finalizeModelCall({
					model_call_id: call.callContext.model_call_id,
					operation_id: call.callContext.operation_id,
					product_db: fixture.db,
				});
			}
			ledger.close();
			const reopened = openReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				product_db: fixture.db,
			});
			const output = join(root, "existing-teammate-export");
			exportReplayLedger({ ledger: reopened, output_directory: output });
			const routes = (
				JSON.parse(
					readFileSync(join(output, "channel-routes.json"), "utf8"),
				) as {
					routes: Array<Record<string, unknown>>;
				}
			).routes;
			expect(routes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						channel_id: "existing-agent",
						agent_spawn_id: productionSpawnIds.existing.toolInvocationId,
						child_actor_id: productionSpawnIds.existing.actorId,
						child_input_item_id:
							productionSpawnIds.existing.spawnInputMessageId,
						teammate_id: null,
						terminal_status: "completed",
					}),
					expect.objectContaining({
						channel_id: "reviewer-origin",
						agent_spawn_id: productionSpawnIds.reviewerOrigin.toolInvocationId,
						child_actor_id: productionSpawnIds.reviewerOrigin.actorId,
						child_input_item_id:
							productionSpawnIds.reviewerOrigin.spawnInputMessageId,
						teammate_id: "reviewer",
						terminal_status: "completed",
					}),
				]),
			);
			reopened.close();
		});
	});

	it("round-trips a reused-Actor spawn projection", async () => {
		await withFixtureAndLedger(async ({ fixture, root, ledgerPath }) => {
			const reusedCall = await fixture.startReviewerReuse();
			const scenario = withAdditionalResponses(fixture.scenarioInput, [
				modelResponse(
					"reviewer-reuse-response",
					"reviewer-reuse",
					1,
					1,
					"Teammate reuse",
				),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				scenario_input: scenario,
			});
			await claim(ledger, fixture, reusedCall, scenario);
			ledger.finalizeModelCall({
				model_call_id: reusedCall.callContext.model_call_id,
				operation_id: reusedCall.callContext.operation_id,
				product_db: fixture.db,
			});
			ledger.close();
			const reopened = openReplayLedger({
				artifact_path: ledgerPath,
				run_id: RUN_ID,
				product_db: fixture.db,
			});
			const output = join(root, "reused-actor-export");
			exportReplayLedger({ ledger: reopened, output_directory: output });
			const route = (
				JSON.parse(
					readFileSync(join(output, "channel-routes.json"), "utf8"),
				) as {
					routes: Array<Record<string, unknown>>;
				}
			).routes.find((candidate) => candidate.channel_id === "reviewer-reuse");
			expect(route).toMatchObject({
				agent_spawn_id: productionSpawnIds.reviewerReuse.toolInvocationId,
				child_input_item_id:
					productionSpawnIds.reviewerReuse.spawnInputMessageId,
				teammate_id: "reviewer",
				same_actor_as_channel_id: "reviewer-origin",
				reused_actor_id: productionSpawnIds.reviewerOrigin.actorId,
				prior_agent_spawn_id:
					productionSpawnIds.reviewerOrigin.toolInvocationId,
				terminal_status: "completed",
			});
			reopened.close();
		});
	});

	it("keeps ordinary non-Replay model execution sidecar-free", async () => {
		await withProductionResolverFixture(async (fixture) => {
			const root = mkdtempSync(
				join(tmpdir(), "nimblings-replay-ledger-ordinary-"),
			);
			try {
				const ledgerPath = join(root, "must-not-exist.sqlite");
				const response = fixture.scenarioInput.model_responses.find(
					(candidate) => candidate.channel_id === "captain",
				)?.response;
				if (!response) throw new Error("Fixture Captain response is missing.");
				const adapter = completedAdapter(response);
				await generateDurableModel({
					request: fixture.captainCall.request,
					adapter,
					persistence: createInMemoryModelCallPersistence(),
				});
				expect(existsSync(ledgerPath)).toBe(false);
				expect(readdirSync(root)).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
				expect(existsSync(root)).toBe(false);
			}
		});
	});
});

async function withProductionResolverFixture<T>(
	run: (fixture: ProductionResolverFixture) => Promise<T> | T,
): Promise<T> {
	return withProductionResolverFixtureBase(run);
}

async function withFixtureAndLedger(
	run: (input: {
		fixture: ProductionResolverFixture;
		root: string;
		ledgerPath: string;
	}) => Promise<void>,
): Promise<void> {
	await withProductionResolverFixture(async (fixture) => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-replay-ledger-focused-"));
		try {
			await run({
				fixture,
				root,
				ledgerPath: join(root, "replay-ledger.sqlite"),
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
			expect(existsSync(root)).toBe(false);
		}
	});
}

function openRawLedger(path: string): Database {
	const database = new Database(path, { strict: true });
	database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
	return database;
}

async function claim(
	ledger: ReplayLedger,
	fixture: ProductionResolverFixture,
	call: ProductionPersistedModelCall,
	scenarioInput: LoadedScenarioInput = fixture.scenarioInput,
) {
	return ledger.claimResponse({
		scenario_input: scenarioInput,
		request: call.request,
		call_context: call.callContext,
		product_db: fixture.db,
	});
}

function withAdditionalResponses(
	base: LoadedScenarioInput,
	additional: readonly ScenarioModelResponseEntry[],
): LoadedScenarioInput {
	const byEntryId = new Map(
		base.conversation.map((entry) => [entry.entry_id, structuredClone(entry)]),
	);
	for (const entry of additional)
		byEntryId.set(entry.entry_id, structuredClone(entry));
	const conversation = [
		...base.conversation.map((entry) => entry.entry_id),
		...additional.map((entry) => entry.entry_id),
	]
		.filter((entryId, index, all) => all.indexOf(entryId) === index)
		.map((entryId) => byEntryId.get(entryId)!);
	const captainTurns = [
		...new Set(
			additional
				.filter(
					(entry) => entry.channel_id === "captain" && entry.turn_ordinal > 1,
				)
				.map((entry) => entry.turn_ordinal),
		),
	];
	const messages = captainTurns.map((turnOrdinal) => ({
		entry_id: `message-captain-ledger-${turnOrdinal}`,
		channel_id: "captain",
		turn_ordinal: turnOrdinal,
		kind: "message" as const,
		role: "user" as const,
		content: "Continue the ledger lifecycle fixture.",
	}));
	const scenario = structuredClone(base.scenario);
	const actions = [
		...scenario.actions,
		...messages.map((message) => ({
			action_id: `captain-ledger-${message.turn_ordinal}`,
			kind: "captain.prompt.submit",
			message_entry_id: message.entry_id,
			target: { ref: { type: "session", scope: "current" } },
			payload: {},
			wait_for: { kind: "none" },
			timeout_ms: 30_000,
		})),
	];
	return parseScenarioInputDocuments(
		JSON.stringify({ ...scenario, actions }),
		conversation
			.flatMap((entry) => {
				const message =
					entry.kind === "model_response" && entry.channel_id === "captain"
						? messages.find(
								(candidate) => candidate.turn_ordinal === entry.turn_ordinal,
							)
						: undefined;
				return message ? [message, entry] : [entry];
			})
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

function graphOnlyScenario(
	base: LoadedScenarioInput,
	parentResponses: readonly ScenarioModelResponseEntry[],
): LoadedScenarioInput {
	const scenario = structuredClone(base.scenario) as Record<string, unknown>;
	const parent = base.scenario.channels.find(
		(channel) => channel.channel_id === "spawn-parent",
	);
	if (!parent) throw new Error("Fixture lacks its bound parent Graph channel.");
	scenario.actors = base.scenario.actors.filter(
		(actor) =>
			actor.actor_key === "captain" || actor.actor_key === parent.actor_key,
	);
	scenario.channels = [
		{ channel_id: "captain", kind: "captain", actor_key: "captain" },
		structuredClone(parent),
	];
	const captainEntries = base.conversation.filter(
		(entry) => entry.channel_id === "captain",
	);
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		[...captainEntries, ...parentResponses]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

function captainOnlyScenario(base: LoadedScenarioInput): LoadedScenarioInput {
	const scenario = structuredClone(base.scenario) as Record<string, unknown>;
	scenario.actors = [{ actor_key: "captain", expected_kind: "captain" }];
	scenario.channels = [{ channel_id: "captain", kind: "captain", actor_key: "captain" }];
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		base.conversation
			.filter((entry) => entry.channel_id === "captain")
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

function replaceResponseContent(
	base: LoadedScenarioInput,
	entryId: string,
	content: string,
): LoadedScenarioInput {
	const conversation = base.conversation.map((entry) =>
		entry.entry_id === entryId ? { ...entry, content } : entry,
	);
	return parseScenarioInputDocuments(
		JSON.stringify(base.scenario),
		conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function modelResponse(
	entryId: string,
	channelId: string,
	turnOrdinal: number,
	callOrdinal: number,
	content: string | null,
	toolCalls: ScenarioModelResponseEntry["tool_calls"] = [],
): ScenarioModelResponseEntry {
	return {
		entry_id: entryId,
		channel_id: channelId,
		turn_ordinal: turnOrdinal,
		call_ordinal: callOrdinal,
		kind: "model_response",
		role: "assistant",
		content,
		tool_calls: toolCalls,
	};
}

function captainResponse(
	entryId: string,
	turnOrdinal: number,
): ScenarioModelResponseEntry {
	return modelResponse(
		entryId,
		"captain",
		turnOrdinal,
		1,
		"Finish the ledger lifecycle fixture.",
	);
}

function parentScenarioResponse(
	fixture: ProductionResolverFixture,
): ScenarioModelResponseEntry {
	const response = fixture.scenarioInput.conversation.find(
		(entry): entry is ScenarioModelResponseEntry =>
			entry.kind === "model_response" &&
			entry.entry_id === "response-spawn-parent-1",
	);
	if (!response)
		throw new Error("Fixture lacks its normalized parent response.");
	return response;
}

function spawnModelTool(): NonNullable<ModelRequest["tools"]>[number] {
	return {
		id: "tool:agent.spawn",
		description:
			"Spawn an exact child Agent for the focused Replay ledger test.",
		kind: "agent",
		input_schema: {
			type: "object",
			required: ["prompt", "target"],
			properties: {
				prompt: { type: "string", minLength: 1 },
				target: {
					type: "object",
					required: ["kind"],
					properties: { kind: { type: "string", enum: ["new"] } },
					additionalProperties: false,
				},
			},
			additionalProperties: false,
		},
	};
}

async function persistAdditionalCaptainStartingCall(
	fixture: ProductionResolverFixture,
	label: string,
): Promise<ProductionPersistedModelCall> {
	const request = cloneRequest(fixture.captainCall.request);
	const turnId = `turn_ledger_${label.replaceAll("-", "_")}`;
	const { conversation_id: conversationId, actor_id: actorId } =
		request.provenance;
	if (!conversationId || !actorId)
		throw new Error("Captain fixture lacks its exact owner.");
	fixture.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${turnId}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Continue the ledger lifecycle fixture.",
			created_at: "2026-07-15T01:34:58.000Z",
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			actor_id: actorId,
			input_item_id: item.item_id,
			created_at: "2026-07-15T01:34:59.000Z",
		});
	});
	startTurn(fixture.db, turnId, "2026-07-15T01:34:59.500Z");
	request.provenance = { ...request.provenance, turn_id: turnId };
	request.input = request.input.map((item) =>
		item.role_hint === "user"
			? { ...item, text: "Continue the ledger lifecycle fixture." }
			: item,
	);
	return persistStartingModelCall(fixture.db, {
		request,
		modelCallId: `model_call_ledger_${label.replaceAll("-", "_")}`,
		now: "2026-07-15T01:35:00.000Z",
	});
}

async function persistStartingModelCall(
	db: SessionDbHandle,
	input: {
		request: ModelRequest;
		modelCallId: string;
		now: string;
	},
): Promise<ProductionPersistedModelCall> {
	const persistence = createStorageModelCallPersistence({
		db,
		now: () => input.now,
	});
	const ids = await persistence.allocateIds({
		requested_model_call_id: input.modelCallId,
		requested_operation_id: input.modelCallId,
		request: input.request,
	});
	await persistence.appendEvent({
		event_type: "model.model_call.started",
		operation_id: ids.operation_id,
		model_call_id: ids.model_call_id,
		provenance: input.request.provenance,
		request: input.request,
		payload: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			provenance: input.request.provenance,
		},
	});
	return {
		request: input.request,
		callContext: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
		},
	};
}

async function persistProductTerminal(
	db: SessionDbHandle,
	call: ProductionPersistedModelCall,
	terminal: ReplayTerminalStatus,
	input: { now: string },
): Promise<void> {
	const persistence = createStorageModelCallPersistence({
		db,
		now: () => input.now,
	});
	const event = await buildTerminalEvent(persistence, call, terminal);
	await persistence.appendEvent(event);
}

async function buildTerminalEvent(
	persistence: ModelCallPersistence,
	call: ProductionPersistedModelCall,
	terminal: ReplayTerminalStatus,
): Promise<ModelCallPersistenceEvent> {
	const response = terminalResponse(terminal);
	const outcome =
		terminal === "completed"
			? "success"
			: terminal === "failed"
				? "failure"
				: terminal;
	const eventType =
		`model.model_call.${terminal}` as ModelCallPersistenceEvent["event_type"];
	const base = {
		model_call_id: call.callContext.model_call_id,
		operation_id: call.callContext.operation_id,
		outcome,
		operation_status: "finished" as const,
	};
	return {
		event_type: eventType,
		operation_id: call.callContext.operation_id,
		model_call_id: call.callContext.model_call_id,
		provenance: call.request.provenance,
		response,
		payload: assertJsonSafe({
			...base,
			...(terminal === "failed" ? { error: response.error } : {}),
		}),
	};
}

function terminalResponse(terminal: ReplayTerminalStatus): ModelResponse {
	if (terminal === "completed") {
		return {
			status: "completed",
			assistant_text: "terminal response",
			stop_reason: "stop",
		};
	}
	if (terminal === "failed") {
		return {
			status: "failed",
			error: {
				code: "provider_unavailable",
				message: "deterministic failure",
				retryable: false,
			},
		};
	}
	return { status: terminal };
}

async function terminalizeFlow(
	db: SessionDbHandle,
	flowRunId: string,
	now: string,
): Promise<void> {
	const flowRun = readFlowRunSync(db, flowRunId);
	if (!flowRun || flowRun.status !== "running") {
		throw new Error(`FlowRun ${flowRunId} is not running.`);
	}
	const owner = db.sqlite
		.prepare(
			`SELECT turn.turn_id, turn.node_run_id, turn.status,
			        node.status AS node_status
			 FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
			 WHERE node.flow_run_id=?`,
		)
		.get(flowRunId) as
		| {
				turn_id: string;
				node_run_id: string;
				status: string;
				node_status: string;
		  }
		| undefined;
	if (!owner) throw new Error(`FlowRun ${flowRunId} has no AINode owner.`);
	if (owner.node_status === "ready") startNodeRun(db, owner.node_run_id, now);
	if (owner.status === "queued") startTurn(db, owner.turn_id, now);
	completeAINodeTurn(db, {
		turn_id: owner.turn_id,
		node_run_id: owner.node_run_id,
		result: { text: "Complete the first Teammate FlowRun." },
		node_result_id: `node_result_${owner.node_run_id}`,
		terminal_at: now,
	});
	terminalizeFlowRun(db, {
		flow_run_id: flowRunId,
		status: "succeeded",
		terminal_at: now,
	});
}

async function appendSecondTeammateGraphTurn(
	db: SessionDbHandle,
	template: ModelRequest,
): Promise<ModelRequest> {
	const actorId = template.provenance.actor_id;
	const conversationId = template.provenance.conversation_id;
	const previousTurnId = template.provenance.turn_id;
	const graphSnapshotId = template.provenance.graph_version_id;
	const graphNodeId = template.provenance.graph_node_id;
	if (
		!actorId ||
		!conversationId ||
		!previousTurnId ||
		!graphSnapshotId ||
		!graphNodeId
	) {
		throw new Error("Teammate Graph request lacks its route owners.");
	}
	const actor = db.sqlite
		.prepare("SELECT teammate_id FROM actors WHERE actor_id=?")
		.get(actorId) as { teammate_id: string | null } | undefined;
	if (!actor?.teammate_id) {
		throw new Error(
			"Teammate Graph request lacks its current Teammate owner.",
		);
	}
	const teammateId = actor.teammate_id;
	createFlowRun(db, {
		flow_run_id: SECOND_FLOW_ID,
		graph_snapshot_id: graphSnapshotId,
		created_at: "2026-07-15T01:10:01.000Z",
	});
	markFlowRunRunning(db, SECOND_FLOW_ID, "2026-07-15T01:10:01.000Z");
	createNodeRun(db, {
		node_run_id: SECOND_NODE_RUN_ID,
		flow_run_id: SECOND_FLOW_ID,
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: "2026-07-15T01:10:02.000Z",
	});
	startNodeRun(db, SECOND_NODE_RUN_ID, "2026-07-15T01:10:02.000Z");
	const turn = createAINodeTurn(db, {
		node_run_id: SECOND_NODE_RUN_ID,
		prompt: "Run the same Teammate Graph node in a later FlowRun.",
		teammate_id: teammateId,
		actor_id: actorId,
		conversation_id: conversationId,
		input_item_id: `item_${SECOND_TURN_ID}`,
		turn_id: SECOND_TURN_ID,
		created_at: "2026-07-15T01:10:03.000Z",
	});
	startTurn(db, turn.turn_id, "2026-07-15T01:10:03.000Z");
	const request = cloneRequest(template);
	request.provenance = {
		...request.provenance,
		actor_id: turn.actor_id,
		conversation_id: turn.conversation_id,
		turn_id: turn.turn_id,
		flow_run_id: SECOND_FLOW_ID,
		node_run_id: SECOND_NODE_RUN_ID,
	};
	return request;
}

function cloneRequest(request: ModelRequest): ModelRequest {
	return JSON.parse(JSON.stringify(request)) as ModelRequest;
}

function tableCount(db: SessionDbHandle, table: "tool_invocations"): number {
	return (
		db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
			count: number;
		}
	).count;
}

function expectSqlConstraint(run: () => unknown): void {
	expect(run).toThrowError(/constraint|foreign key|unique|check/iu);
}

async function expectLedgerCode(
	run: () => Promise<unknown> | unknown,
	code: string,
): Promise<void> {
	try {
		await run();
	} catch (error) {
		expect(error).toBeInstanceOf(ReplayLedgerError);
		expect((error as ReplayLedgerError).code).toBe(code);
		return;
	}
	throw new Error(`Expected ReplayLedgerError ${code}.`);
}

function ledgerState(path: string): string {
	const raw = openRawLedger(path);
	try {
		return JSON.stringify({
			runs: raw.query("SELECT * FROM replay_runs ORDER BY run_id").all(),
			channels: raw
				.query("SELECT * FROM replay_channels ORDER BY run_id, channel_id")
				.all(),
			responses: raw
				.query(
					`SELECT * FROM replay_response_entries
					 ORDER BY run_id, channel_id, turn_ordinal, call_ordinal`,
				)
				.all(),
			routes: raw
				.query(
					"SELECT * FROM replay_model_call_routes ORDER BY run_id, model_call_id",
				)
				.all(),
			links: raw
				.query("SELECT * FROM replay_causal_links ORDER BY run_id, link_id")
				.all(),
		});
	} finally {
		raw.close();
	}
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function completedAdapter(
	response: Readonly<ModelResponse>,
): ModelProviderAdapter {
	return {
		id: "ledger-ordinary-adapter",
		capabilities() {
			return {};
		},
		async *stream() {
			yield { kind: "completed", response: structuredClone(response) };
		},
	};
}
