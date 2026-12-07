import { describe, expect, it } from "vitest";
import { buildModelVisibleAbilities } from "../../../../../abilityPolicy";
import { createAppServerContextWithoutCaptain, ensureCaptainSessionFacts } from "../../../../../server";
import { createCaptainEffectivePolicy, buildCaptainToolRequestSet } from "../../../../../server/captain/captainToolSet";
import { applyQueuedCommand, startTurn, submitCommand } from "../../../../../storage";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// REFACTOR-ASYNC-20261113 / WP22: removing the hidden built-in also removes its runtime capability.
async function open() {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	const context = createAppServerContextWithoutCaptain({
		db, sessionId: db.session.session_id, ids: createDeterministicIdSource("sleep-removal"),
		now: () => clock.tick(), model: { provider_id: "fake", model_id: "unused" }, adapter: new FakeProviderAdapter(),
	});
	return { db, context, service: context.toolInvocationService! };
}

describe("sleep is no longer a built-in tool", () => {
	it("has no registered spec", async () => {
		const { context, service } = await open();
		try { expect(service.getSpec("tool:sleep")).toBeUndefined(); }
		finally { await context.agentRuntime?.stop(); }
	});

	it("has no runtime capability or registered catalog entry", async () => {
		const { context, service } = await open();
		try {
			expect(context.toolRuntimeManifest!.capabilities.map((entry) => entry.capability_id)).not.toContain("runtime.sleep");
			expect(context.toolRuntimeManifest!.tool_ids).not.toContain("tool:sleep");
			expect(service.listSpecs().map((spec) => spec.tool_id)).not.toContain("tool:sleep");
		} finally { await context.agentRuntime?.stop(); }
	});

	it.each(["captain_agent", "teammate", "ordinary_agent", "nimbling_agent"] as const)("supplies no sleep tool to %s inside or outside a Flow", async (actorKind) => {
		const { context, service } = await open();
		try {
			const effectivePolicy = createCaptainEffectivePolicy();
			const specs = service.listSpecs().map(({ tool_id: id, ...spec }) => ({ id, ...spec }));
			for (const insideFlow of [false, true]) {
				const visible = buildModelVisibleAbilities({ effectivePolicy, actorKind, nodeKind: "AINode", graphNodeId: "worker",
					...(insideFlow ? { flowRunId: "flow", nodeRunId: "visit" } : {}), toolCatalog: { specs } });
				expect(visible.toolIds).not.toContain("tool:sleep");
			}
			const captainToolSet = buildCaptainToolRequestSet({ service, effectivePolicy, fileSystem: { defaultCwd: context.db.session.project_root } });
			expect(captainToolSet.modelTools.map((tool) => tool.id)).not.toContain("tool:sleep");
		} finally { await context.agentRuntime?.stop(); }
	});

	it("refuses the retired name as an unknown tool without starting a wait", async () => {
		const { db, context, service } = await open();
		try {
			await context.agentRuntime?.stop();
			const now = context.now!;
			const accepted = submitCommand(db, { command_type: "captain.send_message", client_command_id: "retired_input",
				conversation_id: "conversation_captain", input: { text: "Exercise an unknown direct tool name." }, now: now() });
			if (accepted.kind !== "accepted") throw new Error(`Input not accepted: ${accepted.kind}`);
			applyQueuedCommand(db, accepted.command.command_id, { turn_id: "turn_retired" }, now());
			startTurn(db, "turn_retired", now());
			const execution = await service.execute({ tool_id: "tool:sleep", input: { duration_ms: 1000 }, surface: "test",
				tool_invocation_id: "retired_call", operation_id: "retired_call", provenance: { session_id: db.session.session_id,
					actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: "turn_retired" } });
			expect(execution.result).toMatchObject({ ok: false, error: { code: "tool_not_found", retryable: false } });
			expect(db.sqlite.prepare("SELECT operation_status, outcome FROM operations WHERE operation_id=?").get(execution.operation_id))
				.toEqual({ operation_status: "finished", outcome: "invalid" });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM model_calls").get()).toEqual({ n: 0 });
		} finally { await context.agentRuntime?.stop(); }
	});
});
