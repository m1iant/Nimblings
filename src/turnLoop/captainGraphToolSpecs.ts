import { GRAPH_TEMPLATE_LIST_SCHEMA, GRAPH_TEMPLATE_GET_SCHEMA, GRAPH_TEMPLATE_SAVE_SCHEMA, GRAPH_TEMPLATE_DELETE_SCHEMA } from "../graphTemplates";
import { GRAPH_TEMPLATE_LIST_TOOL_DESCRIPTION, GRAPH_TEMPLATE_GET_TOOL_DESCRIPTION, GRAPH_TEMPLATE_SAVE_TOOL_DESCRIPTION, GRAPH_TEMPLATE_UPDATE_TOOL_DESCRIPTION, GRAPH_TEMPLATE_DELETE_TOOL_DESCRIPTION } from "../prompts";
import { graphReadOptionProperties } from "../graph";
import { GraphSourceCreateArgsJsonSchema, GraphSourceUpdateArgsJsonSchema } from "../graph";
import {
	GRAPH_CREATE_TOOL_DESCRIPTION,
	GRAPH_INSPECT_TOOL_DESCRIPTION,
	GRAPH_LIST_TOOL_DESCRIPTION,
	GRAPH_RESTORE_TOOL_DESCRIPTION,
	FLOW_RUN_TOOL_DESCRIPTION,
	GRAPH_UPDATE_TOOL_DESCRIPTION,
} from "../prompts";
import type { JsonValue } from "../core";
import {
	GraphRestoreArgsJsonSchema,
} from "../graph";
import type {
	ModelToolSpec,
} from "../model";

export const CAPTAIN_GRAPH_TEMPLATE_LIST_TOOL_ID = "tool:graph.template.list";
export const CAPTAIN_GRAPH_TEMPLATE_GET_TOOL_ID = "tool:graph.template.get";
export const CAPTAIN_GRAPH_TEMPLATE_SAVE_TOOL_ID = "tool:graph.template.save";
export const CAPTAIN_GRAPH_TEMPLATE_UPDATE_TOOL_ID = "tool:graph.template.update";
export const CAPTAIN_GRAPH_TEMPLATE_DELETE_TOOL_ID = "tool:graph.template.delete";
export const CAPTAIN_GRAPH_LIST_TOOL_ID = "tool:graph.list";
export const CAPTAIN_GRAPH_INSPECT_TOOL_ID = "tool:graph.inspect";
export const CAPTAIN_GRAPH_CREATE_TOOL_ID = "tool:graph.create";
export const CAPTAIN_GRAPH_UPDATE_TOOL_ID = "tool:graph.update";
export const CAPTAIN_GRAPH_RESTORE_TOOL_ID = "tool:graph.restore";
export const CAPTAIN_FLOW_RUN_TOOL_ID = "tool:graph.run";

export type CaptainGraphAction =
	| "template.list"
	| "template.get"
	| "template.save"
	| "template.update"
	| "template.delete"
	| "list"
	| "inspect"
	| "create"
	| "update"
	| "restore"
	| "run";

const CAPTAIN_GRAPH_LIST_TOOL_INPUT_SCHEMA: JsonValue = {
	type: "object",
	additionalProperties: false,
	properties: {},
};

const CAPTAIN_GRAPH_INSPECT_TOOL_INPUT_SCHEMA: JsonValue = {
	type: "object",
	additionalProperties: false,
	properties: {
		...graphReadOptionProperties,
		view: { type: "string", enum: ["list", "structure", "nodes", "metadata", "program"], description: "Default structure: concise nodes and edges. list discovers Graphs; nodes reads requested fields; metadata reads revision facts; program explicitly exports the full definition." },
		list_offset: { type: "integer", minimum: 0 },
		graph_id: { type: "string", minLength: 1 },
		graph_preview_id: { type: "string", minLength: 1 },
		graph_version_id: { type: "string", minLength: 1 },
		program_offset: { type: "integer", minimum: 0, description: "Read a bounded JSON program fragment from an exact Preview or Version. Copy the next_read arguments returned by graph.inspect; begin at 0. Omit for revision overview." },
	},
};

export const CAPTAIN_GRAPH_MODEL_TOOL_SPECS: readonly ModelToolSpec[] = [
	{ id: CAPTAIN_GRAPH_TEMPLATE_LIST_TOOL_ID, display_name: "Find Graph templates", description: GRAPH_TEMPLATE_LIST_TOOL_DESCRIPTION,
		input_schema: GRAPH_TEMPLATE_LIST_SCHEMA, kind: "framework", mutating: false, source: { component: "framework", ref: "captain_agent" } },
	{ id: CAPTAIN_GRAPH_TEMPLATE_GET_TOOL_ID, display_name: "Read Graph template", description: GRAPH_TEMPLATE_GET_TOOL_DESCRIPTION,
		input_schema: GRAPH_TEMPLATE_GET_SCHEMA, kind: "framework", mutating: false, source: { component: "framework", ref: "captain_agent" } },
	{ id: CAPTAIN_GRAPH_TEMPLATE_SAVE_TOOL_ID, display_name: "Save Graph template", description: GRAPH_TEMPLATE_SAVE_TOOL_DESCRIPTION,
		input_schema: GRAPH_TEMPLATE_SAVE_SCHEMA, kind: "framework", mutating: true, source: { component: "framework", ref: "captain_agent" } },
	{ id: CAPTAIN_GRAPH_TEMPLATE_UPDATE_TOOL_ID, display_name: "Update Graph template", description: GRAPH_TEMPLATE_UPDATE_TOOL_DESCRIPTION,
		input_schema: GRAPH_TEMPLATE_SAVE_SCHEMA, kind: "framework", mutating: true, source: { component: "framework", ref: "captain_agent" } },
	{ id: CAPTAIN_GRAPH_TEMPLATE_DELETE_TOOL_ID, display_name: "Delete Graph template", description: GRAPH_TEMPLATE_DELETE_TOOL_DESCRIPTION,
		input_schema: GRAPH_TEMPLATE_DELETE_SCHEMA, kind: "framework", mutating: true, source: { component: "framework", ref: "captain_agent" } },
  {
    id: CAPTAIN_FLOW_RUN_TOOL_ID,
    display_name: "Run Graph",
    description: FLOW_RUN_TOOL_DESCRIPTION,
    input_schema: {
      type: "object", required: ["graph_id"], additionalProperties: false,
      properties: { graph_id: { type: "string", minLength: 1 },
        graph_preview_id: { type: "string", minLength: 1 },
        preview_hash: { type: "string", minLength: 1 },
        graph_version_id: { type: "string", minLength: 1 },
        initial_variables: { type: "object", additionalProperties: true,
          description: "Optional map from declared Graph Variable names to JSON values for this new Run. Unnamed variables keep their declared initial value, or with continue_from_node_run_id the earlier Run's value at that point; null is a real value; each value is limited to 262144 UTF-8 bytes of JSON." },
        mode: { type: "string",
          description: "Optional: \"foreground\" (default) waits for the Flow's terminal result (it returns earlier only when a runtime notice needs you, and then the Flow is still running and its end will be reported to you); \"background\" starts the Flow and returns at once, and its end reaches you as a runtime notice." },
        continue_from_node_run_id: { type: "string", minLength: 1,
          description: "Optional node_run_id of an attempt in an ended Run of this Graph. The new Run keeps every attempt that succeeded before it, starts there, and starts with the variables the earlier Run held at that point." } },
    },
    kind: "framework", mutating: true,
    source: { component: "framework", ref: "captain_agent" },
  },
	{
		id: CAPTAIN_GRAPH_LIST_TOOL_ID,
		display_name: "List Graphs",
		description:
			GRAPH_LIST_TOOL_DESCRIPTION,
		input_schema: CAPTAIN_GRAPH_LIST_TOOL_INPUT_SCHEMA,
		kind: "framework",
		mutating: false,
		source: { component: "framework", ref: "captain_agent" },
	},
	{
		id: CAPTAIN_GRAPH_INSPECT_TOOL_ID,
		display_name: "Inspect Graph",
		description:
			GRAPH_INSPECT_TOOL_DESCRIPTION,
		input_schema: CAPTAIN_GRAPH_INSPECT_TOOL_INPUT_SCHEMA,
		kind: "framework",
		mutating: false,
		source: { component: "framework", ref: "captain_agent" },
	},
	{
		id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
		display_name: "Create Graph",
		description:
			GRAPH_CREATE_TOOL_DESCRIPTION,
		input_schema: GraphSourceCreateArgsJsonSchema,
		kind: "framework",
		mutating: true,
		source: { component: "framework", ref: "captain_agent" },
	},
	{
		id: CAPTAIN_GRAPH_UPDATE_TOOL_ID,
		display_name: "Update Graph",
		description:
			GRAPH_UPDATE_TOOL_DESCRIPTION,
		input_schema: GraphSourceUpdateArgsJsonSchema,
		kind: "framework",
		mutating: true,
		source: { component: "framework", ref: "captain_agent" },
	},
	{
		id: CAPTAIN_GRAPH_RESTORE_TOOL_ID,
		display_name: "Restore Graph revision",
		description:
			GRAPH_RESTORE_TOOL_DESCRIPTION,
		input_schema: GraphRestoreArgsJsonSchema,
		kind: "framework",
		mutating: true,
		source: { component: "framework", ref: "captain_agent" },
	},
];

export function captainGraphAction(
	toolId: string,
): CaptainGraphAction | undefined {
	if (toolId === CAPTAIN_GRAPH_TEMPLATE_LIST_TOOL_ID) return "template.list";
	if (toolId === CAPTAIN_GRAPH_TEMPLATE_GET_TOOL_ID) return "template.get";
	if (toolId === CAPTAIN_GRAPH_TEMPLATE_SAVE_TOOL_ID) return "template.save";
	if (toolId === CAPTAIN_GRAPH_TEMPLATE_UPDATE_TOOL_ID) return "template.update";
	if (toolId === CAPTAIN_GRAPH_TEMPLATE_DELETE_TOOL_ID) return "template.delete";
	if (toolId === CAPTAIN_GRAPH_LIST_TOOL_ID) return "list";
	if (toolId === CAPTAIN_GRAPH_INSPECT_TOOL_ID) return "inspect";
	if (toolId === CAPTAIN_GRAPH_CREATE_TOOL_ID) return "create";
	if (toolId === CAPTAIN_GRAPH_UPDATE_TOOL_ID) return "update";
	if (toolId === CAPTAIN_GRAPH_RESTORE_TOOL_ID) return "restore";
	if (toolId === CAPTAIN_FLOW_RUN_TOOL_ID) return "run";
	return undefined;
}
