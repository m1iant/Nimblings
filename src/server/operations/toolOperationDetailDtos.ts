import { hasNestedValues, hasValueKind } from "../readModel/jsonShape";
import { uniqueVisibleToolObjectKey } from "./toolKeyNames";
import { artifactContentUrl } from "./artifactPages";
import { booleanField, stringArray, stringField, isJsonObject, jsonValueKind, isEmptySearchResult } from "../../core";
import {
	type JsonValue,
	type ShellConsoleOutputText,
	USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
	uniqueRuntimeRefs as uniqueCoreRuntimeRefs,
	parseToolResultImages,
} from "../../core";
import type { AgentSpawnDetailFact } from "../../storage";
import { readPublishedArtifactDigestSync, readPublishedArtifactTextSync } from "../../storage";
import {
	FILE_UPDATE_TOOL_ID,
	FILE_WRITE_TOOL_ID,
	IMAGE_GENERATION_TOOL_ID,
	IMAGE_READ_TOOL_ID,
	SEARCH_GLOB_TOOL_ID,
	SEARCH_GREP_TOOL_ID,
	SKILL_LOAD_TOOL_ID,
	SKILL_RESOURCE_READ_TOOL_ID,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	shellProcessRefForToolInvocation,
} from "../../tools";
import {
	jsonArray,
	jsonRecord,
	numberField,
	uniqueStrings,
} from "../readModel/sharedReadHelpers";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	evidenceRefs,
	introspectionDatasetLabel,
	isActiveShellOperationStatus,
	type OperationDetailSource as OperationRow,
	operationDetailOkDTO,
	type ShellProcessDetailSource,
	shellOutputStreamId,
	shellProcessDetailDTO,
	type ToolInvocationDetailSource as ToolInvocationRow,
	toolInvocationContentRefs,
} from "../readModel/detailDtos";
import {
	agentOperationRelatedRefs,
	conversationRelatedRefs,
} from "./operationRelatedRefs";
import { operationPathSummaryDTO } from "../readModel/pathSummaryDtos";
import { savedShellConsoleOutputDTO } from "./shellConsoleOutput";
import { captureShellRuntimeFacts } from "./shellProcessRuntimeState";
import type {
	AgentOperationJsonSummaryDTO,
	FileChangeOperationDetailView,
	FileReadOperationDetailView,
	GenericToolDetailView,
	ImageToolDetailView,
	IntrospectionToolDetailView,
	McpToolContentRefFieldDTO,
	McpToolDetailView,
	OperationDetailDTO,
	OperationDTO,
	SearchOperationRecordDTO,
	ShellOperationErrorSummaryDTO,
	ShellForegroundResultDTO,
	ShellProcessDetailDTO,
	SkillToolDetailView,
	ToolInvocationErrorSummaryDTO,
	ToolInvocationEvidenceFieldsDTO,
	ToolInvocationJsonSummaryDTO,
} from "./operationRouteContracts";
import type {
	PageActionDTO,
} from "../http/routeSharedContracts";
import { shellProcessDiagnosticSummaryDTO } from "./shellProcessDiagnostics";
import { textPreviewDTO } from "../readModel/textPreview";
import {
	normalizedPublicErrorCode,
	materializeSkillToolFields,
} from "./skillToolDetailMaterialization";
import {
	materializeUserVisibleToolJson,
	materializeUserVisibleToolText,
	userVisibleToolString,
	visibleToolObjectKeys,
} from "./toolDetailMaterialization";
import {
	FILE_READ_DETAIL_PREVIEW_CHARS,
	SEARCH_DETAIL_LINE_PREVIEW_CHARS,
	SEARCH_DETAIL_TOTAL_CHARS,
	searchMatchSpansDTO,
} from "./toolDetailTextDtos";
import {
	isMcpToolInvocation,
	isSkillToolInvocation,
	selectToolInvocationDetailRegistration,
} from "./toolInvocationDetailRegistry";
import { operationCancellationDetail } from "./operationCancellationDetail";
import { materializeIntrospection } from "./introspectionDetailMaterialization";

export function shellOperationDetailDTO(
	context: AppServerContext,
	row: OperationRow,
	operation: OperationDTO,
	toolInvocation: ToolInvocationRow,
	shellProcess: ShellProcessDetailSource | null,
): OperationDetailDTO {
	const input = jsonRecord(toolInvocation.input_json);
	const result = jsonRecord(toolInvocation.result_json);
	const structured = jsonRecord(result?.structured);
	const contentRefs = toolInvocationContentRefs(toolInvocation);
	const processRef =
		shellProcess?.process_ref ?? stringField(structured, "process_ref");
	const cwd =
		stringField(input, "cwd") ??
		stringField(structured, "cwd") ??
		shellProcess?.cwd;
	const shellValue =
		stringField(input, "shell") ??
		stringField(structured, "shell") ??
		shellProcess?.shell;
	const commandValue = shellProcess?.command ?? stringField(input, "command");
	const command = commandValue
		? materializeUserVisibleToolText(commandValue)
		: undefined;
	const shell = shellValue
		? materializeUserVisibleToolText(shellValue)
		: undefined;
	const controls = shellProcess ? shellDetailControls(context, operation, shellProcess) : undefined;
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "shell",
		contentRefs,
		evidenceRefs: evidenceRefs(contentRefs, () => "tool.result.content"),
		relatedRefs: uniqueCoreRuntimeRefs([
			...conversationRelatedRefs(context, toolInvocation.conversation_id, toolInvocation.turn_id),
			...(shellProcess ? conversationRelatedRefs(context, shellProcess.conversation_id, shellProcess.turn_id) : []),
		]),
		view: {
			kind: "shell",
			...(isEmptySearchResult(toolInvocation.tool_id, toolInvocation.outcome, toolInvocation.result_json) ? { empty_result: true as const } : {}),
			cancellation: operationCancellationDetail({
				outcome: toolInvocation.outcome,
				errorJson: toolInvocation.error_json,
			}),
			tool_invocation_id: toolInvocation.tool_invocation_id,
			tool_id: toolInvocation.tool_id,
			tool_kind: toolInvocation.tool_kind,
			invocation_surface: toolInvocation.invocation_surface,
			operation_status: toolInvocation.operation_status,
			outcome: toolInvocation.outcome,
			command: command?.text || undefined,
			command_omitted: command?.omitted || undefined,
			command_omitted_chars: command?.omittedChars || undefined,
			cwd_summary: operationPathSummaryDTO(cwd, context),
			shell: shell?.text || undefined,
			shell_omitted: shell?.omitted || undefined,
			shell_omitted_chars: shell?.omittedChars || undefined,
			mode: stringField(structured, "mode") ?? stringField(input, "mode"),
			foreground_result: shellForegroundResultDTO(structured),
			...shellConsoleFields(context, toolInvocation, shellProcess, controls),
			process_ref: processRef,
			process: shellProcess && controls ? controls.process : undefined,
			input_ref: toolInvocation.source_tool_call_item_id,
			result_ref: toolInvocation.result_item_id,
			error: shellOperationErrorSummaryDTO(
				toolInvocation,
				shellProcess?.diagnostics_json,
			),
		},
		actions: controls?.canStop ? [shellStopAction(operation)] : [],
	});
}

function shellStopAction(operation: OperationDTO): PageActionDTO {
	return { action_id: "shell_process.stop", label: "Stop", kind: "command", target_ref: operation.target_ref };
}

/**
 * What a shell process's two details (the call that launched it and the process's own Operation) both say about control and
 * output, taken from one capture of the host: whether Stop is offered, and whether the live stream or the saved console applies.
 * An ending written before the signal landed leaves the process held, and a held process can be stopped again and keeps
 * producing output, whichever of the two Operations is open. An older boundary offers no current control.
 */
function shellDetailControls(
	context: AppServerContext,
	operation: OperationDTO,
	shellProcess: ShellProcessDetailSource,
): { process: ShellProcessDetailDTO; canStop: boolean; running: boolean } {
	const current = operation.view_boundary.kind === "current_latest";
	const capture = captureShellRuntimeFacts(context, shellProcess.process_ref);
	const process = shellProcessDetailDTO(context, shellProcess, { runtime: current, capture });
	const active = isActiveShellOperationStatus(shellProcess.operation.operation_status);
	return {
		process,
		canStop: process.runtime ? process.runtime.can_stop : active,
		running: active || (current && capture.held === true),
	};
}

/**
 * A running command names its live stream; a finished one carries its saved
 * console output. A background call returns before its process ends, so the
 * process decides which one applies.
 */
function shellConsoleFields(
	context: AppServerContext,
	toolInvocation: ToolInvocationRow,
	shellProcess: ShellProcessDetailSource | null,
	controls?: { running: boolean },
): { live_stream_id?: string; console_output?: ShellConsoleOutputText } {
	const running = controls
		? controls.running
		: toolInvocation.operation_status === "starting" || toolInvocation.operation_status === "running";
	if (running) {
		return {
			live_stream_id: shellOutputStreamId(
				shellProcess?.process_ref ?? shellProcessRefForToolInvocation(toolInvocation.tool_invocation_id),
			),
		};
	}
	const saved = savedShellConsoleOutputDTO(context.db, toolInvocation.tool_invocation_id);
	return saved ? { console_output: saved } : {};
}

function shellForegroundResultDTO(
	structured: Record<string, JsonValue> | undefined,
): ShellForegroundResultDTO | undefined {
	if (structured?.mode !== "foreground") return undefined;
	const exitCode = numberField(structured, "exit_code");
	const signal = stringField(structured, "signal");
	const timedOut = booleanField(structured, "timed_out");
	const terminal: ShellForegroundResultDTO["terminal"] = timedOut === true
		? { kind: "timeout", timed_out: true, exit_code: exitCode, signal }
		: exitCode !== undefined ? { kind: "exit", exit_code: exitCode, timed_out: false }
		: signal ? { kind: "signal", signal, timed_out: false } : undefined;
	const output = (stream: "stdout" | "stderr"): ShellForegroundResultDTO["stdout"] => {
		const preview = stringField(structured, `${stream}_preview`);
		if (preview === undefined) return undefined;
		const text = materializeUserVisibleToolText(preview);
		return {
			text: text.text,
			bytes: numberField(structured, `${stream}_bytes`),
			truncated: booleanField(structured, `${stream}_truncated`) === true,
			omitted: text.omitted || undefined,
			omitted_chars: text.omittedChars || undefined,
		};
	};
	return { terminal, duration_ms: numberField(structured, "duration_ms"),
		stdout: output("stdout"), stderr: output("stderr") };
}

export function shellProcessOperationDetailDTO(
	context: AppServerContext,
	row: OperationRow,
	operation: OperationDTO,
	shellProcess: ShellProcessDetailSource,
): OperationDetailDTO {
	const { process, canStop, running } = shellDetailControls(context, operation, shellProcess);
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "shell",
		contentRefs: [],
		evidenceRefs: [],
		relatedRefs: uniqueCoreRuntimeRefs([
			...conversationRelatedRefs(context, shellProcess.conversation_id, shellProcess.turn_id),
			{
				kind: "operation",
				session_id: context.sessionId,
				operation_id: shellProcess.origin_tool_invocation_id,
			},
		]),
		view: {
			kind: "shell",
			tool_invocation_id: shellProcess.origin_tool_invocation_id,
			tool_id: shellProcess.tool_id,
			invocation_surface: shellProcess.invocation_surface,
			operation_status: shellProcess.operation.operation_status,
			outcome: shellProcess.operation.outcome,
			command: process.command,
			command_omitted: process.command_omitted,
			command_omitted_chars: process.command_omitted_chars,
			cwd_summary: process.cwd_summary,
			shell: process.shell,
			shell_omitted: process.shell_omitted,
			shell_omitted_chars: process.shell_omitted_chars,
			mode: "background",
			process_ref: shellProcess.process_ref,
			process,
			...(running
				? { live_stream_id: shellOutputStreamId(shellProcess.process_ref) }
				: { console_output: savedShellConsoleOutputDTO(context.db, shellProcess.origin_tool_invocation_id) }),
			error: shellDiagnosticErrorSummaryDTO(
				shellProcess.diagnostics_json,
			),
		},
		actions: canStop ? [shellStopAction(operation)] : [],
	});
}

function shellOperationErrorSummaryDTO(
	toolInvocation: ToolInvocationRow,
	shellDiagnostic?: JsonValue,
): ShellOperationErrorSummaryDTO | undefined {
	const result = jsonRecord(toolInvocation.result_json);
	const error =
		jsonRecord(toolInvocation.error_json) ??
		jsonRecord(result?.error) ??
		jsonRecord(shellDiagnostic);
	return shellErrorSummaryFromRecord(error);
}

function shellDiagnosticErrorSummaryDTO(
	diagnostic: JsonValue | undefined,
): ShellOperationErrorSummaryDTO | undefined {
	return shellErrorSummaryFromRecord(jsonRecord(diagnostic));
}

function shellErrorSummaryFromRecord(
	error: Record<string, JsonValue> | undefined,
): ShellOperationErrorSummaryDTO | undefined {
	if (!error) return undefined;
	const detailBody = error.detail_json;
	const messageValue = stringField(error, "message");
	const reasonValue = stringField(error, "reason");
	const message = messageValue
		? materializeUserVisibleToolText(messageValue)
		: undefined;
	const reason = reasonValue
		? materializeUserVisibleToolText(reasonValue)
		: undefined;
	const summary: ShellOperationErrorSummaryDTO = {
		code: normalizedPublicErrorCode(stringField(error, "code")),
		message: message?.text,
		message_omitted: message?.omitted || undefined,
		message_omitted_chars: message?.omittedChars || undefined,
		retryable: booleanField(error, "retryable"),
		reason: reason?.text,
		reason_omitted: reason?.omitted || undefined,
		reason_omitted_chars: reason?.omittedChars || undefined,
		has_detail_body: detailBody !== undefined ? true : undefined,
		detail: shellProcessDiagnosticSummaryDTO(detailBody),
	};
	return Object.values(summary).some((value) => value !== undefined)
		? summary
		: undefined;
}

export function toolOperationDetailDTO(
	context: AppServerContext,
	row: OperationRow,
	operation: OperationDTO,
	toolInvocation: ToolInvocationRow,
): OperationDetailDTO {
	const result = jsonRecord(toolInvocation.result_json);
	const structuredValue = result?.structured;
	const structured = jsonRecord(structuredValue);
	const registration = selectToolInvocationDetailRegistration(toolInvocation);
	const plan = registration.plan;
	const { skill, mcp } = registration.buildIdentity({
		skill: () => skillToolDetailDTO(toolInvocation),
		mcp: () => mcpToolDetailDTO(toolInvocation, context, operation.view_boundary),
	});
	const contentRefs = skill
		? skillToolContentRefs(skill)
		: uniqueStrings([
				...toolInvocationContentRefs(toolInvocation),
				...mcpToolContentRefs(mcp),
			]);
	const evidenceFields = {
		cancellation: operationCancellationDetail({
			outcome: toolInvocation.outcome,
			errorJson: toolInvocation.error_json,
		}),
	};
	const inputSummary = toolInvocationJsonSummaryDTO(
		toolInvocation.input_json,
		context,
	);
	// Skill bodies are persisted as modelText; their structured value describes
	// the revision, not the instructions that the user opened this tool to read.
	const uiText = stringField(result, "uiText") ?? (skill ? stringField(result, "modelText") : undefined);
	const uiTextFormat = encodedToolResultFormat(uiText);
	const uiTextMaterialization = uiText
		? materializeUserVisibleToolText(uiText)
		: undefined;
	const visibleUiText = uiTextMaterialization?.text;
	const uiTextOmitted = uiTextMaterialization?.omitted ?? false;
	const structuredKeys = structured
		? visibleToolObjectKeys(structured).sort()
		: undefined;
	const structuredSummary = toolInvocationJsonSummaryDTO(
		structuredValue,
		context,
	);
	const detailSummary = toolInvocationJsonSummaryDTO(
		toolInvocation.detail_json,
		context,
	);
	const inputMaterialization =
		registration.input_value_strategy === "suppress"
			? {
					value: undefined,
					omitted: false,
					omittedChars: 0,
					omittedRecords: 0,
				}
			: materializeUserVisibleToolJson(toolInvocation.input_json);
	const structuredMaterialization = materializeUserVisibleToolJson(
		structuredValue
	);
	const detailMaterialization = materializeUserVisibleToolJson(
		toolInvocation.detail_json
	);
	const errorSummary = toolInvocationErrorSummaryDTO(toolInvocation, context);
	const resultOk = booleanField(result, "ok");
	const resultStatus = stringField(result, "status");
	const rawResultSummary = stringField(result, "summary");
	const resultSummaryFormat = encodedToolResultFormat(rawResultSummary);
	const resultSummaryMaterialization = rawResultSummary
		? materializeUserVisibleToolText(rawResultSummary)
		: undefined;
	const resultSummary = resultSummaryMaterialization?.text;
	const { introspection, image } = registration.buildSupplement({
		introspection: () => introspectionToolDetailDTO(
			toolInvocation, structured,
			errorSummary, resultSummary, resultSummaryMaterialization?.omitted, resultSummaryMaterialization?.omittedChars,
		),
		image: () => imageToolDetailDTO(context, toolInvocation, structured, operation.view_boundary),
	});
	const generic =
		registration.include_generic
			? genericToolDetailDTO(toolInvocation, {
					contentRefs,
					evidenceFields,
					inputSummary,
					inputValue: inputMaterialization.value,
					inputValueOmitted: inputMaterialization.omitted,
					inputValueOmittedChars: inputMaterialization.omittedChars,
					inputValueOmittedRecords: inputMaterialization.omittedRecords,
					detailSummary,
					errorSummary,
					resultOk,
					resultStatus,
					resultSummary,
					resultSummaryFormat,
					resultSummaryOmitted: resultSummaryMaterialization?.omitted,
					resultSummaryOmittedChars: resultSummaryMaterialization?.omittedChars,
					structuredSummary,
					structuredValue: structuredMaterialization.value,
					structuredValueOmitted: structuredMaterialization.omitted,
					structuredValueOmittedChars: structuredMaterialization.omittedChars,
					structuredValueOmittedRecords:
						structuredMaterialization.omittedRecords,
					detailValue: detailMaterialization.value,
					detailValueOmitted: detailMaterialization.omitted,
					detailValueOmittedChars: detailMaterialization.omittedChars,
					detailValueOmittedRecords: detailMaterialization.omittedRecords,
					structuredKeys,
					uiText: visibleUiText,
					uiTextFormat,
					uiTextOmitted,
					uiTextOmittedChars: uiTextMaterialization?.omittedChars,
				})
			: undefined;
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "tool",
		contentRefs,
		evidenceRefs: evidenceRefs(contentRefs, (contentId) => {
			if (mcp) return mcpToolEvidenceRole(mcp, contentId);
			return skillToolEvidenceRole(skill, toolInvocation.tool_id, contentId);
		}),
		relatedRefs: conversationRelatedRefs(context, toolInvocation.conversation_id, toolInvocation.turn_id),
		view: {
			kind: "tool",
			...evidenceFields,
			tool_invocation_id: toolInvocation.tool_invocation_id,
			tool_id: toolInvocation.tool_id,
			tool_kind: toolInvocation.tool_kind,
			renderer_hint: plan.tool_renderer_hint,
			invocation_surface: toolInvocation.invocation_surface,
			operation_status: toolInvocation.operation_status,
			outcome: toolInvocation.outcome,
			has_input: toolInvocation.input_json !== undefined,
			input: inputSummary,
			graph_create_input:
				toolInvocation.tool_id === "tool:graph.create"
					? toolInvocation.input_json
					: undefined,
			input_value: inputMaterialization.value,
			input_value_omitted: inputMaterialization.omitted || undefined,
			input_value_omitted_chars: inputMaterialization.omittedChars || undefined,
			input_value_omitted_records:
				inputMaterialization.omittedRecords || undefined,
			input_ref: toolInvocation.source_tool_call_item_id,
			result_ref: toolInvocation.result_item_id,
			result_ok: resultOk,
			result_status: resultStatus,
			result_summary: resultSummary,
			result_summary_format: resultSummaryFormat,
			result_summary_omitted:
				resultSummaryMaterialization?.omitted || undefined,
			result_summary_omitted_chars:
				resultSummaryMaterialization?.omittedChars || undefined,
			ui_text: visibleUiText,
			ui_text_format: uiTextFormat,
			ui_text_omitted: uiTextOmitted,
			ui_text_omitted_chars: uiTextMaterialization?.omittedChars || undefined,
			structured_keys: structuredKeys,
			has_structured: structuredValue !== undefined,
			structured: structuredSummary,
			structured_value: structuredMaterialization.value,
			structured_value_omitted: structuredMaterialization.omitted || undefined,
			structured_value_omitted_chars:
				structuredMaterialization.omittedChars || undefined,
			structured_value_omitted_records:
				structuredMaterialization.omittedRecords || undefined,
			has_detail: toolInvocation.detail_json !== undefined,
			detail: detailSummary,
			detail_value: detailMaterialization.value,
			detail_value_omitted: detailMaterialization.omitted || undefined,
			detail_value_omitted_chars:
				detailMaterialization.omittedChars || undefined,
			detail_value_omitted_records:
				detailMaterialization.omittedRecords || undefined,
			content_ref_count: contentRefs.length,
			error: errorSummary,
			generic,
			introspection,
			skill,
			mcp,
			image,
		},
	});
}

function imageToolDetailDTO(
	context: AppServerContext,
	toolInvocation: ToolInvocationRow,
	structured: Record<string, JsonValue> | undefined,
	viewBoundary: OperationDTO["view_boundary"],
): ImageToolDetailView | undefined {
	if (toolInvocation.tool_id === IMAGE_READ_TOOL_ID) return imageReadDetailDTO(context, toolInvocation, structured, viewBoundary);
	if (toolInvocation.tool_id !== IMAGE_GENERATION_TOOL_ID) return undefined;
	const input = jsonRecord(toolInvocation.input_json);
	const claimedArtifactId = stringField(structured, "artifact_id");
	const artifactId = toolInvocation.operation_artifact_ids?.includes(
		claimedArtifactId ?? "",
	)
		? claimedArtifactId
		: undefined;
	const mode = stringField(structured, "mode");
	const prompt = stringField(input, "prompt");
	return {
		image_detail_kind: "generation",
		mode: mode === "generate" || mode === "edit" ? mode : undefined,
		prompt_preview: prompt
			? textPreviewDTO(userVisibleToolString(prompt))
			: undefined,
		model: stringField(structured, "model"),
		artifact_id: artifactId,
		content_url: artifactId
			? artifactContentUrl(context, artifactId, viewBoundary.kind === "event_snapshot" ? viewBoundary.event_seq : undefined)
			: undefined,
		mime: stringField(structured, "mime"),
		size_bytes: numberField(structured, "size_bytes"),
		reference_count: numberField(structured, "reference_count"),
	};
}

/** The snapshot belongs to this exact invocation; a later change to the source file never shows here. */
function imageReadDetailDTO(
	context: AppServerContext,
	toolInvocation: ToolInvocationRow,
	structured: Record<string, JsonValue> | undefined,
	viewBoundary: OperationDTO["view_boundary"],
): ImageToolDetailView {
	const result = jsonRecord(toolInvocation.result_json);
	const image = parseToolResultImages(result?.images).find((candidate) => {
		if (candidate.source_tool_invocation_id !== toolInvocation.tool_invocation_id ||
			!toolInvocation.operation_artifact_ids?.includes(candidate.artifact_id)) return false;
		const artifact = readPublishedArtifactDigestSync(context.db, candidate.artifact_id, viewBoundary);
		return Boolean(artifact && artifact.mime === candidate.mime && artifact.size_bytes === candidate.size_bytes &&
			artifact.sha256 === candidate.sha256);
	});
	return {
		image_detail_kind: "read",
		path: stringField(jsonRecord(toolInvocation.input_json), "path") ?? stringField(structured, "path") ?? stringField(structured, "artifact_id"),
		...(image ? {
			artifact_id: image.artifact_id,
			content_url: artifactContentUrl(context, image.artifact_id, viewBoundary.kind === "event_snapshot" ? viewBoundary.event_seq : undefined),
			mime: image.mime,
			size_bytes: image.size_bytes,
			width: image.width,
			height: image.height,
		} : {}),
	};
}

const INTROSPECTION_VISIBLE_FILTERS = [
	"graph_node_id",
	"operation_kind",
	"operation_status",
	"outcome",
	"tool_id",
	"tool_kind",
	"invocation_surface",
	"execution_kind",
	"guard_kind",
	"status",
	"source_kind",
	"actor_kind",
	"lifecycle",
	"turn_kind",
	"wait_kind",
	"startup_status",
	"state",
	"enabled",
	"tool_name",
	"skill_name",
	"relative_path",
	"resource_kind",
	"active",
	"after_event_seq",
	"before_event_seq",
] as const;

function introspectionToolDetailDTO(
	toolInvocation: ToolInvocationRow,
	structured: Record<string, JsonValue> | undefined,
	error: ToolInvocationErrorSummaryDTO | undefined,
	resultSummary: string | undefined,
	resultSummaryOmitted: boolean | undefined,
	resultSummaryOmittedChars: number | undefined,
): IntrospectionToolDetailView | undefined {
	if (!toolInvocation.tool_id.startsWith("tool:introspection.")) return undefined;
	const input = jsonRecord(toolInvocation.input_json);
	const query = jsonRecord(input?.query) ?? input;
	const filter = jsonRecord(query?.filter);
	const currentFlowRunSelector = jsonRecord(filter?.flow_run);
	const queryKind =
		stringField(query, "kind") ?? stringField(query, "view") ?? stringField(structured, "query_kind") ?? stringField(structured, "view");
	const result = jsonRecord(toolInvocation.result_json);
	const detail = materializeIntrospection(structured, stringField(result, "modelText"));
	const introspectionResult = detail?.result;
	const selectedRecordKinds = new Set([
		"operation",
		"graph_version",
		"conversation",
		"conversation_turn",
		"prompt_context",
	]);
	const scope =
		query?.current === true || (currentFlowRunSelector?.type === "flow_run" &&
		currentFlowRunSelector.scope === "current")
			? "current_flow_run"
			: typeof filter?.flow_run_id === "string" ||
					typeof query?.flow_run_id === "string"
				? "selected_flow_run"
				: query?.graph_id || query?.graph_version_id || query?.graph_preview_id ||
					query?.invocation_id || query?.conversation_id || query?.turn_id ||
					query?.message_id || query?.model_call_id || query?.actor_id ||
					query?.spawn_id || query?.operation_id || (queryKind && selectedRecordKinds.has(queryKind))
					? "selected_record"
					: "session";
	const filters: NonNullable<IntrospectionToolDetailView["filters"]> = [];
	if (filter) {
		for (const field of INTROSPECTION_VISIBLE_FILTERS) {
			const value = filter[field];
			if (typeof value === "string") {
				filters.push({ field, value: userVisibleToolString(value) });
			} else if (typeof value === "number" || typeof value === "boolean") {
				filters.push({ field, value });
			}
		}
	}
	const reason =
		stringField(input, "reason") ?? stringField(structured, "reason");
	const reasonMaterialization = reason
		? materializeUserVisibleToolText(reason)
		: undefined;
	return {
		...detail,
		reason: reasonMaterialization?.text,
		reason_omitted: reasonMaterialization?.omitted || undefined,
		reason_omitted_chars: reasonMaterialization?.omittedChars || undefined,
		query_kind: queryKind,
		dataset_label: introspectionResult
			? `${introspectionResult.domain === "overview" ? "Overview" : `${introspectionResult.domain[0]?.toUpperCase()}${introspectionResult.domain.slice(1)} · ${introspectionResult.view}`}`
			: introspectionDatasetLabel(queryKind),
		scope,
		scope_label:
			scope === "current_flow_run"
				? "Current FlowRun"
				: scope === "selected_flow_run"
					? "Selected FlowRun"
					: scope === "selected_record"
						? "Selected record"
						: "Session",
		filters: filters.length > 0 ? filters : undefined,
		limit: numberField(input, "limit") ?? numberField(structured, "limit"),
		include_content:
			stringField(input, "include_content") ??
			stringField(structured, "include_content"),
		result_summary: resultSummary,
		result_summary_omitted: resultSummaryOmitted || undefined,
		result_summary_omitted_chars: resultSummaryOmittedChars || undefined,
		validation: error?.message
			? {
					status: "invalid",
					code: error.code,
					message: error.message,
					message_omitted: error.message_omitted,
					message_omitted_chars: error.message_omitted_chars,
					path: error.message.match(/\$\.[A-Za-z0-9_.]+/)?.[0],
				}
			: undefined,
	};
}

/** Classify the complete source, before safe previews can cut its JSON tail. */
function encodedToolResultFormat(text: string | undefined): "json" | undefined {
	if (!text || !["{", "["].includes(text.trimStart()[0] ?? "")) return undefined;
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === "object" ? "json" : undefined;
	} catch {
		return undefined;
	}
}

function genericToolDetailDTO(
	toolInvocation: ToolInvocationRow,
	input: {
		contentRefs: string[];
		evidenceFields: ToolInvocationEvidenceFieldsDTO;
		inputSummary?: ToolInvocationJsonSummaryDTO;
		inputValue?: JsonValue;
		inputValueOmitted?: boolean;
		inputValueOmittedChars?: number;
		inputValueOmittedRecords?: number;
		detailSummary?: ToolInvocationJsonSummaryDTO;
		errorSummary?: ToolInvocationErrorSummaryDTO;
		resultOk?: boolean;
		resultStatus?: string;
		resultSummary?: string;
		resultSummaryFormat?: "json";
		resultSummaryOmitted?: boolean;
		resultSummaryOmittedChars?: number;
		structuredKeys?: string[];
		structuredSummary?: ToolInvocationJsonSummaryDTO;
		structuredValue?: JsonValue;
		structuredValueOmitted?: boolean;
		structuredValueOmittedChars?: number;
		structuredValueOmittedRecords?: number;
		detailValue?: JsonValue;
		detailValueOmitted?: boolean;
		detailValueOmittedChars?: number;
		detailValueOmittedRecords?: number;
		uiText?: string;
		uiTextFormat?: "json";
		uiTextOmitted?: boolean;
		uiTextOmittedChars?: number;
	},
): GenericToolDetailView {
	return {
		tool_detail_kind: "generic",
		renderer_hint: "generic",
		...input.evidenceFields,
		tool_invocation_id: toolInvocation.tool_invocation_id,
		tool_id: toolInvocation.tool_id,
		tool_kind: toolInvocation.tool_kind,
		invocation_surface: toolInvocation.invocation_surface,
		operation_status: toolInvocation.operation_status,
		outcome: toolInvocation.outcome,
		has_input: toolInvocation.input_json !== undefined,
		input: input.inputSummary,
		input_value: input.inputValue,
		input_value_omitted: input.inputValueOmitted || undefined,
		input_value_omitted_chars: input.inputValueOmittedChars || undefined,
		input_value_omitted_records: input.inputValueOmittedRecords || undefined,
		input_ref: toolInvocation.source_tool_call_item_id,
		result_ref: toolInvocation.result_item_id,
		result_ok: input.resultOk,
		result_status: input.resultStatus,
		result_summary: input.resultSummary,
		result_summary_format: input.resultSummaryFormat,
		result_summary_omitted: input.resultSummaryOmitted || undefined,
		result_summary_omitted_chars: input.resultSummaryOmittedChars || undefined,
		ui_text: input.uiText,
		ui_text_format: input.uiTextFormat,
		ui_text_omitted: input.uiTextOmitted,
		ui_text_omitted_chars: input.uiTextOmittedChars || undefined,
		structured_keys: input.structuredKeys,
		has_structured: input.structuredSummary !== undefined,
		structured: input.structuredSummary,
		structured_value: input.structuredValue,
		structured_value_omitted: input.structuredValueOmitted || undefined,
		structured_value_omitted_chars:
			input.structuredValueOmittedChars || undefined,
		structured_value_omitted_records:
			input.structuredValueOmittedRecords || undefined,
		has_detail: toolInvocation.detail_json !== undefined,
		detail: input.detailSummary,
		detail_value: input.detailValue,
		detail_value_omitted: input.detailValueOmitted || undefined,
		detail_value_omitted_chars: input.detailValueOmittedChars || undefined,
		detail_value_omitted_records: input.detailValueOmittedRecords || undefined,
		content_refs: input.contentRefs.length > 0 ? input.contentRefs : undefined,
		content_ref_count: input.contentRefs.length,
		error: input.errorSummary,
	};
}

const TOOL_INVOCATION_JSON_SUMMARY_KEY_LIMIT = 8;
const TOOL_DETAIL_OBJECT_KEY_MAX_CHARS = 512;

function visibleToolObjectKey(key: string): string {
	const visible = userVisibleToolString(key);
	return visible.length <= TOOL_DETAIL_OBJECT_KEY_MAX_CHARS
		? visible
		: `${visible.slice(0, TOOL_DETAIL_OBJECT_KEY_MAX_CHARS)}…`;
}

function toolInvocationErrorSummaryDTO(
	toolInvocation: ToolInvocationRow,
	context: AppServerContext,
): ToolInvocationErrorSummaryDTO | undefined {
	const result = jsonRecord(toolInvocation.result_json);
	const error =
		jsonRecord(toolInvocation.error_json) ?? jsonRecord(result?.error);
	if (!error) return undefined;
	const detailBody = error.detail_json;
	const message = stringField(error, "message");
	const reason = stringField(error, "reason");
	const visibleMessage = message
		? materializeUserVisibleToolText(message)
		: undefined;
	const visibleReason = reason
		? materializeUserVisibleToolText(reason)
		: undefined;
	const summary: ToolInvocationErrorSummaryDTO = {
		code: normalizedPublicErrorCode(stringField(error, "code")),
		message: visibleMessage?.text,
		message_omitted: visibleMessage?.omitted || undefined,
		message_omitted_chars: visibleMessage?.omittedChars || undefined,
		retryable: booleanField(error, "retryable"),
		reason: visibleReason?.text,
		reason_omitted: visibleReason?.omitted || undefined,
		reason_omitted_chars: visibleReason?.omittedChars || undefined,
		has_detail_body: detailBody !== undefined ? true : undefined,
		detail: toolInvocationJsonSummaryDTO(detailBody, context),
	};
	return Object.values(summary).some((value) => value !== undefined)
		? summary
		: undefined;
}

function toolInvocationJsonSummaryDTO(
	value: JsonValue | undefined,
	context?: AppServerContext,
): ToolInvocationJsonSummaryDTO | undefined {
	if (value === undefined) return undefined;
	const values = Array.isArray(value)
		? value
		: isJsonObject(value)
			? Object.values(value)
			: [];
	const summary: ToolInvocationJsonSummaryDTO = {
		value_kind: jsonValueKind(value),
		has_string_values: values.some((item) => typeof item === "string"),
		has_number_values: values.some((item) => typeof item === "number"),
		has_boolean_values: values.some((item) => typeof item === "boolean"),
		has_null_values: values.some((item) => item === null),
		has_array_values: values.some((item) => Array.isArray(item)),
		has_object_values: values.some(isJsonObject),
	};
	if (Array.isArray(value)) {
		summary.item_count = value.length;
		return summary;
	}
	if (isJsonObject(value)) {
		const keys = (
			context ? visibleToolObjectKeys(value) : Object.keys(value)
		).sort((left, right) => left.localeCompare(right));
		summary.key_count = keys.length;
		summary.keys = keys.slice(0, TOOL_INVOCATION_JSON_SUMMARY_KEY_LIMIT);
		summary.keys_truncated =
			keys.length > TOOL_INVOCATION_JSON_SUMMARY_KEY_LIMIT;
		summary.key_limit = TOOL_INVOCATION_JSON_SUMMARY_KEY_LIMIT;
	}
	return summary;
}

function skillToolDetailDTO(
	toolInvocation: ToolInvocationRow,
): SkillToolDetailView | undefined {
	if (!isSkillToolInvocation(toolInvocation)) return undefined;
	return materializeSkillToolFields(
		{
			toolId:
				toolInvocation.tool_id === SKILL_LOAD_TOOL_ID
					? SKILL_LOAD_TOOL_ID
					: SKILL_RESOURCE_READ_TOOL_ID,
			inputJson: toolInvocation.input_json,
			resultJson: toolInvocation.result_json,
			errorJson: toolInvocation.error_json,
			linkedArtifactIds: toolInvocation.operation_artifact_ids ?? [],
		},
	);
}

function skillToolContentRefs(
	skill: SkillToolDetailView | undefined,
): string[] {
	if (!skill) return [];
	if (skill.content_refs) return skill.content_refs;
	return skill.artifact_id ? [skill.artifact_id] : [];
}

function skillToolEvidenceRole(
	skill: SkillToolDetailView | undefined,
	toolId: string,
	contentId: string,
): string {
	if (skill?.artifact_id && contentId === skill.artifact_id) {
		return "tool.skill.resource.read.content";
	}
	if (toolId === SKILL_LOAD_TOOL_ID) return "tool.skill.load.evidence";
	if (toolId === SKILL_RESOURCE_READ_TOOL_ID) {
		return "tool.skill.resource.read.evidence";
	}
	return "operation.evidence";
}

function mcpToolDetailDTO(
	toolInvocation: ToolInvocationRow,
	context: AppServerContext,
	viewBoundary: OperationDTO["view_boundary"] = { kind: "current_latest" },
): McpToolDetailView | undefined {
	if (!isMcpToolInvocation(toolInvocation)) return undefined;
	const result = jsonRecord(toolInvocation.result_json);
	const structured = jsonRecord(result?.structured);
	const images = parseToolResultImages(result?.images).flatMap((image) => {
		if (image.source_tool_invocation_id !== toolInvocation.tool_invocation_id ||
			!toolInvocation.operation_artifact_ids?.includes(image.artifact_id)) return [];
		const artifact = readPublishedArtifactDigestSync(context.db, image.artifact_id, viewBoundary);
		if (!artifact || artifact.mime !== image.mime || artifact.sha256 !== image.sha256 || artifact.size_bytes !== image.size_bytes) return [];
		return [{
			artifact_id: image.artifact_id, mime: image.mime, size_bytes: image.size_bytes,
			width: image.width, height: image.height, content_ordinal: image.part_ordinal,
		content_url: artifactContentUrl(context, image.artifact_id, viewBoundary.kind === "event_snapshot" ? viewBoundary.event_seq : undefined),
		}];
	});
	const parsed = parseMcpToolIdParts(toolInvocation.tool_id);
	const error =
		jsonRecord(toolInvocation.error_json) ?? jsonRecord(result?.error);
	const contentRefFields = mcpContentRefFields(structured, context);
	const contentRefs = mcpContentRefsFromFields(contentRefFields);
	const serverId = stringField(structured, "server_id") ?? parsed?.server_id;
	const toolName = stringField(structured, "tool_name") ?? parsed?.tool_name;
	const resultSummary = stringField(result, "summary");
	const structuredKind = stringField(structured, "kind");
	const errorCode = stringField(error, "code");
	const errorMessage = stringField(error, "message");
	const visibleErrorMessage = errorMessage
		? materializeUserVisibleToolText(errorMessage)
		: undefined;
	return {
		...(images.length ? { images } : {}),
		server_id: serverId ? userVisibleToolString(serverId) : undefined,
		tool_name: toolName ? userVisibleToolString(toolName) : undefined,
		result_summary: resultSummary
			? userVisibleToolString(resultSummary)
			: undefined,
		structured_kind: structuredKind
			? userVisibleToolString(structuredKind)
			: undefined,
		structured_keys: structured
			? visibleToolObjectKeys(structured).sort()
			: undefined,
		content_ref_fields: contentRefFields,
		content_refs: contentRefs.length > 0 ? contentRefs : undefined,
		error_code: errorCode,
		error_message: visibleErrorMessage?.text,
		error_message_omitted: visibleErrorMessage?.omitted || undefined,
		error_message_omitted_chars: visibleErrorMessage?.omittedChars || undefined,
	};
}

function parseMcpToolIdParts(
	toolId: string,
): { server_id: string; tool_name: string } | undefined {
	if (!toolId.startsWith("mcp:")) return undefined;
	const body = toolId.slice("mcp:".length);
	const firstDot = body.indexOf(".");
	if (firstDot <= 0 || firstDot === body.length - 1) return undefined;
	return {
		server_id: body.slice(0, firstDot),
		tool_name: body.slice(firstDot + 1),
	};
}

function mcpContentRefFields(
	structured: Record<string, JsonValue> | undefined,
	context?: AppServerContext,
): McpToolContentRefFieldDTO[] | undefined {
	if (!structured) return undefined;
	const refs: McpToolContentRefFieldDTO[] = [];
	const visibleFieldNames = Object.create(null) as Record<string, true>;
	for (const [key, value] of Object.entries(structured)) {
		if (typeof value === "string" && key.endsWith("_ref")) {
			const visibleBase = context ? visibleToolObjectKey(key) : key;
			const fieldName = uniqueVisibleToolObjectKey(
				visibleBase,
				visibleFieldNames,
			);
			visibleFieldNames[fieldName] = true;
			refs.push({
				field_name: fieldName,
				content_ref: value,
				role: mcpToolContentRefRole(fieldName),
			});
		}
	}
	return refs.length > 0 ? refs : undefined;
}

function mcpToolContentRefs(
	mcp: McpToolDetailView | undefined,
): string[] {
	if (mcp?.content_refs) return mcp.content_refs;
	return mcpContentRefsFromFields(mcp?.content_ref_fields);
}

function mcpContentRefsFromFields(
	fields: McpToolContentRefFieldDTO[] | undefined,
): string[] {
	if (!fields) return [];
	return uniqueStrings(fields.map((field) => field.content_ref));
}

function mcpToolEvidenceRole(
	mcp: McpToolDetailView,
	contentId: string,
): string {
	const fields = mcp.content_ref_fields;
	if (!fields) return "mcp.tool.result.content";
	for (const field of fields) {
		if (field.content_ref === contentId) return field.role;
	}
	return "mcp.tool.result.content";
}

function mcpToolContentRefRole(fieldName: string): string {
	return `mcp.tool.result.${fieldName.slice(0, -"_ref".length).replaceAll("_", ".")}`;
}

export function agentOperationDetailDTO(
	context: AppServerContext,
	row: OperationRow,
	operation: OperationDTO,
	toolInvocation: ToolInvocationRow,
	agentSpawn: AgentSpawnDetailFact | null,
): OperationDetailDTO {
	const input = jsonRecord(toolInvocation.input_json);
	const result = jsonRecord(toolInvocation.result_json);
	const contentRefs = toolInvocationContentRefs(toolInvocation);
	const prompt = stringField(input, "prompt");
	const resultSummary = stringField(result, "summary");
	const visiblePrompt = prompt === undefined ? undefined : materializeUserVisibleToolText(prompt);
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "agent",
		contentRefs,
		evidenceRefs: evidenceRefs(contentRefs, () => "tool.agent.spawn.evidence"),
		relatedRefs: uniqueCoreRuntimeRefs(
			agentOperationRelatedRefs(context, {
				toolInvocation,
				agentSpawn,
			}),
		),
		view: {
			kind: "agent",
			cancellation: operationCancellationDetail({
				outcome: toolInvocation.outcome,
				errorJson: toolInvocation.error_json,
			}),
			tool_invocation_id: toolInvocation.tool_invocation_id,
			tool_id: toolInvocation.tool_id,
			tool_kind: toolInvocation.tool_kind,
			invocation_surface: toolInvocation.invocation_surface,
			operation_status: toolInvocation.operation_status,
			outcome: toolInvocation.outcome,
			mode: stringField(input, "mode"),
			has_prompt: prompt !== undefined,
			prompt_chars: prompt?.length,
			prompt_preview: visiblePrompt ? {
				text: visiblePrompt.text,
				truncated: visiblePrompt.omitted,
				omitted_chars: visiblePrompt.omittedChars,
				max_chars: USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
			} : undefined,
			requested_kind: stringField(input, "requested_kind"),
			target_context: agentJsonSummaryDTO(input?.target_context),
			requested_ability_policy: agentJsonSummaryDTO(
				input?.requested_ability_policy,
			),
			result_ok: booleanField(result, "ok"),
			result_summary: resultSummary
				? userVisibleToolString(resultSummary)
				: undefined,
			spawn_state: agentSpawn ? "created" : "not_created",
			parent_actor_id: agentSpawn?.parent_actor_id,
			parent_conversation_id: agentSpawn?.parent_conversation_id,
			parent_turn_id: agentSpawn?.parent_turn_id,
			child_actor_id: agentSpawn?.child_actor_id,
			child_actor_kind: agentSpawn?.child_actor_kind,
			child_teammate_id: agentSpawn?.child_teammate_id,
			child_conversation_id: agentSpawn?.child_conversation_id,
			child_turn_id: agentSpawn?.child_turn_id,
			child_turn_status: agentSpawn?.child_turn_status,
			child_turn_ordinal: agentSpawn?.child_turn_ordinal,
			child_created_at: agentSpawn?.child_created_at,
			child_started_at: agentSpawn?.child_started_at,
			child_terminal_at: agentSpawn?.child_terminal_at,
			input_ref: toolInvocation.source_tool_call_item_id,
			result_ref: toolInvocation.result_item_id,
			error: toolInvocationErrorSummaryDTO(toolInvocation, context),
		},
	});
}

const AGENT_OPERATION_JSON_KEY_LIMIT = 8;

function agentJsonSummaryDTO(
	value: JsonValue | undefined,
): AgentOperationJsonSummaryDTO | undefined {
	if (value === undefined) return undefined;
	const kind = jsonValueKind(value);
	const summary: AgentOperationJsonSummaryDTO = {
		json_kind: kind,
		has_nested_values: hasNestedValues(value),
		has_string_values: hasValueKind(value, "string"),
		has_number_values: hasValueKind(value, "number"),
		has_boolean_values: hasValueKind(value, "boolean"),
	};
	if (kind === "object" && isJsonObject(value)) {
		const keys = visibleToolObjectKeys(value).sort((left, right) =>
			left.localeCompare(right),
		);
		summary.key_count = keys.length;
		summary.keys = keys.slice(0, AGENT_OPERATION_JSON_KEY_LIMIT);
		summary.keys_truncated = keys.length > AGENT_OPERATION_JSON_KEY_LIMIT;
		summary.key_limit = AGENT_OPERATION_JSON_KEY_LIMIT;
	}
	return summary;
}

export function searchOperationDetailDTO(
	context: AppServerContext,
	row: OperationRow,
	operation: OperationDTO,
	toolInvocation: ToolInvocationRow,
): OperationDetailDTO {
	const input = jsonRecord(toolInvocation.input_json);
	const result = jsonRecord(toolInvocation.result_json);
	const structured = jsonRecord(result?.structured);
	const contentRefs = toolInvocationContentRefs(toolInvocation);
	const searchKind = searchDetailKind(toolInvocation.tool_id);
	const searchRecords = searchOperationRecordsDTO(
		context,
		structured,
		searchKind,
	);
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "search",
		contentRefs,
		evidenceRefs: evidenceRefs(contentRefs, () => "tool.search.matches"),
		relatedRefs: conversationRelatedRefs(context, toolInvocation.conversation_id, toolInvocation.turn_id),
		view: {
			kind: "search",
			...(isEmptySearchResult(toolInvocation.tool_id, toolInvocation.outcome, toolInvocation.result_json) ? { empty_result: true as const } : {}),
			cancellation: operationCancellationDetail({
				outcome: toolInvocation.outcome,
				errorJson: toolInvocation.error_json,
			}),
			tool_invocation_id: toolInvocation.tool_invocation_id,
			tool_id: toolInvocation.tool_id,
			tool_kind: toolInvocation.tool_kind,
			invocation_surface: toolInvocation.invocation_surface,
			operation_status: toolInvocation.operation_status,
			outcome: toolInvocation.outcome,
			search_kind: searchKind,
			query: stringField(input, "query") ?? stringField(structured, "query"),
			pattern:
				stringField(input, "pattern") ?? stringField(structured, "pattern"),
			cwd_summary: operationPathSummaryDTO(
				stringField(structured, "effective_cwd") ??
					stringField(input, "cwd") ??
					stringField(structured, "cwd"),
				context,
			),
			include: toolInvocationJsonSummaryDTO(input?.include),
			exclude: toolInvocationJsonSummaryDTO(input?.exclude),
			include_patterns:
				stringArray(structured?.include) ?? stringArray(input?.include),
			exclude_patterns:
				stringArray(structured?.exclude) ?? stringArray(input?.exclude),
			case_sensitive:
				booleanField(structured, "case_sensitive") ??
				booleanField(input, "case_sensitive"),
			regex: booleanField(structured, "regex") ?? booleanField(input, "regex"),
			literal: booleanField(structured, "literal"),
			ignore_mode: stringField(structured, "ignore_mode"),
			hidden:
				booleanField(structured, "hidden") ?? booleanField(input, "hidden"),
			no_ignore:
				booleanField(structured, "no_ignore") ??
				booleanField(input, "no_ignore"),
			duration_ms: numberField(structured, "duration_ms"),
			match_count: numberField(structured, "match_count"),
			file_count: numberField(structured, "file_count"),
			preview_matches: toolInvocationJsonSummaryDTO(
				structured?.returned_matches,
			),
			preview_paths:
				searchKind === "glob"
					? searchRecords.records.map((record) => record.path)
					: undefined,
			records: searchRecords.records,
			records_truncated: searchRecords.truncated || undefined,
			records_omitted:
				searchRecords.omittedRecords > 0
					? searchRecords.omittedRecords
					: undefined,
			detail_omitted_chars:
				searchRecords.omittedChars > 0 ? searchRecords.omittedChars : undefined,
			truncated: booleanField(structured, "truncated"),
			input_ref: toolInvocation.source_tool_call_item_id,
			result_ref: toolInvocation.result_item_id,
			error: toolInvocationErrorSummaryDTO(toolInvocation, context),
		},
	});
}

function searchOperationRecordsDTO(
	context: AppServerContext,
	structured: Record<string, JsonValue> | undefined,
	searchKind: "grep" | "glob" | "search",
): {
	records: SearchOperationRecordDTO[];
	truncated: boolean;
	omittedRecords: number;
	omittedChars: number;
} {
	const records: SearchOperationRecordDTO[] = [];
	let remainingChars = SEARCH_DETAIL_TOTAL_CHARS;
	let omittedRecords = 0;
	let omittedChars = 0;
	if (searchKind === "glob") {
		const paths = stringArray(structured?.returned_paths);
		for (const [ordinal, rawPath] of paths.entries()) {
			const path = safeSearchResultPath(context, rawPath);
			const cost = path?.length ?? rawPath.length;
			if (!path || cost > remainingChars) {
				omittedRecords += paths.length - ordinal;
				omittedChars += paths
					.slice(ordinal)
					.reduce((total, item) => total + item.length, 0);
				break;
			}
			records.push({ ordinal, path });
			remainingChars -= cost;
		}
		return {
			records,
			truncated: omittedRecords > 0 || omittedChars > 0,
			omittedRecords,
			omittedChars,
		};
	}
	const values = jsonArray(structured?.returned_matches);
	for (const [ordinal, value] of values.entries()) {
		const record = jsonRecord(value);
		const rawText = stringField(record, "text");
		const path = safeSearchResultPath(context, stringField(record, "path"));
		const locationCost =
			(path?.length ?? 0) +
			(numberField(record, "line") === undefined ? 0 : 12) +
			(numberField(record, "column") === undefined ? 0 : 12) +
			(rawText === undefined ? 0 : 3);
		if (!path || locationCost > remainingChars) {
			omittedRecords += values.length - ordinal;
			omittedChars += values
				.slice(ordinal)
				.reduce<number>(
					(total, item) =>
						total + (stringField(jsonRecord(item), "text")?.length ?? 0),
					0,
				);
			break;
		}
		const preview = rawText === undefined
			? undefined
			: textPreviewDTO(
				rawText,
				Math.min(SEARCH_DETAIL_LINE_PREVIEW_CHARS, remainingChars - locationCost),
			);
		const text = preview === undefined ? {} : {
			text: preview.text,
			truncated: preview.truncated || undefined,
			omittedChars: preview.truncated ? preview.omitted_chars : undefined,
		};
		records.push({
			ordinal,
			path,
			line: numberField(record, "line"),
			column: numberField(record, "column"),
			column_unit:
				stringField(record, "column_unit") === "utf8_byte"
					? "utf8_byte"
					: undefined,
			text: text.text,
			text_truncated: text.truncated,
			text_omitted_chars: text.omittedChars,
			match_spans:
				text.text === undefined || rawText === undefined
					? undefined
					: searchMatchSpansDTO(record?.match_spans, rawText, text.text),
		});
		remainingChars -= locationCost + (text.text?.length ?? 0);
		omittedChars += text.omittedChars ?? 0;
	}
	return {
		records,
		truncated: omittedRecords > 0 || omittedChars > 0,
		omittedRecords,
		omittedChars,
	};
}

function safeSearchResultPath(
	context: AppServerContext,
	path: string | undefined,
): string | undefined {
	const summary = operationPathSummaryDTO(path, context);
	return summary?.relative_path ?? summary?.display_name;
}

/** The actual numbers of a file.read range; a legacy result without them gives nothing rather than a shape summary. */
function fileReadRangeDTO(range: Record<string, JsonValue> | undefined): FileReadOperationDetailView["range"] {
	if (!range) return undefined;
	const dto: NonNullable<FileReadOperationDetailView["range"]> = {};
	for (const key of ["start_line", "line_count", "start_byte", "end_byte"] as const) {
		const value = numberField(range, key);
		if (value !== undefined) dto[key] = value;
	}
	return Object.keys(dto).length ? dto : undefined;
}

function fileReadRequestDTO(input: Record<string, JsonValue> | undefined): FileReadOperationDetailView["request"] {
	if (!input) return undefined;
	const dto: NonNullable<FileReadOperationDetailView["request"]> = {};
	for (const key of ["start_line", "max_lines", "max_bytes", "start_byte"] as const) {
		const value = numberField(input, key);
		if (value !== undefined) dto[key] = value;
	}
	// Omitted limits do not mean "the whole file": the Tool reads under its defaults
	// (validateFileReadInput), so the detail shows those and marks them as defaults.
	const defaults: NonNullable<typeof dto.defaults_applied> = [];
	if (dto.start_line === undefined && dto.start_byte === undefined) { dto.start_line = 1; defaults.push("start_line"); }
	if (dto.max_lines === undefined) { dto.max_lines = DEFAULT_MAX_LINES; defaults.push("max_lines"); }
	if (dto.max_bytes === undefined) { dto.max_bytes = DEFAULT_MAX_BYTES; defaults.push("max_bytes"); }
	if (defaults.length) dto.defaults_applied = defaults;
	return dto;
}

export function fileReadOperationDetailDTO(
	context: AppServerContext,
	row: OperationRow,
	operation: OperationDTO,
	toolInvocation: ToolInvocationRow,
): OperationDetailDTO {
	const input = jsonRecord(toolInvocation.input_json);
	const result = jsonRecord(toolInvocation.result_json);
	const structured = jsonRecord(result?.structured);
	const contentRef = stringField(structured, "content_ref");
	const contentRefs = uniqueStrings([
		...toolInvocationContentRefs(toolInvocation),
		...(contentRef ? [contentRef] : []),
	]);
	const previewText = stringField(structured, "preview");
	const boundedPreview = previewText === undefined
		? undefined
		: textPreviewDTO(previewText, FILE_READ_DETAIL_PREVIEW_CHARS);
	const preview = boundedPreview === undefined ? {} : {
		text: boundedPreview.text,
		truncated: boundedPreview.truncated || undefined,
		omittedChars: boundedPreview.truncated ? boundedPreview.omitted_chars : undefined,
	};
	const inputPath = stringField(input, "path") ?? stringField(input, "artifact_id");
	const view: FileReadOperationDetailView = {
		kind: "file_read",
		cancellation: operationCancellationDetail({
			outcome: toolInvocation.outcome,
			errorJson: toolInvocation.error_json,
		}),
		tool_invocation_id: toolInvocation.tool_invocation_id,
		tool_id: toolInvocation.tool_id,
		tool_kind: toolInvocation.tool_kind,
		invocation_surface: toolInvocation.invocation_surface,
		operation_status: toolInvocation.operation_status,
		outcome: toolInvocation.outcome,
		target_path: operationPathSummaryDTO(
			stringField(structured, "path") ?? inputPath,
			context,
			inputPath,
		),
		cwd_summary: operationPathSummaryDTO(stringField(input, "cwd"), context),
		exists: booleanField(structured, "exists"),
		encoding: stringField(structured, "encoding"),
		size_bytes: numberField(structured, "size_bytes"),
		line_count: numberField(structured, "line_count"),
		range: fileReadRangeDTO(jsonRecord(structured?.range)),
		request: fileReadRequestDTO(input),
		preview: preview.text,
		preview_omitted: preview.truncated,
		preview_omitted_chars: preview.omittedChars,
		truncated: booleanField(structured, "truncated"),
		sha256: stringField(structured, "sha256"),
		content_ref: contentRef,
		input_ref: toolInvocation.source_tool_call_item_id,
		result_ref: toolInvocation.result_item_id,
		error: toolInvocationErrorSummaryDTO(toolInvocation, context),
	};
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "file_read",
		contentRefs,
		evidenceRefs: evidenceRefs(contentRefs, (contentId) =>
			fileReadEvidenceRole(contentRef, contentId),
		),
		relatedRefs: conversationRelatedRefs(context, toolInvocation.conversation_id, toolInvocation.turn_id),
		view,
	});
}

export function fileChangeOperationDetailDTO(
	context: AppServerContext,
	row: OperationRow,
	operation: OperationDTO,
	toolInvocation: ToolInvocationRow,
): OperationDetailDTO {
	const result = jsonRecord(toolInvocation.result_json);
	const structured = jsonRecord(result?.structured);
	const absolutePath = stringField(structured, "path");
	const targetPath = operationPathSummaryDTO(absolutePath, context);
	const diffArtifactId = stringField(structured, "diff_artifact_id");
	const diffInline = stringField(structured, "diff_inline");
	const contentRefs = fileChangeContentRefs(toolInvocation, structured);
	return operationDetailOkDTO(context, row, operation, {
		detailKind: "file_change",
		contentRefs,
		evidenceRefs: evidenceRefs(contentRefs, (contentId) =>
			fileChangeEvidenceRole(toolInvocation.tool_id, structured, contentId),
		),
		relatedRefs: conversationRelatedRefs(context, toolInvocation.conversation_id, toolInvocation.turn_id),
		view: {
			kind: "file_change",
			cancellation: operationCancellationDetail({
				outcome: toolInvocation.outcome,
				errorJson: toolInvocation.error_json,
			}),
			tool_invocation_id: toolInvocation.tool_invocation_id,
			tool_id: toolInvocation.tool_id,
			tool_kind: toolInvocation.tool_kind,
			invocation_surface: toolInvocation.invocation_surface,
			operation_status: toolInvocation.operation_status,
			outcome: toolInvocation.outcome,
			change_kind: fileChangeKind(toolInvocation.tool_id),
			target_path: targetPath,
			created: booleanField(structured, "created"),
			bytes_written: numberField(structured, "bytes_written"),
			replacements: numberField(structured, "replacement_count"),
			changed_ranges: toolInvocationJsonSummaryDTO(structured?.changed_ranges),
			before_hash: stringField(structured, "before_hash"),
			after_hash: stringField(structured, "after_hash"),
			diff_ref: diffArtifactId,
			diff_preview:
				fileDiffPreviewDTO(
					context,
					diffArtifactId,
					absolutePath,
					targetPath?.relative_path ?? targetPath?.display_name,
				) ??
				fileDiffPreviewFromText(
					diffInline,
					absolutePath,
					targetPath?.relative_path ?? targetPath?.display_name,
				),
			input_ref: toolInvocation.source_tool_call_item_id,
			result_ref: toolInvocation.result_item_id,
			error: toolInvocationErrorSummaryDTO(toolInvocation, context),
		},
	});
}

const FILE_DIFF_PREVIEW_CHARS = 12_000;

function fileDiffPreviewDTO(
	context: AppServerContext,
	diffRef: string | undefined,
	absolutePath: string | undefined,
	displayPath: string | undefined,
	maxChars = FILE_DIFF_PREVIEW_CHARS,
): FileChangeOperationDetailView["diff_preview"] {
	if (!diffRef) return undefined;
	let text: string | null;
	try {
		text = readPublishedArtifactTextSync(context.db, diffRef, { kind: "current_latest" });
	} catch {
		return undefined;
	}
	return fileDiffPreviewFromText(
		text ?? undefined,
		absolutePath,
		displayPath,
		maxChars,
	);
}

function fileDiffPreviewFromText(
	text: string | undefined,
	absolutePath: string | undefined,
	displayPath: string | undefined,
	maxChars = FILE_DIFF_PREVIEW_CHARS,
): FileChangeOperationDetailView["diff_preview"] {
	if (!text) return undefined;
	const safeText =
		absolutePath && displayPath
			? text.replaceAll(absolutePath, displayPath)
			: text;
	return {
		...textPreviewDTO(safeText, maxChars),
		// Preserve the original comparison even when maxChars is NaN.
		truncated: safeText.length > maxChars,
	};
}

function searchDetailKind(toolId: string): "grep" | "glob" | "search" {
	if (toolId === SEARCH_GREP_TOOL_ID) return "grep";
	if (toolId === SEARCH_GLOB_TOOL_ID) return "glob";
	return "search";
}

function fileReadEvidenceRole(
	contentRef: string | undefined,
	contentId: string,
): string {
	if (contentRef && contentId === contentRef) return "tool.file.read.content";
	return "tool.file.read.evidence";
}

function fileChangeKind(
	toolId: string,
): FileChangeOperationDetailView["change_kind"] {
	if (toolId === FILE_WRITE_TOOL_ID) return "write";
	if (toolId === FILE_UPDATE_TOOL_ID) return "update";
	return "file";
}

function fileChangeContentRefs(
	toolInvocation: ToolInvocationRow,
	structured: Record<string, JsonValue> | undefined,
): string[] {
	return uniqueStrings([
		...toolInvocationContentRefs(toolInvocation),
		...(stringField(structured, "diff_artifact_id")
			? [stringField(structured, "diff_artifact_id") as string]
			: []),
	]);
}

function fileChangeEvidenceRole(
	toolId: string,
	ignoredStructured: Record<string, JsonValue> | undefined,
	ignoredContentId: string,
): string {
	if (toolId === FILE_WRITE_TOOL_ID) return "tool.file.write.diff";
	if (toolId === FILE_UPDATE_TOOL_ID) return "tool.file.update.diff";
	return "tool.file.diff";
}
