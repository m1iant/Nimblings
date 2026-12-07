import type { IncomingResult } from "../../../graph";
import { isJsonSafe, type JsonObject, type JsonValue } from "../../../core";
import { SHELL_VARIABLE_PLACEHOLDER, shellVariableValueProblem, type GraphEdge, type GraphNode, type GraphVariableDecl } from "../../../graph";
import type { ToolResult, ToolSpec } from "../../../tools";

/**
 * The ShellNode's tool input with each `{{var.path}}` replaced by that Graph Variable value, as plain
 * text. A value may contain only letters, digits and `_ - . / : , @ + %` (shellVariableValueProblem),
 * none of which a shell treats specially, so it reads the same wherever it stands. A command with
 * any other value does not run. A path step is an object key or an array index.
 */
export function shellNodeToolInput(
	node: Extract<GraphNode, { kind: "ShellNode" }>,
	variables: JsonObject = {},
): { ok: true; input: JsonObject } | { ok: false; diagnostic: { code: string; message: string } } {
	let failure: string | undefined;
	const command = (node.config.command ?? "").replace(SHELL_VARIABLE_PLACEHOLDER, (placeholder, path: string) => {
		const resolved = shellVariableText(variables, path);
		if (resolved.ok) return resolved.text;
		failure ??= `${placeholder} ${resolved.problem}`;
		return placeholder;
	});
	if (failure) return { ok: false, diagnostic: { code: "shell_node_variable_invalid", message: `ShellNode ${node.graph_node_id}: ${failure}. The command was not run.` } };
	return {
		ok: true,
		input: {
			command,
			mode: "foreground",
			...(node.config.shell ? { shell: node.config.shell } : {}),
			...(node.config.cwd ? { cwd: node.config.cwd } : {}),
			...(node.config.timeout_ms ? { timeout_ms: node.config.timeout_ms } : {}),
		},
	};
}

/** The text a placeholder stands for, or why it cannot be filled. */
function shellVariableText(variables: JsonObject, path: string): { ok: true; text: string } | { ok: false; problem: string } {
	const steps = path.split(".");
	let value: JsonValue | undefined = variables[steps[0] ?? ""];
	for (const [index, step] of steps.entries()) {
		if (index > 0) value = Array.isArray(value) ? value[Number(step)] : value && typeof value === "object" ? (value as JsonObject)[step] : undefined;
		if (value === undefined) return { ok: false, problem: `has no value at "${steps.slice(0, index + 1).join(".")}"` };
	}
	if (typeof value === "number" || typeof value === "boolean") return { ok: true, text: String(value) };
	if (typeof value !== "string")
		return { ok: false, problem: `is ${value === null ? "null" : Array.isArray(value) ? "an array" : "an object"}; only a string, number or boolean can go into a command` };
	const problem = shellVariableValueProblem(value);
	return problem ? { ok: false, problem } : { ok: true, text: value };
}

/** The exit code of a foreground `tool:shell.exec` result, when it ran to an exit. */
export function shellResultExitCode(result: ToolResult): number | null | undefined {
	const structured = result.structured;
	if (!structured || typeof structured !== "object" || Array.isArray(structured)) return undefined;
	const exit = (structured as JsonObject).exit_code;
	return typeof exit === "number" ? exit : exit === null ? null : undefined;
}

export function buildToolNodeInput(
	node: Extract<GraphNode, { kind: "ToolNode" }>,
	incomingResults: IncomingResult[],
):
	| { ok: true; input: JsonValue }
	| { ok: false; diagnostic: { code: string; message: string } } {
	if (node.config.input !== undefined) {
		return isJsonSafe(node.config.input)
			? { ok: true, input: node.config.input }
			: {
					ok: false,
					diagnostic: {
						code: "TOOL_NODE_INPUT_NOT_JSON_SAFE",
						message: `ToolNode ${node.graph_node_id} config.input is not JSON-safe.`,
					},
				};
	}
	if (node.config.input_template !== undefined) {
		return toolNodeTemplateInput(node, incomingResults);
	}
	if (incomingResults.length === 0) return { ok: true, input: {} };
	if (incomingResults.length === 1) {
		return { ok: true, input: incomingResults[0]?.resultText ?? "" };
	}
	return {
		ok: false,
		diagnostic: {
			code: "TOOL_NODE_REQUIRES_TEMPLATE_FOR_MULTIPLE_INPUTS",
			message:
				"ToolNode with multiple incoming Handoff Text inputs requires config.input_template or config.input.",
		},
	};
}

function renderToolNodeTemplate(
	template: string,
	incomingResults: IncomingResult[],
): string {
	const values = new Map<string, string>([
		["input", incomingResults[0]?.resultText ?? ""],
	]);
	for (const incoming of incomingResults) {
		for (const key of [incoming.inputName, incoming.sourceNodeId]) {
			if (key && !values.has(key)) values.set(key, incoming.resultText);
		}
	}
	// Only original template tokens are syntax; inserted Handoff Text is literal data.
	return template.replace(
		/\{\{(json:)?([A-Za-z][A-Za-z0-9_-]{0,127})\}\}/g,
		(token: string, jsonPrefix: string | undefined, key: string) => {
			const value = values.get(key);
			if (value === undefined) return token;
			return jsonPrefix ? JSON.stringify(value) : value;
		},
	);
}

function toolNodeTemplateInput(
	node: Extract<GraphNode, { kind: "ToolNode" }>,
	incomingResults: IncomingResult[],
):
	| { ok: true; input: JsonValue }
	| { ok: false; diagnostic: { code: string; message: string } } {
	const rendered = renderToolNodeTemplate(
		node.config.input_template ?? "",
		incomingResults,
	);
	const trimmed = rendered.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
		return { ok: true, input: rendered };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rendered);
	} catch (error) {
		return {
			ok: false,
			diagnostic: {
				code: "TOOL_NODE_TEMPLATE_JSON_INVALID",
				message: `ToolNode ${node.graph_node_id} rendered input_template as invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			},
		};
	}
	if (!isJsonSafe(parsed)) {
		return {
			ok: false,
			diagnostic: {
				code: "TOOL_NODE_TEMPLATE_NOT_JSON_SAFE",
				message: `ToolNode ${node.graph_node_id} rendered input_template JSON is not JSON-safe.`,
			},
		};
	}
	return { ok: true, input: parsed };
}

export function toolNodeResultText(result: ToolResult): string {
	return result.modelText ?? result.uiText ?? result.summary;
}

export function toolSpecIsMutating(
	spec: ToolSpec | undefined,
): boolean | undefined {
	if (!spec) return undefined;
	return spec.mutating === true || spec.annotations?.mutating === true;
}

export function graphVariableValueMatchesType(
	declaration: GraphVariableDecl,
	value: JsonValue,
): boolean {
	if (declaration.type === "json") return true;
	if (declaration.type === "string") return typeof value === "string";
	if (declaration.type === "number")
		return typeof value === "number" && Number.isFinite(value);
	if (declaration.type === "boolean") return typeof value === "boolean";
	return false;
}

export function describeJsonValueType(value: JsonValue): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

export function selectDecisionEdge(
	edges: Array<GraphEdge>,
	value: string | boolean,
): GraphEdge | null {
	if (typeof value === "string") {
		return (
			edges.find(
				(edge) =>
					edge.condition?.kind === "decision_case" &&
					edge.condition.value === value,
			) ??
			edges.find((edge) => edge.condition?.kind === "default") ??
			null
		);
	}
	if (value === true) {
		return (
			edges.find(
				(edge) =>
					edge.condition?.kind === "boolean" &&
					edge.condition.expected === true,
			) ??
			edges.find((edge) => edge.condition?.kind === "default") ??
			null
		);
	}
	return edges.find((edge) => edge.condition?.kind === "default") ?? null;
}
