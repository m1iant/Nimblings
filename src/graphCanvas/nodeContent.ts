import type {
	GuardChecker,
	GuardExpression,
} from "../core";
import type {
	GraphNode,
	GraphNodeKind,
} from "../graph";
import type {
	GraphNodeConfigPreviewDTO,
	GraphNodeGuardDTO,
	GraphNodeShape,
} from "./canvasDto";

export function nodeLabel(node: GraphNode): string {
	if (node.label) return node.label;
	if (node.kind === "StartNode") return "Start";
	if (node.kind === "EndNode") return "End";
	if (node.kind === "OutputNode" && node.config.title) return node.config.title;
	return node.graph_node_id;
}

const NODE_PURPOSE_LIMIT = 180;
const NODE_CONFIG_PREVIEW_LIMIT = 4_000;

export function nodePurpose(
	node: GraphNode,
	configPreview: GraphNodeConfigPreviewDTO | undefined,
): string | undefined {
	if (node.kind === "AINode") {
		return "Runs an AI conversation for this graph step.";
	}
	if (node.kind === "ToolNode") {
		return node.config.tool_name
			? `Call ${node.config.tool_name}.`
			: "Run a configured tool.";
	}
	if (node.kind === "TypeScriptNode") {
		return "Runs TypeScript logic for this graph step.";
	}
	if (node.kind === "InputNode") {
		return boundedText(
			node.config.prompt ?? "Wait for user input.",
			NODE_PURPOSE_LIMIT,
		).text;
	}
	if (node.kind === "OutputNode") {
		return node.config.title
			? `Publish ${node.config.title}.`
			: "Publish output.";
	}
	if (node.kind === "GraphCall") {
		return `Call subgraph ${node.config.graph_preview_id}.`;
	}
	return configPreview
		? boundedText(configPreview.text, NODE_PURPOSE_LIMIT).text
		: undefined;
}

export function nodeConfigPreview(
	node: GraphNode,
): GraphNodeConfigPreviewDTO | undefined {
	let label: string | undefined;
	let text: string | undefined;
	let language: GraphNodeConfigPreviewDTO["language"];
	if (node.kind === "AINode") {
		label = "Initial task";
		text = node.config.initial_prompt;
		language = "text";
	} else if (node.kind === "TypeScriptNode") {
		label = "TypeScript";
		text = node.config.code;
		language = "typescript";
	} else if (node.kind === "DecisionNode") {
		label = "Decision expression";
		text = node.config.code;
		language = "typescript";
	} else if (node.kind === "ShellNode") {
		label = "Command";
		text = node.config.command;
		language = "shell";
	} else if (node.kind === "ToolNode") {
		label = node.config.tool_name ?? "Tool input";
		text =
			node.config.input_template ??
			(node.config.input === undefined
				? undefined
				: JSON.stringify(node.config.input, null, 2));
		language = node.config.input_template ? "text" : "json";
	} else if (node.kind === "GraphCall") {
		label = "Subgraph call";
		const parts = [`graph_preview_id: ${node.config.graph_preview_id}`];
		if (node.config.prepare) parts.push(`// prepare\n${node.config.prepare}`);
		if (node.config.receive) parts.push(`// receive\n${node.config.receive}`);
		text = parts.join("\n\n");
		language = "typescript";
	}
	if (!label || !text?.trim()) return undefined;
	const preview = boundedPreview(text, NODE_CONFIG_PREVIEW_LIMIT);
	return {
		label,
		text: preview.text,
		language,
		truncated: preview.truncated || undefined,
	};
}

export function nodeGuards(node: GraphNode): GraphNodeGuardDTO[] | undefined {
	const guards: GraphNodeGuardDTO[] = [];
	if (node.input_guard) {
		guards.push(nodeGuard("in", node.input_guard));
	}
	if (node.output_guard) {
		guards.push(nodeGuard("out", node.output_guard));
	}
	return guards.length > 0 ? guards : undefined;
}

function nodeGuard(
	port: GraphNodeGuardDTO["port"],
	guard: { expression: GuardExpression; max_repair_attempts?: number },
): GraphNodeGuardDTO {
	const checkers = guardCheckers(guard.expression);
	const code = checkers
		.filter(
			(
				checker,
			): checker is Extract<GuardChecker, { kind: "typescript_guard" }> =>
				checker.kind === "typescript_guard",
		)
		.map((checker) => checker.code)
		.join("\n\n");
	const preview = code
		? boundedPreview(code, NODE_CONFIG_PREVIEW_LIMIT)
		: undefined;
	return {
		port,
		checker_kinds: checkers.map((checker) => checker.kind),
		max_repair_attempts: guard.max_repair_attempts,
		code_preview: preview?.text,
		code_truncated: preview?.truncated || undefined,
	};
}

function guardCheckers(expression: GuardExpression): GuardChecker[] {
	if (expression.kind === "check") return [expression.checker];
	if (expression.kind === "not") return guardCheckers(expression.item);
	return expression.items.flatMap(guardCheckers);
}

function boundedPreview(
	value: string,
	limit: number,
): { text: string; truncated: boolean } {
	const trimmed = value.trim();
	if (trimmed.length <= limit) return { text: trimmed, truncated: false };
	return { text: `${trimmed.slice(0, limit - 1).trimEnd()}…`, truncated: true };
}

function boundedText(
	value: string,
	limit: number,
): { text: string; truncated: boolean } {
	return boundedPreview(value.trim().replace(/\s+/g, " "), limit);
}

export function nodeShape(kind: GraphNodeKind): GraphNodeShape {
	if (kind === "StartNode" || kind === "EndNode") return "rounded";
	if (kind === "DecisionNode") return "diamond";
	if (kind === "InputNode") return "input";
	if (kind === "OutputNode") return "output";
	return "rectangle";
}
