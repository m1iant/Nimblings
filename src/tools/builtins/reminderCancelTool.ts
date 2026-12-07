import { CANCEL_REMINDER_TOOL_DESCRIPTION } from "../../prompts";
import type { JsonValue } from "../../core";
import { CANCEL_REMINDER_TOOL_ID } from "../toolIds";
import type { ToolExecutionContext, ToolHandler, ToolResult } from "../types";

export { CANCEL_REMINDER_TOOL_ID } from "../toolIds";

/**
 * tool:captain.reminder_cancel: a named Agent outside any graph (Captain, or a Teammate)
 * cancels one pending reminder it set. The cancel itself is the app's (it holds the database and the timer); this file is the tool: the
 * input rule and the model-facing results.
 */

export type CancelReminderToolInput = { reminder_id: string };

export type CancelReminderOutcome =
	| { status: "cancelled"; reminder_id: string; due_at: string; note: string; pending_count: number }
	| { status: "already_cancelled"; reminder_id: string }
	| { status: "already_fired"; reminder_id: string }
	| { status: "refused"; code: "reminder_not_found" | "reminder_not_yours"; message: string };

export type CancelReminderToolCapabilities = {
	/** Every caller lists the same schema; only a named Agent outside any graph (Captain or a Teammate) may cancel. */
	callerIsNamedAgent(context: ToolExecutionContext): boolean;
	cancel(input: CancelReminderToolInput, context: ToolExecutionContext): Promise<CancelReminderOutcome> | CancelReminderOutcome;
};

export const CANCEL_REMINDER_TOOL_SPEC = {
	tool_id: CANCEL_REMINDER_TOOL_ID,
	display_name: "Cancel reminder",
	description: CANCEL_REMINDER_TOOL_DESCRIPTION,
	input_schema: {
		type: "object",
		required: ["reminder_id"],
		properties: { reminder_id: { type: "string", description: "The reminder_id captain.reminder_set returned for the reminder to cancel." } },
		additionalProperties: false,
	} as unknown as JsonValue,
	kind: "builtin" as const,
	mutating: true,
	spec_hash: "reminderCancel",
	source: { component: "tools", ref: "captain.reminder_cancel" },
	annotations: { read_only: false, mutating: true },
};

export function createCancelReminderToolHandlers(capabilities: CancelReminderToolCapabilities): ToolHandler<CancelReminderToolInput>[] {
	return [
		{
			spec: CANCEL_REMINDER_TOOL_SPEC as ToolHandler<CancelReminderToolInput>["spec"],
			validate(value) {
				const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : undefined;
				if (!record) throw invalid(`${CANCEL_REMINDER_TOOL_ID} requires object input.`);
				const name = CANCEL_REMINDER_TOOL_ID;
				const extra = Object.keys(record).filter((key) => key !== "reminder_id");
				if (extra.length > 0) throw invalid(`${name} accepts only reminder_id; remove ${extra.join(", ")}.`);
				const id = record.reminder_id;
				if (typeof id !== "string" || id.trim().length === 0) throw invalid(`${name} requires the non-empty reminder_id captain.reminder_set returned.`);
				return { reminder_id: id.trim() };
			},
			async execute(input, context): Promise<ToolResult> {
				if (!capabilities.callerIsNamedAgent(context)) {
					const message = "captain.reminder_cancel is available only to a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node). If a reminder set earlier needs cancelling, report it in your result to whoever started you or the user.";
					return { ok: false, summary: message, error: { code: "reminder_cancel_named_agent_only", message, retryable: false } };
				}
				return cancelReminderResult(await capabilities.cancel(input, context));
			},
		},
	];
}

export function cancelReminderResult(outcome: CancelReminderOutcome): ToolResult {
	if (outcome.status === "refused") return { ok: false, summary: outcome.message, error: { code: outcome.code, message: outcome.message, retryable: false } };
	if (outcome.status === "already_cancelled")
		return { ok: true, summary: `Reminder ${outcome.reminder_id} was already cancelled.`, modelText: `Reminder ${outcome.reminder_id} was already cancelled; nothing changed and it will not arrive.`, structured: { status: outcome.status, reminder_id: outcome.reminder_id } };
	if (outcome.status === "already_fired")
		return { ok: true, summary: `Reminder ${outcome.reminder_id} had already come due.`, modelText: `Reminder ${outcome.reminder_id} had already come due, so it could not be cancelled; its notice is delivered to you like any other runtime notice. Nothing changed.`, structured: { status: outcome.status, reminder_id: outcome.reminder_id } };
	const structured: JsonValue = { status: "cancelled", reminder_id: outcome.reminder_id, due_at: outcome.due_at, pending_count: outcome.pending_count };
	return {
		ok: true,
		summary: `Cancelled reminder ${outcome.reminder_id}.`,
		modelText: `Reminder ${outcome.reminder_id} (${outcome.note}), which was due ${outcome.due_at}, was cancelled: it will not arrive. You now have ${outcome.pending_count} pending reminder${outcome.pending_count === 1 ? "" : "s"}. Nothing else was stopped.`,
		structured,
	};
}

function invalid(message: string) {
	return { code: "tool_input_invalid", message, retryable: false };
}
