import type { RuntimeRef } from "../../core";
import type { GraphCanvasSelectionInput } from "../../graphCanvas";

export type GraphGuardSelection = {
	kind: "guard";
	id: string;
	nodeId: string;
	port: "in" | "out";
};

export type GraphSelection =
	| { kind: "node"; id: string }
	| { kind: "edge"; id: string }
	| GraphGuardSelection
	| { kind: "variable"; id: string }
	| { kind: "target"; id: string; targetRef: RuntimeRef };

export function graphVisualizerSelection(
	selection: GraphSelection | null | undefined,
): GraphCanvasSelectionInput | undefined {
	if (!selection) return undefined;
	if (selection.kind === "node") return { graph_node_id: selection.id };
	if (selection.kind === "edge") return { edge_id: selection.id };
	if (selection.kind === "guard") {
		return { graph_node_id: selection.nodeId };
	}
	if (selection.kind === "variable") {
		return { variable_name: selection.id };
	}
	return { target_ref: selection.targetRef };
}

/** The sidebar Watch list follows the exact node/variable selected on the canvas. */
export function graphVariableNamesForSelection(
	variables: readonly {
		name: string;
		reader_graph_node_ids: readonly string[];
		writer_graph_node_ids: readonly string[];
	}[],
	selection: GraphSelection | null,
): string[] | undefined {
	if (!selection) return undefined;
	if (selection.kind === "variable") return [selection.id];
	const nodeId = selection.kind === "node" ? selection.id
		: selection.kind === "guard" ? selection.nodeId : undefined;
	if (!nodeId) return undefined;
	return variables
		.filter((variable) => variable.reader_graph_node_ids.includes(nodeId) || variable.writer_graph_node_ids.includes(nodeId))
		.map((variable) => variable.name);
}
