import { describe, expect, it } from "vitest";

import { CANCEL_REMINDER_TOOL_DESCRIPTION, SCHEDULE_REMINDER_TOOL_DESCRIPTION } from "../../../../../prompts";
import { CANCEL_REMINDER_TOOL_ID, createCancelReminderToolHandlers, type CancelReminderOutcome, type ToolExecutionContext } from "../../../../../tools";

const context = (): ToolExecutionContext => ({ tool_invocation_id: "tool_invocation_cancel", operation_id: "operation_cancel", surface: "test", provenance: {} });
const handlerFor = (named: boolean, outcome?: CancelReminderOutcome) => createCancelReminderToolHandlers({
	callerIsNamedAgent: () => named,
	cancel: (input) => outcome ?? { status: "cancelled", reminder_id: input.reminder_id, due_at: "2030-01-01T00:10:00.000Z", note: "check", pending_count: 1 },
})[0]!;

// A named Agent outside any graph cancels one reminder it set.
describe("tool:captain.reminder_cancel", () => {
	it("is a tool of its own that takes only a non-empty reminder_id, and the descriptions of both tools name each other", () => {
		const handler = handlerFor(true);
		expect(CANCEL_REMINDER_TOOL_ID).toBe("tool:captain.reminder_cancel");
		expect(handler.spec.tool_id).toBe("tool:captain.reminder_cancel");
		expect(handler.validate?.({ reminder_id: " w1 " }, context())).toEqual({ reminder_id: "w1" });
		for (const bad of [{}, { wakeup_id: "w1" }, { reminder_id: "" }, { reminder_id: 3 }, { reminder_id: "a", extra: 1 }, [], "x"])
			expect(() => handler.validate?.(bad as never, context())).toThrow(expect.objectContaining({ code: "tool_input_invalid" }));
		expect(CANCEL_REMINDER_TOOL_DESCRIPTION).toContain("reminder_id");
		expect(CANCEL_REMINDER_TOOL_DESCRIPTION).toContain("only one you set");
		expect(CANCEL_REMINDER_TOOL_DESCRIPTION).not.toContain("Only Captain");
		// Only the id reminder_set returned is named: no page lists reminders by id for the model to read.
		expect(CANCEL_REMINDER_TOOL_DESCRIPTION).not.toMatch(/Processes|conversation pages/);
		expect(CANCEL_REMINDER_TOOL_DESCRIPTION).toContain("reminder_id that call returned");
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).toContain("captain.reminder_cancel");
	});

	it("refuses graph nodes and Nimblings at the call, correctably", async () => {
		const result = await handlerFor(false).execute({ reminder_id: "w1" }, context());
		expect(result).toMatchObject({ ok: false, error: { code: "reminder_cancel_named_agent_only", retryable: false } });
		expect((result as { error: { message: string } }).error.message).toContain("outside any graph");
	});

	it("says what happened: cancelled (and what is left), already cancelled, already came due, and the two refusals", async () => {
		const cancelled = await handlerFor(true).execute({ reminder_id: "w1" }, context());
		expect(cancelled).toMatchObject({ ok: true, structured: { status: "cancelled", reminder_id: "w1", pending_count: 1 } });
		expect((cancelled as { modelText: string }).modelText).toContain("will not arrive");
		const again = await handlerFor(true, { status: "already_cancelled", reminder_id: "w1" }).execute({ reminder_id: "w1" }, context());
		expect(again).toMatchObject({ ok: true, structured: { status: "already_cancelled" } });
		const fired = await handlerFor(true, { status: "already_fired", reminder_id: "w1" }).execute({ reminder_id: "w1" }, context());
		expect(fired).toMatchObject({ ok: true, structured: { status: "already_fired" } });
		expect((fired as { modelText: string }).modelText).toContain("had already come due");
		for (const code of ["reminder_not_found", "reminder_not_yours"] as const) {
			const refused = await handlerFor(true, { status: "refused", code, message: `no: ${code}` }).execute({ reminder_id: "w1" }, context());
			expect(refused).toMatchObject({ ok: false, error: { code, retryable: false } });
		}
	});
});
