import { asObject, json as toJson } from "../../introspection";
import type { IntrospectionRequest } from "../../introspection";
import { readOperationDetailSnapshotSync } from "../operations/operationSnapshotReader";
import type { ToolInvocationDetailFact } from "../operations/operationDetailFactReader";
import { readIntrospectionConversationTurnsExactSync } from "./introspectionHistoryListReadPlans";
import { readGraphVersionAtEventSeqSync } from "./graphVersions";
import type { JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";
import {
	materializeToolResult,
	type NormalizedToolResult,
} from "../operations/toolResultCodec";
import {
	duration,
	latestMessage,
	messageAtSnapshot,
	messageBody,
	messageSummary,
	pick,
	summaryText,
	summaryValue,
} from "./introspectionSummary";

const json = (value: unknown): Record<string, JsonValue> =>
	asObject(toJson(value));

const operationColumns = [
	"operation_status",
	"outcome",
	"created_at",
	"started_at",
	"terminal_at",
];
const ownerColumns = [
	"flow_run_id",
	"actor_id",
	"conversation_id",
	"turn_id",
	"node_run_id",
	"graph_node_id",
	"attempt",
];

export function toolFields(toolId: string): string[] {
	return [
		"input",
		"result",
		"error",
		"artifact",
		...(toolId === "tool:shell.exec" ? ["command", "stdout", "stderr"] : []),
		...(toolId === "tool:file.read" ? ["content"] : []),
		...(toolId.startsWith("tool:search.") ? ["matches"] : []),
	];
}

export function retainedToolResult(
	tool: ToolInvocationDetailFact,
): JsonValue | undefined {
	if (tool.result?.structured !== undefined) return tool.result.structured;
	const saved = asObject(tool.result_json);
	if (Object.hasOwn(saved, "structured")) return saved.structured;
	return tool.result_json;
}

export function savedIntrospectionResult(
	tx: StorageReader,
	tool: ToolInvocationDetailFact,
) {
	if (!tool.tool_id.startsWith("tool:introspection.")) return undefined;
	if (tool.result) return tool.result;
	const saved = asObject(retainedToolResult(tool));
	if (
		saved.tool_invocation_id === tool.tool_invocation_id &&
		saved.payload_kind === "tool_result"
	)
		return materializeToolResult(tx, saved as unknown as NormalizedToolResult);
	return undefined;
}

/** Directly retained targets only; never load referenced historical query results. */
export function toolSummary(
	tx: StorageReader,
	snapshot: number,
	row: Record<string, JsonValue>,
	request: IntrospectionRequest,
): Record<string, JsonValue> {
	const id = String(row.tool_invocation_id ?? row.operation_id);
	const facts = readOperationDetailSnapshotSync(tx, id, snapshot);
	const tool = facts?.toolInvocation;
	if (!tool)
		return pick(row, ["tool_invocation_id", "tool_id", ...operationColumns]);
	const input = asObject(tool.input_json);
	const result = asObject(retainedToolResult(tool));
	const summary =
		tool.result?.summary ??
		savedIntrospectionResult(tx, tool)?.summary ??
		asObject(tool.result_json).summary;
	const target = tool.tool_id.startsWith("tool:introspection.")
		? json(
				pick(input, [
					"view",
					"graph_id",
					"flow_run_id",
					"conversation_id",
					"invocation_id",
					"field",
					"sections",
				]),
			)
		: (input.path ??
			input.file_path ??
			input.command ??
			input.query ??
			input.pattern ??
			input.url ??
			input.graph_id);
	return json({
		tool_invocation_id: id,
		tool_id: tool.tool_id,
		name: tool.tool_id.replace(/^tool:/, ""),
		...pick(json(tool) as Record<string, JsonValue>, [
			...operationColumns,
			...ownerColumns,
		]),
		...duration(json(facts.operation) as Record<string, JsonValue>),
		...(target !== undefined && (typeof target !== "object" || target === null || Object.keys(target).length > 0)
			? {
					target:
						typeof target === "string" ? summaryText(target, request) : target,
				}
			: {}),
		...(typeof summary === "string"
			? { summary: summaryText(summary, request) }
			: {}),
		...(tool.error_json !== undefined || tool.result?.error
			? {
					error: summaryValue(
						tool.error_json ?? json(tool.result?.error),
						request,
					),
				}
			: {}),
		...(result.exit_code !== undefined ? { exit_code: result.exit_code } : {}),
		...(result.total_matches !== undefined
			? { total_matches: result.total_matches }
			: {}),
		result_available:
			tool.result_json !== undefined || tool.result !== undefined,
		fields: toolFields(tool.tool_id),
	});
}

export function querySummary(
	tx: StorageReader,
	snapshot: number,
	view: string,
	row: Record<string, JsonValue>,
	request: IntrospectionRequest,
): Record<string, JsonValue> {
	if (view === "tools") return toolSummary(tx, snapshot, row, request);
	if (view === "conversations") {
		const last = latestMessage(tx, snapshot, {
			conversationId: String(row.conversation_id),
		});
		return json({
			...pick(row, [
				"conversation_id",
				"title",
				"owner_actor_id",
				"created_at",
				"closed_at",
			]),
			owner: row.owner,
			lifecycle: row.closed_at ? "closed" : "open",
			...(last
				? {
						latest_activity_at: last.occurred_at,
						latest_message: messageSummary(tx, last, request),
					}
				: {}),
		});
	}
	if (view === "turns") {
		const input = messageAtSnapshot(tx, snapshot, String(row.input_item_id));
		const output = latestMessage(
			tx,
			snapshot,
			{ turnId: String(row.turn_id) },
			true,
		);
		const terminal = tx.sqlite
			.prepare(
				"SELECT payload_json FROM events WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.terminal' AND event_seq<=? ORDER BY event_seq DESC LIMIT 1",
			)
			.get(String(row.turn_id), snapshot) as
			| { payload_json: string }
			| undefined;
		const error = terminal
			? asObject(JSON.parse(terminal.payload_json)).error
			: undefined;
		return json({
			...pick(row, [
				"turn_id",
				"conversation_id",
				"actor_id",
				"actor_discriminator",
				"node_run_id",
				"parent_turn_id",
				"turn_ordinal",
				"status",
				"created_at",
				"started_at",
				"terminal_at",
				"execution_teammate_id",
			]),
			executor: row.actor,
			...duration(row),
			...(input ? { task: summaryText(messageBody(input).text, request) } : {}),
			...(output
				? { answer: summaryText(messageBody(output).text, request) }
				: {}),
			...(error !== undefined ? { error: summaryValue(error, request) } : {}),
		});
	}
	if (view === "agents") {
		const turn = row.active_turn_id
			? readIntrospectionConversationTurnsExactSync(tx, {
					limit: 1,
					through_event_seq: snapshot,
					filter: { turn_id: String(row.active_turn_id) },
				})[0]
			: undefined;
		const input = turn
			? messageAtSnapshot(tx, snapshot, turn.input_item_id)
			: undefined;
		return json({
			...pick(row, [
				"actor_id",
				"actor_kind",
				"teammate_id",
				"parent_actor_id",
				"primary_conversation_id",
				"lifecycle",
				"active_turn_id",
				"active_node_run_id",
				"created_at",
			]),
			role: row.actor_kind,
			work_status: turn?.status ?? "idle",
			...(input ? { task: summaryText(messageBody(input).text, request) } : {}),
		});
	}
	if (view === "spawns") {
		const output = latestMessage(
			tx,
			snapshot,
			{ turnId: String(row.child_turn_id) },
			true,
		);
		const input = messageAtSnapshot(
			tx,
			snapshot,
			String(row.child_input_item_id),
		);
		const task = input ? messageBody(input).text : undefined;
		return json({
			...pick(row, [
				"agent_spawn_id",
				"parent_actor_id",
				"parent_turn_id",
				"child_actor_id",
				"child_actor_kind",
				"child_conversation_id",
				"child_turn_id",
				"child_turn_status",
				"created_at",
				"child_started_at",
				"child_terminal_at",
			]),
			task: summaryText(
				task ??
					(typeof row.spawn_instruction === "string"
						? row.spawn_instruction
						: undefined),
				request,
			),
			...(output
				? { result: summaryText(messageBody(output).text, request) }
				: {}),
		});
	}
	const id = String(
		row.operation_id ?? row.model_call_id ?? row.typescript_execution_id,
	);
	const facts = readOperationDetailSnapshotSync(tx, id, snapshot);
	if (!facts) return row;
	const operation = json(facts.operation) as Record<string, JsonValue>;
	if (view === "operations") {
		const specific = facts.toolInvocation
			? toolSummary(tx, snapshot, { tool_invocation_id: id }, request)
			: querySummary(
					tx,
					snapshot,
					facts.modelCall
						? "models"
						: facts.typeScriptExecution
							? "typescript"
							: "shell",
					row,
					request,
				);
		return {
			...specific,
			operation_id: id,
			operation_kind: operation.operation_kind!,
		};
	}
	if (facts.modelCall) {
		const model = json(facts.modelCall) as Record<string, JsonValue>;
		return json({
			...pick(model, [
				"model_call_id",
				"provider_id",
				"model_id",
				"call_ordinal",
				...operationColumns,
				...ownerColumns,
				"response_first_item_id",
				"response_last_item_id",
			]),
			...duration(operation),
			...(facts.modelResponse?.assistant_text !== undefined
				? { answer: summaryText(facts.modelResponse.assistant_text, request) }
				: {}),
			...(facts.modelResponse?.tool_calls?.length
				? { tools: facts.modelResponse.tool_calls.map((call) => call.tool_id) }
				: {}),
			...(model.usage_json !== undefined ? { usage: model.usage_json } : {}),
			...(model.error_json !== undefined
				? { error: summaryValue(model.error_json, request) }
				: {}),
		});
	}
	if (facts.typeScriptExecution) {
		const ts = json(facts.typeScriptExecution) as Record<string, JsonValue>;
		const version = readGraphVersionAtEventSeqSync(
			tx,
			String(ts.graph_snapshot_id),
			snapshot,
		);
		const nodes = asObject(version?.graph_payload_json).nodes;
		const node = Array.isArray(nodes)
			? nodes
					.map(asObject)
					.find((node) => node.graph_node_id === ts.graph_node_id)
			: undefined;
		return json({
			...pick(ts, [
				"typescript_execution_id",
				"flow_run_id",
				...operationColumns,
				"node_run_id",
				"graph_node_id",
				"attempt",
			]),
			name: node?.label ?? ts.graph_node_id,
			description: node?.description,
			...duration(operation),
			result: summaryValue(ts.result_json, request),
			...(ts.diagnostics_json !== undefined
				? { diagnostics: summaryValue(ts.diagnostics_json, request) }
				: {}),
		});
	}
	return json({
		...pick(operation, ["operation_id", "operation_kind", ...operationColumns]),
		...duration(operation),
		...(facts.shellProcess
			? {
					name: "Shell process",
					command: summaryText(facts.shellProcess.command, request),
					process_ref: facts.shellProcess.process_ref,
					origin_tool_invocation_id:
						facts.shellProcess.origin_tool_invocation_id,
				}
			: {}),
	});
}
