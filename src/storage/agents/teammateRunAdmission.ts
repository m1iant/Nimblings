import { graphBoundTeammateIds } from "./teammateFlowFacts";
export { graphBoundTeammateIds, readSnapshotBoundTeammateIds, readOpenFlowRuns, type TeammateBindingGraph } from "./teammateFlowFacts";
import { flowRunTeammateBlock } from "../sessions/runtimeAdmissionRules";
import { readTeammateBusyReasonsSync, type TeammateBusyKind, type TeammateBusyReason, type TeammateIdleRuntime } from "./teammateIdleFactReader";
import { parseGraphSnapshot } from "../graphs/graphSnapshotCodec";
import type { SessionDbHandle } from "../types";
import type { TeammateRunBlocker } from "../../core";

/**
 * Flow admission by Teammate idleness. A FlowRun may only be created when
 * every named Teammate the graph binds is idle. Every entry that creates a FlowRun (Captain graph.run, the user's Run,
 * continue, restart and the restart that recovery offers) calls this inside the same write transaction that creates it,
 * so the answer is the state that very transaction commits on and a concurrent dispatch cannot slip in between.
 *
 * The answer is a plain text with one line per blocker (Teammate, kind, object id, how to clear it); the same text goes
 * to Captain's tool result, the Run button's response and the failure of a queued Run.
 */

export const FLOW_TEAMMATES_BUSY_CODE = "flow_teammates_busy";

type Source = { sqlite: SessionDbHandle["sqlite"] };

export type FlowRunAdmissionBlock = {
	code: typeof FLOW_TEAMMATES_BUSY_CODE;
	message: string;
	blockers: TeammateRunBlocker[];
};



/**
 * Whether the given Teammates are all idle; if not, the exact blockers. `runtime` carries what only the host's memory
 * knows (which processes it still holds). Reads only.
 */
export function readFlowRunAdmissionBlock(
	source: Source,
	teammateIds: readonly string[],
	runtime: TeammateIdleRuntime,
): FlowRunAdmissionBlock | undefined {
	const ids = [...new Set(teammateIds)];
	if (ids.length === 0) return undefined;
	const busy = readTeammateBusyReasonsSync(source, ids, runtime);
	return flowRunTeammateBlock(source, ids, busy);
}

/**
 * The same check for a stored Snapshot: the Teammates its graph binds. The host's process snapshot is asked for only when
 * the graph binds a Teammate, and it must then exist: an admission that could not see the host's held processes would
 * quietly treat every process as settled, so a missing provider is an error, never an empty snapshot.
 */
export function readSnapshotFlowRunAdmissionBlock(
	source: Source,
	graphSnapshotId: string,
	teammateIdleRuntime: (() => TeammateIdleRuntime) | undefined,
): FlowRunAdmissionBlock | undefined {
	const row = source.sqlite
		.prepare("SELECT graph_json FROM graph_snapshots WHERE graph_snapshot_id=?")
		.get(graphSnapshotId) as { graph_json: string } | undefined | null;
	if (!row) return undefined;
	const graph = parseGraphSnapshot(JSON.parse(row.graph_json)).graph;
	const teammateIds = graphBoundTeammateIds(graph);
	if (teammateIds.length === 0) return undefined;
	if (!teammateIdleRuntime) {
		throw new Error(`teammate_idle_runtime_missing: Run admission of ${graphSnapshotId} needs the host's process snapshot to check the Teammates it binds (${teammateIds.join(", ")}), but none was supplied.`);
	}
	return readFlowRunAdmissionBlock(source, teammateIds, teammateIdleRuntime());
}
