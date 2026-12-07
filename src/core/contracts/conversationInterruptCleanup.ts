import { z } from "zod";

/** A local node Interrupt's captured foreground scope, never a replacement Turn. */
export const conversationInterruptCleanupSchema = z.object({
	state: z.enum(["pending", "blocked", "prepared"]),
	conversation_id: z.string().min(1),
	old_turn_id: z.string().min(1),
	flow_run_id: z.string().min(1),
	node_run_id: z.string().min(1),
	attempt: z.number().int().positive(),
	fence_event_seq: z.number().int().positive(),
	turn_ids: z.array(z.string().min(1)).min(1),
	operations: z.array(z.object({ operation_id: z.string().min(1), operation_kind: z.enum(["model", "tool", "typescript", "shell"]) }).strict()),
	resolved_operation_ids: z.array(z.string().min(1)),
	error_codes: z.array(z.string().regex(/^interrupt_[a-z_]+$/)),
	confirmation: z.literal("user_continue_after_restart").optional(),
}).strict().superRefine((value, ctx) => {
	const ids = new Set(value.operations.map(op => op.operation_id));
	if (!value.turn_ids.includes(value.old_turn_id) || value.resolved_operation_ids.some(id => !ids.has(id))
		|| (value.state === "prepared" && value.operations.some(op => op.operation_kind !== "model" && !value.resolved_operation_ids.includes(op.operation_id)))
		|| (value.state === "prepared" && value.error_codes.length > 0)
		|| (value.state === "blocked" && value.error_codes.length === 0)
		|| (value.confirmation && value.state !== "prepared"))
		ctx.addIssue({ code: "custom", message: "Invalid node Interrupt cleanup observation" });
});
export type ConversationInterruptCleanup = z.infer<typeof conversationInterruptCleanupSchema>;
