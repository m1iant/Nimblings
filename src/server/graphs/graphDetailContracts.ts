import type { GraphVariableType } from "../../graph";
import type { ReadRouteResponse, TextPreviewDTO } from "../http/routeSharedContracts";

export type GraphVariableDeclarationDetailDTO = {
	/** The owning immutable GraphSnapshot id. */
	graph_version_id: string;
	revision_ordinal: number;
	type: GraphVariableType;
	description?: string;
	has_initial: boolean;
	initial_value_kind?: string;
	initial_value_preview?: TextPreviewDTO;
	created_at: string;
};

export type GraphVariableValueDetailDTO = {
	flow_run_id: string;
	graph_version_id: string;
	flow_status: string;
	flow_active: boolean;
	is_set: boolean;
	value_kind?: string;
	value_preview?: TextPreviewDTO;
	/** Exact recorded FlowRun value, served by the AppServer content route. */
	value_content_url?: string;
};

export type GraphVariableDetailDTO = {
	status: "ok";
	session_id: string;
	graph_id: string;
	graph_name: string;
	variable_name: string;
	declaration: GraphVariableDeclarationDetailDTO;
	selected_flow_run_id?: string;
	current_value?: GraphVariableValueDetailDTO;
	flow_values: GraphVariableValueDetailDTO[];
	flow_values_truncated: boolean;
};

export type GraphVariableDetailNotFoundDTO = {
	status: "not_found";
	session_id: string;
	graph_id: string;
	variable_name: string;
	flow_run_id?: string;
};

export type GraphVariableDetailReadDTO =
	| GraphVariableDetailDTO
	| GraphVariableDetailNotFoundDTO;

export type GraphVariableDetailRouteParams = {
	sessionId: string;
	graphId: string;
	variableName: string;
	flowRunId?: string;
};

export type GraphVariableDetailRouteResponse = ReadRouteResponse<
	GraphVariableDetailReadDTO,
	200 | 404
>;

export type TypeScriptSourceCoordinateDTO =
	| { kind: "graph_preview"; graph_preview_id: string }
	| { kind: "graph_version"; graph_version_id: string };

export type TypeScriptSourceDetailDTO = {
	status: "ok";
	session_id: string;
	graph_id: string;
	graph_node_id: string;
	node_label: string;
	source_coordinate: TypeScriptSourceCoordinateDTO;
	language: "typescript";
	source: TextPreviewDTO;
	line_count: number;
	entrypoint?: string;
	reads_variables: string[];
	writes_variables: string[];
};

export type TypeScriptSourceDetailNotFoundDTO = {
	status: "not_found";
	session_id: string;
	graph_node_id: string;
	graph_preview_id?: string;
	graph_version_id?: string;
};

export type TypeScriptSourceDetailReadDTO =
	| TypeScriptSourceDetailDTO
	| TypeScriptSourceDetailNotFoundDTO;

export type TypeScriptSourceDetailRouteParams = {
	sessionId: string;
	graphNodeId: string;
	graphPreviewId?: string;
	graphVersionId?: string;
};

export type TypeScriptSourceDetailRouteResponse = ReadRouteResponse<
	TypeScriptSourceDetailReadDTO,
	200 | 404
>;
