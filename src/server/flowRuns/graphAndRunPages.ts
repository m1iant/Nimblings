import { flowRunLatestErrorDTO, readFlowRunControlFields } from "./flowRunHeader";
import { type JsonValue } from "../../core";
import { readJoinArrivals } from "../../execution";
import { forkCaptainCoordinateForGraphSnapshot } from "../../turnLoop";
import { hashGraphPayload, type GraphDefinition } from "../../graph";
import { projectFlowRunNodeExecutionStates } from "../../graphCanvas";
import {
	type FlowRunRow,
	type FlowVariableRow,
	type GraphVersionRow,
	type NodeRunRow,
	type OperationRow,
	type OutputNodeEmissionRow,
	listFlowRunNodeExecutionTargets,
	listFlowRunOperationWindow,
	listFlowRunVariables,
	listGuardChecksSync,
	listGuardPolicyDecisionsSync,
	listNodeResultsSync,
	listNodeRunsSync,
	listOutputNodeEmissionsSync,
	listToolInvocationOperationSummariesSync,
	readFlowRunExecutionFenceSync,
	readFlowRun,
	readGraphVersion,
	readConversationQueuedInputs,
	readConversationTurnSync,
	readConversationLatestAssistantOutputSync,
	isFlowRunTerminalDeliveryExhaustedSync,
	readContinuationRestoredFromSync,
	readFlowRunContinuationSourceSync,
	readInheritedNodeRunFactsSync,
	type GuardPolicyDecisionRow,
	type GuardCheckRow,
} from "../../storage";
import { DEFAULT_RECENT_OPERATION_LIMIT, FLOW_RUN_PAGE_SUMMARY_LIMIT } from "../bootstrap/constants";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { readTeammateNames } from "../settings/teammateNames";
import { operationCompactTarget, operationRowToDTO } from "../readModel/detailDtos";
import { buildFlowRunPresentation, nodeRunsWaitingForUser } from "./flowRunPresentation";
import { buildAINodeRuntimeByNodeRunId } from "./flowRunAINodeRuntime";
import {
	flowVariableDTO,
	nodeResultSummaryDTO,
	nodeRunAINodeInteractionDTO,
	nodeRunSummaryDTO,
	outputNodeEmissionDTO,
	pendingAINodeUserMessageDTO,
	type QueuedAINodeGuidance,
} from "./flowRunPageDtos";
import { buildAppServerGraphCanvasDTO } from "../graphs/graphVisualizerDtos";
import { buildGraphCanvasGraphNodePageRefs, flowRunElementId, graphVersionElementId } from "../graphs/graphVisualizerPageRefs";
import { type FlowRunOperationsDTO } from "../operations/operationRouteContracts";
import {
	type FlowRunPageDTO,
	type FlowRunPageRouteParams,
	type FlowRunContinuationDTO,
	type FlowRunPageRouteResponse,
	type NodeRunAINodeInteractionDTO,
	type NodeRunAINodeRuntimeDTO,
	type FlowRunGuardPolicyDecisionDTO,
	type FlowRunGuardCheckDTO,
} from "./flowRunPageContracts";
import { type GraphVersionPageDTO, type GraphVersionPageRouteParams, type GraphVersionPageRouteResponse } from "../graphs/graphVersionPageContracts";
import { jsonRecord } from "../readModel/sharedReadHelpers";


export function flowRunGuardPolicyDecisionDTO(
	row: GuardPolicyDecisionRow,
): FlowRunGuardPolicyDecisionDTO {
	return guardPolicyDecisionSummary(row);
}

function guardPolicyDecisionSummary(
	row: GuardPolicyDecisionRow,
): FlowRunGuardPolicyDecisionDTO {
	return {
		policy_decision_id: row.policy_decision_id,
		policy_id: row.policy_id,
		outcome: row.outcome,
		reason_code: row.reason_code,
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		graph_version_id: row.graph_version_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		has_detail: row.detail_json !== undefined,
		created_at: row.created_at,
	};
}


export function flowRunGuardCheckDTO(
	row: GuardCheckRow,
): FlowRunGuardCheckDTO {
	const result = jsonRecord(row.result_json);
	return {
		guard_check_id: row.guard_check_id,
		guard_id: row.guard_id,
		outcome: row.outcome,
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		graph_version_id: row.graph_version_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		has_result: row.result_json !== undefined,
		result_ok: typeof result?.ok === "boolean" ? result.ok : undefined,
		created_at: row.created_at,
	};
}


export async function readGraphVersionPage(
	context: AppServerContext,
	graphVersionId: string,
): Promise<GraphVersionPageDTO | null> {
	const graphVersion = await readGraphVersion(context.db, graphVersionId);
	if (!graphVersion) return null;
	return await graphVersionPageDTO(context, graphVersion);
}

export async function getGraphVersionPageRoute(
	context: AppServerContext,
	params: GraphVersionPageRouteParams,
): Promise<GraphVersionPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				graph_version_id: params.graphVersionId,
			},
		};
	}

	const body = await readGraphVersionPage(context, params.graphVersionId);
	if (!body) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				graph_version_id: params.graphVersionId,
			},
		};
	}
	return { http_status: 200, body };
}

export async function readFlowRunPage(
	context: AppServerContext,
	flowRunId: string,
): Promise<FlowRunPageDTO | null> {
	const flowRun = await readFlowRun(context.db, flowRunId);
	if (!flowRun) return null;
	const pausePending =
		flowRun.status !== "paused" &&
		context.db.transaction(
			(tx) =>
				readFlowRunExecutionFenceSync(tx, flowRun.flow_run_id).kind ===
				"pause_pending",
		);
	const graphVersion = await readGraphVersion(
		context.db,
		flowRun.graph_version_id,
	);
	if (!graphVersion) return null;
	const graphPayload =
		graphVersion.graph_payload_json as unknown as GraphDefinition;
	const aiNodeGraphNodeIds = new Set(
		graphPayload.nodes
			.filter((node) => node.kind === "AINode")
			.map((node) => node.graph_node_id),
	);
	const nodeRuns = await listNodeRunsSync(context.db, flowRunId);
	const executionOperationRefByNodeRunId = new Map(
		(await listFlowRunNodeExecutionTargets(context.db, flowRunId)).map(
			(target) => [
				target.node_run_id,
				{
					kind: "operation" as const,
					session_id: context.sessionId,
					operation_id: target.operation_id,
				},
			],
		),
	);
	const nodeExecutionProjection = projectFlowRunNodeExecutionStates({
		graph: graphPayload,
		flow_status: flowRun.status,
		node_runs: nodeRuns,
	});
	const nodeResults = await listNodeResultsSync(context.db, flowRunId);
	const outputEmissions = await listOutputNodeEmissionsSync(context.db, flowRunId);
	const queuedAINodeGuidance = await listQueuedAINodeGuidance(context, {
		flowRunId: flowRunId,
		graph: graphPayload,
		nodeRuns,
	});
	const aiNodeRuntimeByNodeRunId = await buildAINodeRuntimeByNodeRunId(
		context.db,
		{
			graph: graphPayload,
			nodeRuns,
			teammateNames: await readTeammateNames(context),
		},
	);
	const aiNodeInteractionByNodeRunId =
		await buildAINodeInteractionByNodeRunId(context, {
			graph: graphPayload,
			nodeRuns,
			queuedAINodeGuidance: queuedAINodeGuidance,
			aiNodeRuntimeByNodeRunId: aiNodeRuntimeByNodeRunId,
		});
	const guardChecks = await listGuardChecksSync(context.db, flowRunId);
	const operations = await readFlowRunOperations(context, flowRunId);
	const facts = { flowRun: flowRun, pausePending, graphVersion, graphPayload, aiNodeGraphNodeIds: aiNodeGraphNodeIds, nodeRuns, executionOperationRefByNodeRunId, nodeExecutionProjection, nodeResults, outputEmissions, queuedAINodeGuidance: queuedAINodeGuidance, aiNodeRuntimeByNodeRunId: aiNodeRuntimeByNodeRunId, aiNodeInteractionByNodeRunId: aiNodeInteractionByNodeRunId, guardChecks, operations };
	const { pendingAINodeUserMessages: pendingAINodeUserMessages, nodeSummaries } = buildFlowRunNodeRows(facts);
	const presentation = await buildFlowRunPresentation(context, {
		flow: flowRun,
		snapshot: graphVersion,
		graph: graphPayload,
		runs: nodeRuns,
		summaries: nodeSummaries,
		results: nodeResults,
		outputs: outputEmissions,
		guardChecks,
	});
	const waitingForUser = nodeRunsWaitingForUser(flowRun, nodeRuns, presentation.blocked_ai_nodes ?? []);
	const controlFields = readFlowRunControlFields(context, flowRunId, graphPayload);
	if (!controlFields) return null;
	const continuedFrom = flowRunContinuationDTO(context, flowRun.flow_run_id, graphPayload);

	return {
		status: "ok" as const,
		kind: "flow_run",
		presentation,
		...controlFields,
		graph: await buildFlowRunPageGraph(context, facts, waitingForUser),
		nodes: nodeSummaries,
		outputs: outputEmissions
			.slice(-FLOW_RUN_PAGE_SUMMARY_LIMIT)
			.map((output) => outputNodeEmissionDTO(output, context, nodeResults.find((result) => result.node_result_id === output.source_node_result_id))),
		pending_ai_node_user_messages: pendingAINodeUserMessages,
		latest_error: flowRunLatestErrorDTO(flowRun, nodeRuns, context),
		...(isFlowRunTerminalDeliveryExhaustedSync(context.db, flowRun.flow_run_id) ? { captain_notice_delivery_exhausted: true as const } : {}),
		...(continuedFrom ? { continued_from: continuedFrom } : {}),
		variables: flowVariableDTOs(
			context,
			flowRun,
			graphPayload,
			await listFlowRunVariables(context.db, flowRunId),
		),
		guard_checks: guardChecks.map(flowRunGuardCheckDTO),
		guard_policy_decisions: (
			await listGuardPolicyDecisionsSync(context.db, flowRunId)
		).map(flowRunGuardPolicyDecisionDTO),
		active_operations: operations.active_operations,
		recent_operations: operations.recent_operations,
		active_search_exhausted: operations.active_search_exhausted,
		active_next_before_event_seq: operations.active_next_before_event_seq,
		recent_search_exhausted: operations.recent_search_exhausted,
		recent_next_before_event_seq: operations.recent_next_before_event_seq,
		node_results: nodeResults.map((result) => nodeResultSummaryDTO(result, context)),
		output_node_emissions: outputEmissions.map((output) => outputNodeEmissionDTO(output, context, nodeResults.find((result) => result.node_result_id === output.source_node_result_id))),
	};
}

type FlowRunPageFacts = {
	flowRun: FlowRunRow;
	pausePending: boolean;
	graphVersion: GraphVersionRow;
	graphPayload: GraphDefinition;
	aiNodeGraphNodeIds: Set<string>;
	nodeRuns: NodeRunRow[];
	executionOperationRefByNodeRunId: Map<string, {kind: "operation"; session_id: string; operation_id: string}>;
	nodeExecutionProjection: ReturnType<typeof projectFlowRunNodeExecutionStates>;
	nodeResults: Awaited<ReturnType<typeof listNodeResultsSync>>;
	outputEmissions: OutputNodeEmissionRow[];
	queuedAINodeGuidance: QueuedAINodeGuidance[];
	aiNodeRuntimeByNodeRunId: Map<string, NodeRunAINodeRuntimeDTO>;
	aiNodeInteractionByNodeRunId: Map<string, NodeRunAINodeInteractionDTO>;
	guardChecks: Awaited<ReturnType<typeof listGuardChecksSync>>;
	operations: FlowRunOperationsDTO;
};

function buildFlowRunNodeRows(facts: FlowRunPageFacts) {
	const { nodeRuns, executionOperationRefByNodeRunId, nodeExecutionProjection, queuedAINodeGuidance: queuedAINodeGuidance, aiNodeRuntimeByNodeRunId: aiNodeRuntimeByNodeRunId, aiNodeInteractionByNodeRunId: aiNodeInteractionByNodeRunId } = facts;
	const aiNodeQueuePositionByNodeRunId = new Map<string, number>();
	const pendingAINodeUserMessages = queuedAINodeGuidance.map((message) => {
		const queuePosition =
			aiNodeQueuePositionByNodeRunId.get(message.node_run_id) ?? 0;
		aiNodeQueuePositionByNodeRunId.set(message.node_run_id, queuePosition + 1);
		return pendingAINodeUserMessageDTO(message, queuePosition);
	});

	const nodeSummaries = nodeRuns.map((row) =>
		nodeRunSummaryDTO(row, {
			executionOperationRef: executionOperationRefByNodeRunId.get(
				row.node_run_id,
			),
			executionState:
				nodeExecutionProjection.by_node_run_id.get(row.node_run_id) ?? "ran",
			aiNodeRuntimeByNodeRunId: aiNodeRuntimeByNodeRunId,
			aiNodeInteractionByNodeRunId: aiNodeInteractionByNodeRunId,
			pendingAINodeUserMessages: queuedAINodeGuidance,
		}),
	);
	return { pendingAINodeUserMessages: pendingAINodeUserMessages, nodeSummaries };
}

function buildFlowRunPageGraph(context: AppServerContext, facts: FlowRunPageFacts, waitingForUser: Set<string>) {
	const { flowRun: flowRun, graphVersion, graphPayload, nodeRuns, aiNodeGraphNodeIds: aiNodeGraphNodeIds, aiNodeRuntimeByNodeRunId: aiNodeRuntimeByNodeRunId, outputEmissions } = facts;
	return buildAppServerGraphCanvasDTO(context, {
			session_id: context.sessionId,
			graph: graphPayload,
			graph_hash: hashGraphPayload(graphPayload),
			view: "flow_run",
			graph_version_id: graphVersion.graph_version_id,
			flow_run_id: flowRun.flow_run_id,
			page_refs: buildGraphCanvasGraphNodePageRefs({
				sessionId: context.sessionId,
				graph: graphPayload,
				ownerPage: {
					page_kind: "flow_run",
					element_id: flowRunElementId(flowRun.flow_run_id),
					graph_version_id: graphVersion.graph_version_id,
				},
			}),
			runtime: {
				flow_run_id: flowRun.flow_run_id,
				flow_status: flowRun.status,
				node_runs: nodeRuns.map((row) =>
					graphVisualizerNodeRunInput(
						row,
						aiNodeGraphNodeIds.has(row.graph_node_id)
							? {
									kind: "ai_node",
									runtime: aiNodeRuntimeByNodeRunId.get(row.node_run_id),
								}
							: { kind: "generic_node" },
						waitingForUser.has(row.node_run_id),
					),
				),
				output_node_emissions: outputEmissions.map(
					graphVisualizerOutputEmissionInput,
				),
				join_arrivals: readJoinArrivals(context.db, flowRun.flow_run_id, graphPayload),
			},
			include_focus_index: true,
		});
}

async function listQueuedAINodeGuidance(
	context: AppServerContext,
	input: {
		flowRunId: string;
		graph: GraphDefinition;
		nodeRuns: NodeRunRow[];
	},
): Promise<QueuedAINodeGuidance[]> {
	const aiNodeGraphNodeIds = new Set(
		input.graph.nodes
			.filter((node) => node.kind === "AINode")
			.map((node) => node.graph_node_id),
	);
	const rows: QueuedAINodeGuidance[] = [];
	for (const nodeRun of input.nodeRuns) {
		if (!aiNodeGraphNodeIds.has(nodeRun.graph_node_id)) continue;
		const conversationId = nodeRun.conversation_id;
		if (!conversationId) continue;
		const queue = await readConversationQueuedInputs(
			context.db, conversationId, { queue_limit: 100 },
		);
		if (!queue) continue;
		for (const queued of queue.queued_inputs) {
			if (queued.command_type !== "ainode.send_message") continue;
			rows.push({
				input_item_id: queued.item.item_id,
				command_id: queued.command_id,
				flow_run_id: input.flowRunId,
				node_run_id: nodeRun.node_run_id,
				conversation_id: conversationId,
				...(queued.item.text_body ? { text_body: queued.item.text_body } : {}),
				created_at: queued.created_at,
				updated_at: queued.updated_at,
			});
		}
	}
	return rows.sort(
		(left, right) =>
			left.created_at.localeCompare(right.created_at) ||
			left.command_id.localeCompare(right.command_id),
	);
}

export async function buildAINodeInteractionByNodeRunId(
	context: AppServerContext,
	input: {
		graph: GraphDefinition;
		nodeRuns: NodeRunRow[];
		queuedAINodeGuidance: QueuedAINodeGuidance[];
		aiNodeRuntimeByNodeRunId: Map<string, NodeRunAINodeRuntimeDTO>;
	},
): Promise<Map<string, NodeRunAINodeInteractionDTO>> {
	const aiNodeGraphNodeIds = new Set(
		input.graph.nodes
			.filter((node) => node.kind === "AINode")
			.map((node) => node.graph_node_id),
	);
	const waitingAINodeRuns = input.nodeRuns.filter(
		(row) =>
			row.status === "running" &&
			row.result_node_result_id === undefined &&
			aiNodeGraphNodeIds.has(row.graph_node_id),
	);
	if (waitingAINodeRuns.length === 0) return new Map();

	const result = new Map<string, NodeRunAINodeInteractionDTO>();
	for (const nodeRun of waitingAINodeRuns) {
		const runtime = input.aiNodeRuntimeByNodeRunId.get(nodeRun.node_run_id);
		if (!runtime?.conversation_id || !runtime.turn_id) continue;
		const currentTurn = context.db.transaction((tx) =>
			readConversationTurnSync(tx, runtime.turn_id!),
		);
		if (!currentTurn || currentTurn.status !== "completed" ||
			currentTurn.conversation_id !== runtime.conversation_id ||
			currentTurn.node_run_id !== nodeRun.node_run_id) continue;
		const latestAssistantOutput = context.db.transaction((tx) =>
			readConversationLatestAssistantOutputSync(tx, runtime.conversation_id!, runtime.turn_id!),
		);
		const dto = nodeRunAINodeInteractionDTO(nodeRun, {
			sessionId: context.sessionId,
			queuedAINodeGuidanceCount: input.queuedAINodeGuidance.filter(
				(message) => message.node_run_id === nodeRun.node_run_id,
			).length,
			latestAssistantOutput,
			runtime,
		});
		if (dto) result.set(nodeRun.node_run_id, dto);
	}
	return result;
}

export async function getFlowRunPageRoute(
	context: AppServerContext,
	params: FlowRunPageRouteParams,
): Promise<FlowRunPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				flow_run_id: params.flowRunId,
			},
		};
	}

	const body = await readFlowRunPage(context, params.flowRunId);
	if (!body) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				flow_run_id: params.flowRunId,
			},
		};
	}
	return { http_status: 200, body };
}

export function graphVisualizerNodeRunInput(
	row: NodeRunRow,
	ownership:
		| { kind: "ai_node"; runtime?: NodeRunAINodeRuntimeDTO }
		| { kind: "generic_node" },
	needsUserInput = false,
) {
	const runtime = ownership.kind === "ai_node" ? ownership.runtime : undefined;
	return {
		node_run_id: row.node_run_id,
		graph_node_id: row.graph_node_id,
		status: row.status,
		attempt: row.attempt,
		ready_event_seq: row.ready_event_seq,
		selected_edge_id: decisionSelection(row.result_json_body)?.selected_edge_id,
		actor_id: runtime?.actor_id,
		conversation_id:
			ownership.kind === "ai_node"
				? runtime?.conversation_id
				: row.conversation_id,
		turn_id: ownership.kind === "ai_node" ? runtime?.turn_id : row.turn_id,
		has_error: row.error_json !== undefined,
		...(runtime?.occupant_name ? { occupant_name: runtime.occupant_name } : {}),
		...(needsUserInput ? { needs_user_input: true } : {}),
		...(row.started_at ? { started: true } : {}),
	};
}

function graphVisualizerOutputEmissionInput(row: OutputNodeEmissionRow) {
	return {
		output_emission_id: row.output_emission_id,
		graph_node_id: row.graph_node_id,
	};
}

function flowVariableDTOs(
	context: AppServerContext,
	flowRun: FlowRunRow,
	graph: GraphDefinition,
	rows: FlowVariableRow[],
) {
	const rowByName = new Map(rows.map((row) => [row.variable_name, row]));
	const declarationByName = new Map(
		graph.contract.variables.map((declaration) => [
			declaration.name,
			declaration,
		]),
	);
	for (const row of rows) {
		if (!declarationByName.has(row.variable_name)) {
			throw new Error(
				`FlowRun ${flowRun.flow_run_id} has undeclared Variable ${row.variable_name}.`,
			);
		}
	}
	return graph.contract.variables.map((declaration) =>
		flowVariableDTO(
			rowByName.get(declaration.name) ?? {
				flow_run_id: flowRun.flow_run_id,
				graph_version_id: flowRun.graph_version_id,
				variable_name: declaration.name,
				is_set: false,
			},
			declaration,
			context,
		),
	);
}

function decisionSelection(
	value: JsonValue | undefined,
): { selected_edge_id: string } | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	return typeof value.selected_edge_id === "string"
		? { selected_edge_id: value.selected_edge_id }
		: undefined;
}

export async function readFlowRunOperations(
	context: AppServerContext,
	flowRunId: string,
): Promise<FlowRunOperationsDTO> {
	const window = await listFlowRunOperationWindow(context.db, flowRunId, {
		recentLimit: DEFAULT_RECENT_OPERATION_LIMIT,
	});
	const rows = [...window.active_operations, ...window.recent_operations];
	const operationIds = [...new Set(rows.map((row) => row.operation_id))];
	const toolInvocations = await listToolInvocationOperationSummariesSync(
		context.db,
		{
			flow_run_id: flowRunId,
			operation_ids: operationIds,
		},
	);
	const toolByOperationId = new Map(
		toolInvocations.map((row) => [row.operation_id, row]),
	);
	const toDTO = (row: OperationRow) => {
		const tool = toolByOperationId.get(row.operation_id);
		return operationRowToDTO(context, row, {
			compactTarget: tool ? operationCompactTarget(context, tool) : undefined,
			toolId: tool?.tool_id,
		});
	};

	return {
		active_operations: window.active_operations.map(toDTO),
		recent_operations: window.recent_operations.map(toDTO),
		active_search_exhausted: window.active_search_exhausted,
		active_next_before_event_seq: window.active_next_before_event_seq,
		recent_search_exhausted: window.recent_search_exhausted,
		recent_next_before_event_seq: window.recent_next_before_event_seq,
	};
}

async function graphVersionPageDTO(
	context: AppServerContext,
	graphVersion: GraphVersionRow,
): Promise<GraphVersionPageDTO> {
	const graphPayload =
		graphVersion.graph_payload_json as unknown as GraphDefinition;
	const contentHash = hashGraphPayload(graphPayload);
	const forkCaptainOrigin = graphPayload.nodes.some(node => node.kind === "AINode" && node.config.context_mode === "fork_captain")
		? context.db.transaction(tx => forkCaptainCoordinateForGraphSnapshot(tx, graphVersion.graph_version_id))
		: undefined;
	return {
		status: "ok",
		session_id: context.sessionId,
		graph_version_id: graphVersion.graph_version_id,
		graph_id: graphVersion.graph_id,
		revision_ordinal: graphVersion.revision_ordinal,
		name: graphVersion.name,
		execution_profile: graphVersion.execution_profile_json,
		created_at: graphVersion.created_at,
		graph_payload: graphPayload,
		...(forkCaptainOrigin ? { fork_captain_origin: {
			captain_conversation_id: forkCaptainOrigin.parent_conversation_id,
			captain_turn_id: forkCaptainOrigin.through_turn_id,
			through_event_seq: forkCaptainOrigin.through_event_seq,
		} } : {}),
		graph: await buildAppServerGraphCanvasDTO(context, {
			session_id: context.sessionId,
			graph: graphPayload,
			graph_hash: contentHash,
			view: "graph_version",
			graph_version_id: graphVersion.graph_version_id,
			page_refs: buildGraphCanvasGraphNodePageRefs({
				sessionId: context.sessionId,
				graph: graphPayload,
				ownerPage: {
					page_kind: "graph_version",
					element_id: graphVersionElementId(graphVersion.graph_version_id),
					graph_version_id: graphVersion.graph_version_id,
				},
			}),
			include_focus_index: true,
		}),
		actions: [
			{
				action_id: "graph_version.run",
				label: "Run",
				kind: "command",
				disabled: false,
				target_ref: {
					kind: "graph_version",
					session_id: context.sessionId,
					graph_version_id: graphVersion.graph_version_id,
				},
			},
		],
	};
}

function flowRunContinuationDTO(
	context: AppServerContext,
	flowRunId: string,
	graph: GraphDefinition,
): FlowRunContinuationDTO | undefined {
	const source = readFlowRunContinuationSourceSync(context.db, flowRunId);
	if (!source) return undefined;
	const label = (graphNodeId: string) =>
		graph.nodes.find((node) => node.graph_node_id === graphNodeId)?.label ?? graphNodeId;
	const runIndex = context.db.sqlite
		.prepare(`
			SELECT COUNT(*) AS ordinal FROM flow_runs other
			JOIN graph_snapshots other_version ON other_version.graph_snapshot_id=other.graph_snapshot_id
			JOIN flow_runs parent ON parent.flow_run_id=?
			JOIN graph_snapshots parent_version ON parent_version.graph_snapshot_id=parent.graph_snapshot_id
			WHERE other_version.graph_id=parent_version.graph_id AND other.created_at<=parent.created_at
		`)
		.get(source.parent_flow_run_id) as { ordinal: number };
	return {
		flow_run_id: source.parent_flow_run_id,
		run_index: runIndex.ordinal,
		node_run_id: source.node_run_id,
		graph_node_id: source.graph_node_id,
		node_label: label(source.graph_node_id),
		attempt: source.attempt,
		...variablesRestoredFrom(readContinuationRestoredFromSync(context.db, flowRunId)),
		kept: readInheritedNodeRunFactsSync(context.db, flowRunId).map((run) => ({
			node_run_id: run.node_run_id,
			flow_run_id: run.flow_run_id,
			graph_node_id: run.graph_node_id,
			node_label: label(run.graph_node_id),
			attempt: run.attempt,
		})),
	};
}

function variablesRestoredFrom(value: string | undefined): Pick<FlowRunContinuationDTO, "variables_restored_from"> {
	return value === "records" || value === "final_values" || value === "recomputation" ? { variables_restored_from: value } : {};
}
