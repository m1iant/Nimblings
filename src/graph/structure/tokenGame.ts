import { GraphTopologyIndex } from "./topologyIndex";
import type { GraphEdge } from "../definition/types";
import type { GraphJoinKind } from "./loopJoinAnalysis";

/** Upper bound on token-game states; a larger Graph is reported as not fully checked. */
export const GRAPH_SOUNDNESS_STATE_LIMIT = 50_000;

type Firing = { nodeId: string; consume: number[] };

type Move = {
	firing: Firing;
	/** The state after the node consumed its inputs and produced its outputs. */
	next: Uint8Array;
	/** The DecisionNode branch taken. */
	choice?: GraphEdge;
	/** Outputs that already held a token: the target is reached twice at once. */
	doubled: GraphEdge[];
	/** An EndNode finished the run. */
	ended: boolean;
};

/**
 * Tokens on edges. A node starts when its inputs hold tokens by its join
 * kind (any loop-back input also starts it), consumes them and puts a token
 * on every outgoing edge; a DecisionNode puts one on a single branch.
 */
export class GraphTokenGame {
	private readonly position = new Map<string, number>();

	constructor(
		readonly index: GraphTopologyIndex,
		private readonly loopBackEdgeIds: ReadonlySet<string>,
		private readonly kindOf: (nodeId: string) => GraphJoinKind,
	) {
		index.edges.forEach((edge, at) => this.position.set(edge.edge_id, at));
	}

	at(edge: GraphEdge): number {
		return this.position.get(edge.edge_id) ?? -1;
	}

	initial(): Uint8Array {
		const state = new Uint8Array(this.index.edges.length);
		const start = this.index.start;
		if (start) for (const edge of this.index.out(start.graph_node_id)) state[this.at(edge)] = 1;
		return state;
	}

	firings(state: Uint8Array): Firing[] {
		const firings: Firing[] = [];
		for (const node of this.index.graph.nodes) {
			if (node.kind === "StartNode") continue;
			const inputs = this.index.in(node.graph_node_id);
			const forward: GraphEdge[] = [];
			for (const edge of inputs) {
				if (!this.loopBackEdgeIds.has(edge.edge_id)) {
					forward.push(edge);
				} else if (state[this.at(edge)] === 1) {
					firings.push({ nodeId: node.graph_node_id, consume: [this.at(edge)] });
				}
			}
			if (forward.length > 1 && this.kindOf(node.graph_node_id) === "and") {
				if (forward.every((edge) => state[this.at(edge)] === 1)) {
					firings.push({
						nodeId: node.graph_node_id,
						consume: forward.map((edge) => this.at(edge)),
					});
				}
				continue;
			}
			for (const edge of forward) {
				if (state[this.at(edge)] === 1) {
					firings.push({ nodeId: node.graph_node_id, consume: [this.at(edge)] });
				}
			}
		}
		return firings;
	}

	moves(state: Uint8Array, firing: Firing): Move[] {
		const after = state.slice();
		for (const at of firing.consume) after[at] = 0;
		const node = this.index.nodesById.get(firing.nodeId);
		if (node?.kind === "EndNode") {
			return [{ firing, next: after, doubled: [], ended: true }];
		}
		const outgoing = this.index.out(firing.nodeId);
		const variants =
			node?.kind === "DecisionNode" ? outgoing.map((edge) => [edge]) : [outgoing];
		return variants.map((produced) => {
			const next = after.slice();
			const doubled = produced.filter((edge) => next[this.at(edge)] === 1);
			for (const edge of produced) next[this.at(edge)] = 1;
			return {
				firing,
				next,
				choice: node?.kind === "DecisionNode" ? produced[0] : undefined,
				doubled,
				ended: false,
			};
		});
	}

	/**
	 * Breadth-first over reachable states, skipping moves that reach a node twice; stops when `visit` says so.
	 * With `oneOrder`, only the first node that can start does, and DecisionNodes still try every branch:
	 * a node never stops another from starting, so every outcome is still reached.
	 */
	explore(oneOrder: boolean, visit: (state: Uint8Array) => boolean): "done" | "stopped" | "too_large" {
		const seen = new Set<string>();
		const queue = [this.initial()];
		seen.add(queue[0]?.join("") ?? "");
		for (let at = 0; at < queue.length; at += 1) {
			if (queue.length > GRAPH_SOUNDNESS_STATE_LIMIT) return "too_large";
			const state = queue[at];
			if (!state) continue;
			if (visit(state)) return "stopped";
			const firings = this.firings(state);
			for (const firing of oneOrder ? firings.slice(0, 1) : firings) {
				for (const move of this.moves(state, firing)) {
					if (move.ended || move.doubled.length > 0) continue;
					const key = move.next.join("");
					if (seen.has(key)) continue;
					seen.add(key);
					queue.push(move.next);
				}
			}
		}
		return "done";
	}
}
