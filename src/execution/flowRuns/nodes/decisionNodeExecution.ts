import { visibleVariablesForNode, type GraphNode } from "../../../graph";
import { assertSessionRuntimeOpen } from "../../../storage";
import {
	completeDecisionNode,
	failTypeScriptNode,
	isTerminalFlowRunStatus,
	recordGuardFactsInTx,
	runSessionExecutionStart,
	sessionExecutionTargetStoppedSync,
	startTypeScriptExecution,
} from "../../../storage";
import { createTypeScriptExecutionService, type TypeScriptExecutionService } from "../../../typescriptExecution";
import { evaluateOutputGuard, typeScriptInputsWithTypedViews } from "./guardRuntime";
import { nodeExceptionValue } from "./nodeException";
import { selectDecisionEdge } from "./nodeRuntimeValues";
import { readFlowRun } from "../flowRunReaders";
import { readScopedFlowRunVariableValues } from "./flowVariableValues";
import type { NodeExecutionInput } from "./nodeExecutionInput";
import { incomingHandoffValue } from "./nodeIncomingResults";

export async function executeDecisionNode(
	input: NodeExecutionInput,
	node: Extract<GraphNode, { kind: "DecisionNode" }>,
): Promise<void> {
	const service = input.deps.typescript ?? createTypeScriptExecutionService();
	const cancellationScope = {
		flowRunId: input.flowRunId,
		nodeRunId: input.nodeRunId,
	};
	const cancellation =
		input.deps.modelCancellationRegistry?.toolTokenForNodeRun(
			cancellationScope,
		);
	const operation = await runSessionExecutionStart(input.deps.db, () => startTypeScriptExecution(input.deps.db, {
		node_run_id: input.nodeRunId,
		execution_kind: "decision",
		input: {
			incoming_result_ids: input.incoming.map((item) => item.nodeResultId),
		},
		created_at: input.now(),
	}), { stopped: () => sessionExecutionTargetStoppedSync(input.deps.db, { flow_run_id: input.flowRunId }) });
	let outcome: Awaited<
		ReturnType<TypeScriptExecutionService["runTypeScriptDecision"]>
	>;
	const visible = visibleVariablesForNode(node, input.graph.contract.variables);
	try {
		outcome = await service.runTypeScriptDecision({
			code: node.config.code,
			operationRef: {
				typescriptExecutionId: operation.typescript_execution_id,
				operationId: operation.typescript_execution_id,
			},
			compileBindings: {
				variables: visible.map(({ localName, type }) => ({
					name: localName,
					type,
				})),
				readableVariables: visible.map((variable) => variable.localName),
				writableVariables: [],
			},
			handoffText: input.incoming.at(-1)?.resultText,
			handoffValue: incomingHandoffValue(input.incoming),
			inputs: typeScriptInputsWithTypedViews(input.incoming, input.typedViews),
			variableSnapshot: readScopedFlowRunVariableValues(input.deps.db, input.flowRunId, node),
			cancellation,
		});
	} catch (error) {
		assertSessionRuntimeOpen(input.deps.db);
		if (
			isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")
		) {
			return;
		}
		failTypeScriptNode(input.deps.db, {
			typescript_execution_id: operation.typescript_execution_id,
			node_run_id: input.nodeRunId,
			outcome: "failure",
			diagnostics: nodeExceptionValue(error, {
				node_run_id: input.nodeRunId,
				graph_node_id: node.graph_node_id,
			}),
			terminal_at: input.now(),
		});
		return;
	} finally {
		input.deps.modelCancellationRegistry?.releaseNodeRunTool(cancellationScope);
	}
	assertSessionRuntimeOpen(input.deps.db);
	if (isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")) {
		return;
	}
	if (outcome.kind === "failed") {
		failTypeScriptNode(input.deps.db, {
			typescript_execution_id: operation.typescript_execution_id,
			node_run_id: input.nodeRunId,
			outcome: outcome.outcome,
			diagnostics: outcome.diagnostics,
			terminal_at: input.now(),
		});
		return;
	}
	const selected = selectDecisionEdge(
		input.graph.edges.filter(
			(edge) =>
				edge.from.graph_node_id === node.graph_node_id,
		),
		outcome.value,
	);
	if (!selected) {
		failTypeScriptNode(input.deps.db, {
			typescript_execution_id: operation.typescript_execution_id,
			node_run_id: input.nodeRunId,
			outcome: "invalid",
			diagnostics: {
				code: "decision_no_matching_edge",
				message: `Decision returned ${JSON.stringify(outcome.value)}, which matches no outgoing edge.`,
				decision_value: outcome.value,
			},
			terminal_at: input.now(),
		});
		return;
	}
	const outputGuard = await evaluateOutputGuard({
		deps: input.deps,
		flowRunId: input.flowRunId,
		nodeRunId: input.nodeRunId,
		attempt: input.attempt,
		node,
		graph: input.graph,
		incoming: input.incoming,
		candidateResultText: String(outcome.value),
		effectivePolicy: input.effectivePolicy,
	});
	assertSessionRuntimeOpen(input.deps.db);
	if (!outputGuard.ok) {
		failTypeScriptNode(input.deps.db, {
			typescript_execution_id: operation.typescript_execution_id,
			node_run_id: input.nodeRunId,
			outcome: "invalid",
			diagnostics: {
				guard_id: "output_guard",
				message:
					outputGuard.result.reason ??
					"DecisionNode OutputGuard rejected the candidate.",
			},
			terminal_at: input.now(),
			record_guard_facts: (tx, at) => {
				recordGuardFactsInTx(tx, { ...outputGuard.fact, created_at: at });
			},
		});
		return;
	}
	const passedGuardFact = outputGuard.fact;
	completeDecisionNode(input.deps.db, {
		typescript_execution_id: operation.typescript_execution_id,
		node_run_id: input.nodeRunId,
		decision_value: outcome.value,
		selected_edge_id: selected.edge_id,
		...(input.incoming.at(-1)?.nodeResultId ? { handoff_result_id: input.incoming.at(-1)?.nodeResultId } : {}),
		diagnostics: outcome.diagnostics,
		terminal_at: input.now(),
		...(passedGuardFact
			? {
					record_guard_facts: (tx, at) => {
						recordGuardFactsInTx(tx, {
							...passedGuardFact,
							created_at: at,
						});
					},
				}
			: {}),
	});
}
