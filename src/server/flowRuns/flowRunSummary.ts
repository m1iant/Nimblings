import type { GraphDefinition } from "../../graph";
import { projectFlowRunNodeExecutionStates } from "../../graphCanvas";
import {
	listFlowRuns,
	listInputRequestsSync,
	listOutputNodeEmissionsSync,
	readFlowRunAttemptLinksSync,
	readFlowRun,
	isFlowRunTerminalDeliveryExhaustedSync,
	readGraphVersion,
	type NodeResultRow,
} from "../../storage";
import {
	listFlowRunNodeMetadataSync,
	readFlowRunNodeResultsByIdsSync,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { buildAINodeRuntimeByNodeRunId } from "./flowRunAINodeRuntime";
import type {
	FlowRunPageRouteParams,
	FlowRunSummaryDTO,
	FlowRunSummaryRouteResponse,
} from "./flowRunPageContracts";
import { nodeRunSummaryDTO } from "./flowRunPageDtos";
import {
	attemptSummary,
	attemptSymbol,
	blockedAINodesForFlowRun,
	flowRunInputPresentations,
	outputPresentation,
	presentedInputRequests,
} from "./flowRunPresentation";
import {
	groupFlowRunVisitRuns,
	isCurrentFlowRunVisit,
	type FlowRunVisitGroup,
} from "./flowRunVisitGroups";
import { normalizeNodeFailure } from "./nodeFailure";
import { readTeammateNames } from "../settings/teammateNames";
import { flowRunLatestErrorDTO, readFlowRunControlFields } from "./flowRunHeader";
import { buildAINodeInteractionByNodeRunId } from "./graphAndRunPages";

/** The compact path never builds a full page, operation window, graph layout or attempt details. */
export async function readFlowRunSummary(
	context: AppServerContext,
	flowRunId: string,
): Promise<FlowRunSummaryDTO | null> {
	const flowRun = await readFlowRun(context.db, flowRunId);
	if (!flowRun) return null;
	const snapshot = await readGraphVersion(context.db, flowRun.graph_version_id);
	if (!snapshot || snapshot.graph_id !== flowRun.graph_id) return null;
	const graph = snapshot.graph_payload_json as unknown as GraphDefinition;
	const runs = listFlowRunNodeMetadataSync(context.db, flowRunId);
	const groups = groupFlowRunVisitRuns(
		{ flow: flowRun, graph, runs },
		readFlowRunAttemptLinksSync(context.db, flowRunId),
	);
	const current = groups.filter((group) =>
		isCurrentFlowRunVisit(flowRun.status, group.status),
	);
	const selectedRunIds = new Set(
		current.map((group) => group.last_run.node_run_id),
	);
	const inputNodeIds = new Set(
		graph.nodes
			.filter((node) => node.kind === "InputNode")
			.map((node) => node.graph_node_id),
	);
	const requests = (await listInputRequestsSync(context.db, flowRunId)).filter(
		(request) =>
			request.graph_node_id && inputNodeIds.has(request.graph_node_id),
	);
	const latestSettled = requests
		.filter((request) => request.status !== "pending")
		.at(-1);
	const selectedRequestIds = new Set(
		requests
			.filter(
				(request) =>
					request.status === "pending" ||
					request === latestSettled ||
					(request.node_run_id && selectedRunIds.has(request.node_run_id)),
			)
			.map((request) => request.input_request_id),
	);
	const inputs = await flowRunInputPresentations(
		context,
		flowRunId,
		selectedRequestIds,
	);
	const cardInputs = inputs.filter(
		(request) =>
			request.status === "pending" ||
			request.input_request_id === latestSettled?.input_request_id,
	);
	const outputs = await listOutputNodeEmissionsSync(context.db, flowRunId);
	const blocked = await blockedAINodesForFlowRun(context, flowRunId, cardInputs);
	const results = readFlowRunNodeResultsByIdsSync(context.db, flowRunId, [
		...current.flatMap((group) => group.last_run.result_node_result_id ?? []),
		...outputs.map((output) => output.source_node_result_id),
	]);
	const resultById = new Map(
		results.map((result) => [result.node_result_id, result]),
	);
	const waitingRuns = current
		.map((group) => group.last_run)
		.filter((run) => run.status === "running" && !run.result_node_result_id);
	const runtimes = await buildAINodeRuntimeByNodeRunId(context.db, {
		graph,
		nodeRuns: waitingRuns,
		teammateNames: await readTeammateNames(context),
	});
	const interactions = await buildAINodeInteractionByNodeRunId(context, {
		graph,
		nodeRuns: waitingRuns,
		queuedAINodeGuidance: [],
		aiNodeRuntimeByNodeRunId: runtimes,
	});
	const states = projectFlowRunNodeExecutionStates({
		graph,
		flow_status: flowRun.status,
		node_runs: runs,
	});
	function selectedResult(group: FlowRunVisitGroup): NodeResultRow | undefined {
		const last = group.last_run;
		if (!last.result_node_result_id) return undefined;
		let result = resultById.get(last.result_node_result_id);
		if (!result) {
			result = readFlowRunNodeResultsByIdsSync(context.db, flowRunId, [
				last.result_node_result_id,
			])[0];
			if (result) resultById.set(result.node_result_id, result);
		}
		return result?.node_run_id === last.node_run_id &&
			result.graph_node_id === last.graph_node_id &&
			result.attempt === last.attempt
			? result
			: undefined;
	}
	function compactVisit(group: FlowRunVisitGroup) {
		const last = group.last_run;
		const result = selectedResult(group);
		const summary = nodeRunSummaryDTO(
			{ ...last, result_json_body: result?.json_body },
			{
				executionState: states.by_node_run_id.get(last.node_run_id) ?? "ran",
				aiNodeInteractionByNodeRunId: interactions,
			},
		);
		return {
			visit_id: group.visit_id,
			label: group.label,
			summary: attemptSummary(
				graph,
				summary,
				result,
				inputs,
				normalizeNodeFailure(last.error_json),
				outputs,
			),
			symbol: attemptSymbol(last.status, summary.execution_state, Boolean(last.started_at)),
		};
	}
	let latestResult: FlowRunSummaryDTO["latest_ai_node_result"];
	for (const group of groups.slice().reverse()) {
		if (group.node_kind !== "AINode" || group.status !== "succeeded") continue;
		const projected = compactVisit(group);
		if (!projected.summary) continue;
		latestResult = { label: projected.label, summary: projected.summary };
		break;
	}
	const siblings = (await listFlowRuns(context.db)).filter(
		(run) => run.graph_id === snapshot.graph_id,
	);
	const controlFields = readFlowRunControlFields(context, flowRunId, graph);
	if (!controlFields) return null;
	return {
		status: "ok",
		kind: "flow_run_summary",
		...controlFields,
		latest_error: flowRunLatestErrorDTO(flowRun, runs, context),
		...(isFlowRunTerminalDeliveryExhaustedSync(context.db, flowRun.flow_run_id) ? { captain_notice_delivery_exhausted: true as const } : {}),
		presentation: {
			graph_name: snapshot.name,
			graph_revision_no: snapshot.revision_ordinal,
			run_index: siblings.findIndex((run) => run.flow_run_id === flowRunId) + 1,
			input_requests: presentedInputRequests(cardInputs),
			...(blocked.length > 0 ? { blocked_ai_nodes: blocked } : {}),
			outputs: outputs.map((output) =>
				outputPresentation(context, output, graph, results),
			),
		},
		current_work: current.map(compactVisit),
		latest_ai_node_result: latestResult,
	};
}

export async function getFlowRunSummaryRoute(
	context: AppServerContext,
	params: FlowRunPageRouteParams,
): Promise<FlowRunSummaryRouteResponse> {
	const body =
		params.sessionId === context.sessionId
			? await readFlowRunSummary(context, params.flowRunId)
			: null;
	return body
		? { http_status: 200, body }
		: {
				http_status: 404,
				body: {
					status: "not_found",
					session_id: params.sessionId,
					flow_run_id: params.flowRunId,
				},
			};
}
