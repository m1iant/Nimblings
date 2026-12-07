import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ConversationPageDTO, ConversationTurnSummaryDTO } from "../../../../../server";
import { ConversationInterruptButton, conversationInterruptUnavailableText } from "../../../../../webUI/conversations/conversationInterruptButton";

// The Interrupt beside the Send box of a Teammate, a node room or a
// direct chat is as available as the server says (`turn_interrupt`), and says why when it is not. The page no longer guesses from
// Turn status. Static rendering; the click path is the e2e case.

const turn = (over: Partial<ConversationTurnSummaryDTO> = {}) => ({ turn_id: "turn_a", turn_ordinal: 1, status: "running", ...over }) as ConversationTurnSummaryDTO;

function render(interrupt: ConversationPageDTO["turn_interrupt"], turns: ConversationTurnSummaryDTO[] = [turn()]): string {
	const client = new QueryClient();
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<ConversationInterruptButton sessionId="session_x" conversationId="conversation_ada" interrupt={interrupt} turns={turns} />
			</QueryClientProvider>,
		);
	} finally { client.clear(); }
}

describe("Interrupt beside a Teammate's or node's Send box follows the server's answer", () => {
	it("is usable when the server names the Turn, whatever the Turn list says", () => {
		const html = render({ available: true, expected_turn_id: "turn_a" }, []);
		expect(html).toContain('data-interrupt-turn-id="turn_a"');
		expect(html).not.toMatch(/<button[^>]*disabled/);
		expect(html).toContain("Background commands, background agents, reminders and FlowRuns keep running.");
	});

	it("says what it does inside a node: the task waits for a reply and other branches keep running", () => {
		const html = render({ available: true, expected_turn_id: "turn_n" }, [turn({ turn_id: "turn_n", node_run_id: "node_run_1", node_ref: { flow_run_id: "flow_1", node_label: "Review" } } as Partial<ConversationTurnSummaryDTO>)]);
		expect(html).toContain("The task in Review stays open, waiting for your reply after cleanup. Other branches keep running.");
	});

	it("is greyed with the reason when the reply is a foreground round that belongs to its caller", () => {
		const html = render({ available: false, reason: "interrupt_owner_unavailable" }, [turn()]);
		expect(html).toMatch(/<button[^>]*disabled/);
		expect(html).toContain('data-testid="interrupt-unavailable-reason"');
		expect(html).toContain(conversationInterruptUnavailableText("interrupt_owner_unavailable"));
		expect(conversationInterruptUnavailableText("interrupt_owner_unavailable")).toMatch(/waits? for|belongs to/i);
	});

	it("is greyed with the reason for a paused Session's node and a cleanup that is still under way", () => {
		const paused = render({ available: false, reason: "interrupt_session_paused" });
		expect(paused).toMatch(/<button[^>]*disabled/);
		expect(paused).toContain("The Session is paused");
		const cleaning = render({ available: false, reason: "interrupt_cleanup_pending" });
		expect(cleaning).toMatch(/<button[^>]*disabled/);
		expect(cleaning).toContain("still cleaning up");
	});

	it("words every other reason instead of hiding it", () => {
		const html = render({ available: false, reason: "interrupt_something_new" });
		expect(html).toContain("This action is currently unavailable. Refresh and try again.");
		expect(html).not.toContain("interrupt_something_new");
	});

	it("draws nothing when nothing is replying, and when an older server sent no answer", () => {
		expect(render({ available: false, reason: "interrupt_turn_unavailable" })).toBe("");
		expect(render(undefined)).toBe("");
	});

	it("uses one wording for a reply it can stop, on Captain's page and a Teammate's", () => {
		const ready = render({ available: true, expected_turn_id: "turn_a" }, []);
		expect(ready).toContain("Stops this reply and what it is waiting for in the foreground.");
	});

	it("does not enable itself from a running Turn when the server says no", () => {
		const html = render({ available: false, reason: "interrupt_ainode_unavailable" }, [turn({ status: "running" })]);
		expect(html).toMatch(/<button[^>]*disabled/);
		expect(html).not.toContain("data-interrupt-turn-id");
	});
});
