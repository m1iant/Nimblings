import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { JsonValue } from "../../../../../core";
import {
	listIntrospectionFlowRunVariablesSync,
	listIntrospectionGuardChecksSync,
	listIntrospectionGuardPolicyDecisionsSync,
	listIntrospectionInputRequestsSync,
	listIntrospectionNodeResultsSync,
	listIntrospectionNodeRunsSync,
	listIntrospectionOutputNodeEmissionsSync,
	readIntrospectionFlowRunSync,
} from "../../../../../storage/repositoryReaders/introspectionFlowListReadPlans";
import {
	readIntrospectionAgentsExactSync,
	readIntrospectionConversationsExactSync,
	readIntrospectionConversationTurnsExactSync,
} from "../../../../../storage/repositoryReaders/introspectionHistoryListReadPlans";
import type {
	IntrospectionListPage,
	IntrospectionListScanBoundary,
	IntrospectionReadFacade,
} from "../../../../../introspection";
import {
	completeNodeWithoutResult,
	completeModelCall,
	completeToolInvocation,
	completeTypeScriptExecution,
	createActorConversation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageIntrospectionReadFacade,
	listFlowRunOperationWindow,
	listFlowRunOperationWindowSync,
	listOperations,
	listOperationsSync,
	markFlowRunRunning,
	startModelCall,
	startNodeRun,
	startToolInvocation,
	startTurn,
	startTypeScriptExecution,
	terminalizeTurn,
	type SessionDbHandle,
	type StorageTransaction,
} from "../../../../../storage";
import { createActorConversationInTx, transitionActorLifecycleInTx } from "../../../../../storage/agents/actorWriter";
import { closeConversationInTx } from "../../../../../storage/conversations/conversationWriter";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx, startTurnInTx, terminalizeTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { completeModelCallInTx, startModelCallInTx } from "../../../../../storage/operations/modelCallWriter";
import { completeToolInvocationInTx, startToolInvocationInTx } from "../../../../../storage/operations/toolInvocationWriter";
import { completeNodeWithoutResultInTx } from "../../../../../storage/flowRuns/nodeRunWriter";
import { spawnAgentChildInTx } from "../../../../../storage/agents/agentSpawnFactOwner";
import {
	completeTypeScriptExecutionInTx,
	startTypeScriptExecutionInTx,
} from "../../../../../storage/operations/executionArtifactFactOwner";
import {
	createNodeRunInTx,
	startNodeRunInTx,
} from "../../../../../storage/flowRuns/nodeRunWriter";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	completeTestModelToolInvocationInTx,
} from "../../../../support/harnesses/storageHarness";
import {
	closeTempSessionDb,
	openTempSessionDb,
	openTempSessionDbSync,
	reopenTempSessionDb,
} from "../../../../support/storage/tempSessionDbHooks";
import {
	assertPageFirstQueryPlan,
	collectBoundedModelContinuationWork,
	type CapturedSqlExecution,
	instrumentSqlExecutions,
	measureCapturedSqlWorkGroups as measureCapturedGroups,
	openSqlWorkFixtureSession,
	readSystemSqliteVersion,
	type SqlWorkPlanFamily as PageWorkPlanFamily,
	type SqlWorkMeasurement as PageWorkMeasurement,
} from "../../../../support/fixtures/storage/introspectionSqlWork.support";
import { createOperationFilterFixture } from "../../../../support/fixtures/storage/operationFilterMatrixFixture.support";
import { testTime } from "../../../../support/common/testTime";

describe("bounded relational Operation reads", () => {
	let modelContinuationFixture: ModelContinuationFixture;

	beforeAll(() => {
		const fixtureSession = openSqlWorkFixtureSession();
		const { db } = fixtureSession;
		modelContinuationFixture = {
			db,
			dispose: fixtureSession.dispose,
			population: createRareOperationPageWorkPopulation(
				db,
				"continuation_work",
				1_024,
				[1, 64, 512, 1_024],
			),
		};
	});

	afterAll(() => {
		modelContinuationFixture.dispose();
	});

	it("returns active and continued recent Flow Operations without Event-order skips", async () => {
		let db = await openTempSessionDb();
		const owner = createRunningToolNodes(db, "budget", 25);
		for (let index = 0; index < 22; index += 1) {
			startToolInvocation(db, {
				tool_invocation_id: toolId(index),
				tool_id: "tool:test.budget",
				direct: {
					node_run_id: owner.nodeRunIds[index] as string,
					input: { index },
				},
				created_at: at(index + 10),
			});
			completeToolInvocation(db, {
				tool_invocation_id: toolId(index),
				outcome: "success",
				result: { index },
				terminal_at: at(40),
			});
		}
		for (let index = 22; index < 25; index += 1) {
			startToolInvocation(db, {
				tool_invocation_id: toolId(index),
				tool_id: "tool:test.budget",
				direct: {
					node_run_id: owner.nodeRunIds[index] as string,
					input: { index },
				},
				created_at: at(index + 10),
			});
		}
		const window = await listFlowRunOperationWindow(db, owner.flowRunId);
		expect(window.active_operations.map((row) => row.operation_id)).toEqual([
			toolId(24),
			toolId(23),
			toolId(22),
		]);
		expect(window.recent_operations).toHaveLength(17);
		expect(window.recent_operations.map((row) => row.operation_id)).toEqual(
			Array.from({ length: 17 }, (_, offset) => toolId(21 - offset)),
		);
		expect(
			window.recent_operations.every(
				(row, index, rows) =>
					index === 0 ||
					(rows[index - 1]?.latest_event_seq ?? 0) > row.latest_event_seq,
			),
		).toBe(true);
		expect(
			window.recent_operations.every(
				(row) => row.flow_run_id === owner.flowRunId,
			),
		).toBe(true);
		expect(window.recent_operations.map((row) => row.updated_at)).toEqual(
			Array.from({ length: 17 }, () => at(40)),
		);
		expect(window.recent_search_exhausted).toBe(false);
		expect(window.recent_next_before_event_seq).toEqual(expect.any(Number));
		const continued = await listFlowRunOperationWindow(db, owner.flowRunId, {
			recentBeforeEventSeq: window.recent_next_before_event_seq,
		});
		expect(continued.recent_operations.map((row) => row.operation_id)).toEqual(
			Array.from({ length: 5 }, (_, offset) => toolId(4 - offset)),
		);
		expect(continued.recent_search_exhausted).toBe(true);
		expect(
			[...window.recent_operations, ...continued.recent_operations].map(
				(row) => row.operation_id,
			),
		).toEqual(Array.from({ length: 22 }, (_, offset) => toolId(21 - offset)));
		const absentFlow = await listFlowRunOperationWindow(
			db,
			"flow_not_owned_by_session",
		);
		expect(absentFlow).toMatchObject({
			active_operations: [],
			recent_operations: [],
			active_search_exhausted: true,
			recent_search_exhausted: false,
			recent_next_before_event_seq: expect.any(Number),
		});
		const boundedActive = await listFlowRunOperationWindow(
			db,
			owner.flowRunId,
			{
				activeLimit: 2,
			},
		);
		expect(boundedActive.active_operations).toHaveLength(2);
		expect(boundedActive.active_search_exhausted).toBe(false);
		expect(boundedActive.active_next_before_event_seq).toEqual(
			expect.any(Number),
		);
		db = await reopenTempSessionDb(db);
		expect(await listFlowRunOperationWindow(db, owner.flowRunId)).toEqual(
			window,
		);
	});

	it("uses two bounded keyed statements per window and never materializes subtype bodies", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningToolNodes(db, "statement", 4);
		for (let index = 0; index < 4; index += 1) {
			startToolInvocation(db, {
				tool_invocation_id: `tool_statement_${index}`,
				tool_id: "tool:test.statement",
				direct: {
					node_run_id: owner.nodeRunIds[index] as string,
					input: { index },
				},
				created_at: at(index + 10),
			});
		}

		const statements: string[] = [];
		const captured: CapturedSqlExecution[] = [];
		const window = db.transaction((tx) =>
			listFlowRunOperationWindowSync(
				instrumentTransaction(instrumentSqlExecutions(tx, captured), statements),
				owner.flowRunId,
			),
		);
		expect(window.active_operations).toHaveLength(4);
		expect(statements).toHaveLength(4);
		expect(captured.map((entry) => entry.rows.length)).toEqual([4, 4, 4, 0]);
		for (const statement of statements) {
			expect(statement).not.toMatch(/\b(?:result_json|detail_json|error_json|direct_input_json|text_body|json_body)\b/iu);
		}
		expect(bindingValues(captured[0] as CapturedSqlExecution)).toContain(101);
		expect(bindingValues(captured[2] as CapturedSqlExecution)).toContain(21);
		expect(captured[1]?.rows.map((row) => requiredJsonRecord(row, "Operation").operation_id).sort()).toEqual(window.active_operations.map((row) => row.operation_id).sort());
	});

	it("bounds real SQLite VM work for shared Operation pages", () => {
		assertPageWorkBudgetCase(
			[
				"operations.recent",
				"operations.range",
				"model_calls.lifecycle_and_subtype",
				"related_tool_lookup",
			],
			{ assertVersions: true },
		);
	});

	it("bounds rare relational and subtype Operation admission behind 512 newer nonmatches", () => {
		assertRareOperationPageWork();
	});

	it("enumerates common-domain continuation at population 1024", () => {
		assertModelContinuationWork(
			modelContinuationFixture,
			"provider",
			[1_024],
			false,
		);
	});

	it("enumerates cross-family continuation at population 1024", () => {
		assertModelContinuationWork(
			modelContinuationFixture,
			"provider_actor",
			[1_024],
			false,
		);
	});

	it("measures every common-domain continuation request", () => {
		assertModelContinuationWork(modelContinuationFixture, "provider");
	});

	it("measures every cross-family continuation request", () => {
		assertModelContinuationWork(modelContinuationFixture, "provider_actor");
	});

	it("bounds real SQLite VM work for Tool, TypeScript, and Flow windows", () => {
		assertPageWorkBudgetCase(
			[
				"tool_invocations.lifecycle_and_subtype",
				"typescript_executions.lifecycle_and_subtype",
			],
			{ includeFlowWindow: true, populationKind: "subtype" },
		);
	});

	// Includes 512-owner fixture creation, external SQLite measurements and recoverable cleanup.
	it("bounds real SQLite VM work for Conversation and Turn pages", () => {
		assertRareHistoryPageWork("conversation_turn");
	}, testTime(15_000));

	it("bounds real SQLite VM work for Agent pages", () => {
		assertRareHistoryPageWork("agent");
	}, testTime(15_000));

	it("enumerates every different History admission-family pair", () => {
		assertHistoryAdmissionFamilyPairs();
	});

	it("keeps Conversation reads keyed, limit+1 bounded, and call-ordinal stable", async () => {
		const db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "conversation_budget");
		for (let index = 0; index < 5; index += 1) {
			startModelCall(db, {
				model_call_id: `model_conversation_${index}`,
				turn_id: owner.turnId,
				provider_id: "fake",
				model_id: "budget",
				created_at: at(index + 10),
			});
			completeModelCall(db, {
				model_call_id: `model_conversation_${index}`,
				responses: [
					{ item_kind: "assistant_output", text_body: `response ${index}` },
				],
				terminal_at: at(index + 20),
			});
		}

		const page = await listOperations(db, {
			conversation_id: owner.conversationId,
			limit: 2,
		});
		expect(page.items.map((row) => row.operation_id)).toEqual([
			"model_conversation_4",
			"model_conversation_3",
		]);
		expect(page.search_exhausted).toBe(false);
		expect(
			await listOperations(db, {
				conversation_id: "conversation_not_owned_by_session",
				limit: 2,
			}),
		).toMatchObject({ items: [] });
	});

	it("applies every Operation-backed filter before limit from one query-kind matrix", async () => {
		const db = await openTempSessionDb();
		const first = createOperationFilterFixture(db, "matrix_a", 0, true);
		const second = createOperationFilterFixture(db, "matrix_b", 40, false);
		const rows = (await listOperations(db, { limit: 100 })).items;
		const rowById = new Map(rows.map((row) => [row.operation_id, row]));
		const row = (operationId: string) => {
			const value = rowById.get(operationId);
			if (!value) throw new Error(`Missing Operation ${operationId}.`);
			return value;
		};
		const snapshotEventSeq = currentMaxEventSeq(db);
		const facade = createStorageIntrospectionReadFacade(db, {
			snapshotEventSeq,
		});

		const cases: Record<
			OperationListQueryKind,
			readonly OperationFilterCase[]
		> = {
			operations: [
				filterCase("operation_id", first.modelCallId, first.modelCallId),
				filterCase("actor_id", first.actorId, first.modelToolId),
				filterCase("conversation_id", first.conversationId, first.modelToolId),
				filterCase("turn_id", first.turnId, first.modelToolId),
				filterCase("flow_run_id", first.flowRunId, first.typeScriptPeerId),
				filterCase("node_run_id", first.aiNodeRunId, first.modelToolId),
				filterCase(
					"graph_snapshot_id",
					first.graphSnapshotId,
					first.typeScriptPeerId,
				),
				filterCase("graph_node_id", first.aiGraphNodeId, first.modelToolId),
				filterCase("operation_kind", "model", second.modelCallId),
				filterCase("operation_status", "finished", second.typeScriptId),
				filterCase("outcome", "denied", first.modelToolId),
				filterCase(
					"after_event_seq",
					row(first.typeScriptPeerId).latest_event_seq,
					second.typeScriptPeerId,
				),
				filterCase(
					"before_event_seq",
					row(second.modelCallId).starting_event_seq,
					first.typeScriptPeerId,
				),
			],
			model_calls: [
				filterCase("operation_id", first.modelCallId, first.modelCallId),
				filterCase("model_call_id", first.modelCallId, first.modelCallId),
				filterCase("actor_id", first.actorId, first.modelCallId),
				filterCase("conversation_id", first.conversationId, first.modelCallId),
				filterCase("turn_id", first.turnId, first.modelCallId),
				filterCase("flow_run_id", first.flowRunId, first.modelCallId),
				filterCase("node_run_id", first.aiNodeRunId, first.modelCallId),
				filterCase(
					"graph_snapshot_id",
					first.graphSnapshotId,
					first.modelCallId,
				),
				filterCase("graph_node_id", first.aiGraphNodeId, first.modelCallId),
				filterCase("operation_kind", "model", second.modelCallId),
				filterCase("operation_status", "finished", first.modelCallId),
				filterCase("outcome", "success", first.modelCallId),
				filterCase("provider_id", first.providerId, first.modelCallId),
				filterCase("model_id", first.modelId, first.modelCallId),
				filterCase(
					"after_event_seq",
					row(first.modelCallId).latest_event_seq,
					second.modelCallId,
				),
				filterCase(
					"before_event_seq",
					row(second.modelCallId).starting_event_seq,
					first.modelCallId,
				),
			],
			tool_invocations: [
				filterCase("operation_id", first.modelToolId, first.modelToolId),
				filterCase("tool_invocation_id", first.modelToolId, first.modelToolId),
				filterCase("actor_id", first.actorId, first.modelToolId),
				filterCase("conversation_id", first.conversationId, first.modelToolId),
				filterCase("turn_id", first.turnId, first.modelToolId),
				filterCase("flow_run_id", first.flowRunId, first.modelToolId),
				filterCase("node_run_id", first.aiNodeRunId, first.modelToolId),
				filterCase(
					"graph_snapshot_id",
					first.graphSnapshotId,
					first.modelToolId,
				),
				filterCase("graph_node_id", first.aiGraphNodeId, first.modelToolId),
				filterCase("operation_kind", "tool", second.directToolId),
				filterCase("operation_status", "finished", first.modelToolId),
				filterCase("outcome", "denied", first.modelToolId),
				filterCase("tool_id", first.toolId, first.modelToolId),
				filterCase("source_kind", "model", first.modelToolId),
				filterCase(
					"invocation_surface",
					"ai_node_tool_call",
					first.modelToolId,
				),
				filterCase(
					"after_event_seq",
					row(first.modelToolId).latest_event_seq,
					second.directToolId,
				),
				filterCase(
					"before_event_seq",
					row(second.directToolId).starting_event_seq,
					first.modelToolId,
				),
			],
			typescript_executions: [
				filterCase("operation_id", first.typeScriptId, first.typeScriptId),
				filterCase(
					"typescript_execution_id",
					first.typeScriptId,
					first.typeScriptId,
				),
				filterCase("flow_run_id", first.flowRunId, first.typeScriptPeerId),
				filterCase(
					"node_run_id",
					first.typeScriptNodeRunId,
					first.typeScriptId,
				),
				filterCase(
					"graph_snapshot_id",
					first.graphSnapshotId,
					first.typeScriptPeerId,
				),
				filterCase(
					"graph_node_id",
					first.typeScriptGraphNodeId,
					first.typeScriptId,
				),
				filterCase("operation_kind", "typescript", first.typeScriptPeerId),
				filterCase(
					"operation_status",
					"starting",
					second.typeScriptPeerId,
					second.flowRunId,
				),
				filterCase("outcome", "success", first.typeScriptId),
				filterCase(
					"after_event_seq",
					row(first.typeScriptId).latest_event_seq,
					first.typeScriptPeerId,
				),
				filterCase(
					"before_event_seq",
					row(first.typeScriptPeerId).starting_event_seq,
					first.typeScriptId,
				),
			],
		};

		for (const kind of OPERATION_LIST_QUERY_KINDS) {
			const coveredKeys = new Set(cases[kind].map((entry) => entry.key));
			expect(coveredKeys, `${kind} filter coverage`).toEqual(
				new Set(OPERATION_FILTER_KEYS_BY_KIND[kind]),
			);
			for (const entry of cases[kind]) {
				const filter: Record<string, JsonValue> = {
					...(kind === "typescript_executions"
						? { flow_run_id: entry.flowRunId ?? first.flowRunId }
						: {}),
					[entry.key]: entry.value,
				};
				const evidence = await queryEvidence(facade, kind, filter);
				expect(evidence, `${kind}.${entry.key}`).toHaveLength(1);
				expect(operationBackedId(kind, evidence[0] as JsonValue)).toBe(
					entry.expectedOperationId,
				);
			}
		}

		const operationCountBefore = rows.length;
		for (const identity of [
			{
				kind: "model_calls",
				subtypeKey: "model_call_id",
				matchingId: first.modelCallId,
				conflictingId: second.modelCallId,
			},
			{
				kind: "tool_invocations",
				subtypeKey: "tool_invocation_id",
				matchingId: first.modelToolId,
				conflictingId: second.directToolId,
			},
			{
				kind: "typescript_executions",
				subtypeKey: "typescript_execution_id",
				matchingId: first.typeScriptId,
				conflictingId: first.typeScriptPeerId,
			},
		] as const) {
			const requiredFlow: Record<string, JsonValue> =
				identity.kind === "typescript_executions"
					? { flow_run_id: first.flowRunId }
					: {};
			const matching = await queryEvidence(facade, identity.kind, {
				...requiredFlow,
				operation_id: identity.matchingId,
				[identity.subtypeKey]: identity.matchingId,
			});
			expect(
				matching,
				`${identity.kind} matching identity conjunction`,
			).toHaveLength(1);
			const conflicting = await queryEvidence(facade, identity.kind, {
				...requiredFlow,
				operation_id: identity.matchingId,
				[identity.subtypeKey]: identity.conflictingId,
			});
			expect(
				conflicting,
				`${identity.kind} conflicting identity conjunction`,
			).toEqual([]);
		}
		expect((await listOperations(db, { limit: 100 })).items).toHaveLength(
			operationCountBefore,
		);
		expect(currentMaxEventSeq(db), "filter reads must not append Events").toBe(
			snapshotEventSeq,
		);
	});

	it("enumerates every different Operation admission-family pair through the shared bounded continuation", async () => {
		const db = await openTempSessionDb();
		const first = createOperationFilterFixture(db, "matrix_a", 0, true);
		const second = createOperationFilterFixture(db, "matrix_b", 40, false);
		const rows = (await listOperations(db, { limit: 100 })).items;
		const rowById = new Map(rows.map((row) => [row.operation_id, row]));
		const requiredRow = (operationId: string) => {
			const row = rowById.get(operationId);
			if (!row) throw new Error(`Missing Operation ${operationId}.`);
			return row;
		};
		const snapshotEventSeq = currentMaxEventSeq(db);
		const facade = createStorageIntrospectionReadFacade(db, {
			snapshotEventSeq,
		});
		type FamilyCase = {
			filter: Record<string, JsonValue>;
			targetId: string;
		};
		const cases: Record<
			OperationListQueryKind,
			{
				required?: Record<string, JsonValue>;
				families: Partial<Record<OperationAdmissionFamily, FamilyCase>>;
			}
		> = {
			operations: {
				families: {
					ancestry: {
						filter: { actor_id: first.actorId },
						targetId: first.modelToolId,
					},
					kind: {
						filter: { operation_kind: "tool" },
						targetId: first.modelToolId,
					},
					state: {
						filter: { operation_status: "finished" },
						targetId: first.modelToolId,
					},
					outcome: {
						filter: { outcome: "denied" },
						targetId: first.modelToolId,
					},
					range: {
						filter: {
							before_event_seq: requiredRow(second.modelCallId)
								.starting_event_seq,
						},
						targetId: first.modelToolId,
					},
				},
			},
			model_calls: {
				families: {
					ancestry: {
						filter: { actor_id: first.actorId },
						targetId: first.modelCallId,
					},
					kind: {
						filter: { operation_kind: "model" },
						targetId: first.modelCallId,
					},
					state: {
						filter: { operation_status: "finished" },
						targetId: first.modelCallId,
					},
					outcome: {
						filter: { outcome: "success" },
						targetId: first.modelCallId,
					},
					range: {
						filter: {
							before_event_seq: requiredRow(second.modelCallId)
								.starting_event_seq,
						},
						targetId: first.modelCallId,
					},
					model: {
						filter: { provider_id: first.providerId },
						targetId: first.modelCallId,
					},
				},
			},
			tool_invocations: {
				families: {
					ancestry: {
						filter: { actor_id: first.actorId },
						targetId: first.modelToolId,
					},
					kind: {
						filter: { operation_kind: "tool" },
						targetId: first.modelToolId,
					},
					state: {
						filter: { operation_status: "finished" },
						targetId: first.modelToolId,
					},
					outcome: {
						filter: { outcome: "denied" },
						targetId: first.modelToolId,
					},
					range: {
						filter: {
							before_event_seq: requiredRow(second.directToolId)
								.starting_event_seq,
						},
						targetId: first.modelToolId,
					},
					tool: {
						filter: { tool_id: first.toolId },
						targetId: first.modelToolId,
					},
				},
			},
			typescript_executions: {
				required: { flow_run_id: first.flowRunId },
				families: {
					ancestry: {
						filter: { node_run_id: first.typeScriptNodeRunId },
						targetId: first.typeScriptId,
					},
					kind: {
						filter: { operation_kind: "typescript" },
						targetId: first.typeScriptId,
					},
					state: {
						filter: { operation_status: "finished" },
						targetId: first.typeScriptId,
					},
					outcome: {
						filter: { outcome: "success" },
						targetId: first.typeScriptId,
					},
					range: {
						filter: {
							before_event_seq: requiredRow(first.typeScriptPeerId)
								.starting_event_seq,
						},
						targetId: first.typeScriptId,
					},
				},
			},
		};
		const facts: Array<{
			kind: OperationListQueryKind;
			families: string;
			pages: number;
			empty_pages: number;
			rows: number;
		}> = [];
		const violations: string[] = [];
		for (const kind of OPERATION_LIST_QUERY_KINDS) {
			const actualFamilies = new Set(
				OPERATION_FILTER_KEYS_BY_KIND[kind]
					.map((key) => OPERATION_ADMISSION_FAMILY_BY_FILTER[key])
					.filter((family) => family !== "identity"),
			);
			const familyEntries = Object.entries(cases[kind].families).filter(
				(entry): entry is [OperationAdmissionFamily, FamilyCase] =>
					entry[1] !== undefined,
			);
			if (
				JSON.stringify([...actualFamilies].sort()) !==
				JSON.stringify(familyEntries.map(([family]) => family).sort())
			) {
				violations.push(`${kind}: family metadata and matrix disagree`);
			}
			for (let left = 0; left < familyEntries.length; left += 1) {
				for (let right = left + 1; right < familyEntries.length; right += 1) {
					const [leftFamily, leftCase] = familyEntries[left] as [
						OperationAdmissionFamily,
						FamilyCase,
					];
					const [rightFamily, rightCase] = familyEntries[right] as [
						OperationAdmissionFamily,
						FamilyCase,
					];
					const targetId = leftCase.targetId;
					if (rightCase.targetId !== targetId) {
						throw new Error(
							`${kind} family-pair target metadata is inconsistent.`,
						);
					}
					const result = await queryAllEvidence(facade, kind, {
						...cases[kind].required,
						...leftCase.filter,
						...rightCase.filter,
					});
					const ids = result.evidence.flatMap((value) => {
						const id = operationBackedId(kind, value);
						return id ? [id] : [];
					});
					facts.push({
						kind,
						families: `${leftFamily}+${rightFamily}`,
						pages: result.pages,
						empty_pages: result.emptyPages,
						rows: ids.length,
					});
					if (!ids.includes(targetId)) {
						violations.push(
							`${kind} ${leftFamily}+${rightFamily}: missing ${targetId}`,
						);
					}
					if (new Set(ids).size !== ids.length) {
						violations.push(
							`${kind} ${leftFamily}+${rightFamily}: duplicate IDs`,
						);
					}
				}
			}
		}
		expect(violations, JSON.stringify(facts, null, 2)).toEqual([]);
		expect(facts).toHaveLength(50);
		expect((await listOperations(db, { limit: 100 })).items).toHaveLength(
			rows.length,
		);
		expect(currentMaxEventSeq(db), "pair reads must not append Events").toBe(
			snapshotEventSeq,
		);
	});

	it("keeps every public list family on a limit-derived statement plan", async () => {
		const db = await openTempSessionDb();
		const first = createOperationFilterFixture(db, "matrix_a", 0, true);
		createOperationFilterFixture(db, "matrix_b", 40, false);
		const snapshotEventSeq = (
			db.sqlite
				.prepare("SELECT MAX(event_seq) AS event_seq FROM events")
				.get() as {
				event_seq: number;
			}
		).event_seq;
		const baseRequest = {
			include_content: "none" as const,
			include_debug_refs: false,
		};
		const flowInput = (limit: number) => ({
			filter: { flow_run_id: first.flowRunId },
			limit,
			through_event_seq: snapshotEventSeq,
			include_content: "none" as const,
		});
		const probes: Array<{
			name: string;
			maxStatements: number;
			run: (
				facade: IntrospectionReadFacade,
				limit: number,
				tx: StorageTransaction,
			) => unknown;
		}> = [
			...([
				["flow_variables", 1, listIntrospectionFlowRunVariablesSync],
				["node_runs", 1, listIntrospectionNodeRunsSync],
				["node_results", 2, listIntrospectionNodeResultsSync],
				["input_requests", 1, listIntrospectionInputRequestsSync],
				["output_node_emissions", 2, listIntrospectionOutputNodeEmissionsSync],
				["guard_checks", 1, listIntrospectionGuardChecksSync],
				["guard_policy_decisions", 1, listIntrospectionGuardPolicyDecisionsSync],
			] as const).map(([name, maxStatements, read]) => ({
				name,
				maxStatements,
				run: (ignoredFacade: IntrospectionReadFacade, limit: number, tx: StorageTransaction) =>
					read(tx, flowInput(limit)),
			})),
			{
				name: "flow_run(include_nodes)",
				maxStatements: 4,
				run: (ignoredFacade, limit, tx) => {
					const flowRun = readIntrospectionFlowRunSync(
						tx,
						first.flowRunId,
						snapshotEventSeq,
					);
					if (!flowRun) throw new Error("Statement fixture FlowRun is missing.");
					return {
						...flowRun,
						node_runs: listIntrospectionNodeRunsSync(tx, flowInput(limit)),
						node_results: listIntrospectionNodeResultsSync(tx, flowInput(limit)),
					};
				},
			},
			{
				name: "conversations",
				maxStatements: 1,
				run: (ignoredFacade, limit, tx) =>
					readIntrospectionConversationsExactSync(tx, {
						through_event_seq: snapshotEventSeq,
						limit,
					}),
			},
			{
				name: "conversation_turns",
				maxStatements: 1,
				run: (ignoredFacade, limit, tx) =>
					readIntrospectionConversationTurnsExactSync(tx, {
						through_event_seq: snapshotEventSeq,
						limit,
					}),
			},
			{
				name: "agents",
				maxStatements: 1,
				run: (ignoredFacade, limit, tx) =>
					readIntrospectionAgentsExactSync(tx, {
						through_event_seq: snapshotEventSeq,
						limit,
					}),
			},
			{
				name: "agent_spawns",
				maxStatements: 1,
				run: (facade, limit) =>
					facade.listAgentSpawns?.({ ...baseRequest, limit }),
			},
			{
				name: "model_calls",
				maxStatements: 2,
				run: (facade, limit) =>
					facade.listModelCalls?.({ ...baseRequest, limit }),
			},
			{
				name: "tool_invocations",
				maxStatements: 2,
				run: (facade, limit) =>
					facade.listToolInvocations?.({ ...baseRequest, limit }),
			},
			{
				name: "typescript_executions",
				maxStatements: 2,
				run: (facade, limit) =>
					facade.listTypeScriptExecutions?.({
						...baseRequest,
						limit,
						filter: { flow_run_id: first.flowRunId },
					}),
			},
		];
		for (const probe of probes) {
			const small = measureFacadeStatements(db, snapshotEventSeq, (facade, tx) =>
				probe.run(facade, 1, tx),
			);
			const large = measureFacadeStatements(db, snapshotEventSeq, (facade, tx) =>
				probe.run(facade, 100, tx),
			);
			const continuationBounded = new Set([
				"conversations",
				"conversation_turns",
				"agents",
				"model_calls",
				"tool_invocations",
				"typescript_executions",
			]).has(probe.name);
			if (continuationBounded) {
				expect(small.statements.length, `${probe.name} limit=1`).toBeLessThanOrEqual(3);
				expect(large.statements.length, `${probe.name} limit=100`).toBeLessThanOrEqual(
					102,
				);
			} else {
				expect(small.statements.length, `${probe.name} limit=1`).toBeLessThanOrEqual(
					probe.maxStatements,
				);
				expect(large.statements.length, `${probe.name} limit=100`).toBe(small.statements.length);
			}
			const bounded = small.executions.filter((entry) => bindingValues(entry).includes(2));
			expect(bounded.length, `${probe.name} limit+1 binding`).toBeGreaterThan(0);
			for (const execution of bounded) expect(execution.rows.length).toBeLessThanOrEqual(2);
		}
	});
});

function instrumentTransaction(
	tx: StorageTransaction,
	statements: string[],
): StorageTransaction {
	const sqlite = new Proxy(tx.sqlite, {
		get(target, property, receiver) {
			if (property === "prepare") {
				return (sql: string) => {
					statements.push(sql);
					return target.prepare(sql);
				};
			}
			return Reflect.get(target, property, receiver);
		},
	});
	return { ...tx, sqlite };
}

function measureFacadeStatements(
	db: SessionDbHandle,
	snapshotEventSeq: number,
	run: (facade: IntrospectionReadFacade, tx: StorageTransaction) => unknown,
): { statements: string[]; executions: CapturedSqlExecution[] } {
	const statements: string[] = [];
	const executions: CapturedSqlExecution[] = [];
	db.transaction((tx) => {
		const instrumented = instrumentTransaction(
			instrumentSqlExecutions(tx, executions),
			statements,
		);
		const facade = createStorageIntrospectionReadFacade(instrumented, {
			snapshotEventSeq,
		});
		const result = run(facade, instrumented);
		if (result instanceof Promise) {
			throw new Error(
				"Storage Introspection facade unexpectedly became async.",
			);
		}
	});
	return { statements, executions };
}

type PageWorkPopulation = {
	populationCount?: number;
	flowRunId: string;
	snapshotEventSeq: number;
	rangeAfterEventSeq: number;
	lastModelCallId: string;
	previousModelCallId?: string;
	rareConversationId?: string;
	rareTurnId?: string;
	rareActorId?: string;
	rareParentActorId?: string;
	captainActorId?: string;
	firstCommonActorId?: string;
	firstCommonTurnId?: string;
	lastCommonActorId?: string;
	lastCommonTurnId?: string;
	rareModelCallId?: string;
	rareToolInvocationId?: string;
	rareTypeScriptExecutionId?: string;
	rareStartingOperationId?: string;
	rareRunningOperationId?: string;
	rareDirectTurnToolId?: string;
	rareFrameworkToolId?: string;
	rareShellNodeToolId?: string;
	rareToolNodeToolId?: string;
	rareCaptainToolId?: string;
	rareAgentSpawnId?: string;
	rareAgentToolId?: string;
	rangeBeforeEventSeq?: number;
	fixedSnapshotEventSeq?: number;
	continuationSnapshotEventSeqs?: Record<number, number>;
	historySnapshotEventSeqs?: Record<number, number>;
	historyRangeAfterEventSeqs?: Record<number, number>;
	populationSuffix?: string;
};

type ModelContinuationFixture = {
	db: SessionDbHandle;
	dispose: () => void;
	population: PageWorkPopulation;
};

type PageWorkProbe = {
	name: string;
	planFamily: PageWorkPlanFamily;
	idColumn: string;
	baseWork: number;
	perRowWork: number;
	exactHistory?: boolean;
	currentBoundary?: boolean;
	snapshotEventSeq?: (population: PageWorkPopulation) => number;
	run: (
		facade: IntrospectionReadFacade,
		tx: StorageTransaction,
		population: PageWorkPopulation,
	) => unknown;
	extractIds: (result: unknown) => string[];
	expectedIds?: (population: PageWorkPopulation) => string[];
};

type CapturedPageWorkGroup = {
	name: string;
	planFamily: PageWorkPlanFamily;
	resultIds: string[];
	executions: CapturedSqlExecution[];
	candidateIds?: string[];
	sentinelIds?: string[];
};

function assertRareOperationPageWork(
	counts: readonly number[] = [1, 64, 512],
): void {
	const largestCount = Math.max(...counts);
	if (!Number.isSafeInteger(largestCount) || largestCount < 1) {
		throw new Error("Rare Operation page work requires a positive population.");
	}
	const db = openTempSessionDbSync();
	const fullPopulation = createRareOperationPageWorkPopulation(
		db,
		`rare_${largestCount}`,
		largestCount,
		counts,
	);
	const suffix = requiredPopulationId(
		fullPopulation.populationSuffix,
		"population suffix",
	);
	const databases = counts.map((count) => {
		const snapshotEventSeq =
			fullPopulation.continuationSnapshotEventSeqs?.[count];
		if (!snapshotEventSeq) {
			throw new Error(`Rare Operation fixture omitted snapshot N=${count}.`);
		}
		const prefix = `model_rare_operation_common_${suffix}_`;
		return {
			count,
			db,
			population: {
				...fullPopulation,
				populationCount: count,
				snapshotEventSeq,
				lastModelCallId: `${prefix}${String(count - 1).padStart(4, "0")}`,
				previousModelCallId:
					count > 1
						? `${prefix}${String(count - 2).padStart(4, "0")}`
						: undefined,
			},
		};
	});
	const baseRequest = {
		limit: 1,
		include_content: "none" as const,
		include_debug_refs: false,
	};
	const probes: PageWorkProbe[] = (
		["actor_id", "conversation_id", "turn_id"] as const
	).map((key) => ({
		name: `operations.${key}`,
		planFamily: "operation" as const,
		idColumn: "operation_id",
		baseWork: 30_000,
		perRowWork: 10_000,
		run: (facade, ignoredTx, population) =>
			facade.listOperations?.({
				...baseRequest,
				filter: {
					[key]:
						key === "actor_id"
							? requiredPopulationId(population.rareActorId, key)
							: key === "conversation_id"
								? requiredPopulationId(population.rareConversationId, key)
								: requiredPopulationId(population.rareTurnId, key),
				},
			}),
		extractIds: (result) =>
			jsonArrayRecords(result).map((row) =>
				requiredString(row.operation_id, "operation_id"),
			),
		expectedIds: (population) => [
			requiredPopulationId(population.rareToolInvocationId, "ToolInvocation"),
			requiredPopulationId(population.rareModelCallId, "ModelCall"),
		],
	}));
	probes.push(
		...(
			[
				[
					"flow_run_id",
					(population: PageWorkPopulation) => population.flowRunId,
				],
				["node_run_id", () => "node_rare_operation_ai"],
				[
					"graph_snapshot_id",
					() => "snapshot_rare_operation",
				],
				["graph_node_id", () => "ai_rare_operation"],
				["operation_kind", () => "typescript"],
				[
					"operation_status",
					() => "finished",
				],
				[
					"outcome",
					() => "denied",
				],
			] as const
		).map(([key, value]) => ({
			name: `operations.${key}`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 30_000,
			perRowWork: 10_000,
			run: (
				facade: IntrospectionReadFacade,
				ignoredTx: StorageTransaction,
				population: PageWorkPopulation,
			) =>
				facade.listOperations?.({
					...baseRequest,
					filter: { [key]: value(population) },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.operation_id, "operation_id"),
				),
			expectedIds: (population: PageWorkPopulation) => {
				if (key === "operation_kind") {
					return [
						requiredPopulationId(population.rareTypeScriptExecutionId, key),
					];
				}
				if (key === "outcome") {
					return [requiredPopulationId(population.rareToolInvocationId, key)];
				}
				if (key === "node_run_id" || key === "graph_node_id") {
					return [
						requiredPopulationId(population.rareToolInvocationId, key),
						requiredPopulationId(population.rareModelCallId, key),
					];
				}
				return [
					requiredPopulationId(population.rareTypeScriptExecutionId, key),
					requiredPopulationId(population.rareToolInvocationId, key),
				];
			},
		})),
		...(
			[
				[
					"source_kind",
					"direct_turn",
					(population: PageWorkPopulation) => [population.rareDirectTurnToolId],
				],
				[
					"source_kind",
					"direct_node",
					(population: PageWorkPopulation) => [
						population.rareToolNodeToolId,
						population.rareShellNodeToolId,
					],
				],
				[
					"invocation_surface",
					"framework",
					(population: PageWorkPopulation) => [population.rareFrameworkToolId],
				],
				[
					"invocation_surface",
					"shell_node",
					(population: PageWorkPopulation) => [population.rareShellNodeToolId],
				],
				[
					"invocation_surface",
					"tool_node",
					(population: PageWorkPopulation) => [population.rareToolNodeToolId],
				],
				[
					"invocation_surface",
					"agent_tool_call",
					(population: PageWorkPopulation) => [population.rareAgentToolId],
				],
				[
					"invocation_surface",
					"captain_agent_tool_call",
					(population: PageWorkPopulation) => [
						population.rareAgentSpawnId,
						population.rareCaptainToolId,
					],
				],
			] as const
		).map(([key, value, identities]) => ({
			name: `tool_invocations.${key}.${value}`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 45_000,
			perRowWork: 12_000,
			run: (facade: IntrospectionReadFacade) =>
				facade.listToolInvocations?.({
					...baseRequest,
					filter: { [key]: value },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.tool_invocation_id, "tool_invocation_id"),
				),
			expectedIds: (population: PageWorkPopulation) =>
				identities(population).map((identity) =>
					requiredPopulationId(identity, `${key}.${value}`),
				),
		})),
		...(
			[
				[
					"flow_run_id",
					(population: PageWorkPopulation) => population.flowRunId,
				],
				["node_run_id", () => "node_rare_operation_ai"],
			] as const
		).map(([key, value]) => ({
			name: `conversation_turns.${key}`,
			exactHistory: true,
			planFamily: "turn" as const,
			idColumn: "turn_id",
			baseWork: 30_000,
			perRowWork: 8_000,
			run: (
				ignoredFacade: IntrospectionReadFacade,
				tx: StorageTransaction,
				population: PageWorkPopulation,
			) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					through_event_seq: population.snapshotEventSeq,
					limit: 1,
					filter: { [key]: value(population) },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.turn_id, "turn_id"),
				),
			expectedIds: (population: PageWorkPopulation) => [
				requiredPopulationId(population.rareTurnId, "Turn"),
			],
		})),
		...(
			[
				[
					"starting",
					(population: PageWorkPopulation) =>
						population.rareStartingOperationId,
				],
				[
					"running",
					(population: PageWorkPopulation) => population.rareRunningOperationId,
				],
			] as const
		).map(([status, identity]) => ({
			name: `operations.operation_status.${status}`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 30_000,
			perRowWork: 10_000,
			currentBoundary: true,
			run: (
				facade: IntrospectionReadFacade,
				ignoredTx: StorageTransaction,
				population: PageWorkPopulation,
			) =>
				facade.listOperations?.({
					...baseRequest,
					filter: { operation_status: status },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.operation_id, "operation_id"),
				),
			expectedIds: (population: PageWorkPopulation) => [
				requiredPopulationId(identity(population), status),
			],
		})),
		...(
			[
				[
					"starting",
					(population: PageWorkPopulation) =>
						population.rareStartingOperationId,
				],
				[
					"running",
					(population: PageWorkPopulation) => population.rareRunningOperationId,
				],
			] as const
		).map(([status, identity]) => ({
			name: `operations.operation_status.${status}.fixed`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 30_000,
			perRowWork: 10_000,
			snapshotEventSeq: (population: PageWorkPopulation) =>
				requiredPopulationEventSeq(
					population.fixedSnapshotEventSeq,
					"fixedSnapshotEventSeq",
				),
			run: (facade: IntrospectionReadFacade) =>
				facade.listOperations?.({
					...baseRequest,
					filter: { operation_status: status },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.operation_id, "operation_id"),
				),
			expectedIds: (population: PageWorkPopulation) => [
				requiredPopulationId(identity(population), status),
			],
		})),
		{
			name: "operations.operation_id",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 20_000,
			perRowWork: 8_000,
			run: (facade, ignoredTx, population) =>
				facade.listOperations?.({
					...baseRequest,
					filter: {
						operation_id: requiredPopulationId(
							population.rareToolInvocationId,
							"ToolInvocation",
						),
					},
				}),
			extractIds: (result) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.operation_id, "operation_id"),
				),
			expectedIds: (population) => [
				requiredPopulationId(population.rareToolInvocationId, "ToolInvocation"),
			],
		},
		...(
			[
				[
					"before_event_seq",
					(population: PageWorkPopulation) =>
						requiredPopulationEventSeq(
							population.rangeBeforeEventSeq,
							"rangeBeforeEventSeq",
						),
					(population: PageWorkPopulation) =>
						population.rareTypeScriptExecutionId,
				],
				[
					"after_event_seq",
					(population: PageWorkPopulation) =>
						requiredPopulationEventSeq(
							population.rangeBeforeEventSeq,
							"rangeBeforeEventSeq",
						),
					(population: PageWorkPopulation) => population.lastModelCallId,
				],
			] as const
		).map(([key, value, expected]) => ({
			name: `operations.${key}`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 30_000,
			perRowWork: 10_000,
			run: (
				facade: IntrospectionReadFacade,
				ignoredTx: StorageTransaction,
				population: PageWorkPopulation,
			) =>
				facade.listOperations?.({
					...baseRequest,
					filter: { [key]: value(population) },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.operation_id, "operation_id"),
				),
			expectedIds: (population: PageWorkPopulation) => {
				if (key === "after_event_seq") {
					return [
						requiredPopulationId(expected(population), key),
						...(population.previousModelCallId
							? [population.previousModelCallId]
							: []),
					];
				}
				return [
					requiredPopulationId(population.rareRunningOperationId, key),
					requiredPopulationId(population.rareStartingOperationId, key),
				];
			},
		})),
		...(
			[
				[
					"model_call_id",
					"model_calls",
					"model_call_id",
					(population: PageWorkPopulation) => population.rareModelCallId,
				],
				[
					"tool_invocation_id",
					"tool_invocations",
					"tool_invocation_id",
					(population: PageWorkPopulation) => population.rareToolInvocationId,
				],
				[
					"typescript_execution_id",
					"typescript_executions",
					"typescript_execution_id",
					(population: PageWorkPopulation) =>
						population.rareTypeScriptExecutionId,
				],
			] as const
		).map(([filterKey, facadeKey, idColumn, identity]) => ({
			name: `${facadeKey}.${filterKey}`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 25_000,
			perRowWork: 10_000,
			run: (
				facade: IntrospectionReadFacade,
				ignoredTx: StorageTransaction,
				population: PageWorkPopulation,
			) => {
				const request = {
					...baseRequest,
					filter: {
						[filterKey]: requiredPopulationId(identity(population), filterKey),
					},
				};
				return facadeKey === "model_calls"
					? facade.listModelCalls?.(request)
					: facadeKey === "tool_invocations"
						? facade.listToolInvocations?.(request)
						: facade.listTypeScriptExecutions?.(request);
			},
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row[idColumn], idColumn),
				),
			expectedIds: (population: PageWorkPopulation) => [
				requiredPopulationId(identity(population), filterKey),
			],
		})),
		{
			name: "typescript_executions.subtype_flow",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 35_000,
			perRowWork: 10_000,
			run: (facade, ignoredTx, population) =>
				facade.listTypeScriptExecutions?.({
					...baseRequest,
					filter: { flow_run_id: population.flowRunId },
				}),
			extractIds: (result) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(
						row.typescript_execution_id,
						"typescript_execution_id",
					),
				),
			expectedIds: (population) => [
				requiredPopulationId(
					population.rareTypeScriptExecutionId,
					"TypeScriptExecution",
				),
			],
		},
		...(
			[
				["provider_id", "provider_common_operation"],
				["model_id", "model_rare_operation"],
			] as const
		).map(([key, value]) => ({
			name: `model_calls.${key}`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 35_000,
			perRowWork: 10_000,
			run: (facade: IntrospectionReadFacade) =>
				facade.listModelCalls?.({
					...baseRequest,
					filter: { [key]: value },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.model_call_id, "model_call_id"),
				),
			expectedIds: (population: PageWorkPopulation) => [
				requiredPopulationId(population.rareModelCallId, "ModelCall"),
			],
		})),
		{
			name: "model_calls.provider_model",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 35_000,
			perRowWork: 10_000,
			run: (facade) =>
				facade.listModelCalls?.({
					...baseRequest,
					filter: {
						provider_id: "provider_common_operation",
						model_id: "model_rare_operation",
					},
				}),
			extractIds: (result) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.model_call_id, "model_call_id"),
				),
			expectedIds: (population) => [
				requiredPopulationId(population.rareModelCallId, "ModelCall"),
			],
		},
		{
			name: "model_calls.provider_actor",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 35_000,
			perRowWork: 10_000,
			run: (facade, ignoredTx, population) =>
				facade.listModelCalls?.({
					...baseRequest,
					filter: {
						provider_id: "provider_common_operation",
						actor_id: requiredPopulationId(population.rareActorId, "Actor"),
					},
				}),
			extractIds: (result) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.model_call_id, "model_call_id"),
				),
			expectedIds: (population) => [
				requiredPopulationId(population.rareModelCallId, "ModelCall"),
			],
		},
		...(
			[
				["tool_id", "tool:test.rare-operation"],
				["source_kind", "model"],
				["invocation_surface", "ai_node_tool_call"],
			] as const
		).map(([key, value]) => ({
			name: `tool_invocations.${key}`,
			planFamily: "operation" as const,
			idColumn: "operation_id",
			baseWork: 45_000,
			perRowWork: 12_000,
			run: (facade: IntrospectionReadFacade) =>
				facade.listToolInvocations?.({
					...baseRequest,
					filter: { [key]: value },
				}),
			extractIds: (result: unknown) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.tool_invocation_id, "tool_invocation_id"),
				),
			expectedIds: (population: PageWorkPopulation) => [
				requiredPopulationId(population.rareToolInvocationId, "ToolInvocation"),
				...(key === "source_kind"
					? [requiredPopulationId(population.rareAgentSpawnId, "Agent Spawn")]
					: []),
			],
		})),
		{
			name: "tool_invocations.tool_source_surface",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 45_000,
			perRowWork: 12_000,
			run: (facade) =>
				facade.listToolInvocations?.({
					...baseRequest,
					filter: {
						tool_id: "tool:test.rare-operation",
						source_kind: "model",
						invocation_surface: "ai_node_tool_call",
					},
				}),
			extractIds: (result) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.tool_invocation_id, "tool_invocation_id"),
				),
			expectedIds: (population) => [
				requiredPopulationId(population.rareToolInvocationId, "ToolInvocation"),
			],
		},
	);
	const measurements = databases.map(({ db, population }) => {
		const groups = probes.map((probe) =>
			capturePageWorkProbe(db, population, probe),
		);
		groups.push(...captureFlowWindowWork(db, population));
		return { population, groups, measured: measureCapturedGroups(db, groups) };
	});
	const workFacts: Array<{
		owner: string;
		population: number;
		vm_steps: number;
		vm_bound: number;
		baseline_delta: number;
		rows: string[];
		statements: number;
		sql_rows: number[];
	}> = [];
	const workViolations: string[] = [];
	for (const [probeIndex, probe] of probes.entries()) {
		const samples = measurements.map(
			({ population, groups, measured }, index) => ({
				count: counts[index] as number,
				population,
				group: groups[probeIndex] as CapturedPageWorkGroup,
				measurement: measured[probeIndex] as PageWorkMeasurement,
			}),
		);
		const baseline = samples[0]?.measurement.vmSteps ?? 0;
		for (const sample of samples) {
			if (!probe.exactHistory) {
				assertPageFirstQueryPlan(probe.planFamily, sample.measurement.queryPlan);
			}
			const vmBound = probe.baseWork + probe.perRowWork * 2;
			workFacts.push({
				owner: probe.name,
				population: sample.count,
				vm_steps: sample.measurement.vmSteps,
				vm_bound: vmBound,
				baseline_delta: sample.measurement.vmSteps - baseline,
				rows: sample.group.resultIds,
				statements: sample.group.executions.length,
				sql_rows: sample.group.executions.map((execution) => execution.rows.length),
			});
			if (sample.measurement.vmSteps > vmBound) {
				workViolations.push(
					`${probe.name} population=${sample.count}: ${sample.measurement.vmSteps} VM steps > ${vmBound}`,
				);
			}
			if (sample.measurement.vmSteps > baseline + 1_000) {
				workViolations.push(
					`${probe.name} population=${sample.count}: ${sample.measurement.vmSteps} VM steps > baseline ${baseline} + 1000`,
				);
			}
			if (!probe.expectedIds) {
				throw new Error(`${probe.name} is missing its exact rare-page result.`);
			}
			if (
				probe.exactHistory ||
				/(?:operation_id|model_call_id|tool_invocation_id|typescript_execution_id)$/u.test(
					probe.name,
				)
			) {
				const expected = probe.expectedIds(sample.population);
				if (
					JSON.stringify(sample.group.resultIds) !== JSON.stringify(expected)
				) {
					workViolations.push(
						`${probe.name} population=${sample.count}: rows=${JSON.stringify(sample.group.resultIds)} expected=${JSON.stringify(expected)}`,
					);
				}
			} else if (sample.group.resultIds.length > 1) {
				workViolations.push(
					`${probe.name} population=${sample.count}: ${sample.group.resultIds.length} rows exceeds limit=1`,
				);
			}
		}
	}
	for (const [offset, name] of ["active", "recent"].entries()) {
		const samples = measurements.map(
			({ population, groups, measured }, index) => ({
				count: counts[index] as number,
				population,
				group: groups[probes.length + offset] as CapturedPageWorkGroup,
				measurement: measured[probes.length + offset] as PageWorkMeasurement,
			}),
		);
		const baseline = samples[0]?.measurement.vmSteps ?? 0;
		for (const sample of samples) {
			assertPageFirstQueryPlan("operation", sample.measurement.queryPlan);
			const vmBound = name === "active" ? 35_000 : 70_000;
			workFacts.push({
				owner: `flow_window.${name}`,
				population: sample.count,
				vm_steps: sample.measurement.vmSteps,
				vm_bound: vmBound,
				baseline_delta: sample.measurement.vmSteps - baseline,
				rows: sample.group.resultIds,
				statements: sample.group.executions.length,
				sql_rows: sample.group.executions.map((execution) => execution.rows.length),
			});
			if (sample.measurement.vmSteps > vmBound) {
				workViolations.push(
					`flow_window.${name} population=${sample.count}: ${sample.measurement.vmSteps} VM steps > ${vmBound}`,
				);
			}
			if (sample.measurement.vmSteps > baseline + 1_000) {
				workViolations.push(
					`flow_window.${name} population=${sample.count}: ${sample.measurement.vmSteps} VM steps > baseline ${baseline} + 1000`,
				);
			}
			if (sample.group.resultIds.length > 1) {
				workViolations.push(
					`flow_window.${name} population=${sample.count}: ${sample.group.resultIds.length} rows exceeds limit=1`,
				);
			}
		}
	}
	expect(workViolations, JSON.stringify(workFacts, null, 2)).toEqual([]);
	const continuationFacts: Array<{
		population: number;
		provider_pages: number;
		provider_empty_pages: number;
		provider_rows: number;
		cross_pages: number;
		cross_empty_pages: number;
		cross_rows: number;
	}> = [];
	const continuationViolations: string[] = [];
	for (const { count, db, population } of databases) {
		const providerOnly = collectBoundedModelContinuationWork(
			db,
			population.snapshotEventSeq,
			{
				provider_id: "provider_common_operation",
			},
			false,
		);
		const prefix = `model_rare_operation_common_${requiredPopulationId(
			population.populationSuffix,
			"population suffix",
		)}_`;
		const expectedProviderIds = [
			...Array.from(
				{ length: count },
				(_, offset) =>
					`${prefix}${String(count - offset - 1).padStart(4, "0")}`,
			),
			requiredPopulationId(population.rareModelCallId, "rare ModelCall"),
		];
		if (
			JSON.stringify(providerOnly.ids) !== JSON.stringify(expectedProviderIds)
		) {
			continuationViolations.push(
				`provider population=${count}: duplicate/gap/order mismatch rows=${JSON.stringify(providerOnly.ids)}`,
			);
		}
		if (new Set(providerOnly.ids).size !== providerOnly.ids.length) {
			continuationViolations.push(
				`provider population=${count}: duplicate IDs`,
			);
		}
		continuationViolations.push(
			...providerOnly.violations.map(
				(violation) => `provider population=${count}: ${violation}`,
			),
		);
		const providerAndActor = collectBoundedModelContinuationWork(
			db,
			population.snapshotEventSeq,
			{
				provider_id: "provider_common_operation",
				actor_id: requiredPopulationId(population.rareActorId, "rare Actor"),
			},
			false,
		);
		const expectedCrossIds = [
			requiredPopulationId(population.rareModelCallId, "rare ModelCall"),
		];
		if (
			JSON.stringify(providerAndActor.ids) !== JSON.stringify(expectedCrossIds)
		) {
			continuationViolations.push(
				`provider+actor population=${count}: duplicate/gap/order mismatch rows=${JSON.stringify(providerAndActor.ids)}`,
			);
		}
		if (providerAndActor.emptyPages < count) {
			continuationViolations.push(
				`provider+actor population=${count}: only ${providerAndActor.emptyPages} empty continuation pages`,
			);
		}
		continuationViolations.push(
			...providerAndActor.violations.map(
				(violation) => `provider+actor population=${count}: ${violation}`,
			),
		);
		continuationFacts.push({
			population: count,
			provider_pages: providerOnly.pages,
			provider_empty_pages: providerOnly.emptyPages,
			provider_rows: providerOnly.ids.length,
			cross_pages: providerAndActor.pages,
			cross_empty_pages: providerAndActor.emptyPages,
			cross_rows: providerAndActor.ids.length,
		});
	}
	expect(
		continuationViolations,
		`bounded continuation facts:\n${JSON.stringify(continuationFacts, null, 2)}`,
	).toEqual([]);
	expect(continuationFacts).toEqual(
		counts.map((count) => ({
			population: count,
			provider_pages: count + 15,
			provider_empty_pages: 14,
			provider_rows: count + 1,
			cross_pages: count + 15,
			cross_empty_pages: count + 14,
			cross_rows: 1,
		})),
	);
	closeTempSessionDb(db);
}

function assertModelContinuationWork(
	fixture: ModelContinuationFixture,
	family: "provider" | "provider_actor",
	counts: readonly number[] = [1, 64, 512],
	measureWork = true,
): void {
	const facts: Array<{
		family: "provider" | "provider_actor";
		population: number;
		pages: number;
		empty_pages: number;
		rows: number;
		max_vm: number;
		vm_bound: number;
	}> = [];
	const violations: string[] = [];
	const { db, population } = fixture;
	for (const count of counts) {
		const snapshotEventSeq = population.continuationSnapshotEventSeqs?.[count];
		if (!snapshotEventSeq) {
			throw new Error(`Continuation fixture omitted snapshot N=${count}.`);
		}
		const measuredPopulation = { ...population, snapshotEventSeq };
		const filter: Record<string, string> =
			family === "provider"
				? { provider_id: "provider_common_operation" }
				: {
						provider_id: "provider_common_operation",
						actor_id: requiredPopulationId(
							population.rareActorId,
							"rare Actor",
						),
					};
		const enumerated = collectBoundedModelContinuationWork(
			db,
			measuredPopulation.snapshotEventSeq,
			filter,
			measureWork,
		);
		violations.push(
			...enumerated.violations.map((value) => `${family} N=${count}: ${value}`),
		);
		facts.push({
			family,
			population: count,
			pages: enumerated.pages,
			empty_pages: enumerated.emptyPages,
			rows: enumerated.ids.length,
			max_vm: measureWork
				? Math.max(...enumerated.workFacts.map((fact) => fact.vm_steps))
				: 0,
			vm_bound: 6_000,
		});
		const expectedRows = family === "provider" ? count + 1 : 1;
		if (enumerated.pages !== count + 15) {
			violations.push(
				`${family} N=${count}: pages=${enumerated.pages} expected=${count + 15}`,
			);
		}
		if (enumerated.ids.length !== expectedRows) {
			violations.push(
				`${family} N=${count}: rows=${enumerated.ids.length} expected=${expectedRows}`,
			);
		}
		if (new Set(enumerated.ids).size !== enumerated.ids.length) {
			violations.push(`${family} N=${count}: duplicate IDs`);
		}
	}
	const baseline = facts[0];
	if (!baseline) throw new Error("Continuation work baseline is missing.");
	for (const fact of facts) {
		if (measureWork && fact.max_vm > baseline.max_vm + 1_000) {
			violations.push(
				`${family} N=${fact.population}: population delta exceeded`,
			);
		}
	}
	expect(violations, JSON.stringify(facts, null, 2)).toEqual([]);
}

// WP09 retired all five WP04 QUESTION-4 linear allowances. Every historical
// probe now uses the original population-independent bound; keep this table empty.
const KNOWN_LINEAR_HISTORY_FILTERS: Readonly<Partial<Record<string, number>>> = {
};

function assertRareHistoryPageWork(
	family: "conversation_turn" | "agent",
): void {
	const counts = [1, 64, 512] as const;
	const names =
		family === "conversation_turn"
			? ["conversations.lifecycle", "conversation_turns.lifecycle"]
			: ["agents.lifecycle_and_ancestry"];
	const probes = pageWorkProbes().filter((probe) => names.includes(probe.name));
	expect(probes.map((probe) => probe.name)).toEqual(names);
	const idColumns = {
		conversation: "conversation_id", turn: "turn_id", agent: "actor_id",
	} as const;
	const historyProbe = (
		name: string,
		planFamily: Exclude<PageWorkPlanFamily, "operation">,
		filter: (population: PageWorkPopulation) => Record<string, string | number>,
		expectedIds: (population: PageWorkPopulation) => string[],
	): PageWorkProbe => ({
		name,
		planFamily,
		idColumn: idColumns[planFamily],
		baseWork: planFamily === "conversation" ? 20_000 : 35_000,
		perRowWork: planFamily === "conversation" ? 6_000 : 10_000,
		exactHistory: true,
		run: (ignoredFacade, tx, population) => {
			const request = {
				limit: 1,
				through_event_seq: population.snapshotEventSeq,
				filter: filter(population),
			};
			if (planFamily === "conversation") {
				return readIntrospectionConversationsExactSync(tx, request);
			}
			if (planFamily === "turn") {
				return readIntrospectionConversationTurnsExactSync(tx, request);
			}
			return readIntrospectionAgentsExactSync(tx, request);
		},
		extractIds: (result) =>
			jsonArrayRecords(result).map((row) =>
				requiredString(row[idColumns[planFamily]], name),
			),
		expectedIds,
	});
	const rare = (
		population: PageWorkPopulation,
		key: keyof PageWorkPopulation,
	): string => requiredPopulationId(population[key] as string | undefined, key);
	probes.push(
		historyProbe(
			"conversations.conversation_id",
			"conversation",
			(population) => ({
				conversation_id: rare(population, "rareConversationId"),
			}),
			(population) => [rare(population, "rareConversationId")],
		),
		historyProbe(
			"conversations.owner_actor_id",
			"conversation",
			(population) => ({ owner_actor_id: rare(population, "rareActorId") }),
			(population) => [rare(population, "rareConversationId")],
		),
		historyProbe(
			"conversation_turns.turn_id",
			"turn",
			(population) => ({ turn_id: rare(population, "rareTurnId") }),
			(population) => [rare(population, "rareTurnId")],
		),
		historyProbe(
			"conversation_turns.turn_id_and_status",
			"turn",
			(population) => ({
				turn_id: rare(population, "firstCommonTurnId"), status: "queued",
			}),
			(population) => [rare(population, "firstCommonTurnId")],
		),
		historyProbe(
			"conversation_turns.conversation_id",
			"turn",
			(population) => ({
				conversation_id: rare(population, "rareConversationId"),
			}),
			(population) => [rare(population, "rareTurnId")],
		),
		historyProbe(
			"conversation_turns.actor_id",
			"turn",
			(population) => ({ actor_id: rare(population, "rareActorId") }),
			(population) => [rare(population, "rareTurnId")],
		),
		historyProbe(
			"agents.actor_id",
			"agent",
			(population) => ({ actor_id: rare(population, "rareActorId") }),
			(population) => [rare(population, "rareActorId")],
		),
		historyProbe(
			"agents.parent_actor_id",
			"agent",
			(population) => ({
				parent_actor_id: rare(population, "rareParentActorId"),
			}),
			(population) => [rare(population, "rareActorId")],
		),
		historyProbe(
			"agents.actor_kind",
			"agent",
			() => ({ actor_kind: "captain" }),
			(population) => [rare(population, "captainActorId")],
		),
		historyProbe(
			"conversation_turns.after_event_seq",
			"turn",
			(population) => ({ after_event_seq: population.rangeAfterEventSeq }),
			(population) => [rare(population, "lastCommonTurnId")],
		),
		historyProbe(
			"conversation_turns.before_event_seq",
			"turn",
			(population) => ({
				before_event_seq: requiredPopulationEventSeq(
					population.rangeBeforeEventSeq,
					"rangeBeforeEventSeq",
				),
			}),
			(population) => [rare(population, "rareTurnId")],
		),
		historyProbe(
			"agents.after_event_seq",
			"agent",
			(population) => ({ after_event_seq: population.rangeAfterEventSeq }),
			(population) => [rare(population, "lastCommonActorId")],
		),
		historyProbe(
			"agents.before_event_seq",
			"agent",
			(population) => ({
				before_event_seq: requiredPopulationEventSeq(
					population.rangeBeforeEventSeq,
					"rangeBeforeEventSeq",
				),
			}),
			(population) => [
				rare(population, "captainActorId"),
				rare(population, "rareParentActorId"),
			],
		),
	);
	const boundedProbes = probes.filter((probe) =>
		!Object.hasOwn(KNOWN_LINEAR_HISTORY_FILTERS, probe.name));
	const knownLimitationProbes = probes.filter((probe) =>
		Object.hasOwn(KNOWN_LINEAR_HISTORY_FILTERS, probe.name));
	const selectedProbes = [...boundedProbes, ...knownLimitationProbes].filter((probe) =>
		family === "agent"
			? probe.planFamily === "agent"
			: probe.planFamily === "conversation" || probe.planFamily === "turn",
	);
	const db = openTempSessionDbSync();
	const suffix = "rare_history_512";
	const fullPopulation = createHistoryPageWorkPopulation(
		db,
		suffix,
		512,
		counts,
	);
	const databases = counts.map((count) => {
		const snapshotEventSeq = fullPopulation.historySnapshotEventSeqs?.[count];
		const rangeAfterEventSeq =
			fullPopulation.historyRangeAfterEventSeqs?.[count];
		if (!snapshotEventSeq || !rangeAfterEventSeq) {
			throw new Error(`History fixture omitted fixed boundaries N=${count}.`);
		}
		const population: PageWorkPopulation = {
			...fullPopulation,
			populationCount: count,
			snapshotEventSeq,
			rangeAfterEventSeq,
			lastCommonActorId: `actor_history_page_work_${suffix}_common_${String(count - 1).padStart(4, "0")}`,
			lastCommonTurnId: `turn_history_page_work_${suffix}_common_${String(count - 1).padStart(4, "0")}`,
		};
		const groups = selectedProbes.map((probe) =>
			capturePageWorkProbe(db, population, probe),
		);
		return {
			count,
			db,
			population,
			groups,
			measured: measureCapturedGroups(db, groups),
		};
	});
	// Measure the ExactSync filtered candidate arrays, rather than the retired
	// time-scan pages. Original absolute bounds apply to both tables; only the
	// retired allowance table is empty: every probe uses the original bound.
	const historyWorkFacts = [];
	const violations: string[] = [];
	for (const [probeIndex, probe] of selectedProbes.entries()) {
		const K = KNOWN_LINEAR_HISTORY_FILTERS[probe.name];
		const baseline = databases[0]?.measured[probeIndex]?.vmSteps ?? 0;
		for (const sample of databases) {
			const measurement = sample.measured[probeIndex] as PageWorkMeasurement;
			const group = sample.groups[probeIndex] as CapturedPageWorkGroup;
			if (group.executions.length !== 1) violations.push(`${probe.name} N=${sample.count}: expected one exact SQL execution, got ${group.executions.length}`);
			const expected = probe.expectedIds?.(sample.population) ?? [
				requiredPopulationId(
					probe.planFamily === "conversation"
						? sample.population.rareConversationId
						: probe.planFamily === "turn"
							? sample.population.rareTurnId
							: sample.population.rareActorId,
					probe.name,
				),
			];
			const vmBound = probe.baseWork + probe.perRowWork * 2;
			const delta = measurement.vmSteps - baseline;
			historyWorkFacts.push({
				owner: probe.name,
				population: sample.count,
				snapshot_event_seq: sample.population.snapshotEventSeq,
				vm_steps: measurement.vmSteps,
				vm_bound: vmBound,
				baseline_delta: delta,
				known_limitation_K: K,
				statements: group.executions.length,
				sql_rows: group.executions.map((execution) => execution.rows.length),
				visible_ids: group.resultIds,
				sentinel_ids: group.sentinelIds,
			});
			if (JSON.stringify(group.resultIds) !== JSON.stringify(expected.slice(0, 1))) {
				violations.push(`${probe.name} N=${sample.count}: visible IDs differ from fixed-S matches`);
			}
			// before_event_seq matches several Actors. The second row is a sentinel,
			// not a second visible result at limit=1.
			if (expected.length > 1 && JSON.stringify(group.candidateIds) !== JSON.stringify(expected)) {
				violations.push(`${probe.name} N=${sample.count}: candidate/sentinel IDs differ`);
			}
			if (measurement.vmSteps > vmBound) {
				violations.push(`${probe.name} N=${sample.count}: ${measurement.vmSteps} VM steps > ${vmBound}`);
			}
			if (K !== undefined) {
				const linearBound = 1_000 + K * (sample.count - 1);
				if (delta > linearBound) {
					violations.push(`${probe.name} N=${sample.count}: population delta ${delta} > 1000 + ${K} * (${sample.count} - 1) = ${linearBound}`);
				}
				continue;
			}
			if (delta > 1_000) {
				violations.push(`${probe.name} N=${sample.count}: population delta ${delta} > 1000`);
			}
		}
		if (K !== undefined) {
			const largest = databases[2]?.measured[probeIndex]?.vmSteps ?? 0;
			if (largest - baseline <= 1_000) {
				violations.push(`${probe.name}: this filter no longer grows with population; move it back to the bounded table and restore the original bound`);
			}
		}
	}
	const sqliteVersions = {
		bun: (db.sqlite.prepare("SELECT sqlite_version() AS version").get() as { version: string }).version,
		system: readSystemSqliteVersion(),
	};
	closeTempSessionDb(db);
	expect(violations, JSON.stringify({ sqliteVersions, historyWorkFacts }, null, 2)).toEqual([]);
}

function assertHistoryAdmissionFamilyPairs(): void {
	const db = openTempSessionDbSync();
	const population = createHistoryPageWorkPopulation(db, "history_pairs", 64);
	const rare = (key: keyof PageWorkPopulation): string =>
		requiredPopulationId(population[key] as string | undefined, key);
	const beforeEventSeq = requiredPopulationEventSeq(
		population.rangeBeforeEventSeq,
		"rangeBeforeEventSeq",
	);
	type HistoryFamilyCase = {
		filter: Record<string, string | number>;
		targetId: string;
	};
	const matrix: Record<
		HistoryListKind,
		Partial<
			Record<
				"owner" | "ancestry" | "kind" | "state" | "range",
				HistoryFamilyCase
			>
		>
	> = {
		conversations: {
			owner: {
				filter: { owner_actor_id: rare("rareActorId") },
				targetId: rare("rareConversationId"),
			},
			state: {
				filter: { lifecycle: "closed" },
				targetId: rare("rareConversationId"),
			},
		},
		conversation_turns: {
			ancestry: {
				filter: { actor_id: rare("rareActorId") },
				targetId: rare("rareTurnId"),
			},
			state: {
				filter: { status: "failed" },
				targetId: rare("rareTurnId"),
			},
			range: {
				filter: { before_event_seq: beforeEventSeq },
				targetId: rare("rareTurnId"),
			},
		},
		agents: {
			ancestry: {
				filter: { parent_actor_id: rare("rareParentActorId") },
				targetId: rare("rareActorId"),
			},
			kind: {
				filter: { actor_kind: "ordinary" },
				targetId: rare("rareActorId"),
			},
			state: {
				filter: { lifecycle: "closed" },
				targetId: rare("rareActorId"),
			},
			range: {
				filter: { before_event_seq: beforeEventSeq },
				targetId: rare("rareActorId"),
			},
		},
	};
	// There are 68 Actors at most in this fixture (64 common + 4 owners).
	// A limit of 68 therefore includes every match; a returned sentinel would
	// contradict completeness. This is one exact read, not pagination.
	const limit = 68;
	const groups: CapturedPageWorkGroup[] = [];
	const facts = [];
	const violations: string[] = [];
	for (const kind of Object.keys(matrix) as HistoryListKind[]) {
		const entries = Object.entries(matrix[kind]).filter(
			(entry): entry is [string, HistoryFamilyCase] => entry[1] !== undefined,
		);
		for (let left = 0; left < entries.length; left += 1) {
			for (let right = left + 1; right < entries.length; right += 1) {
				const [leftFamily, leftCase] = entries[left] as [string, HistoryFamilyCase];
				const [rightFamily, rightCase] = entries[right] as [string, HistoryFamilyCase];
				const executions: CapturedSqlExecution[] = [];
				const candidates = db.transaction((tx) => {
					const instrumented = instrumentSqlExecutions(tx, executions);
					const request = {
						through_event_seq: population.snapshotEventSeq,
						limit,
						filter: { ...leftCase.filter, ...rightCase.filter },
					};
					return kind === "conversations"
						? readIntrospectionConversationsExactSync(instrumented, request)
						: kind === "conversation_turns"
							? readIntrospectionConversationTurnsExactSync(instrumented, request)
							: readIntrospectionAgentsExactSync(instrumented, request);
				});
				const idColumn = kind === "conversations" ? "conversation_id"
					: kind === "conversation_turns" ? "turn_id" : "actor_id";
				const ids = jsonArrayRecords(candidates).map((row) => requiredString(row[idColumn], idColumn));
				const families = `${leftFamily}+${rightFamily}`;
				const expected = kind === "agents" && families === "kind+range"
					? [rare("rareParentActorId"), "actor_history_page_work_history_pairs_common_parent", rare("rareActorId"), rare("firstCommonActorId")]
					: [leftCase.targetId];
				groups.push({ name: `${kind}.${families}`, planFamily: kind === "conversations" ? "conversation" : kind === "conversation_turns" ? "turn" : "agent", resultIds: ids.slice(0, limit), candidateIds: ids, sentinelIds: ids.slice(limit), executions });
				facts.push({ kind, families, rows: ids.length, statements: executions.length, sql_rows: executions.map((execution) => execution.rows.length) });
				if (JSON.stringify(ids) !== JSON.stringify(expected) || rightCase.targetId !== leftCase.targetId || new Set(ids).size !== ids.length) {
					violations.push(`${kind} ${families}: intersection IDs ${JSON.stringify(ids)} expected ${JSON.stringify(expected)}`);
				}
				if (ids.length > limit || executions.some((execution) => execution.rows.length > limit + 1)) {
					violations.push(`${kind} ${families}: candidate bound/completeness exceeded`);
				}
			}
		}
	}
	const measured = measureCapturedGroups(db, groups);
	const measuredFacts = facts.map((fact, index) => ({ ...fact, vm_steps: measured[index]?.vmSteps }));
	closeTempSessionDb(db);
	expect(violations, JSON.stringify(measuredFacts, null, 2)).toEqual([]);
	expect(facts).toHaveLength(10);
}

type HistoryListKind = "conversations" | "conversation_turns" | "agents";

function requiredPopulationId(
	value: string | undefined,
	label: string,
): string {
	if (!value) throw new Error(`Missing rare ${label} population identity.`);
	return value;
}

function requiredPopulationEventSeq(
	value: number | undefined,
	label: string,
): number {
	if (!Number.isSafeInteger(value) || (value as number) <= 0) {
		throw new Error(`Missing rare ${label} population boundary.`);
	}
	return value as number;
}

function pageWorkProbes(): PageWorkProbe[] {
	const baseRequest = {
		limit: 1,
		include_content: "none" as const,
		include_debug_refs: false,
	};
	const listIds =
		(key: string) =>
		(result: unknown): string[] =>
			jsonArrayRecords(result).map((row) => requiredString(row[key], key));
	return [
		{
			name: "operations.recent",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 35_000,
			perRowWork: 8_000,
			run: (ignoredFacade, tx, population) =>
				listOperationsSync(tx, {
					through_event_seq: population.snapshotEventSeq,
					limit: 1,
				}),
			extractIds: listIds("operation_id"),
		},
		{
			name: "operations.range",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 35_000,
			perRowWork: 8_000,
			run: (facade, ignoredTx, population) =>
				facade.listOperations?.({
					...baseRequest,
					filter: { after_event_seq: population.rangeAfterEventSeq },
				}),
			extractIds: listIds("operation_id"),
		},
		{
			name: "model_calls.lifecycle_and_subtype",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 45_000,
			perRowWork: 12_000,
			run: (facade) =>
				facade.listModelCalls?.({
					...baseRequest,
					filter: {
						operation_status: "finished",
						provider_id: "provider_page_work",
						model_id: "model_page_work",
					},
				}),
			extractIds: listIds("model_call_id"),
		},
		{
			name: "tool_invocations.lifecycle_and_subtype",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 55_000,
			perRowWork: 15_000,
			run: (facade) =>
				facade.listToolInvocations?.({
					...baseRequest,
					filter: {
						operation_status: "finished",
						tool_id: "tool:test.page-work",
						source_kind: "direct_node",
						invocation_surface: "tool_node",
					},
				}),
			extractIds: listIds("tool_invocation_id"),
		},
		{
			name: "typescript_executions.lifecycle_and_subtype",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 45_000,
			perRowWork: 12_000,
			run: (facade, ignoredTx, population) =>
				facade.listTypeScriptExecutions?.({
					...baseRequest,
					filter: {
						flow_run_id: population.flowRunId,
						operation_status: "finished",
						outcome: "success",
					},
				}),
			extractIds: listIds("typescript_execution_id"),
		},
		{
			name: "related_tool_lookup",
			planFamily: "operation",
			idColumn: "operation_id",
			baseWork: 35_000,
			perRowWork: 8_000,
			run: (ignoredFacade, tx, population) =>
				listOperationsSync(tx, {
					operation_kind: "tool",
					source_model_call_id: population.lastModelCallId,
					through_event_seq: population.snapshotEventSeq,
					limit: 1,
				}),
			extractIds: (result) =>
				jsonArrayRecords(result).map((row) =>
					requiredString(row.operation_id, "operation_id"),
				),
		},
		{
			name: "conversations.lifecycle",
			exactHistory: true,
			planFamily: "conversation",
			idColumn: "conversation_id",
			baseWork: 20_000,
			perRowWork: 6_000,
			run: (ignoredFacade, tx, population) =>
				readIntrospectionConversationsExactSync(tx, {
					through_event_seq: population.snapshotEventSeq,
					limit: 1,
					filter: { lifecycle: "closed" },
				}),
			extractIds: listIds("conversation_id"),
		},
		{
			name: "conversation_turns.lifecycle",
			exactHistory: true,
			planFamily: "turn",
			idColumn: "turn_id",
			baseWork: 30_000,
			perRowWork: 8_000,
			run: (ignoredFacade, tx, population) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					through_event_seq: population.snapshotEventSeq,
					limit: 1,
					filter: { status: "failed" },
				}),
			extractIds: listIds("turn_id"),
		},
		{
			name: "agents.lifecycle_and_ancestry",
			exactHistory: true,
			planFamily: "agent",
			idColumn: "actor_id",
			baseWork: 35_000,
			perRowWork: 10_000,
			run: (ignoredFacade, tx, population) =>
				readIntrospectionAgentsExactSync(tx, {
					through_event_seq: population.snapshotEventSeq,
					limit: 1,
					filter: { actor_kind: "ordinary", lifecycle: "closed" },
				}),
			extractIds: listIds("actor_id"),
		},
	];
}

function assertPageWorkBudgetCase(
	probeNames: string[],
	options: {
		assertVersions?: boolean;
		includeFlowWindow?: boolean;
		populationKind?: "operation" | "subtype" | "history";
	} = {},
): void {
	const requested = new Set(probeNames);
	const probes = pageWorkProbes().filter((probe) => requested.has(probe.name));
	expect(probes.map((probe) => probe.name)).toEqual(probeNames);
	const smallDb = openTempSessionDbSync();
	const largeDb = openTempSessionDbSync();
	const createPopulation = (
		db: SessionDbHandle,
		suffix: string,
		count: number,
	) =>
		options.populationKind === "history"
			? createHistoryPageWorkPopulation(db, suffix, count)
			: createPageWorkPopulation(db, suffix, count, {
					includeModelPopulation: options.populationKind !== "subtype",
					includeDirectToolPopulation: options.populationKind === "subtype",
					includeSourceToolTail: options.populationKind !== "subtype",
				});
	const small = createPopulation(smallDb, "small", 1);
	const large = createPopulation(largeDb, "large", 64);
	if (options.assertVersions) {
		const bunSqliteVersion = (
			largeDb.sqlite.prepare("SELECT sqlite_version() AS version").get() as {
				version: string;
			}
		).version;
		const systemSqliteVersion = readSystemSqliteVersion();
		expect(bunSqliteVersion).toMatch(/^3\./u);
		expect(systemSqliteVersion).toMatch(/^3\./u);
	}
	const smallGroups = probes.map((probe) =>
		capturePageWorkProbe(smallDb, small, probe),
	);
	const largeGroups = probes.map((probe) =>
		capturePageWorkProbe(largeDb, large, probe),
	);
	if (options.includeFlowWindow) {
		smallGroups.push(...captureFlowWindowWork(smallDb, small));
		largeGroups.push(...captureFlowWindowWork(largeDb, large));
	}
	const smallMeasured = measureCapturedGroups(smallDb, smallGroups);
	const largeMeasured = measureCapturedGroups(largeDb, largeGroups);
	const selectedPageSize = 2;
	for (const [index, probe] of probes.entries()) {
		if (probe.name === "operations.recent") {
			for (const group of [smallGroups[index], largeGroups[index]]) {
				expect(group?.resultIds.length, "recent Operations limit=1").toBeLessThanOrEqual(1);
				for (const execution of group?.executions ?? []) expect(execution.rows.length, "recent Operations SQL limit+1").toBeLessThanOrEqual(2);
			}
		}
		const smallMeasurement = smallMeasured[index] as PageWorkMeasurement;
		const largeMeasurement = largeMeasured[index] as PageWorkMeasurement;
		const bound = probe.baseWork + probe.perRowWork * selectedPageSize;
		assertPageFirstQueryPlan(probe.planFamily, smallMeasurement.queryPlan);
		assertPageFirstQueryPlan(probe.planFamily, largeMeasurement.queryPlan);
		expect(
			smallMeasurement.vmSteps,
			`${probe.name} small=${smallMeasurement.vmSteps} <= base + perRow*(limit+1)=${bound}`,
		).toBeLessThanOrEqual(bound);
		expect(
			largeMeasurement.vmSteps,
			`${probe.name} large=${largeMeasurement.vmSteps} <= base + perRow*(limit+1)=${bound}`,
		).toBeLessThanOrEqual(bound);
	}
	if (options.includeFlowWindow) {
		for (const [offset, name] of ["active", "recent"].entries()) {
			const smallMeasurement = smallMeasured[
				probes.length + offset
			] as PageWorkMeasurement;
			const largeMeasurement = largeMeasured[
				probes.length + offset
			] as PageWorkMeasurement;
			const bound =
				name === "active"
					? 25_000 + 5_000 * selectedPageSize
					: 50_000 + 10_000 * selectedPageSize;
			expect(smallMeasurement.vmSteps).toBeLessThanOrEqual(bound);
			expect(largeMeasurement.vmSteps).toBeLessThanOrEqual(bound);
			assertPageFirstQueryPlan("operation", smallMeasurement.queryPlan);
			assertPageFirstQueryPlan("operation", largeMeasurement.queryPlan);
		}
	}
	closeTempSessionDb(smallDb);
	closeTempSessionDb(largeDb);
}

// Exact readers filter before LIMIT and return limit + 1 candidates, including
// a possible sentinel. They do not expose the retired scanned-page metadata.
function captureExactHistoryWorkProbe(
	db: SessionDbHandle,
	population: PageWorkPopulation,
	probe: PageWorkProbe,
): CapturedPageWorkGroup {
	const executions: CapturedSqlExecution[] = [];
	const result = db.transaction((tx) => {
		const instrumented = instrumentSqlExecutions(tx, executions);
		return probe.run(
			createStorageIntrospectionReadFacade(instrumented, {
				snapshotEventSeq: population.snapshotEventSeq,
			}),
			instrumented,
			population,
		);
	});
	if (!Array.isArray(result)) {
		throw new Error(`${probe.name} did not return an exact candidate array.`);
	}
	const candidateIds = probe.extractIds(result);
	expect(candidateIds.length, `${probe.name} limit + 1 candidates`).toBeLessThanOrEqual(2);
	for (const execution of executions) {
		expect(execution.rows.length, `${probe.name} actual SQL rows`).toBeLessThanOrEqual(2);
	}
	return {
		name: probe.name,
		planFamily: probe.planFamily,
		resultIds: candidateIds.slice(0, 1),
		candidateIds,
		sentinelIds: candidateIds.slice(1),
		executions,
	};
}

function capturePageWorkProbe(
	db: SessionDbHandle,
	population: PageWorkPopulation,
	probe: PageWorkProbe,
): CapturedPageWorkGroup {
	if (probe.exactHistory) {
		return captureExactHistoryWorkProbe(db, population, probe);
	}
	const captured: CapturedSqlExecution[] = [];
	const result = db.transaction((tx) => {
		const instrumented = instrumentSqlExecutions(tx, captured);
		const facade = createStorageIntrospectionReadFacade(
			instrumented,
			probe.currentBoundary
				? undefined
				: {
						snapshotEventSeq:
							probe.snapshotEventSeq?.(population) ??
							population.snapshotEventSeq,
					},
		);
		const value = probe.run(facade, instrumented, population);
		if (value instanceof Promise) {
			throw new Error(
				"Storage Introspection facade unexpectedly became async.",
			);
		}
		return value;
	});
	const resultIds = probe.extractIds(result);
	if (resultIds.length === 0) {
		// These fixtures can stop on a nonmatching first page; that is a measured
		// continuation, not a missing SQL family or an exhausted empty result.
		const page = requiredJsonRecord(result, probe.name);
		expect(page.inspected_count, probe.name).toBeGreaterThan(0);
		expect(page.search_exhausted, probe.name).toBe(false);
		expect(Object.hasOwn(page, "next_scan_boundary") || Object.hasOwn(page, "next_before_event_seq"), probe.name).toBe(true);
		const scans = captured.filter((entry) => entry.rows.length > 0 && entry.rows.every((row) =>
			isOperationCandidateRow(row) || (row !== null && typeof row === "object" &&
				Object.hasOwn(row, "event_seq") && Object.hasOwn(row, "subject_id") && Object.keys(row).length === 2)));
		expect(scans, `${probe.name} empty-page admission`).toHaveLength(1);
		expect(bindingValues(scans[0] as CapturedSqlExecution)).toContain(2);
	}
	for (const id of resultIds) {
		const reads = captured.filter((entry) => entry.rows.some((row) =>
			isPageResultRow(row, probe.idColumn) && row[probe.idColumn] === id));
		expect(reads, `${probe.name} full result ${id}`).toHaveLength(1);
	}
	return {
		name: probe.name,
		planFamily: probe.planFamily,
		resultIds,
		executions: captured,
	};
}

function captureFlowWindowWork(
	db: SessionDbHandle,
	population: PageWorkPopulation,
): CapturedPageWorkGroup[] {
	const captured: CapturedSqlExecution[] = [];
	const window = db.transaction((tx) =>
		listFlowRunOperationWindowSync(
			instrumentSqlExecutions(tx, captured),
			population.flowRunId,
			{ activeLimit: 1, recentLimit: 1 },
		),
	);
	expect(window.active_operations.length).toBeLessThanOrEqual(1);
	expect(window.recent_operations.length).toBeLessThanOrEqual(1);
	const scanIndexes = captured.flatMap((entry, index) =>
		entry.rows.length > 0 && entry.rows.every(isOperationCandidateRow) ? [index] : [],
	);
	expect(scanIndexes).toHaveLength(2);
	expect(scanIndexes[0]).toBe(0);
	const activeStart = scanIndexes[0] as number;
	const recentStart = scanIndexes[1] as number;
	const activeExecutions = captured.slice(activeStart, recentStart);
	const recentExecutions = captured.slice(recentStart);
	for (const [executions, operations] of [[activeExecutions, window.active_operations], [recentExecutions, window.recent_operations]] as const) {
		expect(executions).toHaveLength(2);
		expect(bindingValues(executions[0] as CapturedSqlExecution)).toContain(2);
		expect(executions[0]?.rows.length).toBeLessThanOrEqual(2);
		for (const operation of operations) expect(executions.filter((entry) => entry.rows.some((row) =>
			isPageResultRow(row, "operation_id") && row.operation_id === operation.operation_id))).toHaveLength(1);
	}
	return [
		{
			name: "flow_window.active",
			planFamily: "operation",
			resultIds: window.active_operations.map((row) => row.operation_id),
			executions: activeExecutions,
		},
		{
			name: "flow_window.recent",
			planFamily: "operation",
			resultIds: window.recent_operations.map((row) => row.operation_id),
			executions: recentExecutions,
		},
	];
}

function bindingValues(execution: CapturedSqlExecution): unknown[] {
	return execution.params.flatMap((params) => typeof params === "object" && params !== null ? Object.values(params) : [params]);
}

function isOperationCandidateRow(row: unknown): boolean {
	return row !== null && typeof row === "object" && Object.hasOwn(row, "operation_id") &&
		Object.hasOwn(row, "event_seq") && Object.keys(row).length === 2;
}

function isPageResultRow(row: unknown, idColumn: string): row is Record<string, unknown> {
	const fields: Record<string, string[]> = {
		operation_id: ["operation_kind", "latest_event_seq"],
		conversation_id: ["owner_actor_id", "created_at"],
		turn_id: ["input_item_id", "turn_ordinal"],
		actor_id: ["actor_kind", "parent_actor_id"],
	};
	return row !== null && typeof row === "object" && [idColumn, ...(fields[idColumn] ?? [])]
		.every((field) => Object.hasOwn(row, field));
}

function jsonArrayRecords(value: unknown): Array<Record<string, unknown>> {
	const items =
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Array.isArray((value as { items?: unknown }).items)
			? (value as { items: unknown[] }).items
			: value;
	if (!Array.isArray(items)) throw new Error("Expected an Introspection list.");
	return items.map((entry) => requiredJsonRecord(entry, "Introspection row"));
}

function requiredJsonRecord(
	value: unknown,
	label: string,
): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must be an object.`);
	}
	return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
	if (typeof value !== "string") throw new Error(`${label} must be a string.`);
	return value;
}

function createPageWorkPopulation(
	db: SessionDbHandle,
	suffix: string,
	count: number,
	options: {
		includeModelPopulation: boolean;
		includeDirectToolPopulation: boolean;
		includeSourceToolTail: boolean;
	},
): PageWorkPopulation {
	if (!Number.isSafeInteger(count) || count < 1) {
		throw new Error("Page-work population requires at least one row.");
	}
	const graphSnapshotId = `snapshot_page_work_${suffix}`;
	const flowRunId = `flow_page_work_${suffix}`;
	const captainActorId = `actor_page_work_${suffix}_captain`;
	const captainConversationId = `conversation_page_work_${suffix}_captain`;
	const captainTurnId = `turn_page_work_${suffix}_captain`;
	const graphNodeId = `typescript_page_work_${suffix}`;
	const toolGraphNodeId = `tool_page_work_${suffix}`;
	const graph = createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode(graphNodeId, { code: "return 1" })
		.toolNode(toolGraphNodeId, {
			tool_name: "tool:test.page-work",
			input: {},
		})
		.end("end")
		.edge(`edge_page_work_${suffix}_start`, "start", graphNodeId)
		.edge(`edge_page_work_${suffix}_tool`, graphNodeId, toolGraphNodeId)
		.edge(`edge_page_work_${suffix}_end`, toolGraphNodeId, "end")
		.build();
	let tick = 0;
	const nextAt = (): string => pageWorkAt(tick++);
	createGraphWithSnapshot(db, {
		graph_id: `graph_page_work_${suffix}`,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(graph),
		created_at: nextAt(),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: nextAt(),
	});
	markFlowRunRunning(db, flowRunId, nextAt());
	let rangeAfterEventSeq = currentMaxEventSeq(db);
	let lastModelCallId = "";
	db.transaction((tx) => {
		createActorConversationInTx(tx, {
			actor_id: captainActorId,
			actor_kind: "captain",
			conversation_id: captainConversationId,
			created_at: nextAt(),
		});
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_page_work_${suffix}_captain`,
			conversation_id: captainConversationId,
			item_kind: "user_input",
			text_body: "Exercise page-bounded readers.",
			created_at: nextAt(),
		});
		createTurnInTx(tx, {
			turn_id: captainTurnId,
			conversation_id: captainConversationId,
			input_item_id: input.item_id,
			actor_id: captainActorId,
			created_at: nextAt(),
		});
		startTurnInTx(tx, captainTurnId, nextAt());
		const appendTypeScript = (serial: string, index: number): void => {
			const typeScriptExecutionId = `typescript_page_work_${suffix}_${serial}`;
			const nodeRunId = `node_page_work_${suffix}_${serial}`;
			createNodeRunInTx(tx, {
				node_run_id: nodeRunId,
				flow_run_id: flowRunId,
				graph_node_id: graphNodeId,
				status: "ready",
				created_at: nextAt(),
			});
			startNodeRunInTx(tx, nodeRunId, nextAt());
			startTypeScriptExecutionInTx(tx, {
				typescript_execution_id: typeScriptExecutionId,
				node_run_id: nodeRunId,
				input: { index },
				created_at: nextAt(),
			});
			completeTypeScriptExecutionInTx(tx, {
				typescript_execution_id: typeScriptExecutionId,
				outcome: "success",
				result: { index },
				terminal_at: nextAt(),
			});
			completeNodeWithoutResultInTx(tx, nodeRunId, nextAt());
		};
		for (let index = 0; index < count; index += 1) {
			const serial = String(index).padStart(4, "0");
			appendTypeScript(serial, index);
			if (index === count - 2) {
				rangeAfterEventSeq = (
					tx.sqlite
						.prepare("SELECT MAX(event_seq) AS event_seq FROM events")
						.get() as {
						event_seq: number;
					}
				).event_seq;
			}
		}
		if (options.includeModelPopulation) {
			for (let index = 0; index < count; index += 1) {
				const serial = String(index).padStart(4, "0");
				const modelCallId = `model_page_work_${suffix}_bulk_${serial}`;
				startModelCallInTx(tx, {
					model_call_id: modelCallId,
					turn_id: captainTurnId,
					provider_id: "provider_page_work",
					model_id: "model_page_work",
					created_at: nextAt(),
				});
				completeModelCallInTx(tx, {
					model_call_id: modelCallId,
					responses: [
						{
							item_id: `item_model_page_work_${suffix}_bulk_${serial}`,
							item_kind: "assistant_output",
							text_body: `Response ${serial}.`,
						},
					],
					terminal_at: nextAt(),
				});
			}
		}
		if (options.includeDirectToolPopulation) {
			const toolNodeRunId = `node_tool_page_work_${suffix}`;
			createNodeRunInTx(tx, {
				node_run_id: toolNodeRunId,
				flow_run_id: flowRunId,
				graph_node_id: toolGraphNodeId,
				status: "ready",
				created_at: nextAt(),
			});
			for (let index = 0; index < count; index += 1) {
				startNodeRunInTx(tx, toolNodeRunId, nextAt());
				const serial = String(index).padStart(4, "0");
				const toolInvocationId = `tool_page_work_${suffix}_direct_${serial}`;
				startToolInvocationInTx(tx, {
					tool_invocation_id: toolInvocationId,
					tool_id: "tool:test.page-work",
					direct: { node_run_id: toolNodeRunId, input: { index } },
					created_at: nextAt(),
				});
				completeToolInvocationInTx(tx, {
					tool_invocation_id: toolInvocationId,
					outcome: "success",
					result: { index },
					terminal_at: nextAt(),
				});
			}
		}
		for (
			let index = 0;
			options.includeSourceToolTail && index < 2;
			index += 1
		) {
			if (index > 0) startTurnInTx(tx, captainTurnId, nextAt());
			const serial = String(index).padStart(4, "0");
			const modelCallId = `model_page_work_${suffix}_${serial}`;
			const toolInvocationId = `tool_page_work_${suffix}_${serial}`;
			const toolCallItemId = `item_tool_call_page_work_${suffix}_${serial}`;
			startModelCallInTx(tx, {
				model_call_id: modelCallId,
				turn_id: captainTurnId,
				provider_id: "provider_page_work",
				model_id: "model_page_work",
				created_at: nextAt(),
			});
			completeModelCallInTx(tx, {
				model_call_id: modelCallId,
				responses: [
					{
						item_id: toolCallItemId,
						item_kind: "tool_call",
						json_body: {
							model_tool_call_id: `call_page_work_${suffix}_${serial}`,
							tool_id: "tool:test.page-work",
							arguments_json: { index },
						},
					},
				],
				terminal_at: nextAt(),
			});
			startToolInvocationInTx(tx, {
				tool_invocation_id: toolInvocationId,
				tool_id: "tool:test.page-work",
				source: {
					model_call_id: modelCallId,
					tool_call_item_id: toolCallItemId,
				},
				created_at: nextAt(),
			});
			completeTestModelToolInvocationInTx(tx, {
				tool_invocation_id: toolInvocationId,
				outcome: "success",
				tool_result: {
					ok: true,
					summary: `Completed page work ${index}.`,
					structured: { index },
				},
				terminal_at: nextAt(),
			});
			lastModelCallId = modelCallId;
		}
		for (let index = 0; index < 2; index += 1) {
			appendTypeScript(`tail_${String(index).padStart(4, "0")}`, count + index);
		}
	});
	return {
		populationCount: count,
		populationSuffix: suffix,
		flowRunId: flowRunId,
		snapshotEventSeq: currentMaxEventSeq(db),
		rangeAfterEventSeq,
		lastModelCallId,
	};
}

function createRareOperationPageWorkPopulation(
	db: SessionDbHandle,
	suffix: string,
	newerNonmatchCount: number,
	continuationSnapshotCounts: readonly number[] = [1, 64, 512],
): PageWorkPopulation {
	if (!Number.isSafeInteger(newerNonmatchCount) || newerNonmatchCount < 1) {
		throw new Error("Rare Operation population requires newer nonmatches.");
	}
	const graphSnapshotId = "snapshot_rare_operation";
	const flowRunId = "flow_rare_operation";
	const aiNodeRunId = "node_rare_operation_ai";
	const typeScriptNodeRunId = "node_rare_operation_typescript";
	const captainActorId = `actor_rare_operation_captain_${suffix}`;
	const captainConversationId = `conversation_rare_operation_captain_${suffix}`;
	const captainTurnId = `turn_rare_operation_captain_${suffix}`;
	const rareActorId = `actor_rare_operation_target_${suffix}`;
	const rareConversationId = `conversation_rare_operation_target_${suffix}`;
	const rareTurnId = `turn_rare_operation_target_${suffix}`;
	const rareModelCallId = `model_rare_operation_target_${suffix}`;
	const rareToolInvocationId = `tool_rare_operation_target_${suffix}`;
	const rareTypeScriptExecutionId = `typescript_rare_operation_target_${suffix}`;
	const rareStartingOperationId = `model_rare_operation_starting_${suffix}`;
	const rareRunningOperationId = `model_rare_operation_running_${suffix}`;
	const rareDirectTurnToolId = `tool_rare_operation_direct_turn_${suffix}`;
	const rareFrameworkToolId = `tool_rare_operation_framework_${suffix}`;
	const rareShellNodeToolId = `tool_rare_operation_shell_node_${suffix}`;
	const rareToolNodeToolId = `tool_rare_operation_tool_node_${suffix}`;
	const rareCaptainToolId = `tool_rare_operation_captain_${suffix}`;
	const rareAgentSpawnId = `tool_rare_operation_agent_spawn_${suffix}`;
	const rareAgentToolId = `tool_rare_operation_agent_${suffix}`;
	const graph = createGraphFixtureBuilder()
		.start("start")
		.inputNode("input_rare_operation", {
			prompt: "Exercise framework Tool admission.",
		})
		.shellNode("shell_rare_operation", { command: "echo rare" })
		.toolNode("tool_rare_operation", {
			tool_name: "tool:test.rare-operation-direct",
			input: {},
		})
		.typeScriptNode("message_rare_operation", { code: 'return ctx.handoffText ?? "";' })
		.aiNode("ai_rare_operation", {
			context_mode: "fresh",
			initial_prompt: "Exercise rare Operation admission.",
		})
		.typeScriptNode("typescript_rare_operation", { code: "return 1" })
		.end("end")
		.edge("edge_rare_start", "start", "input_rare_operation")
		.edge("edge_rare_input", "input_rare_operation", "shell_rare_operation")
		.edge("edge_rare_shell", "shell_rare_operation", "tool_rare_operation")
		.edge("edge_rare_tool", "tool_rare_operation", "message_rare_operation")
		.edge("edge_rare_message", "message_rare_operation", "ai_rare_operation")
		.edge(
			"edge_rare_typescript", "ai_rare_operation", "typescript_rare_operation",
		)
		.edge("edge_rare_end", "typescript_rare_operation", "end")
		.build();
	let tick = 0;
	const nextAt = (): string => pageWorkAt(tick++);
	createGraphWithSnapshot(db, {
		graph_id: "graph_rare_operation",
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(graph),
		created_at: nextAt(),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: nextAt(),
	});
	markFlowRunRunning(db, flowRunId, nextAt());
	for (const [nodeRunId, graphNodeId] of [
		["node_rare_operation_input", "input_rare_operation"],
		["node_rare_operation_shell", "shell_rare_operation"],
		["node_rare_operation_tool", "tool_rare_operation"],
		[aiNodeRunId, "ai_rare_operation"],
		[typeScriptNodeRunId, "typescript_rare_operation"],
	] as const) {
		createNodeRun(db, {
			node_run_id: nodeRunId,
			flow_run_id: flowRunId,
			graph_node_id: graphNodeId,
			status: "ready",
			created_at: nextAt(),
		});
		startNodeRun(db, nodeRunId, nextAt());
	}
	let rangeBeforeEventSeq = 0;
	let lastModelCallId = "";
	let previousModelCallId: string | undefined;
	let fixedSnapshotEventSeq = 0;
	const continuationSnapshotEventSeqs: Record<number, number> = {};
	const requestedContinuationSnapshots = new Set(continuationSnapshotCounts);
	db.transaction((tx) => {
		createActorConversationInTx(tx, {
			actor_id: captainActorId,
			actor_kind: "captain",
			conversation_id: captainConversationId,
			created_at: nextAt(),
		});
		const captainInput = appendAcceptedItemInTx(tx, {
			item_id: `item_rare_operation_captain_${suffix}`,
			conversation_id: captainConversationId,
			item_kind: "user_input",
			text_body: "Create newer nonmatching Operations.",
			created_at: nextAt(),
		});
		createTurnInTx(tx, {
			turn_id: captainTurnId,
			conversation_id: captainConversationId,
			input_item_id: captainInput.item_id,
			actor_id: captainActorId,
			created_at: nextAt(),
		});
		startTurnInTx(tx, captainTurnId, nextAt());
		startToolInvocationInTx(tx, {
			tool_invocation_id: rareDirectTurnToolId,
			tool_id: "tool:test.rare-operation-direct-turn",
			direct: { turn_id: captainTurnId, input: { target: true } },
			created_at: nextAt(),
		});
		completeToolInvocationInTx(tx, {
			tool_invocation_id: rareDirectTurnToolId,
			outcome: "success",
			result: { target: true },
			terminal_at: nextAt(),
		});
		startTurnInTx(tx, captainTurnId, nextAt());
		for (const [toolInvocationId, nodeRunId, toolId] of [
			[
				rareFrameworkToolId,
				"node_rare_operation_input",
				"tool:test.rare-operation-framework",
			],
			[
				rareShellNodeToolId,
				"node_rare_operation_shell",
				"tool:test.rare-operation-shell",
			],
			[
				rareToolNodeToolId,
				"node_rare_operation_tool",
				"tool:test.rare-operation-tool-node",
			],
		] as const) {
			startToolInvocationInTx(tx, {
				tool_invocation_id: toolInvocationId,
				tool_id: toolId,
				direct: { node_run_id: nodeRunId, input: { target: true } },
				created_at: nextAt(),
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: toolInvocationId,
				outcome: "success",
				result: { target: true },
				terminal_at: nextAt(),
			});
		}
		const captainSurfaceModelCallId = `model_rare_operation_captain_surface_${suffix}`;
		startModelCallInTx(tx, {
			model_call_id: captainSurfaceModelCallId,
			turn_id: captainTurnId,
			provider_id: "provider_rare_operation_captain_surface",
			model_id: "model_rare_operation_captain_surface",
			created_at: nextAt(),
		});
		const captainSurfaceResponse = completeModelCallInTx(tx, {
			model_call_id: captainSurfaceModelCallId,
			responses: [
				{
					item_id: `item_rare_operation_captain_surface_${suffix}`,
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: `call_rare_operation_captain_surface_${suffix}`,
						tool_id: "tool:test.rare-operation-captain-surface",
						arguments_json: { target: true },
					},
				},
			],
			terminal_at: nextAt(),
		});
		startToolInvocationInTx(tx, {
			tool_invocation_id: rareCaptainToolId,
			tool_id: "tool:test.rare-operation-captain-surface",
			source: {
				model_call_id: captainSurfaceModelCallId,
				tool_call_item_id: captainSurfaceResponse.item_ids[0] as string,
			},
			created_at: nextAt(),
		});
		completeTestModelToolInvocationInTx(tx, {
			tool_invocation_id: rareCaptainToolId,
			outcome: "success",
			tool_result: {
				ok: true,
				summary: "Completed Captain Tool work.",
				structured: { target: true },
			},
			terminal_at: nextAt(),
		});
		startTurnInTx(tx, captainTurnId, nextAt());
		const agentActorId = `actor_rare_operation_agent_${suffix}`;
		const agentConversationId = `conversation_rare_operation_agent_${suffix}`;
		const agentTurnId = `turn_rare_operation_agent_${suffix}`;
		createActorConversationInTx(tx, {
			actor_id: agentActorId,
			actor_kind: "ordinary",
			parent_actor_id: captainActorId,
			conversation_id: agentConversationId,
			created_at: nextAt(),
		});
		const spawnModelCallId = `model_rare_operation_agent_spawn_${suffix}`;
		startModelCallInTx(tx, {
			model_call_id: spawnModelCallId,
			turn_id: captainTurnId,
			provider_id: "provider_rare_operation_agent_spawn",
			model_id: "model_rare_operation_agent_spawn",
			created_at: nextAt(),
		});
		const spawnResponse = completeModelCallInTx(tx, {
			model_call_id: spawnModelCallId,
			responses: [
				{
					item_id: `item_rare_operation_agent_spawn_${suffix}`,
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: `call_rare_operation_agent_spawn_${suffix}`,
						tool_id: "tool:agent.spawn",
						arguments_json: { prompt: "Exercise Agent Tool admission." },
					},
				},
			],
			terminal_at: nextAt(),
		});
		startToolInvocationInTx(tx, {
			tool_invocation_id: rareAgentSpawnId,
			tool_id: "tool:agent.spawn",
			source: {
				model_call_id: spawnModelCallId,
				tool_call_item_id: spawnResponse.item_ids[0] as string,
			},
			created_at: nextAt(),
		});
		const spawn = spawnAgentChildInTx(tx, {
			agent_spawn_id: rareAgentSpawnId,
			child_actor_id: agentActorId,
			child_turn_id: agentTurnId,
			child_input_item_id: `item_rare_operation_agent_input_${suffix}`,
			input: {
				kind: "agent.spawn_input",
				text: "Exercise Agent Tool admission.",
			},
			created_at: nextAt(),
		});
		if (spawn.kind !== "spawned") {
			throw new Error(`Rare Agent Tool fixture rejected: ${spawn.error.code}.`);
		}
		startTurnInTx(tx, agentTurnId, nextAt());
		const agentModelCallId = `model_rare_operation_agent_surface_${suffix}`;
		startModelCallInTx(tx, {
			model_call_id: agentModelCallId,
			turn_id: agentTurnId,
			provider_id: "provider_rare_operation_agent_surface",
			model_id: "model_rare_operation_agent_surface",
			created_at: nextAt(),
		});
		const agentResponse = completeModelCallInTx(tx, {
			model_call_id: agentModelCallId,
			responses: [
				{
					item_id: `item_rare_operation_agent_surface_${suffix}`,
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: `call_rare_operation_agent_surface_${suffix}`,
						tool_id: "tool:test.rare-operation-agent-surface",
						arguments_json: { target: true },
					},
				},
			],
			terminal_at: nextAt(),
		});
		startToolInvocationInTx(tx, {
			tool_invocation_id: rareAgentToolId,
			tool_id: "tool:test.rare-operation-agent-surface",
			source: {
				model_call_id: agentModelCallId,
				tool_call_item_id: agentResponse.item_ids[0] as string,
			},
			created_at: nextAt(),
		});
		completeTestModelToolInvocationInTx(tx, {
			tool_invocation_id: rareAgentToolId,
			outcome: "success",
			tool_result: {
				ok: true,
				summary: "Completed child Tool work.",
				structured: { target: true },
			},
			terminal_at: nextAt(),
		});
		startTurnInTx(tx, agentTurnId, nextAt());
		terminalizeTurnInTx(tx, {
			turn_id: agentTurnId,
			status: "completed",
			terminal_at: nextAt(),
		});
		completeTestModelToolInvocationInTx(tx, {
			tool_invocation_id: rareAgentSpawnId,
			outcome: "success",
			tool_result: {
				ok: true,
				summary: "Rare Agent child completed.",
				modelText: "Rare Agent child completed.",
				structured: {
					kind: "agent.result",
					child_actor_id: agentActorId,
					child_turn_id: agentTurnId,
					text: "Rare Agent child completed.",
				},
			},
			terminal_at: nextAt(),
		});
		startTurnInTx(tx, captainTurnId, nextAt());
		createActorConversationInTx(tx, {
			actor_id: rareActorId,
			actor_kind: "ordinary",
			parent_actor_id: captainActorId,
			conversation_id: rareConversationId,
			created_at: nextAt(),
		});
		const rareInput = appendAcceptedItemInTx(tx, {
			item_id: `item_rare_operation_target_${suffix}`,
			conversation_id: rareConversationId,
			item_kind: "user_input",
			text_body: "Create the old matching Operation.",
			created_at: nextAt(),
		});
		createTurnInTx(tx, {
			turn_id: rareTurnId,
			conversation_id: rareConversationId,
			input_item_id: rareInput.item_id,
			actor_id: rareActorId,
			node_run_id: aiNodeRunId,
			created_at: nextAt(),
		});
		startTurnInTx(tx, rareTurnId, nextAt());
		startModelCallInTx(tx, {
			model_call_id: rareModelCallId,
			turn_id: rareTurnId,
			provider_id: "provider_common_operation",
			model_id: "model_rare_operation",
			created_at: nextAt(),
		});
		const response = completeModelCallInTx(tx, {
			model_call_id: rareModelCallId,
			responses: [
				{
					item_id: `item_rare_operation_tool_call_${suffix}`,
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: `call_rare_operation_${suffix}`,
						tool_id: "tool:test.rare-operation",
						arguments_json: { target: true },
					},
				},
			],
			terminal_at: nextAt(),
		});
		startToolInvocationInTx(tx, {
			tool_invocation_id: rareToolInvocationId,
			tool_id: "tool:test.rare-operation",
			source: {
				model_call_id: rareModelCallId,
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: nextAt(),
		});
		completeTestModelToolInvocationInTx(tx, {
			tool_invocation_id: rareToolInvocationId,
			outcome: "denied",
			tool_result: {
				ok: false,
				summary: "Rare Operation was denied.",
				structured: { code: "rare_operation_denied" },
				error: {
					code: "rare_operation_denied",
					message: "Rare Operation was denied.",
					retryable: false,
				},
			},
			terminal_at: nextAt(),
		});
		startTypeScriptExecutionInTx(tx, {
			typescript_execution_id: rareTypeScriptExecutionId,
			node_run_id: typeScriptNodeRunId,
			input: { target: true },
			created_at: nextAt(),
		});
		completeTypeScriptExecutionInTx(tx, {
			typescript_execution_id: rareTypeScriptExecutionId,
			outcome: "success",
			result: { target: true },
			terminal_at: nextAt(),
		});
		for (const [state, operationId] of [
			["starting", rareStartingOperationId],
			["running", rareRunningOperationId],
		] as const) {
			const actorId = `actor_rare_operation_${state}_${suffix}`;
			const conversationId = `conversation_rare_operation_${state}_${suffix}`;
			const turnId = `turn_rare_operation_${state}_${suffix}`;
			createActorConversationInTx(tx, {
				actor_id: actorId,
				actor_kind: "ordinary",
				parent_actor_id: captainActorId,
				conversation_id: conversationId,
				created_at: nextAt(),
			});
			const input = appendAcceptedItemInTx(tx, {
				item_id: `item_rare_operation_${state}_${suffix}`,
				conversation_id: conversationId,
				item_kind: "user_input",
				text_body: `Create the rare ${state} Operation.`,
				created_at: nextAt(),
			});
			createTurnInTx(tx, {
				turn_id: turnId,
				conversation_id: conversationId,
				input_item_id: input.item_id,
				actor_id: actorId,
				created_at: nextAt(),
			});
			startTurnInTx(tx, turnId, nextAt());
			startModelCallInTx(tx, {
				model_call_id: operationId,
				turn_id: turnId,
				provider_id: `provider_rare_operation_${state}`,
				model_id: `model_rare_operation_${state}`,
				created_at: nextAt(),
			});
			if (state === "running") {
				transitionOperationRunningInTx(tx, operationId, nextAt());
			}
		}
		fixedSnapshotEventSeq = currentMaxEventSeqInTx(tx);
		for (let index = 0; index < newerNonmatchCount; index += 1) {
			const serial = String(index).padStart(4, "0");
			const modelCallId = `model_rare_operation_common_${suffix}_${serial}`;
			previousModelCallId = lastModelCallId || undefined;
			lastModelCallId = modelCallId;
			startModelCallInTx(tx, {
				model_call_id: modelCallId,
				turn_id: captainTurnId,
				provider_id: "provider_common_operation",
				model_id: "model_common_operation",
				created_at: nextAt(),
			});
			if (index === 0) {
				rangeBeforeEventSeq = currentMaxEventSeqInTx(tx);
			}
			completeModelCallInTx(tx, {
				model_call_id: modelCallId,
				outcome: "failure",
				operation_status: "crashed",
				error: { code: "common_nonmatch" },
				terminal_at: nextAt(),
			});
			if (requestedContinuationSnapshots.has(index + 1)) {
				continuationSnapshotEventSeqs[index + 1] = currentMaxEventSeqInTx(tx);
			}
		}
	});
	return {
		populationCount: newerNonmatchCount,
		populationSuffix: suffix,
		flowRunId: flowRunId,
		snapshotEventSeq: currentMaxEventSeq(db),
		rangeAfterEventSeq: 0,
		lastModelCallId,
		previousModelCallId,
		fixedSnapshotEventSeq,
		continuationSnapshotEventSeqs,
		rareActorId,
		rareConversationId,
		rareTurnId,
		rareModelCallId,
		rareToolInvocationId,
		rareTypeScriptExecutionId,
		rareStartingOperationId,
		rareRunningOperationId,
		rareDirectTurnToolId,
		rareFrameworkToolId,
		rareShellNodeToolId: rareShellNodeToolId,
		rareToolNodeToolId: rareToolNodeToolId,
		rareCaptainToolId: rareCaptainToolId,
		rareAgentSpawnId,
		rareAgentToolId,
		rangeBeforeEventSeq,
	};
}

function currentMaxEventSeqInTx(tx: StorageTransaction): number {
	return (
		tx.sqlite
			.prepare("SELECT MAX(event_seq) AS event_seq FROM events")
			.get() as {
			event_seq: number;
		}
	).event_seq;
}

function createHistoryPageWorkPopulation(
	db: SessionDbHandle,
	suffix: string,
	count: number,
	historySnapshotCounts: readonly number[] = [1, 64, 512],
): PageWorkPopulation {
	if (!Number.isSafeInteger(count) || count < 1) {
		throw new Error("History page-work population requires at least one row.");
	}
	const captainActorId = `actor_history_page_work_${suffix}_captain`;
	const rareParentActorId = `actor_history_page_work_${suffix}_rare_parent`;
	const commonParentActorId = `actor_history_page_work_${suffix}_common_parent`;
	const rareActorId = `actor_history_page_work_${suffix}_rare`;
	const rareConversationId = `conversation_history_page_work_${suffix}_rare`;
	const rareTurnId = `turn_history_page_work_${suffix}_rare`;
	let tick = 0;
	const nextAt = (): string => pageWorkAt(tick++);
	let rangeAfterEventSeq = 0;
	let rangeBeforeEventSeq = 0;
	const historySnapshotEventSeqs: Record<number, number> = {};
	const historyRangeAfterEventSeqs: Record<number, number> = {};
	const requestedHistorySnapshots = new Set(historySnapshotCounts);
	db.transaction((tx) => {
		createActorConversationInTx(tx, {
			actor_id: captainActorId,
			actor_kind: "captain",
			conversation_id: `conversation_history_page_work_${suffix}_captain`,
			created_at: nextAt(),
		});
		createActorConversationInTx(tx, {
			actor_id: rareParentActorId,
			actor_kind: "ordinary",
			parent_actor_id: captainActorId,
			conversation_id: `conversation_history_page_work_${suffix}_rare_parent`,
			created_at: nextAt(),
		});
		createActorConversationInTx(tx, {
			actor_id: commonParentActorId,
			actor_kind: "ordinary",
			parent_actor_id: captainActorId,
			conversation_id: `conversation_history_page_work_${suffix}_common_parent`,
			created_at: nextAt(),
		});
		for (let index = -1; index < count; index += 1) {
			const rare = index === -1;
			const serial = rare ? "rare" : String(index).padStart(4, "0");
			const actorId = rare
				? rareActorId
				: `actor_history_page_work_${suffix}_common_${serial}`;
			const conversationId = rare
				? rareConversationId
				: `conversation_history_page_work_${suffix}_common_${serial}`;
			const turnId = rare
				? rareTurnId
				: `turn_history_page_work_${suffix}_common_${serial}`;
			if (!rare && requestedHistorySnapshots.has(index + 1)) {
				historyRangeAfterEventSeqs[index + 1] = currentMaxEventSeqInTx(tx);
			}
			if (index === count - 1) {
				rangeAfterEventSeq = currentMaxEventSeqInTx(tx);
			}
			createActorConversationInTx(tx, {
				actor_id: actorId,
				actor_kind: "ordinary",
				parent_actor_id: rare ? rareParentActorId : commonParentActorId,
				conversation_id: conversationId,
				created_at: nextAt(),
			});
			if (index === 0) rangeBeforeEventSeq = currentMaxEventSeqInTx(tx);
			const input = appendAcceptedItemInTx(tx, {
				item_id: `item_history_page_work_${suffix}_${serial}`,
				conversation_id: conversationId,
				item_kind: "user_input",
				text_body: `History page ${serial}.`,
				created_at: nextAt(),
			});
			createTurnInTx(tx, {
				turn_id: turnId,
				conversation_id: conversationId,
				input_item_id: input.item_id,
				actor_id: actorId,
				created_at: nextAt(),
			});
			if (index !== 0) { // Retain one legal queued target for exact ID + status.
				startTurnInTx(tx, turnId, nextAt());
				terminalizeTurnInTx(tx, {
					turn_id: turnId,
					status: rare ? "failed" : "completed",
					terminal_at: nextAt(),
				});
			}
			if (rare) {
				closeConversationInTx(tx, conversationId, nextAt());
				transitionActorLifecycleInTx(tx, {
					actor_id: actorId,
					lifecycle: "closed",
					terminal_at: nextAt(),
				});
			}
			if (!rare && requestedHistorySnapshots.has(index + 1)) {
				historySnapshotEventSeqs[index + 1] = currentMaxEventSeqInTx(tx);
			}
		}
	});
	return {
		populationCount: count,
		flowRunId: "",
		snapshotEventSeq: currentMaxEventSeq(db),
		rangeAfterEventSeq,
		lastModelCallId: "",
		rangeBeforeEventSeq,
		historySnapshotEventSeqs,
		historyRangeAfterEventSeqs,
		rareConversationId,
		rareTurnId,
		rareActorId,
		rareParentActorId,
		captainActorId,
		firstCommonActorId: `actor_history_page_work_${suffix}_common_0000`,
		firstCommonTurnId: `turn_history_page_work_${suffix}_common_0000`,
		lastCommonActorId: `actor_history_page_work_${suffix}_common_${String(count - 1).padStart(4, "0")}`,
		lastCommonTurnId: `turn_history_page_work_${suffix}_common_${String(count - 1).padStart(4, "0")}`,
	};
}

function currentMaxEventSeq(db: SessionDbHandle): number {
	return (
		db.sqlite
			.prepare("SELECT MAX(event_seq) AS event_seq FROM events")
			.get() as {
			event_seq: number;
		}
	).event_seq;
}

function pageWorkAt(tick: number): string {
	return new Date(Date.UTC(2026, 8, 4, 14, 0, 0, tick)).toISOString();
}

const OPERATION_LIST_QUERY_KINDS = [
	"operations",
	"model_calls",
	"tool_invocations",
	"typescript_executions",
] as const;

type OperationListQueryKind = (typeof OPERATION_LIST_QUERY_KINDS)[number];

const COMMON_OPERATION_FILTER_KEYS = [
	"operation_id",
	"actor_id",
	"conversation_id",
	"turn_id",
	"flow_run_id",
	"node_run_id",
	"graph_snapshot_id",
	"graph_node_id",
	"operation_kind",
	"operation_status",
	"outcome",
	"after_event_seq",
	"before_event_seq",
] as const;

// These tests own the retained storage-filter matrix independently of the
// retired query service/schema. TypeScript has only Graph/Flow ownership.
const OPERATION_FILTER_KEYS_BY_KIND: Record<
	OperationListQueryKind,
	readonly string[]
> = {
	operations: COMMON_OPERATION_FILTER_KEYS,
	model_calls: [
		...COMMON_OPERATION_FILTER_KEYS,
		"model_call_id",
		"provider_id",
		"model_id",
	],
	tool_invocations: [
		...COMMON_OPERATION_FILTER_KEYS,
		"tool_invocation_id",
		"tool_id",
		"source_kind",
		"invocation_surface",
	],
	typescript_executions: [
		"operation_id",
		"typescript_execution_id",
		"flow_run_id",
		"node_run_id",
		"graph_snapshot_id",
		"graph_node_id",
		"operation_kind",
		"operation_status",
		"outcome",
		"after_event_seq",
		"before_event_seq",
	],
};

type OperationAdmissionFamily =
	| "identity"
	| "ancestry"
	| "kind"
	| "state"
	| "outcome"
	| "range"
	| "model"
	| "tool";

const OPERATION_ADMISSION_FAMILY_BY_FILTER: Record<
	string,
	OperationAdmissionFamily
> = {
	operation_id: "identity",
	model_call_id: "identity",
	tool_invocation_id: "identity",
	typescript_execution_id: "identity",
	actor_id: "ancestry",
	conversation_id: "ancestry",
	turn_id: "ancestry",
	flow_run_id: "ancestry",
	node_run_id: "ancestry",
	graph_snapshot_id: "ancestry",
	graph_node_id: "ancestry",
	operation_kind: "kind",
	operation_status: "state",
	outcome: "outcome",
	after_event_seq: "range",
	before_event_seq: "range",
	provider_id: "model",
	model_id: "model",
	tool_id: "tool",
	source_kind: "tool",
	invocation_surface: "tool",
};

type OperationFilterCase = {
	key: string;
	value: JsonValue;
	expectedOperationId: string;
	flowRunId?: string;
};

function filterCase(
	key: string,
	value: JsonValue,
	expectedOperationId: string,
	flowRunId?: string,
): OperationFilterCase {
	return { key, value, expectedOperationId, flowRunId: flowRunId };
}

async function readOperationListPage(
	facade: IntrospectionReadFacade,
	kind: OperationListQueryKind,
	filter: Record<string, JsonValue>,
	scanBoundary?: IntrospectionListScanBoundary,
): Promise<IntrospectionListPage> {
	const read =
		kind === "operations"
			? facade.listOperations
			: kind === "model_calls"
				? facade.listModelCalls
				: kind === "tool_invocations"
					? facade.listToolInvocations
					: facade.listTypeScriptExecutions;
	if (!read) throw new Error(`${kind} reader is missing.`);
	const result = await read({
		filter,
		limit: 1,
		include_content: "none",
		include_debug_refs: false,
		...(scanBoundary ? { scan_boundary: scanBoundary } : {}),
	});
	if (!("items" in result)) {
		throw new Error(`${kind} did not return a bounded Operation page.`);
	}
	expect(result.items.length, `${kind} visible limit=1`).toBeLessThanOrEqual(1);
	expect(result.inspected_count, `${kind} inspected limit=1`).toBeLessThanOrEqual(
		1,
	);
	return result;
}

function nextOperationBoundary(
	kind: OperationListQueryKind,
	page: IntrospectionListPage,
	previous: IntrospectionListScanBoundary | undefined,
): IntrospectionListScanBoundary {
	const next = page.next_scan_boundary;
	if (
		next?.kind !== "event_seq" ||
		next.direction !== "descending" ||
		!Number.isSafeInteger(next.event_seq) ||
		(previous?.kind === "event_seq" && next.event_seq >= previous.event_seq)
	) {
		throw new Error(
			`${kind} incomplete page has no advancing descending boundary.`,
		);
	}
	return next;
}

async function queryEvidence(
	facade: IntrospectionReadFacade,
	kind: OperationListQueryKind,
	filter: Record<string, JsonValue>,
): Promise<JsonValue[]> {
	let boundary: IntrospectionListScanBoundary | undefined;
	for (let pageNumber = 0; pageNumber < 1_000; pageNumber += 1) {
		const page = await readOperationListPage(facade, kind, filter, boundary);
		if (page.items.length > 0 || page.search_exhausted) {
			return [...page.items];
		}
		boundary = nextOperationBoundary(kind, page, boundary);
	}
	throw new Error(`${kind} continuation did not terminate.`);
}

async function queryAllEvidence(
	facade: IntrospectionReadFacade,
	kind: OperationListQueryKind,
	filter: Record<string, JsonValue>,
): Promise<{
	evidence: JsonValue[];
	pages: number;
	emptyPages: number;
}> {
	let boundary: IntrospectionListScanBoundary | undefined;
	const evidence: JsonValue[] = [];
	let emptyPages = 0;
	for (let page = 1; page <= 2_000; page += 1) {
		const result = await readOperationListPage(facade, kind, filter, boundary);
		if (result.items.length === 0) emptyPages += 1;
		evidence.push(...result.items);
		if (result.search_exhausted) {
			return { evidence, pages: page, emptyPages };
		}
		boundary = nextOperationBoundary(kind, result, boundary);
	}
	throw new Error(`${kind} continuation did not exhaust within 2,000 pages.`);
}

function operationBackedId(
	kind: OperationListQueryKind,
	value: JsonValue,
): string | undefined {
	const record = jsonRecord(value);
	if (!record) return undefined;
	const key =
		kind === "model_calls"
			? "model_call_id"
			: kind === "tool_invocations"
				? "tool_invocation_id"
				: kind === "typescript_executions"
					? "typescript_execution_id"
					: "operation_id";
	const id = record[key];
	return typeof id === "string" ? id : undefined;
}

function jsonRecord(value: JsonValue): Record<string, JsonValue> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: undefined;
}

function createRunningToolNodes(
	db: SessionDbHandle,
	suffix: string,
	count: number,
): { flowRunId: string; nodeRunIds: string[] } {
	const graphNodeIds = Array.from(
		{ length: count },
		(_, index) => `tool_node_${index}`,
	);
	const builder = createGraphFixtureBuilder().start("start");
	for (const graphNodeId of graphNodeIds) {
		builder.toolNode(graphNodeId, {
			tool_name: "tool:test.budget",
			input: {},
		});
	}
	builder.end("end");
	for (let index = 0; index <= graphNodeIds.length; index += 1) {
		const source = index === 0 ? "start" : graphNodeIds[index - 1];
		const target = graphNodeIds[index] ?? "end";
		builder.edge(`edge_${source}_${target}`, source as string, target);
	}
	const graph = builder.build();
	const graphSnapshotId = `snapshot_${suffix}`;
	const flowRunId = `flow_${suffix}`;
	createGraphWithSnapshot(db, {
		graph_id: `graph_${suffix}`,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(graph),
		created_at: at(1),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: at(2),
	});
	markFlowRunRunning(db, flowRunId, at(3));
	const nodeRunIds = graphNodeIds.map((graphNodeId, index) => {
		const nodeRunId = `node_${suffix}_${index}`;
		createNodeRun(db, {
			node_run_id: nodeRunId,
			flow_run_id: flowRunId,
			graph_node_id: graphNodeId,
			status: "ready",
			created_at: at(4),
		});
		startNodeRun(db, nodeRunId, at(5));
		return nodeRunId;
	});
	return { flowRunId: flowRunId, nodeRunIds };
}

function createCaptainTurn(
	db: SessionDbHandle,
	suffix: string,
): { conversationId: string; turnId: string } {
	const conversationId = `conversation_${suffix}`;
	const turnId = `turn_${suffix}`;
	createActorConversation(db, {
		actor_id: `actor_${suffix}`,
		actor_kind: "captain",
		conversation_id: conversationId,
		created_at: at(1),
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Run the budget fixture.",
			created_at: at(2),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: input.item_id,
			actor_id: `actor_${suffix}`,
			created_at: at(3),
		});
	});
	startTurn(db, turnId, at(4));
	return { conversationId, turnId };
}

function toolId(index: number): string {
	return `tool_budget_${String(index).padStart(2, "0")}`;
}

function at(second: number): string {
	return `2026-09-04T12:00:${String(second).padStart(2, "0")}.000Z`;
}
