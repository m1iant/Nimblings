import type { TeammateDefinition } from "../../config";
import type { EffectiveAbilityPolicy, RequestedAbilityPolicy } from "../../core";
import { resolveForActorTurn, resolveNodeAbilityPolicy, type NodeAbilityPolicyResolver } from "../../abilityPolicy";
import type { ModelRequest } from "../../modelContext";

/**
 * Resolves the narrow, live configuration of a Teammate at Turn start.  The
 * return value belongs only to the current process; callers must not persist
 * it as a Teammate or policy snapshot.
 */
export function resolveCurrentTeammateExecutionPolicy(input: {
	parentPolicy: EffectiveAbilityPolicy;
	teammate?: TeammateDefinition;
	requestedPolicy?: RequestedAbilityPolicy;
	actorId: string;
	turnId: string;
	now: () => string;
}): EffectiveAbilityPolicy {
	return resolveForActorTurn({
		parentPolicy: input.parentPolicy,
		teammatePolicy: teammateDefaultAbilityPolicy(input.teammate),
		requestedPolicy: input.requestedPolicy,
		actorId: input.actorId,
		turnId: input.turnId,
		now: input.now,
	});
}

/**
 * The policy a Teammate's tools and Skills are listed under in every kind of Turn (a node visit, direct chat, a
 * delegated task): the Session's AINode policy narrowed by the Teammate. Who asked for the Turn, and the node's
 * own ability_request, only decide what the Turn may call.
 */
export function teammateListPolicy(input: {
	teammate: TeammateDefinition;
	actorId: string;
	turnId: string;
	now: () => string;
	/** The resolver the Flow runtime resolves node policies with, so both sides list the same tools. */
	policyResolver?: NodeAbilityPolicyResolver;
}): EffectiveAbilityPolicy {
	const { policyResolver, ...turn } = input;
	return resolveCurrentTeammateExecutionPolicy({
		parentPolicy: (policyResolver ?? resolveNodeAbilityPolicy)({ nodeKind: "AINode", graphNodeId: "teammate_tool_list", now: input.now }).effectivePolicy,
		...turn,
	});
}

function teammateDefaultAbilityPolicy(
	teammate: TeammateDefinition | undefined,
): RequestedAbilityPolicy | undefined {
	const request = teammate?.defaultAbilityRequest;
	if (!teammate || !request) return undefined;
	return {
		id: `teammate_default_ability_${teammate.id}`,
		profile: "custom",
		...(request.tools ? { tools: { toolIds: request.tools } } : {}),
		...(request.skills ? { skills: { skillNames: request.skills } } : {}),
		...(request.mcpServers ? { mcp: { servers: request.mcpServers } } : {}),
	};
}

export function teammateInference(
	teammate: TeammateDefinition | undefined,
): ModelRequest["inference"] | undefined {
	const effort = teammate?.reasoningEffort;
	return effort && effort !== "inherit"
		? { reasoning_effort: effort }
		: undefined;
}
