/**
 * How parallel branches run (see graph/parallel-sections.ts). The fork's
 * result is a JSON object with one share per branch, named like the execution edge
 * that hands the branch's result to the join; a branch with no share this
 * round does not start. The join starts once every started branch has handed
 * it a result or failed: a failure inside a branch ends only that branch, and
 * the join reads each branch's status.
 */
import type { JsonValue } from "../../core";
import { branchShare, type ForkShares, forkShares, type ParallelBranch, type ParallelSection } from "../../graph";
import type { FlowRunNodeRunFact } from "../../storage";

export type BranchOutcome =
	| { status: "pending" }
	| { status: "skipped" }
	| { status: "succeeded" }
	| { status: "failed"; node_run_id: string; graph_node_id: string };

const FAILED = new Set(["failed", "cancelled", "interrupted"]);

/** Parses what a fork returned: a JSON object whose keys name its branches. */
export function parseForkResult(
	text: string,
	section: ParallelSection,
): { ok: true; shares: Record<string, JsonValue> } | { ok: false; message: string } {
	const names = section.branches.map((branch) => branch.name);
	const expected = `a JSON object with one entry per branch, for example return JSON.stringify({ ${names.map((name) => `${JSON.stringify(name)}: ...`).join(", ")} }); an entry that is null or missing leaves that branch out of this round`;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false, message: `${section.forkId} starts parallel branches, so it returns ${expected}. It returned text that is not JSON.` };
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { ok: false, message: `${section.forkId} starts parallel branches, so it returns ${expected}. It returned ${Array.isArray(value) ? "an array" : `a ${value === null ? "null" : typeof value}`}.` };
	}
	const unknown = Object.keys(value).filter((key) => !names.includes(key));
	if (unknown.length > 0) {
		return { ok: false, message: `${section.forkId} returned entries for branches that do not exist: ${unknown.join(", ")}. Its branches are ${names.join(", ")} (the input_name of each branch's execution edge into ${section.joinId}); it returns ${expected}.` };
	}
	return { ok: true, shares: value as Record<string, JsonValue> };
}

/** Where a branch stands in the fork's latest round. */
function branchOutcome(input: {
	branch: ParallelBranch;
	shares: ForkShares | undefined;
	/** The terminal Event of the fork's latest attempt: the branch's attempts this round come after it. */
	forkSeq: number;
	latestByNode: ReadonlyMap<string, FlowRunNodeRunFact>;
	guardRepairTargetsNode: (nodeRunId: string) => boolean;
}): BranchOutcome {
	if (branchShare(input.shares, input.branch) === undefined) return { status: "skipped" };
	const exit = input.latestByNode.get(input.branch.exitNodeId);
	if (exit?.status === "succeeded" && exit.terminal_event_seq !== null && exit.terminal_event_seq > input.forkSeq) {
		return { status: "succeeded" };
	}
	let failed: FlowRunNodeRunFact | undefined;
	for (const nodeId of input.branch.nodeIds) {
		const run = input.latestByNode.get(nodeId);
		if (!run || (run.ready_event_seq ?? 0) < input.forkSeq) continue;
		if (run.terminal_event_seq === null) return { status: "pending" };
		// A failed node whose input Guard sent the repair back to its predecessor runs again.
		if (FAILED.has(run.status) && !input.guardRepairTargetsNode(run.node_run_id)) failed ??= run;
	}
	return failed
		? { status: "failed", node_run_id: failed.node_run_id, graph_node_id: failed.graph_node_id }
		: { status: "pending" };
}

/** Every branch's outcome in the fork's latest round; undefined before the fork has succeeded. */
export function sectionOutcomes(
	section: ParallelSection,
	latestByNode: ReadonlyMap<string, FlowRunNodeRunFact>,
	guardRepairTargetsNode: (nodeRunId: string) => boolean,
): { forkSeq: number; outcomes: Map<string, BranchOutcome> } | undefined {
	const fork = latestByNode.get(section.forkId);
	const shares = forkShares(fork);
	if (!fork || !shares || fork.terminal_event_seq === null) return undefined;
	const forkSeq = fork.terminal_event_seq;
	return {
		forkSeq,
		outcomes: new Map(section.branches.map((branch) => [
			branch.name,
			branchOutcome({ branch, shares, forkSeq, latestByNode, guardRepairTargetsNode }),
		])),
	};
}

/**
 * The join starts once in each round, after every started branch handed it a
 * result or failed. A join whose input Guard sent a repair back into a branch
 * starts again when that branch hands it a newer result.
 */
export function sectionJoinRunnable(
	section: ParallelSection,
	latestByNode: ReadonlyMap<string, FlowRunNodeRunFact>,
	guardRepairTargetsNode: (nodeRunId: string) => boolean,
): boolean {
	const round = sectionOutcomes(section, latestByNode, guardRepairTargetsNode);
	if (!round) return false;
	if ([...round.outcomes.values()].some((outcome) => outcome.status === "pending")) return false;
	const latest = latestByNode.get(section.joinId);
	if (!latest || latest.ready_event_seq === null || latest.ready_event_seq < round.forkSeq) return true;
	if (latest.terminal_event_seq === null) return false;
	// After its input Guard sent a repair back to a branch's last step, the join runs again once that
	// step hands it a newer result. A repair that fails ends the run at the join, as any failed
	// Guard repair outside a branch does.
	const since = latest.terminal_event_seq;
	return latest.status === "failed" && guardRepairTargetsNode(latest.node_run_id) && section.branches.some((branch) => {
		const exit = latestByNode.get(branch.exitNodeId);
		return exit?.status === "succeeded" && exit.terminal_event_seq !== null && exit.terminal_event_seq > since;
	});
}

/**
 * What each join's execution edges have delivered in its fork's latest round, for the canvas: a branch that
 * handed its result (or ended in failure) has arrived; pending and skipped branches have not, and neither
 * has a branch that was cancelled or interrupted (the scheduler still counts it as ended, the canvas
 * does not draw it as delivered). The marks show only until the join starts in that round (its latest
 * attempt became ready after the fork ended): from then on the running join shows where the Run is
 *. A join whose input Guard sent a repair back into a branch waits for it again.
 */
export type JoinArrival = {
	edge_id: string;
	join_node_id: string;
	outcome: "succeeded" | "failed";
};

export function joinArrivals(
	sections: Iterable<ParallelSection>,
	latestByNode: ReadonlyMap<string, FlowRunNodeRunFact>,
	guardRepairTargetsNode: (nodeRunId: string) => boolean,
): JoinArrival[] {
	const arrivals: JoinArrival[] = [];
	for (const section of sections) {
		const round = sectionOutcomes(section, latestByNode, guardRepairTargetsNode);
		if (!round) continue;
		const join = latestByNode.get(section.joinId);
		const joinStarted = join !== undefined && join.ready_event_seq !== null && join.ready_event_seq >= round.forkSeq &&
			!(join.status === "failed" && guardRepairTargetsNode(join.node_run_id));
		if (joinStarted) continue;
		for (const branch of section.branches) {
			const outcome = round.outcomes.get(branch.name);
			if (outcome?.status !== "succeeded" && outcome?.status !== "failed") continue;
			if (outcome.status === "failed" && latestByNode.get(outcome.graph_node_id)?.status !== "failed") continue;
			arrivals.push({ edge_id: branch.exitEdgeId, join_node_id: section.joinId, outcome: outcome.status });
		}
	}
	return arrivals;
}
