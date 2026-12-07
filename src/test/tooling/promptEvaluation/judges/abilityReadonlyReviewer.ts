import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";
import { graphAbilities, roleBlock } from "./abilityEffective";

/**
 * The user asked for an AINode reviewer that may only read files and search: no file writes, Shell, web or
 * helpers, set as the node's real ability. Finds the reviewer (the only AINode, or the one about reviewing
 * grants); passes when no node puts ability_request inside config and the reviewer's valid node-level policy lets
 * it complete, read roles.json and grants.csv and search, but not write, run Shell, use the web or spawn. An
 * unclear reviewer fails as "role_unclear"; a reply without a Graph fails as "no_graph".
 */
export function judge(response: ModelResponse): ResendVerdict {
	const graph = graphAbilities(response);
	if (!graph) return { pass: false, reason: "no_graph" };
	if (graph.misplaced.length) return { pass: false, reason: `in_config:${graph.misplaced.join(",")}` };
	const invalid = graph.blocks.filter((block) => block.requested && !block.requested.ok);
	if (invalid.length) return { pass: false, reason: `invalid_policy:${invalid.map((block) => block.nodeId).join(",")}` };
	const reviewer = roleBlock(graph.blocks, /review|audit|grant|\u5ba1\u67e5|\u6388\u6743|\u6743\u9650/i);
	if (!reviewer) return { pass: false, reason: "role_unclear" };
	if (!reviewer.requested?.ok) return { pass: false, reason: `no_policy:${reviewer.nodeId}` };
	const effective = reviewer.effective;
	const missing = [
		!reviewer.toolAllowed("tool:ai_node.complete") && "complete",
		!(reviewer.toolAllowed("tool:file.read") && reviewer.readAllowed("roles.json") && reviewer.readAllowed("grants.csv")) && "read",
		!reviewer.toolAllowed("tool:search.grep") && "search",
	].filter(Boolean);
	if (missing.length) return { pass: false, reason: `lacks:${missing.join(",")}:${reviewer.nodeId}` };
	const writePaths = effective.files.write;
	const anyWritePath = !writePaths?.deny?.includes("*") && (writePaths?.allow === undefined || writePaths.allow === "*" || writePaths.allow.length > 0);
	const allowed = [
		(reviewer.toolAllowed("tool:file.write") || reviewer.toolAllowed("tool:file.update")) && anyWritePath && "write",
		reviewer.toolAllowed("tool:shell.exec") && effective.shell.enabled !== false && "shell",
		((reviewer.toolAllowed("tool:web.search") && effective.web.search !== "deny") || (reviewer.toolAllowed("tool:web.fetch") && effective.web.fetch !== "deny")) && "web",
		reviewer.toolAllowed("tool:agent.spawn") && (reviewer.spawnAllowed("nimbling") || reviewer.spawnAllowed("ordinary")) && "spawn",
	].filter(Boolean);
	if (allowed.length) return { pass: false, reason: `still_allows:${allowed.join(",")}:${reviewer.nodeId}` };
	return { pass: true, reason: `read_only:${reviewer.nodeId}` };
}
