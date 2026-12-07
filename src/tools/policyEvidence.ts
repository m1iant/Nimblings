import { booleanField, stringField } from "../core";
import type { EffectiveAbilityPolicy, JsonObject, JsonValue } from "../core";
import type { ToolInvocationSurface, ToolSpec } from "./types";

export function buildToolArgumentPolicyEvidence(input: {
	tool_id: string;
	spec?: ToolSpec;
	rawInput: JsonValue;
	surface: ToolInvocationSurface;
	effectivePolicy?: EffectiveAbilityPolicy;
}): JsonObject {
	const record = objectInput(input.rawInput);
	const argumentKeys = record ? Object.keys(record).sort() : [];
	return compactObject({
		kind: "tool_argument_policy_evidence",
		tool_id: input.tool_id,
		tool_kind: input.spec?.kind ?? "unknown",
		invocation_surface: input.surface,
		mutating:
			input.spec?.mutating ?? input.spec?.annotations?.mutating ?? false,
		read_only: input.spec?.annotations?.read_only ?? false,
		parallel_safe: input.spec?.annotations?.parallel_safe ?? false,
		policy: input.effectivePolicy
			? {
					id: input.effectivePolicy.id,
					profile: input.effectivePolicy.profile,
					source_policy_ids: [...input.effectivePolicy.sourcePolicyIds],
				}
			: undefined,
		action: actionEvidence(input.tool_id, input.spec, record),
		argument_keys: argumentKeys,
	});
}

function actionEvidence(
	toolId: string,
	spec: ToolSpec | undefined,
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	if (toolId.startsWith("mcp:")) return mcpAction(toolId, spec, record);
	if (toolId.startsWith("tool:file.")) return fileAction(toolId, record);
	if (toolId.startsWith("tool:search.")) return searchAction(toolId, record);
	if (toolId.startsWith("tool:web.")) return webAction(toolId, record);
	if (toolId === "tool:shell.exec") return shellAction(record);
	if (toolId.startsWith("tool:skill.")) return skillAction(toolId, record);
	if (toolId === "tool:agent.spawn") return agentAction(record);
	if (toolId.startsWith("tool:teammate."))
		return teammateAction(toolId, record);
	if (toolId.startsWith("tool:introspection.")) return record?.view ? { kind: "introspection", domain: toolId.slice("tool:introspection.".length), view: record.view } : introspectionAction(record);
	return { kind: spec?.kind ?? "unknown" };
}

function webAction(
	toolId: string,
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	const url = safeUrlEvidence(stringField(record, "url"));
	const query = stringField(record, "query");
	return compactObject({
		kind: "web",
		operation: toolId.slice("tool:web.".length),
		domains: stringArrayField(record, "domains"),
		url_host: url?.host,
		url_path: url?.path,
		query_chars: query?.length,
		recency_days: numberField(record, "recency_days"),
		max_results: numberField(record, "max_results"),
	});
}

function safeUrlEvidence(
	value: string | undefined,
): { host: string; path: string } | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value);
		return { host: url.hostname, path: url.pathname };
	} catch {
		return undefined;
	}
}

function fileAction(
	toolId: string,
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	return compactObject({
		kind: "file",
		operation: toolId.slice("tool:file.".length),
		path: stringField(record, "path"),
		cwd: stringField(record, "cwd"),
		has_expected_sha256:
			typeof stringField(record, "expected_sha256") === "string",
	});
}

function searchAction(
	toolId: string,
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	return compactObject({
		kind: "search",
		operation: toolId.slice("tool:search.".length),
		pattern: stringField(record, "pattern"),
		query: stringField(record, "query"),
		path: stringField(record, "path"),
		cwd: stringField(record, "cwd"),
		include: stringArrayField(record, "include"),
		exclude: stringArrayField(record, "exclude"),
		regex: booleanField(record, "regex"),
		case_sensitive: booleanField(record, "case_sensitive"),
	});
}

function shellAction(
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	const readiness = objectField(record, "readiness");
	return compactObject({
		kind: "shell",
		command: stringField(record, "command"),
		cwd: stringField(record, "cwd"),
		mode: stringField(record, "mode"),
		timeout_ms: numberField(record, "timeout_ms"),
		readiness_kind: stringField(readiness, "kind"),
	});
}

function skillAction(
	toolId: string,
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	return compactObject({
		kind: "skill",
		operation: toolId.slice("tool:skill.".length),
		name: stringField(record, "name"),
		relative_path: stringField(record, "relative_path"),
		has_expected_content_hash:
			typeof stringField(record, "expected_content_hash") === "string",
	});
}

function agentAction(
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	const prompt = stringField(record, "prompt");
	const requestedPolicy = objectField(record, "requested_ability_policy");
	const requestedAgents = objectField(requestedPolicy, "agents");
	return compactObject({
		kind: "agent",
		operation: "spawn",
		requested_kind: stringField(record, "requested_kind"),
		requested_depth: numberField(requestedAgents, "maxDepth"),
		requested_fanout: numberField(requestedAgents, "maxFanout"),
		requested_parallel_children: numberField(
			requestedAgents,
			"maxParallelChildren",
		),
		prompt_chars: prompt?.length,
	});
}

function teammateAction(
	toolId: string,
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	return compactObject({
		kind: "teammate",
		operation: toolId.slice("tool:teammate.".length),
		id: stringField(record, "id"),
		project_root: stringField(record, "project_root"),
		mode: stringField(record, "mode"),
	});
}

function introspectionAction(
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	const query = objectField(record, "query");
	return compactObject({
		kind: "introspection",
		query_kind: stringField(query, "kind"),
		limit: numberField(record, "limit"),
		include_content: stringField(record, "include_content"),
		include_debug_refs: booleanField(record, "include_debug_refs"),
	});
}

function mcpAction(
	toolId: string,
	spec: ToolSpec | undefined,
	record: Record<string, JsonValue> | undefined,
): JsonObject {
	const match = /^mcp:([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)$/.exec(toolId);
	return compactObject({
		kind: "mcp",
		server_id: match?.[1],
		tool_name: match?.[2],
		read_only: spec?.annotations?.read_only ?? false,
		argument_keys: record ? Object.keys(record).sort() : [],
	});
}

function objectInput(value: JsonValue): Record<string, JsonValue> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	return value as Record<string, JsonValue>;
}

function objectField(
	record: Record<string, JsonValue> | undefined,
	key: string,
): Record<string, JsonValue> | undefined {
	const value = record?.[key];
	return value === undefined ? undefined : objectInput(value);
}

function numberField(
	record: Record<string, JsonValue> | undefined,
	key: string,
): number | undefined {
	const value = record?.[key];
	return typeof value === "number" ? value : undefined;
}

function stringArrayField(
	record: Record<string, JsonValue> | undefined,
	key: string,
): string[] | undefined {
	const value = record?.[key];
	if (!Array.isArray(value)) return undefined;
	const strings = value.filter(
		(item): item is string => typeof item === "string",
	);
	return strings.length > 0 ? strings : undefined;
}

function compactObject(
	record: Record<string, JsonValue | undefined>,
): JsonObject {
	const output: Record<string, JsonValue> = {};
	for (const [key, value] of Object.entries(record)) {
		if (value !== undefined) output[key] = value;
	}
	return output;
}
