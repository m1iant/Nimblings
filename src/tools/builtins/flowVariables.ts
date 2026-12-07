import {
	FLOW_VARIABLES_GET_TOOL_DESCRIPTION,
	FLOW_VARIABLES_LIST_TOOL_DESCRIPTION,
} from "../../prompts";
import { normalizeToolSpec } from "../specMetadata";
import type { ToolSpec } from "../types";

export const FLOW_VARIABLES_LIST_TOOL_ID = "tool:flow.variables.list";
export const FLOW_VARIABLES_GET_TOOL_ID = "tool:flow.variables.get";
export const FLOW_VARIABLE_TOOL_IDS: readonly string[] = [
	FLOW_VARIABLES_LIST_TOOL_ID,
	FLOW_VARIABLES_GET_TOOL_ID,
];

export const FLOW_VARIABLES_LIST_TOOL_SPEC: ToolSpec = normalizeToolSpec({
	tool_id: FLOW_VARIABLES_LIST_TOOL_ID,
	display_name: "List Flow Variables",
	description: FLOW_VARIABLES_LIST_TOOL_DESCRIPTION,
	input_schema: { type: "object", properties: {}, additionalProperties: false },
	kind: "framework",
	mutating: false,
	spec_hash: "frameworkFlowVariablesList",
	source: { component: "framework", ref: "flow.variables.list" },
	annotations: { read_only: true, parallel_safe: true, mutating: false },
});

export const FLOW_VARIABLES_GET_TOOL_SPEC: ToolSpec = normalizeToolSpec({
	tool_id: FLOW_VARIABLES_GET_TOOL_ID,
	display_name: "Read Flow Variable",
	description: FLOW_VARIABLES_GET_TOOL_DESCRIPTION,
	input_schema: {
		type: "object",
		required: ["name"],
		properties: { name: { type: "string", minLength: 1 }, query: { type: "string", minLength: 1, maxLength: 4000 } },
		additionalProperties: false,
	},
	kind: "framework",
	mutating: false,
	spec_hash: "frameworkFlowVariablesGet",
	source: { component: "framework", ref: "flow.variables.get" },
	annotations: { read_only: true, parallel_safe: true, mutating: false },
});

export function isFlowRunVariableToolId(toolId: string): boolean {
	return FLOW_VARIABLE_TOOL_IDS.includes(toolId);
}
