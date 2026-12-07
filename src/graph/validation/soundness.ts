import { type GraphDiagnostic, graphError, graphWarning } from "../definition/diagnostics";
import { GraphTopologyIndex, type GraphTopology } from "../structure/topologyIndex";
import type { GraphEdge } from "../definition/types";
import { type GraphFlowShape, analyzeShape } from "../structure/loopJoinAnalysis";
import { GRAPH_SOUNDNESS_STATE_LIMIT, GraphTokenGame } from "../structure/tokenGame";

/** The token-game soundness check; the rules it checks are described in structure/loop-join-analysis.ts. */

/** Every structure diagnostic, including the token game when the shape itself is sound. */
export function validateGraphSoundness(graph: GraphTopology): GraphDiagnostic[] {
	const index = new GraphTopologyIndex(graph);
	if (!index.start) return [];
	const shape = analyzeShape(index);
	if (shape.diagnostics.length > 0) return shape.diagnostics;
	return playTokenGame(index, shape, false);
}

type StateLink = { parent: number; choice?: { nodeId: string; edge: GraphEdge } };

/**
 * Plays every DecisionNode outcome and every order of parallel steps.
 * Reports the first offending state of each kind with the DecisionNode
 * choices that lead to it.
 */
function playTokenGame(index: GraphTopologyIndex, shape: GraphFlowShape, oneOrder: boolean): GraphDiagnostic[] {
	const start = index.start;
	if (!start) return [];
	const game = new GraphTokenGame(
		index,
		shape.loopBackEdgeIds,
		(nodeId) => shape.joinKinds.get(nodeId) ?? "xor",
	);
	const states: Uint8Array[] = [];
	const links: StateLink[] = [];
	const successors: number[][] = [];
	const seen = new Map<string, number>();
	const fired = new Set<string>([start.graph_node_id]);
	const completions = new Set<number>();
	const problems = new Map<string, GraphDiagnostic>();
	const report = (key: string, diagnostic: () => GraphDiagnostic) => {
		if (!problems.has(key)) problems.set(key, diagnostic());
	};
	const enqueue = (state: Uint8Array, link: StateLink): number => {
		const key = state.join("");
		const known = seen.get(key);
		if (known !== undefined) return known;
		states.push(state);
		links.push(link);
		successors.push([]);
		seen.set(key, states.length - 1);
		return states.length - 1;
	};
	const choices = (stateId: number): string => {
		const steps: string[] = [];
		for (let current = stateId; current > 0; ) {
			const link = links[current];
			if (!link) break;
			if (link.choice) steps.push(`${link.choice.nodeId} chooses ${branchName(link.choice.edge)}`);
			current = link.parent;
		}
		return steps.length === 0 ? "On every run" : `When ${steps.reverse().join(", then ")}`;
	};
	const stillRunning = (state: Uint8Array): string[] => {
		const targets = new Set(
			index.edges.filter((edge) => state[game.at(edge)] === 1).map((edge) => edge.to.graph_node_id),
		);
		return index.graph.nodes.map((node) => node.graph_node_id).filter((nodeId) => targets.has(nodeId));
	};

	enqueue(game.initial(), { parent: -1 });
	for (let stateId = 0; stateId < states.length; stateId += 1) {
		if (states.length > GRAPH_SOUNDNESS_STATE_LIMIT) {
			return soundnessResultWhenTooLarge(index, shape, oneOrder, [...problems.values()]);
		}
		const state = states[stateId];
		if (!state) continue;
		const enabled = game.firings(state);
		const firings = oneOrder ? enabled.slice(0, 1) : enabled;
		if (firings.length === 0) {
			const waiting = waitingJoins(index, shape, game, state);
			report(`stuck:${waiting.map((item) => item.nodeId).join(",")}`, () =>
				graphError(
					"GRAPH_FLOW_JOIN_STUCK",
					"$.edges",
					`${choices(stateId)}, ${waiting.map((item) => `${item.nodeId} waits for ${item.missing.join(" and ")}`).join("; ")}, which never arrive${waiting.length === 1 && waiting[0]?.missing.length === 1 ? "s" : ""} in that run. A node that joins parallel branches needs every one of them on every DecisionNode outcome: inside each branch, merge the alternatives of its DecisionNode into one node and connect that node to the join`,
					{ ref: { graph_node_id: waiting[0]?.nodeId }, details: { waiting } },
				),
			);
			continue;
		}
		for (const firing of firings) {
			fired.add(firing.nodeId);
			for (const move of game.moves(state, firing)) {
				if (move.ended) {
					completions.add(stateId);
					const running = stillRunning(move.next);
					if (running.length === 0) continue;
					report(`end:${firing.nodeId}`, () =>
						graphError(
							"GRAPH_FLOW_END_WHILE_RUNNING",
							"$.edges",
							`${choices(stateId)}, the run reaches EndNode ${firing.nodeId} while ${running.join(", ")} ${running.length > 1 ? "have" : "has"} not run yet. An EndNode ends the whole run: join the parallel branches into one node first, then let a DecisionNode after that join choose the EndNode`,
							{ ref: { graph_node_id: firing.nodeId }, details: { still_running: running } },
						),
					);
					continue;
				}
				const target = move.doubled[0]?.to.graph_node_id;
				if (target !== undefined) {
					report(`double:${target}`, () =>
						graphError(
							"GRAPH_FLOW_DOUBLE_START",
							"$.edges",
							`${choices(stateId)}, ${target} is reached again from ${firing.nodeId} before it used its earlier input: two parallel branches arrive at a node that takes one input per visit. Join parallel branches with named execution edges into one node that waits for all of them`,
							{
								ref: { graph_node_id: target },
								details: { from: firing.nodeId, edge_ids: move.doubled.map((edge) => edge.edge_id) },
							},
						),
					);
					continue;
				}
				if (move.next.every((token) => token === 0)) {
					report(`stop:${firing.nodeId}`, () =>
						graphError(
							"GRAPH_FLOW_NO_END",
							"$.edges",
							`${choices(stateId)}, the run stops after ${firing.nodeId} without reaching an EndNode`,
							{ ref: { graph_node_id: firing.nodeId } },
						),
					);
					continue;
				}
				const nextId = enqueue(move.next, {
					parent: stateId,
					choice: move.choice ? { nodeId: firing.nodeId, edge: move.choice } : undefined,
				});
				successors[stateId]?.push(nextId);
			}
		}
	}

	if (problems.size === 0) {
		const finishes = canFinish(states.length, successors, completions);
		const trapped = states.findIndex((_, stateId) => !finishes.has(stateId));
		const state = states[trapped];
		if (state) {
			const running = stillRunning(state);
			report("loop", () =>
				graphError(
					"GRAPH_FLOW_NO_END",
					"$.edges",
					`${choices(trapped)}, the run can never reach an EndNode afterwards: ${running.join(", ")} only lead${running.length > 1 ? "" : "s"} back into the same loop. Give the loop's DecisionNode a branch that leaves the loop`,
					{ details: { running } },
				),
			);
		}
	}
	if (problems.size === 0) {
		for (const node of index.graph.nodes) {
			if (fired.has(node.graph_node_id)) continue;
			report(`never:${node.graph_node_id}`, () =>
				graphError(
					"GRAPH_FLOW_NEVER_RUNS",
					"$.nodes",
					`Node ${node.graph_node_id} never runs on any DecisionNode outcome`,
					{ ref: { graph_node_id: node.graph_node_id } },
				),
			);
		}
	}
	return [...problems.values()];
}

/**
 * The result once the token game has more states than it may explore: what it found so far, then
 * (in every order) a second run in one order of the parallel steps, then a GRAPH_FLOW_TOO_LARGE warning.
 */
function soundnessResultWhenTooLarge(
	index: GraphTopologyIndex,
	shape: GraphFlowShape,
	oneOrder: boolean,
	found: GraphDiagnostic[],
): GraphDiagnostic[] {
	// Every DecisionNode outcome in one order of the parallel steps still finds every join that
	// waits forever and every run that ends early or never ends.
	if (oneOrder) {
		return [...found, graphWarning("GRAPH_FLOW_TOO_LARGE", "$.edges",
			`The Graph has more than ${GRAPH_SOUNDNESS_STATE_LIMIT} combinations of DecisionNode choices; its joins and EndNodes were not fully checked`)];
	}
	const again = playTokenGame(index, shape, true);
	const seen = new Set(found.map((item) => item.message));
	return [
		...found,
		...again.filter((item) => item.severity === "error" && !seen.has(item.message)),
		...(again.some((item) => item.code === "GRAPH_FLOW_TOO_LARGE")
			? again.filter((item) => item.code === "GRAPH_FLOW_TOO_LARGE")
			: [graphWarning("GRAPH_FLOW_TOO_LARGE", "$.edges",
				`The Graph has more than ${GRAPH_SOUNDNESS_STATE_LIMIT} combinations of parallel steps and DecisionNode choices; every DecisionNode outcome was checked in one order of the parallel steps, not in every order`)]),
	];
}

function waitingJoins(
	index: GraphTopologyIndex,
	shape: GraphFlowShape,
	game: GraphTokenGame,
	state: Uint8Array,
): { nodeId: string; missing: string[] }[] {
	const waiting: { nodeId: string; missing: string[] }[] = [];
	for (const [nodeId, kind] of shape.joinKinds) {
		if (kind !== "and") continue;
		const forward = index.in(nodeId).filter((edge) => !shape.loopBackEdgeIds.has(edge.edge_id));
		if (!forward.some((edge) => state[game.at(edge)] === 1)) continue;
		waiting.push({
			nodeId,
			missing: forward.filter((edge) => state[game.at(edge)] !== 1).map((edge) => edge.from.graph_node_id),
		});
	}
	return waiting;
}

function canFinish(
	count: number,
	successors: readonly number[][],
	completions: ReadonlySet<number>,
): Set<number> {
	const predecessors: number[][] = Array.from({ length: count }, () => []);
	successors.forEach((next, stateId) => {
		for (const target of next) predecessors[target]?.push(stateId);
	});
	const finishes = new Set<number>(completions);
	const pending = [...completions];
	while (pending.length > 0) {
		const stateId = pending.pop();
		if (stateId === undefined) continue;
		for (const previous of predecessors[stateId] ?? []) {
			if (finishes.has(previous)) continue;
			finishes.add(previous);
			pending.push(previous);
		}
	}
	return finishes;
}

function branchName(edge: GraphEdge): string {
	if (edge.condition?.kind === "decision_case") {
		return `"${edge.condition.value}"`;
	}
	if (edge.condition?.kind === "boolean") return "true";
	if (edge.condition?.kind === "default") {
		return `the default branch to ${edge.to.graph_node_id}`;
	}
	return `the branch to ${edge.to.graph_node_id}`;
}
