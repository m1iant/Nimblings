import { describe, expect, it } from "vitest";

import { createProviderToolMappings, providerToolCallFromFunction } from "../../../../../model/providers/http/toolNameMapping";
import { anthropicToolPayloads } from "../../../../../model/providers/anthropic/messagesRequestBody";
import type { ModelToolSpec } from "../../../../../model";

import { CANCEL_REMINDER_TOOL_DESCRIPTION, FLOW_RUN_TOOL_DESCRIPTION, SCHEDULE_REMINDER_TOOL_DESCRIPTION } from "../../../../../prompts";
import { createCancelReminderToolHandlers, createScheduleReminderToolHandlers, type ToolExecutionContext } from "../../../../../tools";

const context = (): ToolExecutionContext => ({ tool_invocation_id: "tool_invocation_reminder", operation_id: "operation_reminder", surface: "test", provenance: {} });
const text = (value: unknown) => JSON.stringify(value);

// The model reads "reminder" everywhere: the stored tool ids are tool:captain.reminder_set and tool:captain.reminder_cancel, with no other name for them.
describe("reminder naming", () => {
	const schedule = createScheduleReminderToolHandlers({
		callerIsNamedAgent: () => true,
		schedule: (input) => ({ status: "scheduled", reminder_id: "w1", notice_id: "reminder_w1", due_at: "2030-01-01T00:10:00.000Z", delay_seconds: input.delay_seconds, note: input.note, pending_count: 1, chain_count: 1 }),
	})[0]!;
	const cancel = createCancelReminderToolHandlers({
		callerIsNamedAgent: () => true,
		cancel: (input) => ({ status: "cancelled", reminder_id: input.reminder_id, due_at: "2030-01-01T00:10:00.000Z", note: "check", pending_count: 0 }),
	})[0]!;

	it("names the tools reminder_set and reminder_cancel in the descriptions and never wake-up, schedule_wakeup or cancel_wakeup", () => {
		for (const description of [SCHEDULE_REMINDER_TOOL_DESCRIPTION, CANCEL_REMINDER_TOOL_DESCRIPTION, FLOW_RUN_TOOL_DESCRIPTION]) {
			expect(description).not.toMatch(/wake-?up|schedule_wakeup|cancel_wakeup/i);
		}
		expect(SCHEDULE_REMINDER_TOOL_DESCRIPTION).toContain("captain.reminder_cancel");
		expect(CANCEL_REMINDER_TOOL_DESCRIPTION).toContain("captain.reminder_set");
		expect(schedule.spec.display_name).toBe("Set reminder");
		expect(cancel.spec.display_name).toBe("Cancel reminder");
	});

	it("cancels by reminder_id only: the old wakeup_id is refused", () => {
		expect(cancel.validate!({ reminder_id: " m1 " } as never, context())).toEqual({ reminder_id: "m1" });
		expect(() => cancel.validate!({ wakeup_id: "m2" } as never, context())).toThrow(/reminder_id/);
		expect(() => cancel.validate!({ reminder_id: "a", wakeup_id: "b" } as never, context())).toThrow(/reminder_id/);
		expect(cancel.acceptedInputSchema).toBeUndefined();
		expect(() => cancel.validate!({} as never, context())).toThrow(/reminder_id/);
		const properties = (cancel.spec.input_schema as { properties: Record<string, unknown> }).properties;
		expect(Object.keys(properties)).toEqual(["reminder_id"]);
	});

	it("answers with reminder_id and reminder wording", async () => {
		const set = await schedule.execute(await schedule.validate!({ delay_seconds: 600, note: "look" } as never, context()), context());
		expect(set).toMatchObject({ ok: true, structured: { reminder_id: "w1" } });
		expect(text({ summary: (set as { summary: string }).summary, modelText: (set as { modelText?: string }).modelText })).not.toMatch(/wake-?up/i);
		const cancelled = await cancel.execute({ reminder_id: "w1" }, context());
		expect(cancelled).toMatchObject({ ok: true, structured: { reminder_id: "w1" } });
		expect(text({ summary: (cancelled as { summary: string }).summary, modelText: (cancelled as { modelText?: string }).modelText })).not.toMatch(/wake-?up/i);
	});
});

// The provider is offered the stored tool id under its provider name: no second name for these tools, so no mapping between names.
describe("provider tool names for the reminder tools", () => {
	const spec = (id: string): ModelToolSpec => ({ id, kind: "builtin", description: "a tool", input_schema: { type: "object", properties: {}, additionalProperties: false } });
	const mappings = createProviderToolMappings([spec("tool:captain.reminder_set"), spec("tool:captain.reminder_cancel"), spec("tool:file.read")]);
	const payloads = anthropicToolPayloads(mappings) as Array<{ name: string; description: string }>;

	it("says the stored id in the Registered tool ID line", () => {
		expect(payloads.find((payload) => payload.description.includes("Registered tool ID: tool:captain.reminder_set"))?.name).toMatch(/reminder_set/);
		expect(payloads.find((payload) => payload.description.includes("Registered tool ID: tool:captain.reminder_cancel"))?.name).toMatch(/reminder_cancel/);
		expect(JSON.stringify(payloads)).not.toMatch(/wake-?up/i);
	});

	it("resolves the offered name to the stored id, and a name of the old tool ids to nothing", () => {
		for (const id of ["tool:captain.reminder_set", "tool:captain.reminder_cancel"]) {
			const providerName = payloads.find((payload) => payload.description.includes(`Registered tool ID: ${id}`))!.name;
			expect(providerToolCallFromFunction({ mappings, providerName, argumentsText: "{}" })).toMatchObject({ ok: true, toolCall: { tool_id: id } });
		}
		const oldProviderName = createProviderToolMappings([spec("tool:captain.schedule_wakeup")]).entries[0]!.providerName;
		expect(providerToolCallFromFunction({ mappings, providerName: oldProviderName, argumentsText: "{}" })).toMatchObject({ ok: false });
	});
});


it("explains why a caller outside the named-agent scope has no reminder to cancel", async () => {
	const denied = createCancelReminderToolHandlers({ callerIsNamedAgent: () => false, cancel: () => { throw new Error("must not cancel"); } })[0]!;
	expect(await denied.execute({ reminder_id: "w1" }, context())).toMatchObject({ ok: false, error: {
		code: "reminder_cancel_named_agent_only", retryable: false,
		message: "captain.reminder_cancel is available only to a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node). If a reminder set earlier needs cancelling, report it in your result to whoever started you or the user.",
	} });
});
