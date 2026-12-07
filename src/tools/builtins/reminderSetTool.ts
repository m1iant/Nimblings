import {
	SCHEDULE_REMINDER_TOOL_DESCRIPTION,
	REMINDER_MAX_CHAIN,
	REMINDER_MAX_DELAY_SECONDS,
	REMINDER_MAX_PENDING,
	REMINDER_MIN_DELAY_SECONDS,
	REMINDER_NOTE_MAX_CHARS,
} from "../../prompts";
import type { JsonValue } from "../../core";
import { SCHEDULE_REMINDER_TOOL_ID } from "../toolIds";
import type { ToolExecutionContext, ToolHandler, ToolResult } from "../types";

export { SCHEDULE_REMINDER_TOOL_ID } from "../toolIds";

/**
 * tool:captain.reminder_set: a named Agent outside any graph (Captain, or a Teammate) asks to be told once,
 * after a delay, with a note it wrote for itself. Every executor lists the same definition; only such a caller's call schedules anything. Accepting the reminder and arming the timer are
 * the app's (it holds the database and the clock); this file is the tool: the input rules and the model-facing results.
 */

export type ScheduleReminderToolInput = { delay_seconds: unknown; note: unknown };

export type ScheduleReminderOutcome =
	| { status: "scheduled"; reminder_id: string; notice_id: string; due_at: string; delay_seconds: number; note: string; pending_count: number; chain_count: number }
	| { status: "pending_limit"; pending: Array<{ reminder_id: string; due_at: string; note: string }> }
	| { status: "chain_limit"; chain_count: number }
	| { status: "refused"; code: string; message: string };

export type ScheduleReminderToolCapabilities = {
	/** Every caller lists the same schema; only a named Agent outside any graph (Captain or a Teammate) may schedule. */
	callerIsNamedAgent(context: ToolExecutionContext): boolean;
	schedule(input: { delay_seconds: number; note: string }, context: ToolExecutionContext): Promise<ScheduleReminderOutcome> | ScheduleReminderOutcome;
};

const INPUT_SCHEMA = {
	type: "object",
	required: ["delay_seconds", "note"],
	properties: {
		delay_seconds: { type: "integer", description: `Seconds to wait, ${REMINDER_MIN_DELAY_SECONDS} to ${REMINDER_MAX_DELAY_SECONDS}.` },
		note: { type: "string", description: `One line (1-${REMINDER_NOTE_MAX_CHARS} characters) telling yourself what to check when the reminder arrives.` },
	},
	additionalProperties: false,
} as const;

export const SCHEDULE_REMINDER_TOOL_SPEC = {
	tool_id: SCHEDULE_REMINDER_TOOL_ID,
	display_name: "Set reminder",
	description: SCHEDULE_REMINDER_TOOL_DESCRIPTION,
	input_schema: INPUT_SCHEMA as unknown as JsonValue,
	kind: "builtin" as const,
	mutating: true,
	spec_hash: "reminderSet",
	source: { component: "tools", ref: "captain.reminder_set" },
	annotations: { read_only: false, mutating: true },
};

/**
 * Wrong values are answered with the tool's own correctable errors (reminder_delay_out_of_range, reminder_note_invalid), not by the
 * generic schema failure, so the schema that admits a call only asks for an object.
 */
const ACCEPTED_INPUT_SCHEMA = { type: "object", properties: { delay_seconds: {}, note: {} }, additionalProperties: false } as const;

export function createScheduleReminderToolHandlers(capabilities: ScheduleReminderToolCapabilities): ToolHandler<ScheduleReminderToolInput>[] {
	return [
		{
			spec: SCHEDULE_REMINDER_TOOL_SPEC as ToolHandler<ScheduleReminderToolInput>["spec"],
			acceptedInputSchema: ACCEPTED_INPUT_SCHEMA as unknown as JsonValue,
			validate(value) {
				const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : undefined;
				if (!record) throw invalid(`${SCHEDULE_REMINDER_TOOL_ID} requires object input.`);
				const extra = Object.keys(record).filter((key) => key !== "delay_seconds" && key !== "note");
				if (extra.length > 0) throw invalid(`${SCHEDULE_REMINDER_TOOL_ID} accepts only delay_seconds and note; remove ${extra.join(", ")}.`);
				return { delay_seconds: record.delay_seconds, note: record.note };
			},
			async execute(input, context): Promise<ToolResult> {
				if (!capabilities.callerIsNamedAgent(context))
					return refusal("reminder_named_agent_only", "Only a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node) can set a reminder. A graph node or a Nimbling cannot: finish your work and report; whoever started you reads your result.");
				const delay = input.delay_seconds;
				if (typeof delay !== "number" || !Number.isInteger(delay) || delay < REMINDER_MIN_DELAY_SECONDS || delay > REMINDER_MAX_DELAY_SECONDS)
					return refusal("reminder_delay_out_of_range", `delay_seconds must be a whole number from ${REMINDER_MIN_DELAY_SECONDS} to ${REMINDER_MAX_DELAY_SECONDS}. For a longer wait, set another reminder when this one arrives.`);
				const note = typeof input.note === "string" ? input.note.trim() : "";
				if (note.length < 1 || note.length > REMINDER_NOTE_MAX_CHARS || /[\r\n]/u.test(note))
					return refusal("reminder_note_invalid", `note must be one line of 1 to ${REMINDER_NOTE_MAX_CHARS} characters (after trimming) telling yourself what to check.`);
				const outcome = await capabilities.schedule({ delay_seconds: delay, note }, context);
				return scheduleReminderResult(outcome);
			},
		},
	];
}

export function scheduleReminderResult(outcome: ScheduleReminderOutcome): ToolResult {
	if (outcome.status === "refused") return refusal(outcome.code, outcome.message);
	if (outcome.status === "pending_limit") {
		const list = outcome.pending.map((row) => `- ${row.reminder_id} due ${row.due_at}: ${row.note}`).join("\n");
		return refusal("reminder_limit_reached", `You already have ${REMINDER_MAX_PENDING} reminders waiting. Wait for one to arrive before setting another:\n${list}`);
	}
	if (outcome.status === "chain_limit")
		return refusal("reminder_chain_limit", `You have set ${outcome.chain_count} reminders since the user's last message, the most allowed. Stop setting them: tell the user where things stand in a sentence or two and ask whether to keep waiting. Counting starts again when the user writes.`);
	const structured: JsonValue = {
		reminder_id: outcome.reminder_id,
		notice_id: outcome.notice_id,
		due_at: outcome.due_at,
		delay_seconds: outcome.delay_seconds,
		pending_count: outcome.pending_count,
		chain_count: outcome.chain_count,
	};
	return {
		ok: true,
		summary: `Reminder set for ${outcome.due_at}.`,
		modelText: `Reminder set for ${outcome.due_at} (in ${outcome.delay_seconds} s): ${outcome.note}. It arrives once as a runtime notice, not a user message, and does not repeat. Stopping your Turn does not cancel it. Now tell the user in one sentence what you set and when it is due. If you are Captain and saved a Graph that you were about to run, call graph.run next (your reminder can arrive while it runs); otherwise end your Turn: do not wait for it. If a Flow that uses you is still running when the reminder comes due, it waits until that Flow pauses or ends.`,
		structured,
	};
}

function refusal(code: string, message: string): ToolResult {
	return { ok: false, summary: message, error: { code, message, retryable: false } };
}

function invalid(message: string) {
	return { code: "tool_input_invalid", message, retryable: false };
}

/** Exported for tests that name the limits. */
export const SCHEDULE_REMINDER_LIMITS = { min_delay_seconds: REMINDER_MIN_DELAY_SECONDS, max_delay_seconds: REMINDER_MAX_DELAY_SECONDS, max_pending: REMINDER_MAX_PENDING, max_chain: REMINDER_MAX_CHAIN } as const;
