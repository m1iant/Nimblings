import type { RuntimeRef } from "../../core";
import type { GraphDefinition } from "../../graph";
import type {
	GraphCanvasElementPageKind,
	GraphCanvasPageRefDTO,
	GraphCanvasPageRefsInput,
} from "../../graphCanvas";

const GRAPH_PREVIEW_PREFIX = "graph-preview:";
const GRAPH_VERSION_PREFIX = "graph-version:";
const FLOW_RUN_PREFIX = "flow-run:";

type GraphCanvasNodeOwnerPage =
	| {
			page_kind: Extract<GraphCanvasElementPageKind, "graph_preview">;
			element_id: string;
			graph_preview_id: string;
	  }
	| {
			page_kind: Extract<GraphCanvasElementPageKind, "graph_version">;
			element_id: string;
			graph_version_id: string;
	  }
	| {
			page_kind: Extract<GraphCanvasElementPageKind, "flow_run">;
			element_id: string;
			graph_version_id: string;
	  };

export function buildGraphCanvasGraphNodePageRefs(input: {
	sessionId: string;
	graph: GraphDefinition;
	ownerPage: GraphCanvasNodeOwnerPage;
}): GraphCanvasPageRefsInput {
	const graphNodes: Record<string, GraphCanvasPageRefDTO> = {};
	for (const node of input.graph.nodes) {
		graphNodes[node.graph_node_id] = {
			element_id: input.ownerPage.element_id,
			page_kind: input.ownerPage.page_kind,
			target_ref: graphVisualizerGraphNodeTargetRef(
				input.sessionId,
				input.ownerPage,
				node.graph_node_id,
			),
		};
	}
	return { graph_nodes: graphNodes };
}

export function graphPreviewElementId(graphPreviewId: string): string {
	return `${GRAPH_PREVIEW_PREFIX}${encodeURIComponent(graphPreviewId)}`;
}

export function graphVersionElementId(graphVersionId: string): string {
	return `${GRAPH_VERSION_PREFIX}${graphVersionId}`;
}

export function flowRunElementId(flowRunId: string): string {
	return `${FLOW_RUN_PREFIX}${flowRunId}`;
}

function graphVisualizerGraphNodeTargetRef(
	sessionId: string,
	ownerPage: GraphCanvasNodeOwnerPage,
	graphNodeId: string,
): RuntimeRef {
	if (ownerPage.page_kind === "graph_preview") {
		return {
			kind: "graph_preview_node",
			session_id: sessionId,
			graph_preview_id: ownerPage.graph_preview_id,
			graph_node_id: graphNodeId,
		};
	}
	return {
		kind: "graph_node",
		session_id: sessionId,
		graph_version_id: ownerPage.graph_version_id,
		graph_node_id: graphNodeId,
	};
}
