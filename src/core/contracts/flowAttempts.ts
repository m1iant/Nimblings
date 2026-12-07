import { z } from "zod";

const id = z.string().min(1);
export const upstreamGuardRecoverySchema = z
	.object({
		kind: z.literal("upstream_guard"),
		guard_check_id: id,
		producer_node_run_id: id,
		producer_node_result_id: id,
		producer_turn_id: id,
	})
	.strict();
export type UpstreamGuardRecovery = z.infer<typeof upstreamGuardRecoverySchema>;

export const flowRunAttemptLinkPayloadSchema = z
	.object({
		previous_node_run_id: id,
		kind: z.enum(["guard_repair", "guard_recheck", "host_reopen"]),
		guard_check_id: id.optional(),
		triggering_node_run_id: id.optional(),
		producer_node_run_id: id.optional(),
		producer_node_result_id: id.optional(),
	})
	.strict();
export type FlowRunAttemptLinkPayload = z.infer<
	typeof flowRunAttemptLinkPayloadSchema
>;
export type FlowRunAttemptLink = FlowRunAttemptLinkPayload & {
	node_run_id: string;
	cause_event_seq: number;
};
