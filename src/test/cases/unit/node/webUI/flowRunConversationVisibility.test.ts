import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import type {
	ConversationItemDTO,
	ConversationPageDTO,
	ConversationRoomDTO,
	ConversationTurnRepairContextDTO,
	ConversationTurnSummaryDTO,
	NodeRunSummaryDTO,
	TextPreviewDTO,
} from "../../../../../server";
import { idSchema } from "../../../../../core";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { ConversationToolInvocationRow, createOptimisticConversationInput, optimisticConversationInputAcknowledged, optimisticConversationStorageKey, readStoredOptimisticConversationInputs, writeStoredOptimisticConversationInputs } from "../../../../../webUI/conversations/pageConversationTranscript";
import { buildConversationTranscript, groupConversationSegments } from "../../../../../webUI/conversations/conversationTranscriptEntries";
import { ConversationItemRow } from "../../../../../webUI/conversations/conversationItemRow";
import { ConversationPersistedToolInvocationView } from "../../../../../webUI/conversations/conversationFallbackToolRow";
import { visibleConversationFinalResult, ConversationTurnFailureRow } from "../../../../../webUI/conversations/conversationTurnLifecycleRow";
import { MessageContent } from "../../../../../webUI/components/messageMarkdown";
import { aiNodeOwningConversationId } from "../../../../../webUI/conversations/aiNodeConversation";
import { toolInvocationJsonSummaryText } from "../../../../../webUI/operations/genericToolPresentation";
import {
	aiNodeRequestedBy,
} from "../../../../../webUI/graphs/pageAINode";
import {
	liveModelTextStore,
	modelTextStreamId,
} from "../../../../../webUI/data/liveModelText";
import { liveModelActivityStore } from "../../../../../webUI/data/liveModelActivity";
import { ConversationActivityContext } from "../../../../../webUI/conversations/conversationActivityContext";
import type { LiveStatus } from "../../../../../webUI/data/liveConnection";

const liveSessionId = idSchema.parse("session_unit");

describe("node Interrupt room presentation", () => {
	const base: ConversationRoomDTO = { state: "interrupting", flow_run_id: "flow_1", node_run_id: "node_1",
		graph_node_id: "work", node_label: "Review", graph_id: "graph_1", graph_version_id: "version_1" };
	for (const phase of ["pending", "blocked", "prepared"] as const) {
		it(`shows ${phase} cleanup without a node Resume or Continue`, () => {
			const page = conversationPage([turn({ turnId: "old", ordinal: 1, status: "interrupted" })]);
			page.conversation.owner = { kind: "actor", actor_id: "actor_teammate", actor_kind: "teammate", lifecycle: "active" };
			page.room = phase === "prepared" ? { ...base, state: "waiting_reply", waiting_reason: "user_interrupt" }
				: { ...base, interrupt_cleanup: { state: phase, command_id: "interrupt_1", client_command_id: "client_1", old_turn_id: "old",
					error_codes: phase === "blocked" ? ["interrupt_shell_confirmation_pending"] : [] } };
			page.turn_interrupt = { available: false, reason: "interrupt_turn_unavailable" };
			const html = renderConversationView(page);
			expect(html).toContain(phase === "pending" ? "Interrupting…" : phase === "blocked" ? "Interrupt could not finish" : "Interrupted · waiting for your reply");
			expect(html).not.toContain('data-control-action="resume"');
			expect(html).not.toContain(">Continue<");
			const composer = html.slice(html.lastIndexOf('<form class="composer'));
			if (phase === "prepared") expect(composer).not.toMatch(/<textarea[^>]*disabled/);
			else {
				expect(composer).toMatch(/<textarea[^>]*disabled/);
				expect(html).toContain("your draft stays here");
			}
			if (phase === "blocked") {
				expect(html).toContain("Retry Interrupt");
				expect(html).toContain("a command stopped, but its confirmation could not be saved");
			}
		});
	}
});

describe("Fresh Conversation Web transcript", () => {
	it("rediscovers a resumed Turn's frozen report input once, before its output, using stored parts rather than prose", () => {
		const report = item("report_input", "user_input", {
			...textBody("A flattened preview must not replace stored parts"),
			parts: [
				{ type: "text", text: "Before the frozen report" },
				{ type: "restart_report", report_ids: [42], text: "Original accepted report", analysis_only: true,
					snapshot_event_seq: 45, execution_epoch_id: "epoch", omitted_count: 0, members: [] },
				{ type: "text", text: "After the frozen report" },
			],
		});
		const old = turn({ turnId: "interrupted", ordinal: 1, status: "interrupted", input: item("original", "user_input", textBody("Original task")) });
		const resumed = { ...turn({ turnId: "resumed", ordinal: 2, status: "completed", retryOf: old.turn_id,
			input: old.input_item, items: [item("answer", "assistant_output", textBody("Resumed answer"))] }),
			applied_inputs: [report, { ...report, item_id: "wrong_conversation", conversation_id: "other" },
				item("prose_only", "user_input", textBody("Original accepted report"))] };
		const page = conversationPage([old, resumed]);
		for (const duplicateInItems of [false, true]) {
			if (duplicateInItems) resumed.items.unshift(report);
			const entries = buildConversationTranscript(page, { turnId: resumed.turn_id }).filter(entry => entry.kind === "item");
			expect(entries.map(entry => [entry.id, entry.role])).toEqual([["original", "input"], ["report_input", "input"], ["answer", "output"]]);
			// A fresh DTO and render model a page reload: no browser receipt or composer draft exists.
			const html = renderConversationView(JSON.parse(JSON.stringify(page)), { showComposer: false });
			expect(html.match(/class="restart-report-attachment"/g)).toHaveLength(1);
			expect(html.indexOf("Before the frozen report")).toBeLessThan(html.indexOf("Original accepted report"));
			expect(html.indexOf("Original accepted report")).toBeLessThan(html.indexOf("After the frozen report"));
			expect(html.indexOf("After the frozen report")).toBeLessThan(html.indexOf("Resumed answer"));
			expect(html).toContain("Analyze only");
			expect(html).not.toContain("A flattened preview must not replace stored parts");
			expect(html).not.toContain("Reopen report accepted for the interrupted reply.");
		}
	});

	it.each(["completed", "failed", "cancelled", "interrupted"] as const)(
		"ends a %s Turn with its actual terminal time after content and before the next input",
		(status) => {
			const ended = { ...turn({ turnId: "ended", ordinal: 1, status,
				items: [item("answer", "assistant_output", textBody("Recorded answer"))] }),
				terminal_at: "2026-10-21T23:59:59.000Z" };
			if (status === "completed") ended.final_result_preview = textPreview("Recorded answer");
			const next = turn({ turnId: "next", ordinal: 2, status: "running",
				input: item("next_input", "user_input", textBody("Next question")) });
			const page = conversationPage([ended, next]);
			const transcript = buildConversationTranscript(page);
			expect(transcript.map(entry => `${entry.kind}:${entry.turn.turn_id}`)).toEqual([
				"item:ended", "turn_lifecycle:ended", "item:next", "turn_lifecycle:next",
			]);
			const html = renderConversationView(page, { showComposer: false });
			expect(html.match(/class="conversation-turn-ended"/g)).toHaveLength(1);
			expect(html).toContain('dateTime="2026-10-21T23:59:59.000Z"');
			expect(html.indexOf("Recorded answer")).toBeLessThan(html.indexOf("<time"));
			expect(html.indexOf("</time>")).toBeLessThan(html.indexOf("Next question"));
			expect(html.match(/Recorded answer/g)).toHaveLength(1);
			if (status !== "completed") expect(html.indexOf("conversation-failure")).toBeLessThan(html.indexOf("<time"));
		},
	);

	it.each(["running", "waiting_tool", "waiting_input", "paused"] as const)(
		"does not use even a stale terminal_at for an active %s Turn",
		(status) => {
			const active = { ...turn({ turnId: "active", ordinal: 1, status }), terminal_at: "2026-10-22T01:00:00.000Z" };
			expect(renderConversationView(conversationPage([active]), { showComposer: false })).not.toContain("conversation-turn-ended");
		},
	);

	it.each([undefined, "invalid"])("does not invent a completion time when terminal_at is %s", (terminalAt) => {
		const ended = { ...turn({ turnId: "ended", ordinal: 1, status: "completed",
			items: [item("answer", "assistant_output", textBody("Recorded answer"))] }), terminal_at: terminalAt };
		expect(renderConversationView(conversationPage([ended]), { showComposer: false })).not.toContain("conversation-turn-ended");
	});

	it("keeps a completion time for each Turn within one AINode visit, after its published result", () => {
		const turns = [1, 2].map(ordinal => ({ ...turn({ turnId: `visit_${ordinal}`, ordinal, status: "completed" }),
			node_run_id: "node_shared", final_result_preview: textPreview(`Result ${ordinal}`),
			terminal_at: `2026-10-22T01:00:0${ordinal}.000Z` }));
		const page = conversationPage(turns);
		expect(groupConversationSegments(buildConversationTranscript(page))).toHaveLength(1);
		const html = renderConversationView(page, { showComposer: false });
		expect(html.match(/class="conversation-turn-ended"/g)).toHaveLength(2);
		expect(html.indexOf("Result 1")).toBeLessThan(html.indexOf('dateTime="2026-10-22T01:00:01.000Z"'));
		expect(html.indexOf("Result 2")).toBeLessThan(html.indexOf('dateTime="2026-10-22T01:00:02.000Z"'));
	});

	it("segments Teammate node visits around direct chat and keeps a repeated visit color stable", () => {
		const visit = (id: string, ordinal: number, nodeRunId?: string): ConversationTurnSummaryDTO => ({
			...turn({ turnId: id, ordinal, status: "completed", items: [item(`${id}_answer`, "assistant_output", textBody(id))] }),
			...(nodeRunId ? { node_run_id: nodeRunId } : {}),
		});
		const page = conversationPage([visit("node_a_first", 1, "node_a"), visit("direct_chat", 2),
			visit("node_a_later", 3, "node_a"), visit("node_b_first", 4, "node_b")]);
		page.conversation.owner = { kind: "actor", actor_id: "actor_teammate", actor_kind: "teammate", lifecycle: "active" };
		page.title = "Teammate";
		const transcript = buildConversationTranscript(page);
		const segments = groupConversationSegments(transcript);
		expect(segments.map(segment => [segment.nodeRunId, segment.colorIndex])).toEqual([
			["node_a", segments[0]?.colorIndex], [undefined, undefined], ["node_a", segments[0]?.colorIndex], ["node_b", segments[3]?.colorIndex],
		]);
		expect(segments.flatMap(segment => segment.entries)).toEqual(transcript);
		const html = renderConversationView(page, { showComposer: false });
		expect(html.match(new RegExp(`data-node-run-id="node_a" data-segment-color="${segments[0]?.colorIndex}" data-segment-edge="first`, "g"))).toHaveLength(2);
		expect(html).toContain(`data-node-run-id="node_b" data-segment-color="${segments[3]?.colorIndex}" data-segment-edge="first`);
		expect(groupConversationSegments(transcript.filter(entry => entry.turn.node_run_id === "node_b"))[0]?.colorIndex).toBe(segments[3]?.colorIndex);
		expect(html.match(/class="conversation-segment-label"/g)).toHaveLength(3);
		expect(html.indexOf("node_a_first")).toBeLessThan(html.indexOf("direct_chat"));
		expect(html.indexOf("direct_chat")).toBeLessThan(html.indexOf("node_a_later"));
	});
	it("wraps each row of an AINode visit on its own, so paging in or appending Turns keeps the loaded rows", () => {
		const visit = (id: string, ordinal: number): ConversationTurnSummaryDTO => ({
			...turn({ turnId: id, ordinal, status: "completed", items: [item(`${id}_answer`, "assistant_output", textBody(id))] }),
			node_run_id: "node_long",
		});
		const wrappers = (ordinals: number[]) => {
			const html = renderConversationView(conversationPage(ordinals.map((ordinal) => visit(`turn_${ordinal}`, ordinal))), { showComposer: false });
			return [...html.matchAll(/<div class="conversation-segment-row" data-node-run-id="node_long" data-segment-color="[0-5]" data-segment-edge="([a-z ]*)"><\/?[^>]*>/g)].length;
		};
		const newest = buildConversationTranscript(conversationPage([5, 6, 7, 8].map((ordinal) => visit(`turn_${ordinal}`, ordinal))));
		const paged = buildConversationTranscript(conversationPage([1, 2, 3, 4, 5, 6, 7, 8].map((ordinal) => visit(`turn_${ordinal}`, ordinal))));
		const appended = buildConversationTranscript(conversationPage([5, 6, 7, 8, 9].map((ordinal) => visit(`turn_${ordinal}`, ordinal))));
		// The wrapper key is the entry ID; every loaded entry keeps it whichever way the window grows.
		for (const grown of [paged, appended]) expect(grown.map((entry) => entry.id)).toEqual(expect.arrayContaining(newest.map((entry) => entry.id)));
		expect(groupConversationSegments(paged)).toHaveLength(1);
		expect(wrappers([5, 6, 7, 8])).toBe(newest.length);
		expect(wrappers([1, 2, 3, 4, 5, 6, 7, 8])).toBe(paged.length);
	});
 it("keeps saved reasoning facts out of the transcript after the current thinking state ends", () => {
  const reasoning = { ...item("reasoning", "system", { kind: "none" }), reasoning: { summary: ["A saved private summary"] } } as ConversationItemDTO;
  const answer = item("answer", "assistant_output", textBody("Visible answer"));
  const current = turn({ turnId: "reasoned", ordinal: 1, status: "completed", items: [reasoning, answer] });
  const rows = buildConversationTranscript(conversationPage([current]));
  expect(rows.some(row => row.id === "reasoning")).toBe(false);
  expect(rows.some(row => row.id === "answer")).toBe(true);
  expect(renderToStaticMarkup(createElement(ConversationItemRow, { item: reasoning, turn: current }))).toBe("");
 });
 it("shows a context checkpoint as one compacted row with its sizes, never its text", () => {
  const checkpoint = { ...item("checkpoint", "system", { kind: "none" }),
   compaction: { model_call_id: "call_context_compaction_1", source_tokens: 16_900, checkpoint_tokens: 2_104, input_tokens: 412_350 } } as ConversationItemDTO;
  const answer = item("answer", "assistant_output", textBody("Visible answer"));
  const current = turn({ turnId: "compacted", ordinal: 1, status: "completed", items: [checkpoint, answer] });
  const rows = buildConversationTranscript(conversationPage([current]));
  expect(rows.map(row => row.id).filter(id => id === "checkpoint" || id === "answer")).toEqual(["checkpoint", "answer"]);
  const html = renderToStaticMarkup(createElement(ConversationItemRow, { item: checkpoint, turn: current }));
  expect(html).toContain("Context compacted");
  // The history it replaced against the summary; the whole request the summariser read only in the hover text.
  expect(html).toContain("~16,900 → ~2,104 tokens");
  expect(html).toContain("read 412,350 tokens in all");
  expect(html).toContain('role="note"');
  // Without the summarised size only the summary size is shown.
  const unknown = { ...checkpoint, compaction: { model_call_id: "call_context_compaction_2", checkpoint_tokens: 980 } } as ConversationItemDTO;
  expect(renderToStaticMarkup(createElement(ConversationItemRow, { item: unknown, turn: current }))).toContain("summary ~980 tokens");
 });
 it("places applied messages at their delivery boundary once, preserving images and exact Turn/NodeRun scope", () => {
  const input = item("initial", "user_input", textBody("Initial task"));
  const before = { ...item("before", "assistant_output", textBody("Before delivery")), item_ordinal: 4 };
  const tool = { ...toolItem("lookup", "tool_call", "file.read", "Read"), item_ordinal: 5 };
  const result = { ...toolItem("lookup", "tool_result", "file.read", "Result"), item_ordinal: 6 };
  const after = { ...item("after", "assistant_output", textBody("After delivery")), item_ordinal: 7 };
  const applied: ConversationItemDTO = {
   ...item("delivered", "user_input", { kind: "text", text: "Before image After image", parts: [
    { type: "text", text: "Before image" },
    { type: "image", artifact_id: "image_guide", content_url: "/guide-image", mime: "image/png", width: 1, height: 1, detail: "auto" },
    { type: "text", text: "After image" },
   ], truncated: false, omitted_chars: 0, max_chars: 1000 }),
   item_ordinal: 2,
   applied_after_item_ordinal: 6,
   steer: { steer_command_id: "guide", input_item_id: "delivered", target_turn_id: "turn_one", accepted_event_seq: 2, status: "applied", application: { event_seq: 20, model_call_id: "model_two", model_input_ordinal: 5, model_operation_status: "finished" } },
  };
  const one = { ...turn({ turnId: "turn_one", ordinal: 1, status: "completed", input, items: [before, tool, result, after, applied] }), node_run_id: "node_one", applied_inputs: [applied, applied] };
  const unrelated = { ...turn({ turnId: "turn_two", ordinal: 2, status: "completed" }), node_run_id: "node_two", applied_inputs: [applied] };
  const page = conversationPage([one, unrelated]);
  expect(buildConversationTranscript(page).filter(entry => entry.kind !== "turn_lifecycle").map(entry => entry.id)).toEqual(["initial", "before", "tool-invocation-lookup", "delivered", "after"]);
  expect(buildConversationTranscript(page, { turnId: "turn_two" }).some(entry => entry.id === "delivered")).toBe(false);
  const html = renderConversationView(page, { showComposer: false });
  expect(html.match(/data-item-id="delivered"/g)).toHaveLength(1);
  expect(html).toContain('aria-label="User message"');
  expect(html.indexOf("Before image")).toBeLessThan(html.indexOf('src="/guide-image"'));
  expect(html.indexOf('src="/guide-image"')).toBeLessThan(html.indexOf("After image"));
 });
 it("keeps application order at the same boundary and excludes pending or retargeted inputs", () => {
  const makeApplied = (id: string, event: number): ConversationItemDTO => ({
   ...item(id, "user_input", textBody(id)), applied_after_item_ordinal: 0,
   steer: { steer_command_id: id, input_item_id: id, target_turn_id: "target", status: "applied", accepted_event_seq: 1, application: { event_seq: event, model_call_id: "call", model_input_ordinal: event, model_operation_status: "crashed", model_outcome: "failure" } },
  });
  const first = makeApplied("first", 10);
  const second = makeApplied("second", 11);
  const pending = makeApplied("pending", 9);
  if (pending.steer) pending.steer.status = "pending";
  const retargeted = makeApplied("retargeted", 8);
  if (retargeted.steer) retargeted.steer.status = "retargeted";
  const current = { ...turn({ turnId: "target", ordinal: 1, status: "running", items: [{ ...item("reply", "assistant_output", textBody("Reply")), item_ordinal: 5 }] }), applied_inputs: [second, pending, first, retargeted] };
  expect(buildConversationTranscript(conversationPage([current])).filter(entry => entry.kind !== "turn_lifecycle").map(entry => entry.id)).toEqual(["first", "second", "reply"]);
 });

	it("ignores generic NodeRun ownership fields at the AINode Web seam", () => {
		const genericOnly = {
			...nodeRunSummary(),
			conversation_id: "conversation_generic_forbidden",
			turn_id: "turn_generic_forbidden",
		} as NodeRunSummaryDTO;
		expect(aiNodeOwningConversationId(genericOnly)).toBeUndefined();
		expect(aiNodeRequestedBy(genericOnly, undefined)).toEqual({
			actor_id: "actor_captain",
			conversation_id: undefined,
			turn_id: undefined,
		});

		const validated = {
			...genericOnly,
			ai_node_runtime: {
				actor_id: "actor_teammate_exact",
				conversation_id: "conversation_runtime_exact",
				turn_id: "turn_runtime_exact",
			},
			ai_node_interaction: {
				state: "waiting_interaction" as const,
				can_send_message: true,
				can_continue: true,
				continue_selection_order: [
					"user_text",
					"latest_assistant_output",
					"fixed_fallback",
				] as ["user_text", "latest_assistant_output", "fixed_fallback"],
				conversation_id: "conversation_interaction_later",
				turn_id: "turn_interaction_later",
				actions: [],
			},
		};
		expect(aiNodeOwningConversationId(validated)).toBe(
			"conversation_runtime_exact",
		);
		expect(aiNodeRequestedBy(validated, "conversation_runtime_exact")).toEqual(
			{
				actor_id: "actor_teammate_exact",
				conversation_id: "conversation_runtime_exact",
				turn_id: "turn_runtime_exact",
			},
		);
	});

	it("keeps bounded generic Tool summaries", () => {
		expect(
			toolInvocationJsonSummaryText({
				value_kind: "object",
				key_count: 11,
				keys: ["graph_preview_id", "message", "preview_hash"],
				keys_truncated: true,
				key_limit: 3,
				has_string_values: true,
				has_number_values: false,
				has_boolean_values: false,
				has_null_values: false,
				has_array_values: false,
				has_object_values: false,
			}),
		).toBe("11 fields · graph_preview_id, message, preview_hash, …");
	});

	it("reuses the established Tool visibility, Detailed and shared Dropdown budget", () => {
		for (const toolId of [
			"tool:user.input_request",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
		]) {
			const html = renderToStaticMarkup(
				createElement(ConversationToolInvocationRow, {
					sessionId: "session_unit",
					sourceItem: toolItem(
						`internal_${toolId}`,
						"tool_call",
						toolId,
						"SECRET",
					),
					openTab: () => undefined,
				}),
			);
			expect(html).toBe("");
		}

		for (const toolId of ["tool:graph.create", "tool:teammate.update"]) {
			const html = renderToStaticMarkup(
				createElement(ConversationToolInvocationRow, {
					sessionId: "session_unit",
					sourceItem: toolItem(
						`restricted_${toolId}`,
						"tool_call",
						toolId,
						'{"change":true}',
					),
					openTab: () => undefined,
				}),
			);
			expect(html).toContain(toolId);
			expect(html).not.toContain("Open details");
		}

		const inputTail = "INPUT_TAIL_MUST_STAY_HIDDEN";
		const resultTail = "RESULT_TAIL_MUST_STAY_HIDDEN";
		const source = toolItem(
			"budgeted",
			"tool_call",
			"tool:file.read",
			`${"i".repeat(2_500)}${inputTail}`,
		);
		const result = toolItem(
			"budgeted",
			"tool_result",
			"tool:file.read",
			`${"r".repeat(2_500)}${resultTail}`,
		);
		const html = renderToStaticMarkup(
			createElement(ConversationPersistedToolInvocationView, {
                expanded: true,
				sessionId: "session_unit",
				sourceItem: source,
				resultItem: result,
				openTab: () => undefined,
			}),
		);
		expect(html).toContain("Open details");
		expect(html).not.toContain(inputTail);
		expect(html).not.toContain(resultTail);
		expect(html.match(/conversation-tool-omission/g)).toHaveLength(1);
		expect(html.match(/characters omitted/g)).toHaveLength(1);
	});

	it("shows an answered user question as the question and the person's answer, never its raw detail", () => {
		const call = toolItem("exchange", "tool_call", "tool:user.input_request", "SECRET");
		const result = toolItem("exchange", "tool_result", "tool:user.input_request", "SECRET");
		const html = renderToStaticMarkup(createElement(ConversationToolInvocationRow, {
			sessionId: "session_unit",
			sourceItem: { ...call, tool: { ...call.tool!, input_request: { prompt: "## Please decide\n\nContinue or stop?", answer_label: "Decision" } } },
			resultItem: { ...result, tool: { ...result.tool!, input_request: { answer: "Continue, but explain the reason first." } } },
			openTab: () => undefined,
		}));
		expect(html).toContain('data-input-status="answered"');
		expect(html).toContain("Question · Decision");
		expect(html).toContain("<h2");
		expect(html).toContain("Your answer");
		expect(html).toContain("Continue, but explain the reason first.");
		expect(html).not.toContain("SECRET");
		expect(html).not.toContain("Open details");
		// Still waiting: the answer card at the end of the Turn represents it, so this row stays out.
		const { outcome: ignoredSettled, ...waitingTool } = call.tool!;
		const waiting = { ...call, tool: { ...waitingTool, operation_status: "running" as const, input_request: { prompt: "Continue or stop?" } } };
		expect(renderToStaticMarkup(createElement(ConversationToolInvocationRow, {
			sessionId: "session_unit", sourceItem: waiting, openTab: () => undefined,
		}))).toBe("");
		// Ended without an answer (Stop / interrupt): the question stays, with the recorded outcome.
		const cancelled = { ...call, tool: { ...call.tool!, outcome: "cancelled" as const, input_request: { prompt: "Continue or stop?" } } };
		const cancelledHtml = renderToStaticMarkup(createElement(ConversationToolInvocationRow, {
			sessionId: "session_unit", sourceItem: cancelled, openTab: () => undefined,
		}));
		expect(cancelledHtml).toContain('data-input-status="cancelled"');
		expect(cancelledHtml).toContain("Continue or stop?");
		expect(cancelledHtml).toMatch(/No answer · [Cc]ancelled/);
		expect(cancelledHtml).not.toContain("Your answer");
		expect(cancelledHtml).not.toContain("SECRET");
	});

	it("renders causal Item order and one input across a retry chain", () => {
		const page = conversationPage([
			turn({
				turnId: "turn_source",
				ordinal: 1,
				status: "interrupted",
				input: item("input", "user_input", textBody("Retry this")),
				items: [
					item("tool_call", "tool_call", jsonBody('{"path":"safe"}'), {
						producerTurnId: "turn_source",
					}),
					item("tool_result", "tool_result", jsonBody('{"ok":true}'), {
						producerTurnId: "turn_source",
					}),
				],
			}),
			turn({
				turnId: "turn_retry",
				ordinal: 2,
				status: "completed",
				retryOf: "turn_source",
				retryOrdinal: 1,
				items: [
					item("assistant", "assistant_output", textBody("Recovered"), {
						producerTurnId: "turn_retry",
					}),
				],
			}),
		]);
		const transcript = buildConversationTranscript(page);
		expect(
			transcript.flatMap((entry) =>
				entry.kind === "item" ? [entry.item.item_id] : [entry.id],
			),
		).toEqual([
			"input",
			"tool_call",
			"tool_result",
			"turn-lifecycle-turn_source",
			"assistant",
		]);
		expect(
			transcript.filter(
				(entry) => entry.kind === "item" && entry.item.item_id === "input",
			),
		).toHaveLength(1);
	});

	it("keeps queued accepted input outside the applied transcript", () => {
		const page = conversationPage([
			turn({
				turnId: "turn_started",
				ordinal: 1,
				status: "running",
				input: item("input_started", "user_input", textBody("Started")),
			}),
		]);
		page.queued_inputs = [
			queued("command_second", "input_second", "Second", 2),
			queued("command_first", "input_first", "First", 1),
		];
		expect(
			buildConversationTranscript(page).flatMap((entry) =>
				entry.kind === "item" ? [entry.item.item_id] : [],
			),
		).toEqual(["input_started"]);
	});

	it("acknowledges identical optimistic inputs only from their exact accepted identity", () => {
		const oldSameText = createOptimisticConversationInput("Same text");
		const first = createOptimisticConversationInput("Same text");
		const second = createOptimisticConversationInput("Same text");
		const page = conversationPage([]);
		page.recent_turns = [
			turn({
				turnId: "turn_old",
				ordinal: 1,
				status: "completed",
				input: item("old_applied", "user_input", textBody("Same text")),
			}),
		];
		expect(optimisticConversationInputAcknowledged(oldSameText, page)).toBe(
			false,
		);
		expect(optimisticConversationInputAcknowledged(first, page)).toBe(false);
		expect(optimisticConversationInputAcknowledged(second, page)).toBe(false);

		const acceptedFirst = { ...first, acceptedCommandId: "command_first" };
		expect(optimisticConversationInputAcknowledged(acceptedFirst, page)).toBe(
			false,
		);
		page.has_more_queued_inputs = true;
		expect(optimisticConversationInputAcknowledged(acceptedFirst, page)).toBe(
			false,
		);
		page.has_more_queued_inputs = false;
		page.queued_inputs = [
			queued("command_first", "accepted_first", "Same text", 1),
		];
		expect(optimisticConversationInputAcknowledged(acceptedFirst, page)).toBe(
			true,
		);
		expect(optimisticConversationInputAcknowledged(acceptedFirst, page, false)).toBe(false);
		expect(optimisticConversationInputAcknowledged(second, page)).toBe(false);
		expect(acceptedFirst.acceptedCommandId).toBe("command_first");
		expect(acceptedFirst.clientCommandId).not.toBe(second.clientCommandId);
	});

	it("acknowledges a running input before HTTP completion without merging identical submissions", () => {
		const first = createOptimisticConversationInput("Same text");
		const second = createOptimisticConversationInput("Same text");
		const applied = item("input_running", "user_input", textBody("Same text"));
		applied.accepted_client_command_id = first.clientCommandId;
		const page = conversationPage([turn({
			turnId: "turn_running", ordinal: 1, status: "running", input: applied,
		})]);
		expect(first.acceptedCommandId).toBeUndefined();
		expect(optimisticConversationInputAcknowledged(first, page)).toBe(true);
		expect(optimisticConversationInputAcknowledged(second, page)).toBe(false);
		const queuedSecond = queued("command_second", "input_second", "Same text", 1);
		queuedSecond.item.accepted_client_command_id = second.clientCommandId;
		page.queued_inputs = [queuedSecond];
		expect(optimisticConversationInputAcknowledged(second, page)).toBe(true);
	});

	it("persists exact accepted identities per Session and Conversation across reload", () => {
		const values = new Map<string, string>();
		const storage = {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => void values.delete(key),
		};
		const first = { ...createOptimisticConversationInput("Identical"), acceptedCommandId: "command_exact_first" };
		const second = { ...createOptimisticConversationInput("Identical"), acceptedCommandId: "command_exact_second" };
		writeStoredOptimisticConversationInputs(
			"session_exact",
			"conversation_captain",
			[first],
			storage,
		);
		writeStoredOptimisticConversationInputs(
			"session_exact",
			"conversation_ai",
			[second],
			storage,
		);
		expect(
			readStoredOptimisticConversationInputs(
				"session_exact",
				"conversation_captain",
				storage,
			),
		).toEqual([first]);
		expect(
			readStoredOptimisticConversationInputs(
				"session_exact",
				"conversation_ai",
				storage,
			),
		).toEqual([second]);
		expect(
			values.has(
				optimisticConversationStorageKey("other", "conversation_captain"),
			),
		).toBe(false);

		writeStoredOptimisticConversationInputs(
			"session_exact",
			"conversation_captain",
			[],
			storage,
		);
		expect(
			readStoredOptimisticConversationInputs(
				"session_exact",
				"conversation_captain",
				storage,
			),
		).toEqual([]);
	});

	it("keeps queued guidance outside the AINode transcript", () => {
		const page = conversationPage([]);
		page.conversation.owner = {
			kind: "default_ai_node",
			discriminator: "actor_default_ai_node",
		};
		page.queued_inputs = [
			{
				...queued(
					"command_guidance",
					"item_guidance",
					"Queued guidance body",
					1,
				),
				command_type: "ainode.send_message",
			},
		];
		const reloaded = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: new QueryClient() },
				createElement(ConversationView, {
					sessionId: "session_unit",
					conversation: page,
					openTab: () => undefined,
					showComposer: false,
					showHeader: false,
				}),
			),
		);
		expect(reloaded).not.toContain('aria-label="Queued guidance"');
		expect(reloaded).not.toContain("Queued guidance body");
	});

	// Resume of a cut-off Captain reply sits in the composer row beside Send; the transcript never carries it.
	const transcriptPart = (html: string) => html.slice(0, html.indexOf('<form class="composer') < 0 ? undefined : html.indexOf('<form class="composer'));
	const composerRow = (html: string) => html.match(/<div class="input-control-row">[\s\S]*?<\/form>/)?.[0] ?? "";

	it("shows an interrupted Captain Turn without a Resume in the transcript, and Resume beside Captain's Send box", () => {
		const page = conversationPage([
			turn({
				turnId: "turn_interrupted_exact",
				ordinal: 1,
				status: "interrupted",
				input: item("resume_shared_input", "user_input", textBody("Resume me")),
			}),
		]);
		page.pending_resume = { source_turn_id: "turn_interrupted_exact", retryable_event_seq: 40, epoch_id: undefined, exit_kind: undefined, had_work: false, boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [] };
		const html = renderConversationView(page);
		expect(html).toContain("turn_interrupted_exact");
		expect(transcriptPart(html)).not.toContain(" Resume</button>");
		expect(html).not.toContain(" Continue</button>");
		expect(composerRow(html)).toContain('data-turn-id="turn_interrupted_exact"');
		expect(composerRow(html)).toContain('data-control-action="resume"');
	});

	it("offers Resume only for the exact retryable Turn, also when it is off the visible window, and never beside a newer active Turn", () => {
		const completedSource = conversationPage([
			turn({
				turnId: "turn_visible_completed",
				ordinal: 41,
				status: "completed",
			}),
		]);
		completedSource.has_older_turns = true;
		completedSource.pending_resume = { source_turn_id: "turn_hidden_retryable", retryable_event_seq: 40, epoch_id: undefined, exit_kind: undefined, had_work: false, boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [] };
		const hiddenHtml = renderConversationView(completedSource);
		expect(transcriptPart(hiddenHtml)).not.toContain('data-turn-id="turn_hidden_retryable"');
		expect(transcriptPart(hiddenHtml)).not.toContain(" Resume</button>");
		expect(composerRow(hiddenHtml)).toContain('data-turn-id="turn_hidden_retryable"');

		const resolved = { ...completedSource };
		delete resolved.pending_resume;
		const resolvedHtml = renderConversationView(resolved);
		expect(resolvedHtml).not.toContain(" Resume</button>");

		const newerActive = conversationPage([
			turn({ turnId: "turn_visible_running", ordinal: 42, status: "running" }),
		]);
		newerActive.retryable_interrupted_turn_id = "turn_older_retryable";
		const activeHtml = renderConversationView(newerActive);
		expect(activeHtml).toContain('data-turn-id="turn_visible_running"');
		expect(activeHtml).not.toContain(" Pause</button>");
		expect(activeHtml).not.toContain(" Stop</button>");
		expect(activeHtml).not.toContain(" Resume</button>");
	});

	it("binds live text and activity only to the newest active ModelCall", () => {
		liveModelTextStore.clearSession(liveSessionId);
		liveModelActivityStore.clearSession(liveSessionId);
		const active = turn({
			turnId: "turn_live_model",
			ordinal: 1,
			status: "running",
			input: item("live_input", "user_input", textBody("Stream")),
		});
		active.active_model_call_id = "model_call_newest";
		const page = conversationPage([active]);
		liveModelActivityStore.append({
			kind: "model_activity",
			session_id: liveSessionId,
			server_message_id: "activity_newest",
			sent_at: "2026-09-02T00:00:02.000Z",
			model_call_id: "model_call_newest",
			tool_call_id: "call_file",
			tool_id: "tool:file.read",
			status: "preparing",
		});
		let html = renderConversationView(page, { showComposer: false });
		expect(html).toContain("Last tool selected: file read");
		expect(html).toContain("Working…");

		liveModelTextStore.append({
			kind: "content_delta",
			session_id: liveSessionId,
			server_message_id: "old_text",
			sent_at: "2026-09-02T00:00:03.000Z",
			stream_id: modelTextStreamId("model_call_old"),
			content_kind: "model_text",
			text_delta: "STALE_PRIOR_CALL_TEXT",
		});
		liveModelTextStore.append({
			kind: "content_delta",
			session_id: liveSessionId,
			server_message_id: "new_text",
			sent_at: "2026-09-02T00:00:04.000Z",
			stream_id: modelTextStreamId("model_call_newest"),
			content_kind: "model_text",
			text_delta: "FRESH_NEWEST_CALL_TEXT",
		});
		html = renderConversationView(page, { showComposer: false });
		expect(html).toContain("FRESH_NEWEST_CALL_TEXT");
		expect(html).not.toContain("STALE_PRIOR_CALL_TEXT");
		expect(html).not.toContain("Working…");
		expect(html).not.toContain("Last tool selected: file read");
		expect(html).not.toContain('data-testid="turn-activity"');
		active.active_model_call_id = "model_call_next";
		html = renderConversationView(page, { showComposer: false });
		expect(html).toContain("Working…");
		expect(html).not.toContain("Last tool selected");
		expect(html).not.toContain("FRESH_NEWEST_CALL_TEXT");
		delete active.active_model_call_id;
		expect(renderConversationView(page, { showComposer: false })).toContain("Working…");
	});

	it.each([
		["queued", "Queued — waiting to start"],
		["running", "Working…"],
		["pausing", "Pausing…"],
		["waiting_input", "Waiting for input"],
		// A tool call is the Turn's own work; Captain waiting for its spawned Agent stays waiting.
		["waiting_agent", "Waiting for agent"],
		["waiting_tool", "Working…"],
		["paused", "Paused"],
	] as const)("keeps %s Turn status with or without an active model", (status, label) => {
		const active = turn({ turnId: "turn_status", ordinal: 1, status });
		for (const modelCallId of [undefined, "model_call_status"]) {
			active.active_model_call_id = modelCallId;
			const html = renderConversationView(conversationPage([active]), { showComposer: false });
			expect(html).toContain(label);
			expect(html.match(/data-testid="turn-activity"/g)).toHaveLength(1);
			if (status === "paused" || status === "waiting_input" || status === "waiting_agent") expect(html).not.toContain("working-dots");
			if (status !== "waiting_agent") expect(html).not.toMatch(/Waiting (for )?(tool|agent)/);
		}
	});

	it.each(["completed", "failed", "cancelled", "interrupted"] as const)(
		"ends activity only at %s and isolates the next Turn",
		(status) => {
			const settled = turn({ turnId: "turn_settled", ordinal: 1, status });
			settled.active_model_call_id = "model_call_stale_terminal";
			const page = conversationPage([settled]);
			expect(renderConversationView(page, { showComposer: false })).not.toContain('data-testid="turn-activity"');
			page.recent_turns.push(turn({ turnId: "turn_next", ordinal: 2, status: "running" }));
			const html = renderConversationView(page, { showComposer: false });
			expect(html.match(/data-testid="turn-activity"/g)).toHaveLength(1);
			expect(html).toContain('data-turn-id="turn_next"');
			expect(html).toContain("Working…");
			expect(html).not.toContain("Last tool selected");
		},
	);

	it.each(["Reconnecting", "Offline", "Reload needed", "Snapshot"] as const)(
		"keeps an honest status through %s",
		(live) => {
			const active = turn({ turnId: "turn_connection", ordinal: 1, status: "running" });
			const html = renderConversationView(conversationPage([active]), { showComposer: false, live });
			expect(html).toContain('data-testid="turn-activity"');
			expect(html).toContain(live === "Reconnecting" ? "Reconnecting — confirming turn status" : "Turn status unconfirmed");
			expect(html).not.toContain("Working…");
			expect(html).not.toContain("Last tool selected");
		},
	);

	it("uses Session pause state for parked Captain, Teammate and AINode Turns", () => {
		const active = turn({ turnId: "turn_parked", ordinal: 1, status: "running" });
		const page = conversationPage([active]);
		const paused = renderConversationView(page, { showComposer: false, sessionStatus: "paused" });
		expect(paused).toContain("Paused — use Continue Session to resume");
		expect(paused).not.toContain("working-dots");
		expect(paused).not.toContain("Working…");
		expect(renderConversationView(page, { showComposer: false, sessionStatus: "pausing" })).toContain("Pausing — waiting for current work to settle");
		expect(renderConversationView(page, { showComposer: false, sessionStatus: "running" })).toContain("Working…");
		expect(renderConversationView(page, { showComposer: false, readStateUncertain: true })).toContain("Turn status unconfirmed");
	});

	it.each(["failed", "cancelled", "interrupted"] as const)(
		"shows a truthful %s boundary without inventing an assistant response",
		(status) => {
			const terminal = turn({
				turnId: `turn_${status}`,
				ordinal: 1,
				status,
				input: item(
					`${status}_input`,
					"user_input",
					textBody("Please do this"),
				),
			});
			const transcript = buildConversationTranscript(
				conversationPage([terminal]),
			);
			expect(transcript.map((entry) => entry.kind)).toEqual([
				"item",
				"turn_lifecycle",
			]);
			expect(
				transcript.some(
					(entry) =>
						entry.kind === "item" &&
						entry.item.item_kind === "assistant_output",
				),
			).toBe(false);
			const html = renderToStaticMarkup(
				createElement(ConversationTurnFailureRow, { turn: terminal }),
			);
			expect(html).toContain(`data-turn-status="${status}"`);
			expect(html).not.toContain("No final assistant response");
			expect(html).toContain(status === "cancelled"
				? "This request was stopped."
				: status === "interrupted"
					? "This request was interrupted before completion."
					: "This request could not be completed.");
		},
	);

	it.each(["failed", "cancelled", "interrupted"] as const)(
		"preserves genuine progress with one %s notice",
		(status) => {
			const terminal = turn({ turnId: "turn_progress", ordinal: 1, status });
			terminal.items = [item("actual_progress", "assistant_output", textBody("The file has been saved."))];
			if (status === "failed") terminal.failure = {
				category: "provider_unavailable",
				message: "The model service is unavailable.",
				recovery_hint: "Check your network connection and configured proxy or VPN, then try again.",
			};
			const page = conversationPage([terminal]);
			expect(buildConversationTranscript(page).map((entry) => entry.kind)).toEqual(["item", "turn_lifecycle"]);
			const html = renderConversationView(page, { showComposer: false });
			expect(html).toContain("The file has been saved.");
			expect(html.match(/conversation-failure/g)).toHaveLength(1);
			expect(html).not.toContain("No final assistant response");
			if (status === "failed") expect(html).toContain("configured proxy or VPN");
		},
	);

	it("renders text, structured JSON and attachment-only Item bodies", () => {
		const owningTurn = turn({
			turnId: "turn",
			ordinal: 1,
			status: "completed",
		});
		const json = renderToStaticMarkup(
			createElement(ConversationItemRow, {
				turn: owningTurn,
				item: item("json", "tool_result", jsonBody('{"ok":true}')),
			}),
		);
		expect(json).toContain("ok: true");
		expect(json).not.toContain("{&quot;ok&quot;:true}");
		const attachment = item("attachment", "user_input", { kind: "none" });
		attachment.artifact_refs = [
			{ artifact_id: "artifact_safe", role: "attachment", ordinal: 0 },
		];
		const attachmentHtml = renderToStaticMarkup(
			createElement(ConversationItemRow, {
				turn: owningTurn,
				item: attachment,
			}),
		);
		expect(attachmentHtml).toContain("artifact_safe");
		expect(attachmentHtml).not.toContain("No inline body");
	});

	it("renders one result row for every completed AINode Turn", () => {
		const attemptOne: ConversationTurnSummaryDTO = {
			...turn({
				turnId: "turn_attempt_1",
				ordinal: 1,
				status: "completed",
				input: item("attempt_1_input", "user_input", textBody("Write one sentence.")),
			}),
			node_run_id: "node_run_attempt_1",
			final_result_preview: textPreview("A puppy runs happily in the sunshine"),
		};
		const attemptTwo: ConversationTurnSummaryDTO = {
			...turn({
				turnId: "turn_attempt_2",
				ordinal: 2,
				status: "completed",
				input: item("attempt_2_input", "system", textBody("Revise the sentence.")),
			}),
			node_run_id: "node_run_attempt_2",
			final_result_preview: {
				...textPreview("A puppy runs happily in the sunshine."),
				truncated: true,
				omitted_chars: 100,
			},
			final_result_ref: { flow_run_id: "flow_attempts", node_result_id: "result_attempt_2" },
		};
		// A Turn whose assistant Item already carries the result text shows it once.
		const alreadyVisible: ConversationTurnSummaryDTO = {
			...turn({
				turnId: "turn_visible",
				ordinal: 3,
				status: "completed",
				items: [item("visible_output", "assistant_output", textBody("Final answer."))],
			}),
			node_run_id: "node_run_visible",
			final_result_preview: textPreview("Final answer."),
		};
		const page = conversationPage([attemptOne, attemptTwo, alreadyVisible]);
		expect(
			buildConversationTranscript(page).map((entry) => `${entry.kind}:${entry.turn.turn_id}`),
		).toEqual([
			"item:turn_attempt_1",
			"turn_lifecycle:turn_attempt_1",
			"item:turn_attempt_2",
			"turn_lifecycle:turn_attempt_2",
			"item:turn_visible",
		]);
		const html = renderConversationView(page, { showComposer: false });
		expect(html.match(/data-testid="ai-node-final-result"/g)).toHaveLength(2);
		expect(html).toContain('data-turn-id="turn_attempt_1"');
		expect(html).toContain('data-turn-id="turn_attempt_2"');
		expect(html).toContain("A puppy runs happily in the sunshine.");
		expect(html).toContain("Result preview · 100 characters omitted.");
		expect(html.match(/ai-node-result-omission/g)).toHaveLength(1);
		expect(html.match(/Open full output/g)).toHaveLength(1);
		expect(html).not.toContain("conversation-lifecycle");
		expect(html.match(/Final answer\./g)).toHaveLength(1);
	});

	it("renders a repair Turn's system prompt as a Guard repair card", () => {
		const prompt =
			"Guard: output_guard Revise AINode write_sentence so node output accepts the result.";
		const promptItem = item("repair_prompt", "system", textBody(prompt));
		const repairContext: ConversationTurnRepairContextDTO = {
			guard_id: "output_guard",
			target_label: "Check sentence",
			source_label: "Write sentence",
			reason: "Output must end with a full stop.",
			expected: "。$",
			actual: "A puppy runs happily in the sunshine",
			repair_attempt: 1,
			max_repair_attempts: 3,
		};
		const repairTurn: ConversationTurnSummaryDTO = {
			...turn({ turnId: "turn_repair", ordinal: 2, status: "completed", input: promptItem }),
			node_run_id: "node_run_repair",
			repair_context: repairContext,
		};
		const html = renderToStaticMarkup(
			createElement(ConversationItemRow, { turn: repairTurn, item: promptItem }),
		);
		expect(html).toContain("conversation-guard-repair");
		expect(html).toContain('data-guard-id="output_guard"');
		expect(html).toContain('data-item-kind="system"');
		expect(html).toContain("Guard repair");
		expect(html).toContain(
			"<strong>Check sentence</strong> rejected the output from <strong>Write sentence</strong>",
		);
		expect(html).toContain("Output must end with a full stop.");
		expect(html).toContain("<code>。$</code>");
		expect(html).toContain("<code>A puppy runs happily in the sunshine</code>");
		expect(html).toContain("repair 1 of 3");
		expect(html).toContain("<summary>Show prompt</summary>");
		expect(html).toContain("Revise AINode write_sentence");
		expect(html.indexOf("<details")).toBeLessThan(html.indexOf("Revise AINode write_sentence"));
		expect(html).not.toContain(">System<");

		// A node's own output Guard names the same node on both sides.
		const own = renderToStaticMarkup(
			createElement(ConversationItemRow, {
				turn: {
					...repairTurn,
					repair_context: { ...repairContext, target_label: "Write sentence" },
				},
				item: promptItem,
			}),
		);
		expect(own).toContain("<strong>Write sentence</strong> rejected its own output");

		// Without repair_context the same system Item keeps its plain rendering,
		// and other Items of a repair Turn are not cards either.
		const plain = renderToStaticMarkup(
			createElement(ConversationItemRow, {
				turn: turn({ turnId: "turn_plain", ordinal: 1, status: "completed", input: promptItem }),
				item: promptItem,
			}),
		);
		expect(plain).toContain(">System<");
		expect(plain).not.toContain("Guard repair");
		const output = renderToStaticMarkup(
			createElement(ConversationItemRow, {
				turn: repairTurn,
				item: item("repair_output", "assistant_output", textBody("A puppy runs happily in the sunshine.")),
			}),
		);
		expect(output).not.toContain("Guard repair");
	});

	it("renders a node-owned Turn failure with its recorded reason and hint", () => {
		const failed = turn({ turnId: "turn_model_gave_up", ordinal: 1, status: "failed" });
		failed.failure = {
			category: "model_gave_up",
			message: "The model gave up: the guard cannot be satisfied.",
			recovery_hint: "Send guidance, then resume.",
		};
		const html = renderToStaticMarkup(
			createElement(ConversationTurnFailureRow, { turn: failed }),
		);
		expect(html).toContain("The model gave up: the guard cannot be satisfied.");
		expect(html).toContain("Send guidance, then resume.");
		expect(html).not.toContain("This request could not be completed.");
	});

	it("deduplicates an AINode final result against assistant Items", () => {
		expect(visibleConversationFinalResult("  Final answer.  ", [])).toBe(
			"Final answer.",
		);
		expect(
			visibleConversationFinalResult("Final answer.", [
				item("assistant", "assistant_output", textBody("Final answer.")),
			]),
		).toBeUndefined();
		const truncated = item(
			"assistant_truncated",
			"assistant_output",
			textBody("Shared preview"),
		);
		truncated.body = {
			kind: "text",
			text: "Shared preview",
			truncated: true,
			omitted_chars: 100,
			max_chars: "Shared preview".length,
		};
		expect(
			visibleConversationFinalResult("Shared preview but distinct result", [
				truncated,
			]),
		).toBe("Shared preview but distinct result");
	});

	it("renders complete GFM with code-block controls", () => {
		const html = renderToStaticMarkup(
			createElement(MessageContent, {
				text: [
					"## Result",
					"",
					"- **first**",
					"- second",
					"",
					"| Stage | Result |",
					"| --- | --- |",
					"| Revised pytest | 26 passed |",
					"",
					"- [x] Verified",
					"",
					"~~Superseded~~",
					"",
					"```ts",
					"const value: number = 1;",
					"```",
				].join("\n"),
			}),
		);
		expect(html).toContain('data-streamdown="heading-2"');
		expect(html).toContain('data-streamdown="unordered-list"');
		expect(html).toContain('data-streamdown="code-block"');
		expect(html).toContain('data-streamdown="code-block-copy-button"');
		expect(html).toContain('aria-label="Wrap code lines"');
		expect(html).toMatch(/<table[\s>]/);
		expect(html).toMatch(/<th[^>]*>Stage<\/th>/);
		expect(html).toMatch(/<td[^>]*>26 passed<\/td>/);
		expect(html).toContain('type="checkbox"');
		expect(html).toMatch(/<del[^>]*>Superseded<\/del>/);
	});

	it("keeps linked images and unsafe links out of invalid nested controls", () => {
		const html = renderToStaticMarkup(
			createElement(MessageContent, {
				text: [
					'<p><a href="https://example.test/docs"><img src="https://example.test/image.png" alt="Architecture"></a></p>',
					"",
					"<p>Before<div>Block content</div>After</p>",
					"",
					"[Unsafe](javascript:alert(1))",
				].join("\n"),
			}),
		);
		expect(html).toContain('data-streamdown="link"');
		expect(html).toContain('data-streamdown="image"');
		expect(html).not.toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<button/);
		expect(html).not.toMatch(/<p[^>]*>\s*<div/);
		expect(html).not.toContain("javascript:alert");
	});

	it("does not truncate a complete 90k Markdown message", () => {
		const terminalMarker = "END_OF_COMPLETE_MESSAGE_8d6f";
		const fences = Array.from({ length: 119 }, (_, index) => {
			const sentinel = `CODE_BLOCK_${String(index + 1).padStart(3, "0")}`;
			return `### Block ${index + 1}\n\n\`\`\`typescript\n${sentinel} ${"exact source text ".repeat(44)}\n\`\`\``;
		});
		const text = `# Complete stress document\n\n${fences.join("\n\n")}\n\n${terminalMarker}`;
		const html = renderToStaticMarkup(createElement(MessageContent, { text }));
		expect(text.length).toBeGreaterThan(90_000);
		expect(html.match(/data-streamdown="code-block"/g)).toHaveLength(119);
		expect(html).toContain("CODE_BLOCK_001");
		expect(html).toContain("CODE_BLOCK_119");
		expect(html).toContain(terminalMarker);
		expect(html).not.toContain("characters omitted");
	});

	it("applies Shiki token colors without requiring Tailwind", () => {
		const styles = readFileSync(
			new URL("../../../../../webUI/styles/base/09-markdown.css", import.meta.url),
			"utf8",
		);
		expect(styles).toContain('span[style*="--sdm-c"]');
		expect(styles).toContain("color: var(--sdm-c, inherit);");
		expect(styles).toContain("code-block-wrap");
	});
});

function conversationPage(
	turns: ConversationTurnSummaryDTO[],
): ConversationPageDTO {
	const conversationRef = {
		kind: "conversation" as const,
		session_id: "session_unit",
		conversation_id: "conversation_captain",
	};
	return {
		status: "ok",
		kind: "conversation",
		session_id: "session_unit",
		conversation_id: "conversation_captain",
		title: "Captain",
		conversation_status: "open",
		target_ref: conversationRef,
		read_model_hints: [],
		related_refs: [],
		conversation: {
			conversation_id: "conversation_captain",
			owner: {
				kind: "actor",
				actor_id: "actor_captain",
				actor_kind: "captain",
				lifecycle: "active",
			},
			title: "Captain",
			status: "open",
			created_at: "2026-09-02T00:00:00.000Z",
			target_ref: conversationRef,
		},
		recent_turns: turns,
		queued_inputs: [],
		pending_input_requests: [],
		has_older_turns: false,
		has_more_queued_inputs: false,
		limits: { turns: 40, queued_inputs: 40, item_preview_chars: 16_384 },
	};
}

function turn(input: {
	turnId: string;
	ordinal: number;
	status: ConversationTurnSummaryDTO["status"];
	input?: ConversationItemDTO;
	items?: ConversationItemDTO[];
	retryOf?: string;
	retryOrdinal?: number;
}): ConversationTurnSummaryDTO {
	return {
		turn_id: input.turnId,
		conversation_id: "conversation_captain",
		turn_ordinal: input.ordinal,
		status: input.status,
		actor: {
			kind: "actor",
			actor_id: "actor_captain",
			actor_kind: "captain",
			lifecycle: "active",
		},
		input_item_id: input.input?.item_id ?? "shared_input",
		...(input.input ? { input_item: input.input } : {}),
		retry_captain_turn_id: input.retryOf ?? input.turnId,
		...(input.retryOf ? { retry_of_turn_id: input.retryOf } : {}),
		retry_ordinal: input.retryOrdinal ?? 0,
		ready_event_seq: input.ordinal,
		items: input.items ?? [],
		dependencies: [],
		target_ref: {
			kind: "conversation_turn",
			session_id: "session_unit",
			conversation_id: "conversation_captain",
			turn_id: input.turnId,
		},
		created_at: `2026-09-02T00:00:0${input.ordinal}.000Z`,
	};
}

function item(
	itemId: string,
	itemKind: ConversationItemDTO["item_kind"],
	body: ConversationItemDTO["body"],
	options: { producerTurnId?: string } = {},
): ConversationItemDTO {
	return {
		item_id: itemId,
		conversation_id: "conversation_captain",
		item_ordinal: 1,
		item_kind: itemKind,
		...(options.producerTurnId
			? { producer_turn_id: options.producerTurnId }
			: {}),
		body,
		artifact_refs: [],
		created_at: "2026-09-02T00:00:01.000Z",
	};
}

function toolItem(
	toolInvocationId: string,
	itemKind: "tool_call" | "tool_result",
	toolId: string,
	body: string,
): ConversationItemDTO {
	return {
		...item(
			`${itemKind}_${toolInvocationId}`,
			itemKind,
			jsonBody(JSON.stringify({ body })),
			{ producerTurnId: "turn_tool_policy" },
		),
		tool: {
			tool_invocation_id: toolInvocationId,
			tool_id: toolId,
			operation_status: "finished",
			outcome: "success",
			detail: {
				kind: "json",
				value: { body },
				omitted: false,
				omitted_chars: 0,
				omitted_records: 0,
			},
			operation_ref: {
				kind: "operation",
				session_id: "session_unit",
				operation_id: toolInvocationId,
			},
		},
	};
}

function textBody(text: string): Extract<ConversationItemDTO["body"], { kind: "text" }> {
	return {
		kind: "text",
		text,
		truncated: false,
		omitted_chars: 0,
		max_chars: text.length,
	};
}

function textPreview(text: string): TextPreviewDTO {
	return { text, truncated: false, omitted_chars: 0, max_chars: 16_384 };
}

function jsonBody(preview: string): ConversationItemDTO["body"] {
	return {
		kind: "json",
		preview,
		truncated: false,
		omitted_chars: 0,
		max_chars: preview.length,
	};
}

function queued(
	commandId: string,
	itemId: string,
	text: string,
	position: number,
): ConversationPageDTO["queued_inputs"][number] {
	return {
		command_id: commandId,
		command_type: "captain.send_message",
		queue_scope: "conversation:conversation_captain",
		queue_seq: position,
		queue_position: position,
		status: "queued",
		item: {
			...item(itemId, "user_input", textBody(text)),
			accepted_command_id: commandId,
		},
		created_at: "2026-09-02T00:00:01.000Z",
		updated_at: "2026-09-02T00:00:01.000Z",
	};
}

function nodeRunSummary(): NodeRunSummaryDTO {
	return {
		node_run_id: "node_run_web_owner",
		graph_node_id: "ai",
		attempt: 1,
		status: "waiting_interaction",
		execution_state: "ran",
		has_error: false,
		created_at: "2026-09-03T00:00:00.000Z",
		pending_ai_node_user_message_count: 0,
		ready_event_seq: 1,
	};
}

function renderConversationView(
	page: ConversationPageDTO,
	options: {
		showComposer?: boolean;
		live?: LiveStatus;
		sessionStatus?: "running" | "pausing" | "paused";
		readStateUncertain?: boolean;
	} = {},
): string {
	return renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: new QueryClient() },
			createElement(ConversationActivityContext.Provider, {
				value: { live: options.live ?? "Live", sessionStatus: options.sessionStatus },
			}, createElement(ConversationView, {
				sessionId: page.session_id,
				conversation: page,
				openTab: () => undefined,
				...options,
			})),
		),
	);
}
