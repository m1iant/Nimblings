import { ensureWorkspaceStoragePaths } from "../../../../../config";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import * as storageBarrel from "../../../../../storage";
import {
	completeAgentChildRound,
	spawnAgentChild,
	spawnAgentChildInTx,
} from "../../../../../storage/agents/agentSpawnFactOwner";
import {
	linkAcceptedUserInputArtifactInTx,
	linkNormalizedArtifactInTx,
} from "../../../../../storage/operations/artifactLinkFactOwner";
import {
	type ArtifactStoreFailurePoint,
	setArtifactStoreFailureInjectorForTesting,
} from "../../../../../storage/operations/artifactStore";
import {
	applyQueuedCommand,
	setCommandStoreFailureInjectorForTesting,
	submitCommand,
	submitCommandWithAcceptedUserInputArtifacts,
} from "../../../../../storage/commands/commandStore";
import {
	createActorConversation,
	createActorConversationInTx,
} from "../../../../../storage/agents/actorWriter";
import {
	closeConversation,
} from "../../../../../storage/conversations/conversationWriter";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
	interruptSettledTurnForRecovery,
	interruptSettledTurnForRecoveryInTx,
	settleTurnPaused,
	startTurn,
	terminalizeTurn,
	terminalizeTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../../storage/operations/operationWriter";
import {
	completeModelCall,
	completeModelCallInTx,
	startModelCall,
	startModelCallInTx,
} from "../../../../../storage/operations/modelCallWriter";
import {
	completeToolInvocation,
	completeToolInvocationInTx,
	startToolInvocation,
	startToolInvocationInTx,
} from "../../../../../storage/operations/toolInvocationWriter";
import {
	startInputRequest,
} from "../../../../../storage/commands/inputRequestWriter";
import {
	completeManagedShell,
	completeTypeScriptExecution,
	markManagedShellRunning,
	publishArtifact,
	publishArtifactInTx,
	startManagedShell,
	startTypeScriptExecution,
} from "../../../../../storage/operations/executionArtifactFactOwner";
import {
	createGraphSnapshot,
	createGraphWithSnapshot,
} from "../../../../../storage/graphs/graphSnapshotWriter";
import {
	createFlowRun,
	createFlowRunInTx,
	settleFlowRunPausedWithParkedReadyNode,
	markFlowRunRunning,
} from "../../../../../storage/flowRuns/flowRunWriter";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	createNodeRun,
	createNodeRunInTx,
	startNodeRun,
} from "../../../../../storage/flowRuns/nodeRunWriter";
import { resultArtifactId } from "../../../../../storage";
import {
	publishNodeResult,
	setGraphFlowFactOwnerFailureInjectorForTesting,
	writeFlowRunVariable,
} from "../../../../../storage/flowRuns/nodeResultWriter";
import {
	recordGuardFacts,
} from "../../../../../storage/flowRuns/guardCheckWriter";
import { interruptSettledFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { closeSessionDb, openSessionDb } from "../../../../../storage/sessions/sessionDb";
import { insertEventInTx } from "../../../../../storage/eventInsert";
import {
	prepareToolResultItemInTx,
} from "../../../../../storage/operations/toolResultItemWriter";
import {
	readNormalizedToolResultItemSync,
} from "../../../../../storage/operations/toolResultItemReader";
import type { JsonObject } from "../../../../../core";
import type { SessionDbHandle } from "../../../../../storage/types";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import { testTime } from "../../../../support/common/testTime";

const at = "2099-08-30T01:00:00.000Z";
const roots: string[] = [];
const handles: SessionDbHandle[] = [];

afterEach(async () => {
	setCommandStoreFailureInjectorForTesting(null);
	setGraphFlowFactOwnerFailureInjectorForTesting(null);
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, testTime(30_000));

describe("fresh production fact owners", () => {
	it("keeps normalized Event and ordered InTx primitives off the public storage barrel", () => {
		// Identity, not names: a renamed or moved internal writer is still caught,
		// and the import above fails type checking if it disappears.
		const publicValues = new Set<unknown>(Object.values(storageBarrel));
		for (const internalWrite of [
			insertEventInTx,
			spawnAgentChildInTx,
			appendAcceptedItemInTx,
			completeModelCallInTx,
			completeToolInvocationInTx,
			createActorConversationInTx,
			createTurnInTx,
			interruptSettledTurnForRecoveryInTx,
			startModelCallInTx,
			startToolInvocationInTx,
			terminalizeTurnInTx,
			transitionOperationRunningInTx,
			publishArtifactInTx,
			createFlowRunInTx,
			createNodeRunInTx,
		]) {
			expect(publicValues.has(internalWrite), internalWrite.name).toBe(false);
		}
	});

	it("fails ordered Command and Graph/Flow owners closed without BEGIN IMMEDIATE", async () => {
		const db = await freshDb("immediate_required");
		createActorConversation(db, {
			actor_id: "immediate_captain",
			actor_kind: "captain",
			conversation_id: "immediate_conversation",
			created_at: at,
		});
		const graph = graphFixture(db);
		const withoutImmediate = sessionHandleWithoutImmediate(db);
		const before = {
			commands: rows(db, "commands").length,
			items: rows(db, "conversation_items").length,
			flows: rows(db, "flow_runs").length,
			events: rows(db, "events").length,
		};

		expect(() =>
			submitCommand(withoutImmediate, {
				client_command_id: "immediate_command",
				command_type: "captain.send_message",
				conversation_id: "immediate_conversation",
				input: { text: "must not downgrade" },
				server_ids: {
					command_id: "immediate_command_row",
					input_item_id: "immediate_item",
				},
				now: at,
			}),
		).toThrow("BEGIN IMMEDIATE for the normalized Command owner");
		expect(() =>
			createFlowRun(withoutImmediate, {
				flow_run_id: "immediate_flow",
				graph_snapshot_id: graph.graph_snapshot_id,
				created_at: at,
			}),
		).toThrow("BEGIN IMMEDIATE for the normalized Graph/Flow owner");
		expect({
			commands: rows(db, "commands").length,
			items: rows(db, "conversation_items").length,
			flows: rows(db, "flow_runs").length,
			events: rows(db, "events").length,
		}).toEqual(before);
		assertIntegrity(db);
	});

	it("owns Graph/Snapshot, Flow/Node/result/output/variable/guard and minimal Events", async () => {
		const db = await freshDb("graph_flow");
		const graph = graphFixture(db);
		const flowRun = createFlowRun(db, {
			flow_run_id: "flow",
			graph_snapshot_id: graph.graph_snapshot_id,
		});
		markFlowRunRunning(db, flowRun.flow_run_id, at);
		const node = createNodeRun(db, {
			node_run_id: "node",
			flow_run_id: flowRun.flow_run_id,
			graph_node_id: "node",
			status: "ready",
			created_at: at,
		});
		startNodeRun(db, node.node_run_id, at);
		const output = createNodeRun(db, {
			node_run_id: "output",
			flow_run_id: flowRun.flow_run_id,
			graph_node_id: "output",
			status: "ready",
			created_at: at,
		});
		startNodeRun(db, output.node_run_id, at);
		writeFlowRunVariable(db, {
			flow_run_id: flowRun.flow_run_id,
			variable_name: "answer",
			is_set: true,
			value: { value: 42 },
			node_run_id: node.node_run_id,
		});
		recordGuardFacts(db, {
			node_run_id: node.node_run_id,
			guard_check_id: "guard",
			guard_id: "input_guard",
			outcome: "passed",
			result: { ok: true },
			policy: {
				policy_decision_id: "policy",
				policy_id: "policy:node",
				outcome: "allowed",
				reason_code: "allow",
			},
			created_at: at,
		});
		publishNodeResult(db, {
			node_result_id: "result",
			node_run_id: node.node_run_id,
			value: { kind: "json", value: { value: 42 } },
			output_node_run_id: output.node_run_id,
			created_at: at,
		});

		expect(rows(db, "graphs")).toHaveLength(1);
		expect(rows(db, "graph_snapshots")).toHaveLength(1);
		expect(rows(db, "node_results")).toHaveLength(1);
		expect(rows(db, "output_node_emissions")).toHaveLength(1);
		expect(rows(db, "flow_variables")).toEqual([
			expect.objectContaining({ variable_name: "answer", is_set: 1 }),
		]);
		expect(rows(db, "guard_checks")).toHaveLength(1);
		expect(rows(db, "guard_policy_decisions")).toHaveLength(1);
		const columns = db.sqlite
			.prepare("PRAGMA table_info(events)")
			.all() as Array<{
			name: string;
		}>;
		expect(columns.map((column) => column.name)).toEqual([
			"event_seq",
			"event_type",
			"occurred_at",
			"operation_id",
			"caused_by_event_seq",
			"subject_kind",
			"subject_id",
			"payload_json",
		]);
		expect(() =>
			db.sqlite.prepare("UPDATE events SET payload_json='{}'").run(),
		).toThrow("append-only");
		assertIntegrity(db);
	});

	it("validates complete Graph behavior before either Snapshot writer mutates", async () => {
		const success = await freshDb("graph_behavioral_success");
		const graph = createGraphWithSnapshot(success, {
			graph_id: "introspection_graph",
			graph_snapshot_id: "introspection_snapshot_1",
			graph_json: snapshotDocument(
				normalizedGraphPayload({ teammate_ref: "declared" }),
			),
			created_at: at,
		});
		const revision = createGraphSnapshot(success, {
			graph_id: graph.graph_id,
			graph_snapshot_id: "introspection_snapshot_2",
			graph_json: snapshotDocument(
				normalizedGraphPayload({ teammate_ref: "declared" }),
			),
			select: true,
			created_at: at,
		});
		expect(revision).toEqual({
			graph_id: "introspection_graph",
			graph_snapshot_id: "introspection_snapshot_2",
			revision_no: 2,
		});
		expect(rows(success, "graphs")).toHaveLength(1);
		expect(rows(success, "graph_snapshots")).toHaveLength(2);
		expect(eventTypesAfter(success, 0)).toEqual([
			"graph.created",
			"graph.snapshot_created",
			"graph.snapshot_created",
			"graph.snapshot_selected",
		]);
		assertIntegrity(success);

		const rejectedCases = [
			{
				name: "dangling_endpoint",
				payload: normalizedGraphPayload({ dangling_edge_target: true }),
				code: "GRAPH_ENDPOINT_NOT_FOUND",
			},
			{
				name: "duplicate_edge",
				payload: normalizedGraphPayload({ duplicate_edge_id: true }),
				code: "GRAPH_DUPLICATE_EDGE_ID",
			},
			{
				name: "undeclared_teammate",
				payload: normalizedGraphPayload({ teammate_ref: "undeclared" }),
				code: "GRAPH_TEAMMATE_REF_UNDECLARED",
			},
		] as const;
		for (const rejected of rejectedCases) {
			const db = await freshDb(`graph_behavioral_${rejected.name}`);
			expect(() =>
				createGraphWithSnapshot(db, {
					graph_id: `graph_${rejected.name}`,
					graph_snapshot_id: `snapshot_${rejected.name}`,
					graph_json: snapshotDocument(rejected.payload),
					created_at: at,
				}),
			).toThrow(rejected.code);
			expect({
				graphs: rows(db, "graphs").length,
				snapshots: rows(db, "graph_snapshots").length,
				events: rows(db, "events").length,
			}).toEqual({ graphs: 0, snapshots: 0, events: 0 });
			assertIntegrity(db);
		}

		const revisionBefore = {
			graphs: rows(success, "graphs").length,
			snapshots: rows(success, "graph_snapshots").length,
			events: rows(success, "events").length,
		};
		expect(() =>
			createGraphSnapshot(success, {
				graph_id: graph.graph_id,
				graph_snapshot_id: "introspection_snapshot_rejected",
				graph_json: snapshotDocument(
					normalizedGraphPayload({ duplicate_edge_id: true }),
				),
				created_at: at,
			}),
		).toThrow("GRAPH_DUPLICATE_EDGE_ID");
		expect({
			graphs: rows(success, "graphs").length,
			snapshots: rows(success, "graph_snapshots").length,
			events: rows(success, "events").length,
		}).toEqual(revisionBefore);
		assertIntegrity(success);
	});

	it("strictly rejects malformed and logically mismatched bound Graph facts", async () => {
		const malformed = await freshDb("malformed_graph");
		const malformedBefore = rows(malformed, "events").length;
		expect(() =>
			createGraphWithSnapshot(malformed, {
				graph_id: "malformed_graph",
				graph_snapshot_id: "malformed_snapshot",
				graph_json: snapshotDocument(
					normalizedGraphPayload({ primary_kind: "UnknownBlock" }),
				),
				created_at: at,
			}),
		).toThrow("invalid_graph_snapshot");
		expect(rows(malformed, "graphs")).toHaveLength(0);
		expect(rows(malformed, "graph_snapshots")).toHaveLength(0);
		expect(rows(malformed, "events")).toHaveLength(malformedBefore);

		const typed = await freshDb("typed_graph_variable");
		const typedGraph = graphFixture(typed, { variable_type: "number" });
		createFlowRun(typed, {
			flow_run_id: "typed_flow",
			graph_snapshot_id: typedGraph.graph_snapshot_id,
			created_at: at,
		});
		markFlowRunRunning(typed, "typed_flow", at);
		createNodeRun(typed, {
			node_run_id: "typed_node",
			flow_run_id: "typed_flow",
			graph_node_id: "node",
			status: "ready",
			created_at: at,
		});
		startNodeRun(typed, "typed_node", at);
		expect(() =>
			writeFlowRunVariable(typed, {
				flow_run_id: "typed_flow",
				variable_name: "answer",
				is_set: true,
				value: "not a number",
				node_run_id: "typed_node",
			}),
		).toThrow("flow_variable_type_mismatch");
		expect(rows(typed, "flow_variables")).toHaveLength(0);

		const bound = await runnableFlow("bound_graph_rejections");
		expect(() =>
			recordGuardFacts(bound.db, {
				node_run_id: bound.nodeId,
				guard_id: "missing_guard",
				outcome: "passed",
				created_at: at,
			}),
		).toThrow("guard_not_bound_to_snapshot_node");
		expect(() =>
			recordGuardFacts(bound.db, {
				node_run_id: bound.nodeId,
				guard_id: "input_guard",
				outcome: "passed",
				policy: {
					policy_id: "policy:other",
					outcome: "allowed",
					reason_code: "wrong_owner",
				},
				created_at: at,
			}),
		).toThrow("policy_not_bound_to_snapshot_node");
		expect(rows(bound.db, "guard_checks")).toHaveLength(0);
		expect(rows(bound.db, "guard_policy_decisions")).toHaveLength(0);
		expect(() =>
			startTypeScriptExecution(bound.db, {
				typescript_execution_id: "wrong_kind_typescript",
				node_run_id: bound.nodeId,
				input: {},
				created_at: at,
			}),
		).toThrow("bound_node_kind_mismatch");
		expect(rows(bound.db, "typescript_executions")).toHaveLength(0);

		createNodeRun(bound.db, {
			node_run_id: "wrong_output_destination",
			flow_run_id: bound.flowId,
			graph_node_id: "node_parallel",
			status: "ready",
			created_at: at,
		});
		startNodeRun(bound.db, "wrong_output_destination", at);
		expect(() =>
			publishNodeResult(bound.db, {
				node_result_id: "wrong_output_result",
				node_run_id: bound.nodeId,
				value: { kind: "json", value: { ok: true } },
				output_node_run_id: "wrong_output_destination",
				created_at: at,
			}),
		).toThrow("bound_node_kind_mismatch");

		const sourceDb = await freshDb("output_source_mismatch");
		const sourceGraph = graphFixture(sourceDb);
		createFlowRun(sourceDb, {
			flow_run_id: "foreign_flow",
			graph_snapshot_id: sourceGraph.graph_snapshot_id,
			created_at: at,
		});
		markFlowRunRunning(sourceDb, "foreign_flow", at);
		createNodeRun(sourceDb, {
			node_run_id: "foreign_node",
			flow_run_id: "foreign_flow",
			graph_node_id: "node",
			status: "ready",
			created_at: at,
		});
		startNodeRun(sourceDb, "foreign_node", at);
		publishNodeResult(sourceDb, {
			node_result_id: "foreign_result",
			node_run_id: "foreign_node",
			value: { kind: "json", value: { foreign: true } },
			created_at: at,
		});
		terminalizeFlowRun(sourceDb, {
			flow_run_id: "foreign_flow",
			status: "succeeded",
			terminal_at: at,
		});
		createFlowRun(sourceDb, {
			flow_run_id: "source_flow",
			graph_snapshot_id: sourceGraph.graph_snapshot_id,
			created_at: at,
		});
		markFlowRunRunning(sourceDb, "source_flow", at);
		for (const [nodeRunId, graphNodeId] of [
			["source_node", "node_parallel"],
			["valid_output_destination", "output"],
		] as const) {
			createNodeRun(sourceDb, {
				node_run_id: nodeRunId,
				flow_run_id: "source_flow",
				graph_node_id: graphNodeId,
				status: "ready",
				created_at: at,
			});
			startNodeRun(sourceDb, nodeRunId, at);
		}
		expect(() =>
			publishNodeResult(sourceDb, {
				node_result_id: "foreign_source_result",
				node_run_id: "source_node",
				value: { kind: "json", value: { ok: true } },
				output_node_run_id: "valid_output_destination",
				source_node_result_id: "foreign_result",
				created_at: at,
			}),
		).toThrow("output_emission_source_fenced");
		expect(
			sourceDb.sqlite
				.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
				.get("source_node"),
		).toEqual({ status: "running" });
		expect(
			sourceDb.sqlite
				.prepare(
					"SELECT count(*) AS count FROM node_results WHERE node_run_id=?",
				)
				.get("source_node"),
		).toEqual({ count: 0 });
		assertIntegrity(malformed);
		assertIntegrity(typed);
		assertIntegrity(bound.db);
		assertIntegrity(sourceDb);
	});

	it("admits queued send/FlowRun selectors with normalized hash, FIFO, idempotency and exactly-once effects", async () => {
		const db = await freshDb("queued_commands");
		const graph = graphFixture(db);
		const captainConversation = createActorConversation(db, {
			actor_id: "captain",
			actor_kind: "captain",
			conversation_id: "captain_conversation",
			created_at: at,
		});
		const teammate = createActorConversation(db, {
			actor_id: "teammate",
			actor_kind: "teammate",
			teammate_id: "teammate:one",
			conversation_id: "teammate_conversation",
			created_at: at,
		});
		expect(captainConversation.actor_id).toBe("captain");
		expect(teammate.actor_id).toBe("teammate");
		const aiNodeTarget = completedAINodeBoundary(db, {
			actorId: teammate.actor_id,
			conversationId: teammate.conversation_id,
			graphSnapshotId: graph.graph_snapshot_id,
			prefix: "queued_ai",
		});

		const first = submitCommand(db, {
			client_command_id: "captain-send-1",
			command_type: "captain.send_message",
			conversation_id: "captain_conversation",
			input: { text: "one" },
			server_ids: {
				command_id: "captain_command_1",
				input_item_id: "captain_item_1",
			},
			now: at,
		});
		const second = submitCommand(db, {
			client_command_id: "captain-send-2",
			command_type: "captain.send_message",
			conversation_id: "captain_conversation",
			input: { text: "two" },
			server_ids: {
				command_id: "captain_command_2",
				input_item_id: "captain_item_2",
			},
			now: at,
		});
		expect(first).toMatchObject({
			kind: "accepted",
			command: { queue_seq: 1 },
		});
		expect(second).toMatchObject({
			kind: "accepted",
			command: { queue_seq: 2 },
		});
		const turnsBeforeDefer = db.sqlite
			.prepare("SELECT COUNT(*) AS n FROM turns")
			.get();
		const deferred = applyQueuedCommand(db, "captain_command_2");
		expect(deferred).toMatchObject({ status: "queued" });
		expect(deferred.applied_turn_id).toBeNull();
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns").get(),
		).toEqual(turnsBeforeDefer);
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS n FROM events WHERE event_type='command.applied' AND subject_id='captain_command_2'",
				)
				.get(),
		).toEqual({ n: 0 });
		const applied = applyQueuedCommand(
			db,
			"captain_command_1",
			{ turn_id: "captain_turn" },
			at,
		);
		expect(applied).toMatchObject({
			status: "applied",
			applied_turn_id: "captain_turn",
		});
		expect(applyQueuedCommand(db, "captain_command_1")).toEqual(applied);

		const duplicate = submitCommand(db, {
			client_command_id: "captain-send-1",
			command_type: "captain.send_message",
			conversation_id: "captain_conversation",
			input: { text: "one" },
			server_ids: {
				command_id: "ignored_retry_command_id",
				input_item_id: "ignored_retry_item_id",
				turn_id: "ignored_retry_turn_id",
			},
			now: "2099-01-01T00:00:00.000Z",
		});
		expect(duplicate).toMatchObject({ kind: "idempotent" });
		const conflict = submitCommand(db, {
			client_command_id: "captain-send-1",
			command_type: "captain.send_message",
			conversation_id: "captain_conversation",
			input: { text: "changed" },
		});
		expect(conflict).toMatchObject({ kind: "conflict" });
		expect(applyQueuedCommand(db, "captain_command_2").status).toBe("queued");
		startTurn(db, "captain_turn", at);
		terminalizeTurn(db, {
			turn_id: "captain_turn",
			status: "completed",
			terminal_at: at,
		});
		expect(
			applyQueuedCommand(db, "captain_command_2", { turn_id: "captain_turn_2" }, at),
		).toMatchObject({ status: "applied", applied_turn_id: "captain_turn_2" });

		const ai = submitCommand(
			db,
			{
				client_command_id: "ai-send",
				command_type: "ainode.send_message",
				conversation_id: "teammate_conversation",
				input: { text: "guide" },
				server_ids: { command_id: "ai_command", input_item_id: "ai_item" },
				now: at,
			},
			{ aiNodeAdmissionTarget: aiNodeTarget },
		);
		expect(ai).toMatchObject({
			kind: "accepted",
			command: { status: "queued" },
		});
		const unboundAi = applyQueuedCommand(
			db,
			"ai_command",
			{ turn_id: "ai_turn" },
			at,
		);
		expect(unboundAi).toMatchObject({
			status: "applied",
			failure_code: null,
			applied_turn_id: "ai_turn",
		});
		expect(
			db.sqlite.prepare("SELECT node_run_id,conversation_id FROM turns WHERE turn_id='ai_turn'").get(),
		).toEqual({ node_run_id: "queued_ai_node", conversation_id: "teammate_conversation" });

		for (const [clientId, commandId, exact] of [
			["run-selected", "run_selected", false],
			["run-exact", "run_exact", true],
		] as const) {
			const runDb = await freshDb(clientId);
			const runGraph = graphFixture(runDb);
			const admitted = submitCommand(runDb, {
				client_command_id: clientId,
				command_type: "graph.run",
				graph_id: runGraph.graph_id,
				...(exact ? { graph_snapshot_id: runGraph.graph_snapshot_id } : {}),
				server_ids: { command_id: commandId },
				now: at,
			});
			expect(admitted).toMatchObject({
				kind: "accepted",
				command: { status: "queued" },
			});
			const run = applyQueuedCommand(
				runDb,
				commandId,
				{ flow_run_id: `${commandId}_flow` },
				at,
			);
			expect(run.applied_flow_run_id).toBe(`${commandId}_flow`);
		}
		assertIntegrity(db);
	});

	it("fails a permanently stale queued head and preserves waitable queue work", async () => {
		const staleDb = await freshDb("queued_stale");
		createActorConversation(staleDb, {
			actor_id: "captain",
			actor_kind: "captain",
			conversation_id: "captain_conversation",
			created_at: at,
		});
		for (const ordinal of [1, 2]) {
			submitCommand(staleDb, {
				client_command_id: `stale-${ordinal}`,
				command_type: "captain.send_message",
				conversation_id: "captain_conversation",
				input: { text: `message ${ordinal}` },
				server_ids: {
					command_id: `stale_command_${ordinal}`,
					input_item_id: `stale_item_${ordinal}`,
				},
				now: at,
			});
		}
		closeConversation(staleDb, "captain_conversation", at);
		expect(
			applyQueuedCommand(staleDb, "stale_command_1", {}, at),
		).toMatchObject({
			status: "failed",
			failure_code: "conversation_stale",
		});
		expect(
			applyQueuedCommand(staleDb, "stale_command_2", {}, at),
		).toMatchObject({
			status: "failed",
			failure_code: "conversation_stale",
		});
		expect(rows(staleDb, "turns")).toHaveLength(0);
		expect(
			staleDb.sqlite
				.prepare(
					"SELECT count(*) AS count FROM events WHERE event_type='command.failed'",
				)
				.get(),
		).toEqual({ count: 2 });

		const waitDb = await freshDb("queued_wait");
		const graph = graphFixture(waitDb);
		createFlowRun(waitDb, {
			flow_run_id: "active_flow",
			graph_snapshot_id: graph.graph_snapshot_id,
			created_at: at,
		});
		const queued = submitCommand(waitDb, {
			client_command_id: "wait-run",
			command_type: "graph.run",
			graph_id: graph.graph_id,
			server_ids: { command_id: "wait_run_command" },
			now: at,
		});
		expect(queued).toMatchObject({
			kind: "accepted",
			command: { status: "queued" },
		});
		expect(applyQueuedCommand(waitDb, "wait_run_command").status).toBe(
			"queued",
		);
		markFlowRunRunning(waitDb, "active_flow", at);
		terminalizeFlowRun(waitDb, {
			flow_run_id: "active_flow",
			status: "succeeded",
			terminal_at: at,
		});
		expect(
			applyQueuedCommand(
				waitDb,
				"wait_run_command",
				{ flow_run_id: "next_flow" },
				at,
			),
		).toMatchObject({ status: "applied", applied_flow_run_id: "next_flow" });
		assertIntegrity(staleDb);
		assertIntegrity(waitDb);
	});

	it("applies InputRequest and Captain/Flow control selectors atomically", async () => {
		const inputDb = await runnableFlow("input_answer");
		const request = startInputRequest(inputDb.db, {
			tool_invocation_id: "input_request",
			direct: { node_run_id: inputDb.nodeId, input: { prompt: "value" } },
			created_at: at,
		});
		const answer = submitCommand(inputDb.db, {
			client_command_id: "answer",
			command_type: "input.answer",
			input_request_id: request.input_request_id,
			answer: { value: 7 },
			server_ids: { command_id: "answer_command" },
			now: at,
		});
		expect(answer).toMatchObject({
			kind: "accepted",
			command: { status: "applied" },
		});
		expect(
			inputDb.db.sqlite
				.prepare(
					"SELECT status FROM input_requests WHERE input_request_id='input_request'",
				)
				.get(),
		).toEqual({ status: "answered" });

		const captainPause = await runningCaptainTurn("turn_controls");
		startInputRequest(captainPause.db, {
			tool_invocation_id: "captain_pause_input",
			direct: { turn_id: captainPause.turnId, input: { prompt: "wait" } },
			created_at: at,
		});
		expect(
			submitCommand(
				captainPause.db,
				turnControl("turn.pause", "pause", captainPause),
			),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expect(turnStatus(captainPause.db, captainPause.turnId)).toBe("paused");
		expect(
			submitCommand(
				captainPause.db,
				turnControl("turn.continue", "continue", captainPause),
			),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expect(turnStatus(captainPause.db, captainPause.turnId)).toBe("waiting_input");
		expect(
			submitCommand(captainPause.db, {command_type: "conversation.interrupt", client_command_id:"interrupt", conversation_id:captainPause.conversationId, expected_turn_id:captainPause.turnId, now:at}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });

		const inFlightTurn = await runningCaptainTurn("turn_pause_in_flight");
		startModelCall(inFlightTurn.db, {
			model_call_id: "pause_model",
			turn_id: inFlightTurn.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		inFlightTurn.db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "pause_model", at),
		);
		submitCommand(
			inFlightTurn.db,
			turnControl("turn.pause", "pause-in-flight", inFlightTurn),
		);
		expect(turnStatus(inFlightTurn.db, inFlightTurn.turnId)).toBe("pausing");
		completeModelCall(inFlightTurn.db, {
			model_call_id: "pause_model",
			responses: [
				{
					item_id: "pause_model_output",
					item_kind: "assistant_output",
					text_body: "done",
				},
			],
			outcome: "success",
			terminal_at: at,
		});
		settleTurnPaused(inFlightTurn.db, inFlightTurn.turnId, at);
		expect(turnStatus(inFlightTurn.db, inFlightTurn.turnId)).toBe("paused");

		const startingTurn = await runningCaptainTurn("turn_pause_starting");
		startModelCall(startingTurn.db, {
			model_call_id: "starting_pause_model",
			turn_id: startingTurn.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		submitCommand(
			startingTurn.db,
			turnControl("turn.pause", "pause-starting", startingTurn),
		);
		expect(turnStatus(startingTurn.db, startingTurn.turnId)).toBe("pausing");
		completeModelCall(startingTurn.db, {
			model_call_id: "starting_pause_model",
			responses: [
				{
					item_id: "starting_pause_output",
					item_kind: "assistant_output",
					text_body: "done",
				},
			],
			outcome: "success",
			terminal_at: at,
		});
		settleTurnPaused(startingTurn.db, startingTurn.turnId, at);
		expect(turnStatus(startingTurn.db, startingTurn.turnId)).toBe("paused");

		const retry = await runningCaptainTurn("turn_retry");
		startModelCall(retry.db, {
			model_call_id: "retry_unknown_model",
			turn_id: retry.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		retry.db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "retry_unknown_model", at),
		);
		completeModelCall(retry.db, {
			model_call_id: "retry_unknown_model",
			operation_status: "crashed",
			outcome: "unknown",
			terminal_at: at,
		});
		interruptSettledTurnForRecovery(retry.db, {
			turn_id: retry.turnId,
			terminal_at: at,
		});
		expect(
			submitCommand(retry.db, {
				...turnControl("turn.retry_interrupted", "retry", retry),
				server_ids: { command_id: "retry_command", turn_id: "retry_turn" },
			}),
		).toMatchObject({
			kind: "accepted",
			command: { status: "applied", applied_turn_id: "retry_turn" },
		});

		const pauseFlowDb = await freshDb("flow_controls_prestart");
		const pauseFlowGraph = graphFixture(pauseFlowDb);
		createFlowRun(pauseFlowDb, {
			flow_run_id: "flow",
			graph_snapshot_id: pauseFlowGraph.graph_snapshot_id,
			created_at: at,
		});
		const pauseFlow = { db: pauseFlowDb, flowId: "flow" };
		expect(
			submitCommand(
				pauseFlow.db,
				flowControl("flow.pause", "flow-pause", pauseFlow),
			),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expect(flowRunStatus(pauseFlow.db, pauseFlow.flowId)).toEqual({
			status: "paused",
			started_at: null,
		});
		expect(
			submitCommand(
				pauseFlow.db,
				flowControl("flow.continue", "flow-continue", pauseFlow),
			),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expect(flowRunStatus(pauseFlow.db, pauseFlow.flowId)).toEqual({
			status: "queued",
			started_at: null,
		});
		expect(
			submitCommand(
				pauseFlow.db,
				flowControl("flow.stop", "flow-stop", pauseFlow),
			),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });

		const inFlightFlow = await runnableFlow("flow_pause_in_flight");
		startToolInvocation(inFlightFlow.db, {
			tool_invocation_id: "pause_tool",
			tool_id: "tool:async",
			direct: { node_run_id: inFlightFlow.nodeId, input: {} },
			created_at: at,
		});
		inFlightFlow.db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "pause_tool", at),
		);
		submitCommand(
			inFlightFlow.db,
			flowControl("flow.pause", "flow-pause-in-flight", inFlightFlow),
		);
		expect(flowRunStatus(inFlightFlow.db, inFlightFlow.flowId).status).toBe(
			"pausing",
		);
		completeToolInvocation(inFlightFlow.db, {
			tool_invocation_id: "pause_tool",
			outcome: "success",
			result: { done: true },
			terminal_at: at,
		});
		expect(
			inFlightFlow.db.sqlite
				.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
				.get(inFlightFlow.nodeId),
		).toEqual({ status: "ready" });
		settleFlowRunPausedWithParkedReadyNode(
			inFlightFlow.db,
			inFlightFlow.flowId,
			inFlightFlow.nodeId,
			at,
		);
		submitCommand(
			inFlightFlow.db,
			flowControl("flow.continue", "flow-continue-in-flight", inFlightFlow),
		);
		expect(flowRunStatus(inFlightFlow.db, inFlightFlow.flowId).status).toBe(
			"running",
		);

		const waitingFlow = await runnableFlow("flow_continue_waiting");
		startInputRequest(waitingFlow.db, {
			tool_invocation_id: "flow_wait_input",
			direct: { node_run_id: waitingFlow.nodeId, input: { prompt: "wait" } },
			created_at: at,
		});
		submitCommand(
			waitingFlow.db,
			flowControl("flow.pause", "flow-wait-pause", waitingFlow),
		);
		expect(flowRunStatus(waitingFlow.db, waitingFlow.flowId).status).toBe(
			"paused",
		);
		submitCommand(
			waitingFlow.db,
			flowControl("flow.continue", "flow-wait-continue", waitingFlow),
		);
		expect(flowRunStatus(waitingFlow.db, waitingFlow.flowId).status).toBe(
			"waiting_input",
		);

		const pendingFlow = await bareRunningFlow("flow_continue_pending");
		createNodeRun(pendingFlow.db, {
			node_run_id: "pending_node",
			flow_run_id: pendingFlow.flowId,
			graph_node_id: "node",
			status: "pending",
			created_at: at,
		});
		submitCommand(
			pendingFlow.db,
			flowControl("flow.pause", "flow-pending-pause", pendingFlow),
		);
		submitCommand(
			pendingFlow.db,
			flowControl("flow.continue", "flow-pending-continue", pendingFlow),
		);
		expect(flowRunStatus(pendingFlow.db, pendingFlow.flowId).status).toBe(
			"running",
		);

		const detachedShell = await runnableFlow("flow_pause_detached_shell");
		startToolInvocation(detachedShell.db, {
			tool_invocation_id: "detached_shell_launcher",
			tool_id: "tool:shell.exec",
			direct: { node_run_id: detachedShell.nodeId, input: {} },
			created_at: at,
		});
		completeToolInvocation(detachedShell.db, {
			tool_invocation_id: "detached_shell_launcher",
			outcome: "success",
			result: { process_ref: "detached_process" },
			terminal_at: at,
		});
		startManagedShell(detachedShell.db, {
			process_ref: "detached_process",
			origin_tool_invocation_id: "detached_shell_launcher",
			command: "long-running",
			created_at: at,
		});
		markManagedShellRunning(detachedShell.db, "detached_process", {
			started_at: at,
		});
		submitCommand(
			detachedShell.db,
			flowControl("flow.pause", "flow-detached-pause", detachedShell),
		);
		expect(flowRunStatus(detachedShell.db, detachedShell.flowId).status).toBe(
			"pausing",
		);
		settleFlowRunPausedWithParkedReadyNode(
			detachedShell.db,
			detachedShell.flowId,
			detachedShell.nodeId,
			at,
		);
		expect(flowRunStatus(detachedShell.db, detachedShell.flowId).status).toBe(
			"paused",
		);
		expect(
			detachedShell.db.sqlite
				.prepare(
					"SELECT operation_status FROM operations WHERE operation_id='detached_process'",
				)
				.get(),
		).toEqual({ operation_status: "running" });
		submitCommand(
			detachedShell.db,
			flowControl("flow.continue", "flow-detached-continue", detachedShell),
		);
		submitCommand(
			detachedShell.db,
			flowControl("flow.stop", "flow-detached-stop", detachedShell),
		);
		expect(
			detachedShell.db.sqlite
				.prepare(
					"SELECT diagnostics_json FROM shell_processes WHERE process_ref='detached_process'",
				)
				.get(),
		).toEqual({ diagnostics_json: '{"code":"ancestor_cancelled"}' });
		expect(() =>
			completeManagedShell(detachedShell.db, {
				process_ref: "detached_process",
				outcome: "failure",
				exit_code: 1,
				timed_out: false,
			}),
		).toThrow("shell_completion_fenced");
	});

	it("recomposes mixed Input and Agent dependencies with I>A>X and one final wake", async () => {
		const fixture = await runningAINode("mixed_input_agent_dependencies");
		createActorConversation(fixture.db, {
			actor_id: "mixed_child",
			actor_kind: "ordinary",
			parent_actor_id: fixture.actorId,
			conversation_id: "mixed_child_conversation",
			created_at: at,
		});
		const call = startModelCall(fixture.db, {
			model_call_id: "mixed_model",
			turn_id: fixture.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		completeModelCall(fixture.db, {
			model_call_id: call.model_call_id,
			responses: [
				{
					item_id: "mixed_input_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "mixed_input_call",
						tool_id: "tool:user.input_request",
						arguments_json: { prompt: "value" },
					},
				},
				{
					item_id: "mixed_agent_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "mixed_agent_call",
						tool_id: "tool:agent.spawn",
						arguments_json: { task: "work" },
					},
				},
			],
			outcome: "success",
			terminal_at: at,
		});
		// Admit every sibling Tool while the source Turn is runnable; their
		// concrete dependency rows are then established and recomposed.
		startToolInvocation(fixture.db, {
			tool_invocation_id: "mixed_agent_spawn",
			tool_id: "tool:agent.spawn",
			source: {
				model_call_id: call.model_call_id,
				tool_call_item_id: "mixed_agent_call",
			},
			created_at: at,
		});
		const input = startInputRequest(fixture.db, {
			tool_invocation_id: "mixed_input",
			source: {
				model_call_id: call.model_call_id,
				tool_call_item_id: "mixed_input_call",
			},
			created_at: at,
		});
		expectDependencySummary(fixture, "waiting_input");
		const child = spawnAgentChild(fixture.db, {
			agent_spawn_id: "mixed_agent_spawn",
			child_actor_id: "mixed_child",
			input: { task: "work" },
			child_turn_id: "mixed_child_turn",
			child_input_item_id: "mixed_child_input",
			created_at: at,
		});
		expect(child).toEqual({
			kind: "spawned",
			child_turn_id: "mixed_child_turn",
		});
		expectDependencySummary(fixture, "waiting_input");

		expect(
			submitCommand(fixture.db, {
				client_command_id: "mixed_answer",
				command_type: "input.answer",
				input_request_id: input.input_request_id,
				answer: { value: 42 },
				server_ids: {
					command_id: "mixed_answer_command",
					result_item_id: "mixed_answer_result",
				},
				now: at,
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expectDependencySummary(fixture, "waiting_agent");
		const readyBefore = readyEventCounts(fixture);
		startTurn(fixture.db, "mixed_child_turn", at);
		completeAgentChildRound(fixture.db, {
			agent_spawn_id: "mixed_agent_spawn",
			child_turn_id: "mixed_child_turn",
			result: { answer: 42 },
			result_item_id: "mixed_agent_result",
			terminal_at: at,
		});
		expect(turnStatus(fixture.db, fixture.turnId)).toBe("queued");
		expect(
			fixture.db.sqlite
				.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
				.get(fixture.nodeId),
		).toEqual({ status: "ready" });
		expect(flowRunStatus(fixture.db, fixture.flowId).status).toBe("running");
		expect(readyEventCounts(fixture)).toEqual({
			turn: readyBefore.turn + 1,
			node: readyBefore.node + 1,
		});
		assertIntegrity(fixture.db);
	});

	it("owns exact-Snapshot Restart from an interrupted Flow", async () => {

		const restart = await bareRunningFlow("restart");
		interruptSettledFlowRun(restart.db, {
			flow_run_id: restart.flowId,
			terminal_at: at,
		});
		expect(
			submitCommand(restart.db, {
				client_command_id: "restart",
				command_type: "flow.restart",
				flow_run_id: restart.flowId,
				server_ids: {
					command_id: "restart_command",
					flow_run_id: "fresh_flow",
				},
				now: at,
			}),
		).toMatchObject({
			kind: "accepted",
			command: { status: "applied", applied_flow_run_id: "fresh_flow" },
		});
	});

	it("fences Flow Stop owners first with rollback and exact Events", async () => {
		const flowRun = await runnableFlow("flow_stop_fence_first");
		startToolInvocation(flowRun.db, {
			tool_invocation_id: "flow_stop_tool",
			tool_id: "tool:async",
			direct: { node_run_id: flowRun.nodeId, input: {} },
			created_at: at,
		});
		const flowBefore = {
			events: rows(flowRun.db, "events").length,
			commands: rows(flowRun.db, "commands").length,
		};
		setCommandStoreFailureInjectorForTesting((point) => {
			if (point !== "after_flow_stop_owner_fence") return;
			expect(flowRunStatus(flowRun.db, flowRun.flowId).status).toBe("cancelled");
			expect(
				flowRun.db.sqlite
					.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
					.get(flowRun.nodeId),
			).toEqual({ status: "waiting_tool" });
			expect(
				flowRun.db.sqlite
					.prepare(
						"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
					)
					.get("flow_stop_tool"),
			).toEqual({ operation_status: "starting", outcome: null });
			throw new Error("injected Flow Stop after owner fence");
		});
		expect(() =>
			submitCommand(flowRun.db, flowControl("flow.stop", "flow-stop", flowRun)),
		).toThrow("injected Flow Stop after owner fence");
		setCommandStoreFailureInjectorForTesting(null);
		expect(flowRunStatus(flowRun.db, flowRun.flowId).status).toBe("waiting_tool");
		expect(
			flowRun.db.sqlite
				.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
				.get(flowRun.nodeId),
		).toEqual({ status: "waiting_tool" });
		expect(rows(flowRun.db, "events")).toHaveLength(flowBefore.events);
		expect(rows(flowRun.db, "commands")).toHaveLength(flowBefore.commands);
		expect(
			submitCommand(flowRun.db, flowControl("flow.stop", "flow-stop", flowRun)),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		expect(eventTypesAfter(flowRun.db, flowBefore.events)).toEqual([
			"node_run.terminal",
			"operation.terminal",
			"flow_run.terminal",
			"command.applied",
		]);


		assertIntegrity(flowRun.db);
	});

	it("rejects ordinary Turn and Flow finalizers while owned work is still live", async () => {
		const turn = await runningCaptainTurn("turn_finalizer_fence");
		startModelCall(turn.db, {
			model_call_id: "unsettled_model",
			turn_id: turn.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		expect(() =>
			terminalizeTurn(turn.db, {
				turn_id: turn.turnId,
				status: "completed",
				terminal_at: at,
			}),
		).toThrow("turn_closure_unsettled");
		expect(turnStatus(turn.db, turn.turnId)).toBe("running");

		const flowRun = await runnableFlow("flow_finalizer_fence");
		expect(() =>
			terminalizeFlowRun(flowRun.db, {
				flow_run_id: flowRun.flowId,
				status: "succeeded",
				terminal_at: at,
			}),
		).toThrow("flow_closure_unsettled");
		expect(flowRunStatus(flowRun.db, flowRun.flowId).status).toBe("running");
		assertIntegrity(turn.db);
		assertIntegrity(flowRun.db);
	});

	it("fences a same-Turn second ModelCall while the prior call is active or unknown without fact growth", async () => {
		const fixture = await runningCaptainTurn("model_call_unreplayable_prior");
		startModelCall(fixture.db, {
			model_call_id: "unreplayable_active_model",
			turn_id: fixture.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		const factSnapshot = () => ({
			model_calls: rows(fixture.db, "model_calls").length,
			operations: rows(fixture.db, "operations").length,
			events: rows(fixture.db, "events").length,
		});
		const active = factSnapshot();
		expect(() =>
			startModelCall(fixture.db, {
				model_call_id: "must_not_duplicate_active_model",
				turn_id: fixture.turnId,
				provider_id: "provider",
				model_id: "model",
				created_at: at,
			}),
		).toThrow(
			`model_call_admission_unreplayable_prior: ${fixture.turnId}/unreplayable_active_model`,
		);
		expect(factSnapshot()).toEqual(active);

		completeModelCall(fixture.db, {
			model_call_id: "unreplayable_active_model",
			outcome: "unknown",
			operation_status: "crashed",
			error: { code: "external_result_unknown" },
			terminal_at: at,
		});
		const unknown = factSnapshot();
		expect(() =>
			startModelCall(fixture.db, {
				model_call_id: "must_not_replay_unknown_model",
				turn_id: fixture.turnId,
				provider_id: "provider",
				model_id: "model",
				created_at: at,
			}),
		).toThrow(
			`model_call_admission_unreplayable_prior: ${fixture.turnId}/unreplayable_active_model`,
		);
		expect(factSnapshot()).toEqual(unknown);
		assertIntegrity(fixture.db);
	});

	it("keeps Operation and Turn facts ordered when a writer clock moves backward", async () => {
		const fixture = await runningCaptainTurn("operation_clock");
		const createdAt = new Date(Date.parse(at) + 1_000).toISOString();
		const { model_call_id: callId } = startModelCall(fixture.db, {
			model_call_id: "model_with_clock_skew",
			turn_id: fixture.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: createdAt,
		});
		fixture.db.transaction(tx => transitionOperationRunningInTx(tx, callId, at));
		completeModelCall(fixture.db, {
			model_call_id: callId,
			responses: [],
			outcome: "failure",
			terminal_at: at,
		});
		expect(fixture.db.sqlite.prepare(
			"SELECT started_at, updated_at, terminal_at FROM operations WHERE operation_id=?",
		).get(callId)).toEqual({
			started_at: createdAt,
			updated_at: createdAt,
			terminal_at: createdAt,
		});
		expect(fixture.db.sqlite.prepare(
			"SELECT occurred_at FROM events WHERE operation_id=? AND event_type='operation.terminal'",
		).get(callId)).toEqual({ occurred_at: createdAt });
		const turn = fixture.db.sqlite.prepare(
			"SELECT created_at, started_at FROM turns WHERE turn_id=?",
		).get(fixture.turnId) as { created_at: string; started_at: string };
		terminalizeTurn(fixture.db, {
			turn_id: fixture.turnId,
			status: "failed",
			terminal_at: new Date(Date.parse(turn.created_at) - 1_000).toISOString(),
		});
		expect(fixture.db.sqlite.prepare(
			"SELECT terminal_at FROM turns WHERE turn_id=?",
		).get(fixture.turnId)).toEqual({ terminal_at: turn.started_at });
		expect(fixture.db.sqlite.prepare(
			"SELECT occurred_at FROM events WHERE subject_id=? AND event_type='turn.terminal'",
		).get(fixture.turnId)).toEqual({ occurred_at: turn.started_at });
		assertIntegrity(fixture.db);
	});

	it("owns Model/Tool, TypeScript, managed Shell and Artifact result channels with late fences", async () => {
		const fixture = await runningCaptainTurn("model_tool");
		const first = startModelCall(fixture.db, {
			model_call_id: "model_1",
			turn_id: fixture.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		completeModelCall(fixture.db, {
			model_call_id: first.model_call_id,
			responses: [
				{
					item_id: "assistant",
					item_kind: "assistant_output",
					text_body: "hello",
				},
				{
					item_id: "tool_call",
					item_kind: "tool_call",
					json_body: { input: 1 },
				},
			],
			outcome: "success",
			terminal_at: at,
		});
		const second = startModelCall(fixture.db, {
			model_call_id: "model_2",
			turn_id: fixture.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		expect(second.call_ordinal).toBe(2);
		completeModelCall(fixture.db, {
			model_call_id: second.model_call_id,
			responses: [
				{
					item_id: "second_response",
					item_kind: "assistant_output",
					text_body: "done",
				},
			],
			outcome: "success",
			terminal_at: at,
		});
		const tool = startToolInvocation(fixture.db, {
			tool_invocation_id: "tool",
			tool_id: "tool:test",
			source: { model_call_id: "model_1", tool_call_item_id: "tool_call" },
			created_at: at,
		});
		fixture.db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: tool.tool_invocation_id,
				result: {
					ok: true,
					summary: "Tool completed.",
					structured: { ok: true },
				},
				item_id: "tool_result",
				created_at: at,
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: tool.tool_invocation_id,
				outcome: "success",
				prepared_result_item: prepared,
				terminal_at: at,
			});
		});

		const execution = await runnableFlow("execution", "typescript");
		const typescript = startTypeScriptExecution(execution.db, {
			typescript_execution_id: "typescript",
			node_run_id: execution.nodeId,
			input: { code: "return 1" },
			created_at: at,
		});
		completeTypeScriptExecution(execution.db, {
			typescript_execution_id: typescript.typescript_execution_id,
			outcome: "success",
			result: { value: 1 },
			terminal_at: at,
		});
		const launcher = startToolInvocation(execution.db, {
			tool_invocation_id: "launcher",
			tool_id: "tool:shell.exec",
			direct: { node_run_id: execution.nodeId, input: { command: "true" } },
			created_at: at,
		});
		completeToolInvocation(execution.db, {
			tool_invocation_id: launcher.tool_invocation_id,
			outcome: "success",
			result: { process_ref: "process" },
			terminal_at: at,
		});
		startManagedShell(execution.db, {
			process_ref: "process",
			origin_tool_invocation_id: launcher.tool_invocation_id,
			command: "true",
			created_at: at,
		});
		markManagedShellRunning(execution.db, "process", { started_at: at });
		startNodeRun(execution.db, execution.nodeId, at);

		const direct = startToolInvocation(execution.db, {
			tool_invocation_id: "artifact_tool",
			tool_id: "tool:artifact",
			direct: { node_run_id: execution.nodeId, input: {} },
			created_at: at,
		});
		const artifact = publishArtifact(execution.db, {
			artifact_id: "artifact",
			artifact_kind: "tool_output",
			mime: "text/plain",
			bytes: new TextEncoder().encode("artifact"),
			links: [
				{ operation_id: direct.tool_invocation_id, role: "output", ordinal: 0 },
			],
			created_at: at,
		});
		expect(artifact.sha256).toHaveLength(64);
		completeToolInvocation(execution.db, {
			tool_invocation_id: direct.tool_invocation_id,
			outcome: "success",
			terminal_at: at,
		});
		startNodeRun(execution.db, execution.nodeId, at);
		publishNodeResult(execution.db, {
			node_result_id: "execution_result",
			node_run_id: execution.nodeId,
			value: { kind: "json", value: { ok: true } },
			created_at: at,
		});
		terminalizeFlowRun(execution.db, {
			flow_run_id: execution.flowId,
			status: "succeeded",
			terminal_at: at,
		});
		completeManagedShell(execution.db, {
			process_ref: "process",
			outcome: "success",
			exit_code: 0,
			timed_out: false,
			terminal_at: at,
		});
		expect(
			execution.db.sqlite
				.prepare(
					"SELECT operation_status, outcome FROM operations WHERE operation_id='process'",
				)
				.get(),
		).toEqual({ operation_status: "finished", outcome: "success" });
		assertIntegrity(execution.db);
	});

	it("enforces exclusive Agent parent/round ownership and commits one parent Tool result without a child handoff duplicate", async () => {
		const fixture = await runningCaptainTurn("agent_spawn");
		createActorConversation(fixture.db, {
			actor_id: "child",
			actor_kind: "ordinary",
			parent_actor_id: fixture.actorId,
			conversation_id: "child_conversation",
			created_at: at,
		});
		createAgentSpawnTools(fixture.db, fixture.turnId, [
			"spawn",
			"both_live",
			"tool_live",
		]);
		const spawned = spawnAgentChild(fixture.db, {
			agent_spawn_id: "spawn_tool",
			child_actor_id: "child",
			input: { task: "work" },
			child_turn_id: "child_turn",
			child_input_item_id: "child_input",
			created_at: at,
		});
		expect(spawned).toEqual({ kind: "spawned", child_turn_id: "child_turn" });
		expect(() =>
			terminalizeTurn(fixture.db, {
				turn_id: fixture.turnId,
				status: "completed",
				terminal_at: at,
			}),
		).toThrow("turn_closure_unsettled");

		const bothLive = spawnAgentChild(fixture.db, {
			agent_spawn_id: "both_live_tool",
			child_actor_id: "child",
			input: { task: "second" },
			child_turn_id: "both_live_child_turn",
			created_at: at,
		});
		expect(bothLive).toMatchObject({ kind: "invalid", code: "child_busy", error: { code: "agent_spawn_child_busy", message: "The requested child Actor child still has an unfinished Turn or spawn Tool. Wait for its result to come back, or start a new Nimbling (omit target)." } });
		expectInvalidToolResult(
			fixture.db,
			"both_live_tool",
			invalidSpawnResultItem(bothLive),
		);

		const otherParent = createActorConversation(fixture.db, {
			actor_id: "other_parent",
			actor_kind: "teammate",
			teammate_id: "teammate:other",
			conversation_id: "other_parent_conversation",
			created_at: at,
		});
		const otherTurn = createRunningActorTurn(
			fixture.db,
			otherParent.actor_id,
			otherParent.conversation_id,
			"other_parent",
		);
		createAgentSpawnTool(fixture.db, otherTurn, "cross_live");
		const crossLive = spawnAgentChild(fixture.db, {
			agent_spawn_id: "cross_live_tool",
			child_actor_id: "child",
			input: { task: "steal" },
			child_turn_id: "cross_live_child_turn",
			created_at: at,
		});
		expect(crossLive).toMatchObject({ kind: "invalid", code: "cross_parent", error: { code: "agent_spawn_cross_parent", message: "The requested child Actor child belongs to a different parent Actor and cannot be reused here. Start your own Nimbling (omit target), or address a Session Teammate by teammate_id." } });
		expectInvalidToolResult(
			fixture.db,
			"cross_live_tool",
			invalidSpawnResultItem(crossLive),
		);
		expect(rows(fixture.db, "agent_spawns")).toHaveLength(1);
		expect(turnExists(fixture.db, "cross_live_child_turn")).toBe(false);

		startTurn(fixture.db, "child_turn", at);
		const onlyToolLive = spawnAgentChild(fixture.db, {
			agent_spawn_id: "tool_live_tool",
			child_actor_id: "child",
			input: { task: "blocked until spawn Tool terminal" },
			child_turn_id: "tool_live_child_turn",
			created_at: at,
		});
		expect(onlyToolLive).toMatchObject({ kind: "invalid", code: "child_busy" });
		expectInvalidToolResult(
			fixture.db,
			"tool_live_tool",
			invalidSpawnResultItem(onlyToolLive),
		);
		expect(turnExists(fixture.db, "tool_live_child_turn")).toBe(false);

		completeAgentChildRound(fixture.db, {
			agent_spawn_id: "spawn_tool",
			child_turn_id: "child_turn",
			result: { answer: "round one" },
			result_item_id: "spawn_tool_result",
			terminal_at: at,
		});
		expect(turnStatus(fixture.db, fixture.turnId)).toBe("queued");
		startTurn(fixture.db, fixture.turnId, at);
		createAgentSpawnTools(fixture.db, fixture.turnId, [
			"round_two",
			"child_live",
		]);
		expect(
			spawnAgentChild(fixture.db, {
				agent_spawn_id: "round_two_tool",
				child_actor_id: "child",
				input: { task: "round two" },
				child_turn_id: "round_two_child_turn",
				created_at: at,
			}),
		).toEqual({ kind: "spawned", child_turn_id: "round_two_child_turn" });
		startTurn(fixture.db, "round_two_child_turn", at);
		fixture.db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: "round_two_tool",
				result: {
					ok: true,
					summary: "Spawn Tool finished before its child Turn.",
					structured: { answer: "spawn Tool finished first" },
				},
				item_id: "round_two_tool_result",
				created_at: at,
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: "round_two_tool",
				outcome: "success",
				prepared_result_item: prepared,
				terminal_at: at,
			});
		});
		const onlyChildLive = spawnAgentChild(fixture.db, {
			agent_spawn_id: "child_live_tool",
			child_actor_id: "child",
			input: { task: "blocked until child terminal" },
			child_turn_id: "child_live_child_turn",
			created_at: at,
		});
		expect(onlyChildLive).toMatchObject({
			kind: "invalid",
			code: "child_busy",
		});
		expectInvalidToolResult(
			fixture.db,
			"child_live_tool",
			invalidSpawnResultItem(onlyChildLive),
		);
		expect(turnExists(fixture.db, "child_live_child_turn")).toBe(false);
		terminalizeTurn(fixture.db, {
			turn_id: "round_two_child_turn",
			status: "completed",
			terminal_at: at,
		});
		expect(turnStatus(fixture.db, fixture.turnId)).toBe("queued");
		startTurn(fixture.db, fixture.turnId, at);

		createAgentSpawnTool(fixture.db, otherTurn, "cross_terminal");
		const crossTerminal = spawnAgentChild(fixture.db, {
			agent_spawn_id: "cross_terminal_tool",
			child_actor_id: "child",
			input: { task: "still not your child" },
			child_turn_id: "cross_terminal_child_turn",
			created_at: at,
		});
		expect(crossTerminal).toMatchObject({
			kind: "invalid",
			code: "cross_parent",
		});
		expectInvalidToolResult(
			fixture.db,
			"cross_terminal_tool",
			invalidSpawnResultItem(crossTerminal),
		);
		expect(turnExists(fixture.db, "cross_terminal_child_turn")).toBe(false);

		createAgentSpawnTool(fixture.db, fixture.turnId, "round_three");
		expect(
			spawnAgentChild(fixture.db, {
				agent_spawn_id: "round_three_tool",
				child_actor_id: "child",
				input: { task: "round three" },
				child_turn_id: "round_three_child_turn",
				created_at: at,
			}),
		).toEqual({ kind: "spawned", child_turn_id: "round_three_child_turn" });
		startTurn(fixture.db, "round_three_child_turn", at);
		const handoff = completeAgentChildRound(fixture.db, {
			agent_spawn_id: "round_three_tool",
			child_turn_id: "round_three_child_turn",
			result: { answer: 42 },
			result_item_id: "spawn_result",
			terminal_at: at,
		});
		expect(handoff.result_item_id).toBe("spawn_result");
		expect(rows(fixture.db, "agent_spawns")).toHaveLength(3);
		expect(
			fixture.db.sqlite
				.prepare(
					`SELECT item_kind, conversation_id FROM conversation_items
						 WHERE item_id='spawn_result'`,
				)
				.get(),
		).toEqual({
			item_kind: "tool_result",
			conversation_id: fixture.conversationId,
		});
		expect(
			fixture.db.sqlite
				.prepare(
					"SELECT count(*) AS count FROM conversation_items WHERE item_kind='result_handoff'",
				)
				.get(),
		).toEqual({ count: 0 });
		assertIntegrity(fixture.db);
	});

	it("rolls back stale admissions and deferred publication failures without partial facts", async () => {
		const db = await freshDb("rollback");
		const beforeEvents = rows(db, "events").length;
		const stale = submitCommand(db, {
			client_command_id: "stale-captain",
			command_type: "captain.send_message",
			conversation_id: "missing",
			input: { text: "no" },
			server_ids: {
				command_id: "must_not_exist",
				input_item_id: "must_not_exist",
			},
			now: at,
		});
		expect(stale).toMatchObject({
			kind: "rejected",
			code: "conversation_stale",
		});
		expect(rows(db, "commands")).toHaveLength(0);
		expect(rows(db, "conversation_items")).toHaveLength(0);

		expect(() =>
			publishArtifact(db, {
				artifact_id: "rolled_back_artifact",
				artifact_kind: "test",
				mime: "text/plain",
				bytes: new TextEncoder().encode("x"),
				links: [
					{ operation_id: "missing_operation", role: "output", ordinal: 0 },
				],
				created_at: at,
			}),
		).toThrow();
		expect(rows(db, "artifacts")).toHaveLength(0);
		expect(rows(db, "artifact_links")).toHaveLength(0);
		expect(rows(db, "events")).toHaveLength(beforeEvents);
		assertIntegrity(db);
	});

	it("publishes artifact-valued NodeResults through the deferred-link protocol and rolls back injection", async () => {
		const execution = await runnableFlow("artifact_node_result_success");
		const artifactOwner = writableArtifactOperation(
			execution.db,
			"artifact_node_result_success",
		);
		const artifact = publishArtifact(execution.db, {
			artifact_id: "node_result_artifact",
			artifact_kind: "node_result",
			mime: "application/octet-stream",
			bytes: new Uint8Array([1, 2, 3]),
			links: [{ operation_id: artifactOwner, role: "output", ordinal: 0 }],
			created_at: at,
		});
		const published = publishNodeResult(execution.db, {
			node_result_id: "artifact_node_result",
			node_run_id: execution.nodeId,
			value: { kind: "artifact", artifact_id: artifact.artifact_id },
			created_at: at,
		});
		expect(published).toEqual({ node_result_id: "artifact_node_result" });
		expect(resultArtifactId(execution.db, published.node_result_id)).toBe(
			artifact.artifact_id,
		);
		expect(
			execution.db.sqlite
				.prepare(`
					SELECT result.value_kind, node.status, link.artifact_id, link.role, link.ordinal
					FROM node_results result
					JOIN node_runs node ON node.node_run_id=result.node_run_id
					JOIN artifact_links link ON link.node_result_id=result.node_result_id
					WHERE result.node_result_id=?
				`)
				.get(published.node_result_id),
		).toEqual({
			value_kind: "artifact",
			status: "succeeded",
			artifact_id: artifact.artifact_id,
			role: "result",
			ordinal: 0,
		});
		assertIntegrity(execution.db);

		const rollback = await runnableFlow("artifact_node_result_rollback");
		const rollbackOwner = writableArtifactOperation(
			rollback.db,
			"artifact_node_result_rollback",
		);
		const rollbackArtifact = publishArtifact(rollback.db, {
			artifact_id: "rollback_node_result_artifact",
			artifact_kind: "node_result",
			mime: "application/octet-stream",
			bytes: new Uint8Array([4, 5, 6]),
			links: [{ operation_id: rollbackOwner, role: "output", ordinal: 0 }],
			created_at: at,
		});
		const before = {
			events: rows(rollback.db, "events").length,
			links: rows(rollback.db, "artifact_links").length,
		};
		setGraphFlowFactOwnerFailureInjectorForTesting((point) => {
			if (point === "after_node_result_artifact_link") {
				throw new Error("injected NodeResult publication failure");
			}
		});
		expect(() =>
			publishNodeResult(rollback.db, {
				node_result_id: "rolled_back_node_result",
				node_run_id: rollback.nodeId,
				value: {
					kind: "artifact",
					artifact_id: rollbackArtifact.artifact_id,
				},
				created_at: at,
			}),
		).toThrow("injected NodeResult publication failure");
		setGraphFlowFactOwnerFailureInjectorForTesting(null);
		expect(rows(rollback.db, "node_results")).toHaveLength(0);
		expect(rows(rollback.db, "artifact_links")).toHaveLength(before.links);
		expect(rows(rollback.db, "events")).toHaveLength(before.events);
		expect(
			rollback.db.sqlite
				.prepare(
					"SELECT status, terminal_at FROM node_runs WHERE node_run_id=?",
				)
				.get(rollback.nodeId),
		).toEqual({ status: "running", terminal_at: null });
		assertIntegrity(rollback.db);
	});

	it("publishes file Artifacts crash-safely, idempotently, and never overwrites an existing path", async () => {
		const failurePoints: ArtifactStoreFailurePoint[] = [
			"before_temp_open",
			"before_temp_write",
			"before_temp_fsync",
			"before_rename",
			"before_directory_fsync",
			"before_sql_insert",
		];
		for (const failurePoint of failurePoints) {
			const db = await freshDb(`artifact_${failurePoint}`);
			const ownerOperationId = writableArtifactOperation(db, failurePoint);
			const beforeEvents = rows(db, "events").length;
			let injected = false;
			expect(() =>
				db.transactionImmediate?.((tx) => {
					setArtifactStoreFailureInjectorForTesting(tx, (point) => {
						if (point !== failurePoint || injected) return;
						injected = true;
						throw new Error(`injected ${failurePoint}`);
					});
					publishArtifactInTx(tx, {
						artifact_id: `artifact_${failurePoint}`,
						artifact_kind: "failure_test",
						mime: "text/plain",
						bytes: new TextEncoder().encode("atomic bytes"),
						storage_preference: "file",
						links: [
							{
								operation_id: ownerOperationId,
								role: "output",
								ordinal: 0,
							},
						],
						created_at: at,
					});
				}),
			).toThrow();
			expect(injected).toBe(true);
			expect(rows(db, "artifacts")).toHaveLength(0);
			expect(rows(db, "events")).toHaveLength(beforeEvents);
			expect(
				artifactTreeEntries(db).filter((entry) => entry.endsWith(".tmp")),
			).toEqual([]);
		}

		const db = await freshDb("artifact_publish");
		const ownerOperationId = writableArtifactOperation(db, "publish");
		const sourcePath = join(db.session.project_root, "source.txt");
		writeFileSync(sourcePath, "published bytes");
		const first = publishArtifact(db, {
			artifact_id: "artifact_file",
			artifact_kind: "file_output",
			mime: "text/plain",
			file: { storage_path: sourcePath },
			links: [
				{
					operation_id: ownerOperationId,
					role: "output",
					ordinal: 0,
				},
			],
			created_at: at,
		});
		const stored = db.sqlite
			.prepare(
				"SELECT storage_kind, storage_path FROM artifacts WHERE artifact_id=?",
			)
			.get(first.artifact_id) as { storage_kind: string; storage_path: string };
		expect(stored.storage_kind).toBe("file");
		expect(stored.storage_path).not.toBe(sourcePath);
		expect(readFileSync(stored.storage_path, "utf8")).toBe("published bytes");

		const duplicate = publishArtifact(db, {
			artifact_id: first.artifact_id,
			artifact_kind: "file_output",
			mime: "text/plain",
			bytes: new TextEncoder().encode("published bytes"),
			storage_preference: "file",
			links: [
				{
					operation_id: ownerOperationId,
					role: "output",
					ordinal: 0,
				},
			],
			created_at: at,
		});
		expect(duplicate.artifact_id).toBe(first.artifact_id);
		const equalBytesDistinctIdentity = publishArtifact(db, {
			artifact_id: "artifact_equal_bytes_distinct_identity",
			artifact_kind: "file_output",
			mime: "text/plain",
			bytes: new TextEncoder().encode("published bytes"),
			storage_preference: "file",
			links: [
				{
					operation_id: ownerOperationId,
					role: "output",
					ordinal: 1,
				},
			],
			created_at: at,
		});
		expect(equalBytesDistinctIdentity.artifact_id).not.toBe(first.artifact_id);
		expect(rows(db, "artifacts")).toHaveLength(2);
		expect(
			rows(db, "events").filter(
				(event) =>
					(event as { event_type: string }).event_type === "artifact.published",
			),
		).toHaveLength(2);

		const blockedId = "artifact_owned_path";
		const blockedDirectory = join(ensureWorkspaceStoragePaths(db.session.project_root).sessionArtifactsDir(db.session.session_id),
			"ow",
		);
		mkdirSync(blockedDirectory, { recursive: true });
		const blockedPath = join(blockedDirectory, `${blockedId}.artifact`);
		writeFileSync(blockedPath, "preexisting foreign bytes");
		expect(() =>
			publishArtifact(db, {
				artifact_id: blockedId,
				artifact_kind: "no_overwrite",
				mime: "text/plain",
				bytes: new TextEncoder().encode("new bytes"),
				storage_preference: "file",
				links: [
					{
						operation_id: ownerOperationId,
						role: "attachment",
						ordinal: 0,
					},
				],
				created_at: at,
			}),
		).toThrow("Existing Artifact file bytes are inconsistent");
		expect(readFileSync(blockedPath, "utf8")).toBe("preexisting foreign bytes");
		expect(
			db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE artifact_id=?")
				.get(blockedId),
		).toEqual({ count: 0 });
		expect(
			artifactTreeEntries(db).filter((entry) => entry.endsWith(".tmp")),
		).toEqual([]);
		assertIntegrity(db);
	});

	it("links an existing upload only inside queued user-input Command admission", async () => {
		const db = await freshDb("accepted_upload_admission");
		const ownerOperationId = writableArtifactOperation(db, "accepted_upload");
		const artifact = publishArtifact(db, {
			artifact_id: "accepted_upload_artifact",
			artifact_kind: "upload",
			mime: "text/plain",
			bytes: new TextEncoder().encode("uploaded bytes"),
			links: [
				{
					operation_id: ownerOperationId,
					role: "output",
					ordinal: 0,
				},
			],
			created_at: at,
		});
		const differentArtifact = publishArtifact(db, {
			artifact_id: "different_upload_artifact",
			artifact_kind: "upload",
			mime: "text/plain",
			bytes: new TextEncoder().encode("different uploaded bytes"),
			links: [
				{
					operation_id: ownerOperationId,
					role: "output",
					ordinal: 1,
				},
			],
			created_at: at,
		});
		createActorConversation(db, {
			actor_id: "upload_teammate",
			actor_kind: "teammate",
			teammate_id: "teammate:upload",
			conversation_id: "upload_conversation",
			created_at: at,
		});
		const uploadGraph = graphFixture(db);
		const uploadTarget = completedAINodeBoundary(db, {
			actorId: "upload_teammate",
			conversationId: "upload_conversation",
			graphSnapshotId: uploadGraph.graph_snapshot_id,
			prefix: "upload_ai",
		});
		const request = {
			client_command_id: "upload_command_client",
			command_type: "ainode.send_message" as const,
			conversation_id: "upload_conversation",
			input: {},
			server_ids: {
				command_id: "upload_command",
				input_item_id: "upload_input",
			},
			now: at,
		};

		expect(
			submitCommand(db, request, { aiNodeAdmissionTarget: uploadTarget }),
		).toEqual({
			kind: "rejected",
			code: "invalid_input",
			message:
				"Accepted input requires one text/JSON body or named Artifact admission.",
		});
		expect(() =>
			submitCommandWithAcceptedUserInputArtifacts(
				db,
				request,
				[
					{
						artifact_id: "missing_upload_artifact",
						role: "attachment",
						ordinal: 0,
					},
				],
				{ aiNodeAdmissionTarget: uploadTarget },
			),
		).toThrow("missing Artifact");
		expect(
			db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM commands WHERE command_id=?")
				.get("upload_command"),
		).toEqual({ count: 0 });
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM conversation_items WHERE item_id=?",
				)
				.get("upload_input"),
		).toEqual({ count: 0 });

		const admitted = submitCommandWithAcceptedUserInputArtifacts(
			db,
			request,
			[
				{
					artifact_id: artifact.artifact_id,
					role: "attachment",
					ordinal: 0,
				},
			],
			{ aiNodeAdmissionTarget: uploadTarget },
		);
		expect(admitted.kind).toBe("accepted");
		if (admitted.kind !== "accepted")
			throw new Error("Command admission failed.");
		expect(admitted.command.status).toBe("queued");
		expect(
			submitCommandWithAcceptedUserInputArtifacts(db, request, [
				{
					artifact_id: artifact.artifact_id,
					role: "attachment",
					ordinal: 0,
				},
			]),
		).toEqual({ kind: "idempotent", command: admitted.command });
		expect(
			submitCommandWithAcceptedUserInputArtifacts(db, request, [
				{
					artifact_id: differentArtifact.artifact_id,
					role: "attachment",
					ordinal: 0,
				},
			]),
		).toEqual(
			expect.objectContaining({
				kind: "conflict",
				existing_command_id: admitted.command.command_id,
			}),
		);
		expect(
			submitCommandWithAcceptedUserInputArtifacts(db, request, [
				{
					artifact_id: artifact.artifact_id,
					role: "body",
					ordinal: 0,
				},
			]),
		).toEqual(expect.objectContaining({ kind: "conflict" }));
		expect(
			submitCommandWithAcceptedUserInputArtifacts(db, request, [
				{
					artifact_id: artifact.artifact_id,
					role: "attachment",
					ordinal: 1,
				},
			]),
		).toEqual(expect.objectContaining({ kind: "conflict" }));
		expect(
			db.sqlite
				.prepare(`
					SELECT artifact_id, conversation_item_id, role, ordinal
					FROM artifact_links WHERE conversation_item_id=?
				`)
				.get("upload_input"),
		).toEqual({
			artifact_id: artifact.artifact_id,
			conversation_item_id: "upload_input",
			role: "attachment",
			ordinal: 0,
		});

		db.transaction((tx) =>
			appendAcceptedItemInTx(tx, {
				item_id: "upload_system_item",
				conversation_id: "upload_conversation",
				item_kind: "system",
				text_body: "not an admitted upload",
				created_at: at,
			}),
		);
		expect(() =>
			db.transaction((tx) =>
				linkAcceptedUserInputArtifactInTx(tx, artifact.artifact_id, {
					conversation_item_id: "upload_system_item",
					command_id: admitted.command.command_id,
					role: "attachment",
					ordinal: 0,
				}),
			),
		).toThrow("artifact_user_input_admission_fenced");

		applyQueuedCommand(
			db,
			admitted.command.command_id,
			{ turn_id: "upload_turn" },
			at,
		);
		expect(() =>
			db.transaction((tx) =>
				linkAcceptedUserInputArtifactInTx(tx, artifact.artifact_id, {
					conversation_item_id: "upload_input",
					command_id: admitted.command.command_id,
					role: "attachment",
					ordinal: 1,
				}),
			),
		).toThrow("artifact_user_input_admission_fenced");
		expect(
			rows(db, "artifact_links").filter(
				(link) =>
					(link as { conversation_item_id: string | null })
						.conversation_item_id === "upload_input",
			),
		).toHaveLength(1);
		assertIntegrity(db);
	});

	it("rejects late Artifact links for terminal Operation, produced Item, and NodeResult owners", async () => {
		const execution = await runnableFlow("artifact_fences");
		const tool = startToolInvocation(execution.db, {
			tool_invocation_id: "artifact_owner_tool",
			tool_id: "tool:artifact",
			direct: { node_run_id: execution.nodeId, input: {} },
			created_at: at,
		});
		const artifact = publishArtifact(execution.db, {
			artifact_id: "fenced_artifact",
			artifact_kind: "test",
			mime: "text/plain",
			bytes: new TextEncoder().encode("fenced"),
			links: [
				{ operation_id: tool.tool_invocation_id, role: "output", ordinal: 0 },
			],
			created_at: at,
		});
		completeToolInvocation(execution.db, {
			tool_invocation_id: tool.tool_invocation_id,
			outcome: "success",
			terminal_at: at,
		});
		startNodeRun(execution.db, execution.nodeId, at);
		expect(() =>
			execution.db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, artifact.artifact_id, {
					operation_id: tool.tool_invocation_id,
					role: "diagnostic",
					ordinal: 0,
				}),
			),
		).toThrow("artifact_operation_fenced");
		publishNodeResult(execution.db, {
			node_result_id: "artifact_fenced_result",
			node_run_id: execution.nodeId,
			value: { kind: "json", value: { ok: true } },
			created_at: at,
		});
		terminalizeFlowRun(execution.db, {
			flow_run_id: execution.flowId,
			status: "succeeded",
			terminal_at: at,
		});
		expect(() =>
			execution.db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, artifact.artifact_id, {
					node_result_id: "artifact_fenced_result",
					role: "evidence",
					ordinal: 0,
				}),
			),
		).toThrow("artifact_node_result_fenced");

		const captainTurn = await runningCaptainTurn("artifact_item_fence");
		const call = startModelCall(captainTurn.db, {
			model_call_id: "artifact_item_model",
			turn_id: captainTurn.turnId,
			provider_id: "provider",
			model_id: "model",
			created_at: at,
		});
		const accepted = publishArtifact(captainTurn.db, {
			artifact_id: "accepted_item_artifact",
			artifact_kind: "upload",
			mime: "text/plain",
			bytes: new TextEncoder().encode("accepted"),
			links: [{ operation_id: call.model_call_id, role: "output", ordinal: 0 }],
			created_at: at,
		});
		captainTurn.db.transaction((tx) =>
			appendAcceptedItemInTx(tx, {
				item_id: "unproduced_system_item",
				conversation_id: captainTurn.conversationId,
				item_kind: "system",
				text_body: "centralized notice",
				created_at: at,
			}),
		);
		expect(() =>
			captainTurn.db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, accepted.artifact_id, {
					conversation_item_id: "unproduced_system_item",
					role: "attachment",
					ordinal: 0,
				}),
			),
		).toThrow("artifact_item_admission_required");
		expect(() =>
			captainTurn.db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, accepted.artifact_id, {
					conversation_item_id: "input",
					role: "attachment",
					ordinal: 0,
				}),
			),
		).toThrow("artifact_item_admission_required");
		completeModelCall(captainTurn.db, {
			model_call_id: call.model_call_id,
			responses: [
				{
					item_id: "terminal_produced_item",
					item_kind: "assistant_output",
					text_body: "done",
				},
			],
			outcome: "success",
			terminal_at: at,
		});
		terminalizeTurn(captainTurn.db, {
			turn_id: captainTurn.turnId,
			status: "completed",
			terminal_at: at,
		});
		expect(() =>
			captainTurn.db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, accepted.artifact_id, {
					conversation_item_id: "terminal_produced_item",
					role: "attachment",
					ordinal: 0,
				}),
			),
		).toThrow("artifact_item_fenced");
		expect(rows(execution.db, "artifact_links")).toHaveLength(2);
		expect(
			execution.db.sqlite
				.prepare(
					"SELECT role, artifact_id FROM artifact_links WHERE node_result_id=?",
				)
				.all("artifact_fenced_result"),
		).toEqual([{ role: "attachment", artifact_id: artifact.artifact_id }]);
		expect(rows(captainTurn.db, "artifact_links")).toHaveLength(1);
		assertIntegrity(execution.db);
		assertIntegrity(captainTurn.db);
	});
});

async function freshDb(name: string): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-phase2-writer-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: name.replaceAll(/[^a-z0-9_.-]/gu, "_"),
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return opened.db;
}

function graphFixture(
	db: SessionDbHandle,
	options: { variable_type?: "json" | "number" } = {},
): { graph_id: string; graph_snapshot_id: string } {
	return createGraphWithSnapshot(db, {
		graph_id: "graph",
		graph_snapshot_id: "snapshot",
		graph_json: snapshotDocument(normalizedGraphPayload(options)),
		created_at: at,
	});
}

function normalizedGraphPayload(
	options: {
		variable_type?: "json" | "number";
		primary_kind?: string;
		dangling_edge_target?: boolean;
		duplicate_edge_id?: boolean;
		teammate_ref?: "declared" | "undeclared";
	} = {},
): JsonObject {
	const teammateId = "teammate_writer";
	const edges: JsonObject[] = [
		{ edge_id: "edge_start_node", kind: "execution", from: { graph_node_id: "start" }, to: {
				graph_node_id: options.dangling_edge_target ? "missing" : "node",
			} },
		{ edge_id: "edge_node_output", kind: "execution", from: { graph_node_id: "node" }, to: { graph_node_id: "output" } },
		{ edge_id: "edge_output_parallel", kind: "execution", from: { graph_node_id: "output" }, to: { graph_node_id: "node_parallel" } },
		{ edge_id: "edge_parallel_typescript", kind: "execution", from: { graph_node_id: "node_parallel" }, to: { graph_node_id: "typescript" } },
		{ edge_id: "edge_typescript_end", kind: "execution", from: { graph_node_id: "typescript" }, to: { graph_node_id: "end" } },
	];
	if (options.duplicate_edge_id) {
		const first = edges[0];
		if (!first) throw new Error("normalized Graph edge fixture is missing");
		edges.push({ ...first });
	}
	return {
		nodes: [
			{ graph_node_id: "start", kind: "StartNode", config: {} },
			{
				graph_node_id: "node",
				kind: options.primary_kind ?? "AINode",

				config: { initial_prompt: "Run", context_mode: "fresh" },
				input_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "not_null",
							input: { kind: "control_handoff" },
						},
					},
				},
				ability_request: { id: "policy:node" },
				...(options.teammate_ref ? { teammate_ref: { teammateId: teammateId } } : {}),
			},
			{
				graph_node_id: "node_parallel",
				kind: "AINode",

				config: { initial_prompt: "Run parallel", context_mode: "fresh" },
			},
			{ graph_node_id: "output", kind: "OutputNode", config: {} },
			{
				graph_node_id: "typescript",
				kind: "TypeScriptNode",

				config: { code: "return 1" },
			},
			{ graph_node_id: "end", kind: "EndNode", config: {} },
		],
		edges,
		contract: {
			variables: [{ name: "answer", type: options.variable_type ?? "json" }],
			teammate_refs:
				options.teammate_ref === "declared" ? [{ teammateId: teammateId }] : [],
		},
	};
}

function snapshotDocument(graph: JsonObject) {
	return graphSnapshotDocument(graphPayloadFixture(graph));
}

function artifactTreeEntries(db: SessionDbHandle): string[] {
	const root = ensureWorkspaceStoragePaths(db.session.project_root).sessionArtifactsDir(db.session.session_id);
	if (!existsSync(root)) return [];
	return readdirSync(root, { recursive: true }).map(String).sort();
}

function sessionHandleWithoutImmediate(db: SessionDbHandle): SessionDbHandle {
	return {
		sqlite: db.sqlite,
		session: db.session,
		transaction: db.transaction.bind(db),
		close() {},
	};
}

function writableArtifactOperation(
	db: SessionDbHandle,
	suffix: string,
): string {
	const normalized = suffix.replaceAll(/[^a-z0-9_]/gu, "_");
	const owner = createActorConversation(db, {
		actor_id: `artifact_owner_${normalized}`,
		actor_kind: "captain",
		conversation_id: `artifact_conversation_${normalized}`,
		created_at: at,
	});
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `artifact_item_${normalized}`,
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "artifact owner",
			created_at: at,
		});
		return createTurnInTx(tx, {
			turn_id: `artifact_turn_${normalized}`,
			conversation_id: owner.conversation_id,
			input_item_id: item.item_id,
			actor_id: owner.actor_id,
			created_at: at,
		});
	});
	startTurn(db, turn.turn_id, at);
	return startModelCall(db, {
		model_call_id: `artifact_model_${normalized}`,
		turn_id: turn.turn_id,
		provider_id: "provider",
		model_id: "model",
		created_at: at,
	}).model_call_id;
}

async function runnableFlow(
	name: string,
	graphNodeId = "node",
): Promise<{
	db: SessionDbHandle;
	flowId: string;
	nodeId: string;
}> {
	const db = await freshDb(name);
	const graph = graphFixture(db);
	createFlowRun(db, {
		flow_run_id: "flow",
		graph_snapshot_id: graph.graph_snapshot_id,
		created_at: at,
	});
	markFlowRunRunning(db, "flow", at);
	createNodeRun(db, {
		node_run_id: "node",
		flow_run_id: "flow",
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: at,
	});
	startNodeRun(db, "node", at);
	return { db, flowId: "flow", nodeId: "node" };
}

function completedAINodeBoundary(
	db: SessionDbHandle,
	input: {
		actorId: string;
		conversationId: string;
		graphSnapshotId: string;
		prefix: string;
	},
): { flow_run_id: string; node_run_id: string } {
	const owner = db.sqlite
		.prepare("SELECT teammate_id FROM actors WHERE actor_id=?")
		.get(input.actorId) as { teammate_id: string | null } | undefined;
	if (!owner) throw new Error(`Missing AINode owner Actor ${input.actorId}.`);
	const flowRunId = `${input.prefix}_flow`;
	const nodeRunId = `${input.prefix}_node`;
	const turnId = `${input.prefix}_turn`;
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: input.graphSnapshotId,
		created_at: at,
	});
	markFlowRunRunning(db, flowRunId, at);
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "node",
		status: "ready",
		created_at: at,
	});
	startNodeRun(db, nodeRunId, at);
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `${input.prefix}_input`,
			conversation_id: input.conversationId,
			item_kind: "user_input",
			text_body: "completed boundary",
			created_at: at,
		});
		return createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: input.conversationId,
			input_item_id: item.item_id,
			actor_id: input.actorId,
			node_run_id: nodeRunId,
			execution_teammate_id: owner.teammate_id ?? undefined,
			created_at: at,
		});
	});
	startTurn(db, turn.turn_id, at);
	terminalizeTurn(db, {
		turn_id: turn.turn_id,
		status: "completed",
		terminal_at: at,
	});
	return { flow_run_id: flowRunId, node_run_id: nodeRunId };
}

async function bareRunningFlow(name: string): Promise<{
	db: SessionDbHandle;
	flowId: string;
}> {
	const db = await freshDb(name);
	const graph = graphFixture(db);
	createFlowRun(db, {
		flow_run_id: "flow",
		graph_snapshot_id: graph.graph_snapshot_id,
		created_at: at,
	});
	markFlowRunRunning(db, "flow", at);
	return { db, flowId: "flow" };
}

async function runningCaptainTurn(name: string): Promise<{
	db: SessionDbHandle;
	actorId: string;
	conversationId: string;
	turnId: string;
}> {
	const db = await freshDb(name);
	const owner = createActorConversation(db, {
		actor_id: "captain",
		actor_kind: "captain",
		conversation_id: "conversation",
		created_at: at,
	});
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "input",
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "input",
			created_at: at,
		});
		return createTurnInTx(tx, {
			turn_id: "turn",
			conversation_id: owner.conversation_id,
			input_item_id: item.item_id,
			actor_id: owner.actor_id,
			created_at: at,
		});
	});
	startTurn(db, turn.turn_id, at);
	return {
		db,
		actorId: owner.actor_id,
		conversationId: owner.conversation_id,
		turnId: turn.turn_id,
	};
}

async function runningAINode(name: string): Promise<{
	db: SessionDbHandle;
	actorId: string;
	flowId: string;
	nodeId: string;
	conversationId: string;
	turnId: string;
}> {
	const flowRun = await runnableFlow(name);
	const owner = createActorConversation(flowRun.db, {
		actor_id: "teammate",
		actor_kind: "teammate",
		teammate_id: "teammate:one",
		conversation_id: "teammate_conversation",
		created_at: at,
	});
	const turn = flowRun.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "failed_input",
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "input",
			created_at: at,
		});
		return createTurnInTx(tx, {
			turn_id: "failed_turn",
			conversation_id: owner.conversation_id,
			input_item_id: item.item_id,
			actor_id: owner.actor_id,
			node_run_id: flowRun.nodeId,
			execution_teammate_id: "teammate:one",
			created_at: at,
		});
	});
	startTurn(flowRun.db, turn.turn_id, at);
	return {
		db: flowRun.db,
		actorId: owner.actor_id,
		flowId: flowRun.flowId,
		nodeId: flowRun.nodeId,
		conversationId: owner.conversation_id,
		turnId: turn.turn_id,
	};
}

function expectDependencySummary(
	fixture: {
		db: SessionDbHandle;
		turnId: string;
		nodeId: string;
		flowId: string;
	},
	status: "waiting_input" | "waiting_agent" | "waiting_tool",
): void {
	expect(turnStatus(fixture.db, fixture.turnId)).toBe(status);
	expect(
		fixture.db.sqlite
			.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
			.get(fixture.nodeId),
	).toEqual({ status });
	expect(flowRunStatus(fixture.db, fixture.flowId).status).toBe(status);
}

function readyEventCounts(fixture: {
	db: SessionDbHandle;
	turnId: string;
	nodeId: string;
}): { turn: number; node: number } {
	return {
		turn: (
			fixture.db.sqlite
				.prepare(`
					SELECT count(*) AS count FROM events
					WHERE event_type='turn.ready' AND subject_kind='turn' AND subject_id=?
				`)
				.get(fixture.turnId) as { count: number }
		).count,
		node: (
			fixture.db.sqlite
				.prepare(`
					SELECT count(*) AS count FROM events
					WHERE event_type='node_run.ready' AND subject_kind='node_run' AND subject_id=?
				`)
				.get(fixture.nodeId) as { count: number }
		).count,
	};
}

function turnControl(
	commandType:
		| "turn.pause"
		| "turn.continue"
		| "turn.retry_interrupted",
	clientId: string,
	fixture: { conversationId: string; turnId: string },
) {
	return {
		client_command_id: clientId,
		command_type: commandType,
		conversation_id: fixture.conversationId,
		turn_id: fixture.turnId,
		server_ids: { command_id: `${clientId}_command` },
		now: at,
	} as const;
}

function flowControl(
	commandType: "flow.pause" | "flow.continue" | "flow.stop",
	clientId: string,
	fixture: { flowId: string },
) {
	return {
		client_command_id: clientId,
		command_type: commandType,
		flow_run_id: fixture.flowId,
		server_ids: { command_id: `${clientId}_command` },
		now: at,
	} as const;
}

function createRunningActorTurn(
	db: SessionDbHandle,
	actorId: string,
	conversationId: string,
	prefix: string,
): string {
	const turnId = `${prefix}_turn`;
	const owner = db.sqlite
		.prepare("SELECT teammate_id FROM actors WHERE actor_id=?")
		.get(actorId) as { teammate_id: string | null };
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `${prefix}_input`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "input",
			created_at: at,
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			actor_id: actorId,
			execution_teammate_id: owner.teammate_id ?? undefined,
			created_at: at,
		});
	});
	startTurn(db, turnId, at);
	return turnId;
}

function createAgentSpawnTool(
	db: SessionDbHandle,
	turnId: string,
	prefix: string,
): string {
	const modelCallId = `${prefix}_model`;
	const toolCallItemId = `${prefix}_call`;
	const toolInvocationId = `${prefix}_tool`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turnId,
		provider_id: "provider",
		model_id: "model",
		created_at: at,
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_id: toolCallItemId,
				item_kind: "tool_call",
				json_body: { child: "child" },
			},
		],
		outcome: "success",
		terminal_at: at,
	});
	startToolInvocation(db, {
		tool_invocation_id: toolInvocationId,
		tool_id: "tool:agent.spawn",
		source: {
			model_call_id: modelCallId,
			tool_call_item_id: toolCallItemId,
		},
		created_at: at,
	});
	return toolInvocationId;
}

function createAgentSpawnTools(
	db: SessionDbHandle,
	turnId: string,
	prefixes: readonly string[],
): void {
	const modelCallId = `${prefixes.join("_")}_model`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turnId,
		provider_id: "provider",
		model_id: "model",
		created_at: at,
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: prefixes.map((prefix) => ({
			item_id: `${prefix}_call`,
			item_kind: "tool_call" as const,
			json_body: { child: "child" },
		})),
		outcome: "success",
		terminal_at: at,
	});
	for (const prefix of prefixes) {
		startToolInvocation(db, {
			tool_invocation_id: `${prefix}_tool`,
			tool_id: "tool:agent.spawn",
			source: {
				model_call_id: modelCallId,
				tool_call_item_id: `${prefix}_call`,
			},
			created_at: at,
		});
	}
}

function expectInvalidToolResult(
	db: SessionDbHandle,
	toolInvocationId: string,
	resultItemId: string,
): void {
	expect(
		db.sqlite
			.prepare(
				`SELECT operation_status, outcome FROM operations WHERE operation_id=?`,
			)
			.get(toolInvocationId),
	).toEqual({ operation_status: "finished", outcome: "invalid" });
	expect(
		db.sqlite
			.prepare(
				"SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?",
			)
			.get(toolInvocationId),
	).toEqual({ result_item_id: resultItemId });
	const normalized = readNormalizedToolResultItemSync(db, resultItemId);
	expect(normalized).toMatchObject({
		tool_invocation_id: toolInvocationId,
		ok: false,
		payload_kind: "tool_result",
		render_profile: "toolResult",
	});
	expect(normalized.payload.structured).toEqual(normalized.error);
}

function invalidSpawnResultItem(
	result: ReturnType<typeof spawnAgentChild>,
): string {
	if (result.kind !== "invalid") {
		throw new Error(`Expected invalid Agent spawn, received ${result.kind}.`);
	}
	return result.result_item_id;
}

function turnExists(db: SessionDbHandle, turnId: string): boolean {
	return Boolean(
		db.sqlite
			.prepare("SELECT 1 AS present FROM turns WHERE turn_id=?")
			.get(turnId),
	);
}

function turnStatus(db: SessionDbHandle, turnId: string): string {
	return (
		db.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(turnId) as {
			status: string;
		}
	).status;
}

function flowRunStatus(
	db: SessionDbHandle,
	flowRunId: string,
): { status: string; started_at: string | null } {
	return db.sqlite
		.prepare("SELECT status, started_at FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as { status: string; started_at: string | null };
}

function rows(db: SessionDbHandle, table: string): unknown[] {
	return db.sqlite.prepare(`SELECT * FROM ${table}`).all();
}

function eventTypesAfter(db: SessionDbHandle, eventCount: number): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT event_type FROM events WHERE event_seq>? ORDER BY event_seq",
			)
			.all(eventCount) as Array<{ event_type: string }>
	).map((event) => event.event_type);
}

function tableNames(db: SessionDbHandle): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
			)
			.all() as Array<{ name: string }>
	).map((row) => row.name);
}

function assertIntegrity(db: SessionDbHandle): void {
	expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
		integrity_check: "ok",
	});
	expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}
