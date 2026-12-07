import type { RuntimeRef } from "../core";

/** Shared by canvas measurement and SVG text placement; no server runtime dependencies. */
export const GRAPH_NODE_AVATAR_SPACE = 28;

/** The AINode's bound Teammate, whose icon the card shows left of its title. */
export function graphNodeTeammateId(node: {
	node_kind: string;
	scope_refs: readonly RuntimeRef[];
}): string | undefined {
	return node.node_kind === "AINode"
		? node.scope_refs.find((ref) => ref.kind === "teammate")?.teammate_id
		: undefined;
}
