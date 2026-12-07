import { z } from "zod";
import { modelInputSampleSchema } from "./modelInputSampling";

const targetSchema = z
	.object({
		key: z.string().min(1),
		label: z.string().min(1),
		manual_epoch: z.number().int().positive().optional(),
	})
	.strict();
export const toolWorkCountFactSchema = z
	.object({
		policy_version: z.literal(1),
		scope_key: z.string().min(1),
		targets: z.array(targetSchema).min(1),
	})
	.strict();
export const operationStartingWorkCountPayloadSchema = z
	.object({
		work_count: toolWorkCountFactSchema.optional(),
		model_input_sample: modelInputSampleSchema.optional(),
	})
	.strict();
export type ToolWorkCountFact = z.infer<typeof toolWorkCountFactSchema>;
