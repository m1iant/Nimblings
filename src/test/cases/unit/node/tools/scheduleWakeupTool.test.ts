import { describe, expect, it } from "vitest";

import {
	SCHEDULE_REMINDER_TOOL_DESCRIPTION,
	REMINDER_MAX_CHAIN,
	REMINDER_MAX_DELAY_SECONDS,
	REMINDER_MAX_PENDING,
	REMINDER_MIN_DELAY_SECONDS,
	REMINDER_NOTE_MAX_CHARS,
} from "../../../../../prompts";
import { REMINDER_MAX_CHAIN_COUNT, REMINDER_MAX_PENDING_COUNT } from "../../../../../storage";
import { createScheduleReminderToolHandlers, SCHEDULE_REMINDER_TOOL_SPEC, type ScheduleReminderOutcome, type ToolExecutionContext } from "../../../../../tools";

const context = (): ToolExecutionContext => ({
	tool_invocation_id: "tool_invocation_reminder",
	operation_id: "operation_reminder",
	surface: "test",
	provenance: {},
});

type Scheduled = Array<{ delay_seconds: number; note: string }>;
function handlerFor(named: boolean, outcome?: ScheduleReminderOutcome) {
	const scheduled: Scheduled = [];
	const handler = createScheduleReminderToolHandlers({
		callerIsNamedAgent: () => named,
		schedule: (input) => {
			scheduled.push(input);
			return outcome ?? { status: "scheduled", reminder_id: "tool_invocation_reminder", notice_id: "reminder_tool_invocation_reminder", due_at: "2026-11-07T00:10:00.000Z", delay_seconds: input.delay_seconds, note: input.note, pending_count: 1, chain_count: 1 };
		},
	})[0]!;
	return { handler, scheduled };
}

const run = async (named: boolean, input: unknown, outcome?: ScheduleReminderOutcome) => {
	const { handler, scheduled } = handlerFor(named, outcome);
	const validated = await handler.validate!(input as never, context());
	return { result: await handler.execute(validated, context()), scheduled };
};
const code = (result: unknown) => (result as { error?: { code: string } }).error?.code;

// The tool's input rules and results. The facts and the limits are tested with a real Captain in
// captain-schedule-reminder.test.ts.
describe("tool:captain.reminder_set", () => {
	it.each([10, 604800])("accepts the newly supported boundary %s seconds", async (delay) => {
		const { result, scheduled } = await run(true, { delay_seconds: delay, note: "check the external result" });
		expect(result).toMatchObject({ ok: true });
		expect(scheduled).toEqual([{ delay_seconds: delay, note: "check the external result" }]);
	});

	it("accepts delays from 10 to 604800 seconds and a one-line note of 1 to 200 characters, trimmed", async () => {
		for (const delay of [REMINDER_MIN_DELAY_SECONDS, 600, REMINDER_MAX_DELAY_SECONDS]) {
			const { result, scheduled } = await run(true, { delay_seconds: delay, note: "  look at the build  " });
			expect(result).toMatchObject({ ok: true, structured: { reminder_id: "tool_invocation_reminder", notice_id: "reminder_tool_invocation_reminder", due_at: "2026-11-07T00:10:00.000Z" } });
			expect(scheduled).toEqual([{ delay_seconds: delay, note: "look at the build" }]);
		}
		const { result } = await run(true, { delay_seconds: 60, note: "x".repeat(REMINDER_NOTE_MAX_CHARS) });
		expect(result).toMatchObject({ ok: true });
		expect((result as { modelText: string }).modelText).toContain("It arrives once as a runtime notice, not a user message");
		expect((result as { modelText: string }).modelText).toContain("Stopping your Turn does not cancel it.");
	});

	it.each([[9], [604801], [60.5], ["60"], [null], [undefined], [Number.NaN]])("refuses delay_seconds %s with reminder_delay_out_of_range and schedules nothing", async (delay) => {
		const { result, scheduled } = await run(true, { delay_seconds: delay, note: "ok" });
		expect(code(result)).toBe("reminder_delay_out_of_range");
		expect((result as { error: { message: string } }).error.message).toContain("10 to 604800");
		expect(scheduled).toEqual([]);
	});

	it.each([[""], ["   "], ["x".repeat(REMINDER_NOTE_MAX_CHARS + 1)], ["two\nlines"], ["cr\rhere"], [7], [undefined]])("refuses note %j with reminder_note_invalid and schedules nothing", async (note) => {
		const { result, scheduled } = await run(true, { delay_seconds: 60, note });
		expect(code(result)).toBe("reminder_note_invalid");
		expect(scheduled).toEqual([]);
	});

	it("takes only delay_seconds and note", async () => {
		const { handler } = handlerFor(true);
		for (const bad of [[], 5, null, { delay_seconds: 60, note: "x", repeat: true }])
			expect(() => handler.validate!(bad as never, context())).toThrow(expect.objectContaining({ code: "tool_input_invalid" }));
	});

	it("is one definition for every caller; only a named Agent outside any graph (Captain or a Teammate) schedules, and everyone else gets a correctable error", async () => {
		// One handler, one spec, whoever lists it: the definition cannot differ by caller.
		expect(createScheduleReminderToolHandlers({ callerIsNamedAgent: () => false, schedule: () => { throw new Error("unreachable"); } })[0]!.spec).toEqual(SCHEDULE_REMINDER_TOOL_SPEC);
		expect(createScheduleReminderToolHandlers({ callerIsNamedAgent: () => true, schedule: () => { throw new Error("unreachable"); } })[0]!.spec).toEqual(SCHEDULE_REMINDER_TOOL_SPEC);
		expect(SCHEDULE_REMINDER_TOOL_SPEC.tool_id).toBe("tool:captain.reminder_set");
		expect(SCHEDULE_REMINDER_TOOL_SPEC.display_name).toBe("Set reminder");
		const { result, scheduled } = await run(false, { delay_seconds: 60, note: "x" });
		expect(result).toMatchObject({ ok: false, error: { code: "reminder_named_agent_only", message: "Only a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node) can set a reminder. A graph node or a Nimbling cannot: finish your work and report; whoever started you reads your result.", retryable: false } });
		expect(scheduled).toEqual([]);
	});

	it("turns the two limits into corrective errors that list or count what is in the way", async () => {
		const pending = await run(true, { delay_seconds: 60, note: "x" }, { status: "pending_limit", pending: [
			{ reminder_id: "a", due_at: "2026-11-07T00:01:00.000Z", note: "first" }, { reminder_id: "b", due_at: "2026-11-07T00:02:00.000Z", note: "second" },
			{ reminder_id: "c", due_at: "2026-11-07T00:03:00.000Z", note: "third" },
		] });
		expect(code(pending.result)).toBe("reminder_limit_reached");
		const message = (pending.result as { error: { message: string } }).error.message;
		for (const part of ["2026-11-07T00:01:00.000Z", "first", "third"]) expect(message).toContain(part);
		const chain = await run(true, { delay_seconds: 60, note: "x" }, { status: "chain_limit", chain_count: REMINDER_MAX_CHAIN });
		expect(code(chain.result)).toBe("reminder_chain_limit");
		expect((chain.result as { error: { message: string } }).error.message).toContain("ask whether to keep waiting");
	});

	it("keeps the model-facing limits and the stored limits the same number", () => {
		expect(REMINDER_MAX_PENDING).toBe(REMINDER_MAX_PENDING_COUNT);
		expect(REMINDER_MAX_CHAIN).toBe(REMINDER_MAX_CHAIN_COUNT);
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).toContain(`At most ${REMINDER_MAX_PENDING} reminders can be pending and at most ${REMINDER_MAX_CHAIN} can be set between two messages from the user`);
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).toContain("Captain and a Teammate outside any graph node can use this tool");
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).not.toContain("Only Captain");
	});

	it("preserves the approved Flow refusal and the Captain-only check-in instructions", async () => {
		const message = "A reminder (captain.reminder_set) is not available while this Teammate is bound to a Flow that has not ended: a direct chat then works in the foreground only. Finish your current reply without setting a reminder. Captain can set a reminder, or you can set one after the Flow has ended.";
		const { result } = await run(true, { delay_seconds: 600, note: "check" }, { status: "refused", code: "reminder_not_allowed_during_flow", message });
		expect(result).toMatchObject({ ok: false, summary: message, error: { code: "reminder_not_allowed_during_flow", message, retryable: false } });
		expect(SCHEDULE_REMINDER_TOOL_SPEC.spec_hash).toBe("reminderSet");
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).toContain("Exception: if you are Captain and have a saved Graph");
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).toContain("A Teammate bound to a FlowRun that has not ended cannot set a new reminder, even while that FlowRun is paused.");
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).toContain("A reminder set before the FlowRun still comes due, but waits while the bound FlowRun is running and can reach the Teammate after the FlowRun pauses or ends.");
		const success = await run(true, { delay_seconds: 600, note: "check" });
		expect((success.result as { modelText: string }).modelText).toContain("If you are Captain and saved a Graph that you were about to run, call graph.run next");
		expect((success.result as { modelText: string }).modelText).toMatch(/If a Flow that uses you is still running when the reminder comes due, it waits until that Flow pauses or ends\.$/);
	});
});
