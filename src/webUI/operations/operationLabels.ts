import type { OperationDTO } from "../../server";
import { displayOutcomeText, displayStatusText } from "../components/statusText";

function displayOperationTitle(
	operation: OperationDTO,
	fallbackTitle: string,
): string {
	const toolName = operationToolDisplayName(operation);
	if (toolName === "Shell") return "Shell command";
	if (toolName) return toolName;
	if (/^ToolInvocation\s+tool:shell\.exec\s+/i.test(operation.summary))
		return "Shell command";
	if (/^NodeRun\s+\S+\s+status\s+\S+$/i.test(operation.summary))
		return "Node run";
	if (operation.operation_kind === "ai_node_fake") return "AINode";
	return fallbackTitle;
}

function displayOperationSummary(input: OperationDTO | string): string {
	const operation = typeof input === "string" ? undefined : input;
	const summary = typeof input === "string" ? input : input.summary;
	const normalized = normalizeRuntimeSummary(summary);
	const shellOutcome = normalized.match(
		/^ToolInvocation\s+tool:shell\.exec\s+([a-z_]+)$/i,
	)?.[1];
	if (shellOutcome) return `Command ${displayOutcomeText(shellOutcome)}.`;
	const toolOutcome = normalized.match(
		/^ToolInvocation\s+\S+\s+([a-z_]+)$/i,
	)?.[1];
	const toolName = operation ? operationToolDisplayName(operation) : undefined;
	if (operation?.operation_kind === "tool" && toolName) {
		return `${toolName} ${displayOutcomeText(operation.outcome ?? toolOutcome ?? operation.operation_status)}.`;
	}
	if (operation?.operation_kind === "model") {
		return `Model call ${displayOutcomeText(operation.outcome ?? operation.operation_status)}.`;
	}
	if (operation?.operation_kind === "typescript") {
		return `TypeScript ${displayOutcomeText(operation.outcome ?? operation.operation_status)}.`;
	}
	if (operation?.operation_kind === "guard") {
		if (/^Guard\s+/i.test(normalized)) return ensureSentence(normalized);
		return `Guard check ${displayOutcomeText(operation.outcome ?? operation.operation_status)}.`;
	}
	if (operation?.operation_kind === "policy") {
		return `Ability policy ${displayOutcomeText(operation.outcome ?? operation.operation_status)}.`;
	}
	const nodeStatus = normalized.match(
		/^NodeRun\s+\S+\s+status\s+([a-z_]+)$/i,
	)?.[1];
	if (nodeStatus) return `Node status: ${displayStatusText(nodeStatus)}.`;
	return normalized;
}

function ensureSentence(value: string): string {
	return /[.!?]$/.test(value) ? value : `${value}.`;
}

function operationToolDisplayName(
	operation: Pick<OperationDTO, "tool_id" | "summary">,
): string | undefined {
	const toolId = operation.tool_id;
	if (
		!toolId &&
		/^ToolInvocation\s+tool:shell\.exec\s+/i.test(operation.summary)
	)
		return "Shell";
	if (!toolId) return undefined;
	if (toolId === "tool:shell.exec") return "Shell";
	if (toolId === "tool:file.read") return "Read file";
	if (toolId === "tool:image.read") return "Read image";
	if (toolId === "tool:file.write") return "Write file";
	if (toolId === "tool:file.update") return "Update file";
	if (toolId === "tool:introspection.query") return "Introspection query";
	if (toolId === "tool:ai_node.complete") return "AINode complete";
	if (toolId === "tool:ai_node.fail") return "AINode fail";
	return toolId
		.replace(/^tool:/, "")
		.replace(/^mcp:/, "")
		.replace(/[._-]+/g, " ")
		.replace(/\b\w/g, (character) => character.toUpperCase());
}

function normalizeRuntimeSummary(summary: string): string {
	return summary.replace(/\s+\([a-z_]+\.[a-z0-9_.]+\)$/i, "").trim();
}

export {
	displayOperationSummary,
	displayOperationTitle,
	operationToolDisplayName,
};
