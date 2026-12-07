import { z } from "zod";
import { idSchema } from "./ids";

export const teammateIdSchema = z.string().min(1);

export const skillCatalogIdSchema = z.string().min(1);

export const skillIdSchema = z.string().min(1);

export const skillResourcePathSchema = z.string().min(1);

export const runtimeRefSchema = z.discriminatedUnion("kind", [
	z
		.object({ kind: z.literal("session"), session_id: idSchema })
		.strict(),
	z
		.object({
			kind: z.literal("actor"),
			session_id: idSchema,
			actor_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("conversation"),
			session_id: idSchema,
			conversation_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("conversation_turn"),
			session_id: idSchema,
			conversation_id: idSchema,
			turn_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph"),
			session_id: idSchema,
			graph_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_preview"),
			session_id: idSchema,
			graph_id: idSchema,
			graph_preview_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_preview_node"),
			session_id: idSchema,
			graph_preview_id: idSchema,
			graph_node_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_version"),
			session_id: idSchema,
			graph_version_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("flow_run"),
			session_id: idSchema,
			flow_run_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_node"),
			session_id: idSchema,
			graph_version_id: idSchema,
			graph_node_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("node_run"),
			session_id: idSchema,
			flow_run_id: idSchema,
			node_run_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("operation"),
			session_id: idSchema,
			operation_id: idSchema,
			snapshot_event_seq: z.number().int().nonnegative().optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("artifact"),
			session_id: idSchema,
			artifact_id: idSchema,
			snapshot_event_seq: z.number().int().nonnegative().optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("message"),
			session_id: idSchema,
			message_id: idSchema,
			conversation_id: idSchema.optional(),
			snapshot_event_seq: z.number().int().nonnegative().optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("command"),
			session_id: idSchema,
			command_id: idSchema,
			snapshot_event_seq: z.number().int().nonnegative().optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("teammate"),
			session_id: idSchema,
			teammate_id: teammateIdSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("input_request"),
			session_id: idSchema,
			input_request_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("output_node_emission"),
			session_id: idSchema,
			output_emission_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("content"),
			session_id: idSchema,
			content_id: idSchema,
			role: z.string().min(1).optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("skill_catalog"),
			session_id: idSchema,
			catalog_id: skillCatalogIdSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("skill_catalog_entry"),
			session_id: idSchema,
			catalog_id: skillCatalogIdSchema,
			skill_id: skillIdSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("skill_catalog_resource"),
			session_id: idSchema,
			catalog_id: skillCatalogIdSchema,
			skill_id: skillIdSchema,
			relative_path: skillResourcePathSchema,
		})
		.strict(),
]);

export type RuntimeRef = z.infer<typeof runtimeRefSchema>;

export function runtimeRefKey(ref: RuntimeRef): string {
	return JSON.stringify(ref);
}

export function uniqueRuntimeRefs<TRef extends RuntimeRef>(
	refs: readonly (TRef | undefined)[],
): TRef[] {
	return [
		...new Map(
			refs
				.filter((ref): ref is TRef => ref !== undefined)
				.map((ref) => [runtimeRefKey(ref), ref] as const),
		).values(),
	];
}
