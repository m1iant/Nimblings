import { z } from "zod";

import {
	inputGuardConfigSchema,
	jsonValueSchema,
	outputGuardConfigSchema,
	requestedAbilityPolicySchema,
} from "../../core";
import {
	type GraphDiagnostic,
	graphError,
	zodIssuePathToGraphPath,
} from "./diagnostics";
import { GraphLocalIdSchema } from "./localIds";
import type {
	DraftGraph,
	EdgeCondition,
	EdgeEndpoint,
	GraphContract,
	GraphExecutionProfile,
	GraphDefinition,
	GraphSnapshotDocument,
	GraphVariableDecl,
	GraphIncomingContract,
} from "./types";


export type StrictParseResult<T> =
	| { ok: true; value: T; diagnostics: GraphDiagnostic[] }
	| { ok: false; diagnostics: GraphDiagnostic[] };

const GraphVariableDeclSchema: z.ZodType<GraphVariableDecl> = z
	.object({
		name: GraphLocalIdSchema,
		type: z.enum(["string", "number", "boolean", "json"]),
		initial: jsonValueSchema.optional(),
		description: z.string().min(1).optional(),
	})
	.strict();

export const GraphTeammateRefSchema = z
	.object({
		teammateId: GraphLocalIdSchema,
	})
	.strict();

export const GraphContractSchema: z.ZodType<GraphContract> = z
	.object({
		variables: z.array(GraphVariableDeclSchema),
		teammate_refs: z.array(GraphTeammateRefSchema),
	})
	.strict();

const IncomingContractSchema: z.ZodType<GraphIncomingContract> =
	z.discriminatedUnion("kind", [
		z
			.object({
				kind: z.literal("plain_text"),
				required: z.boolean().optional(),
				max_chars: z.number().int().positive().optional(),
			})
			.strict(),
		z
			.object({
				kind: z.literal("enum"),
				values: z.array(z.string()).min(1),
				case_insensitive: z.boolean().optional(),
			})
			.strict(),
		z
			.object({
				kind: z.literal("json"),
				schema: jsonValueSchema.optional(),
			})
			.strict(),
		z
			.object({
				kind: z.literal("regex"),
				pattern: z.string().min(1),
			})
			.strict(),
		z
			.object({
				kind: z.literal("none"),
			})
			.strict(),
	]);

const GraphNodeSubgraphOriginSchema = z
	.object({
		call_site_id: z.string().min(1),
		call_path: z.array(z.string().min(1)).min(1),
		parent_call_site_id: z.string().min(1).optional(),
		source_graph_id: z.string().min(1),
		source_preview_id: z.string().min(1),
		source_snapshot_id: z.string().min(1),
		source_graph_name: z.string().min(1),
		source_node_id: GraphLocalIdSchema,
		source_node_label: z.string().min(1).optional(),
		end_relay: z.literal(true).optional(),
	})
	.strict();

const GraphNodeSubgraphTargetVariableSchema = z
	.object({
		local_name: GraphLocalIdSchema,
		storage_name: GraphLocalIdSchema,
		type: z.enum(["string", "number", "boolean", "json"]),
		initial: jsonValueSchema.optional(),
	})
	.strict();

const GraphNodeSubgraphBoundarySchema = z.discriminatedUnion("role", [
	z
		.object({
			role: z.literal("enter"),
			call_site_id: z.string().min(1),
			call_path: z.array(z.string().min(1)).min(1),
			parent_call_site_id: z.string().min(1).optional(),
			target_graph_id: z.string().min(1),
			target_preview_id: z.string().min(1),
			target_snapshot_id: z.string().min(1),
			target_graph_name: z.string().min(1),
			variable_scope_mode: z.enum(["visit", "run"]),
			target_variables: z.array(GraphNodeSubgraphTargetVariableSchema),
			nested_reset_variables: z
				.array(
					z
						.object({
							storage_name: GraphLocalIdSchema,
							initial: jsonValueSchema.optional(),
						})
						.strict(),
				)
				.optional(),
			has_prepare: z.boolean(),
		})
		.strict(),
	z
		.object({
			role: z.literal("exit"),
			call_site_id: z.string().min(1),
			call_path: z.array(z.string().min(1)).min(1),
			parent_call_site_id: z.string().min(1).optional(),
			target_graph_id: z.string().min(1),
			target_preview_id: z.string().min(1),
			target_snapshot_id: z.string().min(1),
			target_graph_name: z.string().min(1),
			has_receive: z.boolean(),
		})
		.strict(),
]);

const GraphSubgraphCallRecordSchema = z
	.object({
		call_site_id: z.string().min(1),
		call_path: z.array(z.string().min(1)).min(1),
		parent_call_site_id: z.string().min(1).optional(),
		label: z.string().min(1).optional(),
		target_graph_id: z.string().min(1),
		target_preview_id: z.string().min(1),
		target_snapshot_id: z.string().min(1),
		target_graph_name: z.string().min(1),
		target_graph_hash: z.string().min(1),
		enter_node_id: GraphLocalIdSchema,
		exit_node_id: GraphLocalIdSchema,
		member_node_ids: z.array(GraphLocalIdSchema),
		variable_scope_mode: z.enum(["visit", "run"]),
		publish_outputs: z.boolean(),
		variable_map: z.record(GraphLocalIdSchema, GraphLocalIdSchema),
	})
	.strict();

const BaseNodeSchema = z
	.object({
		graph_node_id: GraphLocalIdSchema,
		label: z.string().min(1).optional(),
		description: z.string().min(1).max(240).optional(),
		loop_label: z.string().min(1).optional(),
		incoming_contract: IncomingContractSchema.optional(),
		input_guard: inputGuardConfigSchema.optional(),
		output_guard: outputGuardConfigSchema.optional(),
		ability_request: requestedAbilityPolicySchema.optional(),
		inherited_ability_requests: z.array(requestedAbilityPolicySchema).optional(),
		subgraph_origin: GraphNodeSubgraphOriginSchema.optional(),
		subgraph_boundary: GraphNodeSubgraphBoundarySchema.optional(),
		variable_scope: z.record(GraphLocalIdSchema, GraphLocalIdSchema).optional(),
	})
	.strict();

const EmptyConfigSchema = z.object({}).strict().optional().default({});

const InputNodeConfigSchema = z
	.object({
		/**
		 * The fixed question, decided when the Graph is built (the node label when
		 * absent). A question composed from earlier results is asked by an AINode
		 * in plain text, which can also answer follow-up questions.
		 */
		prompt: z.string().min(1).optional(),
		answer_label: z.string().min(1).optional(),

	})
	.strict()
	.optional()
	.default({});

const OutputNodeConfigSchema = z
	.object({
		title: z.string().min(1).optional(),
		format: z.enum(["plain_text", "markdown", "json"]).optional(),
		subgraph_return: z.boolean().optional(),
	})
	.strict()
	.optional()
	.default({});

const DecisionNodeConfigSchema = z
	.object({
		code: z.string().min(1),
	})
	.strict();

const AINodeConfigSchema = z
	.object({
		initial_prompt: z.string().min(1),
		context_mode: z.enum(["fresh", "fork_captain"]),
		/** JSON-schema-lite contract for the `data` field of `ai_node.complete`. */
		data_schema: jsonValueSchema.optional(),
		conversation_scope: z.enum(["run", "visit"]).optional(),
	})
	.strict();

const TypeScriptNodeConfigSchema = z
	.object({
		code: z.string().min(1).optional(),
		entrypoint: GraphLocalIdSchema.optional(),
		reads_variables: z.array(GraphLocalIdSchema).optional(),
		writes_variables: z.array(GraphLocalIdSchema).optional(),
	})
	.strict()
	.optional()
	.default({});

const ShellNodeConfigSchema = z
	.object({
		command: z.string().min(1).optional(),
		shell: z.string().min(1).optional(),
		cwd: z.string().min(1).optional(),
		timeout_ms: z.number().int().positive().optional(),
		reads_variables: z.array(GraphLocalIdSchema).optional(),
		nonzero_exit: z.enum(["fail", "result"]).optional(),
	})
	.strict()
	.optional()
	.default({});

// The explicit end assertion rejects trailing line breaks as well as spaces.
export const TOOL_NODE_TOOL_NAME_PATTERN = "^\\S(?:[\\s\\S]*\\S)?(?![\\s\\S])";

const ToolNodeConfigSchema = z
	.object({
		tool_name: z.string().min(1).regex(
			new RegExp(TOOL_NODE_TOOL_NAME_PATTERN),
			"ToolNode tool_name must be nonempty with no leading or trailing whitespace",
		),
		input_template: z.string().min(1).optional(),
		input: jsonValueSchema.optional(),
	})
	.strict();

const GraphCallNodeConfigSchema = z
	.object({
		graph_preview_id: z.string().min(1),
		reads_variables: z.array(GraphLocalIdSchema).optional(),
		writes_variables: z.array(GraphLocalIdSchema).optional(),
		prepare: z.string().min(1).optional(),
		receive: z.string().min(1).optional(),
		variable_scope: z.enum(["visit", "run"]).optional(),
		publish_outputs: z.boolean().optional(),
	})
	.strict();

export const GraphNodeSchema = z.discriminatedUnion("kind", [
	BaseNodeSchema.extend({
		kind: z.literal("StartNode"),
		config: EmptyConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("EndNode"),
		config: EmptyConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("InputNode"),
		config: InputNodeConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("OutputNode"),
		config: OutputNodeConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("DecisionNode"),
		config: DecisionNodeConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("AINode"),
		config: AINodeConfigSchema,
		teammate_ref: GraphTeammateRefSchema.optional(),
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("TypeScriptNode"),
		config: TypeScriptNodeConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("ShellNode"),
		config: ShellNodeConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("ToolNode"),
		config: ToolNodeConfigSchema,
	}).strict(),
	BaseNodeSchema.extend({
		kind: z.literal("GraphCall"),
		config: GraphCallNodeConfigSchema,
	}).strict(),
]);

const EdgeEndpointSchema: z.ZodType<EdgeEndpoint> = z
	.object({
		graph_node_id: GraphLocalIdSchema,
	})
	.strict();

const EdgeConditionSchema: z.ZodType<EdgeCondition> = z.discriminatedUnion(
	"kind",
	[
		z
			.object({
				kind: z.literal("decision_case"),
				value: z.string().min(1),
			})
			.strict(),
		z
			.object({
				kind: z.literal("boolean"),
				expected: z.literal(true),
			})
			.strict(),
		z
			.object({
				kind: z.literal("default"),
			})
			.strict(),
	],
);

export const GraphEdgeSchema = z.object({
	edge_id: GraphLocalIdSchema,
	kind: z.literal("execution"),
	from: EdgeEndpointSchema,
	to: EdgeEndpointSchema,
	label: z.string().min(1).optional(),
	condition: EdgeConditionSchema.optional(),
	input_name: GraphLocalIdSchema.optional(),
}).strict();

export const DraftGraphSchema = z
	.object({
		contract: GraphContractSchema,
		nodes: z.array(GraphNodeSchema).min(1),
		edges: z.array(GraphEdgeSchema),
	})
	.strict();

export const GraphPayloadSchema = z
	.object({
		contract: GraphContractSchema,
		nodes: z.array(GraphNodeSchema).min(1),
		edges: z.array(GraphEdgeSchema),
		subgraph_calls: z.array(GraphSubgraphCallRecordSchema).optional(),
	})
	.strict();

export const GraphExecutionProfileSchema: z.ZodType<GraphExecutionProfile> = z
	.object({
		rerun: z.enum(["safe", "conditional", "not_recommended", "unknown"]),
		recovery: z.enum(["resume", "restart", "manual", "unknown"]),
		reason: z.string().trim().min(1),
	})
	.strict();

export const GraphRevisionRequesterSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("captain_tool"),
			captain_conversation_id: z.string().min(1),
			captain_turn_id: z.string().min(1),
			tool_invocation_id: z.string().min(1),
		})
		.strict(),
	z
		.object({
			kind: z.literal("web_command"),
			requester_actor_id: z.string().min(1),
			command_id: z.string().min(1),
		})
		.strict(),
]);

const isC0OrDel = (scalar: string): boolean => {
	const point = scalar.codePointAt(0);
	return point !== undefined && (point <= 0x1f || point === 0x7f);
};

export const GraphNameSchema = z
	.string()
	.transform((value) => value.trim())
	.superRefine((value, ctx) => {
		const scalars = [...value];
		if (scalars.length < 1 || scalars.length > 120) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "Graph name must contain 1 to 120 Unicode scalar values",
			});
		}
		if (scalars.some(isC0OrDel)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "Graph name must not contain C0 or DEL control characters",
			});
		}
		if (
			scalars.some((scalar) => {
				const point = scalar.codePointAt(0) ?? 0;
				return point >= 0xd800 && point <= 0xdfff;
			})
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "Graph name must contain only Unicode scalar values",
			});
		}
	});

export const AuthoredGraphRevisionSchema = z
	.object({
		name: GraphNameSchema,
		execution_profile: GraphExecutionProfileSchema,
		draft_graph: DraftGraphSchema,
	})
	.strict();

export const GraphSnapshotDocumentSchema = z
	.object({
		name: z.string().trim().min(1),
		execution_profile: GraphExecutionProfileSchema,
		graph: GraphPayloadSchema,
		authoring: z.object({
			// Validate without inserting defaults: the accepted authored shape is
			// part of the public Preview identity and must survive a restart exactly.
			draft_graph: z.custom<DraftGraph>((value) => DraftGraphSchema.safeParse(value).success),
			requester: GraphRevisionRequesterSchema,
			created_by_actor_id: z.string().min(1),
			created_by_model_call_id: z.string().min(1).optional(),
			parent_snapshot_id: z.string().min(1).optional(),
			restored_from_snapshot_id: z.string().min(1).optional(),
			// The text Captain wrote the revision in (Graph source format); draft_graph is what it compiled to.
			source: z.object({ format: z.string().min(1), text: z.string(), templates: z.record(z.string(), z.object({
				id: z.string().min(1), version: z.string().regex(/^[a-f0-9]{12}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/), source: z.string(),
			}).strict()).optional() }).strict().optional(),
		}).strict().optional(),
	})
	.strict();

export function parseDraftGraphStrict(
	input: unknown,
): StrictParseResult<DraftGraph> {
	const diagnostics = findNonJsonSafeDiagnostics(input);
	if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
		return { ok: false, diagnostics };
	}
	diagnostics.push(...findUnsupportedMetadataFieldDiagnostics(input));

	const parsed = DraftGraphSchema.safeParse(input);
	if (!parsed.success) {
		diagnostics.push(...zodIssuesToDiagnostics(parsed.error.issues));
	}

	if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
		return { ok: false, diagnostics };
	}

	return { ok: true, value: parsed.data as DraftGraph, diagnostics };
}

export function parseGraphPayloadStrict(
	input: unknown,
): StrictParseResult<GraphDefinition> {
	const diagnostics = findNonJsonSafeDiagnostics(input);
	const parsed = GraphPayloadSchema.safeParse(input);
	if (!parsed.success) {
		diagnostics.push(...zodIssuesToDiagnostics(parsed.error.issues));
	}

	if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
		return { ok: false, diagnostics };
	}

	return { ok: true, value: parsed.data as GraphDefinition, diagnostics };
}

export function parseGraphSnapshotDocumentStrict(
	input: unknown,
): StrictParseResult<GraphSnapshotDocument> {
	const diagnostics = findNonJsonSafeDiagnostics(input);
	const parsed = GraphSnapshotDocumentSchema.safeParse(input);
	if (!parsed.success) {
		diagnostics.push(...zodIssuesToDiagnostics(parsed.error.issues));
	}

	if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
		return { ok: false, diagnostics };
	}

	return {
		ok: true,
		value: parsed.data as GraphSnapshotDocument,
		diagnostics,
	};
}

export function zodIssuesToDiagnostics(
	issues: readonly z.ZodIssue[],
): GraphDiagnostic[] {
	return issues.map((issue) => {
		const path = zodIssuePathToGraphPath(issue.path);
		const code =
			issue.code === z.ZodIssueCode.unrecognized_keys
				? "GRAPH_SCHEMA_UNKNOWN_FIELD"
				: "GRAPH_SCHEMA_PARSE_FAILED";

		return graphError(code, path, issue.message, {
			details:
				issue.code === z.ZodIssueCode.unrecognized_keys
					? { keys: issue.keys }
					: { zod_code: issue.code },
		});
	});
}

function findNonJsonSafeDiagnostics(input: unknown): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	walkJsonSafety(input, "$", diagnostics, new Set<object>());
	return diagnostics;
}

function walkJsonSafety(
	value: unknown,
	path: string,
	diagnostics: GraphDiagnostic[],
	seen: Set<object>,
): void {
	if (
		value === undefined ||
		typeof value === "function" ||
		typeof value === "symbol" ||
		typeof value === "bigint"
	) {
		diagnostics.push(
			graphError(
				"GRAPH_SCHEMA_NOT_JSON_SAFE",
				path,
				"DraftGraph must contain only JSON-safe values",
			),
		);
		return;
	}

	if (typeof value === "number" && !Number.isFinite(value)) {
		diagnostics.push(
			graphError(
				"GRAPH_SCHEMA_NOT_JSON_SAFE",
				path,
				"DraftGraph numbers must be finite JSON-safe values",
			),
		);
		return;
	}

	if (value === null || typeof value !== "object") return;

	if (seen.has(value)) {
		diagnostics.push(
			graphError(
				"GRAPH_SCHEMA_NOT_JSON_SAFE",
				path,
				"DraftGraph must not contain cyclic object references",
			),
		);
		return;
	}

	seen.add(value);

	if (Array.isArray(value)) {
		value.forEach((item, index) => {
			walkJsonSafety(item, `${path}[${index}]`, diagnostics, seen);
		});
		seen.delete(value);
		return;
	}

	for (const [key, item] of Object.entries(value)) {
		walkJsonSafety(item, `${path}.${key}`, diagnostics, seen);
	}

	seen.delete(value);
}

function findUnsupportedMetadataFieldDiagnostics(input: unknown): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	walkUnsupportedMetadataFields(input, "$", [], diagnostics, findBehavioralJsonValuePaths(input));
	return diagnostics;
}

type GraphPathSegment = string | number;

function findBehavioralJsonValuePaths(input: unknown): Set<string> {
	const paths = new Set<string>();
	const graph = objectRecord(input);
	if (!graph) return paths;

	const contract = objectRecord(graph.contract);
	if (Array.isArray(contract?.variables)) {
		contract.variables.forEach((value, index) => {
			const variable = objectRecord(value);
			if (variable && Object.hasOwn(variable, "initial")) {
				paths.add(pathKey(["contract", "variables", index, "initial"]));
			}
		});
	}

	if (!Array.isArray(graph.nodes)) return paths;
	graph.nodes.forEach((value, index) => {
		const node = objectRecord(value);
		if (!node) return;
		const nodePath: GraphPathSegment[] = ["nodes", index];
		const incomingContract = objectRecord(node.incoming_contract);
		if (
			incomingContract?.kind === "json" &&
			Object.hasOwn(incomingContract, "schema")
		) {
			paths.add(pathKey([...nodePath, "incoming_contract", "schema"]));
		}

		for (const guardName of ["input_guard", "output_guard"] as const) {
			const guard = objectRecord(node[guardName]);
			if (!guard) continue;
			collectGuardJsonSchemaPaths(
				guard.expression,
				[...nodePath, guardName, "expression"],
				paths,
			);
		}

		const config = objectRecord(node.config);
		if (node.kind === "AINode" && config && Object.hasOwn(config, "data_schema")) {
			paths.add(pathKey([...nodePath, "config", "data_schema"]));
		}
		if (node.kind !== "ToolNode") return;
		if (config && Object.hasOwn(config, "input")) {
			paths.add(pathKey([...nodePath, "config", "input"]));
		}
	});

	return paths;
}

function collectGuardJsonSchemaPaths(
	value: unknown,
	path: GraphPathSegment[],
	paths: Set<string>,
): void {
	const expression = objectRecord(value);
	if (!expression) return;
	if (expression.kind === "check") {
		const checker = objectRecord(expression.checker);
		if (checker?.kind === "json_schema" && Object.hasOwn(checker, "schema")) {
			paths.add(pathKey([...path, "checker", "schema"]));
		}
		return;
	}
	if (expression.kind === "not") {
		collectGuardJsonSchemaPaths(expression.item, [...path, "item"], paths);
		return;
	}
	if (
		(expression.kind === "all" || expression.kind === "any") &&
		Array.isArray(expression.items)
	) {
		expression.items.forEach((item, index) => {
			collectGuardJsonSchemaPaths(item, [...path, "items", index], paths);
		});
	}
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function pathKey(path: readonly GraphPathSegment[]): string {
	return JSON.stringify(path);
}

const UNSUPPORTED_METADATA_FIELD_MESSAGES: Record<string, string> = {
	graph_version_id:
		"DraftGraph and GraphPayload do not contain graph_version_id inside the behavioral payload",
	position:
		"Graph layout coordinates are not part of the behavioral graph payload",
	selected:
		"Visualizer selection state is not part of the behavioral graph payload",
	runtime: "Runtime overlay state is not part of the behavioral graph payload",
	status: "Runtime status is not part of the behavioral graph payload",
	provider: "Provider wire fields are not part of the behavioral graph payload",
	model: "Model provider fields are not part of the behavioral graph payload",
	messages: "Provider/chat messages are not part of the behavioral graph payload",
	tool_calls:
		"Provider tool-call fields are not part of the behavioral graph payload",
};

function walkUnsupportedMetadataFields(
	value: unknown,
	path: string,
	segments: GraphPathSegment[],
	diagnostics: GraphDiagnostic[],
	contentJsonValuePaths: ReadonlySet<string>,
): void {
	if (contentJsonValuePaths.has(pathKey(segments))) return;
	if (value === null || typeof value !== "object") return;

	if (Array.isArray(value)) {
		value.forEach((item, index) => {
			walkUnsupportedMetadataFields(
				item,
				`${path}[${index}]`,
				[...segments, index],
				diagnostics,
				contentJsonValuePaths,
			);
		});
		return;
	}

	for (const [key, item] of Object.entries(value)) {
		const message = UNSUPPORTED_METADATA_FIELD_MESSAGES[key];
		if (message) {
			diagnostics.push(
				graphError("GRAPH_UNSUPPORTED_METADATA_FIELD", `${path}.${key}`, message),
			);
		}

		walkUnsupportedMetadataFields(
			item,
			`${path}.${key}`,
			[...segments, key],
			diagnostics,
			contentJsonValuePaths,
		);
	}
}
