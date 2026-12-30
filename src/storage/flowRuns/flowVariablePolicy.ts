import {
	isScopedSubgraphStorageVariable,
	type GraphDefinition,
	type GraphVariableType,
} from "../../graph";
import {
	flowVariableValueSizeViolation,
	type JsonValue,
} from "../../core";

/**
 * Check Run-level variable overrides against the bound Snapshot: every name is
 * declared, every value has the declared type and fits one variable. Throws a
 * readable `flow_initial_variables_invalid` error otherwise.
 */
export function validateFlowRunInitialVariables(
	graph: GraphDefinition,
	initialVariables: Record<string, JsonValue> | undefined,
	options?: { allowScopedVariables?: boolean },
): void {
	if (initialVariables === undefined) return;
	if (
		initialVariables === null ||
		typeof initialVariables !== "object" ||
		Array.isArray(initialVariables)
	) {
		throw new Error("flow_initial_variables_invalid: initial_variables must be a JSON object keyed by declared variable names.");
	}
	const declarations = new Map(
		graph.contract.variables
			.filter((variable) => options?.allowScopedVariables || !isScopedSubgraphStorageVariable(variable.name))
			.map((variable) => [variable.name, variable]),
	);
	for (const [name, value] of Object.entries(initialVariables)) {
		const declaration = declarations.get(name);
		if (!declaration) {
			throw new Error(
				`flow_initial_variables_invalid: ${name} is not a declared Graph Variable; declared names are ${[...declarations.keys()].join(", ") || "(none)"}.`,
			);
		}
		if (value === undefined || !graphValueMatchesType(declaration.type, value)) {
			throw new Error(
				`flow_initial_variables_invalid: ${name} must be a ${declaration.type}; received ${describeJsonType(value)}.`,
			);
		}
		const size = flowVariableValueSizeViolation(value, name);
		if (size) throw new Error(`flow_initial_variables_invalid: ${size}`);
	}
}

function describeJsonType(value: JsonValue | undefined): string {
	if (value === undefined) return "undefined";
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

export function graphValueMatchesType(
	type: GraphVariableType,
	value: JsonValue,
): boolean {
	switch (type) {
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "boolean":
			return typeof value === "boolean";
		case "json":
			return true;
	}
}
