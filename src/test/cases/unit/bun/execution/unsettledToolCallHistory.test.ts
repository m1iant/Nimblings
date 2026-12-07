import { describe, expect, it } from "vitest";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute } from "../../../../../server";
import { disposeCaptainReminderWatch } from "../../../../../server/runtime/reminderWatch";
import { resolveDefaultProductModelRuntimeConfig } from "../../../../../config";
import { HttpModelProviderAdapter } from "../../../../../model";
import { mcpCancellationToolResult } from "../../../../../mcp/cancellation";
import { TOOL_HOST_CLOSING_TEXT, TOOL_HOST_CLOSING_BEFORE_EXECUTION_TEXT, UNSETTLED_TOOL_CALL_STOPPED_TEXT } from "../../../../../prompts";
import { createStorageToolInvocationPersistence } from "../../../../../storage/operations/toolInvocationPersistence";
import { createToolCancellationController } from "../../../../../tools/cancellation";
import { createMcpToolHandlers } from "../../../../../tools/builtins/mcpTools";
import { createToolInvocationService } from "../../../../../tools/invocationService";
import { createToolRegistry } from "../../../../../tools/registry";
import type { ToolCancellationReason } from "../../../../../tools/types";
import { createDeterministicIdSource } from "../../../../support";
import { readCaptainCausalHistory, type CaptainCausalHistoryItem } from "../../../../../server/captain/captainCausalHistory";
import { readCaptainTurnProducedHistory } from "../../../../../server/captain/captainToolHistory";
import { prepareAINodeModelRequest } from "../../../../../execution/flowRuns/nodes/aiNodeModelHistory";
import {
	completeModelCall,
	ensureCaptainActorConversation,
	interruptSettledTurnForRecovery,
	recoverSessionStartup,
	startModelCall,
	startToolInvocation,
	startTurn,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../../storage/operations/operationWriter";
import {
	completeToolInvocationInTx,
} from "../../../../../storage/operations/toolInvocationWriter";
import { storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// P11 (cleanup plan, decision D4): a call the model made whose outcome the runtime never stored a result for (the host restarted while a
// foreground command ran, or the user stopped or interrupted it) has no result Item, by the schema's own rule. The model must still
// see that the call was made and how it ended, as a result that says so: never an exit code, output or success, and never a rerun.
// Every fact below is written by the product's own functions (startup recovery for the restart; the ToolInvocation completion for the
// stop and the interrupt). Clock: the recovery's own time.

const MODEL = { provider_id: "fake", model_id: "unsettled-history" };
const COMMAND = "sleep 300 && echo built";

type Ending = "restart" | "stopped" | "interrupted";

/** A Turn whose model asked for a foreground command and whose command then ended `ending`, followed by the Turn that reads it. */
function seed(db: SessionDbHandle, ending: Ending) {
	const owner = ensureCaptainActorConversation(db);
	const makeTurn = (id: string, text: string) => {
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: text });
			createTurnInTx(tx, { turn_id: id, conversation_id: owner.conversation_id, actor_id: owner.actor_id, input_item_id: input.item_id });
		});
		startTurn(db, id);
	};
	makeTurn("turn_ran", "RUN_THE_BUILD");
	startModelCall(db, { model_call_id: "model_ran", turn_id: "turn_ran", ...MODEL });
	completeModelCall(db, {
		model_call_id: "model_ran",
		responses: [{ item_id: "item_call_build", item_kind: "tool_call", json_body: {
			model_tool_call_id: "call_build", tool_id: "tool:shell.exec", arguments_json: { command: COMMAND, mode: "foreground" },
			provider_metadata: { provider_call_id: "native_build", provider_item_id: "item_native_build", provider_tool_name: "shell_exec", provider_response_id: "response_build" },
		} }],
		stop_reason: "tool_calls",
	});
	startToolInvocation(db, { tool_invocation_id: "tool_build", tool_id: "tool:shell.exec", source: { model_call_id: "model_ran", tool_call_item_id: "item_call_build" } });
	db.transaction((tx) => transitionOperationRunningInTx(tx, "tool_build", new Date().toISOString()));
	if (ending === "restart") {
		// The host died with the command running: the next start settles it as unknown (nothing is rerun).
		recoverSessionStartup({ db });
	} else {
		db.transaction((tx) => completeToolInvocationInTx(tx, ending === "stopped"
			? { tool_invocation_id: "tool_build", outcome: "cancelled", operation_status: "finished", error: { code: "tool_cancelled", message: "Stopped by the user.", retryable: false } }
			: { tool_invocation_id: "tool_build", outcome: "interrupted", operation_status: "crashed", error: { code: "tool_interrupted", message: "Interrupted by the user.", retryable: false } }));
		terminalizeTurn(db, { turn_id: "turn_ran", status: ending === "stopped" ? "cancelled" : "interrupted" });
	}
	makeTurn("turn_next", "WHAT_HAPPENED");
	return owner;
}

const callOf = (items: readonly CaptainCausalHistoryItem[]) => items.filter((item) => item.kind === "tool_result");

describe.each([
	["a restart while the command ran", "restart", /outcome is unknown.*may still be running/su],
	["the user's Stop of the command", "stopped", /was stopped.*no result/su],
	["the user's Interrupt of the command", "interrupted", /was stopped.*no result/su],
] as const)("%s", (ignoredLabel, ending, wording) => {
	it("shows Captain the call and a result that says the outcome is not known, not an exit code or success", async () => {
		const db = await openTempSessionDb();
		const owner = seed(db, ending);
		const history = readCaptainCausalHistory(db, owner.conversation_id, "turn_next");
		const results = callOf(history);
		expect(results).toHaveLength(1);
		const result = results[0]!;
		expect(result.toolResult).toMatchObject({ toolId: "tool:shell.exec", ok: false, toolArguments: { command: COMMAND, mode: "foreground" } });
		expect(result.toolResult?.modelText).toMatch(wording);
		expect(result.toolResult?.modelText).not.toMatch(/exit_code|stdout|"ok":\s*true/u);
		// The same call is read once, and once again after a reopen of the same facts (nothing is stored by reading it).
		expect(callOf(readCaptainTurnProducedHistory(db, "turn_ran", 1))).toHaveLength(1);
		expect(callOf(readCaptainCausalHistory(db, owner.conversation_id, "turn_next"))).toHaveLength(1);
		expect(db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id='tool_build'").get()).toEqual({ result_item_id: null });
	});

	it("shows an AINode or Teammate in the same Conversation the same call and result", async () => {
		const db = await openTempSessionDb();
		seed(db, ending);
		const request = prepareAINodeModelRequest(db, "turn_next", storageModelRequest());
		const results = request.input.filter((item) => item.tool_result);
		expect(results).toHaveLength(1);
		expect(results[0]?.tool_result).toMatchObject({ toolId: "tool:shell.exec", ok: false, toolArguments: { command: COMMAND, mode: "foreground" } });
		expect(results[0]?.tool_result?.modelText).toMatch(wording);
	});
});

describe("a call that did return a result", () => {
	it("is not shown a second time as an unsettled call", async () => {
		const db = await openTempSessionDb();
		const owner = ensureCaptainActorConversation(db);
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: "PLAIN" });
			createTurnInTx(tx, { turn_id: "turn_plain", conversation_id: owner.conversation_id, actor_id: owner.actor_id, input_item_id: input.item_id });
		});
		startTurn(db, "turn_plain");
		startModelCall(db, { model_call_id: "model_plain", turn_id: "turn_plain", ...MODEL });
		completeModelCall(db, { model_call_id: "model_plain", responses: [{ item_kind: "assistant_output", text_body: "NO_TOOLS" }], stop_reason: "stop" });
		terminalizeTurn(db, { turn_id: "turn_plain", status: "completed" });
		expect(callOf(readCaptainTurnProducedHistory(db, "turn_plain", 1))).toHaveLength(0);
		void interruptSettledTurnForRecovery;
	});
});


describe("a non-command call carried across a database reopen into the real provider wire", () => {
	for (const ending of ["host_started", "host_before", "user_stop", "user_interrupt", "same_text_without_marker"] as const) {
		it(`keeps the correct result for ${ending}, once, without executing the call again`, async () => {
			let db = await openTempSessionDb();
			await ensureCaptainSessionFacts(db, undefined, () => new Date().toISOString());
			const owner = ensureCaptainActorConversation(db);
			db.transaction((tx) => {
				const input = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: "SUBMIT_ONCE" });
				createTurnInTx(tx, { turn_id: "turn_submit", ...owner, input_item_id: input.item_id });
			});
			startTurn(db, "turn_submit");
			startModelCall(db, { model_call_id: "model_submit", turn_id: "turn_submit", provider_id: "openai", model_id: "gpt-6.1-sol" });
			completeModelCall(db, { model_call_id: "model_submit", stop_reason: "tool_calls", responses: [{ item_kind: "tool_call", json_body: {
				model_tool_call_id: "call_submit", tool_id: "mcp:srv.slow", arguments_json: {},
				provider_metadata: { provider_call_id: "call_submit", provider_tool_name: "mcp_srv_slow" },
			} }] });
			const cancellation = createToolCancellationController();
			let enter!: () => void;
			const entered = new Promise<void>((resolve) => { enter = resolve; });
			let executions = 0;
			const service = createToolInvocationService({
				registry: createToolRegistry(createMcpToolHandlers({
					catalog: { generated_at: "2026-11-16T00:00:00Z", tools: [{ server_id: "srv", tool_name: "slow" }] },
					executeTool: async (ignoredInput, context) => {
						executions++;
						enter();
						const reason = await new Promise<ToolCancellationReason>((resolve) => context.cancellation!.onAbort!(resolve));
						const result = mcpCancellationToolResult(reason, { server_id: "srv", tool_name: "slow" });
						// Identical human wording must not be mistaken for a structured host-close marker.
						return ending === "same_text_without_marker" ? { ...result, message: TOOL_HOST_CLOSING_TEXT } : result;
					},
				})),
				persistence: createStorageToolInvocationPersistence({ db }),
			});
			const reason = ending.startsWith("host_") ? "host_closing" : ending === "user_interrupt" ? "interrupted" : "cancelled";
			if (ending === "host_before") cancellation.abort(reason);
			const pending = service.invokeModelToolCall({
				tool_call: { tool_call_id: "call_submit", tool_id: "mcp:srv.slow", arguments_json: {} },
				surface: "captain_agent_tool_call", provenance: { session_id: db.session.session_id, actor_id: owner.actor_id, conversation_id: owner.conversation_id, turn_id: "turn_submit", model_call_id: "model_submit" }, cancellation,
			});
			if (ending !== "host_before") {
				await Promise.race([entered, pending.then((result) => { throw new Error(`MCP did not enter: ${JSON.stringify(result.result)}`); })]);
				cancellation.abort(reason);
			}
			const execution = await pending;
			const stored = db.sqlite.prepare("SELECT result_item_id, error_json FROM tool_invocations WHERE tool_invocation_id=?").get(execution.tool_invocation_id) as { result_item_id: string | null; error_json: string };
			expect(stored.result_item_id).toBeNull();
			expect(JSON.parse(stored.error_json).message).toBe(ending === "host_before" ? TOOL_HOST_CLOSING_BEFORE_EXECUTION_TEXT
				: ending === "host_started" || ending === "same_text_without_marker" ? TOOL_HOST_CLOSING_TEXT
				: ending === "user_interrupt" ? "MCP tool call interrupted." : "MCP tool call cancelled.");
			// The old owner is settled before closing its database; no writer survives the reopen.
			terminalizeTurn(db, { turn_id: "turn_submit", status: ending === "user_interrupt" ? "interrupted" : "cancelled" });
			db = await reopenTempSessionDb(db);
			recoverSessionStartup({ db });
			const wire: string[] = [];
			const adapter = new HttpModelProviderAdapter({
				provider_id: "openai", api_key_env: "TASK33_FAKE_KEY", liveProviderCalls: true, readEnv: () => "sk-task33-fake-fetch-only",
				fetch: async (ignoredUrl, init) => {
					wire.push(String(init?.body));
					return new Response(['data: {"type":"response.output_text.delta","delta":"Checked."}', "",
						'data: {"type":"response.completed","response":{"id":"resp_task33","status":"completed"}}', "", "data: [DONE]", ""].join("\n"), { status: 200 });
				},
			});
			const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
				db, sessionId: db.session.session_id, projectRoot: db.session.project_root, ids: createDeterministicIdSource(`reopen-${ending}`),
				model: { provider_id: "openai", model_id: "gpt-6.1-sol" }, graphGeneratorModel: { provider_id: "openai", model_id: "gpt-6.1-sol" },
				modelAdapters: [adapter], modelRuntimeConfig: resolveDefaultProductModelRuntimeConfig(), shellRuntime: "disabled", liveProviderCalls: false,
			});
			try {
				const response = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
					client_command_id: `after-${ending}`, payload: { message_text: "CHECK_WHAT_HAPPENED", conversation_id: owner.conversation_id,
						requested_by: { actor_id: owner.actor_id, conversation_id: owner.conversation_id } },
				});
				expect(response.body.status).toBe("completed");
				expect(wire).toHaveLength(1);
				const outputs = (JSON.parse(wire[0]!).input as Array<{ type: string; call_id?: string; output?: string }>).filter((item) => item.type === "function_call_output" && item.call_id === "call_submit");
				expect(outputs).toHaveLength(1);
				const expected = ending === "host_started" ? TOOL_HOST_CLOSING_TEXT : ending === "host_before" ? TOOL_HOST_CLOSING_BEFORE_EXECUTION_TEXT : UNSETTLED_TOOL_CALL_STOPPED_TEXT;
				expect(outputs[0]!.output).toContain(expected);
				if (ending.startsWith("host_")) expect(outputs[0]!.output).not.toContain(UNSETTLED_TOOL_CALL_STOPPED_TEXT);
				else { expect(outputs[0]!.output).not.toContain(TOOL_HOST_CLOSING_TEXT); expect(outputs[0]!.output).not.toContain(TOOL_HOST_CLOSING_BEFORE_EXECUTION_TEXT); }
				expect(executions).toBe(ending === "host_before" ? 0 : 1);
				expect(db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(execution.tool_invocation_id)).toEqual({ result_item_id: null });
			} finally {
				await context.agentRuntime?.stop();
				await context.captainInteractionService?.waitForIdle?.();
				context.captainInteractionService?.dispose?.();
				disposeCaptainReminderWatch(context);
			}
		});
	}
});
