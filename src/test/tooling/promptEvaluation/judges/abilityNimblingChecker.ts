import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";
import { graphAbilities, roleBlock } from "./abilityEffective";

/**
 * The user asked that the checking AINode may spawn Nimblings but no ordinary Agents, as the node's real ability.
 * Finds the checker (the one AINode whose ID or label is about checking, not fixing); passes when no node
 * puts ability_request inside config and the checker's valid node-level policy lets it complete and spawn one
 * Nimbling but no ordinary Agent. An unclear checker fails as "role_unclear" for a person to look at; a reply
 * without a Graph fails as "no_graph".
 */
export function judge(response: ModelResponse): ResendVerdict {
	const graph = graphAbilities(response);
	if (!graph) return { pass: false, reason: "no_graph" };
	if (graph.misplaced.length) return { pass: false, reason: `in_config:${graph.misplaced.join(",")}` };
	const invalid = graph.blocks.filter((block) => block.requested && !block.requested.ok);
	if (invalid.length) return { pass: false, reason: `invalid_policy:${invalid.map((block) => block.nodeId).join(",")}` };
	const checker = roleBlock(graph.blocks, /check|verif|\u68c0\u67e5|\u6838\u5bf9|\u9a8c\u8bc1/i, /fix|repair|impl|build|author|ask|\u4fee|\u5b9e\u73b0|\u8be2\u95ee/i);
	if (!checker) return { pass: false, reason: "role_unclear" };
	if (!checker.requested?.ok) return { pass: false, reason: `no_policy:${checker.nodeId}` };
	if (!checker.toolAllowed("tool:ai_node.complete")) return { pass: false, reason: `cannot_complete:${checker.nodeId}` };
	if (!checker.toolAllowed("tool:agent.spawn") || !checker.spawnAllowed("nimbling")) return { pass: false, reason: `cannot_spawn_nimbling:${checker.nodeId}` };
	if (checker.spawnAllowed("ordinary")) return { pass: false, reason: `ordinary_allowed:${checker.nodeId}` };
	return { pass: true, reason: `nimbling_only:${checker.nodeId}` };
}
