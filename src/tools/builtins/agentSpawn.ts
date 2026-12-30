import { AGENT_SPAWN_TOOL_DESCRIPTION } from "../../prompts";
import {
	type JsonValue,
	parseCallMode,
	type RequestedAbilityPolicy,
	requestedAbilityPolicySchema,
	domainPatternIssueMessage,
	toolPatternIssueMessage,
	unmatchableRequestedToolPatterns,
	unparseableDomainPatterns,
} from "../../core";
import { normalizeToolSpec } from "../specMetadata";
import { AGENT_SPAWN_TOOL_ID } from "../toolIds";
import { TrustedToolInputValidationError } from "../../core";
import type {
	ToolExecutionContext,
	ToolHandler,
	ToolResult,
	ToolSpec,
} from "../types";

export { AGENT_SPAWN_TOOL_ID } from "../toolIds";

/** Target syntax accepted by the Agent spawn tool. */
type AgentSpawnTarget =
	| { kind: "new" }
	| { kind: "agent"; actor_id: string }
	| { kind: "teammate"; teammate_id: string };

/**
 * The target decides who works: omitted or new starts a Nimbling, teammate
 * delegates to that Teammate, agent continues an Agent with its own identity.
 * New anonymous ordinary Agents are no longer started.
 */
export type AgentSpawnToolInput = {
	prompt: string;
	title?: string;
	target?: AgentSpawnTarget;
	requested_ability_policy?: RequestedAbilityPolicy;
	/**
	 * The stored writing of the tool's `mode` (foreground or background).
	 * wait (foreground, the default): the call ends with the child's result. notify (background): the call
	 * ends at admission and the result reaches the caller later as a runtime
	 * notice.
	 */
	mode?: AgentSpawnMode;
};

export type AgentSpawnMode = "foreground" | "background";

export const AGENT_SPAWN_TITLE_MAX_LENGTH = 60;

export const AGENT_SPAWN_TITLE_DESCRIPTION =
	'Optional short single-line label for a newly spawned Nimbling (2-6 words, max 60 chars, e.g. "Review test results" or "Review documentation"). Shown in the sidebar while it works; ignored when targeting a Teammate or an existing Agent.';

/** What the model reads about mode in the agent.spawn schema. */
export const AGENT_SPAWN_MODE_DESCRIPTION =
	'"foreground" (default): this call returns the Agent\'s result, and your next step waits for every foreground spawn of this reply. "background": this call returns at once with the Agent\'s actor_id while the Agent works on its own; its result reaches you later as a runtime notice (not a user message), before one of your later model requests in this Turn or, if this Turn has ended, in a new Turn. Available only to Captain and, in its own chat outside any Flow, to a Teammate (either may start a Nimbling, a Teammate or an existing Agent); anywhere else it is an error.';

export type AgentSpawnToolAuthorityResult =
	| { allowed: true }
	| {
			allowed: false;
			code: string;
			message: string;
			structured?: JsonValue;
	  };

export type AgentSpawnToolCapabilityResult =
	| {
			ok: true;
			summary: string;
			structured?: JsonValue;
			modelText?: string;
			uiText?: string;
			completion?: "deferred" | "already_terminal";
	  }
	| {
			ok: false;
			code: string;
			message: string;
			structured?: JsonValue;
			completion?: "deferred" | "already_terminal";
	  };

export type AgentSpawnToolCapabilities = {
	assertAgentSpawnAuthority(
		input: AgentSpawnToolInput,
		context: ToolExecutionContext,
	): Promise<AgentSpawnToolAuthorityResult> | AgentSpawnToolAuthorityResult;
	spawnAgent(
		input: AgentSpawnToolInput,
		context: ToolExecutionContext,
	): Promise<AgentSpawnToolCapabilityResult> | AgentSpawnToolCapabilityResult;
};

export const AGENT_SPAWN_TOOL_SPEC: ToolSpec = deepFreeze(
	normalizeToolSpec({
		tool_id: AGENT_SPAWN_TOOL_ID,
		display_name: "Spawn Agent",
		description: AGENT_SPAWN_TOOL_DESCRIPTION,
		input_schema: agentSpawnInputSchema(),
		kind: "agent",
		mutating: true,
		spec_hash: `${AGENT_SPAWN_TOOL_ID}:foregroundBackground`,
		source: { component: "agents", ref: "agent.spawn" },
		annotations: {
			mutating: true,
			read_only: false,
			deferred_completion: true,
		},
	}),
);

export function createAgentSpawnToolHandlers(
	capabilities: AgentSpawnToolCapabilities,
): ToolHandler<AgentSpawnToolInput>[] {
	return [
		{
			spec: AGENT_SPAWN_TOOL_SPEC,
			validate: validateNewAgentSpawnToolInput,
			async execute(input, context) {
				const allowed = await capabilities.assertAgentSpawnAuthority(
					input,
					context,
				);
				if (!allowed.allowed) {
					return toolFailure(allowed.code, allowed.message, allowed.structured);
				}
				return capabilityToToolResult(
					await capabilities.spawnAgent(input, context),
				);
			},
		},
	];
}

/**
 * A new agent.spawn call: the stored-input shape check below, then a
 * requested tool pattern that could never match is rejected. Recovery parses
 * already-accepted input with validateAgentSpawnToolInput alone, so an older
 * call with such a pattern still resumes.
 */
export function validateNewAgentSpawnToolInput(
	value: JsonValue,
): AgentSpawnToolInput {
	const input = validateAgentSpawnToolInput(value);
	const issues = [
		...unmatchableRequestedToolPatterns(input.requested_ability_policy, "$.requested_ability_policy")
			.map((issue) => ({ path: issue.path, message: toolPatternIssueMessage(issue) })),
		...unparseableDomainPatterns(input.requested_ability_policy, "$.requested_ability_policy")
			.map((issue) => ({ path: issue.path, message: domainPatternIssueMessage(issue) })),
	];
	const first = issues[0];
	if (first) {
		const remaining =
			issues.length > 1 ? ` ${issues.length - 1} more invalid pattern(s).` : "";
		throw new TrustedToolInputValidationError({
			code: "tool_input_invalid",
			path: first.path,
			message: `${AGENT_SPAWN_TOOL_ID} requested_ability_policy is invalid: ${first.message}${remaining} Omit requested_ability_policy to inherit permitted parent abilities.`,
		});
	}
	return input;
}

export function validateAgentSpawnToolInput(
	value: JsonValue,
): AgentSpawnToolInput {
	const record = objectArg(value, AGENT_SPAWN_TOOL_ID);
	assertOnlyKeys(
		record,
		["prompt", "title", "target", "requested_ability_policy", "mode"],
		"input",
	);
	const title = optionalTitle(record);
	const target = optionalTarget(record);
	const mode = optionalMode(record);
	return {
		prompt: requiredString(record, "prompt"),
		...(title ? { title } : {}),
		target,
		requested_ability_policy: optionalRequestedAbilityPolicy(record),
		...(mode ? { mode } : {}),
	};
}

/**
 * The Guard kind a spawn counts as before the target is resolved: a new
 * Agent is a Nimbling; a Teammate, like any Agent that is not a Nimbling, falls
 * in the "ordinary" Guard category. An existing Agent counts as its own kind.
 */
export function agentSpawnGuardKind(
	input: AgentSpawnToolInput,
	existingActorKind?: string,
): "ordinary" | "nimbling" {
	const target = input.target ?? { kind: "new" as const };
	if (target.kind === "new") return "nimbling";
	if (target.kind === "agent") return existingActorKind === "nimbling" ? "nimbling" : "ordinary";
	return "ordinary";
}

/**
 * Narrows the agent.spawn schema to the Guard kinds a policy allows: only
 * Nimblings keeps only a new target; only "ordinary" keeps only Teammate and
 * existing-Agent targets and makes target required.
 */
export function narrowAgentSpawnSchemaToKinds(
	schema: JsonValue,
	allowed: readonly ("ordinary" | "nimbling")[],
): JsonValue {
	if (allowed.length !== 1 || !schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
	const properties = schema.properties;
	if (!properties || typeof properties !== "object" || Array.isArray(properties)) return schema;
	const target = properties.target;
	if (!target || typeof target !== "object" || Array.isArray(target) || !Array.isArray(target.anyOf)) return schema;
	const onlyNimbling = allowed[0] === "nimbling";
	const anyOf = target.anyOf.filter((option) => JSON.stringify(option).includes('"new"') === onlyNimbling);
	return {
		...schema,
		...(onlyNimbling ? {} : { required: ["prompt", "target"] }),
		properties: { ...properties, target: { ...target, anyOf } },
	};
}

function agentSpawnInputSchema(): JsonValue {
	return {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: { type: "string" },
			title: {
				type: "string",
				minLength: 1,
				maxLength: AGENT_SPAWN_TITLE_MAX_LENGTH,
				description: AGENT_SPAWN_TITLE_DESCRIPTION,
			},
			target: {
				anyOf: [
					{
						type: "object",
						required: ["kind"],
						properties: { kind: { const: "new" } },
						additionalProperties: false,
					},
					{
						type: "object",
						required: ["kind", "actor_id"],
						properties: {
							kind: { const: "agent" },
							actor_id: { type: "string", minLength: 1 },
						},
						additionalProperties: false,
					},
					{
						type: "object",
						required: ["kind", "teammate_id"],
						properties: {
							kind: { const: "teammate" },
							teammate_id: { type: "string", minLength: 1 },
						},
						additionalProperties: false,
					},
				],
			},
			requested_ability_policy: requestedAbilityPolicyInputSchema(),
			mode: {
				type: "string",
				enum: ["foreground", "background"],
				description: AGENT_SPAWN_MODE_DESCRIPTION,
			},
		},
		additionalProperties: false,
	};
}

function requestedAbilityPolicyInputSchema(): JsonValue {
	const nonEmptyString = { type: "string", minLength: 1 };
	const stringPatterns = patternSetInputSchema(nonEmptyString);
	const filePathPatterns = patternSetInputSchema({
		...nonEmptyString,
		pattern:
			"^(?:(?:(?!\\*\\*)[\\s\\S])+|(?:(?!\\*\\*)[\\s\\S])*/\\*\\*)(?![\\s\\S])",
	});
	const abilitySwitch = stringEnumInputSchema(["allow", "deny"]);

	return strictObjectInputSchema(
		{
			id: nonEmptyString,
			profile: stringEnumInputSchema(["full_auto", "custom"]),
			source: strictObjectInputSchema(
				{
					kind: stringEnumInputSchema([
						"project_config",
						"session",
						"flow_run",
						"agent_target_context",
						"node_guard",
						"node_kind_cap",
					]),
					ref: nonEmptyString,
				},
				["kind", "ref"],
			),
			tools: strictObjectInputSchema({
				toolIds: stringPatterns,
				toolTags: patternSetInputSchema(
					stringEnumInputSchema([
						"file",
						"search",
						"shell",
						"web",
						"image",
						"mcp",
						"skill",
						"agent",
						"introspection",
						"user_input",
					]),
				),
				mutating: abilitySwitch,
			}),
			files: strictObjectInputSchema({
				read: filePathPatterns,
				write: filePathPatterns,
				delete: filePathPatterns,
			}),
			shell: strictObjectInputSchema({
				enabled: { type: "boolean" },
				cwd: stringPatterns,
				commands: stringPatterns,
				timeout_ms: strictObjectInputSchema({
					max: positiveIntegerInputSchema(),
				}),
				output: strictObjectInputSchema({
					max_bytes: positiveIntegerInputSchema(),
				}),
				pty: abilitySwitch,
			}),
			web: strictObjectInputSchema({
				search: abilitySwitch,
				fetch: abilitySwitch,
				domains: stringPatterns,
			}),
			mcp: strictObjectInputSchema({
				servers: stringPatterns,
				tools: stringPatterns,
				resources: stringPatterns,
			}),
			skills: strictObjectInputSchema({
				skillNames: stringPatterns,
				load: abilitySwitch,
			}),
			agents: strictObjectInputSchema({
				spawn: abilitySwitch,
				agentKinds: patternSetInputSchema(
					stringEnumInputSchema(["ordinary", "nimbling", "captain"]),
				),
				maxDepth: nonNegativeIntegerInputSchema(),
				maxFanout: nonNegativeIntegerInputSchema(),
				maxParallelChildren: nonNegativeIntegerInputSchema(),
			}),
			typescript: strictObjectInputSchema({
				execute: abilitySwitch,
				bindings: patternSetInputSchema(
					stringEnumInputSchema([
						"inputs",
						"variables.read",
						"variables.write",
						"logs",
					]),
				),
				maxTimeoutMs: positiveIntegerInputSchema(),
			}),
			variables: strictObjectInputSchema({
				read: stringPatterns,
				write: stringPatterns,
			}),
		},
		["id"],
	);
}

function strictObjectInputSchema(
	properties: Record<string, JsonValue>,
	required: string[] = [],
): JsonValue {
	return {
		type: "object",
		...(required.length > 0 ? { required } : {}),
		properties,
		additionalProperties: false,
	};
}

function patternSetInputSchema(item: JsonValue): JsonValue {
	return strictObjectInputSchema({
		allow: {
			anyOf: [
				{ type: "string", enum: ["*"] },
				{ type: "array", items: item },
			],
		},
		deny: { type: "array", items: item },
	});
}

function stringEnumInputSchema(values: string[]): JsonValue {
	return { type: "string", enum: values };
}

function positiveIntegerInputSchema(): JsonValue {
	return { type: "integer", minimum: 1 };
}

function nonNegativeIntegerInputSchema(): JsonValue {
	return { type: "integer", minimum: 0 };
}

function deepFreeze<T>(value: T): T {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) {
		return value;
	}
	for (const nested of Object.values(value)) deepFreeze(nested);
	return Object.freeze(value);
}

function optionalTarget(record: Record<string, JsonValue>) {
	const value = record.target;
	if (value === undefined) return undefined;
	const target = objectArg(value, `${AGENT_SPAWN_TOOL_ID} target`);
	const kind = requiredString(target, "kind");
	if (kind === "new") {
		assertOnlyKeys(target, ["kind"], "target");
		return { kind: "new" as const };
	}
	if (kind === "agent") {
		assertOnlyKeys(target, ["kind", "actor_id"], "target");
		return {
			kind: "agent" as const,
			actor_id: requiredString(target, "actor_id"),
		};
	}
	if (kind === "teammate") {
		assertOnlyKeys(target, ["kind", "teammate_id"], "target");
		return {
			kind: "teammate" as const,
			teammate_id: requiredString(target, "teammate_id"),
		};
	}
	throw toolInputError(
		`${AGENT_SPAWN_TOOL_ID} target.kind must be one of new, agent, teammate.`,
	);
}

type ExactType<Left, Right> = [Left] extends [Right]
	? [Right] extends [Left]
		? true
		: false
	: false;

const agentSpawnTargetParserMatchesPublicType: ExactType<
	Exclude<ReturnType<typeof optionalTarget>, undefined>,
	AgentSpawnTarget
> = true;
void agentSpawnTargetParserMatchesPublicType;

function assertOnlyKeys(
	record: Record<string, JsonValue>,
	keys: readonly string[],
	label: string,
): void {
	const allowed = new Set(keys);
	const unexpected = Object.keys(record).find((key) => !allowed.has(key));
	if (unexpected) {
		throw toolInputError(
			`${AGENT_SPAWN_TOOL_ID} ${label} contains unexpected field ${unexpected}.`,
		);
	}
}

function capabilityToToolResult(
	result: AgentSpawnToolCapabilityResult,
): ToolResult {
	if (!result.ok)
		return {
			...toolFailure(result.code, result.message, result.structured),
			...(result.completion ? { completion: result.completion } : {}),
		};
	return {
		ok: true,
		summary: result.summary,
		...(result.modelText ? { modelText: result.modelText } : {}),
		...(result.uiText ? { uiText: result.uiText } : {}),
		...(result.structured ? { structured: result.structured } : {}),
		...(result.completion ? { completion: result.completion } : {}),
	};
}

function toolFailure(
	code: string,
	message: string,
	structured?: JsonValue,
): ToolResult {
	return {
		ok: false,
		summary: message,
		structured,
		error: { code, message, retryable: false },
	};
}

function objectArg(
	value: JsonValue | undefined,
	label: string,
): Record<string, JsonValue> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw toolInputError(`${label} requires object input.`);
	}
	return value;
}

function requiredString(
	record: Record<string, JsonValue>,
	key: string,
): string {
	const value = record[key];
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	throw toolInputError(
		`${AGENT_SPAWN_TOOL_ID} ${key} must be a non-empty string.`,
	);
}

function optionalRequestedAbilityPolicy(
	record: Record<string, JsonValue>,
): RequestedAbilityPolicy | undefined {
	const value = record.requested_ability_policy;
	if (value === undefined) return undefined;
	const parsed = requestedAbilityPolicySchema.safeParse(value);
	if (!parsed.success) {
		const issues = parsed.error.issues;
		const issueText = issues
			.slice(0, 4)
			.map(
				(issue) =>
					`${agentSpawnPolicyIssuePath(issue.path)}: ${issue.message.replace(/\.$/, "")}`,
			)
			.join("; ");
		const remaining =
			issues.length > 4 ? `; ${issues.length - 4} more issue(s)` : "";
		const fileHint = issues.some((issue) => issue.path.includes("files"))
			? ' File patterns support exact paths, a leading or trailing single *, and a terminal directory/**. Use allow: "*" for all files, allow: ["docs/**"] for a subtree, or deny: ["secrets/**"]; bare "**" is invalid.'
			: "";
		throw new TrustedToolInputValidationError({
			code: "tool_input_invalid",
			path: agentSpawnPolicyIssuePath(issues[0]?.path ?? []),
			message: `${AGENT_SPAWN_TOOL_ID} requested_ability_policy is invalid: ${issueText}${remaining}.${fileHint} Omit requested_ability_policy to inherit permitted parent abilities.`,
		});
	}
	return parsed.data;
}

function agentSpawnPolicyIssuePath(
	parts: readonly PropertyKey[],
): string {
	return parts.reduce<string>(
		(path, part) =>
			typeof part === "number" ? `${path}[${part}]` : `${path}.${String(part)}`,
		"$.requested_ability_policy",
	);
}

function optionalTitle(record: Record<string, JsonValue>): string | undefined {
	const value = record.title;
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw toolInputError(
			`${AGENT_SPAWN_TOOL_ID} title must be a non-empty string up to ${AGENT_SPAWN_TITLE_MAX_LENGTH} characters.`,
		);
	}
	const normalized = value.replace(/\s+/gu, " ").trim();
	if (
		normalized.length === 0 ||
		value.length > AGENT_SPAWN_TITLE_MAX_LENGTH ||
		normalized.length > AGENT_SPAWN_TITLE_MAX_LENGTH
	) {
		throw toolInputError(
			`${AGENT_SPAWN_TOOL_ID} title must be a non-empty string up to ${AGENT_SPAWN_TITLE_MAX_LENGTH} characters.`,
		);
	}
	return normalized;
}

/** `mode` is foreground or background, as the model wrote it (undefined when the mode is left out). */
function optionalMode(record: Record<string, JsonValue>): AgentSpawnMode | undefined {
	const value = record.mode;
	if (value === undefined) return undefined;
	const mode = parseCallMode(value);
	if (!mode) throw toolInputError(`${AGENT_SPAWN_TOOL_ID} mode must be foreground or background.`);
	return mode;
}

function toolInputError(message: string) {
	return { code: "tool_input_invalid", message, retryable: false };
}
