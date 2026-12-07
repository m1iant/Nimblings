import { createHash } from "node:crypto";

import type { JsonValue } from "../core";
import type {
	AuthoredGraphRevision,
	GraphExecutionProfile,
	ResolvedAINodeContextOrigin,
} from "./definition/types";

/**
 * How a Graph revision is identified: the normalized JSON hash, the revision identity hash, and the graph_id and
 * graph_preview_id derived from it. Every input shape here is stored; changing one changes every ID.
 */

export function normalizedGraphJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function hashGraphPayload(value: unknown): string {
  return createHash("sha256").update(normalizedGraphJson(value)).digest("hex");
}

export function normalize(value: unknown): JsonValue {
  if (value === null) return null;

  if (typeof value === "string" || typeof value === "boolean") return value;

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Cannot normalize a non-finite number");
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalize(item));
  }

  if (typeof value === "object") {
    const normalized = Object.create(null) as Record<string, JsonValue>;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      Object.defineProperty(normalized, key, {
        value: normalize((value as Record<string, unknown>)[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return normalized;
  }

  throw new Error(`Cannot normalize non-JSON value of type ${typeof value}`);
}

export type GraphCreateCoordinate = {
	captain_turn_ordinal: number;
	captain_model_call_ordinal: number;
	model_tool_call_ordinal: number;
};

export function graphRevisionIdentitySha256(input: {
	name: string;
	execution_profile: GraphExecutionProfile;
	draft_graph: AuthoredGraphRevision["draft_graph"];
	ai_node_context_origins: Record<string, ResolvedAINodeContextOrigin>;
}): string {
	return hashGraphPayload({
		name: input.name,
		execution_profile: input.execution_profile,
		draft_graph: input.draft_graph,
		ai_node_context_origins: Object.fromEntries(
			Object.entries(input.ai_node_context_origins).map(([nodeId, origin]) => [
				nodeId,
				behavioralContextOrigin(origin),
			]),
		),
	});
}

export function deriveGraphId(
	coordinate: GraphCreateCoordinate,
	createRevisionIdentitySha256: string,
): string {
	return `graph_${hashGraphPayload({
		scheme: "nimblings.graphId",
		...coordinate,
		tool_id: "tool:graph.create",
		create_revision_identity_sha256: createRevisionIdentitySha256,
	})}`;
}

export function deriveGraphPreviewId(input: {
	graph_id: string;
	revision_ordinal: number;
	revision_identity_sha256: string;
}): string {
	return `graph_preview_${hashGraphPayload({
		scheme: "nimblings.graphPreviewId",
		...input,
	})}`;
}

function behavioralContextOrigin(origin: ResolvedAINodeContextOrigin) {
	if (origin.kind === "fresh") {
		return {
			kind: origin.kind,
			filter_policy: origin.filter_policy,
			selected_context_sha256: origin.selected_context_sha256,
		};
	}
	return {
		kind: origin.kind,
		filter_policy: origin.filter_policy,
		selected_context_sha256: origin.selected_context_sha256,
	};
}

/** The stored Snapshot that holds a Graph preview has the preview ID with this prefix. */
export function graphSnapshotIdForPreview(previewId: string): string {
  return `snapshot_${previewId}`;
}

/** The preview ID of a stored Snapshot: its ID without the `snapshot_` prefix. */
export function graphPreviewIdForSnapshot(snapshotId: string): string {
  return snapshotId.replace(/^snapshot_/, "");
}
