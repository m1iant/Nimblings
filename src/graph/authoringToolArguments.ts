import { z } from "zod";
import type { JsonValue } from "../core";

export const GRAPH_FORCE_JSON_SCHEMA = {
	type: "boolean",
	description: "true saves the Graph despite hints such as a large loop without a loop_label. Errors still reject it.",
} as const;

export const GraphRestoreArgsSchema = z
	.object({
		graph_id: z.string().min(1),
		base_preview_id: z.string().min(1),
		base_preview_hash: z.string().min(1),
		source_preview_id: z.string().min(1),
		source_preview_hash: z.string().min(1),
	})
	.strict();

const stringSchema = { type: "string", minLength: 1 } as const;

export const GraphRestoreArgsJsonSchema = {
	type: "object",
	required: [
		"graph_id",
		"base_preview_id",
		"base_preview_hash",
		"source_preview_id",
		"source_preview_hash",
	],
	additionalProperties: false,
	properties: {
		graph_id: stringSchema,
		base_preview_id: stringSchema,
		base_preview_hash: stringSchema,
		source_preview_id: stringSchema,
		source_preview_hash: stringSchema,
	},
} as JsonValue;

const ReplacementSchema = z.object({ old_text: z.string().min(1), new_text: z.string() }).strict();

/** graph.create in the source protocol: the whole Graph as source text; its name is inside. */
export const GraphSourceCreateArgsSchema = z.object({ source: z.string().min(1), force: z.boolean().optional() }).strict();

/** graph.update in the source protocol: changes to the base's source text, or a whole new text. */
export const GraphSourceUpdateArgsSchema = z
	.object({
		base: z.string().min(1),
		replacements: z.array(ReplacementSchema).min(1).optional(),
		source: z.string().min(1).optional(),
		force: z.boolean().optional(),
	})
	.strict()
	.refine((args) => (args.replacements === undefined) !== (args.source === undefined), {
		message: "Give either replacements or source.",
	});

export type GraphSourceCreateArgs = z.infer<typeof GraphSourceCreateArgsSchema>;
export type GraphSourceUpdateArgs = z.infer<typeof GraphSourceUpdateArgsSchema>;

/** Recognize current source-call coordinates when resolving candidate lineage. */
export function isGraphSourceArgs(toolId: string, args: unknown): boolean {
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	const record = args as Record<string, unknown>;
	if (toolId === "tool:graph.create") return typeof record.source === "string" && !("revision" in record);
	if (toolId === "tool:graph.update") return typeof record.base === "string";
	return false;
}

const SOURCE_DESCRIPTION = "The whole Graph in the Graph source format (YAML), as the authoring rules describe; name and execution_profile are inside it.";

export const GraphSourceCreateArgsJsonSchema = {
	type: "object",
	additionalProperties: false,
	required: ["source"],
	properties: {
		source: { type: "string", minLength: 1, description: SOURCE_DESCRIPTION },
		force: GRAPH_FORCE_JSON_SCHEMA,
	},
} as unknown as JsonValue;

export const GraphSourceUpdateArgsJsonSchema = {
	type: "object",
	additionalProperties: false,
	required: ["base"],
	properties: {
		base: {
			type: "string",
			minLength: 1,
			description: "What the change applies to: the Graph's latest graph_preview_id, or the rejected_invocation_id of a rejected candidate to fix.",
		},
		replacements: {
			type: "array",
			minItems: 1,
			description: "Changes to the base's source text, applied in order and all or nothing: each old_text is copied exactly from that text (with enough surrounding lines to occur once) and replaced by new_text. Give replacements or source.",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["old_text", "new_text"],
				properties: {
					old_text: { type: "string", minLength: 1 },
					new_text: { type: "string" },
				},
			},
		},
		source: { type: "string", minLength: 1, description: `Instead of replacements: ${SOURCE_DESCRIPTION}` },
		force: GRAPH_FORCE_JSON_SCHEMA,
	},
} as unknown as JsonValue;
