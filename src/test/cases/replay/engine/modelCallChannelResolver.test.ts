import { graphSourceArgs } from "../../../support/builders/graphSource";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	createGraphRevisionService,
} from "../../../../server";
import { createMemoryGraphPreviewStore } from "../../../support/fakes/graphPreviewStoreMemory";
import type {
	GraphPreviewRecord,
	GraphPreviewStore,
} from "../../../../server/bootstrap/contextTypes";
import { createCaptainGraphToolRuntime } from "../../../../server/captain/captainGraphToolRegistration";
import { assertJsonSafe, type JsonValue } from "../../../../core";
import {
	type AuthoredGraphRevision,
	type DraftGraph,
	GraphSourceCreateArgsSchema,
	parseGraphSource,
	GraphSourceUpdateArgsSchema,
} from "../../../../graph";
import { resolveNodeAbilityPolicy } from "../../../../abilityPolicy";
import type {
	AdapterStreamInput,
	ModelAdapterCallContext,
	ModelCapabilities,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelStreamEvent,
	ModelToolCall,
} from "../../../../model";
import { generateDurableModel } from "../../../../model";
import {
	closeSessionDb,
	completeAINodeTurn,
	createAINodeTurn,
	createFlowRun,
	createGraphSnapshot,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	openSessionDb,
	readFlowRunSync,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	type SessionDbHandle,
	terminalizeTurn,
} from "../../../../storage";
import { terminalizeFlowRun } from "../../../support/fixtures/storage/flowRunTerminalFixture";
import { startFlowRun } from "../../../../storage/flowRuns/flowRunWriter";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import {
	continueTurnFromPauseInTx,
	pauseTurnAtSafeBoundaryInTx,
} from "../../../../storage/sessions/executionDependencyFactOwner";
import {
	createToolInvocationService,
	createToolRegistry,
	type ToolExecutionContext,
} from "../../../../tools";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import {
	ModelCallChannelResolverError,
	revalidateHistoricalModelCallChannel,
	resolveModelCallChannel,
} from "../../../tooling/replay/engine/modelCallChannelResolver";
import {
	parseScenarioInputDocuments,
	type LoadedScenarioInput,
} from "../../../tooling/replay/engine/scenarioInput";

const handles: SessionDbHandle[] = [];
const temporaryRoots: string[] = [];
const CAPTAIN_GRAPH_CREATE_TOOL_CALL_ID = "call-captain-graph-create-1";
const CAPTAIN_GRAPH_BINDING_ID = "captain-created-graph";
const resolverPreviewStores = new WeakMap<SessionDbHandle, GraphPreviewStore>();

function resolverPreviewStore(db: SessionDbHandle): GraphPreviewStore {
	const existing = resolverPreviewStores.get(db);
	if (existing) return existing;
	const created = createMemoryGraphPreviewStore();
	resolverPreviewStores.set(db, created);
	return created;
}

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of temporaryRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("REPLAY-002 exact ModelCall channel resolver", () => {
	it.each([true, false])("authenticates continuation start metadata against the Run association (continued=%s)", async (continued) => {
		const db = await openCaptainSession();
		const scenarioInput = scenarioInputWithChannels([graphChannel("graph-one")]);
		await appendGraphVersion(db, "graph_version_continuation", "worker_1");
		await appendGraphTurnAndCall(db, {
			graphVersionId: "graph_version_continuation", flowRunId: "flow_run_prior",
			nodeRunId: "node_run_prior", turnId: "turn_graph_prior", attempt: 1, label: "prior",
		});
		await finishFlow(db, "flow_run_prior", "graph_version_continuation");
		createFlowRun(db, {
			flow_run_id: "flow_run_continuation", graph_snapshot_id: "graph_version_continuation",
			...(continued ? { continued_from_node_run_id: "node_run_prior" } : {}),
		});
		// Both payloads are emitted by the real start writer; only one Run has a continuation source.
		startFlowRun(db, "flow_run_continuation", undefined, { variables: {}, restored_from: "records" });
		await appendGraphNodeTurn(db, {
			graphVersionId: "graph_version_continuation", flowRunId: "flow_run_continuation",
			nodeRunId: "node_run_continuation", turnId: "turn_graph_continuation", graphNodeId: "worker_1", attempt: 2,
		});
		const request = graphRequest({
			graphVersionId: "graph_version_continuation", flowRunId: "flow_run_continuation",
			nodeRunId: "node_run_continuation", turnId: "turn_graph_continuation", label: "continuation",
		});
		const owner = db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id='turn_graph_continuation'").get() as { conversation_id: string };
		const call = await persistModelCall(db, { ...request, provenance: { ...request.provenance, conversation_id: owner.conversation_id } }, "continuation");
		expect(db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='flow_run.running' AND subject_id=?").get("flow_run_continuation"))
			.toEqual({ payload_json: '{"variables_restored_from":"records"}' });
		if (continued) {
			expect(resolve(db, scenarioInput, call)).toMatchObject({
				channel_id: "graph-one", turn_ordinal: 2,
				graph: { flow_run_id: "flow_run_continuation", node_attempt: 2 },
			});
		} else {
			expectResolverCode(() => resolve(db, scenarioInput, call), "GRAPH_LINEAGE_MISMATCH");
		}
	});

	it("resolves two durable Captain ModelCalls to one Turn and independent call ordinals", async () => {
		const db = await openCaptainSession();
		const scenarioInput = captainScenarioInput("authoring");
		const first = await persistModelCall(db, captainRequest("first"), "first");
		const second = await persistModelCall(db, captainRequest("second"), "second");
		const firstResolution = resolveModelCallChannel({
			scenario_input: scenarioInput,
			request: first.request,
			call_context: first.callContext,
			db,
		});
		const secondResolution = resolveModelCallChannel({
			scenario_input: scenarioInput,
			request: second.request,
			call_context: second.callContext,
			db,
		});

		expect(firstResolution).toMatchObject({
			channel_id: "captain",
			channel_kind: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			model_call_id: "model_call_first",
			operation_id: "model_call_first",
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: "turn_captain_1",
		});
		expect(secondResolution).toMatchObject({
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 2,
			model_call_id: "model_call_second",
		});
		expect(Object.isFrozen(firstResolution)).toBe(true);
		const tablesBefore = sqliteTableNames(db);
		const callsBefore = tableCount(db, "model_calls");
		const inputBefore = JSON.stringify(scenarioInput);
		expect(
			resolveModelCallChannel({
				scenario_input: scenarioInput,
				request: first.request,
				call_context: first.callContext,
				db,
			}),
		).toEqual(firstResolution);
		expect(sqliteTableNames(db)).toEqual(tablesBefore);
		expect(tableCount(db, "model_calls")).toBe(callsBefore);
		expect(JSON.stringify(scenarioInput)).toBe(inputBefore);
		expect(
			tablesBefore.some((table) =>
				/replay.*(claim|cursor|ledger)/u.test(table),
			),
		).toBe(false);
	});

	it("keeps Captain and Graph AINode channels on independent turn 1/call 1 coordinates", async () => {
		const db = await openCaptainSession();
		const scenarioInput = scenarioInputWithChannels([
			graphChannel("graph-one"),
		]);
		const captainCall = await persistModelCall(db, captainRequest("captain"), "captain", [
			captainGraphCreateToolCall(["worker_1"]),
		]);
		await appendGraphVersion(db, "graph_version_1", "worker_1");
		const graph = await appendGraphTurnAndCall(db, {
			graphVersionId: "graph_version_1",
			flowRunId: "flow_run_1",
			nodeRunId: "node_run_1",
			turnId: "turn_graph_1",
			attempt: 1,
			label: "graph_1",
		});

		expect(
			resolveModelCallChannel({
				scenario_input: scenarioInput,
				request: captainCall.request,
				call_context: captainCall.callContext,
				db,
			}),
		).toMatchObject({
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
		});
		expect(
			resolveModelCallChannel({
				scenario_input: scenarioInput,
				request: graph.request,
				call_context: graph.callContext,
				db,
			}),
		).toMatchObject({
			channel_id: "graph-one",
			channel_kind: "graph_ai_node",
			turn_ordinal: 1,
			call_ordinal: 1,
			graph: {
				graph_version_id: "graph_version_1",
				flow_run_id: "flow_run_1",
				node_run_id: "node_run_1",
				graph_node_id: "worker_1",
				node_attempt: 1,
			},
		});
	});

	it("reports a Graph runtime Actor expectation mismatch instead of treating Actor as a route selector", async () => {
		const db = await openCaptainSession();
		const scenarioInput = scenarioInputWithChannels(
			[
				{
					channel_id: "ordinary-worker",
					kind: "graph_ai_node",
					actor_key: "ordinary",
					graph_binding_id: CAPTAIN_GRAPH_BINDING_ID,
					graph_node_id: "worker_1",
					expected_actor_kind: "ordinary",
				},
			],
			"authoring",
			{
				actors: [
					{ actor_key: "captain", expected_kind: "captain" },
					{ actor_key: "ordinary", expected_kind: "ordinary" },
				],
			},
		);
		await appendGraphVersion(db, "graph_version_actor_mismatch", "worker_1");
		const graph = await appendGraphTurnAndCall(db, {
			graphVersionId: "graph_version_actor_mismatch",
			flowRunId: "flow_run_actor_mismatch",
			nodeRunId: "node_run_actor_mismatch",
			turnId: "turn_actor_mismatch",
			attempt: 1,
			label: "actor_mismatch",
		});

		expectResolverCode(
			() => resolve(db, scenarioInput, graph),
			"SELECTED_ACTOR_MISMATCH",
		);
	});

	it("routes two AINodes independently when durable ModelCalls arrive in inverse channel order", async () => {
		const db = await openCaptainSession();
		const scenarioInput = scenarioInputWithChannels(
			[graphChannel("node-a", "worker_a_1"), graphChannel("node-b", "worker_b_1")],
			"authoring",
			{ captainGraphNodeIds: ["worker_a_1", "worker_b_1"] },
		);
		await appendGraphVersionWithNodes(db, "graph_version_inverse", [
			"worker_a_1",
			"worker_b_1",
		]);
		await appendFlowRunStart(db, "graph_version_inverse", "flow_run_inverse");
		await appendGraphNodeTurn(db, {
			graphVersionId: "graph_version_inverse",
			flowRunId: "flow_run_inverse",
			nodeRunId: "node_run_inverse_a",
			turnId: "turn_inverse_a",
			graphNodeId: "worker_a_1",
			attempt: 1,
		});
		await appendGraphNodeTurn(db, {
			graphVersionId: "graph_version_inverse",
			flowRunId: "flow_run_inverse",
			nodeRunId: "node_run_inverse_b",
			turnId: "turn_inverse_b",
			graphNodeId: "worker_b_1",
			attempt: 1,
		});
		const firstAdapter = new DeferredCaptureAdapter();
		const firstChannelPromise = persistModelCallWithAdapter(
			db,
			firstAdapter,
			graphRequest({
				graphVersionId: "graph_version_inverse",
				flowRunId: "flow_run_inverse",
				nodeRunId: "node_run_inverse_a",
				turnId: "turn_inverse_a",
				graphNodeId: "worker_a_1",
				label: "inverse_a",
			}),
			"inverse_a",
		);
		await firstAdapter.entered;
		const secondAdapter = new DeferredCaptureAdapter();
		const secondChannelPromise = persistModelCallWithAdapter(
			db,
			secondAdapter,
			graphRequest({
				graphVersionId: "graph_version_inverse",
				flowRunId: "flow_run_inverse",
				nodeRunId: "node_run_inverse_b",
				turnId: "turn_inverse_b",
				graphNodeId: "worker_b_1",
				label: "inverse_b",
			}),
			"inverse_b",
		);
		await secondAdapter.entered;
		secondAdapter.complete();
		const secondChannelCall = await secondChannelPromise;
		firstAdapter.complete();
		const firstChannelCall = await firstChannelPromise;
		const startedOrder = (
			db.sqlite
				.prepare(
					`SELECT operation_id AS model_call_id
					 FROM events
					 WHERE event_type = 'operation.running'
					   AND operation_id IN (?, ?)
					 ORDER BY event_seq`,
				)
				.all("model_call_inverse_a", "model_call_inverse_b") as Array<{
				model_call_id: string;
			}>
		).map((row) => row.model_call_id);
		const terminalOrder = (
			db.sqlite
				.prepare(
					`SELECT operation_id AS model_call_id
					 FROM events
					 WHERE event_type = 'operation.terminal'
					   AND operation_id IN (?, ?)
					 ORDER BY event_seq`,
				)
				.all("model_call_inverse_a", "model_call_inverse_b") as Array<{
				model_call_id: string;
			}>
		).map((row) => row.model_call_id);
		expect(startedOrder).toEqual([
			"model_call_inverse_a",
			"model_call_inverse_b",
		]);
		expect(terminalOrder).toEqual([
			"model_call_inverse_b",
			"model_call_inverse_a",
		]);

		expect(resolve(db, scenarioInput, secondChannelCall)).toMatchObject({
			channel_id: "node-b",
			turn_ordinal: 1,
			call_ordinal: 1,
		});
		expect(resolve(db, scenarioInput, firstChannelCall)).toMatchObject({
			channel_id: "node-a",
			turn_ordinal: 1,
			call_ordinal: 1,
		});
	});

	it("keeps one stable node channel and advances its Turn ordinal across sequential runs and versions", async () => {
		const db = await openCaptainSession();
		const scenarioInput = scenarioInputWithChannels([
			graphChannel("stable-worker"),
		]);
		await appendGraphVersion(db, "graph_version_1", "worker_1");
		const first = await appendGraphTurnAndCall(db, {
			graphVersionId: "graph_version_1",
			flowRunId: "flow_run_v1_1",
			nodeRunId: "node_run_v1_1",
			turnId: "turn_z_first",
			attempt: 1,
			label: "v1_1",
		});
		const firstResolution = resolveReadOnly(db, scenarioInput, first);
		expect(firstResolution).toMatchObject({
			channel_id: "stable-worker",
			turn_ordinal: 1,
			call_ordinal: 1,
			graph: {
				graph_version_id: "graph_version_1",
				flow_run_id: "flow_run_v1_1",
				node_attempt: 1,
			},
		});

		const firstReady = db.sqlite
			.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?")
			.get(firstResolution.turn_id) as { ready_event_seq: number };
		db.transaction((tx) => {
			expect(
				pauseTurnAtSafeBoundaryInTx(
					tx,
					firstResolution.turn_id,
					"2026-07-14T00:00:03.100Z",
				),
			).toEqual({ status: "paused" });
			expect(
				continueTurnFromPauseInTx(
					tx,
					firstResolution.turn_id,
					"2026-07-14T00:00:03.200Z",
				),
			).toBe("queued");
		});
		startTurn(db, firstResolution.turn_id, "2026-07-14T00:00:03.300Z");
		const resumedReady = db.sqlite
			.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?")
			.get(firstResolution.turn_id) as { ready_event_seq: number };
		expect(resumedReady.ready_event_seq).toBeGreaterThan(
			firstReady.ready_event_seq,
		);
		expect(
			db.sqlite
				.prepare(
					`SELECT event_seq FROM events
					 WHERE subject_kind='turn' AND subject_id=?
					   AND event_type='turn.ready' ORDER BY event_seq`,
				)
				.all(firstResolution.turn_id),
		).toEqual([
			{ event_seq: firstReady.ready_event_seq },
			{ event_seq: resumedReady.ready_event_seq },
		]);
		expect(resolveReadOnly(db, scenarioInput, first)).toEqual(firstResolution);

		await finishFlow(db, "flow_run_v1_1", "graph_version_1");
		const firstTerminal = expectProductTerminalFlow(db, {
			flowRunId: "flow_run_v1_1",
			graphVersionId: "graph_version_1",
		});
		expect(readFlowRunSync(db, "flow_run_v1_1")).toMatchObject({
			status: "succeeded",
			active: false,
		});
		const second = await appendGraphTurnAndCall(db, {
			graphVersionId: "graph_version_1",
			flowRunId: "flow_run_v1_2",
			nodeRunId: "node_run_v1_2",
			turnId: "turn_m_second",
			attempt: 2,
			label: "v1_2",
		});
		const secondResolution = resolveReadOnly(db, scenarioInput, second);
		expect(secondResolution).toMatchObject({
			channel_id: "stable-worker",
			turn_ordinal: 2,
			call_ordinal: 1,
			graph: {
				graph_version_id: "graph_version_1",
				flow_run_id: "flow_run_v1_2",
				node_attempt: 2,
			},
		});
		expect(
			revalidateHistoricalModelCallChannel({
				scenario_input: scenarioInput,
				model_call_id: firstResolution.model_call_id,
				operation_id: firstResolution.operation_id,
				expected_resolution: firstResolution,
				db,
			}),
		).toEqual(firstResolution);
		expect(
			flowRunHistory(db).filter(
				(run) => run.graph_version_id === "graph_version_1",
			),
		).toEqual([
			{
				flow_run_id: "flow_run_v1_1",
				graph_version_id: "graph_version_1",
				status: "succeeded",
				active: 0,
			},
			{
				flow_run_id: "flow_run_v1_2",
				graph_version_id: "graph_version_1",
				status: "running",
				active: 1,
			},
		]);
		expect(secondResolution.graph?.flow_run_id).not.toBe(
			firstResolution.graph?.flow_run_id,
		);

		await finishFlow(db, "flow_run_v1_2", "graph_version_1");
		const secondTerminal = expectProductTerminalFlow(db, {
			flowRunId: "flow_run_v1_2",
			graphVersionId: "graph_version_1",
		});
		expect(readFlowRunSync(db, "flow_run_v1_2")).toMatchObject({
			status: "succeeded",
			active: false,
		});
		await appendGraphVersion(db, "graph_version_2", "worker_1");
		const third = await appendGraphTurnAndCall(db, {
			graphVersionId: "graph_version_2",
			flowRunId: "flow_run_v2_1",
			nodeRunId: "node_run_v2_1",
			turnId: "turn_a_third",
			attempt: 1,
			label: "v2_1",
		});
		const thirdResolution = resolveReadOnly(db, scenarioInput, third);
		expect(thirdResolution).toMatchObject({
			channel_id: "stable-worker",
			turn_ordinal: 3,
			call_ordinal: 1,
			graph: {
				graph_version_id: "graph_version_2",
				flow_run_id: "flow_run_v2_1",
				node_attempt: 1,
			},
		});
		expect(
			[firstResolution, secondResolution, thirdResolution].map(
				(resolution) => ({
					channel_id: resolution.channel_id,
					turn_ordinal: resolution.turn_ordinal,
					call_ordinal: resolution.call_ordinal,
				}),
			),
		).toEqual([
			{ channel_id: "stable-worker", turn_ordinal: 1, call_ordinal: 1 },
			{ channel_id: "stable-worker", turn_ordinal: 2, call_ordinal: 1 },
			{ channel_id: "stable-worker", turn_ordinal: 3, call_ordinal: 1 },
		]);
		expect(flowRunHistory(db)).toEqual([
			{
				flow_run_id: "flow_run_v1_1",
				graph_version_id: "graph_version_1",
				status: "succeeded",
				active: 0,
			},
			{
				flow_run_id: "flow_run_v1_2",
				graph_version_id: "graph_version_1",
				status: "succeeded",
				active: 0,
			},
			{
				flow_run_id: "flow_run_v2_1",
				graph_version_id: "graph_version_2",
				status: "running",
				active: 1,
			},
		]);
		expect(
			[firstResolution, secondResolution, thirdResolution].map(
				(resolution) => resolution.graph?.flow_run_id,
			),
		).toEqual(["flow_run_v1_1", "flow_run_v1_2", "flow_run_v2_1"]);
		expect(
			new Set([
				firstResolution.graph?.flow_run_id,
				secondResolution.graph?.flow_run_id,
				thirdResolution.graph?.flow_run_id,
			]).size,
		).toBe(3);
		expect(firstTerminal.eventSeq).toBeLessThan(
			flowRunStartEventSeq(db, "flow_run_v1_2"),
		);
		expect(secondTerminal.eventSeq).toBeLessThan(
			flowRunStartEventSeq(db, "flow_run_v2_1"),
		);
		const beforeHistoryRead = durableStateSnapshot(db);
		const beforeHistoryReadChanges = totalChanges(db);
		for (const resolution of [firstResolution, secondResolution]) {
			expect(
				revalidateHistoricalModelCallChannel({
					scenario_input: scenarioInput,
					model_call_id: resolution.model_call_id,
					operation_id: resolution.operation_id,
					expected_resolution: resolution,
					db,
				}),
			).toEqual(resolution);
		}
		expect(
			db.sqlite
				.prepare(
					`SELECT turn_id, conversation_id, turn_ordinal FROM turns
					 WHERE turn_id IN (?, ?, ?) ORDER BY turn_id DESC`,
				)
				.all(
					firstResolution.turn_id,
					secondResolution.turn_id,
					thirdResolution.turn_id,
				),
		).toEqual([
			{
				turn_id: "turn_z_first",
				conversation_id: "conversation_node_run_v1_1",
				turn_ordinal: 1,
			},
			{
				turn_id: "turn_m_second",
				conversation_id: "conversation_node_run_v1_2",
				turn_ordinal: 1,
			},
			{
				turn_id: "turn_a_third",
				conversation_id: "conversation_node_run_v2_1",
				turn_ordinal: 1,
			},
		]);
		expect(readFlowRunSync(db, "flow_run_v1_1")?.status).toBe("succeeded");
		expect(readFlowRunSync(db, "flow_run_v1_2")?.status).toBe("succeeded");
		expect(readFlowRunSync(db, "flow_run_v2_1")?.status).toBe("running");
		expect(totalChanges(db)).toBe(beforeHistoryReadChanges);
		expect(durableStateSnapshot(db)).toBe(beforeHistoryRead);
	});

	it("fails closed for missing identity, exact persisted coordinates, and strict undeclared channels", async () => {
		const db = await openCaptainSession();
		const scenarioInput = captainScenarioInput("authoring");
		const call = await persistModelCall(
			db,
			captainRequest("negative"),
			"negative",
		);

		expectResolverCode(
			() =>
				resolveModelCallChannel({
					scenario_input: scenarioInput,
					request: call.request,
					db,
				}),
			"MISSING_CALL_CONTEXT",
		);
		expectResolverCode(
			() =>
				resolveModelCallChannel({
					scenario_input: scenarioInput,
					request: call.request,
					call_context: {
						model_call_id: "model_call_missing",
						operation_id: "operation_missing",
					},
					db,
				}),
			"MODEL_CALL_NOT_FOUND",
		);
		expectResolverCode(
			() =>
				resolveModelCallChannel({
					scenario_input: scenarioInput,
					request: call.request,
					call_context: {
						...call.callContext,
						operation_id: "operation_wrong",
					},
					db,
				}),
			"OPERATION_ID_MISMATCH",
		);
		expectResolverCode(
			() =>
				resolveModelCallChannel({
					scenario_input: scenarioInput,
					request: {
						...call.request,
						model: { ...call.request.model, model_id: "wrong-model" },
					},
					call_context: call.callContext,
					db,
				}),
			"REQUEST_MODEL_MISMATCH",
		);
		expectResolverCode(
			() =>
				resolveModelCallChannel({
					scenario_input: scenarioInput,
					request: {
						...call.request,
						model: { ...call.request.model, provider_id: "wrong-provider" },
					},
					call_context: call.callContext,
					db,
				}),
			"REQUEST_MODEL_MISMATCH",
		);
		expectResolverCode(
			() =>
				resolveModelCallChannel({
					scenario_input: scenarioInput,
					request: {
						...call.request,
						provenance: {
							...call.request.provenance,
							graph_node_id: "request_only_node",
						},
					},
					call_context: call.callContext,
					db,
				}),
			"REQUEST_PROVENANCE_MISMATCH",
		);

		const strictDb = await openCaptainSession();
		await appendGraphVersion(strictDb, "graph_version_strict", "worker_1");
		const undeclared = await appendGraphTurnAndCall(strictDb, {
			graphVersionId: "graph_version_strict",
			flowRunId: "flow_run_strict",
			nodeRunId: "node_run_strict",
			turnId: "turn_strict_graph",
			attempt: 1,
			label: "strict_graph",
		});
		expectResolverCode(
			() => resolve(strictDb, captainScenarioInput("strict_ready"), undeclared),
			"UNDECLARED_STRICT_CHANNEL",
		);
	});
});

async function openCaptainSession(): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-replay-resolver-"));
	temporaryRoots.push(root);
	const opened = await openSessionDb({
		session_id: "session_resolver",
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	ensureCaptainActorConversation(opened.db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
		created_at: "2026-07-14T00:00:00.000Z",
	});
	opened.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "item_captain_1",
			conversation_id: "conversation_captain",
			item_kind: "user_input",
			text_body: "Resolve the first Captain prompt.",
			created_at: "2026-07-14T00:00:00.000Z",
		});
		createTurnInTx(tx, {
			turn_id: "turn_captain_1",
			conversation_id: "conversation_captain",
			input_item_id: item.item_id,
			actor_id: "actor_captain",
			created_at: "2026-07-14T00:00:00.000Z",
		});
	});
	startTurn(opened.db, "turn_captain_1", "2026-07-14T00:00:00.000Z");
	return opened.db;
}

function captainScenarioInput(inputState: "authoring" | "strict_ready") {
	return scenarioInputWithChannels([], inputState);
}

function scenarioInputWithChannels(
	additionalChannels: readonly Record<string, unknown>[],
	inputState: "authoring" | "strict_ready" = "authoring",
	options: {
		actors?: readonly Record<string, unknown>[];
		captainGraphNodeIds?: readonly string[];
	} = {},
): LoadedScenarioInput {
	const captainResponse = {
		entry_id: "response-captain-1",
		channel_id: "captain",
		turn_ordinal: 1,
		call_ordinal: 1,
		kind: "model_response",
		role: "assistant",
		content: null,
		tool_calls: [
			captainGraphCreateToolCall(options.captainGraphNodeIds ?? ["worker_1"]),
		],
	};
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "Resolver fixture",
			description: "Resolve persisted runtime channels.",
			classification: "large_visual_scenario",
			input_state: inputState,
			workspace: { seed_files: [] },
			graph_bindings: [
				{
					binding_id: CAPTAIN_GRAPH_BINDING_ID,
					source: {
						kind: "captain_graph_create_tool_result",
						captain_channel_id: "captain",
						turn_ordinal: 1,
						call_ordinal: 1,
						tool_call_id: CAPTAIN_GRAPH_CREATE_TOOL_CALL_ID,
					},
				},
			],
			actors: options.actors ?? [{ actor_key: "captain", expected_kind: "captain" }],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				...additionalChannels,
			],
			actions: [
				{
					action_id: "session-create-01",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "Resolver fixture" },
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
				{
					action_id: "captain-turn-01",
					kind: "captain.prompt.submit",
					message_entry_id: "message-captain-1",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: { required_story: ["resolver fixture"] },
		}),
		[
			{
				entry_id: "message-captain-1",
				channel_id: "captain",
				turn_ordinal: 1,
				kind: "message",
				role: "user",
				content: "Resolve the durable request.",
			},
			captainResponse,
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

function graphChannel(
	channelId: string,
	graphNodeId = "worker_1",
): Record<string, unknown> {
	return {
		channel_id: channelId,
		kind: "graph_ai_node",
		actor_key: "captain",
		graph_binding_id: CAPTAIN_GRAPH_BINDING_ID,
		graph_node_id: graphNodeId,
	};
}

function captainGraphCreateToolCall(
	graphNodeIds: readonly string[],
): ModelToolCall {
	return {
		tool_call_id: CAPTAIN_GRAPH_CREATE_TOOL_CALL_ID,
		tool_id: "tool:graph.create",
		arguments_json: graphSourceArgs(captainGraphRevision(graphNodeIds)),
	};
}

function captainGraphUpdateToolCall(input: {
	graphId: string;
	basePreviewId: string;
	basePreviewHash: string;
	graphNodeIds: readonly string[];
	graphVersionId: string;
}): ModelToolCall {
	return {
		tool_call_id: `call_captain_graph_update_${input.graphVersionId}`,
		tool_id: "tool:graph.update",
		arguments_json: assertJsonSafe({
			base: input.basePreviewId,
			...graphSourceArgs(captainGraphRevision(input.graphNodeIds)),
		}),
	};
}

function captainGraphRevision(
	graphNodeIds: readonly string[],
): AuthoredGraphRevision {
	return {
		name: "Resolver fixture Graph",
		execution_profile: {
			rerun: "safe" as const,
			recovery: "resume" as const,
			reason: "The resolver fixture is deterministic and local.",
		},
		draft_graph: draftGraphForNodes(graphNodeIds),
	};
}

function draftGraphForNodes(graphNodeIds: readonly string[]): DraftGraph {
	const builder = createGraphFixtureBuilder().start("start_1");
	for (const graphNodeId of graphNodeIds) {
		builder.aiNode(graphNodeId, {
			initial_prompt: "Resolve exact runtime lineage.",
			context_mode: "fresh",
		});
	}
	builder.end("end_1");
	const ordered = ["start_1", ...graphNodeIds, "end_1"];
	for (let index = 0; index < ordered.length - 1; index += 1) {
		builder.edge(
			`edge_${ordered[index]}_${ordered[index + 1]}`, ordered[index]!, ordered[index + 1]!,
		);
	}
	return builder.build();
}

function captainRequest(label: string): ModelRequest {
	return captainRequestForTurn(label, "turn_captain_1");
}

function captainRequestForTurn(label: string, turnId: string): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: "resolver" },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				text: `Resolve ${label}.`,
			},
		],
		provenance: {
			session_id: "session_resolver",
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: turnId,
		},
	};
}

function graphRequest(input: {
	graphVersionId: string;
	flowRunId: string;
	nodeRunId: string;
	turnId: string;
	graphNodeId?: string;
	label: string;
}): ModelRequest {
	return {
		...captainRequest(input.label),
		provenance: {
			session_id: "session_resolver",
			conversation_id: graphConversationId(input.nodeRunId),
			turn_id: input.turnId,
			flow_run_id: input.flowRunId,
			node_run_id: input.nodeRunId,
			graph_version_id: input.graphVersionId,
			graph_node_id: input.graphNodeId ?? "worker_1",
		},
	};
}

async function appendGraphVersion(
	db: SessionDbHandle,
	graphVersionId: string,
	graphNodeId: string,
): Promise<void> {
	return appendGraphVersionWithNodes(db, graphVersionId, [graphNodeId]);
}

async function appendGraphVersionWithNodes(
	db: SessionDbHandle,
	graphVersionId: string,
	graphNodeIds: readonly string[],
): Promise<void> {
	const occurredAt = "2026-07-14T00:00:00.000Z";
	const actor = {
		actor_id: "actor_captain",
		actor_kind: "captain" as const,
		captain_capability: true,
	};
	const existingGraph = db.sqlite
		.prepare(
			"SELECT graph_id FROM graphs ORDER BY created_at, graph_id LIMIT 1",
		)
		.get() as { graph_id: string } | undefined;
	let captainTurnId: string;
	let captainModelCallId: string;
	let graphToolCall: ModelToolCall;
	let toolInvocationId: string;
	if (!existingGraph) {
		captainTurnId = "turn_captain_1";
		graphToolCall = captainGraphCreateToolCall(graphNodeIds);
		toolInvocationId = "tool_invocation_captain_graph_create";
		const stored = db.sqlite
			.prepare(
					"SELECT model_call_id FROM model_calls WHERE turn_id = ? ORDER BY call_ordinal LIMIT 1",
			)
			.get(captainTurnId) as { model_call_id: string } | undefined;
		if (stored) {
			captainModelCallId = stored.model_call_id;
		} else {
			const persisted = await persistModelCall(
				db,
				captainRequest("graph create"),
				"captain_graph_create",
				[graphToolCall],
			);
			captainModelCallId = persisted.callContext.model_call_id;
		}
	} else {
		const base = await resolverPreviewStore(db).readLatestByGraph(
			existingGraph.graph_id,
		);
		if (!base) throw new Error("Resolver Graph has no base Preview.");
		captainTurnId = `turn_captain_graph_update_${graphVersionId}`;
		const activeCaptainTurn = db.sqlite
			.prepare(
				`SELECT turn_id, status FROM turns
				 WHERE actor_id='actor_captain'
				   AND status NOT IN ('completed','failed','cancelled','interrupted')`,
			)
			.get() as { turn_id: string; status: string } | undefined;
		if (activeCaptainTurn) {
			if (activeCaptainTurn.status === "queued") {
				startTurn(db, activeCaptainTurn.turn_id, occurredAt);
			}
			terminalizeTurn(db, {
				turn_id: activeCaptainTurn.turn_id,
				status: "completed",
				terminal_at: occurredAt,
			});
		}
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: `item_${captainTurnId}`,
				conversation_id: "conversation_captain",
				item_kind: "user_input",
				text_body: `Update ${graphVersionId}.`,
				created_at: occurredAt,
			});
			createTurnInTx(tx, {
				turn_id: captainTurnId,
				conversation_id: "conversation_captain",
				input_item_id: item.item_id,
				actor_id: "actor_captain",
				created_at: occurredAt,
			});
		});
		startTurn(db, captainTurnId, occurredAt);
		graphToolCall = captainGraphUpdateToolCall({
			graphId: existingGraph.graph_id,
			basePreviewId: base.graph_preview_id,
			basePreviewHash: base.preview_hash,
			graphNodeIds,
			graphVersionId,
		});
		toolInvocationId = `tool_invocation_captain_graph_update_${graphVersionId}`;
		const persisted = await persistModelCall(
			db,
			captainRequestForTurn(`graph update ${graphVersionId}`, captainTurnId),
			`captain_graph_update_${graphVersionId}`,
			[graphToolCall],
		);
		captainModelCallId = persisted.callContext.model_call_id;
	}
	const requester = {
		kind: "captain_tool" as const,
		captain_conversation_id: "conversation_captain",
		captain_turn_id: captainTurnId,
		tool_invocation_id: toolInvocationId,
	};
	const revisionService = createGraphRevisionService({
		db,
		projectRoot: db.session.project_root,
		graphPreviewStore: resolverPreviewStore(db),
		now: () => occurredAt,
	});
	const sourceHandler = createCaptainGraphToolRuntime().capability.handlers?.find(
		(handler) => handler.spec.tool_id === graphToolCall.tool_id,
	);
	if (!sourceHandler) {
		throw new Error(`Captain ${graphToolCall.tool_id} handler is missing.`);
	}
	let resolvedPreview: GraphPreviewRecord | undefined;
	const graphHandler = {
		...sourceHandler,
		async execute(rawInput: JsonValue, context: ToolExecutionContext) {
			const exactRequester = {
				...requester,
				tool_invocation_id: context.tool_invocation_id,
			};
			const args = existingGraph ? GraphSourceUpdateArgsSchema.parse(rawInput) : GraphSourceCreateArgsSchema.parse(rawInput);
			const parsed = parseGraphSource(args.source ?? "");
			if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
			const base = existingGraph ? await resolverPreviewStore(db).readLatestByGraph(existingGraph.graph_id) : undefined;
			const result = existingGraph
				? await revisionService.update({
						graph_id: existingGraph.graph_id, base_preview_id: base!.graph_preview_id, base_preview_hash: base!.preview_hash, revision: parsed.revision,
						requester: exactRequester,
						actor,
						created_by_model_call_id: captainModelCallId,
					})
				: await revisionService.create({
						revision: parsed.revision,
						coordinate: {
							captain_turn_ordinal: 1,
							captain_model_call_ordinal: 1,
							model_tool_call_ordinal: 1,
						},
						requester: exactRequester,
						actor,
						created_by_model_call_id: captainModelCallId,
					});
			resolvedPreview = result.preview;
			return {
				ok: true,
				summary: existingGraph
					? "Graph revision updated."
					: "Graph revision created.",
				structured: {
					graph_id: result.graph.graph_id,
					graph_preview_id: result.preview.graph_preview_id,
					preview_hash: result.preview.preview_hash,
					revision_ordinal: result.preview.revision_ordinal,
					name: result.preview.name,
					execution_profile: result.preview.execution_profile,
				},
			};
		},
	};
	const toolService = createToolInvocationService({
		registry: createToolRegistry([graphHandler]),
		persistence: createStorageToolInvocationPersistence({
			db,
			now: () => occurredAt,
		}),
	});
	const execution = await toolService.invokeModelToolCall({
		tool_call: graphToolCall,
		surface: "captain_agent_tool_call",
		provenance: {
			session_id: db.session.session_id,
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: captainTurnId,
			model_call_id: captainModelCallId,
		},
		effectivePolicy: resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "captain_agent",
			actorId: "actor_captain",
			now: () => occurredAt,
		}).effectivePolicy,
		tool_invocation_id: toolInvocationId,
		operation_id: toolInvocationId,
	});
	if (!execution.result.ok) {
		throw new Error(
			`Captain ${graphToolCall.tool_id} failed: ${execution.result.summary}`,
		);
	}
	const structured = execution.result.structured;
	const graphId =
		structured && typeof structured === "object" && !Array.isArray(structured)
			? structured.graph_id
			: undefined;
	const previewId =
		structured && typeof structured === "object" && !Array.isArray(structured)
			? structured.graph_preview_id
			: undefined;
	if (typeof graphId !== "string" || typeof previewId !== "string") {
		throw new Error(
			`Captain ${graphToolCall.tool_id} returned no exact Graph Preview identity.`,
		);
	}
	const preview = resolvedPreview as GraphPreviewRecord | undefined;
	if (
		!preview ||
		preview.graph_id !== graphId ||
		preview.graph_preview_id !== previewId
	) {
		throw new Error("Resolver transient Graph Preview is inconsistent.");
	}
	const graphDocument = {
		name: preview.name,
		execution_profile: preview.execution_profile,
		graph: preview.graph_payload,
	};
	if (existingGraph) {
		createGraphSnapshot(db, {
			graph_id: preview.graph_id,
			graph_snapshot_id: graphVersionId,
			graph_json: graphDocument,
			select: true,
			created_at: occurredAt,
		});
	} else {
		createGraphWithSnapshot(db, {
			graph_id: preview.graph_id,
			graph_snapshot_id: graphVersionId,
			graph_json: graphDocument,
			created_at: occurredAt,
		});
	}
	await resolverPreviewStore(db).markConfirmed(
		preview.graph_preview_id,
		graphVersionId,
		occurredAt,
	);
}

async function appendGraphTurnAndCall(
	db: SessionDbHandle,
	input: {
		graphVersionId: string;
		flowRunId: string;
		nodeRunId: string;
		turnId: string;
		attempt: number;
		label: string;
	},
) {
	await appendFlowRunStart(db, input.graphVersionId, input.flowRunId);
	await appendGraphNodeTurn(db, { ...input, graphNodeId: "worker_1" });
	return persistModelCall(db, graphRequest({ ...input }), input.label);
}

async function appendFlowRunStart(
	db: SessionDbHandle,
	graphVersionId: string,
	flowRunId: string,
): Promise<void> {
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphVersionId,
		created_at: "2026-07-14T00:00:01.000Z",
	});
	markFlowRunRunning(db, flowRunId, "2026-07-14T00:00:01.000Z");
}

async function appendGraphNodeTurn(
	db: SessionDbHandle,
	input: {
		graphVersionId: string;
		flowRunId: string;
		nodeRunId: string;
		turnId: string;
		graphNodeId: string;
		attempt: number;
	},
): Promise<void> {
	const conversationId = graphConversationId(input.nodeRunId);
	createNodeRun(db, {
		node_run_id: input.nodeRunId,
		flow_run_id: input.flowRunId,
		graph_node_id: input.graphNodeId,
		attempt: input.attempt,
		status: "ready",
		created_at: "2026-07-14T00:00:02.000Z",
	});
	startNodeRun(db, input.nodeRunId, "2026-07-14T00:00:02.000Z");
	createAINodeTurn(db, {
		node_run_id: input.nodeRunId,
		prompt: `Run ${input.graphNodeId}.`,
		conversation_id: conversationId,
		input_item_id: `item_${input.turnId}`,
		turn_id: input.turnId,
		created_at: "2026-07-14T00:00:03.000Z",
	});
}

function graphConversationId(nodeRunId: string): string {
	return `conversation_${nodeRunId}`;
}

async function finishFlow(
	db: SessionDbHandle,
	flowRunId: string,
	graphVersionId: string,
): Promise<void> {
	const flowRun = db.sqlite
		.prepare(
			"SELECT graph_snapshot_id, status FROM flow_runs WHERE flow_run_id=?",
		)
		.get(flowRunId) as
		| { graph_snapshot_id: string; status: string }
		| undefined;
	if (!flowRun || flowRun.graph_snapshot_id !== graphVersionId) {
		throw new Error(
			`FlowRun ${flowRunId} is missing its expected GraphSnapshot.`,
		);
	}
	if (flowRun.status !== "running") {
		throw new Error(
			`FlowRun ${flowRunId} has unsupported fixture status ${flowRun.status}.`,
		);
	}
	const owner = db.sqlite
		.prepare(
			`SELECT turn.turn_id, turn.node_run_id
			 FROM turns turn
			 JOIN node_runs node ON node.node_run_id=turn.node_run_id
			 WHERE node.flow_run_id=?`,
		)
		.get(flowRunId) as
		| { turn_id: string; node_run_id: string }
		| undefined;
	if (!owner) throw new Error(`FlowRun ${flowRunId} has no AINode Turn.`);
	const terminalAt = "2026-07-14T00:00:04.000Z";
	completeAINodeTurn(db, {
		turn_id: owner.turn_id,
		node_run_id: owner.node_run_id,
		result: { text: `Completed ${flowRunId}.` },
		node_result_id: `node_result_${flowRunId}`,
		terminal_at: terminalAt,
	});
	terminalizeFlowRun(db, {
		flow_run_id: flowRunId,
		status: "succeeded",
		terminal_at: terminalAt,
	});
	const terminal = readFlowRunSync(db, flowRunId);
	if (
		!terminal ||
		terminal.graph_version_id !== graphVersionId ||
		terminal.status !== "succeeded" ||
		terminal.active
	) {
		throw new Error(
			`FlowRun ${flowRunId} did not reach product terminal state.`,
		);
	}
}

function resolveReadOnly(
	db: SessionDbHandle,
	scenarioInput: LoadedScenarioInput,
	call: { request: ModelRequest; callContext: ModelAdapterCallContext },
) {
	const before = durableStateSnapshot(db);
	const beforeChanges = totalChanges(db);
	try {
		return resolve(db, scenarioInput, call);
	} finally {
		expect(totalChanges(db)).toBe(beforeChanges);
		expect(durableStateSnapshot(db)).toBe(before);
	}
}

function expectProductTerminalFlow(
	db: SessionDbHandle,
	input: { flowRunId: string; graphVersionId: string },
): { eventSeq: number } {
	const events = db.sqlite
		.prepare(
			`SELECT event_seq, occurred_at, subject_kind, subject_id, payload_json
			 FROM events
			 WHERE event_type='flow_run.terminal'
			   AND subject_kind='flow_run' AND subject_id=?
			 ORDER BY event_seq`,
		)
		.all(input.flowRunId) as Array<{
		event_seq: number;
		occurred_at: string;
		subject_kind: string;
		subject_id: string;
		payload_json: string;
	}>;
	expect(events).toHaveLength(1);
	const terminal = events[0]!;
	expect(terminal).toMatchObject({
		subject_kind: "flow_run",
		subject_id: input.flowRunId,
	});
	expect(JSON.parse(terminal.payload_json)).toEqual({ status: "succeeded" });
	const projection = db.sqlite
		.prepare(
			`SELECT graph_snapshot_id, status, terminal_at
			 FROM flow_runs WHERE flow_run_id = ?`,
		)
		.get(input.flowRunId) as {
		graph_snapshot_id: string;
		status: string;
		terminal_at: string | null;
	};
	expect(projection).toMatchObject({
		graph_snapshot_id: input.graphVersionId,
		status: "succeeded",
		terminal_at: terminal.occurred_at,
	});
	return { eventSeq: terminal.event_seq };
}

function flowRunHistory(db: SessionDbHandle): Array<{
	flow_run_id: string;
	graph_version_id: string;
	status: string;
	active: number;
}> {
	return db.sqlite
		.prepare(
			`SELECT flow_run_id, graph_snapshot_id AS graph_version_id, status,
			        CASE WHEN status IN ('succeeded','failed','cancelled','interrupted')
			             THEN 0 ELSE 1 END AS active
			 FROM flow_runs ORDER BY flow_run_id`,
		)
		.all() as Array<{
		flow_run_id: string;
		graph_version_id: string;
		status: string;
		active: number;
	}>;
}

function flowRunStartEventSeq(db: SessionDbHandle, flowRunId: string): number {
	const row = db.sqlite
		.prepare(
			`SELECT event_seq FROM events
			 WHERE event_type='flow_run.running'
			   AND subject_kind='flow_run' AND subject_id=?`,
		)
		.get(flowRunId) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing FlowRun start for ${flowRunId}.`);
	return row.event_seq;
}

function durableStateSnapshot(db: SessionDbHandle): string {
	const tables = db.sqlite
		.prepare(
			`SELECT name FROM sqlite_schema
			 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
			 ORDER BY name`,
		)
		.all() as Array<{ name: string }>;
	return JSON.stringify(
		Object.fromEntries(
			tables.map(({ name }) => {
				const quoted = `"${name.replaceAll('"', '""')}"`;
				return [
					name,
					db.sqlite.prepare(`SELECT * FROM ${quoted} ORDER BY 1`).all(),
				];
			}),
		),
	);
}

function totalChanges(db: SessionDbHandle): number {
	return (
		db.sqlite.prepare("SELECT total_changes() AS value").get() as {
			value: number;
		}
	).value;
}

function resolve(
	db: SessionDbHandle,
	scenarioInput: LoadedScenarioInput,
	call: { request: ModelRequest; callContext: ModelAdapterCallContext },
) {
	return resolveModelCallChannel({
		scenario_input: scenarioInput,
		request: call.request,
		call_context: call.callContext,
		db,
	});
}

function sqliteTableNames(db: SessionDbHandle): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
			)
			.all() as { name: string }[]
	).map((row) => row.name);
}

function tableCount(db: SessionDbHandle, table: "model_calls"): number {
	return (
		db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
			count: number;
		}
	).count;
}

function expectResolverCode(run: () => unknown, code: string): void {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ModelCallChannelResolverError);
		expect((error as ModelCallChannelResolverError).code).toBe(code);
		return;
	}
	throw new Error(`Expected resolver error ${code}.`);
}

async function persistModelCall(
	db: SessionDbHandle,
	request: ModelRequest,
	label: string,
	toolCalls: readonly ModelToolCall[] = [],
): Promise<{ request: ModelRequest; callContext: ModelAdapterCallContext }> {
	const adapter = new CaptureAdapter(toolCalls);
	return persistModelCallWithAdapter(db, adapter, request, label);
}

async function persistModelCallWithAdapter(
	db: SessionDbHandle,
	adapter: CaptureAdapter | DeferredCaptureAdapter,
	request: ModelRequest,
	label: string,
): Promise<{ request: ModelRequest; callContext: ModelAdapterCallContext }> {
	await generateDurableModel({
		request,
		adapter,
		persistence: createStorageModelCallPersistence({ db }),
			execution: {
				model_call_id: `model_call_${label}`,
				operation_id: `model_call_${label}`,
			},
		persistProviderDebugPayloads: false,
	});
	const input = adapter.inputs[0];
	if (!input) throw new Error("Expected one adapter input.");
	return {
		request: input.request,
		callContext: Reflect.get(input, "call_context") as ModelAdapterCallContext,
	};
}

class DeferredCaptureAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly inputs: AdapterStreamInput[] = [];
	readonly entered: Promise<void>;
	private readonly released: Promise<void>;
	private markEntered: () => void = () => undefined;
	private release: () => void = () => undefined;

	constructor() {
		this.entered = new Promise((resolve) => {
			this.markEntered = resolve;
		});
		this.released = new Promise((resolve) => {
			this.release = resolve;
		});
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return modelCapabilities();
	}

	complete(): void {
		this.release();
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.inputs.push(input);
		this.markEntered();
		await this.released;
		yield {
			kind: "completed",
			response: { status: "completed", stop_reason: "stop" },
		};
	}
}

class CaptureAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly inputs: AdapterStreamInput[] = [];

	constructor(private readonly toolCalls: readonly ModelToolCall[] = []) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return modelCapabilities();
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.inputs.push(input);
		for (const toolCall of this.toolCalls) {
			yield {
				kind: "tool_call_completed",
				tool_call: toolCall,
			};
		}
		yield {
			kind: "completed",
			response: {
				status: "completed",
				stop_reason: this.toolCalls.length > 0 ? "tool_calls" : "stop",
			},
		};
	}
}

function modelCapabilities(): ModelCapabilities {
	return {};
}
