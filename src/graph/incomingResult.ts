import type { JsonValue } from "../core";
import type { GraphNode } from "./definition/types";

/** The stored NodeResult value exactly as the producer published it. */
export type IncomingResultValue =
	| { kind: "text"; text: string }
	| { kind: "json"; value: JsonValue }
	| { kind: "artifact"; artifact_id: string };

/**
 * One predecessor result delivered along an active execution edge. The target
 * applies its own input contract; AINode accepts at most one non-empty string
 * (see `resolveAINodeIncomingText`).
 */
export type IncomingResult = {
	sourceNodeId: string;
	sourceNodeKind: GraphNode["kind"];
	/** True when the producer is an expanded GraphCall SubgraphExit boundary micro-node. */
	sourceIsSubgraphExit?: boolean;
	edgeId: string;
	inputName?: string;
	nodeResultId: string;
	value: IncomingResultValue;
	/**
	 * Readable view of `value`: text as published; an AINode, ShellNode or
	 * ToolNode result's `text`; any other JSON serialized; an artifact marker.
	 */
	resultText: string;
};
