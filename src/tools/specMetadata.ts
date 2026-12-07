import { createHash } from "node:crypto";
import { DEFAULT_TOOL_MANUAL } from "../prompts";

import { isJsonSafe } from "../core";
import { normalizeToolInputSchema } from "./schemaNormalization";
import type { ToolSpec, ToolSpecPhase } from "./types";

export function normalizeToolSpecMetadata(spec: ToolSpec): ToolSpec {
	if (!jsonSafeWithoutThrowing(spec.input_schema)) {
		throw new Error("Tool input schema must be JSON-safe.");
	}
	return {
		...spec,
		manual: spec.manual ?? defaultManual(spec),
		spec_version: spec.spec_version ?? defaultSpecVersion(spec),
		namespace: spec.namespace ?? defaultNamespace(spec),
		phase: spec.phase ?? defaultPhase(spec),
		input_schema: normalizeToolInputSchema(spec.input_schema),
		...(spec.source ? { source: { ...spec.source } } : {}),
		annotations: {
			...spec.annotations,
			parallel_safe:
				spec.annotations?.parallel_safe ?? defaultParallelSafety(spec),
		},
	};
}

export function normalizeToolSpec(spec: ToolSpec): ToolSpec {
	const normalized = normalizeToolSpecMetadata(spec);
	const normalizedHash = hashOfNormalizedSpec(normalized);
	if (spec.spec_hash === normalizedHash && allObjectsFrozen(spec)) return spec;
	return deepFreeze({
		...normalized,
		spec_hash: normalizedHash,
	});
}

export function normalizedToolSpecHash(spec: ToolSpec): string {
	return hashOfNormalizedSpec(normalizeToolSpecMetadata(spec));
}

/** The hash of a spec whose defaults are already filled in; spec_hash itself is left out. */
function hashOfNormalizedSpec(normalized: ToolSpec): string {
	const { spec_hash: ignoredSpecHash, ...hashable } = normalized;
	return createHash("sha256").update(stableJson(hashable)).digest("hex");
}

function defaultManual(spec: ToolSpec): string {
	const name = spec.display_name ?? spec.tool_id;
	return DEFAULT_TOOL_MANUAL(name, spec.description);
}

function defaultSpecVersion(spec: ToolSpec): number {
	const match = /(?:^|_)v(\d+)(?:_|$)/.exec(spec.spec_hash ?? "");
	return match ? Number.parseInt(match[1] ?? "1", 10) : 1;
}

function defaultNamespace(spec: ToolSpec): string {
	if (spec.tool_id.startsWith("mcp:")) return "mcp";
	if (!spec.tool_id.startsWith("tool:")) return spec.kind;
	const rest = spec.tool_id.slice("tool:".length);
	const separator = rest.search(/[.:]/);
	return separator === -1 ? rest : rest.slice(0, separator);
}

function defaultPhase(spec: ToolSpec): ToolSpecPhase {
	const hash = spec.spec_hash ?? "";
	if (hash.includes("phase2")) return "phase2";
	if (hash.includes("deferred")) return "deferred";
	return "phase1";
}

function defaultParallelSafety(spec: ToolSpec): boolean {
	if (spec.annotations?.framework_control) return false;
	if (spec.mutating || spec.annotations?.mutating) return false;
	if (spec.kind === "shell" || spec.kind === "agent") return false;
	if (spec.annotations?.read_only === true) return true;
	return spec.kind === "file" || spec.kind === "search" || spec.kind === "mcp";
}

function stableJson(value: unknown): string {
	return JSON.stringify(stableValue(value));
}

function stableValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => stableValue(item));
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const output: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort((left, right) =>
			left.localeCompare(right),
		)) {
			const item = record[key];
			if (item !== undefined) output[key] = stableValue(item);
		}
		return output;
	}
	return value;
}

function jsonSafeWithoutThrowing(value: unknown): boolean {
	try {
		return isJsonSafe(value);
	} catch {
		return false;
	}
}

function allObjectsFrozen(value: unknown, seen = new Set<object>()): boolean {
	if (!value || typeof value !== "object") return true;
	if (seen.has(value)) return true;
	seen.add(value);
	if (!Object.isFrozen(value)) return false;
	return Object.values(value).every((nested) => allObjectsFrozen(nested, seen));
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
	if (!value || typeof value !== "object") return value;
	const object = value as object;
	if (seen.has(object) || Object.isFrozen(object)) return value;
	seen.add(object);
	for (const nested of Object.values(object)) deepFreeze(nested, seen);
	return Object.freeze(value);
}
