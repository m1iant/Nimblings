import type { JsonObject, JsonValue } from "../../core";
import type { GraphNode, GraphVariableDecl } from "../definition/types";

/**
 * The Graph Variables visible to a single node:
 * - For a root Graph node (no `variable_scope`), local name === storage name and
 *   every declared root variable (excluding other call sites' scoped keys) is visible.
 * - For an expanded subgraph node (with `variable_scope`), ONLY its own declared
 *   local variables are visible, mapped 1-to-1 to their scoped storage keys in `flow_variables`.
 */
export type ScopedVariableDecl = {
	localName: string;
	storageName: string;
	type: GraphVariableDecl["type"];
	initial?: GraphVariableDecl["initial"];
};

export function visibleVariablesForNode(
	node: GraphNode,
	allVariables: readonly GraphVariableDecl[],
): ScopedVariableDecl[] {
	const byStorage = new Map(allVariables.map((variable) => [variable.name, variable] as const));
	if (node.variable_scope) {
		const visible: ScopedVariableDecl[] = [];
		for (const [localName, storageName] of Object.entries(node.variable_scope)) {
			const decl = byStorage.get(storageName);
			if (!decl) continue;
			visible.push({
				localName,
				storageName,
				type: decl.type,
				...(decl.initial !== undefined ? { initial: decl.initial } : {}),
			});
		}
		return visible;
	}
	// Root nodes see root variables only (never another call site's private scoped keys).
	return allVariables
		.filter((variable) => !isScopedSubgraphStorageVariable(variable.name))
		.map((variable) => ({
			localName: variable.name,
			storageName: variable.name,
			type: variable.type,
			...(variable.initial !== undefined ? { initial: variable.initial } : {}),
		}));
}

/** Resolve a node's local variable name to its root `flow_variables` storage name. */
export function resolveStorageVariableName(
	node: GraphNode,
	localName: string,
): string | undefined {
	if (node.variable_scope) return node.variable_scope[localName];
	return isScopedSubgraphStorageVariable(localName) ? undefined : localName;
}

/**
 * Project a root `flow_variables` snapshot (keyed by storage name) into the
 * local variable snapshot seen by `node` (keyed by local name).
 */
export function projectVariableSnapshotForNode(
	node: GraphNode,
	storageValues: JsonObject,
	selectedLocalNames?: ReadonlySet<string>,
): JsonObject {
	const result: Record<string, JsonValue> = {};
	if (node.variable_scope) {
		for (const [localName, storageName] of Object.entries(node.variable_scope)) {
			if (selectedLocalNames && !selectedLocalNames.has(localName)) continue;
			if (Object.hasOwn(storageValues, storageName)) {
				const value = storageValues[storageName];
				if (value !== undefined) result[localName] = value;
			}
		}
		return result;
	}
	for (const [name, value] of Object.entries(storageValues)) {
		if (isScopedSubgraphStorageVariable(name)) continue;
		if (selectedLocalNames && !selectedLocalNames.has(name)) continue;
		result[name] = value;
	}
	return result;
}

/** Internal prefix used exclusively for compiler-generated subgraph-scoped variables. */
export const SCOPED_SUBGRAPH_VARIABLE_PREFIX = "sg__";

export function isScopedSubgraphStorageVariable(name: string): boolean {
	return name.startsWith(SCOPED_SUBGRAPH_VARIABLE_PREFIX);
}
