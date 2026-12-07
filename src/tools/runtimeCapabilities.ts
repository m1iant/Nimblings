import { normalizeToolSpecMetadata } from "./specMetadata";
import type { AnyToolHandler, ToolSpecPhase } from "./types";

export type ToolRuntimeCapabilityStatus =
	| "enabled"
	| "disabled"
	| "unavailable";

export type ToolRuntimeCapabilityInput = {
	capability_id: string;
	display_name?: string;
	status?: ToolRuntimeCapabilityStatus;
	reason?: string;
	phase?: ToolSpecPhase;
	handlers?: readonly AnyToolHandler[];
};

export type ToolRuntimeCapabilityRecord = {
	capability_id: string;
	display_name?: string;
	status: ToolRuntimeCapabilityStatus;
	reason?: string;
	phase: ToolSpecPhase;
	tool_ids: readonly string[];
	handler_count: number;
};

export type ToolRuntimeManifest = {
	kind: "tool_runtime_manifest";
	generated_at: string;
	capabilities: readonly ToolRuntimeCapabilityRecord[];
	tool_ids: readonly string[];
	runtime_capability_id_by_tool_id: Readonly<Record<string, string>>;
	handler_count: number;
};

export type ToolRuntimeManifestBuild = {
	manifest: ToolRuntimeManifest;
	handlers: readonly AnyToolHandler[];
};

export type CreateToolRuntimeManifestInput = {
	capabilities: readonly ToolRuntimeCapabilityInput[];
	now?: () => string;
};

export function createToolRuntimeManifest(
	input: CreateToolRuntimeManifestInput,
): ToolRuntimeManifestBuild {
	const capabilityIds = new Set<string>();
	const toolToCapability = new Map<string, string>();
	const handlers: AnyToolHandler[] = [];
	const records: ToolRuntimeCapabilityRecord[] = [];

	for (const capability of input.capabilities) {
		if (capabilityIds.has(capability.capability_id)) {
			throw new Error(
				`Duplicate tool runtime capability ${capability.capability_id}.`,
			);
		}
		capabilityIds.add(capability.capability_id);

		const capabilityHandlers = [...(capability.handlers ?? [])];
		const status =
			capability.status ??
			(capabilityHandlers.length > 0 ? "enabled" : "unavailable");
		if (status === "enabled" && capabilityHandlers.length === 0) {
			throw new Error(
				`Tool runtime capability ${capability.capability_id} is enabled but supplied no handlers.`,
			);
		}
		if (status !== "enabled" && capabilityHandlers.length > 0) {
			throw new Error(
				`Tool runtime capability ${capability.capability_id} is ${status} but supplied handlers.`,
			);
		}

		const toolIds = capabilityHandlers.map((handler) => handler.spec.tool_id);
		for (const toolId of toolIds) {
			const previous = toolToCapability.get(toolId);
			if (previous) {
				throw new Error(
					`Tool ${toolId} is registered by both ${previous} and ${capability.capability_id}.`,
				);
			}
			toolToCapability.set(toolId, capability.capability_id);
		}

		if (status === "enabled") handlers.push(...capabilityHandlers);
		records.push({
			capability_id: capability.capability_id,
			display_name: capability.display_name,
			status,
			reason: capability.reason,
			phase: capability.phase ?? inferCapabilityPhase(capabilityHandlers),
			tool_ids: toolIds,
			handler_count: capabilityHandlers.length,
		});
	}

	return {
		manifest: {
			kind: "tool_runtime_manifest",
			generated_at: input.now?.() ?? new Date(0).toISOString(),
			capabilities: records,
			tool_ids: handlers.map((handler) => handler.spec.tool_id),
			runtime_capability_id_by_tool_id: Object.fromEntries(toolToCapability),
			handler_count: handlers.length,
		},
		handlers,
	};
}

function inferCapabilityPhase(
	handlers: readonly AnyToolHandler[],
): ToolSpecPhase {
	if (handlers.length === 0) return "deferred";
	const phases = new Set(
		handlers.map((handler) => normalizeToolSpecMetadata(handler.spec).phase),
	);
	if (phases.has("phase2")) return "phase2";
	if (phases.has("deferred")) return "deferred";
	return "phase1";
}
