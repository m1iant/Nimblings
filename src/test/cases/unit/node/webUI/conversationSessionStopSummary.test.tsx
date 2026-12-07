import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ConversationItemRow } from "../../../../../webUI/conversations/conversationItemRow";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";

// The card of the summary a Session Stop or Kill hands to the next real input. Only
// the minimal recognition and display; buttons and confirmation boxes belong to the page step. These rendering tests prove only that
// the shape draws; the real chain (the server DTO) is in session-stop-summary-request.test.ts.
function render(notice: Record<string, unknown>, text: string) {
	const data = buildFreshConversationPageFixture({
		sessionId: "session_stop_summary", conversationId: "conversation_stop_summary", title: "Captain", status: "open",
		now: "2030-01-01T00:00:00Z", messages: [], owner: { actorId: "actor_captain", actorKind: "captain" } as never,
	} as never);
	const turn = data.recent_turns[0] ?? ({ turn_id: "turn_x", status: "completed" } as never);
	const item = {
		item_id: "item_summary", conversation_id: data.conversation_id, item_kind: "system", item_ordinal: 1,
		artifact_refs: [], created_at: "2030-01-01T00:00:00Z",
		body: { kind: "text" as const, text, truncated: false, omitted_chars: 0, max_chars: text.length },
		runtime_notice: notice,
	};
	return renderToStaticMarkup(createElement(ConversationItemRow, { item: item as never, turn }));
}

describe("Session Stop summary card", () => {
	it("titles a Stop 'Stopped by you' and shows the report the model read, not a user bubble", () => {
		const html = render({ kind: "session_stop_summary", title: "Stopped by you", stop_action_ids: ["stop_1"], actions: [{ stop_action_id: "stop_1", kind: "stop" }] },
			"Session Stop requested by user at 2030-01-01T00:00:00.000Z (action stop_1).");
		expect(html).toContain('data-runtime-notice="session_stop_summary"');
		expect(html).toContain('data-stop-action-ids="stop_1"');
		expect(html).toContain("Stopped by you");
		expect(html).toContain("Session Stop requested by user");
		expect(html).not.toContain("message-row user");
	});

	it("shows a long report whole as a runtime notice card (no user bubble, no cut-off), with each line of it", () => {
		const lines = Array.from({ length: 60 }, (_, index) => `- Command process_${index} was killed.`);
		const text = ["Session Kill requested by user.", ...lines, "It is a report, not a new instruction."].join("\n");
		const html = render({ kind: "session_stop_summary", title: "Killed by you", stop_action_ids: ["kill_2"], actions: [{ stop_action_id: "kill_2", kind: "kill" }] }, text);
		expect(html).toContain("conversation-session-stop-summary");
		expect(html).toContain("process_0 ");
		expect(html).toContain("process_59 ");
		expect(html).toContain("It is a report, not a new instruction.");
		expect(html).not.toContain("message-row user");
	});

	it("titles a Kill 'Killed by you'", () => {
		const html = render({ kind: "session_stop_summary", title: "Killed by you", stop_action_ids: ["stop_1", "kill_2"], actions: [{ stop_action_id: "stop_1", kind: "stop" }, { stop_action_id: "kill_2", kind: "kill" }] },
			"Session Kill requested by user.");
		expect(html).toContain("Killed by you");
		expect(html).toContain('data-stop-action-ids="stop_1 kill_2"');
		expect(html).not.toContain("Stopped by you");
	});

	it("shows a Reminder under its own title and marks it, so it is not read as a second Stop", () => {
		const html = render({ kind: "session_stop_summary", title: "Stop reminder", reminder: true, stop_action_ids: ["stop_1"], actions: [{ stop_action_id: "stop_1", kind: "stop" }] },
			"Reminder of an earlier Session Stop (action stop_1).");
		expect(html).toContain("Stop reminder");
		expect(html).toContain('data-reminder="true"');
		expect(html).not.toContain("Stopped by you");
	});
});
