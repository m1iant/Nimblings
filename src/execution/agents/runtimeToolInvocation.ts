import {
	createStorageToolInvocationPersistence,
	type SessionDbHandle,
	type StorageToolInvocationPersistenceInput,
} from "../../storage";
import {
	type AnyToolHandler,
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	createToolRuntimeManifest,
	type ToolInvocationService,
	type ToolRuntimeCapabilityInput,
	type ToolRuntimeManifest,
	type ToolRuntimeManifestBuild,
} from "../../tools";
import { createFlowRunVariableToolHandlers } from "../flowRuns/nodes/flowVariableTools";
import type { TeammateRegistry } from "../../config";
import {
	createAgentSpawnBatchExecutor,
	createNormalizedAgentSpawnToolHandlers,
} from "./agentSpawn";

export type CreateRuntimeToolRegistryInput = {
	db: SessionDbHandle;
	now?: () => string;
	teammateRegistry?: TeammateRegistry;
	extraHandlers?: readonly AnyToolHandler[];
	extraCapabilities?: readonly ToolRuntimeCapabilityInput[];
	agentIds?: { next(prefix: string): string };
	onAgentSpawnAdmitted?: Parameters<
		typeof createNormalizedAgentSpawnToolHandlers
	>[0]["onAdmitted"];
};

export type CreateRuntimeToolInvocationServiceInput =
	CreateRuntimeToolRegistryInput & {
		toolInvocationIds?: StorageToolInvocationPersistenceInput["ids"];
	};

type RuntimeToolInvocationServiceAssembly = {
	toolInvocationService: ToolInvocationService;
	toolRuntimeManifest: ToolRuntimeManifest;
};

export function createRuntimeToolCapabilityManifest(
	input: CreateRuntimeToolRegistryInput,
): ToolRuntimeManifestBuild {
	const extraHandlerCapability: ToolRuntimeCapabilityInput[] =
		input.extraHandlers && input.extraHandlers.length > 0
			? [
					{
						capability_id: "runtime.extra_handlers",
						display_name: "Caller supplied runtime handlers",
						phase: "phase2",
						handlers: input.extraHandlers,
					},
				]
			: [];
	return createToolRuntimeManifest({
		now: input.now,
		capabilities: [
			{
				capability_id: "runtime.framework_controls",
				display_name: "AINode framework controls",
				phase: "phase1",
				handlers: createFrameworkToolHandlers(),
			},
			{
				capability_id: "runtime.flow_variables",
				display_name: "Current Flow variable reads",
				phase: "phase1",
				handlers: createFlowRunVariableToolHandlers(input.db),
			},
			{
				capability_id: "runtime.agent_spawn.normalized",
				display_name: "Normalized Agent spawn",
				phase: "phase2",
				handlers: createNormalizedAgentSpawnToolHandlers({
					db: input.db,
					teammateRegistry: input.teammateRegistry,
					projectRoot: input.db.session.project_root,
					now: input.now,
					ids: input.agentIds,
					onAdmitted: input.onAgentSpawnAdmitted,
				}),
			},
			...extraHandlerCapability,
			...(input.extraCapabilities ?? []),
		],
	});
}

export function createRuntimeToolInvocationService(
	input: CreateRuntimeToolInvocationServiceInput,
): ToolInvocationService {
	return createRuntimeToolInvocationServiceAssembly(input)
		.toolInvocationService;
}

export function createRuntimeToolInvocationServiceAssembly(
	input: CreateRuntimeToolInvocationServiceInput,
): RuntimeToolInvocationServiceAssembly {
	const build = createRuntimeToolCapabilityManifest(input);
	return {
		toolInvocationService: createToolInvocationService({
			registry: createToolRegistry(build.handlers, {
				runtime_capability_id_by_tool_id:
					build.manifest.runtime_capability_id_by_tool_id,
			}),
			persistence: createStorageToolInvocationPersistence({
				db: input.db,
				ids: input.toolInvocationIds,
				now: input.now,
			}),
			atomicModelToolCallBatchExecutor: createAgentSpawnBatchExecutor({
				db: input.db,
				teammateRegistry: input.teammateRegistry,
				projectRoot: input.db.session.project_root,
				now: input.now,
				ids: input.agentIds,
				onAdmitted: input.onAgentSpawnAdmitted,
			}),
		}),
		toolRuntimeManifest: build.manifest,
	};
}
