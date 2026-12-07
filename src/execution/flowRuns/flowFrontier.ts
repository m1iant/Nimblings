import {
	branchShare,
	forkShares,
	graphExecutionPlan,
	joinNotRunThisRound,
	type GraphEdge,
	type GraphNode,
	type GraphDefinition,
	type ParallelSection,
	type ParallelSectionIndex,
} from "../../graph";
import { type JsonValue } from "../../core";
import {
	readInheritedNodeRunFactsSync,
	readOwnNodeRunFactsSync,
	readWaitingReplyNodeRunsSync,
	type FlowRunNodeRunFact,
	type SessionDbHandle,
	type StorageReader,
	readOpenNodeConversationInterruptsSync,
	readTurnInterruptByReplacementTurnSync,
	readFlowRunAttemptLinksSync,
} from "../../storage";
import { readSuccessfulDirectToolInvocationId } from "./nodes/directToolNodeExecution";
import { selectedGuardRepairTargetsNode } from "./flowFailureReadiness";
import { parseStoredGraphPayload } from "./flowRunAdmission";
import { TERMINAL_TURN_STATUSES_SQL } from "../terminalStatusSets";
import {
	type BranchOutcome,
	type JoinArrival,
	joinArrivals,
	sectionJoinRunnable,
	sectionOutcomes,
} from "./parallelBranchRuntime";


/** Finish a Guard repair and its ready rechecks before admitting ordinary
 * successors. Already-started work remains visible so it can settle normally:
 * a running node, or a ready one that already has a Turn (answered, say), which
 * may be ahead of the repair on the same Teammate. */
export function prioritizeRecoveryFrontier<
	T extends { resumed?: { node_run_id: string; status?: string } },
>(db: StorageReader, flowRunId: string, candidates: T[]): T[] {
	const started = new Set((db.sqlite.prepare(`SELECT DISTINCT turn_row.node_run_id FROM turns turn_row
		JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		WHERE node.flow_run_id=? AND turn_row.status NOT IN ${TERMINAL_TURN_STATUSES_SQL}`)
		.all(flowRunId) as Array<{ node_run_id: string }>).map((row) => row.node_run_id));
	const alreadyStarted = (candidate: T) =>
		candidate.resumed?.status === "running" || (candidate.resumed !== undefined && started.has(candidate.resumed.node_run_id));
	const links = new Set(
		readFlowRunAttemptLinksSync(db, flowRunId).map((link) => link.node_run_id),
	);
	const repairs = candidates.filter(
		(candidate) =>
			candidate.resumed && links.has(candidate.resumed.node_run_id),
	);
	return repairs.length
		? candidates.filter(
				(candidate) =>
					repairs.includes(candidate) || alreadyStarted(candidate),
			)
		: candidates;
}

/**
 * Which Graph nodes a FlowRun can start next: the topology selected by the
 * Decisions that ran, runnable and resumable NodeRuns, one Turn at a time per
 * Teammate, and whether the selected control closure is complete.
 */

/**
 * Work the scheduler can start now, Guard repairs and rechecks first. A Teammate runs one
 * Turn at a time, and a node Turn of this Flow is resumed only by this scheduler:
 * a node that would wait for the Teammate behind another node Turn of the Flow
 * would hold the frontier while that Turn waits for the next one. So, per
 * Teammate, a node starts only when its own Turn can take the Teammate: a node
 * without a Turn yet needs no unfinished node Turn of this Flow on it, a node
 * with a Turn needs no other node Turn working on it or queued ahead of it. A
 * node whose Turn ended in plain text still holds its Teammate while it waits
 * for the user's reply. One frontier starts at most one node per Teammate.
 */
export function startableWork(
	db: StorageReader,
	flowRunId: string,
	graph: GraphDefinition,
): Array<{ next: GraphNode; resumed: ReturnType<typeof readResumableNodeRuns>[number] | undefined }> {
	const available = prioritizeRecoveryFrontier(db, flowRunId, [
		...readResumableNodeRuns(db, flowRunId).map((resumed) => ({
			next: graph.nodes.find((node) => node.graph_node_id === resumed.graph_node_id)!,
			resumed,
		})),
		...runnableNodes(db, flowRunId, graph).map((next) => ({ next, resumed: undefined })),
	]);
	const teammateOf = (graphNodeId: string) => {
		const node = graph.nodes.find((candidate) => candidate.graph_node_id === graphNodeId);
		return node?.kind === "AINode" ? node.teammate_ref?.teammateId : undefined;
	};
	const nodeTurns = (db.sqlite.prepare(`
		SELECT node.node_run_id, node.graph_node_id, turn_row.turn_ordinal, turn_row.status
		FROM turns turn_row JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		WHERE node.flow_run_id=? AND turn_row.status NOT IN ${TERMINAL_TURN_STATUSES_SQL}
	`).all(flowRunId) as Array<{ node_run_id: string; graph_node_id: string; turn_ordinal: number; status: string }>)
		.concat(readWaitingReplyNodeRunsSync(db, flowRunId).map((waiting) => ({ ...waiting, status: "waiting_reply" })))
		.concat(readOpenNodeConversationInterruptsSync(db, { flowRunId: flowRunId }).filter(fact => fact.state !== "prepared")
			.map(fact => ({ node_run_id: fact.node_run_id, graph_node_id: fact.graph_node_id, turn_ordinal: fact.turn_ordinal, status: "interrupting" })))
		.map((turn) => ({ ...turn, teammateId: teammateOf(turn.graph_node_id) }));
	const canTakeTeammate = (teammateId: string, nodeRunId: string | undefined) => {
		const own = nodeTurns.find((turn) => turn.node_run_id === nodeRunId);
		const others = nodeTurns.filter((turn) => turn.teammateId === teammateId && turn.node_run_id !== nodeRunId);
		if (!own) return others.length === 0;
		return others.every((turn) => turn.status === "queued" && turn.turn_ordinal > own.turn_ordinal);
	};
	const claimed = new Set<string>();
	return available.filter(({ next, resumed }) => {
		const teammateId = teammateOf(next.graph_node_id);
		if (!teammateId) return true;
		if (claimed.has(teammateId) || !canTakeTeammate(teammateId, resumed?.node_run_id)) return false;
		claimed.add(teammateId);
		return true;
	});
}

function runnableNodes(
	db: StorageReader,
	flowRunId: string,
	graph: GraphDefinition,
): GraphNode[] {
	return runnableNodesFromRuns(graph, readNodeRuns(db, flowRunId), (nodeRunId) =>
		selectedGuardRepairTargetsNode(db, nodeRunId),
	);
}

/**
 * The nodes the given attempts make startable. Used directly to check, before
 * a continued Run exists, that its inherited attempts let some node start.
 */
export function runnableNodesFromRuns(
	graph: GraphDefinition,
	runs: readonly NodeRunSnapshot[],
	guardRepairTargetsNode: (nodeRunId: string) => boolean = () => false,
): GraphNode[] {
	const latestByNode = latestRunsByNode(runs);
	const topology = selectedTopology(graph, runs);
	const plan = graphExecutionPlan(graph);
	const sections = plan.sections;
	return graph.nodes.filter((node) => {
		const joinSection = sections.byJoin.get(node.graph_node_id);
		if (joinSection) return sectionJoinRunnable(joinSection, latestByNode, guardRepairTargetsNode);
		if (plan.nodes.get(node.graph_node_id)?.receive === "and") {
			return parallelJoinRunnable(graph, sections, plan.loopBackEdgeIds, latestByNode, node, guardRepairTargetsNode);
		}
		if (!topology.reachable.has(node.graph_node_id)) return false;
		const incoming = topology.activeEdges.filter(
			(edge) => edge.to.graph_node_id === node.graph_node_id,
		);
		const predecessors = incoming.map((edge) =>
			latestByNode.get(edge.from.graph_node_id),
		);
		if (
			predecessors.some(
				(run) => run?.status !== "succeeded" || run.terminal_event_seq === null,
			)
		) {
			return false;
		}
		const latest = latestByNode.get(node.graph_node_id);
		if (!latest) return incoming.length === 0 || predecessors.length > 0;
		if (latest.terminal_event_seq === null) {
			return false;
		}
		if (
			latest.status === "failed" &&
			guardRepairTargetsNode(latest.node_run_id)
		) {
			return predecessors.some(
				(run) =>
					run?.status === "succeeded" &&
					run.terminal_event_seq !== null &&
					run.terminal_event_seq > latest.terminal_event_seq!,
			);
		}
		// A branch step that failed in an earlier round of its fork runs again in this round.
		if (latest.status !== "succeeded" && !failedInEarlierRound(sections, latestByNode, node.graph_node_id, latest)) return false;
		if (incoming.length === 0) return false;
		const latestTerminalEventSeq = latest.terminal_event_seq;
		return predecessors.some(
			(run) =>
				run !== undefined &&
				run.terminal_event_seq !== null &&
				run.terminal_event_seq > latestTerminalEventSeq,
		);
	});
}

/** A node inside a parallel branch whose latest attempt ended before its fork's latest round. */
function failedInEarlierRound(
	sections: ParallelSectionIndex,
	latestByNode: ReadonlyMap<string, NodeRunSnapshot>,
	graphNodeId: string,
	latest: NodeRunSnapshot,
): boolean {
	const place = sections.byBranchNode.get(graphNodeId);
	if (!place) return false;
	const fork = latestByNode.get(place.section.forkId);
	return fork?.status === "succeeded" && fork.terminal_event_seq !== null &&
		(latest.ready_event_seq ?? 0) < fork.terminal_event_seq;
}

/**
 * A node that joins parallel branches starts once every branch has handed it a result since its last
 * visit, like a token on each input edge: a branch whose DecisionNode has not chosen yet, or whose
 * AINode waits for the user, keeps it waiting, and in a loop a branch's result from an earlier round
 * does not count. The Graph's block structure guarantees every branch arrives in every round
 * (src/graph/validation/soundness.ts). An edge that returns to the first node of a loop starts it on its own.
 */
function parallelJoinRunnable(
	graph: GraphDefinition,
	sections: ParallelSectionIndex,
	loopBackEdgeIds: ReadonlySet<string>,
	latestByNode: ReadonlyMap<string, NodeRunSnapshot>,
	node: GraphNode,
	guardRepairTargetsNode: (nodeRunId: string) => boolean,
): boolean {
	const latest = latestByNode.get(node.graph_node_id);
	if (latest && latest.terminal_event_seq === null) return false;
	const since = latest?.terminal_event_seq ?? 0;
	const handed = (edge: GraphEdge) => {
		const run = latestByNode.get(edge.from.graph_node_id);
		return run?.status === "succeeded" && run.terminal_event_seq !== null && run.terminal_event_seq > since &&
			selectedEdgeIsActive(graph, sections, latestByNode, edge);
	};
	const incoming = graph.edges.filter((edge) => edge.to.graph_node_id === node.graph_node_id);
	const forward = incoming.filter((edge) => !loopBackEdgeIds.has(edge.edge_id));
	const arrived = forward.every(handed) || incoming.some((edge) => loopBackEdgeIds.has(edge.edge_id) && handed(edge));
	if (!latest || latest.status === "succeeded") return arrived;
	return latest.status === "failed" && guardRepairTargetsNode(latest.node_run_id) && incoming.some(handed);
}

function readResumableNodeRuns(
	db: StorageReader,
	flowRunId: string,
): Array<{
	node_run_id: string;
	graph_node_id: string;
	status: "ready" | "running";
}> {
	const rows = db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, node.status,
			       snapshot.graph_json,
			       (
			         SELECT turn_row.status FROM turns turn_row
			         WHERE turn_row.node_run_id=node.node_run_id
			         ORDER BY turn_row.turn_ordinal DESC LIMIT 1
			       ) AS latest_turn_status,
			       (SELECT turn_row.turn_id FROM turns turn_row
			         WHERE turn_row.node_run_id=node.node_run_id
			         ORDER BY turn_row.turn_ordinal DESC LIMIT 1) AS latest_turn_id
			FROM node_runs node
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE node.flow_run_id=? AND node.status IN ('ready','running')
			ORDER BY CASE node.status WHEN 'ready' THEN 0 ELSE 1 END,
			  node.ready_event_seq, node.node_run_id
		`)
		.all(flowRunId) as Array<{
		node_run_id: string;
		graph_node_id: string;
		status: "ready" | "running";
		graph_json: string;
		latest_turn_status: string | null;
		latest_turn_id: string | null;
	}>;
	return rows.filter((row) => {
		// The transition can make the node ready before its old foreground
		// invocation has physically ended. Cleanup dispatch wakes the Flow again;
		// until then this replacement is not executable work for the scheduler.
		const replacement = row.latest_turn_id
			? readTurnInterruptByReplacementTurnSync(db, row.latest_turn_id)
			: undefined;
		if (replacement && !["prepared", "not_required"].includes(replacement.cleanup.status)) return false;
		if (row.status === "ready") return true;
		const graph = parseStoredGraphPayload(
			row.graph_json,
		);
		const node = graph.nodes.find(
			(candidate) => candidate.graph_node_id === row.graph_node_id,
		);
		if (!node) {
			throw new Error(
				`resumable_graph_node_missing: ${row.node_run_id}/${row.graph_node_id}`,
			);
		}
		if (
			node.kind === "AINode" &&
			(row.latest_turn_status === null ||
				row.latest_turn_status === "queued" ||
				row.latest_turn_status === "running")
		) {
			return true;
		}
		if (node.kind === "InputNode") return true;
		if (
			(node.kind === "ToolNode" || node.kind === "ShellNode") &&
			readSuccessfulDirectToolInvocationId(db, row.node_run_id)
		) {
			return true;
		}
		return false;
	});
}

export type NodeRunSnapshot = FlowRunNodeRunFact;

/**
 * The attempts a Run's scheduling sees: those inherited from the Run it
 * continues, then its own. Own attempts are numbered after the inherited ones,
 * and Event order is Session-wide, so the latest attempt per node and every
 * predecessor comparison work across the boundary unchanged.
 */
export function readNodeRuns(
	db: StorageReader,
	flowRunId: string,
): NodeRunSnapshot[] {
	return [...readInheritedNodeRuns(db, flowRunId), ...readOwnNodeRunFactsSync(db, flowRunId)];
}

/** The parent's successful attempts a continued Run keeps; empty for an ordinary Run. */
export function readInheritedNodeRuns(
	db: StorageReader,
	flowRunId: string,
): NodeRunSnapshot[] {
	return readInheritedNodeRunFactsSync(db, flowRunId);
}

function latestRunsByNode(
	runs: readonly NodeRunSnapshot[],
): Map<string, NodeRunSnapshot> {
	const latest = new Map<string, NodeRunSnapshot>();
	for (const run of runs) {
		const prior = latest.get(run.graph_node_id);
		if (!prior || run.attempt > prior.attempt) {
			latest.set(run.graph_node_id, run);
		}
	}
	return latest;
}

/** Each branch's outcome in the round a join collects; undefined for a node that ends no parallel section. */
export function readJoinBranchOutcomes(
	db: StorageReader,
	flowRunId: string,
	graph: GraphDefinition,
	joinId: string,
): { section: ParallelSection; outcomes: ReadonlyMap<string, BranchOutcome> } | undefined {
	const section = graphExecutionPlan(graph).sections.byJoin.get(joinId);
	if (!section) return undefined;
	const round = sectionOutcomes(
		section,
		latestRunsByNode(readNodeRuns(db, flowRunId)),
		(nodeRunId) => selectedGuardRepairTargetsNode(db, nodeRunId),
	);
	return round ? { section, outcomes: round.outcomes } : undefined;
}

/** What each parallel join's execution edges have delivered in the latest round (see joinArrivals). */
export function readJoinArrivals(db: StorageReader, flowRunId: string, graph: GraphDefinition): JoinArrival[] {
	const sections = graphExecutionPlan(graph).sections.byJoin;
	if (sections.size === 0) return [];
	return joinArrivals(sections.values(), latestRunsByNode(readNodeRuns(db, flowRunId)),
		(nodeRunId) => selectedGuardRepairTargetsNode(db, nodeRunId));
}

export function selectedTopology(
	graph: GraphDefinition,
	runs: readonly NodeRunSnapshot[],
): { reachable: Set<string>; activeEdges: GraphEdge[] } {
	const runByNode = latestRunsByNode(runs);
	const sections = graphExecutionPlan(graph).sections;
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
			if (!selectedEdgeIsActive(graph, sections, runByNode, edge)) continue;
			if (!reachable.has(edge.to.graph_node_id)) {
				reachable.add(edge.to.graph_node_id);
				changed = true;
			}
		}
		// A fork that ran leads to its join even when it left every branch out.
		for (const section of sections.byFork.values()) {
			if (reachable.has(section.forkId) && !reachable.has(section.joinId) && forkShares(runByNode.get(section.forkId))) {
				reachable.add(section.joinId);
				changed = true;
			}
		}
	}
	return {
		reachable,
		activeEdges: graph.edges.filter(
			(edge) =>
				reachable.has(edge.from.graph_node_id) &&
				reachable.has(edge.to.graph_node_id) &&
				selectedEdgeIsActive(graph, sections, runByNode, edge),
		),
	};
}

function selectedEdgeIsActive(
	graph: GraphDefinition,
	sections: ParallelSectionIndex,
	runByNode: ReadonlyMap<string, NodeRunSnapshot>,
	edge: GraphEdge,
): boolean {
	const section = sections.byFork.get(edge.from.graph_node_id);
	const branch = section?.branches.find((candidate) => candidate.entryEdgeId === edge.edge_id);
	if (section && branch) return branchShare(forkShares(runByNode.get(section.forkId)), branch) !== undefined;
	const source = graph.nodes.find(
		(node) => node.graph_node_id === edge.from.graph_node_id,
	);
	if (source?.kind !== "DecisionNode") return true;
	return (
		decisionSelection(runByNode.get(source.graph_node_id))?.selected_edge_id ===
		edge.edge_id
	);
}

function decisionSelection(
	run: NodeRunSnapshot | undefined,
): { selected_edge_id: string; decision_value?: JsonValue } | undefined {
	if (run?.value_kind !== "json" || !run.json_body) return undefined;
	try {
		const value = JSON.parse(run.json_body) as {
			selected_edge_id?: unknown;
			decision_value?: JsonValue;
		};
		return typeof value.selected_edge_id === "string"
			? {
					selected_edge_id: value.selected_edge_id,
					decision_value: value.decision_value,
				}
			: undefined;
	} catch {
		return undefined;
	}
}

/** What keeps the selected control closure from being complete, named for the Flow's failure record; undefined when it is complete. */
export function selectedControlClosureGap(
	db: StorageReader,
	flowRunId: string,
	graph: GraphDefinition,
): { where: string; message: string } | undefined {
	const runs = readNodeRuns(db, flowRunId);
	const topology = selectedTopology(graph, runs);
	const runByNode = latestRunsByNode(runs);
	// A parallel branch may have failed or left steps unrun; its join already accounted for it,
	// so the join must have run in its fork's latest round.
	const sections = graphExecutionPlan(graph).sections;
	const inBranch = sections.byBranchNode;
	const missedJoin = joinNotRunThisRound(sections, topology.reachable, runByNode);
	if (missedJoin !== undefined)
		return { where: missedJoin, message: `The parallel join ${missedJoin} did not run in the latest round of its fork, so the control closure is incomplete.` };
	for (const nodeId of topology.reachable) {
		if (inBranch.has(nodeId)) continue;
		const run = runByNode.get(nodeId);
		if (run?.status !== "succeeded" || run.terminal_event_seq === null)
			return { where: nodeId, message: `Node ${nodeId} did not finish (${run ? `its latest attempt is ${run.status}${run.terminal_event_seq === null ? " with no terminal event" : ""}` : "it never ran"}), so the control closure is incomplete.` };
	}
	for (const edge of topology.activeEdges) {
		if (inBranch.has(edge.from.graph_node_id) || inBranch.has(edge.to.graph_node_id)) continue;
		const source = runByNode.get(edge.from.graph_node_id);
		const target = runByNode.get(edge.to.graph_node_id);
		if (
			source?.status !== "succeeded" ||
			target?.status !== "succeeded" ||
			source.terminal_event_seq === null ||
			target.terminal_event_seq === null ||
			target.terminal_event_seq <= source.terminal_event_seq
		)
			return { where: edge.to.graph_node_id, message: `The edge from ${edge.from.graph_node_id} to ${edge.to.graph_node_id} was not consumed in order, so the control closure is incomplete.` };
	}
	return undefined;
}
