/**
 * The Graph source format's vocabulary in one place: the fields the parser accepts, the order the export writes them in,
 * the marks templates use, and how the export and the AINode edit write YAML text.
 */

/** The text format Captain writes a Graph in: YAML with one entry per node and one per edge. */
export const GRAPH_SOURCE_FORMAT = "nimblings-graph-yaml/1";

/** A new node's ID: one or two lowercase words and a number, such as program_1 or public_check_2. */
export const GRAPH_SOURCE_NODE_ID_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z][a-z0-9]*)?_[1-9][0-9]*$/;
export const GRAPH_SOURCE_NODE_ID_MAX_CHARS = 40;

export const TOP_LEVEL_FIELDS = ["name", "execution_profile", "variables", "teammates", "templates", "uses", "nodes", "edges"] as const;
export const NODE_KINDS = ["StartNode", "EndNode", "InputNode", "OutputNode", "DecisionNode", "AINode", "TypeScriptNode", "ShellNode", "ToolNode", "GraphCall"] as const;
export type SourceNodeKind = (typeof NODE_KINDS)[number];
/** Fields written on the node itself; every other field is a config field of its kind. */
export const NODE_FIELDS = ["kind", "label", "description", "loop_label", "teammate", "incoming_contract", "input_guard", "output_guard", "ability_request"] as const;
export const GRAPH_SOURCE_CONFIG_FIELDS: Record<SourceNodeKind, readonly string[]> = {
	StartNode: [],
	EndNode: [],
	InputNode: ["prompt", "answer_label"],
	OutputNode: ["title", "format"],
	DecisionNode: ["code"],
	AINode: ["initial_prompt", "context_mode", "data_schema", "conversation_scope"],
	TypeScriptNode: ["code", "entrypoint", "reads_variables", "writes_variables"],
	ShellNode: ["command", "shell", "cwd", "timeout_ms", "reads_variables", "nonzero_exit"],
	ToolNode: ["tool_name", "input_template", "input"],
	GraphCall: ["graph_preview_id", "reads_variables", "writes_variables", "prepare", "receive", "variable_scope", "publish_outputs"],
};
/** Text a one-line YAML value could silently change (a " #" starts a comment, a comma ends a flow value). */
export const GRAPH_SOURCE_CODE_FIELDS: ReadonlySet<string> = new Set(["code", "command", "initial_prompt", "prepare", "receive"]);
export const EDGE_FIELDS = ["case", "default", "when", "input", "label"] as const;
export const EDGE_KEY = /^(\S+) > (\S+)$/;

/**
 * <%_name_%> in a template, replaced by that use's value after YAML has read the text; <%%_name_%> writes a literal
 * <%_name_%>. The marks hold no YAML syntax, so the text parses as written, also inside a one-line {...} value.
 */
export const PLACEHOLDER = /<%(%?)_([A-Za-z][A-Za-z0-9_]*?)_%>/g;
/** A template param: letters, digits and underscores, not ending in an underscore. */
export const PARAM_NAME = /^[A-Za-z](?:[A-Za-z0-9_]*[A-Za-z0-9])?$/;

/** The order the export writes config fields in. */
export const CONFIG_ORDER = ["graph_preview_id", "variable_scope", "publish_outputs", "initial_prompt", "context_mode", "conversation_scope", "data_schema", "code", "prepare", "receive", "entrypoint", "command", "reads_variables", "writes_variables", "nonzero_exit", "shell", "cwd", "timeout_ms", "tool_name", "input_template", "input", "prompt", "answer_label", "title", "format"];

/** How the export and the AINode edit write the YAML text. */
export const GRAPH_SOURCE_YAML_WRITE_OPTIONS = { lineWidth: 0, nullStr: "" } as const;

/** An edge whose value is empty is written "  a > b:", without the space YAML puts after the colon. */
export function tidyEmptyEdgeValues(text: string): string {
	return text.replace(/^(  \S+ > \S+): $/gm, "$1:");
}
