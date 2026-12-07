import { parseId } from "../../core";
import type {
	FlowRunMcpRuntimeCleanupResult,
	FlowRunMcpRuntimeCleanupService,
} from "../../execution";
import type { McpEventProvenance, McpLifecycleManager } from "../../mcp";
import {
	type McpToolExecutionCapability,
	type ToolRegistryUpdateResult,
	createToolCancellationController,
} from "../../tools";

type FlowRunScopedMcpRuntimeCleanupTracker = {
	manager: McpLifecycleManager;
	executeTool: McpToolExecutionCapability;
	cleanupService: FlowRunMcpRuntimeCleanupService;
};

type ActiveMcpRuntimeOperation = {
	cancel?: () => void;
	settled?: Promise<void>;
	serverId: string;
	provenance?: {
		flow_run_id?: string;
		node_run_id?: string;
		turn_id?: string;
	};
};

export function createFlowRunScopedMcpRuntimeCleanup(input: {
	preserveSharedConnection?: boolean;
	manager: McpLifecycleManager;
	replaceHandlers: (
		executeTool: McpToolExecutionCapability,
	) => ToolRegistryUpdateResult;
}): FlowRunScopedMcpRuntimeCleanupTracker {
	const activeOperations = new Map<string, ActiveMcpRuntimeOperation>();
	let operationSequence = 0;
	const trackActiveOperation = async <TResult>(
		operation: ActiveMcpRuntimeOperation,
		run: () => Promise<TResult>,
	): Promise<TResult> => {
		const operationId = `mcp_runtime_operation_${++operationSequence}`;
		let resolveSettled!: () => void;
		operation.settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
		activeOperations.set(operationId, operation);
		try {
			return await run();
		} finally {
			activeOperations.delete(operationId);
			resolveSettled();
		}
	};
	const executeTool: McpToolExecutionCapability = async (
		toolInput,
		context,
	) => {
		const provenance = toolInput.provenance ?? context.provenance;
		const cancellation = interruptibleMcpCall(toolInput.cancellation);
		return trackActiveOperation(
			{
				serverId: toolInput.server_id,
				provenance,
				cancel: () => cancellation.abort("interrupted"),
			},
			() => input.manager.executeTool({ ...toolInput, provenance, cancellation }),
		);
	};
	const manager: McpLifecycleManager = {
		start(startInput) {
			return input.manager.start(startInput);
		},
		refreshDiscovery(refreshInput) {
			return input.manager.refreshDiscovery(refreshInput);
		},
		reconnectFailed(reconnectInput) {
			return input.manager.reconnectFailed(reconnectInput);
		},
		stop(stopInput) {
			return input.manager.stop(stopInput);
		},
		getCatalogSnapshot() {
			return input.manager.getCatalogSnapshot();
		},
		executeTool(toolInput) {
			const cancellation = interruptibleMcpCall(toolInput.cancellation);
			return trackActiveOperation(
				{
					serverId: toolInput.server_id,
					provenance: toolInput.provenance,
					cancel: () => cancellation.abort("interrupted"),
				},
				() => input.manager.executeTool({ ...toolInput, cancellation }),
			);
		},
		listResources(listInput) {
			return input.manager.listResources(listInput);
		},
		readResource(resourceInput) {
			return trackActiveOperation(
				{
					serverId: resourceInput.server_id,
					provenance: resourceInput.event_provenance,
				},
				() => input.manager.readResource(resourceInput),
			);
		},
		listResourceTemplates(listInput) {
			return input.manager.listResourceTemplates(listInput);
		},
		getServerStates() {
			return input.manager.getServerStates();
		},
		getLifecycleEvents() {
			return input.manager.getLifecycleEvents();
		},
	};
	const cleanupService: FlowRunMcpRuntimeCleanupService = {
		async cleanupMcpRuntime(scope) {
			if (scope.exactTurnOnly || input.preserveSharedConnection) {
				if (scope.exactTurnOnly && !scope.turnId) throw new Error("Exact MCP cleanup requires a Turn.");
				const selected = [...activeOperations.values()].filter((operation) => mcpProvenanceMatchesFlowRunCleanup(operation.provenance, scope));
				for (const operation of selected) operation.cancel?.();
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([Promise.all(selected.map((operation) => operation.settled)), new Promise<void>((resolve) => { timer = setTimeout(resolve, 1000); })]);
				} finally { if (timer) clearTimeout(timer); }
				const remaining = [...activeOperations.values()].filter((operation) => mcpProvenanceMatchesFlowRunCleanup(operation.provenance, scope));
				return { reason: scope.reason, stoppedServerIds: [], ...(remaining.length ? {failedServerIds:[...new Set(remaining.map((operation) => operation.serverId))]} : {}) };
			}
			const activeServerIds = activeMcpServerIdsForScope(
				activeOperations,
				scope,
			);
			const retryServerIds = [...new Set(scope.retryMcpServerIds ?? [])].sort();
			const configuredServerIds = new Set(
				input.manager.getServerStates().map((state) => state.server_id),
			);
			const serverIds = [
				...new Set([...activeServerIds, ...retryServerIds]),
			].sort();
			const stoppedServerIds: string[] = [];
			const failedServerIds: string[] = [];
			for (const serverId of serverIds) {
				if (!configuredServerIds.has(serverId)) {
					failedServerIds.push(serverId);
					continue;
				}
				try {
					const stopped = await input.manager.stop({
						server_id: serverId,
						event_provenance: mcpEventProvenanceFromFlowRunCleanup(scope),
						failure_mode:
							scope.reason === "turn_interrupted"
								? "retryable_flow_cleanup"
								: undefined,
					});
					const state = stopped.states.find(
						(candidate) => candidate.server_id === serverId,
					);
					if (state?.state === "stopped") stoppedServerIds.push(serverId);
					else failedServerIds.push(serverId);
				} catch {
					failedServerIds.push(serverId);
				}
			}
			if (serverIds.length > 0) input.replaceHandlers(executeTool);
			return {
				reason: scope.reason,
				stoppedServerIds,
				...(failedServerIds.length > 0 ? { failedServerIds } : {}),
			} satisfies FlowRunMcpRuntimeCleanupResult;
		},
	};
	return { manager, executeTool, cleanupService };
}

function interruptibleMcpCall(original: Parameters<McpLifecycleManager["executeTool"]>[0]["cancellation"]) {
	const cancellation = createToolCancellationController();
	if (original?.aborted) cancellation.abort(original.reason ?? "cancelled");
	else original?.onAbort?.((reason) => cancellation.abort(reason));
	return cancellation;
}

function activeMcpServerIdsForScope(
	activeOperations: Map<string, ActiveMcpRuntimeOperation>,
	scope: Parameters<FlowRunMcpRuntimeCleanupService["cleanupMcpRuntime"]>[0],
): string[] {
	if (!scope.flowRunId) return [];
	const serverIds = new Set<string>();
	for (const operation of activeOperations.values()) {
		if (mcpProvenanceMatchesFlowRunCleanup(operation.provenance, scope)) {
			serverIds.add(operation.serverId);
		}
	}
	return [...serverIds].sort();
}

function mcpProvenanceMatchesFlowRunCleanup(
	provenance: ActiveMcpRuntimeOperation["provenance"],
	scope: Parameters<FlowRunMcpRuntimeCleanupService["cleanupMcpRuntime"]>[0],
): boolean {
	if (scope.flowRunId && provenance?.flow_run_id !== scope.flowRunId) {
		return false;
	}
	if (scope.nodeRunId && provenance?.node_run_id !== scope.nodeRunId) {
		return false;
	}
	if (scope.turnId && provenance?.turn_id !== scope.turnId) {
		return false;
	}
	return true;
}

function mcpEventProvenanceFromFlowRunCleanup(
	scope: Parameters<FlowRunMcpRuntimeCleanupService["cleanupMcpRuntime"]>[0],
): McpEventProvenance {
	const provenance: McpEventProvenance = {
		turn_id: scope.turnId,
	};
	if (scope.flowRunId) {
		provenance.flow_run_id = parseId(scope.flowRunId);
	}
	if (scope.nodeRunId) {
		provenance.node_run_id = parseId(scope.nodeRunId);
	}
	return provenance;
}
