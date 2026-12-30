import { formatDuration } from "../components/timeFormat";
import { formatRelativeTime } from "../components/relativeTime";
import { parseMcpToolId } from "./operationLabels";

/**
 * Notebook writes only a tool's kind in its narrow margin ("File", "Graph", "MCP"); the action
 * ("Read", "Update") opens the row, before what it acted on. `plainTarget` rows keep their
 * own target and result summary after the action (a path and its `L1-40`, a query and its
 * matches). Classic keeps its own titles.
 */
export type NotebookToolName = {
	family: string;
	verb?: string;
	mcpServer?: string;
	mcpTool?: string;
	plainTarget?: boolean;
};

const SINGLE_TOOLS: Record<string, NotebookToolName> = {
	"tool:shell.stop": { family: "Shell", verb: "Stop", plainTarget: true },
	"tool:shell.exec": { family: "Shell", verb: "Run", plainTarget: true },
	"tool:search.grep": { family: "Search", verb: "Grep", plainTarget: true },
	"tool:search.glob": { family: "Search", verb: "Glob", plainTarget: true },
	"tool:file.read": { family: "File", verb: "Read", plainTarget: true },
	"tool:file.write": { family: "File", verb: "Write", plainTarget: true },
	"tool:file.update": { family: "File", verb: "Update", plainTarget: true },
	"tool:image.read": { family: "Image", verb: "Read", plainTarget: true },
	"tool:image.generate": { family: "Image", verb: "Generate", plainTarget: true },
	"tool:web.search": { family: "Web", verb: "Search", plainTarget: true },
	"tool:web.fetch": { family: "Web", verb: "Fetch", plainTarget: true },
	"tool:agent.spawn": { family: "Agent" },
	"tool:user.input_request": { family: "Ask" },
};

const FAMILIES: Array<[prefix: string, family: string]> = [
	["tool:teammate.", "Teammate"],
	["tool:graph.", "Graph"],
	["tool:flow.variables.", "Variables"],
	["tool:introspection.", "Introspect"],
	["tool:skill.resource.", "Skill"],
	["tool:skill.", "Skill"],
	["tool:ai_node.", "AINode"],
];

export function notebookToolLabel(toolId: string | undefined, fallback: string): NotebookToolName {
	if (!toolId) return { family: fallback };
	const mcp = parseMcpToolId(toolId);
	if (mcp) return { family: "MCP", verb: mcp.tool, mcpServer: mcp.server, mcpTool: mcp.tool };
	const single = SINGLE_TOOLS[toolId];
	if (single) return single;
	// introspection.graph reads one Graph, as graph.inspect does.
	if (toolId === "tool:introspection.graph") return { family: "Graph", verb: "Inspect" };
	for (const [prefix, family] of FAMILIES) {
		if (toolId.startsWith(prefix)) return { family, verb: actionName(toolId.slice(prefix.length)) };
	}
	return { family: fallback };
}

/** `input_request` → `Input request`. */
function actionName(action: string): string {
	const words = action.replace(/[._-]+/g, " ").trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Both themes use the shared duration formatter, with at most two units. */
export function formatNotebookDuration(startedAt?: string, finishedAt?: string): string {
 return formatDuration(startedAt, finishedAt);
}

/**
 * Notebook's margin time: the short time used everywhere (relative-time.tsx), with `Yesterday`
 * split onto its own line over the clock.
 */
export function notebookRelativeTime(value: string, now: number): { day?: string; time: string } | undefined {
	const text = formatRelativeTime(value, now);
	if (!text) return undefined;
	return text.startsWith("Yesterday ") ? { day: "Yesterday", time: text.slice("Yesterday ".length) } : { time: text };
}
