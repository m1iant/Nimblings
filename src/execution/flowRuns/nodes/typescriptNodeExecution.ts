import { assertSessionRuntimeOpen } from "../../../storage";
import {
	type EffectiveAbilityPolicy,
	flowVariableValueSizeViolation,
	isJsonSafe,
	type JsonValue,
} from "../../../core";
import {
	type GraphNode,
	type GraphDefinition,
	type GraphNodeSubgraphBoundary,
	graphExecutionPlan,
	visibleVariablesForNode,
	resolveStorageVariableName,
} from "../../../graph";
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
import { readScopedFlowRunVariableValues } from "./flowVariableValues";
import type { NodeExecutionInput } from "./nodeExecutionInput";
import { incomingHandoffValue, withBranchOutcomes } from "./nodeIncomingResults";
import { incomingResultPlainValue } from "./aiNodeIncoming";
import { parseForkResult } from "../parallelBranchRuntime";

export async function executeTypeScriptNode(
	input: NodeExecutionInput,
	node: Extract<GraphNode, { kind: "TypeScriptNode" }>,
): Promise<void> {
	if (node.subgraph_boundary?.role === "enter") {
		await executeSubgraphEnterNode(input, node, node.subgraph_boundary);
		return;
	}
	if (node.subgraph_boundary?.role === "exit") {
		await executeSubgraphExitNode(input, node, node.subgraph_boundary);
		return;
	}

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

	// Synthetic terminal relays carry typed results without executing user code.
	if (node.subgraph_origin?.end_relay) {
		input.deps.modelCancellationRegistry?.releaseNodeRunTool(cancellationScope);
		const source = input.incoming.at(-1);
		completeTypeScriptNode(input.deps.db, {
			typescript_execution_id: operation.typescript_execution_id,
			flow_run_id: input.flowRunId,
			node_run_id: input.nodeRunId,
			result_text: source?.resultText ?? "",
			...(source && source.value.kind !== "text" ? { result_value: incomingResultPlainValue(source.value) } : {}),
			variable_writes: [],
			terminal_at: input.now(),
		});
		return;
	}

	const visible = visibleVariablesForNode(node, input.graph.contract.variables);
	const visibleAsDecls = visible.map(({ localName, type }) => ({ name: localName, type }));
	const readableLocalNames = new Set(
		configuredVariableNames(node.config.reads_variables, visibleAsDecls),
	);
	const variableSnapshot = readScopedFlowRunVariableValues(
		input.deps.db,
		input.flowRunId,
		node,
		readableLocalNames,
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
				variables: visibleAsDecls,
				readableVariables: node.config.reads_variables?.length
					? node.config.reads_variables
					: visibleAsDecls.map((v) => v.name),
				writableVariables: node.config.writes_variables?.length
					? node.config.writes_variables
					: visibleAsDecls.map((v) => v.name),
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
		const writes = validateAndMapTypeScriptVariableWrites({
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
			variable_writes: writes.storageWrites,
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

async function executeSubgraphEnterNode(
	input: NodeExecutionInput,
	node: Extract<GraphNode, { kind: "TypeScriptNode" }>,
	boundary: Extract<GraphNodeSubgraphBoundary, { role: "enter" }>,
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
			subgraph_boundary: {
				role: "enter",
				call_site_id: boundary.call_site_id,
				target_graph_id: boundary.target_graph_id,
				target_preview_id: boundary.target_preview_id,
			},
		},
		created_at: input.now(),
	}), { stopped: () => sessionExecutionTargetStoppedSync(input.deps.db, { flow_run_id: input.flowRunId }) });

	let initialVariables: Record<string, JsonValue> = {};
	let diagnostics: JsonValue = [];
	if (boundary.has_prepare) {
		const visible = visibleVariablesForNode(node, input.graph.contract.variables);
		const visibleAsDecls = visible.map(({ localName, type }) => ({ name: localName, type }));
		const readableLocalNames = new Set(
			configuredVariableNames(node.config.reads_variables, visibleAsDecls),
		);
		const variableSnapshot = readScopedFlowRunVariableValues(
			input.deps.db,
			input.flowRunId,
			node,
			readableLocalNames,
		);
		const runPrepare =
			service.runSubgraphPrepare ?? createTypeScriptExecutionService().runSubgraphPrepare!;
		let outcome: Awaited<ReturnType<typeof runPrepare>>;
		try {
			outcome = await runPrepare({
				code: node.config.code ?? "return {};",
				operationRef: {
					typescriptExecutionId: operation.typescript_execution_id,
					operationId: operation.typescript_execution_id,
				},
				compileBindings: {
					variables: visibleAsDecls,
					readableVariables: node.config.reads_variables?.length
						? node.config.reads_variables
						: visibleAsDecls.map((v) => v.name),
					writableVariables: [],
					targetVariables: boundary.target_variables.map((item) => ({
						name: item.local_name,
						type: item.type,
					})),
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
			if (isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")) return;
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
		if (isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")) return;
		if (outcome.kind !== "succeeded") {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: outcome.outcome,
				diagnostics: outcome.diagnostics,
				terminal_at: input.now(),
			});
			return;
		}
		initialVariables = outcome.initialVariables;
		diagnostics = outcome.diagnostics;
	} else {
		input.deps.modelCancellationRegistry?.releaseNodeRunTool(cancellationScope);
	}

	assertSessionRuntimeOpen(input.deps.db);
	if (isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")) return;

	// Validate every key/value returned by prepare against target subgraph's declared variables.
	const targetByLocal = new Map(
		boundary.target_variables.map((item) => [item.local_name, item] as const),
	);
	for (const [key, value] of Object.entries(initialVariables)) {
		const targetVar = targetByLocal.get(key);
		if (!targetVar) {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: "invalid",
				diagnostics: {
					code: "SUBGRAPH_PREPARE_UNKNOWN_VARIABLE",
					message: `GraphCall ${boundary.call_site_id} prepare returned undeclared subgraph variable "${key}" for ${boundary.target_graph_name} (${boundary.target_preview_id}).`,
					variable_name: key,
					call_site_id: boundary.call_site_id,
					target_preview_id: boundary.target_preview_id,
				},
				terminal_at: input.now(),
			});
			return;
		}
		if (!isJsonSafe(value)) {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: "invalid",
				diagnostics: {
					code: "SUBGRAPH_PREPARE_NOT_JSON_SAFE",
					message: `GraphCall ${boundary.call_site_id} prepare returned non JSON-safe value for subgraph variable "${key}".`,
					variable_name: key,
				},
				terminal_at: input.now(),
			});
			return;
		}
		const sizeViolation = flowVariableValueSizeViolation(value, key);
		if (sizeViolation) {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: "invalid",
				diagnostics: {
					code: "FLOW_VARIABLE_VALUE_TOO_LARGE",
					message: `GraphCall ${boundary.call_site_id} prepare: ${sizeViolation}`,
					variable_name: key,
				},
				terminal_at: input.now(),
			});
			return;
		}
		if (!graphVariableValueMatchesType({ name: targetVar.local_name, type: targetVar.type }, value)) {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: "invalid",
				diagnostics: {
					code: "SUBGRAPH_PREPARE_TYPE_MISMATCH",
					message: `GraphCall ${boundary.call_site_id} prepare variable "${key}" expects ${targetVar.type}, received ${describeJsonValueType(value)}.`,
					variable_name: key,
				},
				terminal_at: input.now(),
			});
			return;
		}
	}

	const storageWrites: Array<{ name: string; value: JsonValue }> = [];
	const storageUnsets: string[] = [];
	if (boundary.variable_scope_mode === "visit") {
		for (const targetVar of boundary.target_variables) {
			if (Object.hasOwn(initialVariables, targetVar.local_name)) {
				storageWrites.push({
					name: targetVar.storage_name,
					value: initialVariables[targetVar.local_name]!,
				});
			} else if (targetVar.initial !== undefined) {
				storageWrites.push({
					name: targetVar.storage_name,
					value: targetVar.initial,
				});
			} else {
				storageUnsets.push(targetVar.storage_name);
			}
		}
		for (const nestedVar of boundary.nested_reset_variables ?? []) {
			if (nestedVar.initial !== undefined) {
				storageWrites.push({ name: nestedVar.storage_name, value: nestedVar.initial });
			} else {
				storageUnsets.push(nestedVar.storage_name);
			}
		}
	} else {
		for (const [key, value] of Object.entries(initialVariables)) {
			const targetVar = targetByLocal.get(key)!;
			storageWrites.push({ name: targetVar.storage_name, value });
		}
	}

	completeTypeScriptNode(input.deps.db, {
		typescript_execution_id: operation.typescript_execution_id,
		flow_run_id: input.flowRunId,
		node_run_id: input.nodeRunId,
		result_text: "",
		variable_writes: storageWrites,
		...(storageUnsets.length > 0 ? { variable_unsets: storageUnsets } : {}),
		diagnostics,
		terminal_at: input.now(),
	});
}

async function executeSubgraphExitNode(
	input: NodeExecutionInput,
	node: Extract<GraphNode, { kind: "TypeScriptNode" }>,
	boundary: Extract<GraphNodeSubgraphBoundary, { role: "exit" }>,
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
			subgraph_boundary: {
				role: "exit",
				call_site_id: boundary.call_site_id,
				target_graph_id: boundary.target_graph_id,
				target_preview_id: boundary.target_preview_id,
			},
		},
		created_at: input.now(),
	}), { stopped: () => sessionExecutionTargetStoppedSync(input.deps.db, { flow_run_id: input.flowRunId }) });

	const source = input.incoming.at(-1);
	const sourceResultText = source?.resultText ?? "";
	const sourceResultValue: JsonValue = source ? incomingResultPlainValue(source.value) : "";

	let finalResultText = sourceResultText;
	let finalResultValue: JsonValue | undefined =
		source?.value.kind === "json"
			? source.value.value
			: source?.value.kind === "artifact"
				? { artifact_id: source.value.artifact_id }
				: undefined;
	let requestedWrites: readonly { name: string; value: JsonValue }[] = [];
	let diagnostics: JsonValue = [];

	if (boundary.has_receive) {
		const visible = visibleVariablesForNode(node, input.graph.contract.variables);
		const visibleAsDecls = visible.map(({ localName, type }) => ({ name: localName, type }));
		const readableLocalNames = new Set(
			configuredVariableNames(node.config.reads_variables, visibleAsDecls),
		);
		const variableSnapshot = readScopedFlowRunVariableValues(
			input.deps.db,
			input.flowRunId,
			node,
			readableLocalNames,
		);
		const runReceive =
			service.runSubgraphReceive ?? createTypeScriptExecutionService().runSubgraphReceive!;
		let outcome: Awaited<ReturnType<typeof runReceive>>;
		try {
			outcome = await runReceive({
				code: node.config.code ?? "return ctx.result;",
				operationRef: {
					typescriptExecutionId: operation.typescript_execution_id,
					operationId: operation.typescript_execution_id,
				},
				compileBindings: {
					variables: visibleAsDecls,
					readableVariables: node.config.reads_variables?.length
						? node.config.reads_variables
						: visibleAsDecls.map((v) => v.name),
					writableVariables: node.config.writes_variables?.length
						? node.config.writes_variables
						: visibleAsDecls.map((v) => v.name),
				},
				handoffText: sourceResultText,
				handoffValue: sourceResultValue,
				inputs: withBranchOutcomes(
					{ db: input.deps.db, flowRunId: input.flowRunId, graph: input.graph, node },
					typeScriptInputsWithTypedViews(input.incoming, input.typedViews),
				),
				variableSnapshot,
				cancellation,
			});
		} catch (error) {
			assertSessionRuntimeOpen(input.deps.db);
			if (isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")) return;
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
		if (isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")) return;
		if (outcome.kind !== "succeeded") {
			failTypeScriptNode(input.deps.db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: input.nodeRunId,
				outcome: outcome.outcome,
				diagnostics: outcome.diagnostics,
				terminal_at: input.now(),
			});
			return;
		}
		finalResultText =
			typeof outcome.resultValue === "string"
				? outcome.resultValue
				: JSON.stringify(outcome.resultValue);
		finalResultValue =
			typeof outcome.resultValue === "string" ? undefined : outcome.resultValue;
		requestedWrites = outcome.requestedVariableWrites;
		diagnostics = outcome.diagnostics;
	} else {
		input.deps.modelCancellationRegistry?.releaseNodeRunTool(cancellationScope);
	}

	assertSessionRuntimeOpen(input.deps.db);
	if (isTerminalFlowRunStatus(readFlowRun(input.deps.db, input.flowRunId)?.status ?? "")) return;

	const writes = validateAndMapTypeScriptVariableWrites({
		node,
		graph: input.graph,
		effectivePolicy: input.effectivePolicy,
		flowRunId: input.flowRunId,
		nodeRunId: input.nodeRunId,
		writes: requestedWrites,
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

	const outputGuard = await evaluateOutputGuard({
		deps: input.deps,
		flowRunId: input.flowRunId,
		nodeRunId: input.nodeRunId,
		attempt: input.attempt,
		node,
		graph: input.graph,
		incoming: input.incoming,
		candidateResultText: finalResultText,
		candidateResultValue: finalResultValue ?? finalResultText,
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
					"GraphCall OutputGuard rejected the subgraph result.",
			},
			terminal_at: input.now(),
			record_guard_facts: guardFactRecorder(outputGuard.fact),
		});
		return;
	}

	completeTypeScriptNode(input.deps.db, {
		typescript_execution_id: operation.typescript_execution_id,
		flow_run_id: input.flowRunId,
		node_run_id: input.nodeRunId,
		result_text: finalResultText,
		...(finalResultValue !== undefined ? { result_value: finalResultValue } : {}),
		variable_writes: writes.storageWrites,
		diagnostics,
		terminal_at: input.now(),
		...(outputGuard.fact
			? { record_guard_facts: guardFactRecorder(outputGuard.fact) }
			: {}),
	});
}

function validateAndMapTypeScriptVariableWrites(input: {
	node: Extract<GraphNode, { kind: "TypeScriptNode" }>;
	graph: GraphDefinition;
	effectivePolicy: EffectiveAbilityPolicy;
	flowRunId: string;
	nodeRunId: string;
	writes: readonly { name: string; value: JsonValue }[];
}):
	| { ok: true; storageWrites: Array<{ name: string; value: JsonValue }> }
	| {
			ok: false;
			outcome: "denied" | "invalid";
			diagnostics: JsonValue;
	  } {
	const visible = visibleVariablesForNode(input.node, input.graph.contract.variables);
	const declarations = new Map(
		visible.map((variable) => [variable.localName, variable] as const),
	);
	const writableNames = new Set(
		configuredVariableNames(
			input.node.config.writes_variables,
			visible.map(({ localName, type }) => ({ name: localName, type })),
		),
	);
	const storageWrites: Array<{ name: string; value: JsonValue }> = [];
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
		const storageName = resolveStorageVariableName(input.node, write.name);
		if (!declaration || !storageName) {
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
		if (!graphVariableValueMatchesType({ name: declaration.localName, type: declaration.type }, write.value)) {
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
		storageWrites.push({ name: storageName, value: write.value });
	}
	return { ok: true, storageWrites };
}
