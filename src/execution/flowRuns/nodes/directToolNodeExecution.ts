import { assertSessionRuntimeOpen, type StorageReader } from "../../../storage";
import type { IncomingResult } from "../../../graph";
import { runSessionExecutionStart, sessionExecutionTargetStoppedSync } from "../../../storage";
import { isTerminalFlowRunStatus } from "../../../storage";
import type { EffectiveAbilityPolicy, JsonObject, JsonValue } from "../../../core";
import type { GraphNode, GraphDefinition } from "../../../graph";
import { checkToolAllowed, checkShellAllowed } from "../../../abilityPolicy";
import {
	failNode,
	settleGuardedDirectNode,
} from "../../../storage";
import {
	recordGuardPolicyDecision,
	startNodeRun,
} from "../../../storage";
import type { SessionDbHandle } from "../../../storage";
import { shellModelOutput, type ToolInvocationExecution, type ToolInvocationService } from "../../../tools";
import { awaitNodeExternalOperationOrDurableStop } from "./nodeExternalOperation";
import { readNormalizedNodeStatus, readFlowRunStatus } from "./nodeFactReaders";
import {
	evaluateOutputGuard,
	type GuardRuntimeDeps,
} from "./guardRuntime";
import {
	buildToolNodeInput,
	shellNodeToolInput,
	shellResultExitCode,
	toolNodeResultText,
	toolSpecIsMutating,
} from "./nodeRuntimeValues";
import type { FlowRunModelCancellationRegistry } from "../flowRunCancellation";

type DirectToolNode = Extract<
	GraphNode,
	{ kind: "ToolNode" | "ShellNode" }
>;

export async function executeDirectToolNode(
	input: {
		deps: GuardRuntimeDeps & {
			toolInvocationService: ToolInvocationService;
			modelCancellationRegistry?: FlowRunModelCancellationRegistry;
		};
		flowRunId: string;
		graphSnapshotId: string;
		graph: GraphDefinition;
		nodeRunId: string;
		attempt: number;
		incoming: IncomingResult[];
		effectivePolicy: EffectiveAbilityPolicy;
		now: () => string;
		/** The Graph Variables a ShellNode declares in `reads_variables`, for its `{{var.path}}` placeholders. */
		shellVariables?: JsonObject;
	},
	node: DirectToolNode,
): Promise<void> {
	const toolId =
		node.kind === "ShellNode" ? "tool:shell.exec" : node.config.tool_name;
	if (!toolId) {
		failNode(input.deps.db, {
			node_run_id: input.nodeRunId,
			error: {
				code: "tool_node_missing_tool",
				message: `ToolNode ${node.graph_node_id} requires config.tool_name.`,
			},
			terminal_at: input.now(),
		});
		return;
	}
	const built =
		node.kind === "ShellNode"
			? shellNodeToolInput(node, input.shellVariables)
			: buildToolNodeInput(node, input.incoming);
	if (!built.ok) {
		failNode(input.deps.db, {
			node_run_id: input.nodeRunId,
			error: built.diagnostic,
			terminal_at: input.now(),
		});
		return;
	}
	const spec = input.deps.toolInvocationService.getSpec(toolId);
	if (node.kind === "ToolNode" && spec?.annotations?.deferred_completion) {
		failNode(input.deps.db, {
			node_run_id: input.nodeRunId,
			error: {
				code: "tool_node_deferred_completion_unsupported",
				message: `ToolNode ${node.graph_node_id} cannot invoke deferred-only Tool ${toolId}. Use its dedicated runtime owner instead.`,
			},
			terminal_at: input.now(),
		});
		return;
	}
	const policy =
		node.kind === "ShellNode"
			? checkShellAllowed(
					{ command: String((built.input as JsonObject).command ?? ""), cwd: node.config.cwd },
					{
						effectivePolicy: input.effectivePolicy,
						surface: "shell_node",
						flowRunId: input.flowRunId,
						nodeRunId: input.nodeRunId,
						graphNodeId: node.graph_node_id,
						actorId: "flow_runtime",
					},
				)
			: checkToolAllowed(
					toolId,
					{
						effectivePolicy: input.effectivePolicy,
						surface: "tool_node",
						flowRunId: input.flowRunId,
						nodeRunId: input.nodeRunId,
						graphNodeId: node.graph_node_id,
						actorId: "flow_runtime",
					},
					{
						mutating: toolSpecIsMutating(spec),
						runtimeAvailable: spec !== undefined,
					},
				);
	if (node.ability_request) {
		recordGuardPolicyDecision(input.deps.db, {
			node_run_id: input.nodeRunId,
			policy_id: node.ability_request.id,
			outcome: policy.allowed ? "allowed" : "denied",
			reason_code: policy.reasonCode,
			detail: {
				effective_policy_id: input.effectivePolicy.id,
				...(policy.evidence ?? {}),
			},
			created_at: input.now(),
		});
	}
	const cancellationScope = {
		flowRunId: input.flowRunId,
		nodeRunId: input.nodeRunId,
	};
	const recoveredToolInvocationId = readSuccessfulDirectToolInvocationId(
		input.deps.db,
		input.nodeRunId,
	);
	const cancellation =
		input.deps.modelCancellationRegistry?.toolTokenForNodeRun(cancellationScope);
	let execution: ToolInvocationExecution;
	try {
		const awaited = await awaitNodeExternalOperationOrDurableStop({
			db: input.deps.db,
			flowRunId: input.flowRunId,
			nodeRunId: input.nodeRunId,
			cancellation,
			operation: input.deps.toolInvocationService.execute({
				tool_id: toolId,
				input: built.input,
				surface: node.kind === "ShellNode" ? "shell_node" : "tool_node",
				provenance: directNodeToolProvenance(input, node),
				effectivePolicy: input.effectivePolicy,
				...(recoveredToolInvocationId
					? {
							tool_invocation_id: recoveredToolInvocationId,
							operation_id: recoveredToolInvocationId,
						}
					: {}),
				cancellation,
				...(policy.allowed
					? {}
					: {
							deny: {
								code: policy.reasonCode,
								message: policy.message,
								retryable: false as const,
							},
						}),
			}),
		});
		if (awaited.kind === "durably_stopped") return;
		assertSessionRuntimeOpen(input.deps.db);
		execution = awaited.value;
	} finally {
		input.deps.modelCancellationRegistry?.releaseNodeRunTool(cancellationScope);
	}
	if (flowRunIsTerminal(input.deps.db, input.flowRunId)) return;
	if (readNormalizedNodeStatus(input.deps.db, input.nodeRunId) === "ready") {
		await runSessionExecutionStart(input.deps.db, () => startNodeRun(input.deps.db, input.nodeRunId, input.now()), { stopped: () => sessionExecutionTargetStoppedSync(input.deps.db, { flow_run_id: input.flowRunId, node_run_id: input.nodeRunId }) });
	}
	if (!execution.result.ok) {
		failNode(input.deps.db, {
			node_run_id: input.nodeRunId,
			error: execution.result.error ?? {
				code: "tool_node_failed",
				message: execution.result.summary,
			},
			terminal_at: input.now(),
		});
		return;
	}
	// A command that exited non-zero is a result for an AINode, but a Graph step fails on it
	// unless the ShellNode says a following Decision or TypeScriptNode reads the exit code.
	const exitCode = toolId === "tool:shell.exec" ? shellResultExitCode(execution.result) : undefined;
	if (exitCode !== undefined && exitCode !== 0 && !(node.kind === "ShellNode" && node.config.nonzero_exit === "result")) {
		failNode(input.deps.db, {
			node_run_id: input.nodeRunId,
			error: {
				code: "shell_exit_nonzero",
				message: `${node.kind} ${node.graph_node_id}: the command exited with code ${exitCode}.\n${toolNodeResultText(execution.result).slice(-4000)}`,
			},
			terminal_at: input.now(),
		});
		return;
	}
	// The same `{ text, data? }` shape as an AINode result: `text` is the tool's
	// readable result (for a command, its output; exit code and timing are in data),
	// `data` its structured result for TypeScript.
	const readable = toolNodeResultText(execution.result);
	const candidateResultText = toolId === "tool:shell.exec" ? shellModelOutput(readable).trimEnd() : readable;
	const candidateValue: JsonValue = {
		text: candidateResultText,
		...(execution.result.structured !== undefined
			? { data: execution.result.structured }
			: {}),
	};
	const outputGuard = await evaluateOutputGuard({
		deps: input.deps,
		flowRunId: input.flowRunId,
		nodeRunId: input.nodeRunId,
		attempt: input.attempt,
		node,
		graph: input.graph,
		incoming: input.incoming,
		candidateResultText,
		candidateResultValue: candidateValue,
		effectivePolicy: input.effectivePolicy,
	});
	if (
		flowRunIsTerminal(input.deps.db, input.flowRunId) ||
		readNormalizedNodeStatus(input.deps.db, input.nodeRunId) !== "running"
	) {
		return;
	}
	assertSessionRuntimeOpen(input.deps.db);
	settleGuardedDirectNode(input.deps.db, {
		node_run_id: input.nodeRunId,
		guard_fact: outputGuard.fact,
		disposition: outputGuard.ok
			? { kind: "accepted", value: { kind: "json", value: candidateValue } }
			: {
					kind: "guard_rejected",
					error: {
						guard_id: "output_guard",
						message:
							outputGuard.result.reason ??
							`${node.kind} OutputGuard rejected the candidate.`,
					},
				},
		terminal_at: input.now(),
	});
}

export function readSuccessfulDirectToolInvocationId(
	db: StorageReader,
	nodeRunId: string,
): string | undefined {
	return (
		db.sqlite
			.prepare(`
				SELECT tool.tool_invocation_id
				FROM tool_invocations tool
				JOIN operations operation
				  ON operation.operation_id=tool.tool_invocation_id
				WHERE tool.direct_node_run_id=?
				  AND operation.operation_status='finished'
				  AND operation.outcome='success'
				ORDER BY operation.terminal_at DESC, tool.tool_invocation_id
				LIMIT 1
			`)
			.get(nodeRunId) as { tool_invocation_id: string } | undefined
	)?.tool_invocation_id;
}

export function directNodeToolProvenance(
	input: {
		deps: { db: SessionDbHandle };
		flowRunId: string;
		graphSnapshotId: string;
		nodeRunId: string;
	},
	node: Extract<
		GraphNode,
		{ kind: "InputNode" | "ToolNode" | "ShellNode" }
	>,
) {
	return {
		session_id: input.deps.db.session.session_id,
		actor_id: "flow_runtime",
		flow_run_id: input.flowRunId,
		node_run_id: input.nodeRunId,
		graph_version_id: input.graphSnapshotId,
		graph_node_id: node.graph_node_id,
	};
}

function flowRunIsTerminal(
	db: StorageReader,
	flowRunId: string,
): boolean {
	const status = readFlowRunStatus(db, flowRunId);
	return isTerminalFlowRunStatus(status ?? "");
}
