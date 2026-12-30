import { abilityRefusal, allowedPatterns, refusalWithAdvice, filePathRefusal } from "../core";
import {
	MCP_CATALOG_TOOL_DESCRIPTION,
	SKILL_CANDIDATE_LOAD_TOOL_DESCRIPTION,
} from "../prompts";
import {
	type AgentAbilityPolicy,
	sortedJson,
	type EffectiveAbilityPolicy,
	type FileAbilityPolicy,
	genericPatternMatches,
	parseNormalizedDomainPolicyPattern,
	type JsonValue,
	type McpAbilityPolicy,
	matchesFilePathPatternSet,
	matchesGenericPatternSet,
	type PatternSet,
	type PolicyProfile,
	type ProviderToolExecution,
	type RequestedAbilityPolicy,
	type ShellAbilityPolicy,
	type SkillAbilityPolicy,
	type ToolAbilityPolicy,
	type TypeScriptAbilityPolicy,
	type VariableAbilityPolicy,
	checkEffectiveWebPolicy,
	type WebAbilityPolicy,
	type WebPolicyAction,
} from "../core";
import type { GraphNodeKind } from "../graph";
import { filePathPatternContains, narrowAgentSpawnSchemaToKinds } from "../tools";

export type PolicyDecisionReasonCode =
	| "full_auto_allowed"
	| "explicit_allow"
	| "tool_denied"
	| "tool_unknown"
	| "file_read_denied"
	| "file_write_denied"
	| "file_delete_denied"
	| "shell_disabled"
	| "shell_command_denied"
	| "web_disabled"
	| "web_domain_denied"
	| "mcp_server_denied"
	| "mcp_tool_denied"
	| "mcp_resource_denied"
	| "skill_denied"
	| "agent_spawn_denied"
	| "agent_depth_exceeded"
	| "typescript_binding_denied"
	| "variable_access_denied"
	| "runtime_unavailable";

export type PolicyDecision =
	| {
			allowed: true;
			policyId: string;
			reasonCode: Extract<
				PolicyDecisionReasonCode,
				"full_auto_allowed" | "explicit_allow"
			>;
			evidence?: Record<string, JsonValue>;
	  }
	| {
			allowed: false;
			policyId: string;
			reasonCode: Exclude<
				PolicyDecisionReasonCode,
				"full_auto_allowed" | "explicit_allow"
			>;
			message: string;
			evidence?: Record<string, JsonValue>;
	  };

export type PolicyCheckContext = {
	refusalContext?: string;
	effectivePolicy: EffectiveAbilityPolicy;
	surface:
		| "model_tool_call"
		| "tool_node"
		| "shell_node"
		| "mcp_internal"
		| "skill_load"
		| "agent_spawn"
		| "typescript"
		| "flow_variable";
	flowRunId?: string;
	nodeRunId?: string;
	graphNodeId?: string;
	actorId?: string;
	conversationId?: string;
	turnId?: string;
	modelCallId?: string;
	operationId?: string;
};

export type ResolveNodePolicyInput = {
	projectPolicy?: RequestedAbilityPolicy;
	/** Monotonic outer policies inherited from enclosing GraphCall call sites (outermost -> innermost). */
	inheritedGuardPolicies?: readonly RequestedAbilityPolicy[];
	nodeGuardPolicy?: RequestedAbilityPolicy;
	nodeKind: GraphNodeKind;
	graphNodeId: string;
	flowRunId?: string;
	nodeRunId?: string;
	actorId?: string;
	now: () => string;
};

export type ResolveNodePolicyResult = {
	effectivePolicy: EffectiveAbilityPolicy;
	sourcePolicyIds: string[];
	nodeKindCapsApplied: string[];
	decisions: PolicyDecision[];
};

/**
 * Current-process policy composition for an Actor Turn.  Unlike Graph-node
 * policy resolution, this deliberately has no synthetic GraphNodeKind cap: the
 * caller has already supplied the parent/Graph effective boundary and the
 * Teammate and spawn layers can only narrow it.
 */
export type ResolveActorPolicyInput = {
	parentPolicy: RequestedAbilityPolicy;
	teammatePolicy?: RequestedAbilityPolicy;
	requestedPolicy?: RequestedAbilityPolicy;
	actorId: string;
	turnId: string;
	now: () => string;
};

export type FileAbilityRequest = {
	action: "read" | "write" | "delete";
	path: string;
};

export type ShellAbilityRequest = {
	command: string;
	cwd?: string;
	interactive?: boolean;
};

export type AINodeShellInvocationPolicyRequest = ShellAbilityRequest & {
	timeoutMs?: number;
	maxStdoutBytes?: number;
	maxStderrBytes?: number;
};

export type AgentSpawnPolicyRequest = {
	agentKind: "ordinary" | "nimbling" | "captain";
	requestedDepth?: number;
	requestedFanout?: number;
	requestedParallelChildren?: number;
};

export type TypeScriptBindingRequest = {
	binding: "inputs" | "variables.read" | "variables.write" | "logs";
};

export type VariableAccessRequest = {
	action: "read" | "write";
	variableName: string;
};

export type ModelToolSpec = {
	id: string;
	display_name?: string;
	description: string;
	manual?: string;
	spec_version?: number;
	namespace?: string;
	phase?: "phase1" | "phase2" | "deferred";
	input_schema: JsonValue;
	kind:
		| "builtin"
		| "file"
		| "search"
		| "shell"
		| "framework"
		| "mcp"
		| "skill_loader"
		| "agent"
		| "teammate"
		| "introspection"
		| "web"
		| "image";
	mutating?: boolean;
	provider_execution?: ProviderToolExecution;
	source?: {
		component:
			| "tools"
			| "mcp"
			| "skills"
			| "agents"
			| "framework"
			| "introspection"
			| "config";
		ref?: string;
	};
	annotations?: {
		read_only?: boolean;
		mutating?: boolean;
		requires_captain_actor?: boolean;
		framework_control?: boolean;
		creates_waiting_input?: boolean;
		deferred_completion?: boolean;
		parallel_safe?: boolean;
	};
};

export type PolicyToolCatalogSnapshot = {
	specs: readonly ModelToolSpec[];
};

export type PolicyMcpCatalogSnapshot = {
	tools?: readonly {
		server_id: string;
		tool_name: string;
		description?: string;
		input_schema?: JsonValue;
		enabled?: boolean;
	}[];
	resources?: readonly unknown[];
	resourceTemplates?: readonly unknown[];
};

export type SkillCandidateSummary = {
	name: string;
	summary: string;
	content_hash?: string;
	frontmatter?: JsonValue;
	match_reason?: string;
};

export type AgentSpawnCapabilitySummary = {
	enabled?: boolean;
	allowedAgentKinds?: readonly ("ordinary" | "nimbling" | "captain")[];
};

export type ProviderCapabilitySummary = {
	toolCalling?: boolean;
	disabledToolIds?: readonly string[];
	maxToolCount?: number;
};

export type BuildVisibleAbilitiesInput = {
	effectivePolicy: EffectiveAbilityPolicy;
	nodeKind: GraphNodeKind;
	actorKind?: "captain_agent" | "ordinary_agent" | "teammate" | "nimbling_agent";
	flowRunId?: string;
	nodeRunId?: string;
	graphNodeId?: string;
	actorId?: string;
	conversationId?: string;
	turnId?: string;
	modelCallId?: string;
	providerCapabilities?: ProviderCapabilitySummary;
	toolCatalog: PolicyToolCatalogSnapshot;
	mcpCatalog?: PolicyMcpCatalogSnapshot;
	skillCandidates?: readonly SkillCandidateSummary[];
	agentSpawnCatalog?: AgentSpawnCapabilitySummary;
};

export type ModelVisibleAbilities = {
	toolIds: string[];
	toolSpecs: ModelToolSpec[];
	skillCandidates: SkillCandidateSummary[];
	filtered: {
		abilityId: string;
		reasonCode: string;
		message: string;
	}[];
	policyId: string;
};

/** A replaceable node policy resolver (the policyResolver dependency); resolveNodeAbilityPolicy is the default. */
export type NodeAbilityPolicyResolver = (input: ResolveNodePolicyInput) => ResolveNodePolicyResult;

export function resolveNodeAbilityPolicy(input: ResolveNodePolicyInput): ResolveNodePolicyResult {
	const nodeCaps = nodeKindCapsFor(input.nodeKind);
	const layers = [
		input.projectPolicy ?? createFullAutoAbilityPolicy(),
		...(input.inheritedGuardPolicies ?? []),
		input.nodeGuardPolicy,
		nodeCaps.policy,
	].filter(
		(policy): policy is RequestedAbilityPolicy => policy !== undefined,
	);

	const merged = mergeAbilityPolicies(layers);
	const sourcePolicyIds = layers.map((policy) => policy.id);
	const effectivePolicy: EffectiveAbilityPolicy = {
		...merged,
		id: effectivePolicyId(input, merged, sourcePolicyIds),
		sourcePolicyIds,
		computedAt: input.now(),
		nodeKindCapsApplied: nodeCaps.applied,
	};

	const reasonCode =
		effectivePolicy.profile === "full_auto"
			? "full_auto_allowed"
			: "explicit_allow";
	return {
		effectivePolicy,
		sourcePolicyIds,
		nodeKindCapsApplied: nodeCaps.applied,
		decisions: [
			{
				allowed: true,
				policyId: effectivePolicy.id,
				reasonCode,
				evidence: {
					graph_node_id: input.graphNodeId,
					node_kind: input.nodeKind,
					source_policy_ids: sourcePolicyIds,
					node_kind_caps_applied: nodeCaps.applied,
				},
			},
		],
	};
}

export function resolveForActorTurn(
	input: ResolveActorPolicyInput,
): EffectiveAbilityPolicy {
	const layers = [
		input.parentPolicy,
		input.teammatePolicy,
		input.requestedPolicy,
	].filter((policy): policy is RequestedAbilityPolicy => policy !== undefined);
	const merged = mergeAbilityPolicies(layers);
	const sourcePolicyIds = layers.map((policy) => policy.id);
	return {
		...merged,
		id: effectiveActorPolicyId(input, merged, sourcePolicyIds),
		sourcePolicyIds,
		computedAt: input.now(),
		nodeKindCapsApplied: [],
	};
}

export function checkToolAllowed(
	toolId: string,
	ctx: PolicyCheckContext,
	options: {
		toolTags?: string[];
		mutating?: boolean;
		runtimeAvailable?: boolean;
	} = {},
): PolicyDecision {
	if (options.runtimeAvailable === false) {
		return deny(ctx, "tool_unknown", `Tool ${toolId} is not available`, {
			tool_id: toolId,
		});
	}
	const policy = ctx.effectivePolicy.tools;
	if (!matchesGenericPatternSet(policy.toolIds, toolId)) {
		return deny(ctx, "tool_denied", `Tool ${toolId} is denied by policy`, {
			tool_id: toolId,
		});
	}
	if (options.toolTags) {
		for (const tag of options.toolTags) {
			if (
				!matchesGenericPatternSet(
					policy.toolTags as PatternSet | undefined,
					tag,
				)
			) {
				return deny(
					ctx,
					"tool_denied",
					`Tool tag ${tag} is denied by policy`,
					{ tool_id: toolId, tool_tag: tag },
				);
			}
		}
	}
	if (options.mutating === true && policy.mutating === "deny") {
		return deny(
			ctx,
			"tool_denied",
			`Tool ${toolId} is mutating and mutating tools are denied by policy`,
			{ tool_id: toolId },
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		tool_id: toolId,
	});
}

export function checkFileAllowed(
	request: FileAbilityRequest,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const policy = ctx.effectivePolicy.files[request.action];
	if (matchesFilePathPatternSet(policy, request.path)) {
		return allow(ctx, visibilityReason(ctx.effectivePolicy), {
			path: request.path,
			action: request.action,
		});
	}
	const reasonCode =
		request.action === "read"
			? "file_read_denied"
			: request.action === "write"
				? "file_write_denied"
				: "file_delete_denied";
	return deny(
		ctx,
		reasonCode,
		filePathRefusal(ctx, request.action, request.path),
		{
			path: request.path,
			action: request.action,
		},
	);
}

export function checkShellAllowed(
	request: ShellAbilityRequest,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const policy = ctx.effectivePolicy.shell;
	if (policy.enabled === false) {
		return deny(
			ctx,
			"shell_disabled",
			refusalWithAdvice(ctx, "run Shell commands", "Do this work with other tools, or say Shell is unavailable."),
			{ command: request.command },
		);
	}
	if (request.interactive === true && policy.pty === "deny") {
		return deny(
			ctx,
			"shell_command_denied",
			refusalWithAdvice(ctx, "start an interactive PTY shell", "Use a foreground Shell call without a PTY."),
			{ command: request.command },
		);
	}
	// A call without cwd runs in the project root, so it is the "." a cwd policy names.
	if (
		request.cwd === undefined &&
		!patternSetIsUnrestricted(policy.cwd) &&
		!matchesGenericPatternSet(policy.cwd, ".")
	) {
		return deny(
			ctx,
			"shell_command_denied",
			shellPatternRefusal(ctx, "run Shell in the project root (.) without an explicit cwd", "working directories", policy.cwd, "."),
			{ command: request.command, cwd: null },
		);
	}
	if (request.cwd && !matchesGenericPatternSet(policy.cwd, request.cwd)) {
		return deny(
			ctx,
			"shell_command_denied",
			shellPatternRefusal(ctx, `run Shell in directory ${request.cwd}`, "working directories", policy.cwd, request.cwd),
			{
				command: request.command,
				cwd: request.cwd,
			},
		);
	}
	if (!matchesGenericPatternSet(policy.commands, request.command)) {
		return deny(
			ctx,
			"shell_command_denied",
			shellPatternRefusal(ctx, "run this Shell command", "commands", policy.commands, request.command),
			{ command: request.command },
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		command: request.command,
		cwd: request.cwd ?? null,
	});
}

export function checkShellVisible(ctx: PolicyCheckContext): PolicyDecision {
	const policy = ctx.effectivePolicy.shell;
	if (policy.enabled === false) {
		return deny(
			ctx,
			"shell_disabled",
			"Shell execution is disabled by policy",
		);
	}
	if (!patternSetCanAdmitValue(policy.commands)) {
		return deny(
			ctx,
			"shell_command_denied",
			"Shell command policy does not admit any command",
		);
	}
	if (!patternSetCanAdmitValue(policy.cwd)) {
		return deny(
			ctx,
			"shell_command_denied",
			"Shell cwd policy does not admit any working directory",
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy));
}

export function checkWebVisible(
	action: WebPolicyAction,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const admission = checkEffectiveWebPolicy({
		policy: ctx.effectivePolicy,
		nodeRunId: ctx.nodeRunId,
		refusalContext: ctx.refusalContext,
		action,
	});
	if (!admission.allowed) {
		return deny(ctx, admission.code, admission.message, { action });
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), { action });
}

export function checkAINodeShellInvocationAllowed(
	request: AINodeShellInvocationPolicyRequest,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const shellDecision = checkShellAllowed(request, ctx);
	if (!shellDecision.allowed) return shellDecision;

	const policy = ctx.effectivePolicy.shell;
	const timeoutMax = policy.timeout_ms?.max;
	if (
		timeoutMax !== undefined &&
		request.timeoutMs !== undefined &&
		request.timeoutMs > timeoutMax
	) {
		return deny(
			ctx,
			"shell_command_denied",
			refusalWithAdvice(ctx, `run Shell with timeout_ms ${request.timeoutMs}`, `Use timeout_ms at most ${timeoutMax}.`),
			{
				command: request.command,
				timeout_ms: request.timeoutMs,
				timeout_ms_max: timeoutMax,
			},
		);
	}

	const outputMax = policy.output?.max_bytes;
	const maxStdoutBytes = resolvedShellOutputBytes(
		request.maxStdoutBytes,
		outputMax,
	);
	const maxStderrBytes = resolvedShellOutputBytes(
		request.maxStderrBytes,
		outputMax,
	);
	if (
		outputMax !== undefined &&
		(maxStdoutBytes > outputMax || maxStderrBytes > outputMax)
	) {
		return deny(
			ctx,
			"shell_command_denied",
			refusalWithAdvice(ctx, "run Shell with these output limits", `Set output_limit.max_stdout_bytes and output_limit.max_stderr_bytes to at most ${outputMax}.`),
			{
				command: request.command,
				max_stdout_bytes: maxStdoutBytes,
				max_stderr_bytes: maxStderrBytes,
				output_max_bytes: outputMax,
			},
		);
	}

	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		command: request.command,
		cwd: request.cwd ?? null,
		timeout_ms: request.timeoutMs ?? timeoutMax ?? null,
		max_stdout_bytes: maxStdoutBytes,
		max_stderr_bytes: maxStderrBytes,
	});
}

export function checkMcpToolAllowed(
	serverId: string,
	toolName: string,
	input: JsonValue,
	ctx: PolicyCheckContext,
): PolicyDecision {
	if (!matchesGenericPatternSet(ctx.effectivePolicy.mcp.servers, serverId)) {
		return deny(
			ctx,
			"mcp_server_denied",
			abilityRefusal(ctx, `use MCP server ${serverId}`, "MCP servers", ctx.effectivePolicy.mcp.servers, false, ctx.effectivePolicy.mcp.servers?.deny?.filter(pattern => genericPatternMatches(pattern, serverId))),
			{ server_id: serverId },
		);
	}
	const toolKey = `mcp:${serverId}.${toolName}`;
	if (
		!mcpToolMatchesPolicy(ctx.effectivePolicy.mcp.tools, serverId, toolName)
	) {
		return deny(
			ctx,
			"mcp_tool_denied",
			abilityRefusal(ctx, `use MCP tool ${toolKey}`, "MCP tools", ctx.effectivePolicy.mcp.tools, false, ctx.effectivePolicy.mcp.tools?.deny?.filter(pattern => genericPatternMatches(pattern, toolKey))),
			{ server_id: serverId, tool_name: toolName, tool_id: toolKey },
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		server_id: serverId,
		tool_name: toolName,
		input,
	});
}

export function checkMcpResourceAllowed(
	serverId: string,
	resourceRef: string,
	ctx: PolicyCheckContext,
): PolicyDecision {
	if (!matchesGenericPatternSet(ctx.effectivePolicy.mcp.servers, serverId)) {
		return deny(
			ctx,
			"mcp_server_denied",
			abilityRefusal(ctx, `use MCP server ${serverId}`, "MCP servers", ctx.effectivePolicy.mcp.servers, false, ctx.effectivePolicy.mcp.servers?.deny?.filter(pattern => genericPatternMatches(pattern, serverId))),
			{ server_id: serverId },
		);
	}
	if (
		!matchesGenericPatternSet(ctx.effectivePolicy.mcp.resources, resourceRef)
	) {
		return deny(
			ctx,
			"mcp_resource_denied",
			abilityRefusal(ctx, `use MCP resource ${resourceRef}`, "MCP resources", ctx.effectivePolicy.mcp.resources, false, ctx.effectivePolicy.mcp.resources?.deny?.filter(pattern => genericPatternMatches(pattern, resourceRef))),
			{
				server_id: serverId,
				resource_ref: resourceRef,
			},
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		server_id: serverId,
		resource_ref: resourceRef,
	});
}

export function checkSkillLoadAllowed(
	skillName: string,
	ctx: PolicyCheckContext,
): PolicyDecision {
	if (
		ctx.effectivePolicy.skills.load === "deny" ||
		!matchesGenericPatternSet(
			ctx.effectivePolicy.skills.skillNames,
			skillName,
		)
	) {
		return deny(
			ctx,
			"skill_denied",
			abilityRefusal(ctx, `use skill ${skillName}`, "skills", ctx.effectivePolicy.skills.skillNames, ctx.effectivePolicy.skills.load === "deny", ctx.effectivePolicy.skills.load === "deny" ? [] : ctx.effectivePolicy.skills.skillNames?.deny?.filter(pattern => genericPatternMatches(pattern, skillName))),
			{ skill_name: skillName },
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		skill_name: skillName,
	});
}

export function checkSkillResourceAllowed(
	skillName: string,
	resourceRef: string,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const skillDecision = checkSkillLoadAllowed(skillName, ctx);
	if (!skillDecision.allowed) return skillDecision;
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		skill_name: skillName,
		resource_ref: resourceRef,
	});
}

export function checkAgentSpawnAllowed(
	input: AgentSpawnPolicyRequest,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const policy = ctx.effectivePolicy.agents;
	if (
		policy.spawn === "deny" ||
		!matchesGenericPatternSet(policy.agentKinds, input.agentKind)
	) {
		return deny(
			ctx,
			"agent_spawn_denied",
			`Agent spawn ${input.agentKind} is denied by policy`,
			{
				agent_kind: input.agentKind,
			},
		);
	}
	if (
		input.requestedDepth !== undefined &&
		policy.maxDepth !== undefined &&
		input.requestedDepth > policy.maxDepth
	) {
		return deny(
			ctx,
			"agent_depth_exceeded",
			`Agent spawn depth ${input.requestedDepth} exceeds policy limit ${policy.maxDepth}`,
			{
				requested_depth: input.requestedDepth,
				max_depth: policy.maxDepth,
			},
		);
	}
	if (
		input.requestedFanout !== undefined &&
		policy.maxFanout !== undefined &&
		input.requestedFanout > policy.maxFanout
	) {
		return deny(
			ctx,
			"agent_spawn_denied",
			`Agent spawn fanout ${input.requestedFanout} exceeds policy limit ${policy.maxFanout}`,
			{
				requested_fanout: input.requestedFanout,
				max_fanout: policy.maxFanout,
			},
		);
	}
	if (
		input.requestedParallelChildren !== undefined &&
		policy.maxParallelChildren !== undefined &&
		input.requestedParallelChildren > policy.maxParallelChildren
	) {
		return deny(
			ctx,
			"agent_spawn_denied",
			`Parallel child agent count ${input.requestedParallelChildren} exceeds policy limit ${policy.maxParallelChildren}`,
			{
				requested_parallel_children: input.requestedParallelChildren,
				max_parallel_children: policy.maxParallelChildren,
			},
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		agent_kind: input.agentKind,
	});
}

export function checkTypeScriptBindingAllowed(
	request: TypeScriptBindingRequest,
	ctx: PolicyCheckContext,
): PolicyDecision {
	if (ctx.effectivePolicy.typescript.execute === "deny") {
		return deny(
			ctx,
			"typescript_binding_denied",
			"TypeScript execution is denied by policy",
			{ binding: request.binding },
		);
	}
	if (
		!matchesGenericPatternSet(
			ctx.effectivePolicy.typescript.bindings,
			request.binding,
		)
	) {
		return deny(
			ctx,
			"typescript_binding_denied",
			`TypeScript binding ${request.binding} is denied by policy`,
			{
				binding: request.binding,
			},
		);
	}
	return allow(ctx, visibilityReason(ctx.effectivePolicy), {
		binding: request.binding,
	});
}

export function checkVariableAccessAllowed(
	request: VariableAccessRequest,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const policy =
		request.action === "read"
			? ctx.effectivePolicy.variables.read
			: ctx.effectivePolicy.variables.write;
	if (matchesGenericPatternSet(policy, request.variableName)) {
		return allow(ctx, visibilityReason(ctx.effectivePolicy), {
			action: request.action,
			variable_name: request.variableName,
		});
	}
	return deny(
		ctx,
		"variable_access_denied",
		`Graph Variable ${request.action} is denied for ${request.variableName}`,
		{
			action: request.action,
			variable_name: request.variableName,
		},
	);
}

/**
 * agent.spawn offers only the kinds the policy allows. Limited to Nimblings (as
 * a Graph AINode in a parallel branch usually is), the target is only a new
 * Agent; limited to the "ordinary" Guard category, which covers Teammates and
 * existing non-Nimbling Agents, only those targets remain.
 */
function withAllowedAgentKinds(spec: ModelToolSpec, policy: EffectiveAbilityPolicy): ModelToolSpec {
	const allowed = (["ordinary", "nimbling"] as const).filter((kind) => matchesGenericPatternSet(policy.agents.agentKinds, kind));
	const schema = narrowAgentSpawnSchemaToKinds(spec.input_schema, allowed);
	return schema === spec.input_schema ? spec : { ...spec, input_schema: schema };
}

export function buildModelVisibleAbilities(
	input: BuildVisibleAbilitiesInput,
): ModelVisibleAbilities {
	const ctx: PolicyCheckContext = {
		effectivePolicy: input.effectivePolicy,
		surface: "model_tool_call",
		flowRunId: input.flowRunId,
		nodeRunId: input.nodeRunId,
		graphNodeId: input.graphNodeId,
		actorId: input.actorId,
		conversationId: input.conversationId,
		turnId: input.turnId,
		modelCallId: input.modelCallId,
	};
	const candidates = [
		...input.toolCatalog.specs,
		...mcpToolSpecs(input.mcpCatalog),
	];
	const filtered: ModelVisibleAbilities["filtered"] = [];
	const visibleSpecs: ModelToolSpec[] = [];
	const visibleSkillCandidates = filterSkillCandidates(
		input,
		ctx,
		filtered,
	);

	const skillLoadTool = skillLoadToolSpec(visibleSkillCandidates);
	if (skillLoadTool && !candidates.some((spec) => spec.id === skillLoadTool.id)) {
		candidates.push(skillLoadTool);
	}

	for (const spec of candidates) {
		if (
			input.nodeKind === "AINode" &&
			input.actorKind !== "captain_agent" &&
			spec.id.startsWith("tool:graph.")
		) {
			filtered.push({
				abilityId: spec.id,
				reasonCode: "ai_node_graph_namespace_denied",
				message: "AINode requests never expose Graph authoring tools.",
			});
			continue;
		}
		const decision = evaluateSpecVisibility(spec, input, ctx);
		if (decision.allowed) {
			visibleSpecs.push(spec.kind === "agent" ? withAllowedAgentKinds(spec, input.effectivePolicy) : spec);
			continue;
		}
		filtered.push({
			abilityId: spec.id,
			reasonCode: decision.reasonCode,
			message: decision.message,
		});
	}

	const sortedSpecs = visibleSpecs.sort((left, right) =>
		left.id.localeCompare(right.id),
	);
	const maxToolCount = input.providerCapabilities?.maxToolCount;
	const finalSpecs =
		maxToolCount === undefined
			? sortedSpecs
			: sortedSpecs.slice(0, maxToolCount);
	if (maxToolCount !== undefined && sortedSpecs.length > maxToolCount) {
		for (const spec of sortedSpecs.slice(maxToolCount)) {
			filtered.push({
				abilityId: spec.id,
				reasonCode: "provider_tool_limit",
				message: `Provider tool count limit ${maxToolCount} filtered ${spec.id}.`,
			});
		}
	}

	return {
		toolIds: finalSpecs.map((spec) => spec.id),
		toolSpecs: finalSpecs,
		skillCandidates: visibleSkillCandidates,
		filtered,
		policyId: input.effectivePolicy.id,
	};
}

function filterSkillCandidates(
	input: BuildVisibleAbilitiesInput,
	ctx: PolicyCheckContext,
	filtered: ModelVisibleAbilities["filtered"],
): SkillCandidateSummary[] {
	const candidates = input.skillCandidates ?? [];
	const visible: SkillCandidateSummary[] = [];
	for (const candidate of candidates) {
		const decision = checkSkillLoadAllowed(candidate.name, {
			...ctx,
			surface: "skill_load",
		});
		if (decision.allowed) {
			visible.push(candidate);
		} else {
			filtered.push({
				abilityId: `skill:${candidate.name}`,
				reasonCode: decision.reasonCode,
				message: decision.message,
			});
		}
	}
	return visible;
}

function evaluateSpecVisibility(
	spec: ModelToolSpec,
	input: BuildVisibleAbilitiesInput,
	ctx: PolicyCheckContext,
): PolicyDecision {
	const nodeDecision = nodeKindCanExposeTool(
		spec,
		input.nodeKind,
		input.actorKind,
	);
	if (!nodeDecision.allowed) {
		return deny(ctx, nodeDecision.reasonCode, nodeDecision.message, {
			tool_id: spec.id,
			node_kind: input.nodeKind,
		});
	}

	const providerDecision = providerCanExpose(
		spec,
		input.providerCapabilities,
	);
	if (!providerDecision.allowed) {
		return deny(ctx, providerDecision.reasonCode, providerDecision.message, {
			tool_id: spec.id,
		});
	}

	if (spec.kind === "mcp") {
		const mcp = parseMcpToolId(spec.id);
		if (!mcp)
			return deny(
				ctx,
				"mcp_tool_denied",
				`MCP tool id ${spec.id} is not normalized.`,
				{ tool_id: spec.id },
			);
		const mcpDecision = checkMcpToolAllowed(
			mcp.serverId,
			mcp.toolName,
			{},
			{
				...ctx,
				surface: "mcp_internal",
			},
		);
		if (!mcpDecision.allowed) return mcpDecision;
	}

	if (spec.kind === "skill_loader") {
		const hasVisibleSkill =
			input.skillCandidates?.some(
				(candidate) =>
					checkSkillLoadAllowed(candidate.name, {
						...ctx,
						surface: "skill_load",
					}).allowed,
			) ?? false;
		if (!hasVisibleSkill) {
			return deny(
				ctx,
				"skill_denied",
				"No skill candidates are visible under the current policy.",
				{ tool_id: spec.id },
			);
		}
	}

	if (spec.kind === "agent") {
		if (input.actorKind === "nimbling_agent") {
			return deny(
				ctx,
				"agent_spawn_denied",
				"Nimbling agents cannot expose tool:agent.spawn.",
				{ tool_id: spec.id },
			);
		}
		// Visible when the policy allows spawning any kind; a policy that allows only
		// Nimblings still lists the tool, with Nimbling as its only kind.
		const decision = checkAgentSpawnAllowed(
			{ agentKind: "ordinary", requestedDepth: 1 },
			{
				...ctx,
				surface: "agent_spawn",
			},
		);
		if (
			!decision.allowed &&
			!checkAgentSpawnAllowed(
				{ agentKind: "nimbling", requestedDepth: 1 },
				{ ...ctx, surface: "agent_spawn" },
			).allowed
		)
			return decision;
	}

	if (spec.kind === "shell") {
		const decision = checkShellVisible(ctx);
		if (!decision.allowed) return decision;
	}

	if (spec.kind === "web") {
		const action = webActionForToolId(spec.id);
		if (!action) {
			return deny(
				ctx,
				"runtime_unavailable",
				`Web tool id ${spec.id} is not a supported Web action.`,
				{ tool_id: spec.id },
			);
		}
		const decision = checkWebVisible(action, ctx);
		if (!decision.allowed) return decision;
	}

	return checkToolAllowed(spec.id, ctx, {
		toolTags: toolTagsForSpec(spec),
		mutating: spec.mutating ?? spec.annotations?.mutating ?? false,
	});
}

export function createFullAutoAbilityPolicy(
	input: { id?: string; sourceRef?: string } = {},
): RequestedAbilityPolicy {
	return {
		id: input.id ?? "policy_full_auto_default",
		profile: "full_auto",
		source: {
			kind: "project_config",
			ref: input.sourceRef ?? "default_full_auto",
		},
		tools: {
			toolIds: { allow: "*" },
			toolTags: { allow: "*" },
			mutating: "allow",
		},
		files: {
			read: { allow: "*" },
			write: { allow: "*" },
			delete: { allow: "*" },
		},
		shell: {
			enabled: true,
			cwd: { allow: "*" },
			commands: { allow: "*" },
			pty: "deny",
		},
		web: {
			search: "allow",
			fetch: "allow",
			domains: { allow: "*" },
		},
		mcp: {
			servers: { allow: "*" },
			tools: { allow: "*" },
			resources: { allow: "*" },
		},
		skills: {
			skillNames: { allow: "*" },
			load: "allow",
		},
		agents: {
			spawn: "allow",
			agentKinds: { allow: "*" },
			maxDepth: 8,
			maxFanout: 16,
			maxParallelChildren: 8,
		},
		typescript: {
			execute: "allow",
			bindings: { allow: "*" },
		},
		variables: {
			read: { allow: "*" },
			write: { allow: "*" },
		},
	};
}

function mergeAbilityPolicies(
	layers: RequestedAbilityPolicy[],
): EffectiveAbilityPolicy {
	const base = createFullAutoAbilityPolicy();
	let profile: PolicyProfile = "full_auto";
	let tools = { ...base.tools } as ToolAbilityPolicy;
	let files = { ...base.files } as FileAbilityPolicy;
	let shell = { ...base.shell } as ShellAbilityPolicy;
	let web = { ...base.web } as WebAbilityPolicy;
	let mcp = { ...base.mcp } as McpAbilityPolicy;
	let skills = { ...base.skills } as SkillAbilityPolicy;
	let agents = { ...base.agents } as AgentAbilityPolicy;
	let typescript = { ...base.typescript } as TypeScriptAbilityPolicy;
	let variables = { ...base.variables } as VariableAbilityPolicy;

	for (const layer of layers) {
		if (
			(layer.profile ?? "custom") === "custom" &&
			layer.source?.kind !== "node_kind_cap"
		)
			profile = "custom";
		tools = mergeTools(tools, layer.tools);
		files = mergeFiles(files, layer.files);
		shell = mergeShell(shell, layer.shell);
		web = mergeWeb(web, layer.web);
		mcp = mergeMcp(mcp, layer.mcp);
		skills = mergeSkills(skills, layer.skills);
		agents = mergeAgents(agents, layer.agents);
		typescript = mergeTypeScript(typescript, layer.typescript);
		variables = mergeVariables(variables, layer.variables);
	}

	return {
		id: base.id,
		profile,
		sourcePolicyIds: [],
		computedAt: "",
		nodeKindCapsApplied: [],
		tools,
		files,
		shell,
		web,
		mcp,
		skills,
		agents,
		typescript,
		variables,
	};
}

function mergeTools(
	base: ToolAbilityPolicy,
	layer?: ToolAbilityPolicy,
): ToolAbilityPolicy {
	if (!layer) return base;
	return {
		toolIds: mergePatternSet(base.toolIds, layer.toolIds),
		toolTags: mergePatternSet(base.toolTags, layer.toolTags),
		mutating: mergeSwitch(base.mutating, layer.mutating),
	};
}

function mergeFiles(
	base: FileAbilityPolicy,
	layer?: FileAbilityPolicy,
): FileAbilityPolicy {
	if (!layer) return base;
	return {
		read: mergeFilePatternSet(base.read, layer.read),
		write: mergeFilePatternSet(base.write, layer.write),
		delete: mergeFilePatternSet(base.delete, layer.delete),
	};
}

/**
 * File patterns narrow by what they match, not by spelling: an AINode allowed `gallery/**` that spawns a child
 * asking for `gallery/index.html` gives the child that one file. A pattern is kept when the other side has a pattern
 * containing it, so the result never reaches a path that either side does not allow.
 */
function mergeFilePatternSet<T extends string>(
	base?: PatternSet<T>,
	layer?: PatternSet<T>,
): PatternSet<T> | undefined {
	if (!layer) return base;
	const allow = (() => {
		if (layer.allow === undefined) return base?.allow;
		if (base?.allow === undefined || base.allow === "*") return layer.allow;
		if (layer.allow === "*") return base.allow;
		const baseAllow = base.allow;
		const layerAllow = layer.allow;
		const kept = baseAllow.filter((item) => layerAllow.some((candidate) => candidate === item || filePathPatternContains(candidate, item)));
		for (const item of layerAllow) {
			if (!kept.includes(item) && baseAllow.some((candidate) => candidate === item || filePathPatternContains(candidate, item))) kept.push(item);
		}
		return kept;
	})();
	return { allow, deny: unionValues(base?.deny, layer.deny) };
}

function mergeShell(
	base: ShellAbilityPolicy,
	layer?: ShellAbilityPolicy,
): ShellAbilityPolicy {
	if (!layer) return base;
	return {
		enabled: layer.enabled === false ? false : base.enabled,
		cwd: mergePatternSet(base.cwd, layer.cwd),
		commands: mergePatternSet(base.commands, layer.commands),
		timeout_ms: mergeMinObject(base.timeout_ms, layer.timeout_ms, "max"),
		output: mergeMinObject(base.output, layer.output, "max_bytes"),
		pty:
			base.pty === "deny" || layer.pty === "deny"
				? "deny"
				: (layer.pty ?? base.pty),
	};
}

function mergeWeb(
	base: WebAbilityPolicy,
	layer?: WebAbilityPolicy,
): WebAbilityPolicy {
	if (!layer) return base;
	return {
		search: mergeSwitch(base.search, layer.search),
		fetch: mergeSwitch(base.fetch, layer.fetch),
		domains: mergeDomainPatternSet(base.domains, layer.domains),
	};
}

function mergeMcp(
	base: McpAbilityPolicy,
	layer?: McpAbilityPolicy,
): McpAbilityPolicy {
	if (!layer) return base;
	return {
		servers: mergePatternSet(base.servers, layer.servers),
		tools: mergePatternSet(base.tools, layer.tools),
		resources: mergePatternSet(base.resources, layer.resources),
	};
}

function mergeSkills(
	base: SkillAbilityPolicy,
	layer?: SkillAbilityPolicy,
): SkillAbilityPolicy {
	if (!layer) return base;
	return {
		skillNames: mergePatternSet(base.skillNames, layer.skillNames),
		load: mergeSwitch(base.load, layer.load),
	};
}

function mergeAgents(
	base: AgentAbilityPolicy,
	layer?: AgentAbilityPolicy,
): AgentAbilityPolicy {
	if (!layer) return base;
	return {
		spawn: mergeSwitch(base.spawn, layer.spawn),
		agentKinds: mergePatternSet(base.agentKinds, layer.agentKinds),
		maxDepth: minDefined(base.maxDepth, layer.maxDepth),
		maxFanout: minDefined(base.maxFanout, layer.maxFanout),
		maxParallelChildren: minDefined(
			base.maxParallelChildren,
			layer.maxParallelChildren,
		),
	};
}

function mergeTypeScript(
	base: TypeScriptAbilityPolicy,
	layer?: TypeScriptAbilityPolicy,
): TypeScriptAbilityPolicy {
	if (!layer) return base;
	return {
		execute: mergeSwitch(base.execute, layer.execute),
		bindings: mergePatternSet(base.bindings, layer.bindings),
		maxTimeoutMs: minDefined(base.maxTimeoutMs, layer.maxTimeoutMs),
	};
}

function mergeVariables(
	base: VariableAbilityPolicy,
	layer?: VariableAbilityPolicy,
): VariableAbilityPolicy {
	if (!layer) return base;
	return {
		read: mergePatternSet(base.read, layer.read),
		write: mergePatternSet(base.write, layer.write),
	};
}

function mergePatternSet<T extends string>(
	base?: PatternSet<T>,
	layer?: PatternSet<T>,
): PatternSet<T> | undefined {
	if (!layer) return base;
	return {
		allow: intersectAllow(base?.allow, layer.allow),
		deny: unionValues(base?.deny, layer.deny),
	};
}

/**
 * Web domains use their own label-aware matcher, which rejects patterns the
 * generic one accepts (`*example.com`); containment by generic behavior
 * would widen them. Their allow lists keep intersecting by exact spelling.
 * The domain matcher refuses a whole allow list holding a pattern it cannot
 * parse, so such a pattern on either side is carried into the result as is
 * (the parent's first, else the child's) and the merged list stays refused.
 */
function mergeDomainPatternSet<T extends string>(
	base?: PatternSet<T>,
	layer?: PatternSet<T>,
): PatternSet<T> | undefined {
	if (!layer) return base;
	const allow = intersectAllowBySpelling(base?.allow, layer.allow);
	const malformed = [base?.allow, layer.allow]
		.flatMap((side) => (Array.isArray(side) ? side : []))
		.find((pattern) => !parseNormalizedDomainPolicyPattern(pattern));
	return {
		allow:
			malformed !== undefined &&
			Array.isArray(allow) &&
			allow.every((pattern) => parseNormalizedDomainPolicyPattern(pattern))
				? [...allow, malformed]
				: allow,
		deny: unionValues(base?.deny, layer.deny),
	};
}

function intersectAllowBySpelling<T extends string>(
	base?: "*" | readonly T[],
	layer?: "*" | readonly T[],
): "*" | readonly T[] | undefined {
	if (layer === undefined) return base;
	if (base === undefined || base === "*") return layer;
	if (layer === "*") return base;
	return base.filter((item) => layer.some((candidate) => candidate === item));
}

/**
 * Allow lists narrow by what they match, not by spelling: a parent allowing
 * `mcp:github.*` and a child asking for `mcp:github.search` leave the child
 * that one tool. A pattern is kept when a pattern on the other side contains
 * it, so the result never matches a value either side does not allow. Two
 * patterns that overlap without either containing the other (a prefix and a
 * suffix) cannot be written as one pattern and are dropped, which is stricter.
 */
function intersectAllow<T extends string>(
	base?: "*" | readonly T[],
	layer?: "*" | readonly T[],
): "*" | readonly T[] | undefined {
	if (layer === undefined) return base;
	if (base === undefined || base === "*") return layer;
	if (layer === "*") return base;
	const kept = base.filter((item) => layer.some((candidate) => genericPatternContains(candidate, item)));
	for (const item of layer) {
		if (!kept.includes(item) && base.some((candidate) => genericPatternContains(candidate, item))) kept.push(item);
	}
	return kept;
}

type GenericPatternShape =
	| { kind: "all" }
	| { kind: "exact"; value: string }
	| { kind: "prefix"; value: string }
	| { kind: "suffix"; value: string }
	| { kind: "other" };

/** The shapes genericPatternMatches gives a pattern; "other" has more than one "*" or one in the middle. */
function genericPatternShape(pattern: string): GenericPatternShape {
	if (pattern === "*") return { kind: "all" };
	const stars = pattern.split("*").length - 1;
	if (stars === 0) return { kind: "exact", value: pattern };
	if (stars === 1 && pattern.endsWith("*")) return { kind: "prefix", value: pattern.slice(0, -1) };
	if (stars === 1 && pattern.startsWith("*")) return { kind: "suffix", value: pattern.slice(1) };
	return { kind: "other" };
}

/** Whether every value genericPatternMatches lets `inner` match is also matched by `outer`. */
function genericPatternContains(outer: string, inner: string): boolean {
	if (outer === inner) return true;
	const o = genericPatternShape(outer);
	const i = genericPatternShape(inner);
	if (o.kind === "all") return true;
	if (o.kind === "other" || i.kind === "other" || i.kind === "all") return false;
	if (i.kind === "exact") return genericPatternMatches(outer, i.value);
	if (i.kind === "prefix") return o.kind === "prefix" && i.value.startsWith(o.value);
	return o.kind === "suffix" && i.value.endsWith(o.value);
}

function unionValues<T extends string>(
	base?: readonly T[],
	layer?: readonly T[],
): readonly T[] | undefined {
	if (!base && !layer) return undefined;
	return Array.from(new Set([...(base ?? []), ...(layer ?? [])])).sort();
}

function mergeSwitch(
	base?: "allow" | "deny",
	layer?: "allow" | "deny",
): "allow" | "deny" | undefined {
	if (base === "deny" || layer === "deny") return "deny";
	return layer ?? base;
}

function mergeMinObject<T extends string>(
	base: Partial<Record<T, number>> | undefined,
	layer: Partial<Record<T, number>> | undefined,
	key: T,
): Partial<Record<T, number>> | undefined {
	const value = minDefined(base?.[key], layer?.[key]);
	return value === undefined
		? undefined
		: ({ [key]: value } as Partial<Record<T, number>>);
}

function minDefined(base?: number, layer?: number): number | undefined {
	if (base === undefined) return layer;
	if (layer === undefined) return base;
	return Math.min(base, layer);
}

function resolvedShellOutputBytes(
	explicitBytes: number | undefined,
	policyMaxBytes: number | undefined,
): number {
	if (explicitBytes !== undefined) return explicitBytes;
	const defaultBytes = 64 * 1024;
	return Math.min(defaultBytes, policyMaxBytes ?? defaultBytes);
}

function nodeKindCapsFor(nodeKind: GraphNodeKind): {
	policy: RequestedAbilityPolicy;
	applied: string[];
} {
	const applied: string[] = [];
	const policy: RequestedAbilityPolicy = {
		id: `policy_node_kind_cap_${nodeKind}`,
		profile: "custom",
		source: { kind: "node_kind_cap", ref: nodeKind },
	};

	if (nodeKind !== "TypeScriptNode") {
		policy.typescript = { bindings: { deny: ["variables.write"] } };
		policy.variables = { write: { deny: ["*"] } };
		applied.push("variables.write:TypeScriptNode-only");
	}

	if (
		nodeKind === "StartNode" ||
		nodeKind === "EndNode" ||
		nodeKind === "InputNode" ||
		nodeKind === "OutputNode"
	) {
		policy.agents = { spawn: "deny" };
		applied.push("agent.spawn:block-only");
	}

	return { policy, applied };
}

function mcpToolSpecs(
	catalog: PolicyMcpCatalogSnapshot | undefined,
): ModelToolSpec[] {
	return (catalog?.tools ?? [])
		.filter((tool) => tool.enabled !== false)
		.map((tool) => ({
			id: `mcp:${tool.server_id}.${tool.tool_name}`,
			display_name: `${tool.server_id}.${tool.tool_name}`,
			description:
				tool.description ?? MCP_CATALOG_TOOL_DESCRIPTION(tool.server_id, tool.tool_name),
			input_schema: tool.input_schema ?? {
				type: "object",
				additionalProperties: true,
			},
			kind: "mcp" as const,
			source: {
				component: "mcp" as const,
				ref: `${tool.server_id}.${tool.tool_name}`,
			},
			annotations: { mutating: false },
		}));
}

function skillLoadToolSpec(
	candidates: readonly SkillCandidateSummary[],
): ModelToolSpec | null {
	if (candidates.length === 0) return null;
	return {
		id: "tool:skill.load",
		display_name: "Load Skill",
		description: SKILL_CANDIDATE_LOAD_TOOL_DESCRIPTION,
		input_schema: {
			type: "object",
			required: ["name"],
			properties: {
				name: {
					type: "string",
					enum: candidates.map((candidate) => candidate.name),
				},
			},
			additionalProperties: false,
		},
		kind: "skill_loader",
		source: { component: "skills", ref: "skill.load" },
		annotations: { mutating: false },
	};
}

function providerCanExpose(
	spec: ModelToolSpec,
	providerCapabilities: ProviderCapabilitySummary | undefined,
):
	| { allowed: true }
	| { allowed: false; reasonCode: "runtime_unavailable"; message: string } {
	if (providerCapabilities?.toolCalling === false) {
		return {
			allowed: false,
			reasonCode: "runtime_unavailable",
			message: "Provider does not support tool calling for this ModelCall.",
		};
	}
	if (providerCapabilities?.disabledToolIds?.includes(spec.id)) {
		return {
			allowed: false,
			reasonCode: "runtime_unavailable",
			message: `Provider disabled tool ${spec.id}.`,
		};
	}
	return { allowed: true };
}

function nodeKindCanExposeTool(
	spec: ModelToolSpec,
	nodeKind: GraphNodeKind,
	actorKind: BuildVisibleAbilitiesInput["actorKind"],
):
	| { allowed: true }
	| { allowed: false; reasonCode: "runtime_unavailable"; message: string } {
	if (nodeKind !== "AINode") {
		return {
			allowed: false,
			reasonCode: "runtime_unavailable",
			message: `${nodeKind} does not build a model-visible tool set.`,
		};
	}
	if (spec.id === "tool:restart.resolve" && actorKind !== "captain_agent" && actorKind !== "teammate")
        return {allowed:false,reasonCode:"runtime_unavailable",message:"restart.resolve is available only to Captain and Teammates."};
	if (spec.annotations?.requires_captain_actor && actorKind !== "captain_agent") {
		return {
			allowed: false,
			reasonCode: "runtime_unavailable",
			message: `${spec.id} requires the Captain Agent actor.`,
		};
	}
	return { allowed: true };
}

function toolTagsForSpec(spec: ModelToolSpec): string[] {
	if (spec.kind === "file") return ["file"];
	if (spec.kind === "search") return ["search"];
	if (spec.kind === "shell") return ["shell"];
	if (spec.kind === "mcp") return ["mcp"];
	if (spec.kind === "skill_loader") return ["skill"];
	if (spec.kind === "agent") return ["agent"];
	if (spec.kind === "introspection") return ["introspection"];
	if (spec.id === "tool:user.input_request") return ["user_input"];
	if (spec.kind === "web") return ["web"];
	if (spec.kind === "image") return ["image"];
	return [];
}

function webActionForToolId(toolId: string): WebPolicyAction | undefined {
	if (toolId === "tool:web.search") return "search";
	if (toolId === "tool:web.fetch") return "fetch";
	return undefined;
}

function parseMcpToolId(
	toolId: string,
): { serverId: string; toolName: string } | null {
	const match = /^mcp:([^.\s]+)\.(.+)$/.exec(toolId);
	if (!match) return null;
	return { serverId: match[1], toolName: match[2] };
}

function effectivePolicyId(
	input: ResolveNodePolicyInput,
	policy: EffectiveAbilityPolicy,
	sourcePolicyIds: string[],
): string {
	const summary = sortedJson({
		graph_node_id: input.graphNodeId,
		node_run_id: input.nodeRunId ?? null,
		source_policy_ids: sourcePolicyIds,
		policy: {
			profile: policy.profile,
			tools: policy.tools,
			files: policy.files,
			shell: policy.shell,
			web: policy.web,
			mcp: policy.mcp,
			skills: policy.skills,
			agents: policy.agents,
			typescript: policy.typescript,
			variables: policy.variables,
		},
	});
	return `policy_effective_${input.graphNodeId}_${summaryHash(summary)}`;
}

function effectiveActorPolicyId(
	input: ResolveActorPolicyInput,
	policy: EffectiveAbilityPolicy,
	sourcePolicyIds: string[],
): string {
	const summary = sortedJson({
		actor_id: input.actorId,
		turn_id: input.turnId,
		source_policy_ids: sourcePolicyIds,
		policy: {
			profile: policy.profile,
			tools: policy.tools,
			files: policy.files,
			shell: policy.shell,
			web: policy.web,
			mcp: policy.mcp,
			skills: policy.skills,
			agents: policy.agents,
			typescript: policy.typescript,
			variables: policy.variables,
		},
	});
	return `policy_effective_actor_${input.actorId}_${summaryHash(summary)}`;
}

function summaryHash(summary: string): string {
	let hash = 0;
	for (let index = 0; index < summary.length; index += 1) {
		hash = (Math.imul(31, hash) + summary.charCodeAt(index)) | 0;
	}
	return Math.abs(hash).toString(36);
}

function patternSetIsUnrestricted(patternSet: PatternSet | undefined): boolean {
	if (!patternSet) return true;
	if ((patternSet.deny?.length ?? 0) > 0) return false;
	return (
		patternSet.allow === undefined ||
		patternSet.allow === "*" ||
		patternSet.allow.includes("*")
	);
}

function patternSetCanAdmitValue(patternSet: PatternSet | undefined): boolean {
	if (!patternSet) return true;
	const deny = patternSet.deny ?? [];
	const allowPatterns =
		patternSet.allow === undefined || patternSet.allow === "*"
			? ["*"]
			: patternSet.allow;
	return allowPatterns.some(
		(allowPattern) => !patternLanguageIsFullyDenied(allowPattern, deny),
	);
}

function patternLanguageIsFullyDenied(
	allowPattern: string,
	denyPatterns: readonly string[],
): boolean {
	if (allowPattern === "*") {
		return denyPatterns.some((pattern) => pattern === "*");
	}

	const branchCoverage: boolean[] = [];
	if (allowPattern.endsWith("*")) {
		const prefix = allowPattern.slice(0, -1);
		branchCoverage.push(
			denyPatterns.some(
				(pattern) =>
					pattern === "*" ||
					(pattern.endsWith("*") && prefix.startsWith(pattern.slice(0, -1))),
			),
		);
	}
	if (allowPattern.startsWith("*")) {
		const suffix = allowPattern.slice(1);
		branchCoverage.push(
			denyPatterns.some(
				(pattern) =>
					pattern === "*" ||
					(pattern.startsWith("*") && suffix.endsWith(pattern.slice(1))),
			),
		);
	}
	if (branchCoverage.length > 0) {
		return branchCoverage.every(Boolean);
	}
	return denyPatterns.some((pattern) =>
		genericPatternMatches(pattern, allowPattern),
	);
}

function mcpToolMatchesPolicy(
	patternSet: PatternSet | undefined,
	serverId: string,
	toolName: string,
): boolean {
	if (!patternSet) return true;
	const values = [`mcp:${serverId}.${toolName}`];
	if (
		patternSet.deny?.some((pattern) =>
			values.some((value) => genericPatternMatches(pattern, value)),
		)
	)
		return false;
	if (patternSet.allow === undefined || patternSet.allow === "*") return true;
	return patternSet.allow.some((pattern) =>
		values.some((value) => genericPatternMatches(pattern, value)),
	);
}

function allow(
	ctx: PolicyCheckContext,
	reasonCode: "full_auto_allowed" | "explicit_allow",
	evidence?: Record<string, JsonValue>,
): PolicyDecision {
	return {
		allowed: true,
		policyId: ctx.effectivePolicy.id,
		reasonCode,
		evidence,
	};
}

function deny(
	ctx: PolicyCheckContext,
	reasonCode: Exclude<
		PolicyDecisionReasonCode,
		"full_auto_allowed" | "explicit_allow"
	>,
	message: string,
	evidence?: Record<string, JsonValue>,
): PolicyDecision {
	return {
		allowed: false,
		policyId: ctx.effectivePolicy.id,
		reasonCode,
		message,
		evidence,
	};
}

function visibilityReason(
	policy: EffectiveAbilityPolicy,
): "full_auto_allowed" | "explicit_allow" {
	return policy.profile === "full_auto"
		? "full_auto_allowed"
		: "explicit_allow";
}

function shellPatternRefusal(ctx: PolicyCheckContext, action: string, label: string, patterns: PatternSet | undefined, value: string): string {
	const denied = patterns?.deny?.filter(pattern => genericPatternMatches(pattern, value)) ?? [];
	return denied.length ? abilityRefusal(ctx, action, label, patterns, false, denied)
		: refusalWithAdvice(ctx, action, shellPatternsAdvice(label, patterns));
}

function shellPatternsAdvice(label: string, patterns: Parameters<typeof allowedPatterns>[0]): string {
	const allowed = allowedPatterns(patterns);
	return `Allowed ${label} here: ${allowed}${allowed === "none" ? "; do it another way or say what is missing" : ""}.`;
}
