import { idSchema } from "../../core";
import {
	detailCoordinateTabSuffix,
	isValidDetailSnapshotEventSeq,
} from "../components/detailCoordinate";

export type ProductTabRuntimeRef = Readonly<{
	kind: string;
	session_id?: string;
	graph_id?: string;
	graph_preview_id?: string;
	graph_version_id?: string;
	flow_run_id?: string;
	operation_id?: string;
	artifact_id?: string;
	message_id?: string;
	command_id?: string;
	conversation_id?: string;
	snapshot_event_seq?: number;
}>;

export function productTabIdForRuntimeRef(
	ref: ProductTabRuntimeRef,
	explicitGraphId?: string,
): string | undefined {
	if (!runtimeIdsAreStable(ref)) return undefined;
	switch (ref.kind) {
		case "graph":
			return stableId(ref.graph_id) ? `graph:${ref.graph_id}` : undefined;
		case "graph_preview":
			return stableId(ref.graph_preview_id) &&
				stableId(explicitGraphId ?? ref.graph_id)
				? `graph:${explicitGraphId ?? ref.graph_id}`
				: undefined;
		case "graph_version":
			return stableId(ref.graph_version_id) && stableId(explicitGraphId)
				? `graph:${explicitGraphId}`
				: undefined;
		case "flow_run":
			return stableId(ref.flow_run_id) ? `flow:${ref.flow_run_id}` : undefined;
		case "operation":
			return stableId(ref.operation_id)
				? `operation:${ref.operation_id}${detailCoordinateTabSuffix({ snapshotEventSeq: ref.snapshot_event_seq })}`
				: undefined;
		case "artifact":
			return stableId(ref.artifact_id)
				? `artifact:${ref.artifact_id}${detailCoordinateTabSuffix({ snapshotEventSeq: ref.snapshot_event_seq })}`
				: undefined;
		case "message":
			return stableId(ref.message_id)
				? `message:${ref.message_id}${detailCoordinateTabSuffix({ snapshotEventSeq: ref.snapshot_event_seq })}`
				: undefined;
		case "command":
			return stableId(ref.command_id)
				? `command:${ref.command_id}${detailCoordinateTabSuffix({ snapshotEventSeq: ref.snapshot_event_seq })}`
				: undefined;
		case "conversation":
			return stableId(ref.conversation_id)
				? `conversation:${ref.conversation_id}`
				: undefined;
		default:
			return undefined;
	}
}

function runtimeIdsAreStable(ref: ProductTabRuntimeRef): boolean {
	if (!isValidDetailSnapshotEventSeq(ref.snapshot_event_seq)) return false;
	return [
		ref.session_id,
		ref.graph_id,
		ref.graph_preview_id,
		ref.graph_version_id,
		ref.flow_run_id,
		ref.operation_id,
		ref.artifact_id,
		ref.message_id,
		ref.command_id,
		ref.conversation_id,
	].every((value) => value === undefined || stableId(value));
}

function stableId(value: unknown): value is string {
	return idSchema.safeParse(value).success;
}
