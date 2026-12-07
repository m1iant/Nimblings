import { resolveForActorTurn, resolveNodeAbilityPolicy, type NodeAbilityPolicyResolver } from "../../abilityPolicy";
import { type EffectiveAbilityPolicy } from "../../core";
import { buildPolicyFilteredAbilityLayer } from "../../modelContext";

/** A Nimbling lists its Session's role tools, independently of its delegator and task restrictions. */
export function nimblingToolListPolicy(input: {
	actorId: string;
	turnId: string;
	now: () => string;
	policyResolver?: NodeAbilityPolicyResolver;
}): EffectiveAbilityPolicy {
	const { policyResolver, ...turn } = input;
	return resolveForActorTurn({
		parentPolicy: (policyResolver ?? resolveNodeAbilityPolicy)({ nodeKind: "AINode", graphNodeId: "nimbling_tool_list", now: input.now }).effectivePolicy,
		...turn,
	});
}

export function buildAgentAbilityLayers(input: Parameters<typeof buildPolicyFilteredAbilityLayer>[0], listPolicy?: EffectiveAbilityPolicy) {
	const callable = buildPolicyFilteredAbilityLayer(input);
	const abilityLayer = listPolicy ? buildPolicyFilteredAbilityLayer({ ...input, effectivePolicy: listPolicy,
		// Keep the existing provenance of this Turn; the listed policy describes a role, not a new stored fact.
		provenance: { component: "guards", policy_id: input.effectivePolicy.id },
	}) : callable;
	const outsideNode = (toolId: string) => toolId !== "tool:ai_node.complete" && toolId !== "tool:ai_node.fail";
	const listedToolIds = new Set(abilityLayer.tools.filter(tool => outsideNode(tool.id)).map(tool => tool.id));
	return { abilityLayer,
		visibleToolIds: new Set(callable.visible.toolIds.filter(toolId => outsideNode(toolId) && (!listPolicy || listedToolIds.has(toolId)))),
		listedToolIds,
	};
}
