import type { ConversationItemToolDTO } from "../../server";
import { IdentityAvatar, useTeammateName } from "../identityAvatar";
import type { NotebookToolName } from "./notebookToolLabel";

type ToolTarget = ConversationItemToolDTO["target"];

/**
 * Notebook's action and object for a tool of a family: `update [icon] Name`, `create Name · v2`,
 * `list · 4 teammates`. The action is always there, so the row never reads empty.
 */
export function NotebookFamilyTarget(props: {
	label: NotebookToolName;
	toolId: string;
	target?: ToolTarget;
	/** A name the row already knows (an inspected Graph, the Graph a run started). */
	name?: string;
	revision?: number;
	/** The row's own target text (a prompt, a query view), shown when there is no Teammate or Graph. */
	text?: string;
}) {
	const graphName = props.target?.graph_name ?? props.name;
	const revision = props.target?.graph_revision ?? props.revision;
	const teammate = props.toolId.startsWith("tool:teammate.");
	const graph = props.toolId.startsWith("tool:graph.") || props.toolId === "tool:introspection.graph";
	if (props.label.mcpServer && props.label.mcpTool) {
		return <span className="tool-primary notebook-family-target">
			<span className="tool-mcp-server">{props.label.mcpServer}</span>
			<span className="tool-object-name tool-mcp-name">{props.label.mcpTool}</span>
			{props.text ? <span className="tool-object-text">{props.text}</span> : null}
		</span>;
	}
	return <span className="tool-primary notebook-family-target">
		{props.label.verb ? <span className="tool-verb">{props.label.verb}</span> : null}
		{teammate && props.target?.teammate_id
			? <NotebookTeammate teammateId={props.target.teammate_id} />
			: teammate && props.target?.count !== undefined
				? <span className="tool-object-meta">{props.target.count === 1 ? "1 teammate" : `${props.target.count} teammates`}</span>
				: graph && (graphName || revision !== undefined)
					? <span className="tool-object">
						{graphName ? <span className="tool-object-name">{graphName}</span> : null}
						{revision !== undefined ? <span className="tool-object-meta">v{revision}</span> : null}
					</span>
					: props.text
						? <span className="tool-object-text">{props.text}</span>
						: null}
	</span>;
}

function NotebookTeammate(props: { teammateId: string }) {
	const name = useTeammateName(props.teammateId);
	return <span className="tool-object">
		<IdentityAvatar teammateId={props.teammateId} className="tool-object-avatar" />
		<span className="tool-object-name">{name ?? props.teammateId}</span>
	</span>;
}
