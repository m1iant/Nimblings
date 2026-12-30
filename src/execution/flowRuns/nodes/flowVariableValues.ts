import type { JsonObject, JsonValue } from "../../../core";
import { projectVariableSnapshotForNode, type GraphNode } from "../../../graph";
import { parseJsonValue, type StorageReader } from "../../../storage";

/** A Flow's set variable values by storage name (unset ones are absent), optionally only the named ones. */
export function readFlowRunVariableValues(
	db: StorageReader,
	flowRunId: string,
	allowedNames?: ReadonlySet<string>,
): JsonObject {
	const result: Record<string, JsonValue> = {};
	for (const row of db.sqlite
		.prepare(`
			SELECT variable_name, is_set, value_json FROM flow_variables
			WHERE flow_run_id=? ORDER BY variable_name
		`)
		.all(flowRunId) as Array<{
		variable_name: string;
		is_set: number;
		value_json: string | null;
	}>) {
		if (allowedNames && !allowedNames.has(row.variable_name)) continue;
		if (row.is_set === 1 && row.value_json !== null) {
			const value = parseJsonValue(row.value_json);
			if (value !== undefined) result[row.variable_name] = value;
		}
	}
	return result;
}

/**
 * Read the Flow's set variables projected into `node`'s local variable scope:
 * root nodes see only root variables (never private `sg__*` keys); expanded
 * subgraph nodes see only their own declared variables under local names.
 */
export function readScopedFlowRunVariableValues(
	db: StorageReader,
	flowRunId: string,
	node: GraphNode,
	selectedLocalNames?: ReadonlySet<string>,
): JsonObject {
	const storageValues = readFlowRunVariableValues(db, flowRunId);
	return projectVariableSnapshotForNode(node, storageValues, selectedLocalNames);
}
