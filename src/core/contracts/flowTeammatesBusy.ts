import { z } from "zod";

/** Coordinates captured by the transaction that refused this Run, not a later idle check. */
export const teammateRunBlockerSchema = z.object({
	teammate_id: z.string().min(1),
	kind: z.enum(["turn_running", "turn_paused", "turn_waiting_input", "queued_turn", "queued_command", "background_shell", "background_agent", "notice_owed", "process_unsettled", "resume_pending", "notice_turn_limit"]),
	object_id: z.string().min(1),
	state: z.string().optional(),
	conversation_id: z.string().min(1).optional(),
	turn_id: z.string().min(1).optional(),
	/** The launching ToolInvocation, which the public process detail calls operation_id. */
	operation_id: z.string().min(1).optional(),
	queue_scope: z.string().min(1).optional(),
	notice_budget: z.object({ used: z.number().int().nonnegative(), limit: z.number().int().positive() }).optional(),
});
export type TeammateRunBlocker = z.infer<typeof teammateRunBlockerSchema>;
export const flowTeammatesBusyDetailsSchema = z.object({ blockers: z.array(teammateRunBlockerSchema).min(1) });
export type FlowTeammatesBusyDetails = z.infer<typeof flowTeammatesBusyDetailsSchema>;

/** Durable refusal receipt; dismissal is browser-local and never changes Command facts. */
export type FlowRunFailure = {
	command_id: string;
	graph_version_id?: string;
	failure_code: string;
	message: string;
	details?: FlowTeammatesBusyDetails;
	terminal_at: string;
};
