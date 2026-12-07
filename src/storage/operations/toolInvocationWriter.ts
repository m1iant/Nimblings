import {
	assertTurnInterruptStartAllowedInTx,
} from "../conversations/turnInterruptState";
import {
	type JsonValue,
} from "../../core";
import { insertEventInTx } from "../eventInsert";
import {
	recomposeExecutionDependenciesInTx,
} from "../sessions/executionDependencyFactOwner";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import type { PreparedToolResultItem } from "./toolResultCodec";
import { recordToolResultFlowRunTerminalDeliveryInTx } from "../notices/captainFlowTerminalNoticeFactOwner";
import { newStorageId, nowIso, stableJson } from "../utils";
import {
	required,
} from "../writeChecks";
import {
	insertOperationParent,
	terminalizeOperation,
} from "./operationWriter";
import {
	appendPreparedToolResultItemInTx,
} from "../conversations/conversationItemWriter";
import {
	assertTurnExecutionWritable,
} from "../conversations/turnWriter";

export type StartToolInput = {
	tool_invocation_id?: string;
	tool_id: string;
	source?: { model_call_id: string; tool_call_item_id: string };
	direct?:
		| { turn_id: string; input: JsonValue }
		| { node_run_id: string; input: JsonValue };
	created_at?: string;
	work_count?: import("./toolWorkCountPolicy").ToolWorkCountFact;
};

export function startToolInvocation(
	db: SessionDbHandle,
	input: StartToolInput,
): { tool_invocation_id: string } {
	return db.transaction((tx) => startToolInvocationInTx(tx, input));
}

export function startToolInvocationInTx(
	tx: StorageTransaction,
	input: StartToolInput,
): { tool_invocation_id: string } {
	if ((input.source === undefined) === (input.direct === undefined)) {
		throw new Error("ToolInvocation requires exactly one source form.");
	}
	const id = input.tool_invocation_id ?? newStorageId("tool");
	const at = input.created_at ?? nowIso();
	const sourceTurn = input.direct && "turn_id" in input.direct
		? input.direct.turn_id
		: input.source
			? (tx.sqlite
				.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?")
				.get(input.source.model_call_id) as { turn_id: string } | undefined)?.turn_id
			: input.direct && "node_run_id" in input.direct
				? (tx.sqlite
					.prepare("SELECT turn_id FROM turns WHERE node_run_id=? ORDER BY turn_ordinal DESC LIMIT 1")
					.get(input.direct.node_run_id) as { turn_id: string } | undefined)?.turn_id
				: undefined;
	if (sourceTurn) assertTurnInterruptStartAllowedInTx(tx, sourceTurn);
	assertToolSourceWritable(tx, input);
	tx.sqlite
		.prepare(`
			INSERT INTO tool_invocations (
			  tool_invocation_id, tool_id, source_model_call_id,
			  source_tool_call_item_id, direct_turn_id, direct_node_run_id,
			  direct_input_json
			) VALUES (?, ?, ?, ?, ?, ?, ?)
		`)
		.run(
			id,
			input.tool_id,
			input.source?.model_call_id ?? null,
			input.source?.tool_call_item_id ?? null,
			input.direct && "turn_id" in input.direct ? input.direct.turn_id : null,
			input.direct && "node_run_id" in input.direct
				? input.direct.node_run_id
				: null,
			input.direct ? stableJson(input.direct.input) : null,
		);
	insertOperationParent(tx, id, "tool", at);
	insertEventInTx(tx, {
		event_type: "operation.starting",
		operation_id: id,
		occurred_at: at,
		payload: input.work_count ? { work_count: input.work_count } : {},
	});
	recomposeToolDependencyOwnersInTx(tx, id, at);
	return { tool_invocation_id: id };
}

export function completeToolInvocationInTx(
	tx: StorageTransaction,
	input: CompleteToolInvocationInput,
): { result_item_id?: string } {
	const tool = tx.sqlite
		.prepare(`
			SELECT t.source_model_call_id, c.turn_id, turn_row.conversation_id
			FROM tool_invocations t
			LEFT JOIN model_calls c ON c.model_call_id=t.source_model_call_id
			LEFT JOIN turns turn_row ON turn_row.turn_id=COALESCE(c.turn_id, t.direct_turn_id)
			LEFT JOIN node_runs node_row ON node_row.node_run_id=COALESCE(
			  turn_row.node_run_id, t.direct_node_run_id
			)
			LEFT JOIN flow_runs flow_row ON flow_row.flow_run_id=node_row.flow_run_id
			JOIN operations op ON op.operation_id=t.tool_invocation_id
			WHERE t.tool_invocation_id=? AND op.operation_status NOT IN ('finished','crashed')
			  AND (turn_row.turn_id IS NULL OR
			    turn_row.status NOT IN ('completed','failed','cancelled','interrupted'))
			  AND (node_row.node_run_id IS NULL OR (
			    node_row.status NOT IN ('succeeded','failed','cancelled','interrupted')
			    AND flow_row.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  ))
		`)
		.get(input.tool_invocation_id) as ToolCompletionSource | null;
	if (!tool)
		throw new Error(`tool_completion_fenced: ${input.tool_invocation_id}`);
	const fenced = ["cancelled", "interrupted", "unknown"].includes(
		input.outcome,
	);
	const at = input.terminal_at ?? nowIso();
	let resultItemId: string | undefined;
	if (tool.source_model_call_id) {
		resultItemId = writeModelOriginToolResultInTx(tx, input, tool, fenced, at);
	} else {
		writeDirectToolResultInTx(tx, input);
	}
	terminalizeOperation(
		tx,
		input.tool_invocation_id,
		input.outcome,
		at,
		input.operation_status ??
			(input.outcome === "unknown" ? "crashed" : "finished"),
	);
	recomposeToolDependencyOwnersInTx(tx, input.tool_invocation_id, at);
	return { result_item_id: resultItemId };
}

type CompleteToolInvocationInput = {
	tool_invocation_id: string;
	result?: JsonValue;
	error?: JsonValue;
	outcome:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
	result_item_id?: string;
	prepared_result_item?: PreparedToolResultItem;
	detail?: JsonValue;
	operation_status?: "finished" | "crashed";
	terminal_at?: string;
};

type ToolCompletionSource = {
	source_model_call_id: string | null;
	turn_id: string | null;
	conversation_id: string | null;
};

/** Model-origin call: publish the prepared tool_result Item (unless fenced) and record it. */
function writeModelOriginToolResultInTx(
	tx: StorageTransaction,
	input: CompleteToolInvocationInput,
	tool: ToolCompletionSource,
	fenced: boolean,
	at: string,
): string | undefined {
	let resultItemId: string | undefined;
	if (!fenced) {
		if (!input.prepared_result_item) {
			throw new Error(
				`Model-origin ToolInvocation ${input.tool_invocation_id} requires a normalized prepared ToolResult item.`,
			);
		}
		if (
			input.result_item_id &&
			input.result_item_id !== input.prepared_result_item.item_id
		) {
			throw new Error("Prepared ToolResult item identity conflicts.");
		}
		const result = appendPreparedToolResultItemInTx(tx, {
			item: input.prepared_result_item,
			conversation_id: required(
				tool.conversation_id,
				"model Tool Conversation",
			),
			turn_id: required(tool.turn_id, "model Tool Turn"),
			created_at: at,
		});
		resultItemId = result.item_id;
		// Captain's graph.run result that carries a Flow's end is the delivery of that end, written with it.
		recordToolResultFlowRunTerminalDeliveryInTx(tx, {
			tool_invocation_id: input.tool_invocation_id, result_item_id: result.item_id, at,
		});
	}
	tx.sqlite
		.prepare(`
				UPDATE tool_invocations SET result_item_id=?, detail_json=?, error_json=?
				WHERE tool_invocation_id=?
			`)
		.run(
			resultItemId ?? null,
			input.detail === undefined ? null : stableJson(input.detail),
			input.outcome === "success"
				? null
				: stableJson(input.error ?? { code: input.outcome }),
			input.tool_invocation_id,
		);
	return resultItemId;
}

/** Directly started call (ToolNode, ShellNode): the result goes into result_json. */
function writeDirectToolResultInTx(
	tx: StorageTransaction,
	input: CompleteToolInvocationInput,
): void {
	tx.sqlite
		.prepare(`
				UPDATE tool_invocations SET result_json=?, detail_json=?, error_json=?
				WHERE tool_invocation_id=?
			`)
		.run(
			input.outcome === "success" ? stableJson(input.result ?? null) : null,
			input.detail === undefined ? null : stableJson(input.detail),
			input.outcome === "success"
				? null
				: stableJson(input.error ?? { code: input.outcome }),
			input.tool_invocation_id,
		);
}

export function completeToolInvocation(
	db: SessionDbHandle,
	input: Parameters<typeof completeToolInvocationInTx>[1],
): { result_item_id?: string } {
	return db.transaction((tx) => completeToolInvocationInTx(tx, input));
}

export function recomposeToolDependencyOwnersInTx(
	tx: StorageTransaction,
	toolInvocationId: string,
	at: string,
): void {
	const owner = tx.sqlite
		.prepare(`
			SELECT COALESCE(call.turn_id, tool.direct_turn_id) AS turn_id,
			  tool.direct_node_run_id AS node_run_id
			FROM tool_invocations tool
			LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			WHERE tool.tool_invocation_id=?
		`)
		.get(toolInvocationId) as {
		turn_id: string | null;
		node_run_id: string | null;
	} | null;
	if (!owner)
		throw new Error(`tool_dependency_owner_missing: ${toolInvocationId}`);
	if (owner.turn_id) {
		recomposeExecutionDependenciesInTx(tx, { turn_id: owner.turn_id }, at);
		return;
	}
	if (owner.node_run_id) {
		recomposeExecutionDependenciesInTx(
			tx,
			{ node_run_id: owner.node_run_id },
			at,
		);
		return;
	}
	throw new Error(`tool_dependency_owner_missing: ${toolInvocationId}`);
}

function assertToolSourceWritable(
	tx: StorageReader,
	input: StartToolInput,
): void {
	if (input.source) {
		const source = tx.sqlite
			.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?")
			.get(input.source.model_call_id) as { turn_id: string } | null;
		if (!source)
			throw new Error(`tool_source_missing: ${input.source.model_call_id}`);
		assertTurnExecutionWritable(tx, source.turn_id, "tool_admission_fenced");
		return;
	}
	const direct = required(input.direct, "direct Tool source");
	if ("turn_id" in direct) {
		assertTurnExecutionWritable(tx, direct.turn_id, "tool_admission_fenced");
		return;
	}
	const writable = tx.sqlite
		.prepare(`
			SELECT 1 FROM node_runs n JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
			WHERE n.node_run_id=?
			  AND n.status NOT IN ('succeeded','failed','cancelled','interrupted')
			  AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')
		`)
		.get(direct.node_run_id);
	if (!writable)
		throw new Error(`tool_admission_fenced: ${direct.node_run_id}`);
}
