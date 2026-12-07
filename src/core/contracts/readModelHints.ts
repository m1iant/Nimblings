import { z } from "zod";
import { idSchema } from "../identity/ids";
import { teammateIdSchema, skillCatalogIdSchema, skillIdSchema, skillResourcePathSchema } from "../identity/runtimeRefs";

export const readModelHintSchema = z.discriminatedUnion("kind", [
	z
		.object({ kind: z.literal("element_tree"), session_id: idSchema })
		.strict(),
	z
		.object({ kind: z.literal("session_page"), session_id: idSchema })
		.strict(),
	/** The Session's entry in the Workspace Session list changed (its title). */
	z
		.object({ kind: z.literal("session_list"), session_id: idSchema })
		.strict(),
	z
		.object({
			kind: z.literal("conversation_page"),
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
			kind: z.literal("message"),
			session_id: idSchema,
			message_id: idSchema,
			conversation_id: idSchema.optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("teammate_list"),
			session_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("teammate_detail"),
			session_id: idSchema,
			teammate_id: teammateIdSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_list"),
			session_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_detail"),
			session_id: idSchema,
			graph_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_preview_page"),
			session_id: idSchema,
			graph_preview_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("graph_version_page"),
			session_id: idSchema,
			graph_version_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("flow_run_page"),
			session_id: idSchema,
			flow_run_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("input_request"),
			session_id: idSchema,
			input_request_id: idSchema,
			flow_run_id: idSchema.optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("operation_detail"),
			session_id: idSchema,
			operation_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("session_timeline"),
			session_id: idSchema,
		})
		.strict(),
	/** A background Shell process of the Session started, changed or ended (the left column's Processes). */
	z
		.object({
			kind: z.literal("session_processes"),
			session_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("flow_run_timeline"),
			session_id: idSchema,
			flow_run_id: idSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal("skill_catalog_page"),
			session_id: idSchema,
			catalog_id: skillCatalogIdSchema.optional(),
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

export type ReadModelHint = z.infer<typeof readModelHintSchema>;

export function readModelHintKey(hint: ReadModelHint): string {
	return JSON.stringify(hint);
}

export function uniqueReadModelHints<THint extends ReadModelHint>(
	hints: readonly (THint | undefined)[],
): THint[] {
	return [
		...new Map(
			hints
				.filter((hint): hint is THint => hint !== undefined)
				.map((hint) => [readModelHintKey(hint), hint] as const),
		).values(),
	];
}
