import type {
	GraphVisualBadgeDTO,
	GraphVisualEdgeDTO,
	GraphVisualNodeDTO,
} from "../../graphCanvas";
import { runtimeDisplayStatus } from "../flowRuns/runStatus";
import { displayStatusText, isTerminalFlowRunStatus } from "../components/statusText";

type GraphNodeStatusSummary = {
	label: string;
	status: string;
};

function displayTextPreview(
	preview:
		| { text: string; truncated: boolean; omitted_chars: number }
		| undefined,
): string | undefined {
	const text = preview?.text.trim();
	if (!preview || !text) return undefined;
	if (!text.startsWith("{")) {
		if (!preview.truncated) return text;
		const completeText = text.replace(/\s+\S*$/, "") || text;
		return `${completeText}... (${preview.omitted_chars} characters omitted)`;
	}
	const fields = [
		...text.matchAll(
			/"([^"\\]+)"\s*:\s*("(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?)/g,
		),
	].map((match) => ({ key: match[1] ?? "", value: match[2] ?? "" }));
	if (fields.length === 0) {
		return preview.truncated
			? "Structured output recorded..."
			: "Structured output recorded.";
	}
	const importantKeys = new Set([
		"in_flow_acceptance",
		"verdict",
		"artifact_validated",
		"browser_validated",
		"runtime_validated",
		"browser_cleanup_confirmed",
		"later_strict_replay",
		"external_two_viewport_acceptance",
		"human_visual_approval",
	]);
	const important = fields.filter(({ key }) => importantKeys.has(key));
	const summarized = important.length ? important : fields;
	const visible = summarized.slice(0, 9).map(({ key, value }) => {
		const formattedValue =
			value === "true"
				? "yes"
				: value === "false"
					? "no"
					: value === "null"
						? "none"
						: value.startsWith('"')
							? value.slice(1, -1).replace(/\\"/g, '"')
							: value;
		const label = displayStatusText(key);
		return `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${formattedValue}`;
	});
	if (preview.truncated || summarized.length > visible.length)
		visible.push("...");
	return visible.join(" · ");
}

function displayNodeKind(kind: string): string {
	const labels: Record<string, string> = {
		StartNode: "Start",
		EndNode: "End",
		AINode: "AINode",
		ShellNode: "ShellNode",
		ToolNode: "ToolNode",
		TypeScriptNode: "TypeScriptNode",
		DecisionNode: "Decision",
		InputNode: "Input",
		OutputNode: "Output",
		GraphCall: "Subgraph",
	};
	return labels[kind] ?? kind.replace(/([a-z])([A-Z])/g, "$1 $2");
}

function displayEdgeKind(ignoredKind: string, ignoredStyleRole?: string): string {
	return "Execution handoff";
}

function graphNodeStatusSummary(
	node: GraphVisualNodeDTO,
	flowRunStatus?: string,
): GraphNodeStatusSummary | null {
	const runtimeStatus = runtimeDisplayStatus(node.runtime);
	if (runtimeStatus && runtimeStatus !== "succeeded") {
		return {
			label: displayStatusText(runtimeStatus),
			status: runtimeStatus,
		};
	}
	if (node.runtime?.execution_state) {
		return {
			label: displayStatusText(node.runtime.execution_state),
			status: node.runtime.execution_state,
		};
	}
	if (runtimeStatus) {
		return {
			label: displayStatusText(runtimeStatus),
			status: runtimeStatus,
		};
	}
	if (isTerminalFlowRunStatus(flowRunStatus ?? "")) {
		return { label: "not run", status: "not_run" };
	}
	const outputBadge = node.badges?.find((badge) => badge.kind === "output");
	if (outputBadge) {
		return {
			label: "output ready",
			status: outputBadge.status ?? "success",
		};
	}
	if (node.shape === "rectangle" || node.shape === "diamond") {
		return { label: "ready", status: "ready" };
	}
	return null;
}

function graphNodeSubtitle(node: GraphVisualNodeDTO): string {
	if (node.purpose) return node.purpose;
	const labels: Record<string, string> = {
		StartNode: "FlowRun entry.",
		EndNode: "FlowRun complete.",
		AINode: "AI conversation step.",
		ShellNode: "Shell command.",
		ToolNode: "Tool execution.",
		TypeScriptNode: "TypeScript execution.",
		DecisionNode: "Branch selection.",
		InputNode: "Waiting for input.",
		OutputNode: "Bounded output.",
	};
	return labels[node.node_kind] ?? "Graph step.";
}

function displayGraphBadge(badge: GraphVisualBadgeDTO): string {
	if (badge.kind === "pending_input") return "input";
	return badge.label ?? badge.status ?? displayStatusText(badge.kind);
}

function isVisibleGraphBadge(badge: GraphVisualBadgeDTO): boolean {
	if (badge.kind === "guard") return false;
	return !(badge.kind === "warning" && badge.label === "flow");
}

function graphNodeLabel(
	nodes: readonly GraphVisualNodeDTO[],
	graphNodeId: string,
): string {
	return (
		nodes.find((node) => node.graph_node_id === graphNodeId)?.label ??
		graphNodeId
	);
}

function displayEdgeCondition(edge: GraphVisualEdgeDTO): string {
	if (edge.condition?.kind === "decision_case")
		return `case ${edge.condition.value}`;
	if (edge.condition?.kind === "boolean") return "boolean true";
	if (edge.condition?.kind === "default") return "default";
	return "always";
}

export {
	displayEdgeCondition,
	displayEdgeKind,
	displayGraphBadge,
	displayNodeKind,
	displayTextPreview,
	graphNodeLabel,
	graphNodeStatusSummary,
	graphNodeSubtitle,
	isVisibleGraphBadge,
};
