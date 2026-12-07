import { z } from "zod";

const id = z.string().min(1);
const seq = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const reopenReportKindSchema = z.enum([
	"interrupted_turn", "interrupted_node", "paused_flow", "held_queue", "unknown_operation",
	"interrupted_background_turn", "owed_notice", "due_reminder", "kill_step", "pending_questionnaire", "handback_step",
]);
/** Historical identities only. No PID, copied prompt, or authority to run work. */
export const reopenReportItemSchema = z.object({
	kind: reopenReportKindSchema,
	object_id: id,
	conversation_id: id,
	origin_turn_id: id.nullable(),
	origin_tool_invocation_id: id.nullable(),
	boundary_ref: z.object({
		epoch_id: id.nullable(), event_seq: seq.nullable(),
	}).strict(),
	ids: z.object({
		turn_id: id.optional(), node_run_id: id.optional(), flow_run_id: id.optional(),
		operation_id: id.optional(), agent_spawn_id: id.optional(), reminder_id: id.optional(),
		notice_id: id.optional(), notice_kind: z.enum(["runtime_notice", "agent_spawn", "flow"]).optional(),
		terminal_event_seq: seq.optional(), queue_scope: id.optional(), command_id: id.optional(), source_command_id: id.optional(),
		stop_action_id: id.optional(), step_key: id.optional(), step_id: seq.optional(),
		attempt: seq.optional(), input_item_id: id.optional(), input_request_id: id.optional(),
		handback_action_id: id.optional(),
	}).strict(),
	snapshot: z.object({
		boundary_kind: z.enum(["model", "shell", "between", "spawn", "graph"]).nullable(),
		runtime_fact: id,
		external_outcome: z.enum(["confirmed", "unknown", "not_applicable"]),
		unknown_reason: id.optional(), due_at: id.optional(), fired_at: id.optional(),
	}).strict(),
}).strict();

export const reopenReportPayloadSchema = z.object({
	opened_epoch_id: id,
	cut_event_seq: seq,
	sampled_at: id,
	settled_through_event_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	items: z.array(reopenReportItemSchema).min(1),
}).strict();

export type FrozenReopenReportItem = z.infer<typeof reopenReportItemSchema>;
export type ReopenReportPayload = z.infer<typeof reopenReportPayloadSchema>;

/** An event sequence is globally unique. Re-observing the same boundary in a later epoch cannot create a new member. */
export function reopenReportItemKey(item: FrozenReopenReportItem): string {
	return JSON.stringify([item.kind, item.object_id, item.boundary_ref.event_seq,
		item.ids.command_id ?? null, item.ids.step_id ?? null]);
}
