import { describe, expect, it } from "vitest";
import type { ConversationItemDTO, ConversationTurnSummaryDTO } from "../../../../../server";
import { conversationInputEntries } from "../../../../../webUI/conversations/input/conversationInputsNavigator";

const item = (id: string, text: string, extra: Partial<ConversationItemDTO> = {}): ConversationItemDTO => ({
	item_id: id, conversation_id: "conversation_c", item_ordinal: Number(id.replace(/\D/g, "")) || 1, item_kind: "user_input",
	body: { kind: "text", text, truncated: false, omitted_chars: 0, max_chars: 4000 }, artifact_refs: [], created_at: "2026-10-31T01:02:03.000Z",
	...extra,
});
const turn = (ordinal: number, extra: Partial<ConversationTurnSummaryDTO>): ConversationTurnSummaryDTO =>
	({ turn_id: `turn_${ordinal}`, turn_ordinal: ordinal, status: "completed", conversation_id: "conversation_c", items: [], ...extra }) as unknown as ConversationTurnSummaryDTO;

describe("Messages list entries", () => {
	it("lists each Turn's opening input oldest first, named by who sent it, then guidance applied to that Turn", () => {
		const guidance = item("item_9", "also check the hotels", {
			steer: { status: "applied", target_turn_id: "turn_3" } as unknown as ConversationItemDTO["steer"],
		});
		const entries = conversationInputEntries([
			turn(3, { input_item: item("item_7", "  plan   the trip\nnow "), applied_inputs: [guidance] }),
			turn(1, { input_item: item("item_1", "x".repeat(100)), node_ref: { flow_run_id: "f", graph_node_id: "n", node_label: "Plan route" } }),
			turn(2, { input_item: item("item_4", "draft it"), delegation: { parent_label: "Captain agent" } as ConversationTurnSummaryDTO["delegation"] }),
			turn(4, { input_item: item("item_12", "", { item_kind: "system" }) }),
		], "conversation_c");
		expect(entries.map((entry) => [entry.turnOrdinal, entry.source, entry.kind, entry.preview])).toEqual([
			[1, "Plan route", "message", `${"x".repeat(80)}…`],
			[2, "Task from Captain agent", "message", "draft it"],
			[3, "You", "message", "plan the trip now"],
			[3, "You", "guidance", "also check the hotels"],
		]);
	});

	it("names the person's reply in a node's room as theirs and lists a Guard's repair prompt under its node", () => {
		const node = { flow_run_id: "f", graph_node_id: "n", node_label: "Plan route" };
		const entries = conversationInputEntries([
			turn(1, { input_item: item("item_1", "use the coast road", { accepted_command_id: "command_1" }), node_ref: node }),
			turn(2, { input_item: item("item_2", "Fix the plan", { item_kind: "system" }), node_ref: node,
				repair_context: { guard_id: "g", target_label: "Plan route", source_label: "Plan route", reason: "Budget over limit" } as ConversationTurnSummaryDTO["repair_context"] }),
		], "conversation_c");
		expect(entries.map((entry) => [entry.source, entry.kind, entry.preview])).toEqual([
			["You", "message", "use the coast road"],
			["Plan route", "repair", "Budget over limit"],
		]);
	});

	it("leaves out guidance that was not applied to the Turn it is listed under", () => {
		const queued = item("item_5", "later", { steer: { status: "queued", target_turn_id: "turn_1" } as unknown as ConversationItemDTO["steer"] });
		const elsewhere = item("item_6", "other", { steer: { status: "applied", target_turn_id: "turn_9" } as unknown as ConversationItemDTO["steer"] });
		expect(conversationInputEntries([turn(1, { applied_inputs: [queued, elsewhere] })], "conversation_c")).toEqual([]);
	});
});


describe("Messages notice previews use structured provenance", () => {
 const command = { notice_id: "notice_command", process_ref: "process_1", launching_operation_id: "call_1" };
 const reminder = { notice_id: "notice_reminder", reminder_id: "reminder_1", note: "Check inventory", created_at: "2030-01-01T00:00:00Z", due_at: "2030-01-01T00:01:00Z", fired_at: "2030-01-01T00:01:00Z", delivered_at: "2030-01-01T00:01:01Z" };
 const raw = "[Runtime notice, not a user message] (your tool call call_private) " + "detail ".repeat(30) + "search-only-tail";
 const noticeEntry = (runtimeNotice: NonNullable<ConversationItemDTO["runtime_notice"]>) => conversationInputEntries([turn(1, { input_item: item("item_73", raw, { runtime_notice: runtimeNotice }) })], "conversation_c")[0]!;
 it.each([
  [{ kind: "runtime_notice", commands: [command], reminders: [] }, "Command result available"],
  [{ kind: "runtime_notice", commands: [], reminders: [reminder] }, "Alarm: Check inventory"],
  [{ kind: "flow_terminal", flow_run_id: "flow_1", graph_id: "graph_1", status: "failed" }, "FlowRun failed"],
  [{ kind: "session_stop_summary", title: "Killed by you", actions: [], stop_action_ids: [] }, "Killed by you"],
  [{ kind: "runtime_notice", commands: [command], reminders: [reminder] }, "Background updates (2)"],
  [{ kind: "runtime_notice", commands: [command, { ...command, notice_id: "notice_2" }], reminders: [] }, "Background updates (2)"],
  [{ kind: "runtime_notice", commands: [], reminders: [] }, "Notice"],
 ] as const)("summarizes %j without inspecting protocol prose", (notice, expected) => {
  const entry = noticeEntry(notice as NonNullable<ConversationItemDTO["runtime_notice"]>);
  expect(entry).toMatchObject({ itemId: "item_73", turnId: "turn_1", source: "Notice", preview: expected, searchText: raw });
 });
 it("does not recognize a user-written protocol prefix as a runtime notice", () => {
  const entries = conversationInputEntries([turn(1, { input_item: item("item_1", raw, { accepted_command_id: "command_user" }) })], "conversation_c");
  expect(entries[0]?.source).toBe("You");expect(entries[0]?.preview).toMatch(/^\[Runtime notice/);expect(entries[0]?.searchText).toBe(raw);
 });
 it("keeps an accepted user command ahead of notice provenance", () => {
  const entries = conversationInputEntries([turn(1, { input_item: item("item_1", raw, { accepted_command_id: "command_user", runtime_notice: { kind: "flow_terminal", graph_id: "g", flow_run_id: "f", status: "failed" } }) })], "conversation_c");
  expect(entries[0]?.source).toBe("You");expect(entries[0]?.preview).toMatch(/^\[Runtime notice/);
 });
 it("keeps unknown Flow state visible and clips an alarm note without changing searchable text", () => {
  expect(noticeEntry({ kind: "flow_terminal", graph_id: "g", flow_run_id: "f", status: "unknown" }).preview).toBe("FlowRun unknown");
  const alarm = noticeEntry({ kind: "runtime_notice", commands: [], reminders: [{ ...reminder, note: "n".repeat(140) }] });
  expect(alarm.preview).toBe("Alarm: " + "n".repeat(73) + "…");expect(alarm.searchText).toBe(raw);
 });
});
