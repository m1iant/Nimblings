import { isJsonSafe, type JsonValue } from "../../../core";
import { FlowRunStoppedError } from "../flowRunCancellation";
import { isExecutionIntentionalYieldError } from "../../types";

export type NodeExceptionLocation = {
	node_run_id?: string;
	graph_node_id?: string;
	guard_id?: "incoming_contract" | "input_guard" | "output_guard";
};

/** Carries the execution boundary without changing the underlying exception. */
class NodeException extends Error {
	constructor(
		readonly original: unknown,
		readonly location: NodeExceptionLocation,
	) {
		super(original instanceof Error ? original.message : String(original), {
			cause: original,
		});
	}
}

export function locateNodeException(
	error: unknown,
	location: NodeExceptionLocation,
): unknown {
	if (
		error instanceof FlowRunStoppedError ||
		isExecutionIntentionalYieldError(error)
	)
		return error;
	return error instanceof NodeException
		? new NodeException(error.original, {
				...location,
				...error.location,
			})
		: new NodeException(error, location);
}

export function nodeExceptionValue(
	error: unknown,
	location: NodeExceptionLocation = {},
): JsonValue {
	const original =
		error instanceof NodeException ? error.original : error;
	return {
		...exceptionDetails(original),
		...location,
		...(error instanceof NodeException ? error.location : {}),
	};
}

function exceptionDetails(
	error: unknown,
	depth = 0,
): Record<string, JsonValue> {
	if (!(error instanceof Error)) {
		return {
			message: typeof error === "string" ? error : String(error),
			...(isJsonSafe(error) ? { detail: error } : {}),
		};
	}
	const diagnostics = (error as Error & { diagnostics?: unknown }).diagnostics;
	const logs = (error as Error & { logs?: unknown }).logs;
	const code = (error as Error & { code?: unknown }).code;
	return {
		message: error.message,
		name: error.name,
		// A stable machine-readable code (for example `ai_node_input_invalid`)
		// travels with the readable diagnostics into NodeRun.error_json.
		...(typeof code === "string" ? { code } : {}),
		...(error.stack ? { stack: error.stack } : {}),
		...(diagnostics !== undefined && isJsonSafe(diagnostics)
			? { diagnostics }
			: {}),
		...(logs !== undefined && isJsonSafe(logs) ? { logs } : {}),
		...(error.cause !== undefined && depth < 3
			? { cause: exceptionDetails(error.cause, depth + 1) }
			: {}),
	};
}
