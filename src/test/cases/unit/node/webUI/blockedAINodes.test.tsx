import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BlockedAINodeDTO, ConversationRoomDTO } from "../../../../../server";
import { BlockedAINodeList, ConversationRoomNotice, roomComposerPlaceholder, showNodeInGraphTab } from "../../../../../webUI/graphs/blockedAINodes";

const blocked = (overrides: Partial<BlockedAINodeDTO>): BlockedAINodeDTO => ({
	flow_run_id: "flow_rooms", node_run_id: "node_left", graph_node_id: "left", node_label: "Left review",
	conversation_id: "conversation_left", graph_id: "graph_rooms", graph_version_id: "version_rooms",
	reason: "waiting_reply", preview: "Staging or production?", since: "2026-10-19T08:00:00.000Z", ...overrides,
});
const room = (state: ConversationRoomDTO["state"]): ConversationRoomDTO => ({
	flow_run_id: "flow_rooms", node_run_id: "node_left", graph_node_id: "left", node_label: "Left review",
	graph_id: "graph_rooms", graph_version_id: "version_rooms", state,
});

describe("Waiting AINodes and rooms", () => {
	it("lists every AINode that waits, with its node, Teammate, reason, the start of what it said and a way into its conversation", () => {
		const html = renderToStaticMarkup(createElement(BlockedAINodeList, {
			items: [
				blocked({ teammate_name: "Reviewer" }),
				blocked({ node_run_id: "node_right", graph_node_id: "right", node_label: "Right review", reason: "questionnaire", preview: "**Plan** — Which plan?" }),
			],
			openTab: () => undefined,
		}));
		// Node Interrupt added attention states; retain both waiting-room entries.
		expect(html).toContain("2 AINodes need attention");
		expect(html).toContain("<strong>Left review</strong>");
		expect(html).toContain("Reviewer");
		expect(html).toContain("Waiting for your reply");
		expect(html).toContain("Staging or production?");
		expect(html).toContain("<strong>Right review</strong>");
		expect(html).toContain("Waiting for your answer");
		expect(html.match(/Open conversation/g)).toHaveLength(2);
		expect(renderToStaticMarkup(createElement(BlockedAINodeList, { items: [], openTab: () => undefined }))).toBe("");
	});

	it("offers Show in graph, which opens the node's run with the node selected instead of a second chat page", () => {
		const html = renderToStaticMarkup(createElement(ConversationRoomNotice, { room: room("working"), openTab: () => undefined }));
		expect(html).toContain("Show in graph");
		expect(html).not.toContain("Open node");
		expect(showNodeInGraphTab(room("working"))).toMatchObject({ kind: "graph", graphId: "graph_rooms", graphMode: "run",
			graphVersionId: "version_rooms", graphFlowRunId: "flow_rooms", graphFocus: { kind: "node", id: "left" } });
	});

	it("names the room above the message box and says where a message goes", () => {
		expect(renderToStaticMarkup(createElement(ConversationRoomNotice, { room: room("working"), openTab: () => undefined })))
			.toContain("In <strong>Left review</strong> · Working");
		expect(renderToStaticMarkup(createElement(ConversationRoomNotice, { room: undefined, openTab: () => undefined }))).toBe("");
		expect(roomComposerPlaceholder(room("working"), true)).toBe("Guide Left review · it reads this before its next step");
		expect(roomComposerPlaceholder(room("questionnaire"), true)).toBe("Write to Left review instead of answering the questionnaire");
		expect(roomComposerPlaceholder(room("waiting_reply"), false)).toBe("Reply to Left review");
		expect(roomComposerPlaceholder(undefined, true)).toBe("Message this Agent · queued while working");
		expect(roomComposerPlaceholder(undefined, false)).toBe("Message this Agent");
	});
});
