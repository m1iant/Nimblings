import { describe, expect, it, vi } from "vitest";
import { postSessionStopRoute } from "../../../../../server";
import { createCaptainInteractionService } from "../../../../../server/captain/captainInteractions";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { readSessionExecutionStateSync } from "../../../../../storage";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { ExecutionIntentionalYieldError } from "../../../../../execution";
import { createGraphFixtureBuilder } from "../../../../support";
import { graphSourceArgs } from "../../../../support/builders/graphSource";
import { admitSteer } from "../../../../support/fixtures/steerRuntime.support";
import { prepareSessionRuntimeStartup, readExactRetryChildTurnIdSync } from "../../../../../storage";

function gate() {
	let release!: () => void;
	const wait = new Promise<void>(resolve => { release = resolve; });
	return { wait, release };
}
function control(world: AsyncKeepWorld, action: "pause" | "continue", sequence: number) {
	return postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: `owner-control-${action}`, payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } },
	});
}

describe("Captain model-turn owner acceptance", () => {
	it.each(["", " \t\r\n"])("records empty final text %j as model_empty_response without retrying", async text => {
		await withAsyncKeepWorld({ tag: "captain-empty-response", script: () => ({ text }) }, async world => {
			const result = await world.sendCaptain("Return one final answer", "captain-empty-response");
			await world.waitForCaptainIdle();
			expect(result.body).toMatchObject({ status: "failed", error: { message: "The model returned no final text or tool calls." } });
			expect(await world.turns()).toMatchObject([{ status: "failed" }]);
			const turnId = world.model.requests[0]!.turnId!;
			const terminal = world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=?").all(turnId) as { payload_json: string }[];
			expect(terminal.map(row => JSON.parse(row.payload_json))).toEqual([{ status: "failed", diagnostics: { code: "model_empty_response", message: "The model returned no final text or tool calls." } }]);
			expect(world.model.requests).toHaveLength(1);
		});
	});

	it("initialization retains its original zero-delay timer before resolving project context", async () => {
		await withAsyncKeepWorld({ tag: "owner-initialize-timer", script: () => ({ text: "done" }) }, async world => {
			const timer = vi.spyOn(globalThis, "setTimeout");
			try {
				await world.sendCaptain("Retain the initialization timer", "initialize-timer");
				expect(timer.mock.calls.filter(call => call[1] === 0)).toHaveLength(1);
			} finally { timer.mockRestore(); }
		});
	});

	it("real compaction rebuild retains retry ancestry and pending repair, while outer Guide continuation initializes anew", async () => {
		let world!: AsyncKeepWorld, projects = 0, seeded = false, created = false, refused = false, repaired = false, guided = false, compacted = false;
		const source = (bad: boolean) => graphSourceArgs({ name: "Rebuild repair", execution_profile: { rerun: "safe", recovery: "resume", reason: "acceptance" },
			draft_graph: createGraphFixtureBuilder().start("start_1").typeScriptNode("work_1", { code: bad ? 'const n: number = "bad"; return n;' : 'return "fixed";' })
				.aiNode("after_1", { initial_prompt: "Finish the work", context_mode: "fresh" }).end("end_1").edge("in", "start_1", "work_1").edge("middle", "work_1", "after_1").edge("out", "after_1", "end_1").build(),
		}).source;
		await withAsyncKeepWorld({ tag: "owner-rebuild-state", contextOptions: { projectContextProvider: () => { projects++; return undefined; } }, script: call => {
			if (!seeded) { seeded = true; return { text: "Earlier completed context to summarize during the later retry" }; }
			if (call.request.input.some(item => item.title === "Context checkpoint request")) { compacted = true; return { text: "Retain the rejected Graph candidate and the original retry input." }; }
			if (!created) { created = true; return { tools: [{ tool_call_id: "ancestor-rejected-create", tool_id: "tool:graph.create", arguments_json: { source: source(true) } }] }; }
			if (!refused) { refused = true; return { fail: { code: "provider_context_length", message: "Force one real context checkpoint" } }; }
			if (!repaired) {
				expect(compacted).toBe(true);
				expect(projects).toBe(3); // Prelude, A and B initialize once each; inner rebuild does not.
				expect(call.request.input.some(item => item.title === "Unfinished Graph repair")).toBe(true);
				repaired = true;
				const rejected = world.db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:graph.create'").get() as { tool_invocation_id: string };
				return { tools: [{ tool_call_id: "repair-after-rebuild", tool_id: "tool:graph.update", arguments_json: { base: rejected.tool_invocation_id, source: source(false) } }] };
			}
			if (!guided) { guided = true; admitSteer(world.db, call.turnId!, "owner-outer-guide", "OUTER-GUIDE-REINITIALIZES"); }
			return { text: "Saved after rebuild and Guide" };
		} }, async current => {
			world = current;
			// Use the real lifecycle owner to record an epoch; reopenRecovered samples its loss and creates the retry boundary.
			prepareSessionRuntimeStartup(world.db, world.now());
			await world.sendCaptain("Earlier context", "owner-prelude");
			const service = world.context.toolInvocationService!, execute = service.execute.bind(service);
			service.execute = async input => { const result = await execute(input); throw new ExecutionIntentionalYieldError("Safe boundary after actual rejected candidate"); };
			await world.sendCaptain("REBUILD-ORIGINAL-INPUT", "owner-ancestor");
			const prelude = world.model.requests[0]!.turnId!, a = world.model.requests[1]!.turnId!;
			await world.reopenRecovered();
			const receipt = await world.context.captainInteractionService!.controlTurn!({ action: "resume", turnId: a, conversationId: "conversation_captain", clientCommandId: "owner-retry", requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" } });
			expect(receipt.status, JSON.stringify(receipt)).toBe("completed");
			if (receipt.status !== "completed") throw new Error(JSON.stringify(receipt));
			const b = readExactRetryChildTurnIdSync(world.db, receipt.command_id, a)!;
			await world.waitForCaptainIdle();
			expect((await world.turns()).find(turn => turn.turn_id === b)?.status).toBe("completed");
			expect(projects).toBe(4); // Outer Guide restarts the entry and resolves its baseline again.
			expect(world.db.sqlite.prepare("SELECT turn_id,retry_of_turn_id FROM turns ORDER BY turn_ordinal").all()).toEqual([{ turn_id: prelude, retry_of_turn_id: null }, { turn_id: a, retry_of_turn_id: null }, { turn_id: b, retry_of_turn_id: a }]);
			expect(world.db.sqlite.prepare("SELECT tool_id FROM tool_invocations ORDER BY rowid").all()).toEqual([{ tool_id: "tool:graph.create" }, { tool_id: "tool:graph.update" }]);
			expect(world.model.requests.filter(call => call.request.input.some(item => item.title === "Context checkpoint request"))).toHaveLength(1);
			expect(world.model.requests.at(-1)!.request.input.filter(item => item.text.includes("OUTER-GUIDE-REINITIALIZES"))).toHaveLength(1);
		});
	});
	for (const late of ["model", "tool"] as const) it(`Stop fences an uncooperative late ${late} result without another old-Turn ModelCall`, async () => {
		const held = gate(), entered = gate();
		await withAsyncKeepWorld({ tag: `owner-stop-${late}`, script: async call => {
			if (late === "model") { entered.release(); await held.wait; }
			return call.turnRequest === 1 ? { tools: [{ tool_call_id: "late-read", tool_id: "tool:file.list", arguments_json: { path: "." } }] } : { text: "done" };
		} }, async world => {
			const service = world.context.toolInvocationService!;
			const execute = service.execute.bind(service);
			if (late === "tool") service.execute = async input => {
				const result = await execute(input);
				entered.release(); await held.wait;
				return result;
			};
			const sent = world.sendCaptain("Hold the old result", "owner-stop");
			try {
				await entered.wait;
				const turn = world.model.requests[0]!.turnId!;
				expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("owner-stop-command"))).body).toMatchObject({ status: "applied" });
				await sent;
				const before = world.db.sqlite.prepare("SELECT model_call_id FROM model_calls WHERE turn_id=? ORDER BY call_ordinal").all(turn);
				expect(before).toHaveLength(1);
				held.release();
				await world.waitForCaptainIdle();
				// A subsequent admitted Turn proves that the old result has had a chance to settle.
				await world.sendCaptain("A distinct new input", "owner-next");
				expect(world.db.sqlite.prepare("SELECT model_call_id FROM model_calls WHERE turn_id=? ORDER BY call_ordinal").all(turn)).toEqual(before);
				expect(world.model.requests.filter(call => call.turnId === turn)).toHaveLength(1);
			} finally { held.release(); await sent; }
		});
	});

	it("Pause before the first checkpoint admits zero requests and Continue admits exactly one", async () => {
		const providerEntered = gate(), providerRelease = gate();
		await withAsyncKeepWorld({ tag: "owner-pause-initialize", contextOptions: { projectContextProvider: async () => {
			providerEntered.release(); await providerRelease.wait; return undefined;
		} }, script: () => ({ text: "after Continue" }) }, async world => {
			const sent = world.sendCaptain("Pause before entry checkpoint", "owner-pause");
			try {
				await providerEntered.wait;
				expect((await control(world, "pause", 0)).body).toMatchObject({ status: "completed" });
				providerRelease.release();
				await waitUntil(() => readSessionExecutionStateSync(world.db).status === "paused", "the first Captain checkpoint");
				expect(world.model.requests).toHaveLength(0);
				expect((await control(world, "continue", 1)).body).toMatchObject({ status: "completed" });
				await sent;
				expect(world.model.requests).toHaveLength(1);
			} finally { providerRelease.release(); await sent; }
		});
	});

	it.each(["missing-service", "provider-throw", "provider-reject"] as const)("persists the %s initialization failure before returning the route response", async failure => {
		const message = failure === "missing-service" ? "Captain Agent service is not configured." : `initialize ${failure}`;
		const error = new Error(message);
		let providerCalls = 0;
		await withAsyncKeepWorld({
			tag: `owner-${failure}`,
			contextOptions: {
				projectContextProvider: () => {
					providerCalls++;
					if (failure === "provider-throw") throw error;
					return Promise.reject(error);
				},
			},
			script: () => ({ text: "must not call" }),
		}, async world => {
			if (failure === "missing-service") {
				world.context.captainInteractionService!.dispose!();
				world.context.captainInteractionService = createCaptainInteractionService({
					context: world.context, ids: world.ids, now: world.now,
				});
			}
			const response = await world.sendCaptain("Initialize failure", "owner-initialize-failure");
			const diagnostics = { code: "captain_user_message_failed", message };
			expect(response).toMatchObject({ http_status: 200, body: { status: "failed", error: diagnostics } });

			const turns = world.db.sqlite.prepare("SELECT turn_id, status FROM turns").all() as { turn_id: string; status: string }[];
			expect(turns).toEqual([{ turn_id: expect.any(String), status: "failed" }]);
			const terminal = world.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='turn.terminal' AND subject_id=?")
				.all(turns[0]!.turn_id) as { payload_json: string }[];
			expect(terminal.map(row => JSON.parse(row.payload_json))).toEqual([{ status: "failed", diagnostics }]);
			expect(world.db.sqlite.prepare("SELECT model_call_id FROM model_calls").all()).toEqual([]);
			expect(world.model.requests).toHaveLength(0);
			expect(providerCalls).toBe(failure === "missing-service" ? 0 : 1);
		});
	});
});
