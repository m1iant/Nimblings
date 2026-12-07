import {
	parseGraphSnapshotDocumentStrict,
	validateGraphBehavior,
	type GraphDefinition,
	type GraphSnapshotDocument,
} from "../../graph";
import type {
	JsonObject,
} from "../../core";

export function parseGraphSnapshot(

	graphJson: unknown,
): GraphSnapshotDocument {
	const parsed = parseGraphSnapshotDocumentStrict(graphJson);
	if (!parsed.ok) {
		const codes = parsed.diagnostics
			.map((diagnostic) => diagnostic.code)
			.join(",");
		throw new Error(
			`invalid_graph_snapshot: ${codes || "strict_parse_failed"}`,
		);
	}
	const behavioral = validateGraphBehavior(parsed.value.graph);
	if (!behavioral.summary.eligible_for_compile) {
		throw new Error(
			`invalid_graph_snapshot: ${behavioral.diagnostics
				.map((diagnostic) => diagnostic.code)
				.join(",")}`,
		);
	}
	return parsed.value;
}

export function parseStoredGraph(

	graphJson: string,
): GraphDefinition {
	let parsed: unknown;
	try {
		parsed = JSON.parse(graphJson);
	} catch {
		throw new Error("stored_graph_snapshot_json_invalid");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("stored_graph_snapshot_shape_invalid");
	}
	return parseGraphSnapshot(parsed as JsonObject).graph;
}
