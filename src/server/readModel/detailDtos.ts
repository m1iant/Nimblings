import {
	safeStringPrefix,
	stringArray,
	stringField,
	type FactViewBoundary,
	type JsonValue,
	uniqueRuntimeRefs as uniqueCoreRuntimeRefs,
} from "../../core";
import type { ShellProcessCleanupResult } from "../../execution";
import {
	type InputRequestDetailFact,
	type ModelCallDetailFact,
	type ShellProcessDetailFact,
	type ToolInvocationDetailFact,
	type TypeScriptExecutionDetailFact,
	type OperationRow,
	SHELL_TERMINAL_TAIL_MAX_BYTES,
	stableJson,
} from "../../storage";
import {
	jsonRecord,
	uniqueStrings,
} from "./sharedReadHelpers";
import { describeShellProcessRuntime, type ShellRuntimeCapture } from "../operations/shellProcessRuntimeState";
import type {
	AppServerContext,
	ServerPushReadModelHint,
} from "../bootstrap/contextTypes";
import {
	modelDebugErrorSummary,
	modelDebugOutputContractValidationSummary,
	modelDebugUsageSummary,
} from "../settings/modelDebugDetailDtos";
import { operationCancellationDetail } from "../operations/operationCancellationDetail";
import {
	inputRequestRelatedRefs,
	conversationRelatedRefs,
} from "../operations/operationRelatedRefs";
import { operationPathSummaryDTO } from "./pathSummaryDtos";
import type {
	ContentRefDTO,
	OperationRuntimeRefDTO,
	PageActionDTO,
	TimelineRuntimeRefDTO,
} from "../http/routeSharedContracts";
import type {
	OperationDetailDTO,
	OperationDetailView,
	OperationDTO,
	ShellProcessDetailDTO,
	ShellStoredOutputDTO,
} from "../operations/operationRouteContracts";
import { shellProcessDiagnosticSummaryDTO } from "../operations/shellProcessDiagnostics";
import { textPreviewDTO } from "./textPreview";
import {
	TOOL_DETAIL_VALUE_MAX_CHARS,
	materializeUserVisibleToolJson,
	materializeUserVisibleToolText,
} from "../operations/toolDetailMaterialization";
import {
	typeScriptExecutionDiagnosticsSummary,
	typeScriptExecutionResultSummary,
} from "../operations/typescriptExecutionDtos";

export type OperationDetailSource = Pick<
	OperationRow,
	| "operation_id"
	| "operation_kind"
	| "operation_status"
	| "outcome"
	| "created_at"
	| "started_at"
	| "updated_at"
> &
	Partial<
		Pick<
			OperationRow,
			| "actor_id"
			| "conversation_id"
			| "turn_id"
			| "flow_run_id"
			| "node_run_id"
			| "graph_snapshot_id"
			| "graph_node_id"
			| "attempt"
			| "terminal_at"
		>
	>;

export type ModelCallDetailSource = ModelCallDetailFact;

export type TypeScriptExecutionDetailSource =
	TypeScriptExecutionDetailFact;

export type InputRequestDetailSource = InputRequestDetailFact;

export type ToolInvocationDetailSource = Omit<
	ToolInvocationDetailFact,
	"operation_artifact_ids" | "source_kind"
> &
	Partial<
		Pick<
			ToolInvocationDetailFact,
			"operation_artifact_ids" | "source_kind"
		>
	>;

export type ShellProcessDetailSource = ShellProcessDetailFact;

export function operationRowToDTO(
	context: AppServerContext,
	row: OperationDetailSource,
	input: {
		compactTarget?: string;
		toolId?: string;
		viewBoundary?: FactViewBoundary;
	} = {},
): OperationDTO {
	const targetRef: OperationRuntimeRefDTO = {
		kind: "operation",
		session_id: context.sessionId,
		operation_id: row.operation_id,
		...(input.viewBoundary?.kind === "event_snapshot"
			? { snapshot_event_seq: input.viewBoundary.event_seq }
			: {}),
	};
	return {
		view_boundary: input.viewBoundary ?? { kind: "current_latest" },
		operation_id: row.operation_id,
		operation_kind: row.operation_kind,
		tool_id: input.toolId,
		operation_status: row.operation_status,
		outcome: row.outcome,
		title: operationTitle(row),
		summary: operationPublicSummary(row),
		compact_target: input.compactTarget,
		target_ref: targetRef,
		provenance_refs: operationProvenanceRefs(context, row),
		created_at: row.created_at,
		started_at: row.started_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at,
	};
}

const COMPACT_OPERATION_TARGET_LIMIT = 240;

export function operationCompactTarget(
	context: AppServerContext,
	toolInvocation: Pick<ToolInvocationDetailSource, "tool_id" | "input_json">,
): string | undefined {
	const input = jsonRecord(toolInvocation.input_json);
	if (!input) return undefined;
	let target: string | undefined;
	if (toolInvocation.tool_id === "tool:shell.exec") {
		target = stringField(input, "command");
	} else if (toolInvocation.tool_id.startsWith("tool:file.") || toolInvocation.tool_id === "tool:image.read") {
		const path = stringField(input, "path");
		const summary = operationPathSummaryDTO(path, context, path);
		target = summary?.relative_path ?? summary?.display_name;
	} else if (toolInvocation.tool_id.startsWith("tool:search.")) {
		target =
			stringField(input, "query") ??
			stringField(input, "pattern") ??
			stringField(input, "glob");
	} else if (toolInvocation.tool_id === "tool:web.search") {
		target = stringField(input, "query");
	} else if (toolInvocation.tool_id === "tool:web.fetch") {
		target = stringField(input, "url");
	} else if (toolInvocation.tool_id.startsWith("tool:introspection.")) {
		target = typeof input.view === "string" ? [input.view, input.graph_id ?? input.flow_run_id ?? input.invocation_id ?? input.conversation_id ?? ""].filter(Boolean).join(" · ") : introspectionCompactTarget(input);
	} else if (toolInvocation.tool_id === "tool:skill.resource.read") {
		target = [stringField(input, "name"), stringField(input, "relative_path")]
			.map(value => value?.trim()).filter(Boolean).join(" · ");
	} else if (toolInvocation.tool_id === "tool:skill.load" || toolInvocation.tool_id === "tool:flow.variables.get") {
		target = stringField(input, "name");
	} else if (toolInvocation.tool_id === "tool:graph.template.get" || toolInvocation.tool_id === "tool:graph.template.delete") {
		target = stringField(input, "id");
	} else if (toolInvocation.tool_id === "tool:graph.template.save" || toolInvocation.tool_id === "tool:graph.template.update") {
		target = stringField(input, "title")?.trim() || stringField(input, "id");
	} else if (toolInvocation.tool_id === "tool:image.generate") {
		target = stringField(input, "prompt");
	}
	const compact = target?.trim().replace(/\s+/g, " ");
	if (!compact) return undefined;
	return compact.length <= COMPACT_OPERATION_TARGET_LIMIT
		? compact
		: `${safeStringPrefix(compact, COMPACT_OPERATION_TARGET_LIMIT - 3)}...`;
}

const INTROSPECTION_DATASET_LABELS: Readonly<Record<string, string>> = {
	session_summary: "Session summary",
	operations: "Operations",
	operation: "Operation",
	timeline: "Timeline events",
	graph_version: "Graph version",
	conversations: "Conversations",
	conversation: "Conversation",
	conversation_turns: "Conversation turns",
	conversation_turn: "Conversation turn",
	flow_variables: "Flow variables",
	node_runs: "Node runs",
	node_results: "Node results",
	input_requests: "Input requests",
	output_node_emissions: "Output emissions",
	guard_checks: "Guard checks",
	guard_policy_decisions: "Guard decisions",
	typescript_executions: "TypeScript executions",
	tool_invocations: "Tool invocations",
	model_calls: "Model calls",
	prompt_context: "Prompt context",
	flow_run: "Flow run",
	agents: "Agents",
	agent_spawns: "Agent spawns",
};

export function introspectionDatasetLabel(kind: string | undefined): string {
	if (!kind) return "Runtime evidence";
	return (
		INTROSPECTION_DATASET_LABELS[kind] ??
		kind
			.split("_")
			.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
			.join(" ")
	);
}

function introspectionCompactTarget(input: Record<string, JsonValue>): string {
	const query = jsonRecord(input.query);
	const kind = stringField(query, "kind");
	const filter = jsonRecord(query?.filter);
	const currentFlowRun = jsonRecord(filter?.flow_run);
	const scope =
		currentFlowRun?.type === "flow_run" && currentFlowRun.scope === "current"
			? "current FlowRun"
			: typeof filter?.flow_run_id === "string" ||
					typeof query?.flow_run_id === "string"
				? "selected FlowRun"
				: query &&
						[
							"operation",
							"graph_version",
							"conversation",
							"conversation_turn",
							"prompt_context",
						].includes(String(query.kind))
					? "selected record"
					: "Session";
	return `${introspectionDatasetLabel(kind)} · ${scope}`;
}

/** Derives bounded public prose from the normalized Operation header only. */
function operationPublicSummary(row: OperationDetailSource): string {
	const title = operationTitle(row);
	if (row.outcome === "success") return `${title} completed successfully.`;
	if (row.outcome === "failure") return `${title} failed.`;
	if (row.outcome === "denied") return `${title} was denied.`;
	if (row.outcome === "invalid") return `${title} was invalid.`;
	if (row.outcome === "cancelled") return `${title} was cancelled.`;
	if (row.outcome === "interrupted") return `${title} was interrupted.`;
	if (row.outcome === "unknown")
		return `${title} ended with an unknown outcome.`;
	if (row.operation_status === "starting") return `${title} is starting.`;
	if (row.operation_status === "running") return `${title} is running.`;
	if (row.operation_status === "crashed") return `${title} crashed.`;
	return `${title} finished.`;
}

export function modelCallOperationDetailDTO(
	context: AppServerContext,
	row: OperationDetailSource,
	operation: OperationDTO,
	modelCall: ModelCallDetailSource,
	input: { responseJson?: JsonValue } = {},
): OperationDetailDTO {
	const error = modelDebugErrorSummary(modelCall.error_json);
	const stopReason = modelCall.stop_reason
		? materializeUserVisibleToolText(modelCall.stop_reason)
		: undefined;
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "model_debug",
		contentRefs: [],
		evidenceRefs: [],
		relatedRefs: conversationRelatedRefs(context, modelCall.conversation_id, modelCall.turn_id),
		view: {
			kind: "model_debug",
			model_call_id: modelCall.model_call_id,
			provider_id: modelCall.provider_id,
			model_id: modelCall.model_id,
			operation_status: modelCall.operation_status,
			outcome: modelCall.outcome,
			call_ordinal: modelCall.call_ordinal,
			response_first_item_id: modelCall.response_first_item_id,
			response_last_item_id: modelCall.response_last_item_id,
			response_first_item_ordinal: modelCall.response_first_item_ordinal,
			response_last_item_ordinal: modelCall.response_last_item_ordinal,
			response_item_count: modelCall.response_item_count,
			output_contract_validation: modelDebugOutputContractValidationSummary(
				input.responseJson,
			),
			usage: modelDebugUsageSummary(modelCall.usage_json),
			stop_reason: stopReason?.text,
			stop_reason_omitted: stopReason?.omitted || undefined,
			stop_reason_omitted_chars: stopReason?.omittedChars || undefined,
			cancellation: operationCancellationDetail({
				outcome: modelCall.outcome,
				errorJson: modelCall.error_json,
				stop_reason: modelCall.stop_reason,
			}),
			error,
			actor_id: modelCall.actor_id,
			conversation_id: modelCall.conversation_id,
			turn_id: modelCall.turn_id,
			flow_run_id: modelCall.flow_run_id,
			node_run_id: modelCall.node_run_id,
			graph_snapshot_id: modelCall.graph_snapshot_id,
			graph_node_id: modelCall.graph_node_id,
			created_at: modelCall.created_at,
			updated_at: modelCall.updated_at,
			terminal_at: modelCall.terminal_at,
		},
	});
}

export function typeScriptOperationDetailDTO(
	context: AppServerContext,
	row: OperationDetailSource,
	operation: OperationDTO,
	typeScriptExecution: TypeScriptExecutionDetailSource,
	blockConfig?: {
		code?: string;
		entrypoint?: string;
		reads_variables?: string[];
		writes_variables?: string[];
	},
): OperationDetailDTO {
	const source = blockConfig?.code;
	const sourcePreview = source
		? textPreviewDTO(source.trim(), 12_000)
		: undefined;
	const inputMaterialization = materializeUserVisibleToolJson(
		typeScriptExecution.input_json
	);
	const resultMaterialization = materializeUserVisibleToolJson(
		typeScriptExecution.result_json
	);
	const diagnosticsMaterialization = materializeUserVisibleToolJson(
		typeScriptExecution.diagnostics_json
	);
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "typescript",
		contentRefs: [],
		evidenceRefs: [],
		view: {
			kind: "typescript",
			typescript_execution_id: typeScriptExecution.typescript_execution_id,
			operation_status: typeScriptExecution.operation_status,
			outcome: typeScriptExecution.outcome,
			input_value: inputMaterialization.value ?? null,
			input_value_omitted: inputMaterialization.omitted || undefined,
			input_value_omitted_chars: inputMaterialization.omittedChars || undefined,
			input_value_omitted_records:
				inputMaterialization.omittedRecords || undefined,
			has_result: typeScriptExecution.result_json !== undefined,
			result: typeScriptExecutionResultSummary(typeScriptExecution.result_json),
			result_value: resultMaterialization.value,
			result_value_omitted: resultMaterialization.omitted || undefined,
			result_value_omitted_chars:
				resultMaterialization.omittedChars || undefined,
			result_value_omitted_records:
				resultMaterialization.omittedRecords || undefined,
			has_diagnostics: typeScriptExecution.diagnostics_json !== undefined,
			diagnostics: typeScriptExecutionDiagnosticsSummary(
				typeScriptExecution.diagnostics_json,
			),
			diagnostics_value: diagnosticsMaterialization.value,
			diagnostics_value_omitted:
				diagnosticsMaterialization.omitted || undefined,
			diagnostics_value_omitted_chars:
				diagnosticsMaterialization.omittedChars || undefined,
			diagnostics_value_omitted_records:
				diagnosticsMaterialization.omittedRecords || undefined,
			source_preview: sourcePreview?.text,
			source_truncated: sourcePreview?.truncated || undefined,
			entrypoint: blockConfig?.entrypoint,
			reads_variables: blockConfig?.reads_variables,
			writes_variables: blockConfig?.writes_variables,
			flow_run_id: typeScriptExecution.flow_run_id,
			node_run_id: typeScriptExecution.node_run_id,
			graph_snapshot_id: typeScriptExecution.graph_snapshot_id,
			graph_node_id: typeScriptExecution.graph_node_id,
			attempt: typeScriptExecution.attempt,
			created_at: typeScriptExecution.created_at,
			updated_at: typeScriptExecution.updated_at,
			terminal_at: typeScriptExecution.terminal_at,
		},
	});
}

export function inputOperationDetailDTO(
	context: AppServerContext,
	row: OperationDetailSource,
	operation: OperationDTO,
	inputRequest: InputRequestDetailSource,
): OperationDetailDTO {
	const question = materializeUserVisibleToolText(
		inputRequest.question
	);
	const answerLabel = inputRequest.answer_label
		? materializeUserVisibleToolText(inputRequest.answer_label)
		: undefined;
	const argumentsValue = materializeUserVisibleToolJson(
		inputRequest.arguments_json
	);
	const answerValue = materializeUserVisibleToolJson(
		inputRequest.answer
	);
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "input",
		contentRefs: [],
		evidenceRefs: [],
		relatedRefs: inputRequestRelatedRefs(context, inputRequest),
		view: {
			kind: "input",
			input_request_id: inputRequest.input_request_id,
			source_kind: inputRequest.source_kind,
			status: inputRequest.status,
			question: question.text,
			question_omitted: question.omitted || undefined,
			question_omitted_chars: question.omittedChars || undefined,
			answer_label: answerLabel?.text,
			answer_label_omitted: answerLabel?.omitted || undefined,
			answer_label_omitted_chars: answerLabel?.omittedChars || undefined,
			arguments_value: argumentsValue.value ?? null,
			arguments_value_omitted: argumentsValue.omitted || undefined,
			arguments_value_omitted_chars:
				argumentsValue.omittedChars || undefined,
			arguments_value_omitted_records:
				argumentsValue.omittedRecords || undefined,
			answer_present: inputRequest.answer !== undefined,
			answer_value: answerValue.value,
			answer_value_omitted: answerValue.omitted || undefined,
			answer_value_omitted_chars: answerValue.omittedChars || undefined,
			answer_value_omitted_records: answerValue.omittedRecords || undefined,
			answer_value_max_chars: TOOL_DETAIL_VALUE_MAX_CHARS,
			answer_command_id: inputRequest.answer_command_id,
			answer_result_kind: inputRequest.answer_result_kind,
			answer_result_item_id: inputRequest.answer_result_item_id,
			flow_run_id: inputRequest.flow_run_id,
			node_run_id: inputRequest.node_run_id,
			graph_node_id: inputRequest.graph_node_id,
			created_at: inputRequest.created_at,
			answered_at: inputRequest.answered_at,
			cancelled_at: inputRequest.cancelled_at,
		},
	});
}

export function operationDetailOkDTO(
	context: AppServerContext,
	row: OperationDetailSource,
	operation: OperationDTO,
	input: {
		detailKind: OperationDetailView["kind"];
		view: OperationDetailView;
		contentRefs: string[];
		evidenceRefs: ContentRefDTO[];
		relatedRefs?: TimelineRuntimeRefDTO[];
		actions?: PageActionDTO[];
	},
): OperationDetailDTO {
	return {
		status: "ok",
		session_id: context.sessionId,
		view_boundary: operation.view_boundary,
		operation,
		title: operation.title,
		summary: operation.summary,
		detail_kind: input.detailKind,
		view: input.view,
		evidence_refs: input.evidenceRefs,
		content_refs: input.contentRefs,
		graph_context: operationGraphContext(row),
		related_refs: uniqueCoreRuntimeRefs([
			...operation.provenance_refs,
			...(input.relatedRefs ?? []),
		]),
		actions: input.actions ?? [],
	};
}

function operationGraphContext(
	row: OperationDetailSource,
): OperationDetailDTO["graph_context"] {
	if (!row.graph_snapshot_id) return undefined;
	return {
		graph_snapshot_id: row.graph_snapshot_id,
		flow_run_id: row.flow_run_id,
		graph_node_id: row.graph_node_id,
	};
}

function operationProvenanceRefs(
	context: AppServerContext,
	row: OperationDetailSource,
): OperationRuntimeRefDTO[] {
	const refs: OperationRuntimeRefDTO[] = [];
	if (row.actor_id) {
		refs.push({
			kind: "actor",
			session_id: context.sessionId,
			actor_id: row.actor_id,
		});
	}
	if (row.flow_run_id) {
		refs.push({
			kind: "flow_run",
			session_id: context.sessionId,
			flow_run_id: row.flow_run_id,
		});
	}
	if (row.flow_run_id && row.node_run_id) {
		refs.push({
			kind: "node_run",
			session_id: context.sessionId,
			flow_run_id: row.flow_run_id,
			node_run_id: row.node_run_id,
		});
	}
	return refs;
}

export function shellProcessDetailDTO(
	context: AppServerContext,
	row: ShellProcessDetailSource,
	/** `capture`: the host facts a caller took at the moment it read the controls, so both come from one moment. */
	options: { runtime?: boolean; capture?: ShellRuntimeCapture } = {},
): ShellProcessDetailDTO {
	const command = materializeUserVisibleToolText(row.command);
	const shell = row.shell
		? materializeUserVisibleToolText(row.shell)
		: undefined;
	const readiness = materializeUserVisibleToolJson(
		row.readiness_json
	);
	return {
		process_ref: row.process_ref,
		origin_tool_invocation_id: row.origin_tool_invocation_id,
		operation_status: row.operation.operation_status,
		outcome: row.operation.outcome,
		command: command.text || undefined,
		command_omitted: command.omitted || undefined,
		command_omitted_chars: command.omittedChars || undefined,
		cwd_summary: operationPathSummaryDTO(row.cwd, context),
		shell: shell?.text || undefined,
		shell_omitted: shell?.omitted || undefined,
		shell_omitted_chars: shell?.omittedChars || undefined,
		readiness_value: readiness.value,
		readiness_value_omitted: readiness.omitted || undefined,
		readiness_value_omitted_chars: readiness.omittedChars || undefined,
		readiness_value_omitted_records: readiness.omittedRecords || undefined,
		terminal: row.terminal,
		stdout: shellStoredOutputDTO(row.stdout),
		stderr: shellStoredOutputDTO(row.stderr),
		diagnostic: shellProcessDiagnosticSummaryDTO(row.diagnostics_json),
		created_at: row.operation.created_at,
		started_at: row.operation.started_at,
		updated_at: row.operation.updated_at,
		terminal_at: row.operation.terminal_at,
		// Only the current reading: this host's memory says nothing about an older Event boundary.
		...(options.runtime === false
			? {}
			: { runtime: describeShellProcessRuntime(context, row, options.capture) }),
	};
}

function shellStoredOutputDTO(
	output: ShellProcessDetailSource["stdout"],
): ShellStoredOutputDTO | undefined {
	if (!output) return undefined;
	const tail = output.tail
		? materializeUserVisibleToolText(output.tail)
		: undefined;
	return {
		bytes: output.bytes,
		truncated: output.truncated,
		tail: tail?.text || undefined,
		tail_omitted: tail?.omitted || undefined,
		tail_omitted_chars: tail?.omittedChars || undefined,
		max_tail_bytes: SHELL_TERMINAL_TAIL_MAX_BYTES,
	};
}

export function isActiveShellOperationStatus(
	status: ShellProcessDetailFact["operation"]["operation_status"],
): status is "starting" | "running" {
	return status === "starting" || status === "running";
}

export function operationRuntimeRef(
	context: AppServerContext,
	operationId: string,
): OperationRuntimeRefDTO {
	return {
		kind: "operation",
		session_id: context.sessionId,
		operation_id: operationId,
	};
}

export function operationDetailReadModelHint(
	context: AppServerContext,
	operationId: string,
): ServerPushReadModelHint {
	return {
		kind: "operation_detail",
		session_id: context.sessionId,
		operation_id: operationId,
	};
}

/** The live stream of a process's console output: stdout and stderr in one sequence. */
export function shellOutputStreamId(processRef: string): string {
	return `shell:${processRef}:output`;
}

/** The Tool call that started a background process; the Processes list and the process page are keyed by it. */
export function shellProcessLaunchingOperationId(
	context: AppServerContext,
	processRef: string,
): string | undefined {
	try {
		const row = context.db.sqlite
			.prepare(
				"SELECT origin_tool_invocation_id AS id FROM shell_processes WHERE process_ref=?",
			)
			.get(processRef) as { id: string } | null | undefined;
		return row?.id;
	} catch {
		return undefined;
	}
}

export function sessionProcessesReadModelHint(
	context: AppServerContext,
): ServerPushReadModelHint {
	return { kind: "session_processes", session_id: context.sessionId };
}

/**
 * Everything that changes how a background process shows: the Processes list and
 * the detail of the launching call (the process page reads that detail).
 */
export function shellProcessReadModelHints(
	context: AppServerContext,
	launchingOperationId: string,
): ServerPushReadModelHint[] {
	return [
		sessionProcessesReadModelHint(context),
		operationDetailReadModelHint(context, launchingOperationId),
	];
}

export function shellProcessCleanupReadModelHints(
	context: AppServerContext,
	result: ShellProcessCleanupResult,
): ServerPushReadModelHint[] {
	const hints: ServerPushReadModelHint[] = [];
	const seen = new Set<string>();
	const add = (hint: ServerPushReadModelHint) => {
		const key = stableJson(hint);
		if (seen.has(key)) return;
		seen.add(key);
		hints.push(hint);
	};
	if (result.observations.length > 0) add(sessionProcessesReadModelHint(context));
	for (const observation of result.observations) {
		if (observation.flowRunId) {
			add({
				kind: "flow_run_page",
				session_id: context.sessionId,
				flow_run_id: observation.flowRunId,
			});
		}
		add(operationDetailReadModelHint(context, observation.operationId));
		// The process page reads the launching call's detail, not the process Operation.
		const launching = shellProcessLaunchingOperationId(
			context,
			observation.processRef,
		);
		if (launching) add(operationDetailReadModelHint(context, launching));
	}
	return hints;
}

export function operationTitle(row: OperationDetailSource): string {
	switch (row.operation_kind) {
		case "model":
			return "Model call";
		case "tool":
			return "Tool invocation";
		case "typescript":
			return "TypeScript execution";
		case "shell":
			return "Shell process";
	}
}

export function toolInvocationContentRefs(
	row: ToolInvocationDetailSource,
): string[] {
	const refs = [
		...(row.operation_artifact_ids ?? []),
		...stringArray(jsonRecord(row.result_json)?.contentRefs),
	];
	const structured = jsonRecord(jsonRecord(row.result_json)?.structured);
	const stdoutRef = stringField(structured, "stdout_ref");
	const stderrRef = stringField(structured, "stderr_ref");
	if (stdoutRef) refs.push(stdoutRef);
	if (stderrRef) refs.push(stderrRef);
	return uniqueStrings(refs);
}

export function evidenceRefs(
	contentRefs: readonly string[],
	roleForContent?: (contentId: string) => string,
): ContentRefDTO[] {
	return contentRefs.map((contentId) => ({
		content_id: contentId,
		role: roleForContent?.(contentId) ?? "operation.evidence",
	}));
}
