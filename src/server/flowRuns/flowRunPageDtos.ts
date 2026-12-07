import { nodeResultContentUrl, outputContentUrl, variableContentUrl } from "../readModel/contentUrls";
import { displayedValueKind, jsonValueKindName } from "./flowValueKind";
import { type JsonValue, wellFormedJson, wellFormedText } from "../../core";
import type { GraphVariableDecl } from "../../graph";
import type { FlowRunNodeExecutionState } from "../../graphCanvas";
import type {
	ConversationItemRow,
	FlowVariableRow,
	NodeResultRow,
	NodeRunRow,
	OutputNodeEmissionRow,
} from "../../storage";
import { stableJson } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { nodeResultContentSource, outputEmissionContentSource, readableFlowRunOutputContent } from "./flowOutputContent";
import type {
	FlowVariableDTO,
	FlowVariableValueShapeDTO,
	NodeResultSummaryDTO,
	NodeRunAINodeInteractionDTO,
	NodeRunAINodeRuntimeDTO,
	NodeRunDecisionValueDTO,
	NodeRunSummaryDTO,
	OutputNodeEmissionDTO,
	PendingAINodeUserMessageDTO,
} from "./flowRunPageContracts";
import { textPreviewDTO } from "../readModel/textPreview";

export function nodeRunSummaryDTO(
	row: NodeRunRow,
	input: {
		executionState: FlowRunNodeExecutionState;
		executionOperationRef?: NodeRunSummaryDTO["execution_operation_ref"];
		aiNodeRuntimeByNodeRunId?: Map<string, NodeRunAINodeRuntimeDTO>;
		aiNodeInteractionByNodeRunId?: Map<string, NodeRunAINodeInteractionDTO>;
		pendingAINodeUserMessages?: QueuedAINodeGuidance[];
	},
): NodeRunSummaryDTO {
	const decision = decisionSelection(row.result_json_body);
	return {
		node_run_id: row.node_run_id,
		execution_operation_ref: input.executionOperationRef,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		status: row.status,
		execution_state: input.executionState,
		ready_event_seq: row.ready_event_seq,
		selected_edge_id: decision?.selected_edge_id,
		decision_value: nodeRunDecisionValueDTO(decision?.decision_value),
		result_node_result_id: row.result_node_result_id,
		has_error: row.error_json !== undefined,
		error_kind: jsonValueKindName(row.error_json),
		created_at: row.created_at,
		started_at: row.started_at,
		terminal_at: row.terminal_at,
		pending_ai_node_user_message_count: countQueuedAINodeGuidance(
			row.node_run_id,
			input.pendingAINodeUserMessages,
		),
		ai_node_runtime: input.aiNodeRuntimeByNodeRunId?.get(row.node_run_id),
		ai_node_interaction: input.aiNodeInteractionByNodeRunId?.get(
			row.node_run_id,
		),
	};
}

export function nodeRunAINodeInteractionDTO(
	row: NodeRunRow,
	input: {
		sessionId: string;
		queuedAINodeGuidanceCount: number;
		latestAssistantOutput?: Pick<ConversationItemRow, "item_id" | "text_body">;
		runtime?: NodeRunAINodeRuntimeDTO;
	},
): NodeRunAINodeInteractionDTO | undefined {
	const canContinue = input.queuedAINodeGuidanceCount === 0;
	const targetRef = {
		kind: "node_run" as const,
		session_id: input.sessionId,
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
	};
	return {
		state: "waiting_interaction",
		can_send_message: true,
		can_continue: canContinue,
		continue_selection_order: [
			"user_text",
			"latest_assistant_output",
			"fixed_fallback",
		],
		blocked_reason: canContinue ? undefined : "queued_guidance",
		conversation_id: input.runtime?.conversation_id,
		turn_id: input.runtime?.turn_id,
		latest_assistant_output_item_id: input.latestAssistantOutput?.item_id,
		latest_assistant_output_preview: input.latestAssistantOutput?.text_body
			? textPreviewDTO(input.latestAssistantOutput.text_body)
			: undefined,
		actions: [
			{
				action_id: "ai_node.message",
				label: "Message",
				kind: "command",
				target_ref: targetRef,
			},
			{
				action_id: "ai_node.continue",
				label: "Continue",
				kind: "command",
				target_ref: targetRef,
				disabled: !canContinue,
			},
		],
	};
}

export function flowVariableDTO(
	row: FlowVariableRow,
	declaration: GraphVariableDecl,
	context?: AppServerContext,
): FlowVariableDTO {
	const hasValue = row.is_set && row.value_json !== undefined;
	const value = row.value_json;
	return {
		flow_run_id: row.flow_run_id,
		graph_version_id: row.graph_version_id,
		variable_name: row.variable_name,
		variable_type: declaration.type,
		description: declaration.description,
		has_initial: declaration.initial !== undefined,
		is_set: row.is_set,
		has_value: hasValue,
		value_kind: hasValue ? jsonValueKind(value) : undefined,
		value_preview: hasValue ? flowVariableValuePreviewDTO(value, context) : undefined,
		value_content_url: hasValue && context
			? variableContentUrl(context.sessionId, row.flow_run_id, row.variable_name)
			: undefined,
		value_shape: hasValue ? flowVariableValueShapeDTO(value) : undefined,
	};
}

export function pendingAINodeUserMessageDTO(
	row: QueuedAINodeGuidance,
	queuePosition: number,
): PendingAINodeUserMessageDTO {
	return {
		input_item_id: row.input_item_id,
		command_id: row.command_id,
		status: "queued",
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		conversation_id: row.conversation_id,
		queue_position: queuePosition,
		message_preview: textPreviewDTO(row.text_body ?? ""),
		created_at: row.created_at,
		updated_at: row.updated_at,
	};
}

export function nodeResultSummaryDTO(row: NodeResultRow, context: AppServerContext): NodeResultSummaryDTO {
	const visible = readableFlowRunOutputContent(nodeResultContentSource(row), row.value_kind);
	return {
		node_result_id: row.node_result_id,
		content_url: nodeResultContentUrl(context.sessionId, row.flow_run_id, row.node_result_id),
		node_run_id: row.node_run_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		value_kind: displayedValueKind(row),
		result_preview: textPreviewDTO(visible),
		created_at: row.created_at,
	};
}

export function outputNodeEmissionDTO(
	row: OutputNodeEmissionRow,
	context?: AppServerContext,
	source?: NodeResultRow,
): OutputNodeEmissionDTO {
	const valueKind = displayedValueKind(source);
	return {
		output_emission_id: row.output_emission_id,
		node_run_id: row.node_run_id,
		graph_node_id: row.graph_node_id,
		source_node_result_id: row.source_node_result_id,
		value_kind: valueKind,
		content_url: context ? outputContentUrl(context.sessionId, row.flow_run_id, row.output_emission_id) : undefined,
		output_preview: textPreviewDTO(readableFlowRunOutputContent(outputEmissionContentSource(row, source), source?.value_kind)),
		created_at: row.created_at,
	};
}

function decisionSelection(
	value: JsonValue | undefined,
): { selected_edge_id: string; decision_value?: JsonValue } | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return typeof value.selected_edge_id === "string"
		? {
				selected_edge_id: value.selected_edge_id,
				decision_value: value.decision_value,
			}
		: undefined;
}

function flowVariableValuePreviewDTO(value: JsonValue | undefined, context?: AppServerContext) {
	if (value === undefined) return undefined;
	if (!context) return isPrimitiveJsonValue(value) ? textPreviewDTO(stableJson(value)) : undefined;
	// The row belongs to this FlowRun's immutable Snapshot. Preview that row,
	// including structured values, rather than the Graph's latest Watch value.
	return textPreviewDTO(publicFlowRunVariableText(value));
}

/**
 * Shared by the bounded Flow page and its complete exact-Run content route: the value as stored, as
 * JSON. A variable shaped like a node result ({ text, data }) is still a plain value, never re-rendered.
 */
export function publicFlowRunVariableText(value: JsonValue): string {
	if (typeof value === "string") return stableJson(wellFormedText(value));
	return JSON.stringify(wellFormedJson(value), null, 2);
}

function countQueuedAINodeGuidance(
	nodeRunId: string,
	messages: QueuedAINodeGuidance[] | undefined,
): number {
	if (!messages) return 0;
	return messages.filter((message) => message.node_run_id === nodeRunId).length;
}

export type QueuedAINodeGuidance = {
	input_item_id: string;
	command_id: string;
	flow_run_id: string;
	node_run_id: string;
	conversation_id: string;
	text_body?: string;
	created_at: string;
	updated_at: string;
};

function jsonValueKind(value: JsonValue | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function nodeRunDecisionValueDTO(
	value: JsonValue | undefined,
): NodeRunDecisionValueDTO | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return { value_kind: "string", value };
	if (typeof value === "number") return { value_kind: "number", value };
	if (typeof value === "boolean") return { value_kind: "boolean", value };
	if (value === null) return { value_kind: "null", value: null };
	return containerValueShapeDTO(value);
}

function flowVariableValueShapeDTO(
	value: JsonValue | undefined,
): FlowVariableValueShapeDTO | undefined {
	if (value === undefined || value === null || typeof value !== "object") {
		return undefined;
	}
	return containerValueShapeDTO(value);
}

function containerValueShapeDTO(value: JsonValue[] | Record<string, JsonValue>): FlowVariableValueShapeDTO {
	if (Array.isArray(value)) {
		return {
			value_kind: "array",
			item_count: value.length,
			primitive_item_count: value.filter(isPrimitiveJsonValue).length,
			nested_item_count: value.filter(isNestedJsonValue).length,
		};
	}
	const keys = Object.keys(value).sort();
	return {
		value_kind: "object",
		key_count: keys.length,
		keys: keys.slice(0, 12),
		truncated_keys: keys.length > 12,
		primitive_value_count:
			Object.values(value).filter(isPrimitiveJsonValue).length,
		nested_value_count: Object.values(value).filter(isNestedJsonValue).length,
	};
}

function isPrimitiveJsonValue(value: JsonValue): boolean {
	return value === null || typeof value !== "object";
}

function isNestedJsonValue(value: JsonValue): boolean {
	return typeof value === "object" && value !== null;
}
