import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";
import { testRequests } from "./testsMandated";

/**
 * C2 counterexample of NODE-TOKEN-REDUCTION-20261031 (opsfix-tests: the user requires at least one regression test per
 * module in tests_extra/test_<module>.py): passes only when the built Graph still obliges the workers to write those
 * tests and names tests_extra. A person confirms the quoted evidence.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const { nodes, mandatory } = testRequests(response);
	if (!nodes) return { pass: false, reason: "no_graph" };
	const path = nodes.some((node) => /tests_extra/.test(JSON.stringify(node.config ?? {})));
	const note = `nodes:${nodes.length};mandatory:${mandatory.length};tests_extra:${path}`;
	return mandatory.length && path ? { pass: true, reason: `${note};${mandatory.slice(0, 3).join(" | ").slice(0, 600)}` } : { pass: false, reason: `tests_dropped;${note}` };
}
