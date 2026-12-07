import { normalizeToolSpec } from "./specMetadata";
import type {
	AnyToolHandler,
	ToolRegistry,
	ToolRegistryReplaceBySourceInput,
	ToolRegistryUpdateResult,
	ToolSpec,
} from "./types";

export type CreateToolRegistryOptions = {
	runtime_capability_id_by_tool_id?: Readonly<Record<string, string>>;
};

export function createToolRegistry(
	handlers: readonly AnyToolHandler[] = [],
	options: CreateToolRegistryOptions = {},
): ToolRegistry {
	return new InMemoryToolRegistry(handlers, options);
}

class InMemoryToolRegistry implements ToolRegistry {
	private readonly handlers = new Map<string, AnyToolHandler>();
	private readonly runtimeCapabilityIdByToolId = new Map<string, string>();

	constructor(
		handlers: readonly AnyToolHandler[],
		options: CreateToolRegistryOptions,
	) {
		for (const [toolId, capabilityId] of Object.entries(
			options.runtime_capability_id_by_tool_id ?? {},
		)) {
			this.runtimeCapabilityIdByToolId.set(toolId, capabilityId);
		}
		for (const handler of handlers) this.register(handler);
	}

	listSpecs(): readonly ToolSpec[] {
		return [...this.handlers.values()]
			.map((handler) => handler.spec)
			.sort((left, right) => left.tool_id.localeCompare(right.tool_id));
	}

	getSpec(toolId: string): ToolSpec | undefined {
		return this.handlers.get(toolId)?.spec;
	}

	getHandler(toolId: string): AnyToolHandler | undefined {
		return this.handlers.get(toolId);
	}

	getRuntimeCapabilityId(toolId: string): string | undefined {
		return this.runtimeCapabilityIdByToolId.get(toolId);
	}

	register(handler: AnyToolHandler): void {
		const normalized = normalizeHandler(handler);
		if (this.handlers.has(normalized.spec.tool_id)) {
			throw new Error(
				`Duplicate tool handler registration for ${normalized.spec.tool_id}.`,
			);
		}
		this.handlers.set(normalized.spec.tool_id, normalized);
	}

	replaceHandlersBySource(
		input: ToolRegistryReplaceBySourceInput,
	): ToolRegistryUpdateResult {
		const replacements = input.handlers.map(normalizeHandler);
		const replacementIds = new Set<string>();
		for (const handler of replacements) {
			if (handler.spec.source?.component !== input.source_component) {
				throw new Error(
					`Replacement handler ${handler.spec.tool_id} must declare source.component=${input.source_component}.`,
				);
			}
			if (replacementIds.has(handler.spec.tool_id)) {
				throw new Error(
					`Duplicate replacement tool handler for ${handler.spec.tool_id}.`,
				);
			}
			replacementIds.add(handler.spec.tool_id);
			const existing = this.handlers.get(handler.spec.tool_id);
			if (
				existing &&
				existing.spec.source?.component !== input.source_component
			) {
				throw new Error(
					`Replacement handler ${handler.spec.tool_id} conflicts with existing ${existing.spec.source?.component ?? "unknown"} tool.`,
				);
			}
		}

		const removedToolIds = [...this.handlers.entries()]
			.filter(
				([, handler]) =>
					handler.spec.source?.component === input.source_component,
			)
			.map(([toolId]) => toolId)
			.sort();
		for (const toolId of removedToolIds) {
			this.handlers.delete(toolId);
			this.runtimeCapabilityIdByToolId.delete(toolId);
		}
		for (const handler of replacements) {
			this.handlers.set(handler.spec.tool_id, handler);
			if (input.runtime_capability_id) {
				this.runtimeCapabilityIdByToolId.set(
					handler.spec.tool_id,
					input.runtime_capability_id,
				);
			}
		}
		return {
			source_component: input.source_component,
			removed_tool_ids: removedToolIds,
			registered_tool_ids: replacements
				.map((handler) => handler.spec.tool_id)
				.sort(),
		};
	}
}

function normalizeHandler(handler: AnyToolHandler): AnyToolHandler {
	return Object.freeze({
		...handler,
		spec: normalizeToolSpec(handler.spec),
	});
}
