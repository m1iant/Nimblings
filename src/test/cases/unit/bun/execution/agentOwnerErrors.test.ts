import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { TurnPhaseGenerator, ModelTurnLoopOwner } from "../../../../../turnLoop/modelTurnLoop";
import { createAINodeExecutionServices } from "../../../../../execution";
import { ensureTeammateConversation, ensureCaptainActorConversation, prepareSessionRuntimeStartup, submitAgentDirectMessage, terminalizeTurn } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { KeepModelAdapter } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition, teammateRegistryFor, cleanupFlowRuntimeFixtures, freshDb, one } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";
import type { AnyToolHandler } from "../../../../../tools";

const fault = vi.hoisted(() => ({
	phase: "", mode: "throw" as "throw" | "reject", injected: 0,
	error: new Error("owner phase fault"), beforeThrow: undefined as undefined | (() => void),
}));
// The external old-loop proof inserts only fault delivery at the same A3/A4/... entries.
// Both versions run these same assertions and real storage/lane/runtime dependencies.
Reflect.set(globalThis, Symbol.for("nimblings.test.agent-owner-fault"), fault);
afterAll(() => { Reflect.deleteProperty(globalThis, Symbol.for("nimblings.test.agent-owner-fault")); });

vi.mock("../../../../../turnLoop/modelTurnLoop", async importOriginal => {
	const actual = await importOriginal<typeof import("../../../../../turnLoop/modelTurnLoop")>();
	return { ...actual, runModelTurn<R, M>(owner: ModelTurnLoopOwner<R, M>): Promise<R> {
		const method = fault.phase === "enterRound" ? "enterRoundTail" : fault.phase + "Body";
		const original = Reflect.get(owner, method);
		if (fault.phase && typeof original === "function") {
			// Fault the actual phase body independently of its production catch.
			// Removing the wrapper leaves this fault in place and makes it escape.
			Reflect.set(owner, method, function* (...args: unknown[]): TurnPhaseGenerator<unknown> {
				if (fault.injected++ === 0) {
					fault.beforeThrow?.();
					if (fault.mode === "reject") yield* actual.wait(Promise.reject(fault.error));
					else throw fault.error;
				}
				return yield* original.apply(owner, args);
			});
		}
		return actual.runModelTurn(owner);
	} };
});

afterEach(async () => {
	fault.phase = ""; fault.injected = 0; fault.beforeThrow = undefined;
	vi.restoreAllMocks();
	await cleanupFlowRuntimeFixtures();
});

const probeTool: AnyToolHandler = {
	spec: { tool_id: "tool:owner.probe", display_name: "Owner probe", description: "Return a test-owned value.", input_schema: { type: "object", additionalProperties: false }, kind: "builtin", mutating: false, source: { component: "tools", ref: "owner.probe" } },
	execute: () => ({ ok: true, summary: "probe completed" }),
};

async function fixture(skillCandidateProvider?: Parameters<typeof createAINodeExecutionServices>[0]["agentSkillCandidateProvider"], responseText?: string) {
	const db = await freshDb("agent_owner_errors");
	const clock = createDeterministicClock({ now: "2026-11-17T00:00:00.000Z", step_ms: 1 });
	const now = () => clock.tick();
	prepareSessionRuntimeStartup(db, now());
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: now() });
	const teammate = teammateDefinition("owner-probe", "Answer the probe.");
	const owner = ensureTeammateConversation(db, { teammate_id: teammate.id, name: teammate.name, created_at: now() });
	const adapter = new KeepModelAdapter(call => responseText !== undefined ? { text: responseText } : call.turnRequest === 1
		? { tools: [{ tool_call_id: "call_owner_probe", tool_id: probeTool.spec.tool_id, arguments_json: {} }] }
		: { text: "Probe completed." });
	const services = createAINodeExecutionServices({ db, ids: createDeterministicIdSource("owner-probe"), now,
		model: { provider_id: adapter.id, model_id: "owner-probe" }, adapter,
		teammateRegistry: teammateRegistryFor(teammate), teammateIdleRuntime: noHostProcesses,
		extraHandlers: [probeTool], agentSkillCandidateProvider: skillCandidateProvider,
	});
	const submitted = submitAgentDirectMessage({ db, conversationId: owner.conversation_id, clientCommandId: "owner-probe-message", text: "PROBE TASK", at: now() });
	if (!submitted.turnId) throw new Error("Probe did not create a real direct-chat Turn");
	const runtime = services.agentRuntime;
	const release = vi.spyOn(runtime.teammateLane, "release");
	const forget = vi.spyOn(runtime.teammateLane, "forget");
	const terminal = () => JSON.parse(one<{ payloads: string }>(db, "SELECT json_group_array(json(payload_json)) AS payloads FROM (SELECT payload_json FROM events WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.terminal' ORDER BY event_seq)", submitted.turnId!).payloads);
	return { db, now, turnId: submitted.turnId, runtime, release, forget, terminal, adapter };
}

function expectFailed(f: Awaited<ReturnType<typeof fixture>>, message: string) {
	expect(one(f.db, "SELECT status FROM turns WHERE turn_id=?", f.turnId)).toEqual({ status: "failed" });
	expect(f.terminal()).toEqual([{ status: "failed", diagnostics: { code: "agent_runtime_exception", message } }]);
	expect(f.release).toHaveBeenCalledWith(f.turnId);
	expect(f.forget).toHaveBeenCalledWith(f.turnId);
}

describe("normalized Agent owner error boundaries", () => {
	it.each(["", " \t\r\n"])("records empty final text %j as model_empty_response without retrying", async text => {
		const f = await fixture(undefined, text);
		try {
			expect(await f.runtime.drainTurn(f.turnId)).toEqual({ turnId: f.turnId, status: "failed" });
			expect(f.terminal()).toEqual([{ status: "failed", diagnostics: { code: "model_empty_response", message: "The model returned no final text or tool calls." } }]);
			expect(f.adapter.requests).toHaveLength(1);
			expect(f.release).toHaveBeenCalledWith(f.turnId);
			expect(f.forget).toHaveBeenCalledWith(f.turnId);
		} finally { await f.runtime.stop(); }
	});

	for (const phase of ["enterRound", "prepareRound", "beforeModel", "obtainResponse", "afterResponse", "inspect", "runTools"]) {
		it.each(["throw", "reject"] as const)(`${phase} keeps the old round catch for %s`, async mode => {
			const f = await fixture();
			fault.phase = phase; fault.mode = mode; fault.error = new Error(`${phase}/${mode}`);
			try {
				expect(await f.runtime.drainTurn(f.turnId)).toEqual({ turnId: f.turnId, status: "failed" });
				expect(fault.injected).toBe(1);
				expectFailed(f, fault.error.message);
			} finally { await f.runtime.stop(); }
		});
	}

	it.each(["throw", "reject"] as const)("real skill provider %s releases the lane and records the same failure", async mode => {
		const error = new Error(`skill provider/${mode}`);
		const f = await fixture(() => { if (mode === "throw") throw error; return Promise.reject(error); });
		try {
			expect(await f.runtime.drainTurn(f.turnId)).toMatchObject({ status: "failed" });
			expectFailed(f, error.message);
			expect(f.adapter.requests).toHaveLength(0);
		} finally { await f.runtime.stop(); }
	});

	it.each(["throw", "reject"] as const)("lane acquisition %s stays outside the round catch", async mode => {
		const f = await fixture();
		const error = new Error(`lane acquisition/${mode}`);
		vi.spyOn(f.runtime.teammateLane, "acquire").mockImplementation(() => { if (mode === "throw") throw error; return Promise.reject(error); });
		await expect(f.runtime.drainTurn(f.turnId)).rejects.toBe(error);
		expect(f.terminal()).toEqual([]);
		expect(f.release).not.toHaveBeenCalled();
		expect(f.forget).not.toHaveBeenCalled();
		await expect(f.runtime.stop()).rejects.toBeInstanceOf(AggregateError);
	});

	it("rethrows the original error for an already terminal, non-cancelled Turn", async () => {
		const f = await fixture();
		fault.phase = "prepareRound"; fault.mode = "throw"; fault.error = new Error("terminal non-cancelled error");
		fault.beforeThrow = () => terminalizeTurn(f.db, { turn_id: f.turnId, status: "completed", terminal_at: f.now() });
		await expect(f.runtime.drainTurn(f.turnId)).rejects.toBe(fault.error);
		expect(fault.injected).toBe(1);
		expect(f.terminal()).toEqual([{ status: "completed" }]);
		expect(f.release).toHaveBeenCalledWith(f.turnId);
		expect(f.forget).not.toHaveBeenCalled();
		await expect(f.runtime.stop()).rejects.toBeInstanceOf(AggregateError);
	});
});
