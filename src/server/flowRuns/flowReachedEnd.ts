import type { JsonValue } from "../../core";
import type { GraphDefinition } from "../../graph";
import { readInheritedNodeRunFactsSync, readOwnNodeRunFactsSync, type SessionDbHandle, type StorageReader } from "../../storage";
import { readableFlowRunOutputContent } from "./flowOutputContent";

/** The EndNode a run ended at and the result the step before it handed over. */
type FlowRunReachedEnd = {
	graph_node_id: string;
	label: string;
	/** The Graph has several EndNodes, so the label names this run's outcome. */
	of_several: boolean;
	result?: { graph_node_id: string; label: string; text: string };
};

type ResultRow = { value_kind: string; text_body: string | null; json_body: string | null };

export function readFlowRunReachedEnd(
	db: StorageReader,
	flowRunId: string,
	graph: Pick<GraphDefinition, "nodes" | "edges">,
): FlowRunReachedEnd | undefined {
	const ends = graph.nodes.filter((node) => node.kind === "EndNode");
	const runs = [...readInheritedNodeRunFactsSync(db, flowRunId), ...readOwnNodeRunFactsSync(db, flowRunId)];
	const end = runs
		.filter((run) => run.flow_run_id === flowRunId && run.status === "succeeded" && ends.some((node) => node.graph_node_id === run.graph_node_id))
		.at(-1);
	const endNode = ends.find((node) => node.graph_node_id === end?.graph_node_id);
	if (!end || !endNode) return undefined;
	// The step that handed the EndNode its result; a DecisionNode that received nothing (it follows an
	// OutputNode, which produces no result of its own) passes back to the step before it.
	const previous = (run: { graph_node_id: string; ready_event_seq: number | null }) => {
		const sources = new Set(graph.edges.filter((edge) => edge.to.graph_node_id === run.graph_node_id).map((edge) => edge.from.graph_node_id));
		return runs
			.filter((item) => sources.has(item.graph_node_id) && item.status === "succeeded" && item.terminal_event_seq !== null &&
				(run.ready_event_seq === null || item.terminal_event_seq <= run.ready_event_seq))
			.sort((a, b) => (a.terminal_event_seq ?? 0) - (b.terminal_event_seq ?? 0))
			.at(-1);
	};
	let before = previous(end);
	let beforeNode = graph.nodes.find((node) => node.graph_node_id === before?.graph_node_id);
	let row = before && beforeNode ? handedResult(db, before.node_run_id, beforeNode.kind) : undefined;
	for (let step = 0; !row && before && beforeNode?.kind === "DecisionNode" && step < 8; step += 1) {
		before = previous(before);
		beforeNode = graph.nodes.find((node) => node.graph_node_id === before?.graph_node_id);
		row = before && beforeNode ? handedResult(db, before.node_run_id, beforeNode.kind) : undefined;
	}
	return {
		graph_node_id: endNode.graph_node_id,
		label: endNode.label?.trim() || "End",
		of_several: ends.length > 1,
		...(row && beforeNode ? {
			result: {
				graph_node_id: beforeNode.graph_node_id,
				label: beforeNode.label?.trim() || beforeNode.graph_node_id,
				text: row.value_kind === "json" ? readableFlowRunOutputContent(row.json_body ?? "null", "json") : readableFlowRunOutputContent(row.text_body ?? ""),
			},
		} : {}),
	};
}

/** What a node hands on: an OutputNode its published source, a DecisionNode the result it received, others their own result. */
function handedResult(db: StorageReader, nodeRunId: string, kind: string): ResultRow | undefined {
	if (kind === "OutputNode") {
		return db.sqlite.prepare(`
			SELECT result.value_kind, result.text_body, result.json_body FROM output_node_emissions emission
			JOIN node_results result ON result.node_result_id=emission.source_node_result_id
			WHERE emission.output_node_run_id=?
		`).get(nodeRunId) as ResultRow | undefined;
	}
	const own = db.sqlite.prepare(`SELECT value_kind, text_body, json_body FROM node_results WHERE node_run_id=?`).get(nodeRunId) as ResultRow | undefined;
	if (kind !== "DecisionNode") return own;
	const record = own?.value_kind === "json" ? (JSON.parse(own.json_body ?? "null") as { handoff_result_id?: JsonValue } | null) : null;
	if (typeof record?.handoff_result_id !== "string") return undefined;
	return db.sqlite.prepare(`SELECT value_kind, text_body, json_body FROM node_results WHERE node_result_id=?`).get(record.handoff_result_id) as ResultRow | undefined;
}
