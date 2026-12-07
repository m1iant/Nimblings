import {
	parseGraphSnapshot,
} from "../graphs/graphSnapshotCodec";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	readInheritedNodeRunFactsSync,
	readOwnNodeRunFactsSync,
} from "./flowContinuationSource";
import {
	readExplicitAttemptLinkSync,
} from "./flowAttemptLinks";
import type {
	JsonObject,
} from "../../core";
import {
	branchShare,
	forkShares,
	type GraphEdge,
	type GraphDefinition,
	joinsRanThisRound,
	type ParallelSectionIndex,
	graphExecutionPlan,
} from "../../graph";

export function assertSuccessClosureInTx(
	tx: StorageReader,
	flowRunId: string,
): void {
	const snapshot = tx.sqlite
		.prepare(`
			SELECT snapshot.graph_json
			FROM flow_runs flow JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE flow.flow_run_id=?
		`)
		.get(flowRunId) as
		| { graph_json: string }
		| undefined;
	if (!snapshot) throw new Error(`flow_run_not_found: ${flowRunId}`);
	const graph = parseStoredGraph(snapshot);
	// A continued Run's inherited attempts were checked when their own Run ran;
	// here they are only the history its own attempts build on.
	const ownRuns: SuccessNodeRun[] = readOwnNodeRunFactsSync(tx, flowRunId);
	const runs: SuccessNodeRun[] = [...readInheritedNodeRunFactsSync(tx, flowRunId), ...ownRuns];
	const latestByNode = latestSuccessRunsByNode(runs);
	// A parallel branch may fail or stop part way: its join reads that, and the run goes on.
	const sections = graphExecutionPlan(graph).sections;
	const inBranch = (nodeId: string) => sections.byBranchNode.has(nodeId);
	if ([...latestByNode.values()].some((run) => run.status !== "succeeded" && !inBranch(run.graph_node_id))) {
		throw new Error(`flow_success_descendant_contradiction: ${flowRunId}`);
	}
	assertHistoricalAttemptsLegal(tx, graph, sections, runs, ownRuns, flowRunId);
	const topology = selectedSuccessTopology(graph, sections, runs);
	if (!joinsRanThisRound(sections, topology.reachable, latestByNode)) {
		throw new Error(`flow_success_join_not_run: ${flowRunId}`);
	}
	for (const nodeId of topology.reachable) {
		if (inBranch(nodeId)) continue;
		const run = latestByNode.get(nodeId);
		if (run?.status !== "succeeded" || run.terminal_event_seq === null) {
			throw new Error(
				`flow_success_closure_incomplete: ${flowRunId}/${nodeId}`,
			);
		}
	}
	for (const edge of topology.activeEdges) {
		if (inBranch(edge.from.graph_node_id) || inBranch(edge.to.graph_node_id)) continue;
		const source = latestByNode.get(edge.from.graph_node_id);
		const target = latestByNode.get(edge.to.graph_node_id);
		if (
			source?.terminal_event_seq === null ||
			target?.terminal_event_seq === null ||
			source?.terminal_event_seq === undefined ||
			target?.terminal_event_seq === undefined ||
			target.terminal_event_seq <= source.terminal_event_seq
		) {
			throw new Error(
				`flow_success_active_edge_unconsumed: ${flowRunId}/${edge.edge_id}`,
			);
		}
	}
}

type SuccessNodeRun = {
	node_run_id: string;
	graph_node_id: string;
	attempt: number;
	status: string;
	ready_event_seq: number | null;
	terminal_event_seq: number | null;
	value_kind: string | null;
	json_body: string | null;
};

function assertHistoricalAttemptsLegal(
	tx: StorageReader,
	graph: GraphDefinition,
	sections: ParallelSectionIndex,
	runs: readonly SuccessNodeRun[],
	ownRuns: readonly SuccessNodeRun[],
	flowRunId: string,
): void {
	for (const run of ownRuns) {
		if (
			run.ready_event_seq === null ||
			run.terminal_event_seq === null ||
			run.terminal_event_seq <= run.ready_event_seq
		) {
			throw new Error(
				`flow_success_attempt_event_contradiction: ${flowRunId}/${run.node_run_id}`,
			);
		}
		const readyEventSeq = run.ready_event_seq;
		const priorRuns = runs.filter(
			(candidate) =>
				candidate.terminal_event_seq !== null &&
				candidate.terminal_event_seq < readyEventSeq,
		);
		const topology = selectedSuccessTopology(graph, sections, priorRuns);
		if (!topology.reachable.has(run.graph_node_id)) {
			throw new Error(
				`flow_success_inactive_descendant: ${flowRunId}/${run.graph_node_id}/${run.attempt}`,
			);
		}
		const priorByNode = latestSuccessRunsByNode(priorRuns);
		// A join starts once per round of its fork, when every started branch has
		// finished or failed (the scheduler's rule); a failed branch hands it nothing.
		const joinSection = sections.byJoin.get(run.graph_node_id);
		if (joinSection) {
			const fork = priorByNode.get(joinSection.forkId);
			const previousJoin = priorByNode.get(run.graph_node_id);
			if (fork?.status !== "succeeded" || fork.terminal_event_seq === null) {
				throw new Error(`flow_success_attempt_dependency_missing: ${flowRunId}/${run.graph_node_id}/${run.attempt}`);
			}
			if ((previousJoin ? previousJoin.attempt + 1 : 1) !== run.attempt) {
				throw new Error(`flow_success_attempt_gap: ${flowRunId}/${run.graph_node_id}/${run.attempt}`);
			}
			if (
				previousJoin &&
				readExplicitAttemptLinkSync(tx, run.node_run_id)?.previous_node_run_id !== previousJoin.node_run_id &&
				!hasSelectedGuardRepairBeforeAttempt(tx, previousJoin, run) &&
				(previousJoin.terminal_event_seq === null || fork.terminal_event_seq <= previousJoin.terminal_event_seq)
			) {
				throw new Error(`flow_success_attempt_without_new_input: ${flowRunId}/${run.graph_node_id}/${run.attempt}`);
			}
			continue;
		}
		const activeIncoming = topology.activeEdges.filter(
			(edge) => edge.to.graph_node_id === run.graph_node_id,
		);
		if (
			activeIncoming.some(
				(edge) =>
					priorByNode.get(edge.from.graph_node_id)?.status !== "succeeded",
			)
		) {
			throw new Error(
				`flow_success_attempt_dependency_missing: ${flowRunId}/${run.graph_node_id}/${run.attempt}`,
			);
		}
		const previous = priorByNode.get(run.graph_node_id);
		if (!previous) {
			if (run.attempt !== 1) {
				throw new Error(
					`flow_success_attempt_gap: ${flowRunId}/${run.graph_node_id}/${run.attempt}`,
				);
			}
			continue;
		}
		if (run.attempt !== previous.attempt + 1) {
			throw new Error(
				`flow_success_attempt_gap: ${flowRunId}/${run.graph_node_id}/${run.attempt}`,
			);
		}
		if(readExplicitAttemptLinkSync(tx,run.node_run_id)?.previous_node_run_id===previous.node_run_id) continue;
		if (hasSelectedGuardRepairBeforeAttempt(tx, previous, run)) {
			continue;
		}
		if (
			activeIncoming.length === 0 ||
			!activeIncoming.some((edge) => {
				const source = priorByNode.get(edge.from.graph_node_id);
				return (
					source?.terminal_event_seq !== null &&
					source?.terminal_event_seq !== undefined &&
					previous.terminal_event_seq !== null &&
					source.terminal_event_seq > previous.terminal_event_seq
				);
			})
		) {
			throw new Error(
				`flow_success_attempt_without_new_input: ${flowRunId}/${run.graph_node_id}/${run.attempt}`,
			);
		}
	}
}

function hasSelectedGuardRepairBeforeAttempt(
	tx: StorageReader,
	previous: SuccessNodeRun,
	next: SuccessNodeRun,
): boolean {
	if (previous.ready_event_seq === null || next.ready_event_seq === null) {
		return false;
	}
	return Boolean(
		tx.sqlite
			.prepare(`
				SELECT 1 FROM guard_checks guard
				JOIN node_runs target ON target.node_run_id=guard.node_run_id
				JOIN node_runs source ON source.flow_run_id=target.flow_run_id
				  AND source.graph_node_id=json_extract(
				    guard.result_json, '$.repair.source_graph_node_id'
				  )
				JOIN events recorded
				  ON recorded.event_type='guard_check.recorded'
				 AND recorded.subject_kind='guard_check'
				 AND recorded.subject_id=guard.guard_check_id
				WHERE (source.node_run_id=? OR guard.node_run_id=?)
				  AND json_extract(guard.result_json, '$.repair.selected')=1
				  AND recorded.event_seq>? AND recorded.event_seq<?
				LIMIT 1
			`)
			.get(
				previous.node_run_id,
				previous.node_run_id,
				previous.ready_event_seq,
				next.ready_event_seq,
			),
	);
}

function selectedSuccessTopology(
	graph: GraphDefinition,
	sections: ParallelSectionIndex,
	runs: readonly SuccessNodeRun[],
): { reachable: Set<string>; activeEdges: GraphEdge[] } {
	const latestByNode = latestSuccessRunsByNode(runs);
	// A fork's edge into a branch is taken only when the fork gave that branch a share.
	const selected = (edge: GraphEdge) => {
		const section = sections.byFork.get(edge.from.graph_node_id);
		const branch = section?.branches.find((candidate) => candidate.entryEdgeId === edge.edge_id);
		return !section || !branch || branchShare(forkShares(latestByNode.get(section.forkId)), branch) !== undefined;
	};
	const incomingCount = new Map(
		graph.nodes.map((node) => [node.graph_node_id, 0]),
	);
	for (const edge of graph.edges) {
		incomingCount.set(
			edge.to.graph_node_id,
			(incomingCount.get(edge.to.graph_node_id) ?? 0) + 1,
		);
	}
	const reachable = new Set(
		graph.nodes
			.filter(
				(node) =>
					node.kind === "StartNode" ||
					(incomingCount.get(node.graph_node_id) ?? 0) === 0,
			)
			.map((node) => node.graph_node_id),
	);
	let changed = true;
	while (changed) {
		changed = false;
		for (const edge of graph.edges) {
			if (!reachable.has(edge.from.graph_node_id)) continue;
			const source = graph.nodes.find(
				(node) => node.graph_node_id === edge.from.graph_node_id,
			);
			if (source?.kind === "DecisionNode") {
				const decision = decisionSelection(
					latestByNode.get(source.graph_node_id),
				);
				if (!decision || decision.selected_edge_id !== edge.edge_id) continue;
			}
			if (!selected(edge)) continue;
			if (!reachable.has(edge.to.graph_node_id)) {
				reachable.add(edge.to.graph_node_id);
				changed = true;
			}
		}
		// A fork that ran leads to its join even when it left every branch out.
		for (const section of sections.byFork.values()) {
			if (reachable.has(section.forkId) && !reachable.has(section.joinId) && forkShares(latestByNode.get(section.forkId))) {
				reachable.add(section.joinId);
				changed = true;
			}
		}
	}
	return {
		reachable,
		activeEdges: graph.edges.filter((edge) => {
			if (
				!reachable.has(edge.from.graph_node_id) ||
				!reachable.has(edge.to.graph_node_id)
			) {
				return false;
			}
			if (!selected(edge)) return false;
			const source = graph.nodes.find(
				(node) => node.graph_node_id === edge.from.graph_node_id,
			);
			if (source?.kind !== "DecisionNode") {
				return true;
			}
			return (
				decisionSelection(latestByNode.get(source.graph_node_id))
					?.selected_edge_id === edge.edge_id
			);
		}),
	};
}

function latestSuccessRunsByNode(
	runs: readonly SuccessNodeRun[],
): Map<string, SuccessNodeRun> {
	const latest = new Map<string, SuccessNodeRun>();
	for (const run of runs) {
		const prior = latest.get(run.graph_node_id);
		if (!prior || run.attempt > prior.attempt)
			latest.set(run.graph_node_id, run);
	}
	return latest;
}

function decisionSelection(
	run:
		| {
				value_kind: string | null;
				json_body: string | null;
		  }
		| undefined,
): { selected_edge_id: string } | undefined {
	if (run?.value_kind !== "json" || !run.json_body) return undefined;
	try {
		const value = JSON.parse(run.json_body) as { selected_edge_id?: unknown };
		return typeof value.selected_edge_id === "string"
			? { selected_edge_id: value.selected_edge_id }
			: undefined;
	} catch {
		return undefined;
	}
}

export function parseStoredGraph(input: {
	graph_json: string;
}) {
	let parsed: unknown;
	try {
		parsed = JSON.parse(input.graph_json);
	} catch {
		throw new Error("stored_graph_snapshot_json_invalid");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("stored_graph_snapshot_shape_invalid");
	}
	return parseGraphSnapshot(
		parsed as JsonObject,
	).graph;
}
