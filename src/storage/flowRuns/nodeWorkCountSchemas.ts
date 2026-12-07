import { z } from "zod";

export const nodeExecutionEnteredSchema = z.object({}).strict();
export const nodeWorkProtectionSchema = z
	.object({
		graph_node_id: z.string().min(1),
		node_run_id: z.string().min(1),
		reason: z.enum([
			"node_execution_limit",
			"flow_execution_limit",
			"node_failure_limit",
		]),
		count: z.number().int().nonnegative(),
		limit: z.number().int().positive(),
	})
	.strict();
export const nodeWorkResumedSchema = z
	.object({
		graph_node_id: z.string().min(1),
		node_run_id: z.string().min(1),
		client_command_id: z.string().min(1),
	})
	.strict();
export type NodeWorkProtection = z.infer<typeof nodeWorkProtectionSchema>;
