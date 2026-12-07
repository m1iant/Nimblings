export type OperationDetailFactErrorCode =
	| "operation_subtype_invalid"
	| "operation_lineage_invalid"
	| "operation_lifecycle_invalid"
	| "operation_model_response_invalid"
	| "operation_tool_source_invalid"
	| "operation_tool_result_invalid"
	| "operation_input_request_invalid"
	| "operation_shell_process_invalid"
	| "operation_typescript_invalid"
	| "operation_snapshot_invalid"
	/** The requested Event boundary is malformed or newer than the Session: the caller's input, not the stored facts. */
	| "operation_snapshot_out_of_range";

/**
 * Internal stored-fact failure. Public callers must map this to the fixed,
 * redacted category instead of returning the diagnostic or SQLite text.
 */
export class OperationDetailFactError extends Error {
	readonly code: OperationDetailFactErrorCode;

	constructor(code: OperationDetailFactErrorCode, diagnostic: string) {
		super(diagnostic);
		this.name = "OperationDetailFactError";
		this.code = code;
	}
}

export function operationDetailFactError(
	code: OperationDetailFactErrorCode,
	diagnostic: string,
): never {
	throw new OperationDetailFactError(code, diagnostic);
}

export function asOperationDetailFactError(
	error: unknown,
	code: OperationDetailFactErrorCode,
	diagnostic: string,
): OperationDetailFactError {
	return error instanceof OperationDetailFactError
		? error
		: new OperationDetailFactError(
				code,
				`${diagnostic}: ${error instanceof Error ? error.message : String(error)}`,
			);
}
