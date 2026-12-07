import { variableContentUrl } from "../readModel/contentUrls";
import type {
	DraftGraph,
	GraphDefinition,
	GraphVariableDecl,
	TypeScriptNode,
} from "../../graph";
import {
	type GraphVariableCurrentValueRow,
	listGraphVariableCurrentValues,
	listFlowRunVariables,
	readFlowRun,
	readGraphSync,
	readGraphVersion,
} from "../../storage";
import { getGraphPreviewStore } from "../readModel/sharedReadHelpers";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	GraphVariableDeclarationDetailDTO,
	GraphVariableDetailDTO,
	GraphVariableDetailRouteParams,
	GraphVariableDetailRouteResponse,
	GraphVariableValueDetailDTO,
	TypeScriptSourceDetailDTO,
	TypeScriptSourceDetailRouteParams,
	TypeScriptSourceDetailRouteResponse,
} from "./graphDetailContracts";
import { textPreviewDTO } from "../readModel/textPreview";
import { publicFlowRunVariableText } from "../flowRuns/flowRunPageDtos";

const VARIABLE_FLOW_VALUE_LIMIT = 100;
const VARIABLE_VALUE_PREVIEW_LIMIT = 12_000;
const TYPESCRIPT_SOURCE_LIMIT = 100_000;

export async function readGraphVariableDetail(
	context: AppServerContext,
	input: { graphId: string; variableName: string; flowRunId?: string },
): Promise<GraphVariableDetailDTO | null> {
	const graph = await readGraphSync(context.db, input.graphId);
	if (!graph || graph.session_id !== context.sessionId) return null;
	let selectedFlowRun: Awaited<ReturnType<typeof readFlowRun>> = null;
	if (input.flowRunId) {
		selectedFlowRun = await readFlowRun(context.db, input.flowRunId);
		if (!selectedFlowRun || selectedFlowRun.graph_id !== input.graphId) return null;
	}
	const graphVersionId = selectedFlowRun?.graph_version_id ?? graph.selected_snapshot_id;
	const version = await readGraphVersion(context.db, graphVersionId);
	if (!version || version.graph_id !== input.graphId) return null;
	const declaration = (
		version.graph_payload_json as unknown as GraphDefinition
	).contract.variables.find((variable) => variable.name === input.variableName);
	if (!declaration) return null;

	const [currentRows, selectedFlowRunVariables] = await Promise.all([
			listGraphVariableCurrentValues(context.db, {
				graph_id: input.graphId,
				variable_name: input.variableName,
				limit: VARIABLE_FLOW_VALUE_LIMIT + 1,
			}),
			input.flowRunId
				? listFlowRunVariables(context.db, input.flowRunId)
				: Promise.resolve([]),
		]);
	const selectedFlowRunVariable = selectedFlowRunVariables.find(
		(variable) => variable.variable_name === input.variableName,
	);
	if (selectedFlowRunVariable && selectedFlowRun) {
		const selectedRowIndex = currentRows.findIndex(
			(row) => row.flow_run_id === selectedFlowRunVariable.flow_run_id,
		);
		const [selectedRow] =
			selectedRowIndex >= 0 ? currentRows.splice(selectedRowIndex, 1) : [];
		currentRows.unshift(
			selectedRow ?? {
				...selectedFlowRunVariable,
				flow_status: selectedFlowRun.status,
				flow_active: selectedFlowRun.active,
				flow_created_at: selectedFlowRun.created_at,
			},
		);
	}
	const visibleCurrentRows = currentRows.slice(0, VARIABLE_FLOW_VALUE_LIMIT);
	const flowRunValues = visibleCurrentRows.map(row => variableCurrentValueDTO(row, context));
	const currentValue = input.flowRunId
		? flowRunValues.find((value) => value.flow_run_id === input.flowRunId)
		: flowRunValues[0];
	return {
		status: "ok",
		session_id: context.sessionId,
		graph_id: input.graphId,
		graph_name: version.name,
		variable_name: input.variableName,
		declaration: variableDeclarationDTO(version, declaration),
		selected_flow_run_id: input.flowRunId,
		current_value: currentValue,
		flow_values: flowRunValues,
		flow_values_truncated: currentRows.length > VARIABLE_FLOW_VALUE_LIMIT,
	};
}

export async function getGraphVariableDetailRoute(
	context: AppServerContext,
	params: GraphVariableDetailRouteParams,
): Promise<GraphVariableDetailRouteResponse> {
	if (params.sessionId !== context.sessionId)
		return graphVariableNotFound(params);
	const body = await readGraphVariableDetail(context, {
		graphId: params.graphId,
		variableName: params.variableName,
		flowRunId: params.flowRunId,
	});
	if (!body) return graphVariableNotFound(params);
	return { http_status: 200, body };
}

function graphVariableNotFound(
	params: GraphVariableDetailRouteParams,
): GraphVariableDetailRouteResponse {
	return {
		http_status: 404,
		body: {
			status: "not_found",
			session_id: params.sessionId,
			graph_id: params.graphId,
			variable_name: params.variableName,
			flow_run_id: params.flowRunId,
		},
	};
}

function variableDeclarationDTO(
	version: NonNullable<Awaited<ReturnType<typeof readGraphVersion>>>,
	variable: GraphVariableDecl,
): GraphVariableDeclarationDetailDTO {
	return {
		graph_version_id: version.graph_version_id,
		revision_ordinal: version.revision_ordinal,
		type: variable.type,
		description: variable.description,
		has_initial: variable.initial !== undefined,
		initial_value_kind:
			variable.initial === undefined
				? undefined
				: jsonValueKind(variable.initial),
		initial_value_preview: jsonPreview(variable.initial),
		created_at: version.created_at,
	};
}

function variableCurrentValueDTO(
	row: GraphVariableCurrentValueRow,
	context: AppServerContext,
): GraphVariableValueDetailDTO {
	return {
		flow_run_id: row.flow_run_id,
		graph_version_id: row.graph_version_id,
		flow_status: row.flow_status,
		flow_active: row.flow_active,
		is_set: row.is_set,
		value_kind: row.is_set ? jsonValueKind(row.value_json) : undefined,
		value_preview: row.is_set && row.value_json !== undefined
			? textPreviewDTO(publicFlowRunVariableText(row.value_json), VARIABLE_VALUE_PREVIEW_LIMIT)
			: undefined,
		value_content_url: row.is_set && row.value_json !== undefined
			? variableContentUrl(context.sessionId, row.flow_run_id, row.variable_name)
			: undefined,
	};
}

function jsonPreview(value: unknown) {
	if (value === undefined) return undefined;
	return textPreviewDTO(
		JSON.stringify(value) ?? "null",
		VARIABLE_VALUE_PREVIEW_LIMIT,
	);
}

function jsonValueKind(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

export async function readTypeScriptSourceDetail(
	context: AppServerContext,
	input:
		| { graphNodeId: string; graphPreviewId: string }
		| { graphNodeId: string; graphVersionId: string },
): Promise<TypeScriptSourceDetailDTO | null> {
	if ("graphPreviewId" in input) {
		const preview = await getGraphPreviewStore(context).read(
			input.graphPreviewId,
		);
		if (!preview || preview.session_id !== context.sessionId) return null;
		return typeScriptSourceDetailDTO(
			context,
			preview.graph_id,
			preview.draft_graph,
			input.graphNodeId,
			{ kind: "graph_preview", graph_preview_id: input.graphPreviewId },
		);
	}
	const version = await readGraphVersion(context.db, input.graphVersionId);
	if (!version) return null;
	return typeScriptSourceDetailDTO(
		context,
		version.graph_id,
		version.graph_payload_json as unknown as GraphDefinition,
		input.graphNodeId,
		{ kind: "graph_version", graph_version_id: input.graphVersionId },
	);
}

export async function getTypeScriptSourceDetailRoute(
	context: AppServerContext,
	params: TypeScriptSourceDetailRouteParams,
): Promise<TypeScriptSourceDetailRouteResponse> {
	if (
		params.sessionId !== context.sessionId ||
		Boolean(params.graphPreviewId) === Boolean(params.graphVersionId)
	) {
		return typeScriptSourceNotFound(params);
	}
	const body = params.graphPreviewId
		? await readTypeScriptSourceDetail(context, {
				graphNodeId: params.graphNodeId,
				graphPreviewId: params.graphPreviewId,
			})
		: await readTypeScriptSourceDetail(context, {
				graphNodeId: params.graphNodeId,
				graphVersionId: params.graphVersionId as string,
			});
	if (!body) return typeScriptSourceNotFound(params);
	return { http_status: 200, body };
}

function typeScriptSourceNotFound(
	params: TypeScriptSourceDetailRouteParams,
): TypeScriptSourceDetailRouteResponse {
	return {
		http_status: 404,
		body: {
			status: "not_found",
			session_id: params.sessionId,
			graph_node_id: params.graphNodeId,
			graph_preview_id: params.graphPreviewId,
			graph_version_id: params.graphVersionId,
		},
	};
}

function typeScriptSourceDetailDTO(
	context: AppServerContext,
	graphId: string,
	graph: DraftGraph | GraphDefinition,
	graphNodeId: string,
	coordinate: TypeScriptSourceDetailDTO["source_coordinate"],
): TypeScriptSourceDetailDTO | null {
	const node = graph.nodes.find(
		(candidate): candidate is TypeScriptNode =>
			candidate.graph_node_id === graphNodeId &&
			candidate.kind === "TypeScriptNode",
	);
	const source = node?.config.code;
	if (!node || source === undefined) return null;
	return {
		status: "ok",
		session_id: context.sessionId,
		graph_id: graphId,
		graph_node_id: node.graph_node_id,
		node_label: node.label ?? node.graph_node_id,
		source_coordinate: coordinate,
		language: "typescript",
		source: textPreviewDTO(source, TYPESCRIPT_SOURCE_LIMIT),
		line_count: source.length === 0 ? 0 : source.split(/\r\n|\r|\n/).length,
		entrypoint: node.config.entrypoint,
		reads_variables: node.config.reads_variables ?? [],
		writes_variables: node.config.writes_variables ?? [],
	};
}
