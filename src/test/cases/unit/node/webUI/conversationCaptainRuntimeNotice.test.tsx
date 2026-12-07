import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { qk } from "../../../../../webUI/data/queryKeys";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { ConversationItemRow } from "../../../../../webUI/conversations/conversationItemRow";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";

// What Captain asked the runtime to tell it (the end of background Shell commands, scheduled reminders that came
// due) is ONE kind of runtime notice, not the user's message, even when its Item is the input of a Captain notice Turn
// (item_kind user_input). These rendering tests prove only that each shape draws; the real chain is the server DTO tests.
function fixture() {
	return buildFreshConversationPageFixture({
		sessionId: "session_captain_notice",
		conversationId: "conversation_captain_notice",
		title: "Captain",
		status: "open",
		now: "2026-11-07T00:00:00Z",
		messages: [],
		owner: { actorId: "actor_captain", actorKind: "captain" } as never,
	} as never);
}

const reminder = (id: string, extra: Record<string, unknown> = {}) => ({
	notice_id: `reminder_${id}`, reminder_id: id, note: `check the build ${id}`,
	created_at: "2026-11-07T00:00:00.000Z", due_at: "2026-11-07T00:10:00.000Z", fired_at: "2026-11-07T00:10:00.000Z", delivered_at: "2026-11-07T00:10:00.100Z",
	...extra,
});

function render(runtimeNotice: Record<string, unknown>, itemKind: "user_input" | "system", text: string, openTab: boolean, ownerActorName = "Captain") {
	const data = fixture();
	const turn = data.recent_turns[0] ?? ({ turn_id: "turn_x", status: "completed" } as never);
	const item = {
		item_id: "item_notice", conversation_id: data.conversation_id, item_kind: itemKind, item_ordinal: 1,
		artifact_refs: [], created_at: "2026-11-07T00:00:00Z",
		body: { kind: "text" as const, text, truncated: false, omitted_chars: 0, max_chars: text.length },
		runtime_notice: runtimeNotice,
	};
	return renderToStaticMarkup(createElement(ConversationItemRow, { item: item as never, turn, ownerActorName, ...(openTab ? { openTab: () => undefined } : {}) }));
}

describe("Captain runtime notice row", () => {
	it("keeps one Original notice disclosure immediately after the reminders, without title arrows", () => {
		const note = "Read notes/todo.md\n  retain <raw> & **literal** spacing and report all remaining tasks";
		const html = render({ kind: "runtime_notice", commands: [{ notice_id: "shell_exit_a", process_ref: "process_a", launching_operation_id: "tool_a" }], reminders: [reminder("first", { note }), reminder("second", { note: "A different complete reminder" })] }, "system", `Whole delivered notice remains intact\n${note}\nA different complete reminder`, true);
		expect(html).not.toContain('conversation-reminder-details');
		expect(html.match(/<details /g)).toHaveLength(1);
		expect(html).toContain('retain &lt;raw&gt; &amp; **literal** spacing and report all remaining tasks');
		expect(html.match(/class="conversation-notice-details"/g)).toHaveLength(1);
		expect(html).toContain("Whole delivered notice remains intact");
		expect(html).not.toContain("<details open");
	});
	it("an Item with only Shell commands shows a notice that links each process, not a user bubble", () => {
		const html = render({ kind: "runtime_notice", reminders: [], commands: [{ notice_id: "shell_exit_a", process_ref: "process_a", launching_operation_id: "tool_a" }, { notice_id: "shell_exit_b", process_ref: "process_b", launching_operation_id: "tool_b" }] },
			"user_input", "[Runtime notice, not a user message] Your background command process_a ended with exit code 3.", true);
		expect(html).toContain('data-runtime-notice="runtime_notice"');
		expect(html.match(/Background command ended/gu)).toHaveLength(2);
		expect(html.match(/Open detail</g)?.length).toBe(2);
		expect(html).not.toContain(">Operation</button>");
		expect(html).toContain("Runtime notice, not a user message");
	expect(html).not.toContain("<details open");
		expect(html).toContain('<summary>Original notice</summary>');
		expect(html).not.toContain('aria-haspopup="dialog"');
		expect(html).not.toContain("Reminder");
		expect(html).not.toContain("message-row user");
	});

	it("names a single command and needs no tab opener to render", () => {
		const html = render({ kind: "runtime_notice", reminders: [], commands: [{ notice_id: "shell_exit_a", process_ref: "process_a", launching_operation_id: "tool_a" }] },
			"system", "Your background command process_a ended.", false);
		expect(html).toContain("Background command ended");
		expect(html).not.toContain("Open process");
	});

	it("an Item with only a reminder shows its note and due time without a Set by action", () => {
		const html = render({ kind: "runtime_notice", commands: [], reminders: [reminder("tool_set_1")] },
			"user_input", "[Runtime notice, not a user message] Reminder tool_set_1 (set at … for 600 s): check the build tool_set_1", true);
		expect(html).toContain('data-runtime-notice="runtime_notice"');
		expect(html).toContain('data-reminder-ids="tool_set_1"');
		expect(html).toContain("Reminder for Captain · check the build tool_set_1");
		expect(html).toContain("check the build tool_set_1");
		expect(html).not.toContain("Set by");
		expect(html).toContain("<summary>Original notice</summary>");
	expect(html).not.toContain("View notice");
		expect(html).not.toContain("<summary>Notice text</summary>");
		expect(html).not.toContain("What the agent read");
		expect(html).not.toContain("Shell command");
		expect(html).not.toContain("(late");
		expect(html).not.toContain("message-row user");
	});

	it("says when a reminder arrived late, with the reason only when it is known", () => {
		const late = render({ kind: "runtime_notice", commands: [], reminders: [reminder("a", { late: true, late_reason: "the runtime was not watching this session at that time (for example the host was stopped)" })] }, "system", "late", false);
		expect(late).toContain("(late: the runtime was not watching this session at that time (for example the host was stopped))");
		const lateUnknown = render({ kind: "runtime_notice", commands: [], reminders: [reminder("b", { late: true })] }, "system", "late", false);
		expect(lateUnknown).toContain("(late)");
		expect(lateUnknown).not.toContain("late:");
	});

	it("an Item that reports a command and reminders together is one card listing both", () => {
		const html = render({ kind: "runtime_notice", commands: [{ notice_id: "shell_exit_a", process_ref: "process_a", launching_operation_id: "tool_a" }], reminders: [reminder("x"), reminder("y")] },
			"user_input", "both", true);
		expect(html.match(/data-runtime-notice="runtime_notice"/gu)).toHaveLength(1);
		expect(html).toContain("Background command ended");
		expect(html.match(/Reminder for Captain/g)).toHaveLength(2);
		expect(html).toContain("Open detail<");
		expect(html).toContain('data-reminder-ids="x y"');
		expect(html.match(/conversation-reminder-line/gu)).toHaveLength(2);
	});

	it("one mixed notice lists every Agent beside its command and reminder without duplicating the input", () => {
		const agents = ["first", "second"].map(id => ({ agent_spawn_id: `spawn_${id}`, child_actor_id: `actor_${id}`, child_conversation_id: `conversation_${id}`, child_turn_id: `turn_${id}`, child_status: "completed" }));
		const html = render({ kind: "runtime_notice", commands: [{ notice_id: "shell_exit_a", process_ref: "process_a", launching_operation_id: "tool_a" }], reminders: [reminder("x")], agents }, "user_input", "the full original four segments", true);
		expect(html.match(/data-runtime-notice="runtime_notice"/gu)).toHaveLength(1);
		expect(html).toContain("Background command ended");
		expect(html).toContain("Reminder for Captain");
		expect(html.match(/Background task completed/gu)).toHaveLength(2);
		for (const agent of agents) expect(html).toContain(`aria-label="Open detail for background Agent ${agent.agent_spawn_id}"`);
		expect(html.match(/>Open detail</gu)).toHaveLength(3);
		expect(html).toContain("the full original four segments");
	expect(html).not.toContain("<details open");
		expect(html).toContain("<summary>Original notice</summary>");
	expect(html).not.toContain("View notice");
		expect(html).not.toContain("message-row user");
	});

	it("renders an Agent-only batch as one runtime notice with all its sources", () => {
		const html = render({ kind: "runtime_notice", commands: [], reminders: [], agents: [1, 2].map(id => ({ agent_spawn_id: `spawn_${id}`, child_actor_id: `actor_${id}`, child_conversation_id: `conversation_${id}`, child_turn_id: `turn_${id}`, child_status: "completed" })) }, "user_input", "both Agent results", false);
		expect(html.match(/Background task completed/gu)).toHaveLength(2);
		expect(html).not.toContain("Shell command");
		expect(html).not.toContain("Open detail");
	});
});

it.each([
	["success", "finished"], ["failure", "failed"], ["cancelled", "stopped"], ["interrupted", "stopped"], ["unknown", "ended"],
])("shows the command's %s outcome with its Background short name", (outcome, word) => {
	const html = render({ kind: "runtime_notice", reminders: [], commands: [{ notice_id: "command_notice", process_ref: "process_private", launching_operation_id: "operation_private", command: "cd /work && JOB=1 exec bun scripts/check-output.mjs --checkpoint 8", outcome }] }, "system", "original command notice", true);
	expect(html).toContain(`Background command ${word} · check-output.mjs`);
	expect(html).not.toContain("Runtime notice ·");
	expect(html).toContain("<summary>Original notice</summary>");
	expect(html).not.toContain("View notice");
	expect(html).not.toContain("<summary>Notice text</summary>");
	expect(html).not.toContain("<details open");
	expect(html).toContain("original command notice");
	expect(html).not.toContain("<details open");
});

it("keeps a Flow terminal notice compact with the same notice detail entry", () => {
	const html = render({ kind: "flow_terminal", flow_run_id: "flow_notice", graph_id: "graph_notice", status: "succeeded" }, "system", "exact original Flow notice", false);
	expect(html).toContain("FlowRun succeeded");
	expect(html).toContain("<summary>Original notice</summary>");
	expect(html).not.toContain("View notice");
	expect(html).not.toContain("What the agent read");
	expect(html).toContain("exact original Flow notice");
	expect(html).not.toContain("<details open");
});

it("names each exact task when the same Nimbling returns more than once", () => {
	const source = { child_actor_id: "same_actor", child_conversation_id: "same_conversation", child_status: "completed" };
	const html = render({ kind: "runtime_notice", commands: [], reminders: [], agents: [
		{ ...source, agent_spawn_id: "first", child_turn_id: "first_turn", task_text: "Review failing integration tests for transport and routing" },
		{ ...source, agent_spawn_id: "second", child_turn_id: "second_turn", task_text: "Check retry recovery" },
	] }, "system", "original notice body", false);
	expect(html).toContain("Background task completed · Review failing integration tests for…");
	expect(html).toContain("Background task completed · Check retry recovery");
});

// The call that scheduled the reminder shows where it stands (the four states and what the model-facing call said).
describe("Set reminder tool row", () => {
	const base = { reminder_id: "tool_set", note: "check the build", delay_seconds: 600, created_at: "2026-11-07T00:00:00.000Z", due_at: "2026-11-07T00:10:00.000Z" };
	function row(reminder: Record<string, unknown>, current?: Record<string, unknown>) {
		const item = {
			item_id: "item_call", conversation_id: "conversation_x", item_kind: "tool_call" as const, item_ordinal: 1, artifact_refs: [], created_at: "2026-11-07T00:00:00Z",
			body: { kind: "none" as const },
			tool: { tool_invocation_id: "tool_set", tool_id: "tool:captain.reminder_set", operation_status: "finished" as const, outcome: "success", reminder: { ...base, ...reminder } },
		};
		const client = new QueryClient();
		if (current) client.setQueryData(qk.session("session_x"), {status:"ok",session_id:"session_x",background_work:{reminders:[{...base,...current}]}});
		const html = renderToStaticMarkup(createElement(QueryClientProvider, {client}, createElement(ConversationToolInvocationRow, { sessionId: "session_x", sourceItem: item as never })));
		client.clear(); return html;
	}

 it.each(["fired", "delivered", "cancelled"])("uses this call's current %s fact when its old Turn still says pending", state => {
  const html = row({state:"pending"}, {state,delivered_at:"2026-11-07T00:10:01.000Z",delivered_item_id:"item_notice"});
  expect(html).toContain(`data-reminder-state="${state}"`);
  expect(html).not.toContain("left</");
 });

	it("pending shows the delay, the note and the time left", () => {
		const html = row({ state: "pending", due_at: new Date(Date.now() + 125_000).toISOString() });
		expect(html).toContain('data-reminder-state="pending"');
		expect(html).toContain("Set reminder");
		expect(html).toContain("in 10m");
		expect(html).toContain("check the build");
		expect(html).toContain("Pending");
		expect(html).toMatch(/2m \d+s left|2m left/u);
	});

	it("fired waits for delivery, delivered is a button, cancelled says who cancelled it", () => {
		expect(row({ state: "fired", fired_at: "2026-11-07T00:10:00.000Z" })).toContain("Fired · waiting for delivery");
		const delivered = row({ state: "delivered", fired_at: "2026-11-07T00:10:00.000Z", delivered_item_id: "item_notice", delivered_at: "2026-11-07T00:10:01.000Z" });
		expect(delivered).toContain('data-reminder-state="delivered"');
		expect(delivered).toContain("<button");
		expect(delivered).toContain("Delivered");
		// Who cancelled it comes from the stored fact, never from the state alone.
		const byKill = row({ state: "cancelled", cancelled_at: "2026-11-07T00:02:00.000Z", cancelled_by: { kind: "kill" } });
		expect(byKill).toContain("Cancelled by Kill");
		// The time stays.
		expect(byKill).toContain('title="Cancelled (');
		expect(byKill).not.toContain("left");
		const byTeammate = row({ state: "cancelled", cancelled_at: "2026-11-07T00:02:00.000Z", cancelled_by: { kind: "teammate", teammate_id: "tester" } });
		expect(byTeammate).toContain("Cancelled by Teammate tester");
		expect(row({ state: "cancelled", cancelled_at: "2026-11-07T00:02:00.000Z", cancelled_by: { kind: "captain" } })).toContain("Cancelled by Captain");
		// No recorded source: the plain word, never a guess.
		const unknown = row({ state: "cancelled", cancelled_at: "2026-11-07T00:02:00.000Z" });
		expect(unknown).toContain("Cancelled");
		expect(unknown).not.toContain("Cancelled by");
		expect(unknown).not.toContain("Stop");
	});
});

it("keeps verbatim notice spacing in a collapsed native disclosure without a dialog", () => {
 const raw = "notice\n  exact spacing <raw> & **literal**\nlast line";
 const html = render({kind:"runtime_notice",commands:[],reminders:[reminder("spacing")]},"system",raw,false);
 expect(html).toContain('<details class="conversation-notice-details"><summary>Original notice</summary>');
 expect(html).toContain('notice\n  exact spacing &lt;raw&gt; &amp; **literal**\nlast line');
 expect(html).not.toContain('role="dialog"');
 expect(html).not.toContain('View notice');
});

it.each(["Captain", "Build reviewer", "Nimbling"])("addresses a reminder to its actual %s conversation with a short note and secondary due time", owner => {
 const html = render({kind:"runtime_notice",commands:[],reminders:[reminder("owner", {note:"Read notes/todo.md and report the remaining tasks to the user without changing any files"})]},"system","exact full reminder body",false,owner);
 expect(html).toContain(`Reminder for ${owner} · Read notes/todo.md and report the…`);
 expect(html).toContain('class="conversation-reminder-time muted"');
 expect(html).toContain('Due ');
 expect(html).not.toContain("Runtime notice · Reminder");
 expect(html).toContain("exact full reminder body");
 expect(html).toContain("<summary>Original notice</summary>");
});

it("resolves a reminder owner from the Teammate registry in an embedded conversation too", () => {
 const data=buildFreshConversationPageFixture({sessionId:"session_owner_name",conversationId:"conversation_owner_name",title:"Retained conversation title",status:"open",now:"2026-11-07T00:00:00Z",messages:[],
  owner:{kind:"actor",actor_id:"actor_teammate",actor_kind:"teammate",teammate_id:"teammate_exact",lifecycle:"active"},currentTurn:{turnId:"turn_reminder",status:"completed",text:"full raw reminder"}});
 data.recent_turns[0].input_item!.runtime_notice={kind:"runtime_notice",commands:[],reminders:[reminder("owner")]} as never;
 const client=new QueryClient();client.setQueryData(qk.teammates(data.session_id),{status:"ok",teammates:[{teammate_id:"teammate_exact",name:"Build reviewer"}]});
 try {const html=renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(ConversationView,{sessionId:data.session_id,conversation:data,showComposer:false,showHeader:false,openTab:()=>{}})));expect(html).toContain("Reminder for Build reviewer");expect(html).not.toContain("Reminder for Teammate");}finally{client.clear();}
});
