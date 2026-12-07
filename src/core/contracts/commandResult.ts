import { z } from "zod";
import { idSchema } from "../identity/ids";
import { runtimeRefSchema } from "../identity/runtimeRefs";
import { readModelHintSchema } from "./readModelHints";

export type AppCommandEnvelope<TPayload> = {
	client_command_id: string;
	payload: TPayload;
};

export const errorSummarySchema = z
	.object({
		code: z.string().min(1),
		message: z.string().min(1),
		details: z.record(z.string(), z.unknown()).optional(),
	})
	.strict();

export type ErrorSummary = z.infer<typeof errorSummarySchema>;

export const commandResultDTOSchema = z.discriminatedUnion("status", [
	z
		.object({
			status: z.literal("accepted"),
			command_id: idSchema,
			command_type: z.string().min(1),
			target_ref: runtimeRefSchema.optional(),
			read_model_hint: readModelHintSchema.optional(),
		})
		.strict(),
	z
		.object({
			status: z.literal("completed"),
			command_id: idSchema,
			command_type: z.string().min(1),
			result_ref: runtimeRefSchema.optional(),
			read_model_hint: readModelHintSchema.optional(),
		})
		.strict(),
	z
		.object({
			status: z.literal("failed"),
			command_id: idSchema,
			command_type: z.string().min(1),
			error: errorSummarySchema,
			read_model_hint: readModelHintSchema.optional(),
		})
		.strict(),
	z
		.object({
			status: z.literal("command_conflict"),
			existing_command_id: idSchema,
			reason: z.literal("request_hash_mismatch"),
			existing_result_ref: runtimeRefSchema.optional(),
		})
		.strict(),
	z
		.object({
			status: z.literal("already_applied"),
			current_ref: runtimeRefSchema,
			read_model_hint: readModelHintSchema.optional(),
		})
		.strict(),
]);

export type CommandResultDTO = z.infer<typeof commandResultDTOSchema>;
