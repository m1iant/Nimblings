import type { GraphVisualNodeDTO } from "./canvasDto";
import { GRAPH_NODE_AVATAR_SPACE, graphNodeTeammateId } from "./nodePresentation";

// Flat cards: a top-down Graph is as many cards tall as it has ranks, so card height sets the page length.
const DEFAULT_NODE_WIDTH = 220;
const DEFAULT_NODE_HEIGHT = 64;
const TERMINAL_NODE_WIDTH = 210;
const TERMINAL_NODE_HEIGHT = 52;
// A flat Decision diamond as wide as a card, so its branches leave from the left and right corners.
const DIAMOND_NODE_WIDTH = 220;
const DIAMOND_NODE_HEIGHT = 80;
const IO_NODE_WIDTH = 200;
const IO_NODE_HEIGHT = 58;
/** The pixel size the canvas draws each node shape at; layouts place exactly these boxes. */
export function measureGraphNode(node: (Pick<GraphVisualNodeDTO, "shape"> & Partial<Pick<GraphVisualNodeDTO, "node_kind" | "scope_refs">>) | undefined): {
	width: number;
	height: number;
} {
	if (node?.shape === "diamond") return { width: DIAMOND_NODE_WIDTH, height: DIAMOND_NODE_HEIGHT };
	if (node?.shape === "input" || node?.shape === "output") return { width: IO_NODE_WIDTH, height: IO_NODE_HEIGHT };
	if (node?.shape === "rounded") return { width: TERMINAL_NODE_WIDTH, height: TERMINAL_NODE_HEIGHT };
	const avatar = node?.node_kind && node.scope_refs && graphNodeTeammateId({ node_kind: node.node_kind, scope_refs: node.scope_refs });
	return { width: DEFAULT_NODE_WIDTH + (avatar ? GRAPH_NODE_AVATAR_SPACE : 0), height: DEFAULT_NODE_HEIGHT };
}
