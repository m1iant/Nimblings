import { describe, expect, it } from "vitest";
import { handleAppServerHttpReadRequest } from "../../../../../server";
import {
	completeModelCall, createStorageToolInvocationPersistence, readLatestEventSeq, startInputRequest,
	startModelCall, startToolInvocation, startTurn,
} from "../../../../../storage";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { aiNodeFailHandler, createToolInvocationService, createToolRegistry, userInputRequestHandler } from "../../../../../tools";
import { invokeCaptainModelToolCalls } from "../../../../../server/captain/captainToolBatch";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { admitConversationTurn, freshConversationContext } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";

const operationId = "input_boundary_request";
const at = (second: number) => `2030-01-01T00:00:0${second}.000Z`;

async function fixture(createRequest: boolean | "unstarted" = true, withCompanion = false) {
	const { db, context } = await freshConversationContext({ createdAt: at(0) });
	admitConversationTurn(db, { commandId: "input_command", itemId: "input_item", turnId: "input_turn", text: "Ask a question.", at: at(1) });
	startTurn(db, "input_turn", at(2));
	startModelCall(db, { model_call_id: "input_model", turn_id: "input_turn", provider_id: "fake", model_id: "fixed", created_at: at(3) });
	completeModelCall(db, {
		model_call_id: "input_model", terminal_at: at(4), responses: [{
			item_id: "input_call", item_kind: "tool_call",
			json_body: { model_tool_call_id: "input_native_call", tool_id: "tool:user.input_request", arguments_json: { prompt: "Which target?" } },
		}, ...(withCompanion ? [{
			item_id: "companion_call", item_kind: "tool_call" as const,
			json_body: { model_tool_call_id: "companion_native_call", tool_id: "tool:ai_node.fail", arguments_json: { reason: "Which target?" } },
		}] : [])],
	});
	const source = { model_call_id: "input_model", tool_call_item_id: "input_call" };
	if (createRequest === true) startInputRequest(db, { tool_invocation_id: operationId, source, created_at: at(5) });
	else if (createRequest === false) {
		startToolInvocation(db, { tool_invocation_id: operationId, tool_id: "tool:user.input_request", source, created_at: at(5) });
		db.transaction(tx => transitionOperationRunningInTx(tx, operationId, at(5)));
	}
	const coordinate = (eventType: string) => {
		const row = db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type=? AND (operation_id=? OR subject_id=?)").get(eventType, operationId, operationId) as { event_seq: number };
		return row.event_seq;
	};
	const read = async (eventSeq?: number, id = operationId) => {
		const response = await handleAppServerHttpReadRequest(context, {
			method: "GET", path: `/sessions/session_test/operations/${id}${eventSeq === undefined ? "" : `?snapshot_event_seq=${eventSeq}`}`,
		});
		return { statusCode: response.statusCode, body: JSON.parse(response.body) };
	};
	return { db, context, coordinate, read };
}

// Fixed public response shared by the refused questionnaire and an ordinary
// refused framework tool. No product DTO or response-under-test builds it.
function refusedDetail(input: {
	id?: string; toolId?: string; argument?: "prompt" | "reason"; sourceItem?: string;
	resultItem: string; outcome: "invalid" | "denied"; error: { code: string; message: string; retryable?: boolean };
	terminalAt?: string; eventSeq?: number;
}) {
	const id = input.id ?? operationId, toolId = input.toolId ?? "tool:user.input_request";
	const argument = input.argument ?? "prompt", terminalAt = input.terminalAt ?? at(5);
	const boundary = input.eventSeq === undefined ? { kind: "current_latest" } : { kind: "event_snapshot", event_seq: input.eventSeq };
	const summary = `Tool invocation was ${input.outcome}.`;
	const common = {
		tool_invocation_id: id, tool_id: toolId,
		invocation_surface: "captain_agent_tool_call",
		operation_status: "finished", outcome: input.outcome, has_input: true,
		input: {
			value_kind: "object", has_string_values: true, has_number_values: false,
			has_boolean_values: false, has_null_values: false, has_array_values: false, has_object_values: false,
			key_count: 1, keys: [argument], keys_truncated: false, key_limit: 8,
		},
		input_value: { [argument]: "Which target?" }, input_ref: input.sourceItem ?? "input_call", result_ref: input.resultItem,
		result_ok: false, result_summary: input.error.message, ui_text_omitted: false,
		has_structured: false, has_detail: false, content_ref_count: 0, error: input.error,
	};
	return { statusCode: 200, body: {
		status: "ok", session_id: "session_test", view_boundary: boundary,
		operation: {
			view_boundary: boundary, operation_id: id, operation_kind: "tool", tool_id: toolId,
			operation_status: "finished", outcome: input.outcome, title: "Tool invocation", summary,
			target_ref: { kind: "operation", session_id: "session_test", operation_id: id,
				...(input.eventSeq === undefined ? {} : { snapshot_event_seq: input.eventSeq }) },
			provenance_refs: [], created_at: at(5), started_at: at(5), updated_at: terminalAt, terminal_at: terminalAt,
		},
		title: "Tool invocation", summary, detail_kind: "tool",
		view: { kind: "tool", ...common, renderer_hint: "generic", generic: { tool_detail_kind: "generic", renderer_hint: "generic", ...common } },
		evidence_refs: [], content_refs: [], related_refs: [
			{ kind: "conversation", session_id: "session_test", conversation_id: "conversation_captain" },
			{ kind: "conversation_turn", session_id: "session_test", conversation_id: "conversation_captain", turn_id: "input_turn" },
		], actions: [], launched_by: { label: "Captain · Turn 1", target: { kind: "captain" } },
	} };
}

function operation(status: "starting" | "running", eventSeq: number) {
	return {
		view_boundary: { kind: "event_snapshot", event_seq: eventSeq }, operation_id: operationId,
		operation_kind: "tool", tool_id: "tool:user.input_request", operation_status: status,
		title: "Tool invocation", summary: `Tool invocation is ${status}.`,
		target_ref: { kind: "operation", session_id: "session_test", operation_id: operationId, snapshot_event_seq: eventSeq },
		provenance_refs: [], created_at: at(5), ...(status === "running" ? { started_at: at(5) } : {}), updated_at: at(5),
	};
}

function emptyDetail(status: "starting" | "running", eventSeq: number) {
	const op = operation(status, eventSeq);
	return {
		status: "ok", session_id: "session_test", view_boundary: op.view_boundary, operation: op,
		title: op.title, summary: op.summary, detail_kind: "input",
		view: { kind: "input", request_state: "not_created", status },
		evidence_refs: [], content_refs: [], related_refs: [], actions: [],
	};
}

const storedError = {
	statusCode: 500, body: {
		status: "stored_fact_error", session_id: "session_test", operation_id: operationId,
		error: { code: "operation_stored_fact_invalid", message: "Stored operation facts could not be materialized." },
	},
};

describe("HTTP Input Operation detail before the question exists", () => {
	it.each(["starting", "running"] as const)("returns the complete empty input detail at operation.%s", async status => {
		const { coordinate, read } = await fixture();
		const eventSeq = coordinate(`operation.${status}`);
		expect(await read(eventSeq)).toEqual({ statusCode: 200, body: emptyDetail(status, eventSeq) });
	});

	it("keeps the complete question detail once input_request.created is visible", async () => {
		const { coordinate, read } = await fixture();
		const eventSeq = coordinate("input_request.created");
		expect(await read(eventSeq)).toEqual({ statusCode: 200, body: {
			...emptyDetail("running", eventSeq),
			view: {
				kind: "input", input_request_id: operationId, source_kind: "model_tool_call", status: "pending",
				question: "Which target?", arguments_value: { prompt: "Which target?" }, answer_present: false,
				answer_value_max_chars: 64_000, created_at: at(5),
			},
			related_refs: [
				{ kind: "input_request", session_id: "session_test", input_request_id: operationId },
			],
			launched_by: { label: "Captain · Turn 1", target: { kind: "captain" } },
		} });
	});

	it.each(["running", "cancelled"] as const)("still reports 500 when a visible %s question has lost its InputRequest child", async status => {
		const { db, coordinate, read } = await fixture();
		const eventSeq = coordinate("input_request.created");
		if (status === "cancelled") {
			await createStorageToolInvocationPersistence({ db, now: () => at(6) }).appendEvent({
				event_type: "tools.tool_invocation.cancelled", operation_id: operationId, tool_invocation_id: operationId,
				provenance: { session_id: "session_test", actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: "input_turn", model_call_id: "input_model" },
				payload: { outcome: "cancelled", operation_status: "finished" }, result: { ok: false, summary: "Question cancelled.", error: { code: "cancelled", message: "Question cancelled.", retryable: false } },
			});
			expect((await read()).body.view.status).toBe("cancelled");
		}
		const terminalSeq = status === "cancelled" ? coordinate("input_request.cancelled") : eventSeq;
		// Only this control corrupts the temporary database; the question was genuinely created by the writer.
		db.sqlite.exec("DROP TRIGGER input_requests_no_delete");
		db.sqlite.prepare("DELETE FROM input_requests WHERE input_request_id=?").run(operationId);
		expect(await read(eventSeq)).toEqual(storedError);
		expect.soft(await read()).toEqual(storedError);
		expect.soft(await read(terminalSeq)).toEqual(storedError);
		// The later creation Event must not poison a genuinely earlier boundary.
		const startingSeq = coordinate("operation.starting");
		expect(await read(startingSeq)).toEqual({ statusCode: 200, body: emptyDetail("starting", startingSeq) });
	});

	it("keeps a missing current question invalid but shows a later refusal as a normal tool", async () => {
		const { db, read } = await fixture(false);
		expect(await read()).toEqual(storedError);
		completeTestModelToolInvocation(db, { tool_invocation_id: operationId, outcome: "invalid", result_item_id: "input_invalid_result", tool_result: { ok: false, summary: "Question was rejected before asking.", error: { code: "invalid_request", message: "Question was rejected before asking." } }, terminal_at: at(6) });
		expect(await read(await readLatestEventSeq(db))).toEqual(refusedDetail({
			resultItem: "input_invalid_result", outcome: "invalid", terminalAt: at(6), eventSeq: await readLatestEventSeq(db),
			error: { code: "invalid_request", message: "Question was rejected before asking." },
		}));
	});

	it("still reports 500 for a successful invocation that never created its required question", async () => {
		const { db, read } = await fixture(false);
		completeTestModelToolInvocation(db, { tool_invocation_id: operationId, outcome: "success", result_item_id: "input_success_result", tool_result: { ok: true, summary: "Invalid missing question control." }, terminal_at: at(6) });
		expect(await read()).toEqual(storedError);
		expect(await read(await readLatestEventSeq(db))).toEqual(storedError);
	});

	it.each(["mixed_batch", "policy_denial"] as const)("shows the complete refused tool detail after %s, currently and historically", async reason => {
		const { db, read } = await fixture("unstarted", reason === "mixed_batch");
		let ids = 0;
		const service = createToolInvocationService({
			registry: createToolRegistry([userInputRequestHandler(), aiNodeFailHandler()]), now: () => at(5),
			persistence: createStorageToolInvocationPersistence({ db, now: () => at(5), ids: { next: () => ids++ === 0 ? operationId : "input_boundary_companion" } }),
		});
		const inputCall = { tool_call_id: "input_native_call", tool_id: "tool:user.input_request", arguments_json: { prompt: "Which target?" } };
		const executions = await invokeCaptainModelToolCalls({
			service, toolCalls: reason === "mixed_batch" ? [inputCall, { tool_call_id: "companion_native_call", tool_id: "tool:ai_node.fail", arguments_json: { reason: "Which target?" } }] : [inputCall],
			toolSet: { modelTools: [], visibleToolIds: new Set(), policyId: "refused_policy" },
			effectivePolicy: resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "refusal_test", now: () => at(0) }).effectivePolicy,
			sessionId: "session_test", actorId: "actor_captain", conversationId: "conversation_captain", turnId: "input_turn", modelCallId: "input_model",
			fileSystem: { defaultCwd: db.session.project_root }, beforeNextOrdinaryToolCall: async () => {},
		});
		const error = reason === "mixed_batch" ? {
			code: "input_request_mixed_batch_invalid", message: "No tool handlers ran. Send tool:user.input_request alone in its own response, after any other tools have returned.", retryable: false,
		} : { code: "tool_not_visible", message: "Tool tool:user.input_request is not one of your tools. Call only the tools listed in this request.", retryable: false };
		expect(executions[0]?.result.error).toEqual(error);
		expect(db.sqlite.prepare("SELECT input_request_id FROM input_requests").all()).toEqual([]);
		// In the mixed batch, first pin the pre-existing ordinary rejected tool response.
		for (const execution of [...executions].reverse()) {
			const id = execution.tool_invocation_id, companion = id !== operationId;
			const row = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(id) as { result_item_id: string };
			const seq = (db.sqlite.prepare("SELECT event_seq FROM events WHERE operation_id=? AND event_type='operation.terminal'").get(id) as { event_seq: number }).event_seq;
			const expected = { id, toolId: companion ? "tool:ai_node.fail" : "tool:user.input_request", argument: companion ? "reason" as const : "prompt" as const,
				sourceItem: companion ? "companion_call" : "input_call", resultItem: row.result_item_id, error, outcome: reason === "mixed_batch" ? "invalid" as const : "denied" as const };
			expect.soft(await read(undefined, id)).toEqual(refusedDetail(expected));
			expect.soft(await read(seq, id)).toEqual(refusedDetail({ ...expected, eventSeq: seq }));
		}
	});
});
