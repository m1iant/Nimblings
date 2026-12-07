import { z } from "zod";
import { idSchema } from "../identity/ids";
import { runtimeRefSchema } from "../identity/runtimeRefs";
import { readModelHintSchema } from "./readModelHints";

export const serverPushSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("target_updated"),
			session_id: idSchema,
			server_message_id: z.string().min(1),
			sent_at: z.string().min(1),
			latest_event_seq: z.number().int().nonnegative(),
			affected_targets: z.array(runtimeRefSchema),
			affected_refs: z.array(runtimeRefSchema).optional(),
			read_model_hints: z.array(readModelHintSchema),
		})
		.strict(),
	z
		.object({
			kind: z.literal("content_delta"),
			session_id: idSchema,
			server_message_id: z.string().min(1),
			sent_at: z.string().min(1),
			stream_id: z.string().min(1),
			content_kind: z.enum(["model_text", "model_reasoning", "shell_stdout", "shell_stderr"]),
			sequence: z.number().int().nonnegative().optional(),
			/** A push merging several chunks covers first_sequence..sequence. */
			first_sequence: z.number().int().nonnegative().optional(),
			text_delta: z.string(),
			message_id: z.string().min(1).optional(),
			message_phase: z.enum(["commentary", "final_answer"]).optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("model_activity"),
			session_id: idSchema,
			server_message_id: z.string().min(1),
			sent_at: z.string().min(1),
			model_call_id: z.string().min(1),
			tool_call_id: z.string().min(1),
			tool_id: z.string().min(1),
			status: z.literal("preparing"),
		})
		.strict(),
	z
		.object({
			kind: z.literal("heartbeat"),
			session_id: idSchema,
			server_message_id: z.string().min(1),
			sent_at: z.string().min(1),
			latest_event_seq: z.number().int().nonnegative(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("server_notice"),
			session_id: idSchema,
			server_message_id: z.string().min(1),
			sent_at: z.string().min(1),
			code: z.enum([
				"reload_required",
				"client_too_slow",
				"content_stream_unavailable",
				"projection_rebuilding",
				"server_restarted",
			]),
			message: z.string().min(1).optional(),
			read_model_hint: readModelHintSchema.optional(),
		})
		.strict(),
]);

export type ServerPush = z.infer<typeof serverPushSchema>;
