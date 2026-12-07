import { AVAILABLE_ABILITIES_PROMPT } from "../prompts";
import {
	type JsonValue,
	matchesGenericPatternSet,
} from "../core";
import {
	type BuildVisibleAbilitiesInput,
	type PolicyMcpCatalogSnapshot,
	type ModelToolSpec,
	type SkillCandidateSummary,
	type PolicyToolCatalogSnapshot,
	buildModelVisibleAbilities,
} from "../abilityPolicy";
import {
	AGENT_SPAWN_TOOL_SPEC,
	AI_NODE_COMPLETE_TOOL_SPEC,
	AI_NODE_FAIL_TOOL_SPEC,
	isFlowRunVariableToolId,
	narrowAgentSpawnSchemaToKinds,
	type ToolSpec,
	USER_INPUT_REQUEST_TOOL_SPEC,
} from "../tools";
import { projectProviderHostedTools } from "./providerHostedTools";
import { renderHostedToolGuidance } from "./toolDescription";
import {
	type BuildPolicyFilteredAbilityLayerInput,
	type BuildPolicyFilteredAbilityLayerResult,
	type ModelInputItem,
	POLICY_FILTERED_ABILITIES_LAYER_PRIORITY,
} from "./types";

export function buildPolicyFilteredAbilityLayer(
	input: BuildPolicyFilteredAbilityLayerInput,
): BuildPolicyFilteredAbilityLayerResult {
	const projected = projectProviderHostedTools({
		// Flow variable reads exist for the AINode running inside a Flow, and are listed (refused when called) for
		// a Teammate or node agent outside it; Captain and spawned agents never see them.
		tools: input.toolCatalog.specs.filter(
			(spec) => !isFlowRunVariableToolId(spec.id) || flowRunAINodeRequest(input) || (input.listNodeTools === true && input.actorKind !== "captain_agent"),
		),
		model: input.model,
		effectivePolicy: input.effectivePolicy,
	});
	const visible = buildModelVisibleAbilities(
		normalizeAbilityInput({
			...input,
			toolCatalog: { specs: projected.tools },
		}),
	);
	visible.filtered.push(...projected.filtered);
	// Captain gets the full behavioral schema of the introspection tools from its own request builder; every other
	// executor, a Teammate outside a Graph included, gets the short schema.
	if (input.actorKind !== "captain_agent") {
		visible.toolSpecs = visible.toolSpecs.map((spec) =>
			SHORT_SCHEMA_INTROSPECTION_TOOL_IDS.has(spec.id) ? shortIntrospectionSpec(spec) : spec,
		);
	}
	const tools = visible.toolSpecs.map(cloneToolSpec);
	const item: ModelInputItem = {
		kind: "context",
		role_hint: "developer",
		layer: "policy_filtered_abilities",
		...renderAvailableAbilities(visible.toolSpecs, visible.skillCandidates),
		provenance: input.provenance ?? {
			component: "guards",
			policy_id: visible.policyId,
		},
		priority: input.layerPriority ?? POLICY_FILTERED_ABILITIES_LAYER_PRIORITY,
	};

	return {
		visible,
		item,
		tools,
	};
}

function flowRunAINodeRequest(input: BuildPolicyFilteredAbilityLayerInput): boolean {
	return (
		input.nodeKind === "AINode" &&
		input.actorKind !== "captain_agent" &&
		typeof input.flowRunId === "string" &&
		typeof input.nodeRunId === "string" &&
		typeof input.turnId === "string"
	);
}

/** The guidance is the same in every Turn of a conversation: a node narrower than its Teammate says so in its visit line. */
export function renderAvailableAbilities(
 tools: readonly ModelToolSpec[], candidates: readonly SkillCandidateSummary[] = [],
) {
 return AVAILABLE_ABILITIES_PROMPT({
  hostedGuidance: renderHostedToolGuidance(tools),
  skills: [...candidates].sort((a,b) => a.name.localeCompare(b.name)).map((candidate) => ({
   name: candidate.name, summary: oneLine(candidate.summary),
   ...(candidate.match_reason ? { matchReason: oneLine(candidate.match_reason, 80) } : {}),
  })),
 });
}

function normalizeAbilityInput(
	input: BuildVisibleAbilitiesInput,
): BuildVisibleAbilitiesInput {
	return {
		...input,
		toolCatalog: normalizeToolCatalog({
			specs: [
				...input.toolCatalog.specs,
				...normalizedRuntimeToolSpecs(input).filter((spec) =>
					!input.toolCatalog.specs.some((registered) => registered.id === spec.id),
				),
			],
		}),
		mcpCatalog: normalizeMcpCatalog(input.mcpCatalog),
		skillCandidates: normalizeSkillCandidates(input.skillCandidates),
	};
}

function normalizedRuntimeToolSpecs(
	input: BuildVisibleAbilitiesInput,
): ModelToolSpec[] {
	if (input.nodeKind !== "AINode") return [];
	const specs = [
		modelToolSpecFromRuntime(AI_NODE_COMPLETE_TOOL_SPEC),
		modelToolSpecFromRuntime(AI_NODE_FAIL_TOOL_SPEC),
		modelToolSpecFromRuntime(USER_INPUT_REQUEST_TOOL_SPEC),
	];
	const agent = agentSpawnToolSpec(input);
	if (agent) specs.push(agent);
	return specs;
}

function agentSpawnToolSpec(
	input: BuildVisibleAbilitiesInput,
): ModelToolSpec | undefined {
	if (input.agentSpawnCatalog?.enabled !== true) return undefined;
	const allowedKinds = Array.from(
		input.agentSpawnCatalog.allowedAgentKinds ?? ["ordinary", "nimbling"],
	)
		.filter(
			(kind): kind is "ordinary" | "nimbling" =>
				kind === "ordinary" || kind === "nimbling",
		)
		.filter((kind) =>
			matchesGenericPatternSet(input.effectivePolicy.agents.agentKinds, kind),
		);
	if (allowedKinds.length === 0) return undefined;
	const projected = modelToolSpecFromRuntime(AGENT_SPAWN_TOOL_SPEC);
	const spec = {
		...projected,
		input_schema: narrowAgentSpawnSchemaToKinds(
			cloneJsonValue(projected.input_schema),
			allowedKinds,
		),
	};
	return spec;
}

/**
 * The large introspection readers, as an Agent inside the work sees them: the description already lists every
 * view's parameters, so the schema keeps the required fields and view names; the runtime still validates the full input.
 */
const SHORT_SCHEMA_INTROSPECTION_TOOL_IDS = new Set(["tool:introspection.graph", "tool:introspection.flow", "tool:introspection.query"]);

function shortIntrospectionSpec(spec: ModelToolSpec): ModelToolSpec {
	const schema = spec.input_schema;
	if (!isJsonRecord(schema) || !isJsonRecord(schema.properties)) return spec;
	const view = schema.properties.view;
	return {
		...spec,
		input_schema: {
			type: "object",
			...(schema.required === undefined ? {} : { required: cloneJsonValue(schema.required) }),
			...(view === undefined ? {} : { properties: { view } }),
			additionalProperties: true,
		},
	};
}

function modelToolSpecFromRuntime(spec: ToolSpec): ModelToolSpec {
	const { tool_id: id, spec_hash: ignoredSpecHash, ...modelSpec } = spec;
	return { id, ...modelSpec };
}

function cloneJsonValue(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(cloneJsonValue);
	if (isJsonRecord(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, nested]) => [key, cloneJsonValue(nested)]),
		);
	}
	return value;
}

function isJsonRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeToolCatalog(
	catalog: PolicyToolCatalogSnapshot,
): PolicyToolCatalogSnapshot {
	return {
		specs: [...catalog.specs].sort((left, right) =>
			left.id.localeCompare(right.id),
		),
	};
}

function normalizeMcpCatalog(
	catalog: PolicyMcpCatalogSnapshot | undefined,
): PolicyMcpCatalogSnapshot | undefined {
	if (!catalog) return undefined;
	return {
		...catalog,
		tools:
			catalog.tools === undefined
				? undefined
				: [...catalog.tools].sort((left, right) =>
						`${left.server_id}.${left.tool_name}`.localeCompare(
							`${right.server_id}.${right.tool_name}`,
						),
					),
	};
}

function normalizeSkillCandidates(
	candidates: readonly SkillCandidateSummary[] | undefined,
): SkillCandidateSummary[] | undefined {
	if (!candidates) return undefined;
	return [...candidates].sort((left, right) =>
		left.name.localeCompare(right.name),
	);
}

function cloneToolSpec(spec: ModelToolSpec): ModelToolSpec {
	return {
		...spec,
		provider_execution: spec.provider_execution
			? {
					...spec.provider_execution,
					filters: spec.provider_execution.filters
						? {
								...spec.provider_execution.filters,
								allowed_domains: spec.provider_execution.filters.allowed_domains
									? [...spec.provider_execution.filters.allowed_domains]
									: undefined,
							}
						: undefined,
				}
			: undefined,
		source: spec.source ? { ...spec.source } : undefined,
		annotations: spec.annotations ? { ...spec.annotations } : undefined,
	};
}

function oneLine(value: string, maxLength = 240): string {
	const compact = value.replace(/\s+/g, " ").trim();
	if (compact.length <= maxLength) return compact;
	return `${compact.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}
