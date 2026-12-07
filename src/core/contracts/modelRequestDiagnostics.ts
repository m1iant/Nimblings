import { z } from "zod";

export const MODEL_REQUEST_DIAGNOSTIC_ITEM_LIMIT = 256;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const fingerprint = z.object({ bytes: z.number().int().nonnegative(), sha256: hash }).strict();
const routing = z.object({
	session_id: z.string().max(512).nullable(),
	thread_id: z.string().max(512).nullable(),
	turn_state_sha256: hash.nullable(),
}).strict();
const fieldNames = ["instructions", "tools", "options"] as const;

/** Bounded, body-free transport facts. Opaque route tokens are hashed, never retained. */
export const modelRequestDiagnosticsSchema = z.discriminatedUnion("phase", [
	z.object({
		version: z.literal(1), phase: z.literal("request"), transport: z.literal("openai_responses"),
		prompt_cache_key: z.string().max(512).nullable(), routing,
		wire: fingerprint,
		fields: z.object({ instructions: fingerprint, tools: fingerprint, options: fingerprint }).strict(),
		input: z.object({
			count: z.number().int().nonnegative(), sha256: hash, omitted_item_count: z.number().int().nonnegative(),
			items: z.array(z.object({ index: z.number().int().nonnegative(), kind: z.string().max(32),
				bytes: z.number().int().nonnegative(), sha256: hash, prefix_sha256: hash }).strict()).max(MODEL_REQUEST_DIAGNOSTIC_ITEM_LIMIT),
		}).strict(),
		previous: z.object({
			model_call_id: z.string().max(256).nullable(), same_turn: z.boolean(),
			prompt_cache_key_same: z.boolean(), routing_same: z.object({ session_id: z.boolean(), thread_id: z.boolean(), turn_state: z.boolean() }).strict(),
			fields_same: z.object(Object.fromEntries(fieldNames.map((name) => [name, z.boolean()])) as Record<typeof fieldNames[number], z.ZodBoolean>).strict(),
			input_count: z.number().int().nonnegative(), common_prefix_items: z.number().int().nonnegative().nullable(), prefix_preserved: z.boolean().nullable(),
		}).strict().nullable(),
	}).strict(),
	z.object({
		version: z.literal(1), phase: z.literal("response"), status: z.number().int().min(100).max(599),
		request_id: z.string().max(512).nullable(), turn_state_sha256: hash.nullable(),
	}).strict(),
]);

export type ModelRequestDiagnostics = z.infer<typeof modelRequestDiagnosticsSchema>;
