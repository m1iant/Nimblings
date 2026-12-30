import { domainPatternIssueMessage, flowVariableValueSizeViolation, matchesGenericPatternSet, toolPatternIssueMessage, unmatchableRequestedToolPatterns, unparseableDomainPatterns, type JsonValue } from "../../core";
import { type GraphDiagnostic, graphError } from "../definition/diagnostics";
import { SHELL_VARIABLE_PLACEHOLDER } from "../definition/variables";
import type { DraftGraph, GraphVariableDecl } from "../definition/types";
import { visibleVariablesForNode } from "../subgraph/variableScope";

/**
 * A tools.toolIds or mcp.tools pattern in a node's ability_request that cannot
 * match any tool ID would silently never apply. Checked for new drafts only, so
 * a stored GraphSnapshot with such a pattern stays readable and runnable.
 */
export function validateToolPatternAuthoring(draft: DraftGraph): GraphDiagnostic[] {
	return draft.nodes.flatMap((node, index) => [
		...unmatchableRequestedToolPatterns(node.ability_request, `$.nodes[${index}].ability_request`).map((issue) =>
			graphError("GRAPH_TOOL_PATTERN_UNMATCHABLE", issue.path, `Node ${node.graph_node_id}: ${toolPatternIssueMessage(issue)}`, {
				ref: { graph_node_id: node.graph_node_id },
			}),
		),
		// A web.domains entry the domain parser cannot read makes the list refuse every domain.
		...unparseableDomainPatterns(node.ability_request, `$.nodes[${index}].ability_request`).map((issue) =>
			graphError("GRAPH_DOMAIN_PATTERN_INVALID", issue.path, `Node ${node.graph_node_id}: ${domainPatternIssueMessage(issue)}`, {
				ref: { graph_node_id: node.graph_node_id },
			}),
		),
	]);
}

/**
 * A ShellNode runs one fixed command written when the Graph is built; it never
 * reads what its incoming edges carry. Checked for new drafts only, so a stored
 * GraphSnapshot stays readable (its run fails on the empty command instead).
 */
const POSIX_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);

export function validateShellNodeAuthoring(draft: DraftGraph): GraphDiagnostic[] {
	return draft.nodes.flatMap((node, index): GraphDiagnostic[] => {
		if (node.kind !== "ShellNode") return [];
		const declared = new Set(
			visibleVariablesForNode(node, draft.contract.variables).map((variable) => variable.localName),
		);
		const ref = { ref: { graph_node_id: node.graph_node_id } };
		const command = node.config.command ?? "";
		if (!command.trim())
			return [graphError("GRAPH_SHELL_NODE_COMMAND_MISSING", `$.nodes[${index}].config.command`,
				`ShellNode ${node.graph_node_id} has no config.command. A ShellNode runs one fixed command written when the Graph is built; it may insert Graph Variables with {{var.name}} but never reads incoming results. To build a command from earlier results, use a TypeScriptNode that returns the command and a ToolNode with tool_name tool:shell.exec and config.input_template {"command": {{json:input}}}`,
				ref)];
		const reads = new Set(node.config.reads_variables ?? []);
		const diagnostics: GraphDiagnostic[] = [];
		node.config.reads_variables?.forEach((name, readIndex) => {
			if (!declared.has(name))
				diagnostics.push(graphError("GRAPH_VARIABLE_REFERENCE_INVALID", `$.nodes[${index}].config.reads_variables[${readIndex}]`,
					`ShellNode ${node.graph_node_id} reads undeclared Graph Variable ${name}`, { ref: { graph_node_id: node.graph_node_id, variable_name: name } }));
		});
		let placeholders = 0;
		for (const [placeholder, path = ""] of command.matchAll(SHELL_VARIABLE_PLACEHOLDER)) {
			placeholders++;
			const name = path.split(".")[0] ?? "";
			if (!reads.has(name))
				diagnostics.push(graphError("GRAPH_SHELL_NODE_VARIABLE_NOT_READ", `$.nodes[${index}].config.command`,
					`ShellNode ${node.graph_node_id} uses ${placeholder} but Graph Variable ${name} is not in its config.reads_variables`, ref));
		}
		const shell = node.config.shell;
		if (placeholders > 0 && shell && !POSIX_SHELLS.has(shell.split("/").at(-1) ?? ""))
			diagnostics.push(graphError("GRAPH_SHELL_NODE_VARIABLE_SHELL", `$.nodes[${index}].config.shell`,
				`ShellNode ${node.graph_node_id} uses {{var...}} placeholders with shell ${shell}; placeholders are only for a POSIX shell (sh, bash, dash, zsh, ksh)`, ref));
		return diagnostics;
	});
}

export function validateAINodeCompletionAbility(
	draft: DraftGraph,
): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	for (const [index, node] of draft.nodes.entries()) {
		if (node.kind !== "AINode") continue;
		const policies = [
			...(node.inherited_ability_requests ?? []),
			...(node.ability_request ? [node.ability_request] : []),
		];
		const completionAllowed = policies.every((policy) =>
			matchesGenericPatternSet(policy.tools?.toolIds, "tool:ai_node.complete"),
		);
		if (completionAllowed) continue;
		diagnostics.push(
			graphError(
				"GRAPH_COMPILE_INVALID",
				`$.nodes[${index}].ability_request.tools.toolIds`,
				`AINode ${node.graph_node_id} ability_request must allow tool:ai_node.complete and must not deny it`,
				{
					ref: { graph_node_id: node.graph_node_id },
					details: { required_tool_id: "tool:ai_node.complete" },
				},
			),
		);
	}
	return diagnostics;
}

export function validateContract(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];
	const variableNames = new Set<string>();

	draft.contract.variables.forEach((variable, index) => {
		if (variableNames.has(variable.name)) {
			diagnostics.push(
				graphError(
					"GRAPH_CONTRACT_INVALID",
					`$.contract.variables[${index}].name`,
					`Duplicate graph variable ${variable.name}`,
					{ ref: { variable_name: variable.name } },
				),
			);
		}
		variableNames.add(variable.name);

		if (
			variable.initial !== undefined &&
			!graphVariableValueMatchesType(variable, variable.initial)
		) {
			diagnostics.push(
				graphError(
					"GRAPH_CONTRACT_INVALID",
					`$.contract.variables[${index}].initial`,
					`Initial value for Graph Variable ${variable.name} must match declared type ${variable.type}; received ${graphVariableValueType(variable.initial)}. Use a raw JSON value of the declared type or omit initial`,
					{ ref: { variable_name: variable.name } },
				),
			);
		}
		const sizeViolation =
			variable.initial !== undefined
				? flowVariableValueSizeViolation(variable.initial, variable.name)
				: undefined;
		if (sizeViolation) {
			diagnostics.push(
				graphError(
					"GRAPH_CONTRACT_INVALID",
					`$.contract.variables[${index}].initial`,
					sizeViolation,
					{ ref: { variable_name: variable.name } },
				),
			);
		}
	});

	const declaredTeammateRefs = new Set(
		draft.contract.teammate_refs.map((ref) => ref.teammateId),
	);
	draft.nodes.forEach((node, index) => {
		if (node.kind !== "AINode") return;
		const teammateId = node.teammate_ref?.teammateId;
		if (teammateId && node.config.conversation_scope === "visit") {
			diagnostics.push(
				graphError(
					"GRAPH_AI_NODE_CONVERSATION_SCOPE_INVALID",
					`$.nodes[${index}].config.conversation_scope`,
					`AINode ${node.graph_node_id} sets config.conversation_scope "visit" and teammate_ref ${teammateId}. A Teammate keeps one Conversation for the whole Session, so it cannot start a new one at each visit. To give each visit a new Conversation without earlier history, remove teammate_ref; to keep the Teammate, remove conversation_scope`,
					{ ref: { graph_node_id: node.graph_node_id, teammate_id: teammateId } },
				),
			);
		}
		if (!teammateId || declaredTeammateRefs.has(teammateId)) return;
		diagnostics.push(
			graphError(
				"GRAPH_TEAMMATE_REF_UNDECLARED",
				`$.nodes[${index}].teammate_ref`,
				`AINode ${node.graph_node_id} teammate_ref ${teammateId} must be declared in contract.teammate_refs`,
				{
					ref: {
						graph_node_id: node.graph_node_id,
						teammate_id: teammateId,
					},
				},
			),
		);
	});

	return diagnostics;
}

function graphVariableValueType(value: JsonValue): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function graphVariableValueMatchesType(
	variable: GraphVariableDecl,
	value: JsonValue,
): boolean {
	if (variable.type === "json") return true;
	if (variable.type === "string") return typeof value === "string";
	if (variable.type === "number")
		return typeof value === "number" && Number.isFinite(value);
	if (variable.type === "boolean") return typeof value === "boolean";
	return false;
}

export function validateVariableReferences(draft: DraftGraph): GraphDiagnostic[] {
	const diagnostics: GraphDiagnostic[] = [];

	draft.nodes.forEach((node, nodeIndex) => {
		if (node.kind !== "TypeScriptNode" && node.kind !== "GraphCall") return;
		const variableNames = new Set(
			visibleVariablesForNode(node, draft.contract.variables).map((variable) => variable.localName),
		);

		node.config.reads_variables?.forEach((name, index) => {
			if (variableNames.has(name)) return;
			diagnostics.push(
				graphError(
					"GRAPH_VARIABLE_REFERENCE_INVALID",
					`$.nodes[${nodeIndex}].config.reads_variables[${index}]`,
					`${node.kind} ${node.graph_node_id} reads undeclared Graph Variable ${name}`,
					{ ref: { graph_node_id: node.graph_node_id, variable_name: name } },
				),
			);
		});

		node.config.writes_variables?.forEach((name, index) => {
			if (variableNames.has(name)) return;
			diagnostics.push(
				graphError(
					"GRAPH_VARIABLE_REFERENCE_INVALID",
					`$.nodes[${nodeIndex}].config.writes_variables[${index}]`,
					`${node.kind} ${node.graph_node_id} writes undeclared Graph Variable ${name}`,
					{ ref: { graph_node_id: node.graph_node_id, variable_name: name } },
				),
			);
		});
	});

	return diagnostics;
}
