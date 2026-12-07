import { describe, expect, it } from "vitest";
import { RESTART_RESOLVE_DESCRIPTION, RESTART_RESOLVE_INPUT_CHOICE, RESTART_REFUSALS, restartReportAttachmentText } from "../../../../../prompts/reopenReportCaptain";
import { reopenReportSectionText } from "../../../../../prompts/reopenReport";

describe("hand-back report wording", () => {
	it("uses the evaluated hand-back guidance, owner names and plain states in attachments", () => {
		const rows = [
			{ kind: "interrupted_turn", state: "open (resume_pending)", label: "Interrupted reply", words: "waiting for Resume or Abandon" },
			{ kind: "paused_flow", state: "open (flow_paused)", label: "Paused FlowRun", words: "paused, waiting for Continue" },
			{ kind: "interrupted_node", state: "open (attempt_interrupted)", label: "Interrupted node attempt", words: "cut off; a new attempt starts when the FlowRun continues" },
			{ kind: "held_queue", state: "open (queue_held)", label: "Held message queue", words: "held since the restart" },
			{ kind: "unknown_operation", state: "informational (process_outcome_unknown)", label: "Command with an unknown outcome", words: "outcome unknown: it may still be running or may have ended" },
			{ kind: "owed_notice", state: "informational (notice_owed)", label: "Notice still owed", words: "its notice has not been delivered yet" },
		];
		const text = restartReportAttachmentText(rows.map((row, i) => ({ ...row, item: `r1:i${i + 1}`, object_id: `object_${i}`,
			conversation_id: i ? "conversation_builder" : "conversation_captain", owner_label: i ? "Teammate Builder" : "Captain", source: "Original work" }))).text;
		expect(text).toContain("hand_back reruns nothing, so you need not inspect an item before handing it back; whoever receives it checks current results before repeating work.");
		expect(text).toContain("(Captain, conversation_captain)");
		expect(text).toContain("(Teammate Builder, conversation_builder)");
		for (const row of rows) {
			expect(text).toContain(row.label);
			expect(text).toContain(row.words);
			expect(text).not.toContain(`: ${row.kind} `);
			expect(text).not.toContain(row.state);
		}
	});

	it("keeps names and plain states in the compact attachment without changing the teammate cap", () => {
		const result = restartReportAttachmentText([{ item: "r1:i1", kind: "interrupted_turn", object_id: "old_reply",
			conversation_id: "conversation_builder", owner_label: "Teammate Builder", source: "🙂".repeat(24_000), state: "open (resume_pending)" }]);
		expect(result.omitted_count).toBe(1);
		expect(result.text).toContain("r1:i1: Interrupted reply old_reply (Teammate Builder, conversation_builder); waiting for Resume or Abandon.");
		expect(Array.from(result.text).length).toBeLessThanOrEqual(24_000);
	});

	it("explains the unchanged exclusive arguments, user-only actions and explicit hand-back after leave", () => {
		expect(RESTART_RESOLVE_INPUT_CHOICE).toBe("Pass either items or remaining in one call, not both: to leave some items and hand back the rest, list every item in items.");
		expect(RESTART_RESOLVE_DESCRIPTION).toContain(RESTART_RESOLVE_INPUT_CHOICE);
		expect(RESTART_RESOLVE_DESCRIPTION).toContain("Only the user can do those things on the report page. Leave that item and explain in the reason that the user must handle it on the report page.");
		expect(RESTART_REFUSALS.destructive).toContain("Only the user can do that on the report page. Use leave and explain in the reason that the user must handle it on the report page.");
		expect(RESTART_RESOLVE_DESCRIPTION).toContain("Items you previously left are not handed back by remaining; name them explicitly in items to hand them back.");
	});

	it("describes the action without claiming success, in both its own and other sections", () => {
		const steps: Parameters<typeof reopenReportSectionText>[0]["steps"] = [
			{ action: "Resume the interrupted reply", result: "done" },
			{ action: "Continue the paused Flow", result: "already_resolved" },
			{ action: "Release the reopen Hold", result: "failed", reason: "The queue changed." },
			{ action: "Resume the interrupted reply", result: "not_attempted_host_reopened" },
			{ action: "Continue the paused Flow", result: undefined },
		];
		const text = reopenReportSectionText({ reopenedAt: "2030-01-01", conversation: "own", resumed: false,
			items: [], steps, others: [{ name: "Teammate Builder", steps }] });
		for (const expected of ["Resume the interrupted reply: done", "Continue the paused Flow: already handled before this hand-back",
			"Release the reopen Hold: failed: The queue changed.", "Resume the interrupted reply: not done", "Continue the paused Flow: not done"]) {
			expect(text.split(expected)).toHaveLength(3);
		}
		expect(text).not.toMatch(/already_resolved|not_attempted_host_reopened|Flow continued|reply resumed|Hold released/);
	});
	it("a confirmed-ended command is handled even though its original external outcome was unknown", () => {
		const text = reopenReportSectionText({ reopenedAt: "2030-01-01", conversation: "own", resumed: false,
			items: [{ kind: "unknown_operation", id: "old-command", source: "run-it", excluded: false,
				resolved: true, unknown: true, notAttempted: false, failedBeforeReopen: false }], steps: [], others: [] });
		expect(text).toContain("Confirmed: the earlier pending state has since been handled.");
		expect(text).not.toContain("it may still be running");
	});
});
