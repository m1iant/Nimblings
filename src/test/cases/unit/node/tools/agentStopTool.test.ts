import { describe, expect, it } from "vitest";

import { createAgentStopToolHandlers, type AgentStopOutcome } from "../../../../../tools";
import type { ToolExecutionContext } from "../../../../../tools";

const context = (): ToolExecutionContext => ({
	tool_invocation_id: "tool_invocation_stop",
	operation_id: "operation_stop",
	surface: "test",
	provenance: {},
});

const handlerFor = (named: boolean, outcome?: AgentStopOutcome) =>
	createAgentStopToolHandlers({
		callerIsNamedAgent: () => named,
		stop: (input) => outcome ?? { status: "stopped", agent_spawn_id: input.agent_spawn_id, child_turn_id: "turn_child", child_actor_id: "actor_child", child_status: "cancelled" },
	})[0]!;

// Captain stops one background spawn by its spawn id.
describe("tool:agent.stop", () => {
	it("takes only a non-empty agent_spawn_id", () => {
		const handler = handlerFor(true);
		expect(handler.validate?.({ agent_spawn_id: " spawn_1 " }, context())).toEqual({ agent_spawn_id: "spawn_1" });
		for (const bad of [{}, { agent_spawn_id: "" }, { agent_spawn_id: "  " }, { agent_spawn_id: 5 }, { agent_spawn_id: "a", actor_id: "b" }, { child_turn_id: "t" }, [], "x"]) {
			expect(() => handler.validate?.(bad as never, context())).toThrow(expect.objectContaining({ code: "tool_input_invalid" }));
		}
	});

	it("lists the same agent.stop for every caller but refuses everyone except a named Agent outside any graph (Captain or a Teammate), correctably", async () => {
		const result = await handlerFor(false).execute({ agent_spawn_id: "spawn_1" }, context());
		expect(result).toMatchObject({ ok: false, error: { code: "agent_stop_named_agent_only", retryable: false } });
	});

	it("reports a stop and an already ended spawn differently, with real ids", async () => {
		const stopped = await handlerFor(true).execute({ agent_spawn_id: "spawn_1" }, context());
		expect(stopped).toMatchObject({ ok: true, structured: { status: "stopped", agent_spawn_id: "spawn_1", child_turn_id: "turn_child", child_status: "cancelled" } });
		const ended = await handlerFor(true, { status: "already_terminal", agent_spawn_id: "spawn_1", child_turn_id: "turn_child", child_actor_id: "actor_child", child_status: "completed" })
			.execute({ agent_spawn_id: "spawn_1" }, context());
		expect(ended).toMatchObject({ ok: true, structured: { status: "already_terminal", child_status: "completed" } });
		expect((ended as { modelText: string }).modelText).toContain("nothing was stopped");
	});

	it.each(["agent_spawn_not_found", "agent_stop_forbidden", "agent_stop_requires_background"] as const)("returns %s as a correctable failure", async (code) => {
		const result = await handlerFor(true, { status: "refused", code, message: `refused: ${code}` }).execute({ agent_spawn_id: "spawn_1" }, context());
		expect(result).toMatchObject({ ok: false, error: { code, retryable: false } });
	});

	it("does not promise the stopper a notice: the notice belongs to whoever started the spawn (review F12-C2)", async () => {
		const stopped = await handlerFor(true).execute({ agent_spawn_id: "spawn_1" }, context());
		const stoppedText = (stopped as { modelText: string }).modelText;
		expect(stoppedText).not.toMatch(/reaches you/);
		expect(stoppedText).toContain("goes to whoever started it");
		const ended = await handlerFor(true, { status: "already_terminal", agent_spawn_id: "spawn_1", child_turn_id: "turn_child", child_actor_id: "actor_child", child_status: "completed" }).execute({ agent_spawn_id: "spawn_1" }, context());
		const endedText = (ended as { modelText: string }).modelText;
		expect(endedText).not.toMatch(/reaches you/);
		expect(endedText).toContain("goes to whoever started it");
	});
});
