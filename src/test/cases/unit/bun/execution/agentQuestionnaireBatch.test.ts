import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "../../../../../core";
import type { ModelToolCall } from "../../../../../model";
import type { AnyToolHandler, ToolExecutionProvenance } from "../../../../../tools";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest, type KeepReply } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { heldSessionControl } from "../../../../support/fixtures/server/interruptHeldNotice.support";
import { resumeRecoveredCaptainAndAgentWork } from "../../../../../server/bootstrap/start";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";

const CODE = "input_request_mixed_batch_invalid";
const MESSAGE = "No tool handlers ran. Send tool:user.input_request alone in its own response, after any other tools have returned.";
const PROBE = "tool:questionnaire_batch_probe";
const origins = ["teammate-direct", "nimbling-direct", "teammate-spawned", "nimbling-spawned"] as const;
type Origin = typeof origins[number];
const question = (id: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:user.input_request", arguments_json: questionnaireArgs(`Question ${id}`) });
const probe: ModelToolCall = { tool_call_id: "ordinary", tool_id: PROBE, arguments_json: {} };
const spawn: ModelToolCall = { tool_call_id: "nested_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Never admitted", mode: "background", target: { kind: "new" } } };

type Scene = { world: AsyncKeepWorld; first: KeepRequest; executions: () => number };
async function withAgent(origin: Origin, calls: ModelToolCall[], run: (scene: Scene) => Promise<void>, options: {
	spawnPolicy?: JsonValue;
	beforeRelease?: (world: AsyncKeepWorld, first: KeepRequest) => Promise<void>;
	afterRelease?: () => Promise<void>;
} = {}) {
	let executions = 0, emitted = false, captainSpawned = false;
	const handler: AnyToolHandler = {
		spec: { tool_id: PROBE, display_name: "Count actual handler calls", description: "Increment a real in-memory counter.",
			input_schema: { type: "object", additionalProperties: false }, kind: "builtin", mutating: true, source: { component: "tools", ref: "questionnaire-batch-counter" } },
		execute() { executions++; return { ok: true, summary: `Actual handler execution ${executions}` }; },
	};
	await withAsyncKeepWorld({ tag: `questionnaire-batch-${origin}`, teammates: [teammateDefinition("reviewer", "Ask or finish.")],
		contextOptions: { extraCapabilities: [{ capability_id: "questionnaire-batch-probe", display_name: "Counter", phase: "phase2", handlers: [handler] }] },
		script: (call): KeepReply => {
			if (call.actorId === "actor_captain") { if (captainSpawned) return { text: "Captain finished." }; captainSpawned = true; return { tools: [{ tool_call_id: "captain_spawn", tool_id: "tool:agent.spawn", arguments_json: {
				prompt: "Ask or finish.", mode: "background", ...(options.spawnPolicy ? { requested_ability_policy: options.spawnPolicy } : {}), target: origin === "teammate-spawned" ? { kind: "teammate", teammate_id: "reviewer" } : { kind: "new" },
			} }] }; }
			if (!emitted) { emitted = true; return { tools: calls }; }
			return { text: "Agent continued and finished." };
		},
	}, async world => {
		const held = world.model.holdRequest(call => call.actorId !== "actor_captain");
		let captain: ReturnType<AsyncKeepWorld["sendCaptain"]> | undefined;
		try {
			if (origin === "teammate-direct") await world.sendTeammate("reviewer", "Start the questionnaire test.");
			else if (origin === "nimbling-direct") {
				const created = await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/nimblings`,
					body: JSON.stringify({ client_command_id: "create-nimbling", payload: {} }) });
				const owner = JSON.parse(created.body) as { status: string; conversation_id: string };
				expect(owner.status).toBe("created");
				await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/conversations/${owner.conversation_id}/agent-messages`,
					body: JSON.stringify({ client_command_id: "message-nimbling", payload: { message: "Start the questionnaire test." } }) });
			} else captain = world.sendCaptain("Delegate the questionnaire test.");
			const first = await held.entered;
			expect(world.db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(first.actorId!)).toEqual({ actor_kind: origin.startsWith("teammate") ? "teammate" : "nimbling" });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns WHERE child_turn_id=?").get(first.turnId!)).toEqual({ n: origin.endsWith("spawned") ? 1 : 0 });
			await options.beforeRelease?.(world, first);
			held.release(); await captain;
			if (options.afterRelease) await options.afterRelease();
			else await world.waitForAgentsIdle();
			await world.waitForCaptainIdle();
			await run({ world, first, executions: () => executions });
		} finally { held.release(); await captain; }
	});
}

function nextRequest(world: AsyncKeepWorld, first: KeepRequest) {
	const requests = world.model.requests.filter(call => call.turnId === first.turnId);
	expect(requests).toHaveLength(2);
	return requests[1]!;
}
function refusal(world: AsyncKeepWorld, call: KeepRequest, id: string) {
	const items = call.request.input.filter(item => item.tool_result?.toolCallId === id);
	expect(items).toHaveLength(1);
	expect(items[0]!.tool_result!.ok).toBe(false);
	const stored = world.db.sqlite.prepare("SELECT tool.error_json FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE item.producer_turn_id=? AND json_extract(item.json_body, '$.model_tool_call_id')=?").get(call.turnId!, id) as { error_json: string };
	const error = JSON.parse(stored.error_json) as { code: string; message: string; retryable: boolean };
	expect(items[0]!.tool_result!.modelText).toContain(error.code);
	expect(items[0]!.tool_result!.modelText).toContain(error.message);
	return error;
}
function noQuestion(world: AsyncKeepWorld) {
	expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM input_requests").get()).toEqual({ n: 0 });
}
function completed(world: AsyncKeepWorld, first: KeepRequest) {
	expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(first.turnId!)).toEqual({ status: "completed" });
}

// Old code reaches waiting_input in these priority controls. Answer it through
// the real boundary so the controls pass on both sides of the admission fix.
async function answerPendingQuestion(world: AsyncKeepWorld, first: KeepRequest) {
	const request = world.db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string } | undefined;
	if (!request) return;
	expect(await world.context.executionControlService!.answerInputRequest({ inputRequestId: request.input_request_id, answer: "Yes", clientCommandId: world.ids.next("answer"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
	await world.context.agentRuntime!.drainTurn(first.turnId!); await world.waitForAgentsIdle();
}

describe("Normalized Agent questionnaire batch admission", () => {
	it.each([
		{ kind: "single", calls: [probe] },
		{ kind: "spawn batch", calls: [spawn, question("q")] },
	])("keeps the actual Agent Actor provenance at the tool service ($kind)", async ({ calls }) => {
		const provenances: ToolExecutionProvenance[] = [];
		let restore = () => {};
		try {
			await withAgent("teammate-direct", calls, async ({ world, first }) => {
				completed(world, first);
				expect(provenances).toHaveLength(calls.length);
				for (const provenance of provenances) expect(provenance).toMatchObject({
					session_id: world.context.sessionId,
					actor_id: first.actorId,
					conversation_id: first.request.provenance!.conversation_id,
					turn_id: first.turnId,
				});
			}, { beforeRelease: async world => {
				const service = world.context.toolInvocationService!;
				const execute = service.execute.bind(service);
				const spy = vi.spyOn(service, "execute").mockImplementation(input => {
					provenances.push(input.provenance);
					return execute(input);
				});
				restore = () => spy.mockRestore();
			} });
		} finally { restore(); }
	});

	for (const origin of origins) {
		for (const [order, calls] of [ ["question-first", [question("q1"), probe]], ["question-last", [probe, question("q1")]], ["two-questions", [question("q1"), question("q2")]] ] as const) {
			it(`${origin}: refuses every call of ${order} before any handler or InputRequest`, async () => {
				await withAgent(origin, [...calls], async ({ world, first, executions }) => {
					expect(first.request.tools?.map(tool => tool.id)).toEqual(expect.arrayContaining([...new Set(calls.map(call => call.tool_id))]));
					expect(executions()).toBe(0);
					noQuestion(world); completed(world, first);
					const next = nextRequest(world, first);
					for (const call of calls) expect(refusal(world, next, call.tool_call_id)).toEqual({ code: CODE, message: MESSAGE, retryable: false });
					expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE source_model_call_id IN (SELECT model_call_id FROM model_calls WHERE turn_id=?)").get(first.turnId!)).toEqual({ n: calls.length });
				});
			});
		}

		it(`${origin}: executes the counting ordinary handler when sent alone`, async () => {
			await withAgent(origin, [probe], async ({ world, first, executions }) => {
				expect(executions()).toBe(1); noQuestion(world); completed(world, first);
				expect(nextRequest(world, first).request.input.find(item => item.tool_result?.toolCallId === "ordinary")!.tool_result!.ok).toBe(true);
			});
		});

		it(`${origin}: a single questionnaire waits and can be answered`, async () => {
			await withAgent(origin, [question("single")], async ({ world, first, executions }) => {
				const request = world.db.sqlite.prepare("SELECT input_request_id,status FROM input_requests").get() as { input_request_id: string; status: string };
				expect(request.status).toBe("pending");
				expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(first.turnId!)).toEqual({ status: "waiting_input" });
				expect(world.model.requests.filter(call => call.turnId === first.turnId)).toHaveLength(1);
				expect(await world.context.executionControlService!.answerInputRequest({ inputRequestId: request.input_request_id, answer: "Yes", clientCommandId: world.ids.next("answer"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
				// Answer persistence and Agent admission are the boundary here. Delegated
				// answer auto-driving belongs to plan fourteen A, on another branch.
				await world.context.agentRuntime!.drainTurn(first.turnId!); await world.waitForAgentsIdle();
				completed(world, first); expect(executions()).toBe(0);
				expect(nextRequest(world, first).request.input.find(item => item.tool_result?.toolCallId === "single")!.tool_result).toMatchObject({ ok: true, structured: { kind: "user.input_response", answer_text: "Yes" } });
			});
		});
	}

	it.each(["teammate-direct", "nimbling-direct"] as const)("%s: keeps the full request-local visibility refusal ahead of ordinary admission", async origin => {
		await withAgent(origin, [{ tool_call_id: "hidden", tool_id: "tool:questionnaire_batch_prob", arguments_json: {} }, question("after-hidden")], async ({ world, first, executions }) => {
			await answerPendingQuestion(world, first);
			expect(refusal(world, nextRequest(world, first), "hidden")).toEqual({ code: "tool_not_visible", retryable: false, message: "Tool tool:questionnaire_batch_prob is not one of your tools (did you mean tool:questionnaire_batch_probe or tool:captain.reminder_set?). Call only the tools listed in this request." });
			expect(executions()).toBe(0); completed(world, first);
		});
	});

	it("keeps argument-policy denial ahead of executing a visible tool", async () => {
		const policy = { id: "read-only-shell", shell: { commands: { allow: ["printf allowed"] } } };
		await withAgent("teammate-spawned", [{ tool_call_id: "denied", tool_id: "tool:shell.exec", arguments_json: { command: "printf forbidden" } }, question("after-policy")], async ({ world, first, executions }) => {
			expect(first.request.tools?.some(tool => tool.id === "tool:shell.exec")).toBe(true);
			await answerPendingQuestion(world, first);
			expect(refusal(world, nextRequest(world, first), "denied")).toEqual({ code: "shell_command_denied", message: "Not run: this task from Captain does not allow you to run this Shell command. Allowed commands here: printf allowed.", retryable: false });
			expect(executions()).toBe(0); completed(world, first);
		}, { spawnPolicy: policy });
	});

	it.each(["teammate-direct", "nimbling-direct"] as const)("%s: preserves spawn mixed-batch precedence over questionnaire", async origin => {
		await withAgent(origin, [spawn, question("q")], async ({ world, first, executions }) => {
			const next = nextRequest(world, first);
			const code = origin === "teammate-direct" ? "agent_spawn_mixed_batch_invalid" : "agent_spawn_nimbling_parent_denied";
			for (const id of ["nested_spawn", "q"]) expect(refusal(world, next, id).code).toBe(code);
			expect(executions()).toBe(0); noQuestion(world); completed(world, first);
		});
	});
	it("recovers only the pending suffix of a durable mixed batch, preserving its earlier refusal byte for byte", async () => {
		let restore = () => {};
		let paused = false;
		try {
			await withAgent("teammate-direct", [{ tool_call_id: "historical", tool_id: "tool:missing", arguments_json: {} }, probe, question("remaining")], async ({ world, first, executions }) => {
				const historical = (owner: AsyncKeepWorld) => owner.db.sqlite.prepare(`SELECT tool.* FROM tool_invocations tool
					JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
					WHERE item.producer_turn_id=? AND json_extract(item.json_body,'$.model_tool_call_id')='historical'`).get(first.turnId!);
				const before = historical(world);
				expect(before).toMatchObject({ error_json: expect.stringContaining("tool_not_visible") });
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: 1 });
				const copy = await world.snapshotAndRecover(() => ({ text: "Recovered Agent completed." }));
				await heldSessionControl(copy, "continue");
				await resumeRecoveredCaptainAndAgentWork(copy.context, copy.recovery); await copy.waitForAgentsIdle();
				expect(historical(copy)).toEqual(before);
				expect(executions()).toBe(0); noQuestion(copy); completed(copy, first);
				expect(copy.model.requests).toHaveLength(1);
				for (const id of ["ordinary", "remaining"]) expect(refusal(copy, copy.model.requests[0]!, id)).toEqual({ code: CODE, message: MESSAGE, retryable: false });
				expect(refusal(copy, copy.model.requests[0]!, "historical").code).toBe("tool_not_visible");
				expect(copy.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: 3 });
			}, { afterRelease: async () => { await expect.poll(() => paused).toBe(true); }, beforeRelease: async world => {
				const service = world.context.toolInvocationService!;
				const execute = service.execute.bind(service);
				const spy = vi.spyOn(service, "execute").mockImplementation(async input => {
					const result = await execute(input);
					if (input.model_tool_call_id === "historical") { await heldSessionControl(world, "pause"); paused = true; }
					return result;
				});
				restore = () => spy.mockRestore();
			} });
		} finally { restore(); }
	});

});
