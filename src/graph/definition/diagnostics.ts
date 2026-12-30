export type GraphDiagnosticSeverity = "error" | "warning" | "info";

export type GraphDiagnosticCode =
	| "GRAPH_CAPTAIN_ONLY"
	| "GRAPH_SCHEMA_NOT_JSON_SAFE"
	| "GRAPH_SCHEMA_PARSE_FAILED"
	| "GRAPH_SCHEMA_UNKNOWN_FIELD"
	| "GRAPH_UNSUPPORTED_METADATA_FIELD"
	| "GRAPH_DUPLICATE_NODE_ID"
	| "GRAPH_DUPLICATE_EDGE_ID"
	| "GRAPH_ENDPOINT_NOT_FOUND"
	| "GRAPH_START_END_COUNT"
	| "GRAPH_START_END_DEGREE"
	| "GRAPH_END_LABEL_INVALID"
	| "GRAPH_SELF_LOOP"
	| "GRAPH_DUPLICATE_DIRECTED_PAIR"
	| "GRAPH_UNBOUNDED_LOOP"
	| "GRAPH_INVALID_DECISION_EDGE"
	| "GRAPH_INVALID_OUTPUT_NODE"
	| "GRAPH_INVALID_HANDOFF"
	| "GRAPH_INPUT_NAME_INVALID"
	| "GRAPH_FLOW_UNREACHABLE"
	| "GRAPH_FLOW_DEAD_END"
	| "GRAPH_LOOP_MULTIPLE_ENTRIES"
	| "GRAPH_LOOP_EXIT_INVALID"
	| "GRAPH_LOOP_LABEL_INVALID"
	| "GRAPH_LOOP_LABEL_MISSING"
	| "GRAPH_JOIN_MIXED"
	| "GRAPH_FLOW_JOIN_STUCK"
	| "GRAPH_FLOW_DOUBLE_START"
	| "GRAPH_FLOW_END_WHILE_RUNNING"
	| "GRAPH_FLOW_NO_END"
	| "GRAPH_FLOW_NEVER_RUNS"
	| "GRAPH_FLOW_TOO_LARGE"
	| "GRAPH_PARALLEL_FORK_KIND"
	| "GRAPH_PARALLEL_NO_JOIN"
	| "GRAPH_PARALLEL_JOIN_KIND"
	| "GRAPH_PARALLEL_JOIN_INPUT"
	| "GRAPH_PARALLEL_BRANCH_START"
	| "GRAPH_PARALLEL_BRANCH_SHARED"
	| "GRAPH_PARALLEL_BRANCH_LEAVES"
	| "GRAPH_PARALLEL_BRANCH_ENTERED"
	| "GRAPH_PARALLEL_BRANCH_END"
	| "GRAPH_PARALLEL_BRANCH_NESTED"
	| "GRAPH_PARALLEL_BRANCH_EXIT"
	| "GRAPH_PARALLEL_TEAMMATE_SHARED"
	| "GRAPH_AI_NODE_INPUT_INVALID"
	| "GRAPH_SHELL_NODE_COMMAND_MISSING"
	| "GRAPH_SHELL_NODE_VARIABLE_NOT_READ"
	| "GRAPH_SHELL_NODE_VARIABLE_SHELL"
	| "GRAPH_TOOL_PATTERN_UNMATCHABLE"
	| "GRAPH_DOMAIN_PATTERN_INVALID"
	| "GRAPH_EDGE_LABEL_INVALID"
	| "GRAPH_CONTRACT_INVALID"
	| "GRAPH_VARIABLE_REFERENCE_INVALID"
	| "GRAPH_GUARD_INVALID"
	| "GRAPH_TEAMMATE_RESOLUTION_FAILED"
	| "GRAPH_TEAMMATE_RESOLVER_REQUIRED"
	| "GRAPH_TEAMMATE_REF_UNDECLARED"
	| "GRAPH_AI_NODE_CONVERSATION_SCOPE_INVALID"
	| "GRAPH_SUBGRAPH_RESOLVER_REQUIRED"
	| "GRAPH_SUBGRAPH_NOT_FOUND"
	| "GRAPH_SUBGRAPH_CYCLE"
	| "GRAPH_SUBGRAPH_DEPTH_EXCEEDED"
	| "GRAPH_SUBGRAPH_NODE_LIMIT_EXCEEDED"
	| "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT"
	| "GRAPH_COMPILE_INVALID";

export type GraphDiagnostic = {
	severity: GraphDiagnosticSeverity;
	code: GraphDiagnosticCode;
	message: string;
	path: string;
	ref?: {
		graph_node_id?: string;
		edge_id?: string;
		variable_name?: string;
		teammate_id?: string;
	};
	details?: Record<string, unknown>;
};

export type GraphValidationSummary = {
	error_count: number;
	warning_count: number;
	info_count: number;
	eligible_for_compile: boolean;
};

export function graphDiagnostic(
	severity: GraphDiagnosticSeverity,
	code: GraphDiagnosticCode,
	path: string,
	message: string,
	options?: {
		ref?: GraphDiagnostic["ref"];
		details?: Record<string, unknown>;
	},
): GraphDiagnostic {
	return {
		severity,
		code,
		path,
		message,
		...(options?.ref ? { ref: options.ref } : {}),
		...(options?.details ? { details: options.details } : {}),
	};
}

export function graphError(
	code: GraphDiagnosticCode,
	path: string,
	message: string,
	options?: {
		ref?: GraphDiagnostic["ref"];
		details?: Record<string, unknown>;
	},
): GraphDiagnostic {
	return graphDiagnostic("error", code, path, message, options);
}

export function graphWarning(
	code: GraphDiagnosticCode,
	path: string,
	message: string,
	options?: {
		ref?: GraphDiagnostic["ref"];
		details?: Record<string, unknown>;
	},
): GraphDiagnostic {
	return graphDiagnostic("warning", code, path, message, options);
}

/** Warnings that stop graph.create and graph.update until the author fixes them or submits with force: true. */
export const GRAPH_FORCE_HINT_CODES: ReadonlySet<GraphDiagnosticCode> = new Set(["GRAPH_LOOP_LABEL_MISSING"]);

export function summarizeGraphDiagnostics(
	diagnostics: readonly GraphDiagnostic[],
): GraphValidationSummary {
	let errorCount = 0;
	let warningCount = 0;
	let infoCount = 0;

	for (const diagnostic of diagnostics) {
		if (diagnostic.severity === "error") errorCount += 1;
		if (diagnostic.severity === "warning") warningCount += 1;
		if (diagnostic.severity === "info") infoCount += 1;
	}

	return {
		error_count: errorCount,
		warning_count: warningCount,
		info_count: infoCount,
		eligible_for_compile: errorCount === 0,
	};
}

export function zodIssuePathToGraphPath(
	path: readonly PropertyKey[],
): string {
	if (path.length === 0) return "$";

	return path.reduce<string>((acc, part) => {
		if (typeof part === "number") {
			return `${acc}[${part}]`;
		}

		if (acc === "$") {
			return `$.${String(part)}`;
		}

		return `${acc}.${String(part)}`;
	}, "$");
}
