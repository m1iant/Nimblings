import { readOutstandingGuardRecheckIdsSync } from "../../../storage";
import { checkNodeWorkAdmissionSync, readNodeWorkCountSync } from "../../../storage";
import { GUARD_FEEDBACK_PROMPT, TRUNCATED_CONTEXT_TEXT } from "../../../prompts";
import {
	runSessionGuard,
	sessionExecutionTargetStoppedSync,
} from "../../../storage";
import type { IncomingResult } from "../../../graph";
import { incomingResultPlainValue } from "./aiNodeIncoming";
import {
	type EffectiveAbilityPolicy,
	type JsonValue,
	safeStringPrefix,
} from "../../../core";
import { visibleVariablesForNode, type GraphNode, type GraphDefinition } from "../../../graph";
import {
	createGuardRunner,
	type GuardCheckResult,
	type GuardRunner,
	type GuardRuntimeContext,
	type GuardTypedView,
	type TypeScriptGuardCheckerExecutor,
} from "../../../guards";
import {
	planGuardRepairInTx,
	type GuardRepairPlan,
} from "../../../storage";
import { recordGuardFactsInTx } from "../../../storage";
import type { RecordGuardFactsInput, SessionDbHandle, StorageTransaction } from "../../../storage";
import type { TypeScriptInputValue } from "../../../typescriptExecution";
import {
	createTypeScriptExecutionService,
	type TypeScriptExecutionService,
} from "../../../typescriptExecution";
import { DEFAULT_RUNTIME_LIMITS } from "../../constants";
import { readScopedFlowRunVariableValues } from "./flowVariableValues";
import type { ExecutionIdSource, ExecutionLimits } from "../../types";
import { locateNodeException } from "./nodeException";

export type GuardRuntimeDeps = {
	db: SessionDbHandle;
	ids?: ExecutionIdSource;
	guard?: GuardRunner;
	typescript?: TypeScriptExecutionService;
	runtimeLimits?: Partial<ExecutionLimits>;
};

type OutputGuardEvaluation =
	| { ok: true; fact?: RecordGuardFactsInput }
	| {
			ok: false;
			fact: RecordGuardFactsInput;
			result: GuardCheckResult;
			repairPlan?: GuardRepairPlan;
			repairPrompt?: string;
	  };

export async function evaluateOutputGuard(input: {
	deps: GuardRuntimeDeps;
	flowRunId: string;
	nodeRunId: string;
	attempt: number;
	node: GraphNode;
	graph: GraphDefinition;
	incoming: readonly IncomingResult[];
	candidateResultText: string;
	/** The full candidate value (for example an AINode's `{ text, data? }`) for typescript_guard `ctx.handoff`; defaults to the text. */
	candidateResultValue?: JsonValue;
	effectivePolicy: EffectiveAbilityPolicy;
}): Promise<OutputGuardEvaluation> {
	if (!input.node.output_guard) return { ok: true };
	const context = guardContext(
		input.incoming,
		input.candidateResultText,
		input.candidateResultValue ?? input.candidateResultText,
	);
	let result: GuardCheckResult;
	try {
		result = await (
			input.deps.guard ?? createGuardRunner()
		).evaluateExpressionAsync({
			expression: input.node.output_guard.expression,
			context,
			executeTypeScriptGuard: typeScriptGuardExecutor({
				deps: input.deps,
				flowRunId: input.flowRunId,
				nodeRunId: input.nodeRunId,
				attempt: input.attempt,
				node: input.node,
				graph: input.graph,
				effectivePolicy: input.effectivePolicy,
			}),
		});
	} catch (error) {
		throw locateNodeException(error, {
			node_run_id: input.nodeRunId,
			graph_node_id: input.node.graph_node_id,
			guard_id: "output_guard",
		});
	}
	if (result.ok) {
		return {
			ok: true,
			fact: guardFact(input.nodeRunId, "output_guard", result),
		};
	}
	let repairPlan: GuardRepairPlan | undefined;
	if (input.node.kind === "AINode") {
		repairPlan = input.deps.db.transaction((tx) => {
			const count = readNodeWorkCountSync(tx,input.flowRunId).execution_count;
			if(checkNodeWorkAdmissionSync(tx,{flow_run_id:input.flowRunId,graph_node_id:input.node.graph_node_id,additional_failure:1,max_flow_entries:input.deps.runtimeLimits?.maxNodeRunsPerFlowRun}))return undefined;
			const limit=input.deps.runtimeLimits?.maxNodeRunsPerFlowRun??DEFAULT_RUNTIME_LIMITS.maxNodeRunsPerFlowRun;
			if (
				limit!==null &&
				count +
					1 +
					readOutstandingGuardRecheckIdsSync(tx, input.flowRunId).size >
				limit
			)
				return undefined;
			return planGuardRepairInTx(tx, {
				flow_run_id: input.flowRunId,
				source_graph_node_id: input.node.graph_node_id,
				max_repair_attempts:
					input.deps.runtimeLimits?.maxRepairAttemptsPerNode ??
					DEFAULT_RUNTIME_LIMITS.maxRepairAttemptsPerNode,
			});
		});
	}
	const persisted = guardResultForPersistence(result, {
		selected: Boolean(repairPlan),
		kind: input.node.kind === "AINode" ? "repair_current_node" : "fail_node",
		targetGraphNodeId: input.node.graph_node_id,
		sourceGraphNodeId:
			input.node.kind === "AINode" ? input.node.graph_node_id : undefined,
		repairAttempt: repairPlan?.repair_attempt,
	});
	return {
		ok: false,
		result,
		fact: guardFact(input.nodeRunId, "output_guard", persisted),
		...(repairPlan
			? {
					repairPlan,
					repairPrompt: repairPrompt({
						guardId: "output_guard",
						result,
						sourceGraphNodeId: input.node.graph_node_id,
						targetGraphNodeId: input.node.graph_node_id,
					}),
				}
			: {}),
	};
}

export function typeScriptGuardExecutor(input: {
	deps: GuardRuntimeDeps;
	flowRunId: string;
	nodeRunId: string;
	attempt: number;
	node: GraphNode;
	graph: GraphDefinition;
	effectivePolicy: EffectiveAbilityPolicy;
}): TypeScriptGuardCheckerExecutor {
	return async (checker, context) => {
		const service = input.deps.typescript ?? createTypeScriptExecutionService();
		const id =
			input.deps.ids?.next("guard_typescript") ??
			`guard_typescript_${input.nodeRunId}`;
		const visible = visibleVariablesForNode(input.node, input.graph.contract.variables);
		const outcome = await runSessionGuard(
			input.deps.db,
			() =>
				service.runTypeScriptGuard({
					code: checker.code,
					operationRef: { typescriptExecutionId: id, operationId: id },
					compileBindings: {
						variables: visible.map(({ localName, type }) => ({
							name: localName,
							type,
						})),
						readableVariables: visible.map((variable) => variable.localName),
						writableVariables: [],
					},
					handoffText: context.controlHandoffText,
					handoffValue: context.controlHandoffValue,
					inputs: typeScriptInputsFromGuardContext(context),
					variableSnapshot: readScopedFlowRunVariableValues(input.deps.db, input.flowRunId, input.node),
					timeoutMs: checker.timeout_ms,
				}),
			{
				stopped: () =>
					sessionExecutionTargetStoppedSync(input.deps.db, {
						flow_run_id: input.flowRunId,
					}),
			},
		);
		if (outcome.kind === "succeeded") return outcome.result;
		throw Object.assign(
			new Error(
				outcome.diagnostics.map((item) => item.message).join("\n") ||
					"TypeScript Guard execution failed.",
			),
			{ diagnostics: outcome.diagnostics, logs: outcome.logs },
		);
	};
}

export function guardContext(
	incoming: readonly IncomingResult[],
	controlHandoffText?: string,
	controlHandoffValue?: JsonValue,
): GuardRuntimeContext {
	return {
		controlHandoffText,
		controlHandoffValue,
		dataInputs: incoming.map((item) => ({
			sourceNodeId: item.sourceNodeId,
			edgeId: item.edgeId,
			inputName: item.inputName,
			nodeResultId: item.nodeResultId,
			text: item.resultText,
			value: incomingResultPlainValue(item.value),
		})),
	};
}

export function typeScriptInputsWithTypedViews(
	incoming: readonly IncomingResult[],
	typedViews: readonly GuardTypedView[],
): Record<string, TypeScriptInputValue> {
	const result: Record<string, TypeScriptInputValue> = Object.fromEntries(
		incoming.map((item) => [
			item.inputName ?? item.sourceNodeId,
			{
				sourceNodeId: item.sourceNodeId,
				text: item.resultText,
				value: incomingResultPlainValue(item.value),
			},
		]),
	);
	for (const view of typedViews) {
		const existing = result[view.name];
		if (!existing) continue;
		if (view.value_kind === "json") existing.json = view.value;
		if (view.value_kind === "enum") existing.enum = String(view.value);
		if (view.value_kind === "regex_match") {
			existing.regex_match = view.value;
		}
	}
	return result;
}

export function persistedGuardFailureWithRepair(input: {
	result: GuardCheckResult;
	plan?: GuardRepairPlan;
	guardId: "incoming_contract" | "input_guard";
	targetGraphNodeId: string;
}): JsonValue {
	return guardResultForPersistence(input.result, {
		includeActual: true,
		selected: Boolean(input.plan),
		kind: input.plan ? "repair_predecessor" : "fail_node",
		targetGraphNodeId: input.targetGraphNodeId,
		sourceGraphNodeId: input.result.failing_input?.source_node_id,
		repairAttempt: input.plan?.repair_attempt,
	});
}

export function guardRepairPrompt(input: {
	guardId: string;
	result: GuardCheckResult;
	plan: GuardRepairPlan;
	targetGraphNodeId: string;
}): string {
	return repairPrompt({
		guardId: input.guardId,
		result: input.result,
		sourceGraphNodeId: input.plan.source_graph_node_id,
		targetGraphNodeId: input.targetGraphNodeId,
	});
}

/** The settlement callback that records one Guard fact with the settlement time. */
export function guardFactRecorder(
	fact: RecordGuardFactsInput,
): (tx: StorageTransaction, at: string) => void {
	return (tx, at) => {
		recordGuardFactsInTx(tx, { ...fact, created_at: at });
	};
}

function guardFact(
	nodeRunId: string,
	guardId: string,
	result: GuardCheckResult | JsonValue,
): RecordGuardFactsInput {
	return {
		node_run_id: nodeRunId,
		guard_id: guardId,
		outcome: (result as GuardCheckResult).ok === true ? "passed" : "failed",
		result: result as JsonValue,
	};
}

function guardResultForPersistence(
	result: GuardCheckResult,
	repair: {
		includeActual?: boolean;
		selected: boolean;
		kind: "repair_current_node" | "repair_predecessor" | "fail_node";
		targetGraphNodeId: string;
		sourceGraphNodeId?: string;
		repairAttempt?: number;
	},
): JsonValue {
	const failing = result.failing_input;
	return {
		ok: false,
		...(result.reason !== undefined ? { reason: result.reason } : {}),
		...(repair.includeActual && result.actual !== undefined
			? { actual: result.actual }
			: {}),
		...(result.repair_hint !== undefined
			? { repair_hint: result.repair_hint }
			: {}),
		...(result.expected !== undefined ? { expected: result.expected } : {}),
		...(failing
			? {
					failing_input: {
						...(failing.source_node_id
							? { source_node_id: failing.source_node_id }
							: {}),
						...(failing.edge_id ? { edge_id: failing.edge_id } : {}),
						...(failing.input_name ? { input_name: failing.input_name } : {}),
					},
				}
			: {}),
		repair: {
			selected: repair.selected,
			kind: repair.kind,
			target_graph_node_id: repair.targetGraphNodeId,
			...(repair.sourceGraphNodeId
				? { source_graph_node_id: repair.sourceGraphNodeId }
				: {}),
			...(repair.repairAttempt ? { repair_attempt: repair.repairAttempt } : {}),
		},
	};
}

function repairPrompt(input: {
	guardId: string;
	result: GuardCheckResult;
	sourceGraphNodeId: string;
	targetGraphNodeId: string;
}): string {
	const excerpt = (value: string) =>
		value.length > 2048
			? TRUNCATED_CONTEXT_TEXT(safeStringPrefix(value, 2036))
			: value;
	return GUARD_FEEDBACK_PROMPT({
		guardId: input.guardId,
		sourceNodeId: input.sourceGraphNodeId,
		targetNodeId: input.targetGraphNodeId,
		...(input.result.reason !== undefined
			? { reason: excerpt(input.result.reason) }
			: {}),
		...(input.result.expected !== undefined
			? { expected: excerpt(JSON.stringify(input.result.expected)) }
			: {}),
		...(input.result.actual !== undefined
			? { actual: excerpt(JSON.stringify(input.result.actual)) }
			: {}),
		...(input.result.repair_hint !== undefined
			? { hint: excerpt(input.result.repair_hint) }
			: {}),
	});
}

function typeScriptInputsFromGuardContext(
	context: GuardRuntimeContext,
): Record<string, TypeScriptInputValue> {
	return Object.fromEntries(
		context.dataInputs.map((item, index) => [
			item.inputName ?? item.sourceNodeId ?? `input_${index + 1}`,
			{
				sourceNodeId: item.sourceNodeId ?? `input_${index + 1}`,
				text: item.text,
				value: item.value ?? item.text,
			},
		]),
	);
}

