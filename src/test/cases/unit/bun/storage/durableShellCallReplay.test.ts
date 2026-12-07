import { describe, expect, it } from "vitest";

import { validateJsonSchemaLite } from "../../../../../core";
import { createAINodeExecutionServices } from "../../../../../execution";
import { generateDurableModel, type AdapterStreamInput, type ModelStreamEvent, type ModelToolCall } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createStorageModelCallPersistence,
	ensureTeammateConversation,
	readLatestDurableModelResponse,
	startTurn,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// A background shell call the model made is stored as the model wrote it (mode background, nothing added). When the host stops after the
// response is stored and before the ToolInvocation is registered, the call is read back and run again exactly as stored, and the tool
// accepts it. Current writer -> durable reader -> current tool.

class CallSourceAdapter extends FakeProviderAdapter {
	constructor(private readonly call: ModelToolCall) { super({ id: "durable-shell-source" }); }
	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield { kind: "tool_call_completed", tool_call: this.call };
		yield { kind: "completed", response: { status: "completed", tool_calls: [this.call], stop_reason: "tool_calls" } };
	}
}

async function setup() {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2030-01-01T03:00:00.000Z", step_ms: 1 });
	let executed = 0;
	const [shell] = createFakeShellToolHandlers();
	const counted = { ...shell!, execute: (input: never, context: never) => { executed++; return shell!.execute(input, context); } };
	const adapter = new FakeProviderAdapter({ id: "durable-shell-unused" });
	const services = createAINodeExecutionServices({
		db, adapter, model: { provider_id: adapter.id, model_id: "test" }, ids: createDeterministicIdSource("durable-shell"),
		now: () => clock.tick(), teammateRegistry: teammateRegistryFor(teammateDefinition("tester", "Tester")),
		teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
		extraHandlers: [counted as never],
	});
	const tester = ensureTeammateConversation(db, { teammate_id: "tester", created_at: clock.tick() });
	db.transaction((tx) => {
		appendAcceptedItemInTx(tx, { item_id: "item_t1", conversation_id: tester.conversation_id, item_kind: "user_input", text_body: "Work", created_at: clock.tick() });
		createTurnInTx(tx, { turn_id: "turn_t1", conversation_id: tester.conversation_id, input_item_id: "item_t1", actor_id: tester.actor_id, execution_teammate_id: "tester", created_at: clock.tick() });
	});
	startTurn(db, "turn_t1", clock.tick());
	const provenance = { session_id: db.session.session_id, actor_id: tester.actor_id, conversation_id: tester.conversation_id, turn_id: "turn_t1", model_call_id: "call_1" };
	return { db, clock, services, provenance, executed: () => executed };
}

async function storeCall(env: Awaited<ReturnType<typeof setup>>, args: Record<string, unknown>) {
	const toolCall = { tool_call_id: "tc_1", tool_id: "tool:shell.exec", arguments_json: args } as ModelToolCall;
	await generateDurableModel({
		request: {
			model: { provider_id: "durable-shell-source", model_id: "source" },
			input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: "call_1", priority: 7 }],
			provenance: { session_id: env.db.session.session_id, actor_id: env.provenance.actor_id, conversation_id: env.provenance.conversation_id, turn_id: "turn_t1" },
		},
		adapter: new CallSourceAdapter(toolCall),
		persistence: createStorageModelCallPersistence({ db: env.db, now: () => env.clock.tick() }),
		execution: { model_call_id: "call_1", operation_id: "call_1", owner_actor_id: env.provenance.actor_id },
	});
}

describe("a stored background shell call read back after a restart", () => {
	it("is stored and read back as the model wrote it, and runs once, with no ToolInvocation registered before", async () => {
		const env = await setup();
		await storeCall(env, { command: "true", mode: "background" });
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: 0 });
		const stored = env.db.sqlite.prepare("SELECT json_extract(json_body,'$.arguments_json') AS args FROM conversation_items WHERE item_kind='tool_call'").get() as { args: string };
		expect(JSON.parse(stored.args)).toEqual({ command: "true", mode: "background" });
		const durable = readLatestDurableModelResponse(env.db, "turn_t1");
		const pending = durable!.pendingToolCalls;
		expect(pending).toHaveLength(1);
		expect(pending[0]!.arguments_json).toEqual({ command: "true", mode: "background" });
		const result = (await env.services.toolInvocationService.invokeModelToolCall({
			tool_call: pending[0]!, surface: "agent_tool_call", effectivePolicy: createCaptainEffectivePolicy(), provenance: env.provenance as never,
		})).result as { ok: boolean; error?: { code?: string } };
		expect(result.error?.code).not.toBe("tool_input_schema_invalid");
		expect(result.ok).toBe(true);
		expect(env.executed()).toBe(1);
	});

	it.each([
		["the older writing", { command: "true", mode: "async" }],
		["the removed flag set to true", { command: "true", mode: "background", notify_on_exit: true }],
		["the removed flag set to false", { command: "true", mode: "background", notify_on_exit: false }],
	] as const)("keeps %s exactly as stored, and the tool refuses it when it is read back and run", async (ignoredLabel, args) => {
		const env = await setup();
		await storeCall(env, { ...args });
		const stored = env.db.sqlite.prepare("SELECT json_extract(json_body,'$.arguments_json') AS args FROM conversation_items WHERE item_kind='tool_call'").get() as { args: string };
		expect(JSON.parse(stored.args)).toEqual(args);
		const pending = readLatestDurableModelResponse(env.db, "turn_t1")!.pendingToolCalls;
		expect(pending).toHaveLength(1);
		expect(pending[0]!.arguments_json).toEqual(args);
		const result = (await env.services.toolInvocationService.invokeModelToolCall({
			tool_call: pending[0]!, surface: "agent_tool_call", effectivePolicy: createCaptainEffectivePolicy(), provenance: env.provenance as never,
		})).result as { ok: boolean; error?: { code?: string } };
		expect(result.ok).toBe(false);
		expect(result.error?.code).toBe("tool_input_schema_invalid");
		expect(env.executed()).toBe(0);
	});

	it("refuses the older writing and the removed flag when given directly to the schema", () => {
		const [shell] = createFakeShellToolHandlers();
		const schema = shell!.spec.input_schema;
		expect(validateJsonSchemaLite({ command: "true", mode: "background" }, schema)).toBeNull();
		expect(validateJsonSchemaLite({ command: "true", mode: "async" }, schema)).not.toBeNull();
		expect(validateJsonSchemaLite({ command: "true", mode: "background", notify_on_exit: true }, schema)).not.toBeNull();
		expect(validateJsonSchemaLite({ command: "true", mode: "background", notify_on_exit: false }, schema)).not.toBeNull();
	});
});
