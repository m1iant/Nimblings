import { type JsonValue } from "../../../core";
import { type GraphNode } from "../../../graph";
import {
	failNode,
	parseJsonValue,
	publishNodeResult,
	type SessionDbHandle,
	type StorageReader,
} from "../../../storage";
import { directNodeToolProvenance } from "./directToolNodeExecution";
import { type NodeExecutionInput } from "./nodeExecutionInput";

/** InputNode asks its fixed question. Dynamic questions belong to an AINode. */
type InputNodeQuestionConfig = { prompt?: string };

const DEFAULT_INPUT_NODE_QUESTION = "Input required";

export function composeInputNodeQuestion(input: {
	config: InputNodeQuestionConfig;
	label?: string;
}): string {
	return [input.config.prompt, input.label].find((value) => value !== undefined && value.trim().length > 0)
		?? DEFAULT_INPUT_NODE_QUESTION;
}


export async function executeInputNode(
	input: NodeExecutionInput,
	node: Extract<GraphNode, { kind: "InputNode" }>,
): Promise<void> {
	const answered = readDirectInputAnswer(input.deps.db, input.nodeRunId);
	if (answered !== undefined) {
		publishNodeResult(input.deps.db, {
			node_run_id: input.nodeRunId,
			value: { kind: "json", value: answered },
			created_at: input.now(),
		});
		return;
	}
	const execution = await input.deps.toolInvocationService.execute({
		tool_id: "tool:user.input_request",
		input: {
			// The question is fixed; upstream results never become question text.
			prompt: composeInputNodeQuestion({ config: node.config, label: node.label }),
			...(node.config.answer_label
				? { answer_label: node.config.answer_label }
				: {}),
		},
		surface: "framework",
		provenance: directNodeToolProvenance(input, node),
		effectivePolicy: input.effectivePolicy,
	});
	if (!execution.result.ok || execution.result.completion !== "deferred") {
		failNode(input.deps.db, {
			node_run_id: input.nodeRunId,
			error: execution.result.error ?? {
				code: "input_request_not_deferred",
				message: execution.result.summary,
			},
			terminal_at: input.now(),
		});
	}
}

function readDirectInputAnswer(
	db: StorageReader,
	nodeRunId: string,
): JsonValue | undefined {
	const row = db.sqlite
		.prepare(`
			SELECT tool.result_json FROM tool_invocations tool
			JOIN input_requests request
			  ON request.input_request_id=tool.tool_invocation_id
			JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			WHERE tool.direct_node_run_id=? AND request.status='answered'
			  AND operation.operation_status='finished'
			  AND operation.outcome='success'
			ORDER BY operation.terminal_at DESC, tool.tool_invocation_id LIMIT 1
		`)
		.get(nodeRunId) as { result_json: string | null } | undefined;
	if (!row) return undefined;
	const value =
		row.result_json === null ? null : parseJsonValue(row.result_json);
	if (value === undefined) {
		throw new Error(`input_answer_result_invalid: ${nodeRunId}`);
	}
	return value;
}
