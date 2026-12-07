import { z } from "zod";

const identity = z.string().min(1).max(2_048);

/** Content-free observations. HTTP response headers are not provider task acceptance. */
export const modelRequestProgressSchema = z.discriminatedUnion("phase", [
	z
		.object({
			phase: z.literal("preparing_provider_request"),
			evidence: z.literal("model_call_started"),
		})
		.strict(),
	z
		.object({
			phase: z.literal("authenticating"),
			evidence: z.literal("auth_resolution_started"),
		})
		.strict(),
	z
		.object({
			phase: z.literal("requesting"),
			evidence: z.literal("model_fetch_started"),
		})
		.strict(),
	z
		.object({
			phase: z.literal("awaiting_output"),
			evidence: z.enum(["http_success_headers", "provider_acknowledgement"]),
		})
		.strict(),
	z
		.object({
			phase: z.literal("reasoning"),
			evidence: z.literal("reasoning_event"),
		})
		.strict(),
	z
		.object({
			phase: z.literal("reasoning_complete"),
			evidence: z.literal("reasoning_item_completed"),
		})
		.strict(),
	z
		.object({
			phase: z.literal("tool_arguments"),
			evidence: z.literal("tool_call_event"),
			tool_call_id: identity,
			tool_id: identity.optional(),
		})
		.strict(),
	z
		.object({
			phase: z.literal("tool_call_received"),
			evidence: z.literal("tool_call_completed"),
			tool_call_id: identity,
			tool_id: identity.optional(),
		})
		.strict(),
	z
		.object({ phase: z.literal("body"), evidence: z.literal("text_delta") })
		.strict(),
]);

export type ModelRequestProgress = z.infer<typeof modelRequestProgressSchema>;
