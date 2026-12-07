import { describe, expect, it } from "vitest";

import { createAgentSpawnBatchExecutor, createNormalizedAgentSpawnToolHandlers } from "../../../../../execution/agents/agentSpawn";
import { startTurn } from "../../../../../storage";
import type { AtomicModelToolCallBatchMember, ToolExecutionContext } from "../../../../../tools";
import {
	addTeammate,
	addTurn,
	openIdleWorld,
	spawnChild,
	startUnansweredModelCall,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// C3: a Nimbling that calls agent.spawn is refused with one code, whether the call comes alone or in a batch of sibling calls, and whatever
// mode it asks for. (A Nimbling's request does not list the tool; this is the answer to a call that gets around that.)

const MESSAGE = "A Nimbling cannot hand work to other Agents: it does its one task itself. Do this part with your own tools, or say in your result what is left for whoever started you.";
const CODE = "agent_spawn_nimbling_parent_denied";
const POLICY = {} as unknown as NonNullable<ToolExecutionContext["effectivePolicy"]>;

/** A Nimbling with a running Turn and a model call in flight. */
async function nimblingWorld(): Promise<{ world: IdleWorld; provenance: NonNullable<ToolExecutionContext["provenance"]> }> {
	const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
	const parent = addTeammate(world, "ada");
	const parentTurn = addTurn(world, parent, "ada_parent");
	const child = spawnChild(world, parent, parentTurn, "m", "background");
	startTurn(world.db, child.childTurnId, world.tick());
	startUnansweredModelCall(world, child.childTurnId, "nimbling_call");
	return {
		world,
		provenance: { actor_id: "actor_nimbling_m", conversation_id: "conversation_nimbling_m", turn_id: child.childTurnId, model_call_id: "model_nimbling_call" },
	};
}

describe("a Nimbling calls agent.spawn", () => {
	it.each(["foreground", "background"] as const)("alone (mode %s): agent_spawn_nimbling_parent_denied", async (mode) => {
		const { world, provenance } = await nimblingWorld();
		try {
			const handler = createNormalizedAgentSpawnToolHandlers({ db: world.db })[0]!;
			const result = await handler.execute(
				{ prompt: "do it", mode },
				{ tool_invocation_id: "tool_x", operation_id: "op_x", surface: "agent_tool_call", provenance, effectivePolicy: POLICY, canDeferCompletion: true },
			);
			expect(result).toMatchObject({ ok: false, error: { code: CODE, message: MESSAGE } });
		} finally { world.db.close(); }
	});

	it.each(["foreground", "background"] as const)("in a batch of sibling calls (mode %s): the same code", async (mode) => {
		const { world, provenance } = await nimblingWorld();
		try {
			const execute = createAgentSpawnBatchExecutor({ db: world.db });
			const member = (tag: string): AtomicModelToolCallBatchMember => ({
				request: { tool_call: { tool_call_id: tag, tool_id: "tool:agent.spawn", arguments_json: { prompt: tag, mode } }, surface: "agent_tool_call", provenance, effectivePolicy: POLICY },
				ids: { tool_invocation_id: `tool_${tag}`, operation_id: `op_${tag}` },
				started_event: {} as AtomicModelToolCallBatchMember["started_event"],
				validated_input: { prompt: tag, mode },
			});
			await expect(execute([member("a"), member("b")])).rejects.toMatchObject({ code: CODE, message: MESSAGE });
		} finally { world.db.close(); }
	});
});
