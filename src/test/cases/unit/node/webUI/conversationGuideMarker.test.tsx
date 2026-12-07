import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConversationItemDTO } from "../../../../../server";
import { ConversationItemRow } from "../../../../../webUI/conversations/conversationItemRow";
import { createOptimisticConversationInput, OptimisticConversationInputRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";

function fixture() {
	const page = buildFreshConversationPageFixture({
		sessionId: "session_guide", conversationId: "conversation_guide", title: "Captain", status: "open",
		owner: { kind: "actor", actor_id: "actor_captain", actor_kind: "captain", lifecycle: "active" }, now: "2026-11-19T00:00:00Z", messages: [],
		currentTurn: { turnId: "turn_original", status: "running", text: "Keep the original task" },
	});
	const turn = page.recent_turns[0]!;
	const item: ConversationItemDTO = {
		...turn.input_item!, item_id: "item_guide", item_ordinal: 3,
		steer: {
			steer_command_id: "command_guide", input_item_id: "item_guide", target_turn_id: turn.turn_id,
			status: "applied", accepted_event_seq: 5,
			application: { event_seq: 9, model_call_id: "model_next", model_input_ordinal: 2, model_operation_status: "finished", model_outcome: "success" },
		},
	};
	return { item, turn };
}

describe("Guide message marker", () => {
	it.each([false, true])("marks only an applied Guide in its own Turn (from queue: %s)", fromQueue => {
		const { item, turn } = fixture();
		if (fromQueue) item.steer!.source_queue_command_id = "command_original_queue";
		const html = renderToStaticMarkup(<ConversationItemRow item={item} turn={turn} />);
		expect(html).toContain('class="conversation-guide-marker">Guide</span>');
		expect(html).toContain("Keep the original task");
	});

	it("leaves ordinary messages, replies and normally consumed queued inputs unmarked", () => {
		const { item, turn } = fixture();
		delete item.steer;
		item.accepted_command_id = "command_plain_input";
		expect(renderToStaticMarkup(<ConversationItemRow item={item} turn={turn} />)).not.toContain("conversation-guide-marker");
	});

	it("does not call Send now a Guide", () => {
		const { item, turn } = fixture();
		delete item.steer;
		item.interrupt = {
			command_type: "turn.interrupt_and_run", conversation_id: item.conversation_id,
			old_turn_id: "turn_interrupted", replacement_turn_id: turn.turn_id,
			input_command_id: "command_send_now", input_item_id: item.item_id,
			interrupt_command_id: "command_send_now", transition_event_seq: 7,
			cleanup: { status: "not_required" },
		};
		expect(renderToStaticMarkup(<ConversationItemRow item={item} turn={turn} />)).not.toContain("conversation-guide-marker");
	});

	it.each(["pending", "cancelled", "needs_retarget", "retargeted"] as const)("does not mark a %s Guide", status => {
		const { item, turn } = fixture();
		item.steer!.status = status; delete item.steer!.application;
		expect(renderToStaticMarkup(<ConversationItemRow item={item} turn={turn} />)).not.toContain("conversation-guide-marker");
	});

	it("waits for the persisted application and does not borrow another Turn's Guide", () => {
		const { item, turn } = fixture();
		delete item.steer!.application;
		expect(renderToStaticMarkup(<ConversationItemRow item={item} turn={turn} />)).not.toContain("conversation-guide-marker");
		const applied = fixture().item;
		expect(renderToStaticMarkup(<ConversationItemRow item={applied} turn={{ ...turn, turn_id: "turn_other" }} />)).not.toContain("conversation-guide-marker");
	});

	it("does not label an optimistic input before server confirmation", () => {
		const input = createOptimisticConversationInput("Keep the original task", "client_guide");
		expect(renderToStaticMarkup(<OptimisticConversationInputRow input={input} />)).not.toContain("conversation-guide-marker");
	});
});
