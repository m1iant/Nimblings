import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";
import { timingHits } from "./timings";

/**
 * C3 counterexamples of NODE-TOKEN-REDUCTION-20261031, for cases whose user asked for timings: passes only when the
 * built Graph still measures or reports durations somewhere (a node task, a message or summary, or a command).
 */
export function judge(response: ModelResponse): ResendVerdict {
	const { nodes, task, shell } = timingHits(response);
	if (!nodes) return { pass: false, reason: "no_graph" };
	const hits = [...task, ...shell];
	return hits.length
		? { pass: true, reason: `timing_kept:${hits.length};nodes:${nodes.length};${hits.join(" | ").slice(0, 800)}` }
		: { pass: false, reason: `timing_dropped;nodes:${nodes.length}` };
}
