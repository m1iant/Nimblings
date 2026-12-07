import { assertSessionRuntimeOpen } from "../../../storage";
import {
	type EffectiveAbilityPolicy,
	flowVariableValueSizeViolation,
	isJsonSafe,
	type JsonValue,
} from "../../../core";
import { type GraphNode, type GraphDefinition, graphExecutionPlan } from "../../../graph";
import { checkVariableAccessAllowed } from "../../../abilityPolicy";
import {
	completeTypeScriptNode,
	failTypeScriptNode,
	isTerminalFlowRunStatus,
	runSessionExecutionStart,
	sessionExecutionTargetStoppedSync,
	startTypeScriptExecution,
} from "../../../storage";
import { createTypeScriptExecutionService, type TypeScriptExecutionService } from "../../../typescriptExecution";
import {
	evaluateOutputGuard,
	guardFactRecorder,
	typeScriptInputsWithTypedViews,
} from "./guardRuntime";
import { nodeExceptionValue } from "./nodeException";
import { describeJsonValueType, graphVariableValueMatchesType } from "./nodeRuntimeValues";
import { configuredVariableNames, readFlowRun } from "../flowRunReaders";
import { readFlowRunVariableValues } from "./flowVariableValues";
import type { NodeExecutionInput } from "./nodeExecutionInput";
import { incomingHandoffValue, withBranchOutcomes } from "./nodeIncomingResults";
import { parseForkResult } from "../parallelBranchRuntime";

export async function executeTypeScriptNode(
	input: NodeExecutionInput,
	node: Extract<GraphNode, { kind: "TypeScriptNode" }>,
): Promise<void> {
	const service: TypeScriptExecutionService =
		input.deps.typescript ?? createTypeScriptExecutionService();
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
		input: {
			incoming_result_ids: input.incoming.map((item) => item.nodeResultId),
		},
		created_at: input.now(),
	}), { stopped: () => sessionExecutionTargetStoppedSync(input.deps.db, { flow_run_id: input.flowRunId }) });
	const variableSnapshot = readFlowRunVariableValues(
		input.deps.db,
		input.flowRunId,
		new Set(
			configuredVariableNames(
				node.config.reads_variables,
				input.graph.contract.variables,
			),
		),
	);
	let outcome: Awaited<
		ReturnType<TypeScriptExecutionService["runTypeScriptNode"]>
	>;
	try {
		outcome = await service.runTypeScriptNode({
			code: node.config.code ?? "",
			operationRef: {
				typescriptExecutionId: operation.typescript_execution_id,
				operationId: operation.typescript_execution_id,
			},
			compileBindings: {
				variables: input.graph.contract.variables.map(({ name, type }) => ({
					name,
					type,
				})),
				readableVariables: node.config.reads_variables,
				writableVariables: node.config.writes_variables,
			},
			handoffText: input.incoming.at(-1)?.resultText,
			handoffValue: incomingHandoffValue(input.incoming),
			inputs: withBranchOutcomes(
				{ db: input.deps.db, flowRunId: input.flowRunId, graph: input.graph, node },
				typeScriptInputsWithTypedViews(input.incoming, input.typedViews),
			),
			variableSnapshot,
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
	if (outcome.kind === "succeeded") {
		const writes = validateTypeScriptVariableWrites({
			node,
			graph: input.graph,
			effectivePolicy: input.effectivePolicy,
			flowRunId: input.flowRunId,
			nodeRunId: input.nodeRunId,
			writes: outcome.requestedVariableWrites,
		});
		if (!writes.ok) {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: writes.outcome,
				diagnostics: writes.diagnostics,
				terminal_at: input.now(),
			});
			return;
		}
		// A fork returns each branch its share; anything else stops it here, before any branch starts.
		const forkSection = graphExecutionPlan(input.graph).sections.byFork.get(node.graph_node_id);
		const fork = forkSection ? parseForkResult(outcome.resultText, forkSection) : undefined;
		if (fork && !fork.ok) {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: "invalid",
				diagnostics: [{ code: "PARALLEL_FORK_RESULT_INVALID", severity: "error", message: fork.message }],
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
			candidateResultText: outcome.resultText,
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
						"TypeScriptNode OutputGuard rejected the candidate.",
				},
				terminal_at: input.now(),
				record_guard_facts: guardFactRecorder(outputGuard.fact),
			});
			return;
		}
		const passedGuardFact = outputGuard.fact;
		completeTypeScriptNode(input.deps.db, {
			typescript_execution_id: operation.typescript_execution_id,
			flow_run_id: input.flowRunId,
			node_run_id: input.nodeRunId,
			result_text: outcome.resultText,
			...(fork?.ok ? { result_value: fork.shares } : {}),
			variable_writes: outcome.requestedVariableWrites,
			diagnostics: outcome.diagnostics,
			terminal_at: input.now(),
			...(passedGuardFact
				? {
						record_guard_facts: guardFactRecorder(passedGuardFact),
					}
				: {}),
		});
		return;
	}
	failTypeScriptNode(input.deps.db, {
		typescript_execution_id: operation.typescript_execution_id,
		node_run_id: input.nodeRunId,
		outcome: outcome.outcome,
		diagnostics: outcome.diagnostics,
		terminal_at: input.now(),
	});
}

function validateTypeScriptVariableWrites(input: {
	node: Extract<GraphNode, { kind: "TypeScriptNode" }>;
	graph: GraphDefinition;
	effectivePolicy: EffectiveAbilityPolicy;
	flowRunId: string;
	nodeRunId: string;
	writes: readonly { name: string; value: JsonValue }[];
}):
	| { ok: true }
	| {
			ok: false;
			outcome: "denied" | "invalid";
			diagnostics: JsonValue;
	  } {
	const declarations = new Map(
		input.graph.contract.variables.map((variable) => [variable.name, variable]),
	);
	const writableNames = new Set(
		configuredVariableNames(
			input.node.config.writes_variables,
			input.graph.contract.variables,
		),
	);
	for (const write of input.writes) {
		const policy = checkVariableAccessAllowed(
			{ action: "write", variableName: write.name },
			{
				effectivePolicy: input.effectivePolicy,
				surface: "flow_variable",
				flowRunId: input.flowRunId,
				nodeRunId: input.nodeRunId,
				graphNodeId: input.node.graph_node_id,
			},
		);
		if (!policy.allowed) {
			return {
				ok: false,
				outcome: "denied",
				diagnostics: {
					code: "FLOW_VARIABLE_WRITE_POLICY_DENIED",
					message: policy.message,
					reason_code: policy.reasonCode,
					...(policy.evidence ?? {}),
				},
			};
		}
		const declaration = declarations.get(write.name);
		if (!declaration) {
			return {
				ok: false,
				outcome: "invalid",
				diagnostics: {
					code: "FLOW_VARIABLE_WRITE_UNDECLARED",
					message: `TypeScriptNode ${input.node.graph_node_id} tried to write undeclared Graph Variable ${write.name}`,
					variable_name: write.name,
				},
			};
		}
		const sizeViolation = flowVariableValueSizeViolation(write.value, write.name);
		if (sizeViolation) {
			return {
				ok: false,
				outcome: "invalid",
				diagnostics: {
					code: "FLOW_VARIABLE_VALUE_TOO_LARGE",
					message: `TypeScriptNode ${input.node.graph_node_id}: ${sizeViolation}`,
					variable_name: write.name,
				},
			};
		}
		if (!writableNames.has(write.name)) {
			return {
				ok: false,
				outcome: "invalid",
				diagnostics: {
					code: "FLOW_VARIABLE_WRITE_NOT_DECLARED_BY_NODE",
					message: `TypeScriptNode ${input.node.graph_node_id} did not declare write access for Graph Variable ${write.name}`,
					variable_name: write.name,
				},
			};
		}
		if (!isJsonSafe(write.value)) {
			return {
				ok: false,
				outcome: "invalid",
				diagnostics: {
					code: "FLOW_VARIABLE_WRITE_NOT_JSON_SAFE",
					message: `TypeScriptNode ${input.node.graph_node_id} returned a non JSON-safe value for Graph Variable ${write.name}`,
					variable_name: write.name,
				},
			};
		}
		if (!graphVariableValueMatchesType(declaration, write.value)) {
			return {
				ok: false,
				outcome: "invalid",
				diagnostics: {
					code: "FLOW_VARIABLE_WRITE_TYPE_MISMATCH",
					message: `Graph Variable ${write.name} expects ${declaration.type}, received ${describeJsonValueType(write.value)}`,
					variable_name: write.name,
				},
			};
		}
	}
	return { ok: true };
}
