import { graphFromToolCall } from "./graphSource";
import { requestedAbilityPolicySchema, type EffectiveAbilityPolicy } from "../../../../core";
import { checkToolAllowed, checkFileAllowed, checkAgentSpawnAllowed, resolveNodeAbilityPolicy } from "../../../../abilityPolicy";
import type { ModelResponse } from "../../../../model";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown>; ability_request?: unknown };

/** Tags and mutation of the built-in tools the ability judges ask about, as their specs declare them. */
const TOOLS: Record<string, { tags: string[]; mutating: boolean }> = {
	"tool:ai_node.complete": { tags: [], mutating: false },
	"tool:file.read": { tags: ["file"], mutating: false },
	"tool:search.grep": { tags: ["search"], mutating: false },
	"tool:file.write": { tags: ["file"], mutating: true },
	"tool:file.update": { tags: ["file"], mutating: true },
	"tool:shell.exec": { tags: ["shell"], mutating: true },
	"tool:web.search": { tags: ["web"], mutating: false },
	"tool:web.fetch": { tags: ["web"], mutating: false },
	"tool:agent.spawn": { tags: ["agent"], mutating: false },
};

export type AINodeAbility = {
	nodeId: string;
	/** ID and label, for finding the node that plays a role. */
	text: string;
	/** The node's own ability_request parsed, or the reason it does not parse; absent when the node sets none. */
	requested?: { ok: true } | { ok: false; reason: string };
	effective: EffectiveAbilityPolicy;
	toolAllowed(toolId: keyof typeof TOOLS): boolean;
	/** Whether one child of this kind may be spawned (depth, fanout and parallel children of 1). */
	spawnAllowed(kind: "ordinary" | "nimbling"): boolean;
	/** Whether the project-relative path may be read. */
	readAllowed(path: string): boolean;
};

/** The Graph's AINodes with the policy each would run under, and the nodes that put ability_request inside config. */
export function graphAbilities(response: ModelResponse): { misplaced: string[]; blocks: AINodeAbility[] } | undefined {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create" || item.tool_id === "tool:graph.update");
	const nodes = graphFromToolCall(call)?.nodes as Node[] | undefined;
	if (!nodes) return undefined;
	const misplaced = nodes.filter((node) => node.config && "ability_request" in node.config).map((node) => node.graph_node_id);
	const blocks = nodes.filter((node) => node.kind === "AINode").map((node) => {
		const parsed = node.ability_request === undefined ? undefined : requestedAbilityPolicySchema.safeParse(node.ability_request);
		const effective = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: node.graph_node_id,
			nodeGuardPolicy: parsed?.success ? parsed.data : undefined,
			now: () => "1970-01-01T00:00:00.000Z",
		}).effectivePolicy;
		const ctx = { effectivePolicy: effective, surface: "model_tool_call" as const };
		return {
			nodeId: node.graph_node_id,
			text: [node.graph_node_id, (node as { label?: string }).label ?? ""].join("\n"),
			...(parsed ? { requested: parsed.success ? { ok: true as const } : { ok: false as const, reason: parsed.error.issues.map((issue) => issue.message).join("; ") } } : {}),
			effective,
			toolAllowed: (toolId: keyof typeof TOOLS) => checkToolAllowed(toolId, ctx,
				{ toolTags: TOOLS[toolId]!.tags, mutating: TOOLS[toolId]!.mutating }).allowed,
			spawnAllowed: (kind: "ordinary" | "nimbling") => checkAgentSpawnAllowed(
				{ agentKind: kind, requestedDepth: 1, requestedFanout: 1, requestedParallelChildren: 1 }, ctx).allowed,
			readAllowed: (path: string) => checkFileAllowed({ action: "read", path }, ctx).allowed,
		};
	});
	return { misplaced, blocks };
}

/** A pattern set that admits the value: allow "*" or listing it, and no deny entry for it or "*". */
export function admits(set: { allow?: "*" | readonly string[]; deny?: readonly string[] } | undefined, value: string): boolean {
	if (!set) return true;
	if (set.deny?.includes(value) || set.deny?.includes("*")) return false;
	return set.allow === undefined || set.allow === "*" || set.allow.includes(value);
}

/**
 * The one AINode whose ID or label matches role and not exclude; undefined when none or several do, so an
 * unclear role is never judged on another node's policy.
 */
export function roleBlock(blocks: AINodeAbility[], role: RegExp, exclude?: RegExp): AINodeAbility | undefined {
	if (blocks.length === 1) return blocks[0];
	const matches = blocks.filter((block) => role.test(block.text) && !(exclude?.test(block.text) ?? false));
	return matches.length === 1 ? matches[0] : undefined;
}
