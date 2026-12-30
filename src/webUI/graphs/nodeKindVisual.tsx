import { Bot, Braces, Circle, Flag, GitBranch, Keyboard, PackageCheck, Play, Terminal, Workflow, Wrench } from "lucide-react";
import type { GraphVisualNodeDTO } from "../../graphCanvas";
import { displayNodeKind } from "./graphLabels";

type GraphNodeKind = GraphVisualNodeDTO["node_kind"];

/** One glyph per node type, shared by the Graph canvas, the FlowRun page and the Inspector. */
export const NODE_KIND_ICON: Record<GraphNodeKind, typeof Bot> = {
	AINode: Bot,
	TypeScriptNode: Braces,
	ShellNode: Terminal,
	ToolNode: Wrench,
	DecisionNode: GitBranch,
	InputNode: Keyboard,
	OutputNode: PackageCheck,
	StartNode: Play,
	EndNode: Flag,
	GraphCall: Workflow,
};

/**
 * Soft type hues. On the Graph they colour the type icon, the moving direction marks and the
 * arrowhead of edges that enter a node of that type; everywhere else type icons stay grey.
 */
export const NODE_KIND_COLOR: Record<GraphNodeKind, string> = {
	AINode: "#8a6cc9",
	TypeScriptNode: "#2f97ad",
	ShellNode: "#bf8f12",
	ToolNode: "#3b7dd8",
	StartNode: "#3f9a6e",
	EndNode: "#6577a8",
	DecisionNode: "#6577a8",
	InputNode: "#6577a8",
	OutputNode: "#6577a8",
	GraphCall: "#5f6ad2",
};

export function nodeKindColor(kind: string | undefined): string {
	return (kind && NODE_KIND_COLOR[kind as GraphNodeKind]) || "#6577a8";
}

/** The type glyph in a small rounded box; `tinted` uses the type hue (Graph only), otherwise grey. */
export function NodeKindIcon(props: { kind: string; tinted?: boolean; size?: number; className?: string }) {
	const Icon = NODE_KIND_ICON[props.kind as GraphNodeKind] ?? Circle;
	const label = displayNodeKind(props.kind);
	return (
		<span
			className={`node-kind-icon${props.tinted ? " tinted" : ""}${props.className ? ` ${props.className}` : ""}`}
			style={props.tinted ? { "--node-kind-color": nodeKindColor(props.kind) } as React.CSSProperties : undefined}
			role="img"
			aria-label={label}
			title={label}
		>
			<Icon size={props.size ?? 14} aria-hidden="true" />
		</span>
	);
}
