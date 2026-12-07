import { z } from "zod";

export const modelRetryUpdatedSchema = z
	.object({
		episode_id: z.string().min(1),
		first_model_call_id: z.string().min(1),
		current_model_call_id: z.string().min(1),
		first_failed_at: z.string().datetime(),
		attempts_started: z.number().int().positive(),
		retry_at: z.string().datetime().optional(),
		not_before: z.string().datetime().optional(),
		phase: z.enum(["waiting", "retrying", "closed"]),
		close_reason: z
			.enum(["succeeded", "cancelled", "permanent_failure", "exhausted"])
			.optional(),
	})
	.strict();
