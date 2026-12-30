/**
 * What a node receives from the nodes before it: the latest result on each
 * active incoming edge (a parallel branch's first step only its share of the
 * fork's result, a join only this round's branch results), what a Decision
 * handed on, and a join's view of every branch's status.
 */
import type { JsonValue } from "../../../core";
import {
	branchShare,
	type GraphNode,
	type GraphDefinition,
	type IncomingResult,
	type IncomingResultValue,
	graphExecutionPlan,
	sharesFromValue,
} from "../../../graph";
import {
	resultArtifactId,
	readExplicitAttemptLinkSync,
	type SessionDbHandle,
	type StorageReader,
} from "../../../storage";
import type { TypeScriptInputValue } from "../../../typescriptExecution";
import { incomingResultPlainValue, incomingResultReadableText } from "./aiNodeIncoming";
import { readNodeRuns, readJoinBranchOutcomes, selectedTopology } from "../flowFrontier";

/** The execution predecessor's result as a plain value for `ctx.handoff`. */
export function incomingHandoffValue(incoming: readonly IncomingResult[]): JsonValue | undefined {
	const last = incoming.at(-1);
	return last ? incomingResultPlainValue(last.value) : undefined;
}

export function readIncomingResults(
	db: StorageReader,
	flowRunId: string,
	graph: GraphDefinition,
	node: GraphNode,
	cutoff?: number,
): IncomingResult[] {
	const values: IncomingResult[] = [];
	const allRuns = readNodeRuns(db, flowRunId);
	// A continued Run reads a predecessor's result from an inherited attempt
	// when it has no attempt of its own yet.
	const inheritedRunIds = JSON.stringify(allRuns.filter((run) => run.flow_run_id !== flowRunId).map((run) => run.node_run_id));
	const runs = allRuns.filter(run => cutoff === undefined || (run.ready_event_seq !== null && run.ready_event_seq <= cutoff));
	const visibleRuns = cutoff === undefined ? runs : runs.map(run => run.terminal_event_seq !== null && run.terminal_event_seq <= cutoff ? run : {...run, value_kind: null, json_body: null});
	const topology = selectedTopology(graph, visibleRuns);
	const sections = graphExecutionPlan(graph).sections;
	// A join reads each branch's result from the fork's latest round only.
	const joinSection = sections.byJoin.get(node.graph_node_id);
	const roundStart = joinSection
		? visibleRuns.filter((run) => run.graph_node_id === joinSection.forkId && run.status === "succeeded")
			.reduce((latest, run) => Math.max(latest, run.terminal_event_seq ?? 0), 0)
		: 0;
	// Guard repairs and recovery attempts still consume this visit's original inputs.
	// Only a completed visit outside the active retry lineage advances the input boundary.
	const nodeRuns = visibleRuns.filter(run => run.graph_node_id === node.graph_node_id);
	const current = nodeRuns.reduce<(typeof nodeRuns)[number] | undefined>((latest, run) =>
		!latest || run.attempt > latest.attempt ? run : latest, undefined);
	const retryLineage = new Set<string>();
	if (current && (current.terminal_event_seq === null || (cutoff !== undefined && current.terminal_event_seq > cutoff))) {
		let id: string | undefined = current.node_run_id;
		while (id) {
			if (retryLineage.has(id)) throw new Error(`attempt_lineage_cycle: ${current.node_run_id}`);
			retryLineage.add(id);
			id = readExplicitAttemptLinkSync(db, id)?.previous_node_run_id;
		}
	}
	const previousVisitStart = nodeRuns.filter(run => !retryLineage.has(run.node_run_id) && run.terminal_event_seq !== null && (cutoff === undefined || run.terminal_event_seq <= cutoff))
		.reduce((latest, run) => Math.max(latest, run.ready_event_seq ?? 0), 0);
	const inputBoundary = joinSection ? roundStart : previousVisitStart;
	for (const edge of topology.activeEdges.filter(
		(item) =>
			item.to.graph_node_id === node.graph_node_id,
	)) {
		const row = db.sqlite
			.prepare(`
				SELECT result.node_result_id, result.value_kind, result.text_body,
				  result.json_body, published.event_seq AS published_event_seq
				FROM node_runs run JOIN node_results result
				  ON result.node_run_id=run.node_run_id
				JOIN events published ON published.event_type='node_result.published'
				  AND published.subject_id=result.node_result_id
				WHERE (run.flow_run_id=? OR run.node_run_id IN (SELECT value FROM json_each(?)))
				  AND run.graph_node_id=? AND run.status='succeeded'
				  AND (? IS NULL OR published.event_seq<=?)
				ORDER BY run.attempt DESC LIMIT 1
			`)
			.get(flowRunId, inheritedRunIds, edge.from.graph_node_id, cutoff ?? null, cutoff ?? null) as (IncomingResultRow & { published_event_seq: number }) | undefined;
		if (!row) continue;
		if (row.published_event_seq <= inputBoundary) continue;
		let result: IncomingResultRow = row;
		const sourceNode = graph.nodes.find((item) => item.graph_node_id === edge.from.graph_node_id);
		let sourceNodeKind: GraphNode["kind"] = sourceNode?.kind ?? "TypeScriptNode";
		let sourceIsSubgraphExit = sourceNode?.subgraph_boundary?.role === "exit";
		if (sourceNodeKind === "DecisionNode") {
			// A Decision hands the result it received to the chosen branch; its own choice stays in its record.
			const passed = decisionHandoffResult(db, result);
			if (!passed) continue;
			result = passed.result;
			sourceNodeKind = passed.kind;
			sourceIsSubgraphExit = passed.isSubgraphExit;
		}
		let value: IncomingResultValue =
			result.value_kind === "text"
				? { kind: "text", text: result.text_body ?? "" }
				: result.value_kind === "json"
					? {
							kind: "json",
							value: JSON.parse(result.json_body ?? "null") as JsonValue,
						}
					: {
							kind: "artifact",
							artifact_id: resultArtifactId(db, result.node_result_id),
						};
		// A branch's first step receives only its own share of the fork's result.
		const branch = sections.byFork.get(edge.from.graph_node_id)?.branches.find((candidate) => candidate.entryEdgeId === edge.edge_id);
		if (branch && value.kind === "json") {
			const share = branchShare(sharesFromValue(value.value), branch);
			if (share === undefined) continue;
			value = typeof share === "string" ? { kind: "text", text: share } : { kind: "json", value: share };
		}
		values.push({
			sourceNodeId: edge.from.graph_node_id,
			sourceNodeKind,
			...(sourceIsSubgraphExit ? { sourceIsSubgraphExit: true } : {}),
			edgeId: edge.edge_id,
			inputName: edge.input_name ?? edge.from.graph_node_id,
			nodeResultId: result.node_result_id,
			value,
			resultText: incomingResultReadableText(value),
		});
	}
	return values;
}

type IncomingResultRow = {
	node_result_id: string;
	value_kind: "text" | "json" | "artifact";
	text_body: string | null;
	json_body: string | null;
};

/** The result a Decision passed on, with the kind of the node that produced it; undefined when it received none. */
function decisionHandoffResult(
	db: StorageReader,
	decision: IncomingResultRow,
): { result: IncomingResultRow; kind: GraphNode["kind"]; isSubgraphExit: boolean } | undefined {
	const record = decision.value_kind === "json" ? (JSON.parse(decision.json_body ?? "null") as { handoff_result_id?: unknown } | null) : null;
	if (typeof record?.handoff_result_id !== "string") return undefined;
	const row = db.sqlite.prepare(`
		SELECT result.node_result_id, result.value_kind, result.text_body, result.json_body, node.graph_node_id, snapshot.graph_json
		FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
		WHERE result.node_result_id=?
	`).get(record.handoff_result_id) as (IncomingResultRow & { graph_node_id: string; graph_json: string }) | undefined;
	if (!row) return undefined;
	const producer = (JSON.parse(row.graph_json) as { graph?: { nodes?: Array<{ graph_node_id: string; kind: GraphNode["kind"]; subgraph_boundary?: { role?: string } }> } }).graph?.nodes
		?.find((node) => node.graph_node_id === row.graph_node_id);
	return {
		result: { node_result_id: row.node_result_id, value_kind: row.value_kind, text_body: row.text_body, json_body: row.json_body },
		kind: producer?.kind ?? "TypeScriptNode",
		isSubgraphExit: producer?.subgraph_boundary?.role === "exit",
	};
}

/**
 * A join's ctx.inputs: each branch under its name with `status` "succeeded",
 * "failed" (with the failed node and its error) or "skipped" (no share this
 * round). A branch result from an earlier round is not offered.
 */
export function withBranchOutcomes(
	input: { db: StorageReader; flowRunId: string; graph: GraphDefinition; node: GraphNode },
	inputs: Record<string, TypeScriptInputValue>,
): Record<string, TypeScriptInputValue> {
	const round = readJoinBranchOutcomes(input.db, input.flowRunId, input.graph, input.node.graph_node_id);
	if (!round) return inputs;
	const result = { ...inputs };
	for (const branch of round.section.branches) {
		const outcome = round.outcomes.get(branch.name);
		const handed = result[branch.name];
		if (outcome?.status === "succeeded" && handed) {
			result[branch.name] = { ...handed, status: "succeeded" };
		} else if (outcome?.status === "failed") {
			result[branch.name] = {
				sourceNodeId: outcome.graph_node_id,
				text: "",
				value: null,
				status: "failed",
				error: { graph_node_id: outcome.graph_node_id, message: nodeRunErrorMessage(input.db, outcome.node_run_id) },
			};
		} else {
			result[branch.name] = { sourceNodeId: branch.entryNodeId, text: "", value: null, status: "skipped" };
		}
	}
	return result;
}

function nodeRunErrorMessage(db: StorageReader, nodeRunId: string): string {
	const row = db.sqlite.prepare("SELECT status, error_json FROM node_runs WHERE node_run_id=?").get(nodeRunId) as
		| { status: string; error_json: string | null }
		| undefined;
	if (!row?.error_json) return `The node ended ${row?.status ?? "without a result"}.`;
	const error = JSON.parse(row.error_json) as unknown;
	const found = findErrorMessage(error);
	return found ?? JSON.stringify(error);
}

/** The first `message` in an error value (a TypeScript diagnostics list, a tool error, a Guard rejection). */
function findErrorMessage(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findErrorMessage(item);
			if (found) return found;
		}
		return undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.message === "string" && record.message.length > 0) return record.message;
	for (const nested of Object.values(record)) {
		const found = findErrorMessage(nested);
		if (found) return found;
	}
	return undefined;
}
