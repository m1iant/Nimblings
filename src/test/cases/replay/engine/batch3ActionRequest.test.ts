import { prepareQueueGuide } from "../../../../webUI/conversations/input/conversationQueueCommands";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareOrderedSend } from "../../../../webUI/conversations/input/conversationMessageCommand";
import { submitPreparedConversationCommand } from "../../../../webUI/conversations/input/conversationInputTransport";
import { attachDraftReport, createInputDraft, draftToConversationInput } from "../../../../webUI/conversations/input/orderedInputDraft";
import { buildReportSendRequest, buildQueueGuideRequest, type ReportPendingState } from "../../../tooling/replay/engine/batch3ActionRequest";
import { assertReplayPageActionRequest } from "../../../tooling/replay/commands/replayPageActionGate";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";

afterEach(() => vi.unstubAllGlobals());

const state = { session_id: "session:report", client_command_id: "normalized_report", conversation_id: "conversation_captain",
	requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" }, report_id: 42 };
const choices = [undefined, "resume_with_report", "abandon_and_send"] as const;

describe("batch three requests match real client dispatch", () => {
	it.each(choices.flatMap(choice => [undefined, "", "  \n", "Check the report.\n"].flatMap(note => [false, true].map(analysisOnly => ({ choice, note, analysis_only: analysisOnly })))))
	("report $choice / note=$note / analysis=$analysis_only", async ({ choice, note, analysis_only: analysisOnly }) => {
		const pending: ReportPendingState | undefined = choice === undefined ? undefined : { turn_id: "turn_pending", retryable_event_seq: 41, choice };
		const draft = attachDraftReport(createInputDraft(note ?? ""), {
			report_ids: [42], analysis_only: analysisOnly, title: "Reopen report", openCount: 1, preview: "Native report preview",
		});
		const calls: AppServerRequest[] = [];
		vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
			calls.push({ method: init.method as "POST", path: url, body: JSON.parse(init.body as string) });
			throw new Error("request captured");
		}));
		await submitPreparedConversationCommand(prepareOrderedSend({ sessionId: state.session_id, clientCommandId: "browser_report", requestedBy: state.requested_by }, {
			target: { kind: "captain", conversationId: state.conversation_id }, inputContent: draftToConversationInput(draft),
			...(pending ? { captainPendingTurn: { turn_id: pending.turn_id, expected_retryable_event_seq: pending.retryable_event_seq, choice: pending.choice } } : {}),
		})).catch(() => {});
		expect(calls).toHaveLength(1);
		const expected = buildReportSendRequest({ ...state, note, analysis_only: analysisOnly, pending });
		expect(() => assertReplayPageActionRequest(expected, calls[0]!)).not.toThrow();
		expect(calls[0]!.body).toEqual({ ...(expected.body as object), client_command_id: "browser_report" });
		if (!pending) expect(calls[0]!.body).not.toHaveProperty("payload.captain_pending_turn");
	});

	it("encodes the Session path while preserving resolved payload identities", () => {
		expect(buildReportSendRequest({ ...state, session_id: "id/ ?#%あ" }).path)
			.toBe("/sessions/id%2F%20%3F%23%25%E3%81%82/captain-turns");
	});
});

describe("Guide request matches the real queue client", () => {
	it.each(["captain", "teammate"])("captures the complete %s Guide transport without requester exceptions", async kind => {
		const conversationId = `conversation_${kind}`;
		const requestedBy = { actor_id: `actor_${kind}`, conversation_id: conversationId };
		const queued = { queue_scope: `conversation:${conversationId}`, target_command_id: "real_enqueued", expected_input_item_id: "real_item", expected_snapshot_event_seq: 41, expected_turn_id: "original_turn" };
		let actual: AppServerRequest | undefined;
		vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
			actual = { method: init.method as "POST", path: url, body: JSON.parse(init.body as string) };
			throw new Error("captured");
		}));
		await submitPreparedConversationCommand(prepareQueueGuide({ sessionId: "session:guide", clientCommandId: "browser", requestedBy: requestedBy }, queued)).catch(() => {});
		const expected = buildQueueGuideRequest({ session_id: "session:guide", client_command_id: "normalized", requested_by: requestedBy, queued });
		expect(actual).toBeDefined();
		expect(() => assertReplayPageActionRequest(expected, actual!)).not.toThrow();
		expect(actual!.body).toEqual({ ...(expected.body as object), client_command_id: "browser" });
		expect(buildQueueGuideRequest({ session_id: "session/ ?#あ", client_command_id: "normalized", requested_by: requestedBy, queued }).path).toBe("/sessions/session%2F%20%3F%23%E3%81%82/queue/guide");
	});
});
