import { isActiveOperationStatus } from "./operationStatus";
import type { OperationDetailView, OperationDTO } from "../../server";
import {
	takeDropdownField,
	takeShellDropdown,
	searchDropdownFields,
	takeTypeScriptDropdown,
} from "./operationDropdownFacts";
import { takeGenericToolDropdown } from "./genericToolPresentation";
import { agentPromptForView } from "./agentToolPresentation";
import { readableToolValue } from "../components/readableToolValue";
import type { JsonValue } from "../../core";
import { budgetSearchResultRows } from "../components/searchResultList";
import {
	exceedsDropdownBudget,
	ToolDropdownBudget,
} from "./toolDropdownBudget";

const TOOL_IDS_WITHOUT_DETAILED = new Set([
	"tool:graph.update",
	"tool:graph.restore",
	"tool:teammate.list",
	"tool:teammate.create",
	"tool:teammate.update",
	"tool:teammate.delete",
	"tool:teammate.refresh",
	"tool:user.input_request",
	"tool:ai_node.complete",
	"tool:ai_node.fail",
]);

const TOOL_IDS_WITHOUT_DROPDOWN = new Set([
	"tool:user.input_request",
	"tool:ai_node.complete",
	"tool:ai_node.fail",
]);

const TOOL_IDS_WITH_DEDICATED_DETAIL = new Set([
	"tool:web.fetch",
	"tool:web.search",
	"tool:graph.list",
	"tool:graph.inspect",
	"tool:introspection.graph",
	"tool:introspection.query",
]);

export type ToolDisplayOperation = Pick<
	OperationDTO,
	"operation_id" | "operation_kind" | "operation_status" | "tool_id" | "compact_target"
>;

/** Conversation rows use the same framework-tool visibility owner as Dropdown. */
export function operationIsConversationVisible(
	operation: ToolDisplayOperation,
): boolean {
	const toolId = operation.tool_id;
	return !toolId || !TOOL_IDS_WITHOUT_DROPDOWN.has(toolId);
}

export function operationSupportsDetailed(
	operation: ToolDisplayOperation,
	view: OperationDetailView,
	availability?: "available" | "unavailable",
): boolean {
	return firstToolRowDecision(TOOL_ROW_RULES.detailed, { operation, view, availability });
}

function viewHasOmittedDetail(view: OperationDetailView): boolean {
	if (view.kind === "shell")
		return Boolean(
			view.foreground_result?.stdout?.omitted ||
				view.foreground_result?.stderr?.omitted ||
				view.foreground_result?.stdout?.truncated ||
				view.foreground_result?.stderr?.truncated ||
				view.command_omitted ||
				view.shell_omitted ||
				view.process?.command_omitted ||
				view.process?.shell_omitted ||
				view.process?.readiness_value_omitted ||
				view.process?.stdout?.tail_omitted ||
				view.process?.stderr?.tail_omitted ||
				view.process?.stdout?.truncated ||
				view.process?.stderr?.truncated,
		);
	if (view.kind === "file_read")
		return Boolean(view.preview_omitted || view.truncated);
	if (view.kind === "file_change") return Boolean(view.diff_preview?.truncated);
	if (view.kind === "search")
		return Boolean(view.truncated || view.records_truncated);
	if (view.kind === "typescript")
		return Boolean(
			view.source_truncated ||
				view.input_value_omitted ||
				view.result_value_omitted ||
				view.diagnostics_value_omitted,
		);
	if (view.kind === "tool")
		return Boolean(
			view.ui_text_omitted ||
				view.result_summary_omitted ||
				view.input_value_omitted ||
				view.structured_value_omitted ||
				view.detail_value_omitted ||
				view.introspection?.reason_omitted ||
				view.introspection?.result_summary_omitted ||
				view.introspection?.materialization_error_omitted ||
				view.introspection?.evidence_omitted ||
				view.introspection?.evidence_truncated ||
				view.introspection?.result_truncated,
		);
	return false;
}

function detailViewExceedsDropdownBudget(
	view: OperationDetailView,
	compactTarget?: string,
): boolean {
	if (view.kind === "shell") {
		const budget = new ToolDropdownBudget();
		takeShellDropdown(budget, view, compactTarget, view.console_output ? { console: view.console_output.text } : undefined);
		return budget.omission() !== undefined;
	}
	if (view.kind === "search") return searchViewExceedsDropdownBudget(view);
	if (view.kind === "typescript")
		return typeScriptViewExceedsDropdownBudget(view);
	if (view.kind === "tool") return toolViewExceedsDropdownBudget(view);
	const texts: string[] = [];
	let recordCount = 0;
	const add = (value: unknown, records = 1) => {
		if (value === undefined || value === null || value === "") return;
		const text =
			typeof value === "string" ? value : readableToolValue(value as JsonValue);
		if (!text) return;
		texts.push(text);
		recordCount += records;
	};
	if (view.kind === "file_read") add(view.preview);
	else if (view.kind === "file_change") add(view.diff_preview?.text);
	else if (view.kind === "agent") {
		add(view.prompt_preview?.text);
		add(view.result_summary);
	}
	const joined = texts.join("\n");
	return exceedsDropdownBudget({
		record_count: recordCount,
		line_count: joined ? joined.split("\n").length : 0,
		char_count: joined.length,
	});
}

function toolViewExceedsDropdownBudget(
	view: Extract<OperationDetailView, { kind: "tool" }>,
): boolean {
	return takeGenericToolDropdown(view).omission !== undefined;
}

function searchViewExceedsDropdownBudget(
	view: Extract<OperationDetailView, { kind: "search" }>,
): boolean {
	const budget = new ToolDropdownBudget();
	budget.takeText(view.error?.message, { record: true });
	for (const fact of searchDropdownFields(view))
		takeDropdownField(budget, fact);
	budgetSearchResultRows(view.records ?? [], budget);
	return budget.omission() !== undefined;
}

function typeScriptViewExceedsDropdownBudget(
	view: Extract<OperationDetailView, { kind: "typescript" }>,
): boolean {
	const budget = new ToolDropdownBudget();
	takeTypeScriptDropdown(budget, view);
	return budget.omission() !== undefined;
}

export function operationSupportsDropdown(
	operation: ToolDisplayOperation,
	view?: OperationDetailView,
	detailAvailability?: "available" | "none",
): boolean {
	return firstToolRowDecision(TOOL_ROW_RULES.dropdown, { operation, view, detailAvailability });
}

function viewHasMeaningfulDetail(view: OperationDetailView): boolean {
	if (viewHasOmittedDetail(view)) return true;
	switch (view.kind) {
		case "shell":
			return Boolean(
				view.foreground_result?.terminal ||
					view.foreground_result?.stdout?.text ||
					view.foreground_result?.stderr?.text ||
					view.command ||
					view.shell ||
					view.process?.readiness_value !== undefined ||
					view.process?.stdout?.tail ||
					view.process?.stderr?.tail,
			);
		case "file_read":
			return view.preview !== undefined;
		case "file_change":
			return Boolean(view.diff_preview);
		case "search":
			return Boolean(view.records?.length || view.error || view.search_kind);
		case "agent":
			return Boolean(view.prompt_preview || view.result_summary || view.error);
		case "typescript":
			return Boolean(
				view.source_preview ||
					view.input_value !== undefined ||
					view.result_value !== undefined ||
					view.diagnostics_value !== undefined,
			);
		case "tool":
			return Boolean(
				view.ui_text ||
					view.result_summary ||
					view.input_value !== undefined ||
					view.structured_value !== undefined ||
					view.detail_value !== undefined ||
					view.content_ref_count ||
					view.error ||
					view.introspection ||
					view.skill ||
					view.mcp ||
					view.image,
			);
		case "model_debug":
			return Boolean(
				view.response_item_count ||
					view.usage ||
					view.stop_reason ||
					view.error,
			);
		case "input":
			return Boolean(view.question || view.answer_present);
		case "generic":
			return Boolean(view.reason_code || view.message);
	}
}

function viewSupportsDetailed(view: OperationDetailView): boolean {
	if (
		view.kind === "shell" ||
		view.kind === "file_read" ||
		view.kind === "file_change" ||
		view.kind === "search" ||
		view.kind === "typescript"
	) {
		return true;
	}

	if (view.kind !== "tool") return false;

	if (view.introspection || view.skill || view.mcp || view.image) return true;

	return Boolean(
		view.ui_text ||
			view.result_summary ||
			view.input_value !== undefined ||
			view.structured_value !== undefined ||
			view.detail_value !== undefined ||
			view.content_ref_count ||
			view.error,
	);
}

type DetailedRuleContext = {
	operation: ToolDisplayOperation;
	view: OperationDetailView;
	availability?: "available" | "unavailable";
};
type DropdownRuleContext = {
	operation: ToolDisplayOperation;
	view?: OperationDetailView;
	detailAvailability?: "available" | "none";
};
type ToolRowRule<Context> = (context: Context) => boolean | undefined;

// Only undefined continues to the next rule; false is a final decision.
function firstToolRowDecision<Context>(rules: readonly ToolRowRule<Context>[], context: Context): boolean {
	for (const rule of rules) {
		const decision = rule(context);
		if (decision !== undefined) return decision;
	}
	return false;
}

// Preserve each surface's early-return order, including availability before the Dropdown gate.
const TOOL_ROW_RULES: {
	detailed: readonly ToolRowRule<DetailedRuleContext>[];
	dropdown: readonly ToolRowRule<DropdownRuleContext>[];
} = {
	detailed: [
		({ operation }) => {
			const knownTool = operation.tool_id;
			if (knownTool === "tool:introspection.overview") return false;
		},
		({ operation, availability }) => {
			const knownTool = operation.tool_id;
			if (availability === "available" && knownTool && !TOOL_IDS_WITHOUT_DETAILED.has(knownTool) && !knownTool.startsWith("tool:teammate.") && knownTool !== "tool:agent.spawn") return true;
		},
		({ operation }) => {
			if (operation.tool_id === "tool:graph.create") return true;
		},
		({ view }) => {
			if (view.kind === "tool" && view.introspection?.result?.domain === "overview") return false;
		},
		({ operation, view }) => {
			if (!operationSupportsDropdown(operation, view)) return false;
		},
		({ operation, view }) => {
			const toolId = operation.tool_id;
			if (toolId === "tool:agent.spawn" || view.kind === "agent") {
				const prompt = agentPromptForView(view);
				if (!prompt?.text) return false;
				const budget = new ToolDropdownBudget();
				budget.takeText(prompt.text, { record: true });
				return budget.omission() !== undefined;
			}
		},
		({ operation }) => {
			const toolId = operation.tool_id;
			if (toolId && TOOL_IDS_WITHOUT_DETAILED.has(toolId)) return false;
		},
		({ operation }) => {
			const toolId = operation.tool_id;
			if (toolId?.startsWith("tool:teammate.")) return false;
		},
		({ operation, view }) => {
			const toolId = operation.tool_id;
			const rendererRequiresDetailed =
				view.kind === "search" ||
				(toolId !== undefined && TOOL_IDS_WITH_DEDICATED_DETAIL.has(toolId)) ||
				(view.kind === "tool" &&
					Boolean(view.introspection || view.skill || view.mcp || view.image));
			if (
				!rendererRequiresDetailed &&
				!viewHasOmittedDetail(view) &&
				!detailViewExceedsDropdownBudget(view, operation.compact_target)
			) {
				return false;
			}
		},
		({ view }) => viewSupportsDetailed(view),
	],
	dropdown: [
		({ operation }) => {
			const toolId = operation.tool_id;
			if (toolId === "tool:graph.create") return false;
		},
		({ operation }) => {
			const toolId = operation.tool_id;
			if (toolId && TOOL_IDS_WITHOUT_DROPDOWN.has(toolId)) return false;
		},
		({ operation, view }) => {
			const toolId = operation.tool_id;
			if (toolId === "tool:agent.spawn" && view)
				return Boolean(agentPromptForView(view)?.text);
		},
		({ operation }) => {
			const toolId = operation.tool_id;
			if (
				toolId === "tool:shell.exec" ||
				toolId === "tool:agent.spawn" ||
				toolId?.startsWith("tool:skill.") ||
				toolId?.startsWith("mcp:")
			) {
				return true;
			}
		},
		({ operation, view, detailAvailability }) => {
			const toolId = operation.tool_id;
			if (
				isActiveOperationStatus(operation.operation_status)
			) {
				return (
					toolId === "tool:shell.exec" ||
					operation.operation_kind === "shell" ||
					detailAvailability === "available" ||
					(view !== undefined && viewHasMeaningfulDetail(view))
				);
			}
		},
		({ operation }) => {
			return (
				operation.operation_kind === "tool" ||
				operation.operation_kind === "model" ||
				operation.operation_kind === "typescript" ||
				operation.operation_kind === "shell"
			);
		},
	],
};
