import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AINode } from "../../../graph";
import type { AINodeTurnInput } from "../../../turnLoop";
import { resolveNodeAbilityPolicy } from "../../../abilityPolicy";
export function writeSkill(
	root: string,
	name: string,
	input: { description: string; body: string },
): void {
	const skillDir = join(root, name);
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		join(skillDir, "SKILL.md"),
		[
			"---",
			`name: ${name}`,
			`description: ${input.description}`,
			"---",
			input.body,
			"",
		].join("\n"),
		"utf8",
	);
}

export function turnInput(
	config: Partial<AINode["config"]> = {},
	context: Partial<AINodeTurnInput["context"]> = {},
): AINodeTurnInput {
	return {
		node: {
			graph_node_id: "agent",
			kind: "AINode",
			label: "Agent",

			config: {
				initial_prompt: "Complete this workflow node.",
				context_mode: "fresh",
				...config,
			},
		},
		context: {
			sessionId: "session_1",
			flowRunId: "flow_run_1",
			graphVersionId: "graph_version_1",
			graphNodeId: "agent",
			nodeRunId: "node_run_agent",
			actorId: "actor_captain",
			conversationId: "conversation_1",
			turnId: "turn_1",
			modelCallId: "model_call_turn",
			operationId: "operation_turn",
			effectivePolicy: resolveNodeAbilityPolicy({
				nodeKind: "AINode",
				graphNodeId: "agent",
				now: () => "2026-05-16T05:00:00.000Z",
			}).effectivePolicy,
			now: () => "2026-05-16T05:00:00.000Z",
			...context,
		},
	};
}
