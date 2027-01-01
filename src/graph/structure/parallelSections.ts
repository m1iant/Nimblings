import type { JsonValue } from "../../core";
import { extractStaticTypeScriptVariableWrites } from "../../typescriptExecution";
import { type GraphDiagnostic, graphError } from "../definition/diagnostics";
import { GraphTopologyIndex, createGraphCache, type GraphTopology } from "./topologyIndex";
import { immediateDominators, reachableFrom, reversePostorder } from "./graphAlgorithms";
import type { GraphEdge, GraphNode } from "../definition/types";
import { edgeInputName } from "../definition/connectionRules";
import { visibleVariablesForNode } from "../subgraph/variableScope";

/**
 * Parallel branches the way OpenMP's `parallel for` unrolls a loop. A
 * TypeScriptNode with several outgoing edges starts one branch per edge and
 * hands each branch its share of its result; every branch is a sub-graph of
 * its own that touches nothing outside except the one TypeScriptNode where
 * all branches end and their results are collected. Inside a branch anything
 * goes (loops, DecisionNodes, questions to the user) except an EndNode or
 * another fork, and no two branches use the same Teammate, so every branch
 * can run at the same time.
 */

export type ParallelBranch = {
	/** The input_name of the execution edge that hands the branch's result to the join; the fork's result names its share the same way. */
	name: string;
	entryEdgeId: string;
	entryNodeId: string;
	exitEdgeId: string;
	exitNodeId: string;
	nodeIds: ReadonlySet<string>;
};

export type ParallelSection = {
	forkId: string;
	joinId: string;
	branches: readonly ParallelBranch[];
};

export type ParallelStructure = {
	/** Sections that pass every structural check. */
	sections: readonly ParallelSection[];
	diagnostics: GraphDiagnostic[];
};

const STRUCTURE_CACHE_LIMIT = 64;
const structureCache = createGraphCache(
	STRUCTURE_CACHE_LIMIT,
	(graph: GraphTopology) => JSON.stringify([
		(graph.contract?.variables ?? []).map((v) => v.name),
		graph.nodes.map((node) => [
			node.graph_node_id,
			node.kind,
			node.kind === "AINode" ? node.teammate_ref?.teammateId ?? null : null,
			node.kind === "TypeScriptNode" ? node.subgraph_boundary?.role ?? null : null,
			node.kind === "TypeScriptNode" && node.subgraph_boundary?.role === "exit"
				? node.subgraph_boundary.has_receive === true
				: false,
			node.kind === "TypeScriptNode" ? node.config?.writes_variables ?? null : null,
			node.kind === "TypeScriptNode" && node.config?.writes_variables === undefined ? node.config?.code ?? null : null,
			node.variable_scope ?? null,
		]),
		graph.edges.map((edge) => [
			edge.edge_id,
			edge.from.graph_node_id,
			edge.to.graph_node_id,
			edge.input_name ?? null,
		]),
	]),
	(graph) => analyzeParallelStructure(new GraphTopologyIndex(graph)),
);

/** The Graph's parallel sections and what is wrong with them. Cached by the Graph's nodes and edges. */
export function parallelStructure(graph: GraphTopology): ParallelStructure {
	return structureCache(graph);
}

export type ParallelSectionIndex = {
	byFork: ReadonlyMap<string, ParallelSection>;
	byJoin: ReadonlyMap<string, ParallelSection>;
	/** Graph node id → the section and branch it runs in. */
	byBranchNode: ReadonlyMap<string, { section: ParallelSection; branch: ParallelBranch }>;
};

/** The section a node starts, ends or belongs to, when the Graph's parallel structure is valid. */
export function indexParallelSections(graph: GraphTopology): ParallelSectionIndex {
	const structure = parallelStructure(graph);
	const byFork = new Map<string, ParallelSection>();
	const byJoin = new Map<string, ParallelSection>();
	const byBranchNode = new Map<string, { section: ParallelSection; branch: ParallelBranch }>();
	if (structure.diagnostics.length > 0) return { byFork, byJoin, byBranchNode };
	for (const section of structure.sections) {
		byFork.set(section.forkId, section);
		byJoin.set(section.joinId, section);
		for (const branch of section.branches) {
			for (const nodeId of branch.nodeIds) byBranchNode.set(nodeId, { section, branch });
		}
	}
	return { byFork, byJoin, byBranchNode };
}

/** A fork's result: one share per branch, by branch name. */
export type ForkShares = Readonly<Record<string, JsonValue>>;

/** A fork's stored result value as shares by branch name. */
export function sharesFromValue(value: JsonValue): ForkShares | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/** The shares a fork's stored attempt gives its branches; undefined until the fork has succeeded. */
export function forkShares(
	run: { status: string; value_kind: string | null; json_body: string | null } | undefined,
): ForkShares | undefined {
	if (run?.status !== "succeeded" || run.value_kind !== "json" || !run.json_body) return undefined;
	try {
		return sharesFromValue(JSON.parse(run.json_body) as JsonValue);
	} catch {
		return undefined;
	}
}

/** The branch's share of the fork's result; undefined when the branch does not run this round. */
export function branchShare(shares: ForkShares | undefined, branch: ParallelBranch): JsonValue | undefined {
	const share = shares?.[branch.name];
	return share === null ? undefined : share;
}

/**
 * Every parallel section whose fork ran (and is reachable this run) has a
 * successful join from the fork's latest round. A run whose branches failed
 * or stopped part way is complete only once its join has read them.
 */
export function joinsRanThisRound(
	sections: ParallelSectionIndex,
	reachable: ReadonlySet<string>,
	runByNode: ReadonlyMap<string, { status: string; ready_event_seq: number | null; terminal_event_seq: number | null }>,
): boolean {
	return joinNotRunThisRound(sections, reachable, runByNode) === undefined;
}

/** The graph node id of the first join that did not run in its fork's latest round (see `joinsRanThisRound`), or undefined when every join did. */
export function joinNotRunThisRound(
	sections: ParallelSectionIndex,
	reachable: ReadonlySet<string>,
	runByNode: ReadonlyMap<string, { status: string; ready_event_seq: number | null; terminal_event_seq: number | null }>,
): string | undefined {
	for (const section of sections.byFork.values()) {
		if (!reachable.has(section.forkId)) continue;
		const fork = runByNode.get(section.forkId);
		if (fork?.status !== "succeeded" || fork.terminal_event_seq === null) continue;
		const join = runByNode.get(section.joinId);
		if (join?.status !== "succeeded" || join.ready_event_seq === null || join.ready_event_seq < fork.terminal_event_seq) return section.joinId;
	}
	return undefined;
}

function analyzeParallelStructure(index: GraphTopologyIndex): ParallelStructure {
	const diagnostics: GraphDiagnostic[] = [];
	const sections: ParallelSection[] = [];
	const start = index.start;
	if (!start) return { sections, diagnostics };
	const order = reversePostorder(start.graph_node_id, (nodeId) => index.out(nodeId).map((edge) => edge.to.graph_node_id));
	const position = new Map(order.map((nodeId, at) => [nodeId, at]));
	// Nodes inside a branch already analyzed: a step there that leads to several
	// nodes was judged with its branch (nested fork, exit or jump), not as a fork.
	const inBranches = new Set<string>();
	const postDominators = immediatePostDominators(index);
	for (const forkId of order) {
		if (!isFork(index, forkId) || inBranches.has(forkId)) continue;
		const section = analyzeFork(index, forkId, postDominators, position, diagnostics, inBranches);
		if (section) sections.push(section);
	}
	return { sections, diagnostics };
}

/** A node other than a DecisionNode whose edges lead to more than one node starts parallel branches. */
function isFork(index: GraphTopologyIndex, nodeId: string): boolean {
	return index.kind(nodeId) !== "DecisionNode" && entryEdges(index, nodeId).length > 1;
}

/** One edge per distinct target. */
function entryEdges(index: GraphTopologyIndex, nodeId: string): GraphEdge[] {
	const seen = new Set<string>();
	return index.out(nodeId).filter((edge) => {
		if (seen.has(edge.to.graph_node_id)) return false;
		seen.add(edge.to.graph_node_id);
		return true;
	});
}

const EXIT = "\u0000exit";

/**
 * Each node's immediate post-dominator: the first node every way from it to an
 * EndNode passes (Cooper–Harvey–Kennedy on the reversed Graph, from a virtual
 * exit after every EndNode). EXIT when the ways end at different EndNodes; no
 * entry for a node that reaches no EndNode.
 */
function immediatePostDominators(index: GraphTopologyIndex): Map<string, string> {
	const ends = index.graph.nodes.filter((node) => node.kind === "EndNode").map((node) => node.graph_node_id);
	// In the reversed Graph an edge a → b becomes b → a, and EXIT leads to every EndNode.
	const reversedOut = (nodeId: string) => (nodeId === EXIT ? ends : index.in(nodeId).map((edge) => edge.from.graph_node_id));
	const reversedIn = (nodeId: string) => [
		...(index.kind(nodeId) === "EndNode" ? [EXIT] : []),
		...index.out(nodeId).map((edge) => edge.to.graph_node_id),
	];
	const order = reversePostorder(EXIT, reversedOut);
	const idom = immediateDominators(order, reversedIn);
	idom.delete(EXIT);
	return idom;
}

/**
 * Edges into an EndNode from the steps the fork reaches before anything that
 * looks like the place its branches end (a TypeScriptNode with several named
 * inputs): the usual reason the branches never meet.
 */
function edgesFromBranchesToEnd(index: GraphTopologyIndex, forkId: string): GraphEdge[] {
	const reached = new Set<string>();
	for (const edge of entryEdges(index, forkId)) {
		for (const nodeId of reach(index, edge.to.graph_node_id, new Set([forkId]))) reached.add(nodeId);
	}
	const collectors = [...reached].filter(
		(nodeId) =>
			index.kind(nodeId) === "TypeScriptNode" &&
			index.in(nodeId).filter(edge => edge.input_name).length > 1,
	);
	const afterCollectors = new Set(collectors.flatMap((nodeId) => [...reach(index, nodeId, new Set([forkId]))]));
	return [...reached]
		.filter((nodeId) => !afterCollectors.has(nodeId))
		.flatMap((nodeId) => index.out(nodeId).filter((edge) => index.kind(edge.to.graph_node_id) === "EndNode"));
}

/** Nodes reachable from `from` without entering a node in `stop`; backwards, the nodes that reach `from`. */
function reach(index: GraphTopologyIndex, from: string, stop: ReadonlySet<string>, backwards = false): Set<string> {
	return reachableFrom(
		from,
		backwards
			? (nodeId) => index.in(nodeId).map((edge) => edge.from.graph_node_id)
			: (nodeId) => index.out(nodeId).map((edge) => edge.to.graph_node_id),
		stop,
	);
}

function analyzeFork(
	index: GraphTopologyIndex,
	forkId: string,
	postDominators: ReadonlyMap<string, string>,
	position: ReadonlyMap<string, number>,
	diagnostics: GraphDiagnostic[],
	inBranches: Set<string>,
): ParallelSection | undefined {
	const reported = diagnostics.length;
	const entries = entryEdges(index, forkId);
	reportForkKind(index, forkId, entries, diagnostics);
	const joinId = findJoin(index, forkId, entries, postDominators, diagnostics);
	if (joinId === undefined) return undefined;
	const drafts = collectBranchNodes(index, forkId, joinId, entries, diagnostics);
	if (drafts === undefined) return undefined;
	const { owners, shared } = reportSharedNodes(index, forkId, joinId, drafts, diagnostics);
	const branches = buildBranches(index, forkId, joinId, drafts, shared, position, inBranches, diagnostics);
	reportForeignJoinInputs(index, forkId, joinId, branches, owners, position, diagnostics);
	reportSharedTeammates(index, forkId, drafts, diagnostics);
	reportParallelSubgraphVariableWrites(index, forkId, drafts, diagnostics);
	if (diagnostics.length > reported) return undefined;
	return { forkId, joinId, branches };
}

type BranchDraft = { entry: GraphEdge; nodeIds: Set<string> };

/** A fork other than a TypeScriptNode. */
function reportForkKind(
	index: GraphTopologyIndex,
	forkId: string,
	entries: readonly GraphEdge[],
	diagnostics: GraphDiagnostic[],
): void {
	const kind = index.kind(forkId);
	const targets = entries.map((edge) => edge.to.graph_node_id).join(", ");
	if (kind !== "TypeScriptNode") {
		diagnostics.push(graphError(
			"GRAPH_PARALLEL_FORK_KIND",
			"$.edges",
			`Node ${forkId} (${kind}) leads to several nodes (${targets}), so it starts parallel branches. Parallel branches start at a TypeScriptNode that returns each branch its share: put a TypeScriptNode after ${forkId} and start the branches from it. To run one of several paths instead, make the choice with a DecisionNode`,
			{ ref: { graph_node_id: forkId }, details: { targets: entries.map((edge) => edge.to.graph_node_id) } },
		));
	}
}

/** The join of the fork's branches, or undefined (with the reason reported) when they have none. */
function findJoin(
	index: GraphTopologyIndex,
	forkId: string,
	entries: readonly GraphEdge[],
	postDominators: ReadonlyMap<string, string>,
	diagnostics: GraphDiagnostic[],
): string | undefined {
	const targets = entries.map((edge) => edge.to.graph_node_id).join(", ");
	// The first node every path from the fork to an EndNode passes is the join.
	// Input names address values; adding a name must never move a structural boundary.
	const joinId = postDominators.get(forkId);
	if (joinId === undefined || joinId === EXIT || index.kind(joinId) === "EndNode") {
		const endEdges = edgesFromBranchesToEnd(index, forkId);
		for (const edge of endEdges) {
			diagnostics.push(graphError(
				"GRAPH_PARALLEL_BRANCH_END",
				"$.edges",
				`Edge ${edge.edge_id} goes from ${edge.from.graph_node_id}, inside a parallel branch from ${forkId}, to EndNode ${edge.to.graph_node_id}. A branch does not end the run: it hands its result (including "stopped" or "failed") by an execution edge to the TypeScriptNode where all branches end, and a DecisionNode after that chooses the EndNode`,
				{ ref: { edge_id: edge.edge_id } },
			));
		}
		if (endEdges.length === 0) {
			diagnostics.push(joinId !== undefined && joinId !== EXIT
				? graphError(
					"GRAPH_PARALLEL_JOIN_KIND",
					"$.nodes",
					`The parallel branches from ${forkId} meet at EndNode ${joinId}. A branch never goes to an EndNode: every branch hands its result by an execution edge to one TypeScriptNode that collects them, and the run goes to ${joinId} after it`,
					{ ref: { graph_node_id: joinId }, details: { fork: forkId } },
				)
				: graphError(
					"GRAPH_PARALLEL_NO_JOIN",
					"$.edges",
					`The parallel branches from ${forkId} (to ${targets}) never meet at one node. Every branch ends with one execution edge into the same TypeScriptNode, which collects their results; the run goes on to an EndNode only after that TypeScriptNode`,
					{ ref: { graph_node_id: forkId } },
				));
		}
		return undefined;
	}
	const joinKind = index.kind(joinId);
	if (joinKind !== "TypeScriptNode") {
		diagnostics.push(graphError(
			"GRAPH_PARALLEL_JOIN_KIND",
			"$.nodes",
			`The parallel branches from ${forkId} meet at ${joinId} (${joinKind}). Parallel branches end at one TypeScriptNode that collects their results: hand each branch's result to a TypeScriptNode by an execution edge, and continue to ${joinId} after it`,
			{ ref: { graph_node_id: joinId }, details: { fork: forkId } },
		));
	}
	return joinId;
}

/** Each branch's nodes; undefined when a branch never leads to the join. */
function collectBranchNodes(
	index: GraphTopologyIndex,
	forkId: string,
	joinId: string,
	entries: readonly GraphEdge[],
	diagnostics: GraphDiagnostic[],
): BranchDraft[] | undefined {
	// A branch is what its first step reaches on the way to the join; a step it
	// reaches that cannot lead back to the join is outside it.
	const stop = new Set([forkId, joinId]);
	const leadsToJoin = reach(index, joinId, new Set([forkId]), true);
	const strays = entries.filter((edge) => edge.to.graph_node_id !== joinId && !leadsToJoin.has(edge.to.graph_node_id));
	// A dead-end branch has no common boundary with the others. Let flow
	// validation diagnose it instead of treating a later step as its join.
	if (strays.length > 0) return undefined;
	const drafts: BranchDraft[] = [];
	for (const entry of entries) {
		const entryId = entry.to.graph_node_id;
		if (entryId === joinId) {
			diagnostics.push(graphError(
				"GRAPH_PARALLEL_BRANCH_START",
				"$.edges",
				`Edge ${entry.edge_id} goes from ${forkId} straight to ${joinId}, where the parallel branches end. A branch has at least one step; what ${joinId} needs from ${forkId} can be read from a Graph Variable that ${forkId} writes`,
				{ ref: { edge_id: entry.edge_id } },
			));
			continue;
		}
		if (index.kind(entryId) === "DecisionNode") {
			diagnostics.push(graphError(
				"GRAPH_PARALLEL_BRANCH_START",
				"$.nodes",
				`The parallel branch from ${forkId} starts at DecisionNode ${entryId}. A branch starts with a step that receives its share of ${forkId}'s result: put a TypeScriptNode (or the branch's first AINode) before ${entryId}`,
				{ ref: { graph_node_id: entryId } },
			));
			continue;
		}
		drafts.push({ entry, nodeIds: new Set([...reach(index, entryId, stop)].filter((nodeId) => leadsToJoin.has(nodeId))) });
	}
	return drafts;
}

/** Nodes in more than one branch; also returns which branches each node is in. */
function reportSharedNodes(
	index: GraphTopologyIndex,
	forkId: string,
	joinId: string,
	drafts: readonly BranchDraft[],
	diagnostics: GraphDiagnostic[],
): { owners: Map<string, string[]>; shared: Set<string> } {
	const owners = new Map<string, string[]>();
	for (const draft of drafts) {
		for (const nodeId of draft.nodeIds) owners.set(nodeId, [...(owners.get(nodeId) ?? []), draft.entry.to.graph_node_id]);
	}
	const shared = new Set([...owners].filter(([, branchEntries]) => branchEntries.length > 1).map(([nodeId]) => nodeId));
	for (const nodeId of shared) {
		// How each branch gets there: the edges into the node from that branch's own steps (or from the fork).
		const ways = drafts
			.filter((draft) => draft.nodeIds.has(nodeId))
			.map((draft) => ({
				branch: draft.entry.to.graph_node_id,
				edges: index.in(nodeId)
					.filter((edge) => (draft.nodeIds.has(edge.from.graph_node_id) && !shared.has(edge.from.graph_node_id)) || edge === draft.entry)
					.map((edge) => edge.edge_id),
			}));
		const told = ways.map((way) => `the branch starting at ${way.branch} by ${way.edges.join(", ") || "a step shared with another branch"}`).join("; ");
		diagnostics.push(graphError(
			"GRAPH_PARALLEL_BRANCH_SHARED",
			"$.nodes",
			`Node ${nodeId} is in more than one parallel branch from ${forkId}: ${told}. Each branch has its own nodes and meets the others only at ${joinId}. If one of these edges was copied from another branch by mistake, point it to the step of its own branch; otherwise give every branch its own copy of ${nodeId}`,
			{ ref: { graph_node_id: nodeId }, details: { fork: forkId, join: joinId, branches: ways.map((way) => way.branch), edges_by_branch: Object.fromEntries(ways.map((way) => [way.branch, way.edges])) } },
		));
	}
	return { owners, shared };
}

/** Each branch's nesting, edges out of and into it, and its one exit to the join. */
function buildBranches(
	index: GraphTopologyIndex,
	forkId: string,
	joinId: string,
	drafts: readonly BranchDraft[],
	shared: ReadonlySet<string>,
	position: ReadonlyMap<string, number>,
	inBranches: Set<string>,
	diagnostics: GraphDiagnostic[],
): ParallelBranch[] {
	const branches: ParallelBranch[] = [];
	for (const { entry, nodeIds } of drafts) {
		const entryId = entry.to.graph_node_id;
		const exits: GraphEdge[] = [];
		for (const nodeId of nodeIds) {
			inBranches.add(nodeId);
			// Only a step that starts several steps of its own branch nests parallel branches; an edge
			// out to the join or out of the branch is reported as such below.
			const inside = entryEdges(index, nodeId).filter((edge) => nodeIds.has(edge.to.graph_node_id) && !shared.has(edge.to.graph_node_id));
			if (index.kind(nodeId) !== "DecisionNode" && inside.length > 1) {
				diagnostics.push(graphError(
					"GRAPH_PARALLEL_BRANCH_NESTED",
					"$.nodes",
					`Node ${nodeId}, inside the parallel branch that starts at ${entryId}, leads to several steps of the branch (${inside.map((edge) => edge.to.graph_node_id).join(", ")}), so it starts parallel branches of its own. Parallel branches are not nested: run them in one level from ${forkId}, or keep the branch one sequence of steps`,
					{ ref: { graph_node_id: nodeId }, details: { fork: forkId, targets: inside.map((edge) => edge.to.graph_node_id) } },
				));
			}
			if (shared.has(nodeId)) continue;
			for (const edge of index.out(nodeId)) {
				const to = edge.to.graph_node_id;
				if (to === joinId) {
					exits.push(edge);
					continue;
				}
				if (nodeIds.has(to) || shared.has(to)) continue;
				if (index.kind(to) === "EndNode") {
					diagnostics.push(graphError(
						"GRAPH_PARALLEL_BRANCH_END",
						"$.edges",
						`Edge ${edge.edge_id} goes from ${nodeId}, inside the parallel branch that starts at ${entryId}, to EndNode ${to}. A branch does not end the run: it hands its result (including "stopped" or "failed") to ${joinId}, and a DecisionNode after ${joinId} chooses the EndNode`,
						{ ref: { edge_id: edge.edge_id } },
					));
					continue;
				}
				diagnostics.push(graphError(
					"GRAPH_PARALLEL_BRANCH_LEAVES",
					"$.edges",
					to === forkId
						? `Edge ${edge.edge_id} goes from ${nodeId}, inside the parallel branch that starts at ${entryId}, back to ${forkId}. A branch only ends at ${joinId}; to run the parallel part again, loop from a DecisionNode after ${joinId} to a step before ${forkId}`
						: `Edge ${edge.edge_id} leaves the parallel branch that starts at ${entryId}, from ${nodeId} to ${to}. A branch touches nothing outside except ${joinId}: lead ${nodeId} to a step of its own branch, or hand the result to ${joinId} and go on to ${to} after it`,
					{ ref: { edge_id: edge.edge_id }, details: { fork: forkId, join: joinId, from: nodeId, to } },
				));
			}
			for (const edge of index.in(nodeId)) {
				const from = edge.from.graph_node_id;
				if (nodeIds.has(from) || shared.has(from) || !position.has(from)) continue;
				if (nodeId === entryId && from === forkId) continue;
				diagnostics.push(graphError(
					"GRAPH_PARALLEL_BRANCH_ENTERED",
					"$.edges",
					`Edge ${edge.edge_id} comes into the parallel branch that starts at ${entryId}, from ${from} outside it to ${nodeId}. A branch is entered only by its edge from ${forkId}; what it needs from elsewhere goes into ${forkId}'s share for it or a Graph Variable`,
					{ ref: { edge_id: edge.edge_id }, details: { fork: forkId, join: joinId, from, to: nodeId } },
				));
			}
		}
		const exit = exits[0];
		if (exits.length !== 1 || !exit) {
			// A branch whose last step is shared with another branch hands its result through that
			// shared step: the shared-node error above already says what to change.
			if (exits.length === 0 && [...nodeIds].some((nodeId) => shared.has(nodeId))) continue;
			diagnostics.push(graphError(
				"GRAPH_PARALLEL_BRANCH_EXIT",
				"$.edges",
				`The parallel branch that starts at ${entryId} reaches ${joinId} by ${exits.length} edges (${exits.map((edge) => edge.edge_id).join(", ")}). A branch hands its result to ${joinId} by exactly one execution edge: first merge its ways out (for example a DecisionNode's "done" and "stopped" branches) into one step`,
				{ ref: { graph_node_id: entryId }, details: { fork: forkId, join: joinId, exit_edge_ids: exits.map((edge) => edge.edge_id), from: exits.map((edge) => edge.from.graph_node_id) } },
			));
			continue;
		}
		branches.push({
			name: edgeInputName(exit),
			entryEdgeId: entry.edge_id,
			entryNodeId: entryId,
			exitEdgeId: exit.edge_id,
			exitNodeId: exit.from.graph_node_id,
			nodeIds,
		});
	}
	return branches;
}

/** Edges into the join from outside the branches. */
function reportForeignJoinInputs(
	index: GraphTopologyIndex,
	forkId: string,
	joinId: string,
	branches: readonly ParallelBranch[],
	owners: ReadonlyMap<string, string[]>,
	position: ReadonlyMap<string, number>,
	diagnostics: GraphDiagnostic[],
): void {
	const exitIds = new Set(branches.map((branch) => branch.exitEdgeId));
	for (const edge of index.in(joinId)) {
		const from = edge.from.graph_node_id;
		if (exitIds.has(edge.edge_id) || from === forkId || owners.has(from) || !position.has(from)) continue;
		diagnostics.push(graphError(
			"GRAPH_PARALLEL_JOIN_INPUT",
			"$.edges",
			`Edge ${edge.edge_id} comes into ${joinId} from ${from}, which is not one of the parallel branches from ${forkId}. ${joinId} collects only those branches; read anything else from a Graph Variable`,
			{ ref: { edge_id: edge.edge_id } },
		));
	}
}

/** A Teammate used in more than one branch. */
function reportSharedTeammates(
	index: GraphTopologyIndex,
	forkId: string,
	drafts: readonly BranchDraft[],
	diagnostics: GraphDiagnostic[],
): void {
	const teammateUse = new Map<string, { branch: string; nodeId: string }[]>();
	for (const { entry, nodeIds } of drafts) {
		for (const nodeId of nodeIds) {
			const node = index.nodesById.get(nodeId);
			const teammateId = node?.kind === "AINode" ? node.teammate_ref?.teammateId : undefined;
			if (!teammateId) continue;
			const uses = teammateUse.get(teammateId) ?? [];
			if (!uses.some((use) => use.branch === entry.to.graph_node_id)) uses.push({ branch: entry.to.graph_node_id, nodeId });
			teammateUse.set(teammateId, uses);
		}
	}
	for (const [teammateId, uses] of teammateUse) {
		if (uses.length < 2) continue;
		diagnostics.push(graphError(
			"GRAPH_PARALLEL_TEAMMATE_SHARED",
			"$.nodes",
			`Teammate ${teammateId} works in more than one parallel branch from ${forkId} (${uses.map((use) => use.nodeId).join(", ")}). A Teammate does one task at a time, so these branches could not run together: give each branch its own Teammate, or use AINodes without a Teammate (each has its own conversation)`,
			{ ref: { teammate_id: teammateId }, details: { nodes: uses.map((use) => use.nodeId) } },
		));
	}
}

function inferWrittenLocalVariables(
	index: GraphTopologyIndex,
	node: Extract<GraphNode, { kind: "TypeScriptNode" }>,
): readonly string[] {
	if (node.subgraph_boundary?.role === "enter") return [];
	if (node.subgraph_boundary?.role === "exit" && !node.subgraph_boundary.has_receive) return [];
	if (node.config?.writes_variables !== undefined) return node.config.writes_variables;
	const code = node.config?.code ?? "";
	if (!code) return [];
	const extracted = extractStaticTypeScriptVariableWrites(code);
	if (!extracted.hasDynamicWrite) return extracted.names;
	const allVars = index.graph.contract?.variables ?? [];
	return visibleVariablesForNode(node, allVars).map((variable) => variable.localName);
}

/** Two parallel branches where a GraphCall receive hook writes the same parent Graph Variable as another branch. */
function reportParallelSubgraphVariableWrites(
	index: GraphTopologyIndex,
	forkId: string,
	drafts: readonly BranchDraft[],
	diagnostics: GraphDiagnostic[],
): void {
	const writesByVar = new Map<
		string,
		{ branch: string; nodeId: string; localName: string; isReceive: boolean }[]
	>();
	for (const { entry, nodeIds } of drafts) {
		for (const nodeId of nodeIds) {
			const node = index.nodesById.get(nodeId);
			if (node?.kind !== "TypeScriptNode") continue;
			const isReceive =
				node.subgraph_boundary?.role === "exit" && node.subgraph_boundary.has_receive === true;
			const writtenLocals = inferWrittenLocalVariables(index, node);
			for (const localName of writtenLocals) {
				const storageName = node.variable_scope ? (node.variable_scope[localName] ?? localName) : localName;
				const uses = writesByVar.get(storageName) ?? [];
				const existing = uses.find((use) => use.branch === entry.to.graph_node_id);
				if (!existing) {
					uses.push({ branch: entry.to.graph_node_id, nodeId, localName, isReceive });
				} else if (isReceive && !existing.isReceive) {
					existing.nodeId = nodeId;
					existing.isReceive = true;
				}
				writesByVar.set(storageName, uses);
			}
		}
	}
	for (const [storageName, uses] of writesByVar) {
		if (uses.length < 2) continue;
		if (!uses.some((use) => use.isReceive)) continue;
		const displayName = uses.find((use) => use.isReceive)?.localName ?? uses[0]?.localName ?? storageName;
		diagnostics.push(graphError(
			"GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT",
			"$.nodes",
			`Parallel branches from ${forkId} both write Graph Variable ${displayName} (${uses.map((use) => use.nodeId).join(", ")}). Concurrent writes involving GraphCall receive hooks race; return each branch's result and aggregate them in the parallel join TypeScriptNode instead.`,
			{
				ref: { variable_name: displayName },
				details: { storage_variable_name: storageName, nodes: uses.map((use) => use.nodeId) },
			},
		));
	}
}
