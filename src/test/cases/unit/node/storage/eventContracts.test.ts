import { describe, expect, it } from "vitest";

import {
	type StoredEventType,
	eventTypes,
	parseEventDraft,
} from "../../../../../storage/eventWriter";

const payloads = {
	"runtime_epoch.reopen_reported": { opened_epoch_id: "opened", cut_event_seq: 1, sampled_at: "2030-01-01T00:00:00.000Z", settled_through_event_seq: 2,
		items: [{ kind: "pending_questionnaire", object_id: "question", conversation_id: "conversation", origin_turn_id: null, origin_tool_invocation_id: null,
			boundary_ref: { epoch_id: null, event_seq: null }, ids: { input_request_id: "question" },
			snapshot: { boundary_kind: null, runtime_fact: "pending_questionnaire", external_outcome: "not_applicable" } }] },
	"runtime_epoch.opened":{},"runtime_epoch.closed":{},"runtime_epoch.lost":{},"runtime_epoch.closing":{had_work:false,turns:[],flow_run_ids:[],node_run_ids:[],operation_ids:[]},"turn.interrupted_abandoned":{},
 "conversation.interrupt_cleanup_observed": { state: "pending", conversation_id: "conversation", old_turn_id: "old", flow_run_id: "flow", node_run_id: "node", attempt: 1, fence_event_seq: 1, turn_ids: ["old"], operations: [], resolved_operation_ids: [], error_codes: [] },
	"flow_run.work_protected": {graph_node_id:"node",node_run_id:"run",reason:"node_execution_limit",count:500,limit:500},
	"flow_run.work_resumed": {graph_node_id:"node",node_run_id:"run",client_command_id:"continue"},
	"node_run.execution_entered": {},
	"model_call.hosted_activity": { activity: { provider_tool_call_id: "ws_contract", tool_id: "tool:web.search", status: "in_progress" } },
	"model_call.progress": { progress: { phase: "requesting", evidence: "model_fetch_started" } },
	"model_call.request_diagnostics": { version: 1, phase: "response", status: 200, request_id: null, turn_state_sha256: null },
 "interrupt.transitioned":{command_type:"turn.interrupt_and_run",conversation_id:"conversation",old_turn_id:"old",replacement_turn_id:"new",input_command_id:"command",input_item_id:"input"},
 "interrupt.cleanup_required":{transition_event_seq:1,scope:{turn_ids:["old"],node_run_ids:[],operations:[]}},
 "interrupt.cleanup_progress":{required_event_seq:2,scope:{turn_ids:["old"],node_run_ids:[],operations:[]},completed_keys:["turn:old"]},
 "interrupt.cleanup_prepared":{required_event_seq:2,scope:{turn_ids:["old"],node_run_ids:[],operations:[]}},
 "interrupt.cleanup_retry_required":{required_event_seq:2,scope:{turn_ids:["old"],node_run_ids:[],operations:[]},failure_codes:["cleanup_failed"]},
	"steer.applied": {model_call_id:"model", model_input_ordinal:2},
	"steer.cancelled": {steer_command_id:"source"},
	"steer.retargeted": {steer_command_id:"source"},
	"steer.from_queue": {queue_scope:"conversation:root", expected_snapshot_event_seq:1, source_command_id:"source", input_item_id:"input"},
	"queue.item.cancelled": { queue_scope: "conversation:root", expected_snapshot_event_seq: 1, target_command_id: "target" },
	"queue.cleared": { queue_scope: "conversation:root", expected_snapshot_event_seq: 1, cancelled_command_ids: ["target"] },
	"queue.item.edited": { queue_scope: "conversation:root", expected_snapshot_event_seq: 1, old_command_id: "old", replacement_command_id: "new", effective_position: 1 },
	"queue.item.moved": { queue_scope: "conversation:root", expected_snapshot_event_seq: 1, target_command_id: "target", before_command_id: "neighbor" },
	"queue.held": { queue_scope: "conversation:root", expected_snapshot_event_seq: 1 },
	"queue.released": { queue_scope: "conversation:root", expected_snapshot_event_seq: 1 },
	"command.accepted": { command_type: "captain.send_message" },
	"command.applied": { command_type: "captain.send_message" },
	"command.cancelled": {},
	"command.failed": {
		command_type: "captain.send_message",
		failure_code: "conversation_stale",
	},
	"graph.created": { selected_snapshot_id: "snapshot" },
	"graph.snapshot_created": { graph_id: "graph", revision_no: 1 },
	"graph.snapshot_selected": { graph_snapshot_id: "snapshot" },
	"flow_run.created": { graph_snapshot_id: "snapshot" },
	"flow_run.running": {},
	"flow_run.pausing": { reason: "user_pause" },
	"flow_run.paused": { reason: "user_pause" },
	"flow_run.continued": { status: "running" },
	"flow_run.terminal": { status: "succeeded" },
	"node_run.ready": {},
	"node_run.running": {},
	"node_run.paused": {},
	"node_run.waiting": { status: "waiting_input" },
	"node_run.terminal": { status: "succeeded" },
	"node_run.attempt_linked": {previous_node_run_id:"old",kind:"host_reopen"},
	"node_result.published": { node_run_id: "node" },
	"output_node_emission.published": { source_node_result_id: "result" },
	"turn.ready": {},
	"turn.running": {},
	"turn.waiting": { status: "waiting_agent" },
	"turn.pausing": {},
	"turn.paused": {},
	"turn.continued": { status: "queued" },
	"turn.terminal": { status: "completed" },
	"turn.interrupted_retryable": {},
	"turn.interrupted_retried": { retry_turn_id: "retry" },
	"actor.created": { actor_kind: "captain" },
	"actor.lifecycle_changed": { lifecycle: "archived" },
	"conversation.created": { title: "Captain" },
	"conversation.title_updated": { title: "Renamed" },
	"conversation.closed": {},
	"conversation.input_delivery_cancelled": { client_command_id: "client_1" },
	"turn.model_retry_updated": { episode_id:"model_1", first_model_call_id:"model_1", current_model_call_id:"model_1", first_failed_at:"2026-09-23T00:00:00.000Z", attempts_started:1, phase:"waiting", retry_at:"2026-09-23T00:00:05.000Z" },
	"conversation_item.published": {},
	"conversation_item.artifact_linked": { artifact_link_id: 1 },
	"input_request.created": {},
	"input_request.answered": {},
	"input_request.cancelled": {},
	"guard_check.recorded": { outcome: "passed" },
	"guard_policy_decision.recorded": { outcome: "allowed" },
	"artifact.published": { artifact_kind: "file", size_bytes: 1 },
	"operation.starting": {},
	"operation.running": {},
	"shell_process.end_confirmed": { stopped_by: "user", reason: "user_confirmed_ended" },
	"operation.terminal": {
		operation_status: "finished",
		outcome: "success",
	},
} as const satisfies Record<StoredEventType, Record<string, unknown>>;

const subjectKinds = {
	"runtime_epoch.reopen_reported": "runtime_epoch",
 "runtime_epoch.opened":"runtime_epoch","runtime_epoch.closed":"runtime_epoch","runtime_epoch.lost":"runtime_epoch","runtime_epoch.closing":"runtime_epoch","turn.interrupted_abandoned":"turn",
	"conversation.interrupt_cleanup_observed": "command",
	"flow_run.work_protected": "flow_run",
	"flow_run.work_resumed": "flow_run",
	"node_run.execution_entered": "node_run",
	"model_call.hosted_activity": "operation",
	"model_call.progress": "operation",
	"model_call.request_diagnostics": "operation",
	"interrupt.transitioned":"command", "interrupt.cleanup_required":"command", "interrupt.cleanup_progress":"command", "interrupt.cleanup_prepared":"command", "interrupt.cleanup_retry_required":"command",
	"steer.applied": "command",
	"steer.cancelled": "command",
	"steer.retargeted": "command",
	"steer.from_queue": "command",
	"queue.item.cancelled": "command",
	"queue.cleared": "command",
	"queue.item.edited": "command",
	"queue.item.moved": "command",
	"queue.held": "command",
	"queue.released": "command",
	"command.accepted": "command",
	"command.applied": "command",
	"command.cancelled": "command",
	"command.failed": "command",
	"graph.created": "graph",
	"graph.snapshot_created": "graph_snapshot",
	"graph.snapshot_selected": "graph",
	"flow_run.created": "flow_run",
	"flow_run.running": "flow_run",
	"flow_run.pausing": "flow_run",
	"flow_run.paused": "flow_run",
	"flow_run.continued": "flow_run",
	"flow_run.terminal": "flow_run",
	"node_run.ready": "node_run",
	"node_run.running": "node_run",
	"node_run.paused": "node_run",
	"node_run.waiting": "node_run",
	"node_run.terminal": "node_run",
	"node_run.attempt_linked": "node_run",
	"node_result.published": "node_result",
	"output_node_emission.published": "output_node_emission",
	"turn.ready": "turn",
	"turn.running": "turn",
	"turn.waiting": "turn",
	"turn.pausing": "turn",
	"turn.paused": "turn",
	"turn.continued": "turn",
	"turn.terminal": "turn",
	"turn.interrupted_retryable": "turn",
	"turn.interrupted_retried": "turn",
	"actor.created": "actor",
	"actor.lifecycle_changed": "actor",
	"conversation.created": "conversation",
	"conversation.title_updated": "conversation",
	"conversation.closed": "conversation",
	"conversation.input_delivery_cancelled": "conversation",
	"turn.model_retry_updated": "turn",
	"conversation_item.published": "conversation_item",
	"conversation_item.artifact_linked": "conversation_item",
	"input_request.created": "input_request",
	"input_request.answered": "input_request",
	"input_request.cancelled": "input_request",
	"guard_check.recorded": "guard_check",
	"guard_policy_decision.recorded": "guard_policy_decision",
	"artifact.published": "artifact",
	"operation.starting": "operation",
	"operation.running": "operation",
	"shell_process.end_confirmed": "operation",
	"operation.terminal": "operation",
} as const satisfies Record<StoredEventType, string>;

function validDraft(type: StoredEventType): Record<string, unknown> {
	const subject = subjectKinds[type];
	return {
		event_type: type,
		...(subject === "operation"
			? { operation_id: "operation" }
			: { subject_kind: subject, subject_id: "subject" }),
		occurred_at: "2099-08-30T00:00:00.000Z",
		caused_by_event_seq: 1,
		payload: payloads[type],
	};
}

describe("normalized Event contracts", () => {
	it("preserves legacy Turn terminal payloads and optional structured failure diagnostics", () => {
		for (const status of ["completed", "failed", "cancelled", "interrupted"]) {
			expect(parseEventDraft({ ...validDraft("turn.terminal"), payload: { status } }).payload).toEqual({ status });
		}
		const payload = { status: "failed", diagnostics: { code: "captain_tool_limit", message: "The configured tool limit was reached.",
			details: { used: 24, requested: 8, limit: 30, related: ["call", null], nested: { executed: false } },
		} };
		expect(parseEventDraft({ ...validDraft("turn.terminal"), payload }).payload).toEqual(payload);
	});

	it("accepts an optional failure record on a failed Flow terminal event, and nothing looser", () => {
		const flowTerminal = (payload: unknown) => parseEventDraft({ ...validDraft("flow_run.terminal"), payload });
		expect(flowTerminal({ status: "failed" }).payload).toEqual({ status: "failed" });
		const failure = { kind: "TypeError", message: "x".repeat(2000), where: "flow_loop" };
		expect(flowTerminal({ status: "failed", failure }).payload).toEqual({ status: "failed", failure });
		expect(() => flowTerminal({ status: "failed", failure: { ...failure, message: "x".repeat(2001) } })).toThrow();
		expect(() => flowTerminal({ status: "failed", failure: { ...failure, stack: "s" } })).toThrow();
		expect(() => flowTerminal({ status: "failed", failure: { kind: "E", message: "m" } })).toThrow();
	});

	it("accepts who stopped a cancelled or interrupted Turn, and nothing else on it (batch 2b step 6, 2c S2)", () => {
		for (const status of ["cancelled", "interrupted"]) {
			for (const kind of ["user", "captain", "system"]) {
				const payload = { status, stopped_by: { kind } };
				expect(parseEventDraft({ ...validDraft("turn.terminal"), payload }).payload).toEqual(payload);
			}
		}
		// A Turn ended together with the scope above it: system and nobody else, cancelled or interrupted only.
		for (const status of ["cancelled", "interrupted"]) {
			const payload = { status, stopped_by: { kind: "system", reason: "ancestor" } };
			expect(parseEventDraft({ ...validDraft("turn.terminal"), payload }).payload).toEqual(payload);
		}
		// A Turn a Session-wide Stop or Kill ended: who asked, why, and the action; only the user asks (the Stop and Kill buttons are the user's).
		for (const status of ["cancelled", "interrupted"]) {
			for (const kind of ["user"]) {
				for (const reason of ["session_stop", "session_kill"]) {
					const payload = { status, stopped_by: { kind, reason, stop_action_id: "stop_action_1" } };
					expect(parseEventDraft({ ...validDraft("turn.terminal"), payload }).payload).toEqual(payload);
				}
			}
		}
		for (const invalid of [
			{ status: "completed", stopped_by: { kind: "user", reason: "session_stop", stop_action_id: "stop_action_1" } },
			{ status: "failed", stopped_by: { kind: "user", reason: "session_kill", stop_action_id: "stop_action_1" } },
			{ status: "cancelled", stopped_by: { kind: "user", reason: "session_stop" } },
			{ status: "cancelled", stopped_by: { kind: "user", reason: "session_kill", stop_action_id: "" } },
			{ status: "cancelled", stopped_by: { kind: "user", stop_action_id: "stop_action_1" } },
			{ status: "cancelled", stopped_by: { kind: "system", reason: "ancestor", stop_action_id: "stop_action_1" } },
			{ status: "cancelled", stopped_by: { kind: "captain", reason: "session_stop", stop_action_id: "stop_action_1" } },
			{ status: "cancelled", stopped_by: { kind: "captain", reason: "session_kill", stop_action_id: "stop_action_1" } },
			{ status: "cancelled", stopped_by: { kind: "somebody", reason: "session_stop", stop_action_id: "stop_action_1" } },
			{ status: "cancelled", stopped_by: { kind: "user", reason: "session_pause", stop_action_id: "stop_action_1" } },
		]) {
			expect(() => parseEventDraft({ ...validDraft("turn.terminal"), payload: invalid })).toThrow("invalid_event_payload: turn.terminal");
		}
		for (const invalid of [
			{ status: "completed", stopped_by: { kind: "user" } },
			{ status: "completed", stopped_by: { kind: "system", reason: "ancestor" } },
			{ status: "cancelled", stopped_by: { kind: "user", reason: "ancestor" } },
			{ status: "cancelled", stopped_by: { kind: "captain", reason: "ancestor" } },
			{ status: "cancelled", stopped_by: { kind: "system", reason: "restart" } },
			{ status: "failed", stopped_by: { kind: "user" } },
			{ status: "cancelled", stopped_by: { kind: "somebody" } },
			{ status: "cancelled", stopped_by: { kind: "user", actor_id: "x" } },
			{ status: "cancelled", stopped_by: "user" },
		]) {
			expect(() => parseEventDraft({ ...validDraft("turn.terminal"), payload: invalid })).toThrow("invalid_event_payload: turn.terminal");
		}
		expect(() => parseEventDraft({ ...validDraft("shell_process.end_confirmed"), payload: { stopped_by: "captain", reason: "user_confirmed_ended" } })).toThrow("invalid_event_payload");
		// Two payloads, each one pair: a person's statement, the host's own Stop. No mixing, and no other statement.
		for (const payload of [{ stopped_by: "user", reason: "user_confirmed_ended" }, { stopped_by: "system", reason: "stop_succeeded" }])
			expect(parseEventDraft({ ...validDraft("shell_process.end_confirmed"), payload }).payload).toEqual(payload);
		for (const payload of [{ stopped_by: "user", reason: "upgrade_import" }, { stopped_by: "system", reason: "upgrade_import" }, { stopped_by: "system", reason: "user_confirmed_ended" }])
			expect(() => parseEventDraft({ ...validDraft("shell_process.end_confirmed"), payload })).toThrow("invalid_event_payload");
	});

	it("rejects Turn diagnostics on non-failures and rejects malformed diagnostic payloads", () => {
		const diagnostics = { code: "failed", message: "Actual failure" };
		for (const status of ["completed", "cancelled", "interrupted"]) {
			expect(() => parseEventDraft({ ...validDraft("turn.terminal"), payload: { status, diagnostics } })).toThrow("invalid_event_payload: turn.terminal");
		}
		for (const invalid of [null, {}, { ...diagnostics, code: "" },
			{ ...diagnostics, details: [] }, { ...diagnostics, details: null }, { ...diagnostics, details: { count: Infinity } },
			{ ...diagnostics, unexpected: true }]) {
			expect(() => parseEventDraft({ ...validDraft("turn.terminal"), payload: { status: "failed", diagnostics: invalid } })).toThrow("invalid_event_payload: turn.terminal");
		}
	});

	it("requires explicit non-model cleanup before a node Interrupt can be prepared", () => {
		const draft = validDraft("conversation.interrupt_cleanup_observed");
		const pending = payloads["conversation.interrupt_cleanup_observed"] as Record<string, unknown>;
		const tool = { operation_id: "foreground_tool", operation_kind: "tool" };
		for (const payload of [
			{ ...pending, state: "prepared", operations: [tool] },
			{ ...pending, state: "prepared", error_codes: ["interrupt_tool_cleanup_failed"] },
			{ ...pending, state: "blocked" },
			{ ...pending, resolved_operation_ids: ["uncaptured"] },
			{ ...pending, error_codes: ["raw command output"] },
			{ ...pending, output: "raw command output" },
		]) expect(() => parseEventDraft({ ...draft, payload })).toThrow("invalid_event_payload");
		for (const payload of [
			{ ...pending, state: "prepared", operations: [tool], resolved_operation_ids: [tool.operation_id] },
			// A provider that ignores abort is fenced; admission does not wait for a remote reply.
			{ ...pending, state: "prepared", operations: [{ operation_id: "provider", operation_kind: "model" }] },
			{ ...pending, state: "blocked", error_codes: ["interrupt_tool_cleanup_failed"] },
		]) expect(parseEventDraft({ ...draft, payload }).payload).toEqual(payload);
	});

	it("has one exhaustive strict positive contract for every registered type", () => {
		expect(eventTypes).toHaveLength(77);
		expect(new Set(eventTypes)).toEqual(
			new Set(Object.keys(payloads)),
		);
		for (const type of eventTypes) {
			const parsed = parseEventDraft(validDraft(type));
			expect(parsed.event_type).toBe(type);
			expect(parsed.payload).toEqual(payloads[type]);
		}
	});

	it("enforces the exact operation terminal status and outcome matrix", () => {
		const finishedOutcomes = [
			"success",
			"failure",
			"denied",
			"invalid",
			"cancelled",
			"interrupted",
			"unknown",
		] as const;
		const crashedOutcomes = ["failure", "interrupted", "unknown"] as const;
		for (const outcome of finishedOutcomes) {
			expect(
				parseEventDraft({
					...validDraft("operation.terminal"),
					payload: { operation_status: "finished", outcome },
				}).payload,
			).toEqual({ operation_status: "finished", outcome });
		}
		for (const outcome of crashedOutcomes) {
			expect(
				parseEventDraft({
					...validDraft("operation.terminal"),
					payload: { operation_status: "crashed", outcome },
				}).payload,
			).toEqual({ operation_status: "crashed", outcome });
		}
		for (const outcome of [
			"success",
			"denied",
			"invalid",
			"cancelled",
		] as const) {
			expect(() =>
				parseEventDraft({
					...validDraft("operation.terminal"),
					payload: { operation_status: "crashed", outcome },
				}),
			).toThrow("invalid_event_payload: operation.terminal");
		}
	});

	it("rejects missing, extra and wrong-typed payloads for every registered type", () => {
		for (const type of eventTypes) {
			const draft = validDraft(type);
			expect(() =>
				parseEventDraft({ ...draft, payload: undefined }),
			).toThrow(`invalid_event_payload: ${type}`);
			expect(() =>
				parseEventDraft({
					...draft,
					payload: { ...payloads[type], unexpected: true },
				}),
			).toThrow(`invalid_event_payload: ${type}`);
			expect(() =>
				parseEventDraft({ ...draft, payload: "wrong" }),
			).toThrow(`invalid_event_payload: ${type}`);

			const requiredKeys = Object.keys(payloads[type]);
			if (requiredKeys.length > 0) {
				const missing = { ...payloads[type] } as Record<string, unknown>;
				const firstKey = requiredKeys[0];
				if (!firstKey) throw new Error("required Event payload key is missing");
				delete missing[firstKey];
				expect(() =>
					parseEventDraft({ ...draft, payload: missing }),
				).toThrow(`invalid_event_payload: ${type}`);
				expect(() =>
					parseEventDraft({
						...draft,
						payload: { ...payloads[type], [firstKey]: null },
					}),
				).toThrow(`invalid_event_payload: ${type}`);
			}
		}
	});

	it("rejects unregistered types, wrong subjects and extra envelope fields", () => {
		expect(() =>
			parseEventDraft({
				event_type: "legacy.orphaned",
				subject_kind: "turn",
				subject_id: "turn",
				payload: {},
			}),
		).toThrow("unregistered_event_type");
		for (const type of eventTypes) {
			const draft = validDraft(type);
			expect(() =>
				parseEventDraft({ ...draft, forbidden: true }),
			).toThrow("unexpected_event_field: forbidden");
			if (subjectKinds[type] === "operation") {
				expect(() =>
					parseEventDraft({
						...draft,
						operation_id: undefined,
					}),
				).toThrow("requires an Operation subject");
			} else {
				const wrongSubject =
					subjectKinds[type] === "artifact" ? "turn" : "artifact";
				expect(() =>
					parseEventDraft({
						...draft,
						subject_kind: wrongSubject,
					}),
				).toThrow("requires subject_kind");
			}
		}
	});
});
