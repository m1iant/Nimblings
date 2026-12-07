import type { JsonValue } from "../../core";
import { displayStatusText } from "../components/statusText";
import { readableToolFieldValue, readableToolValue } from "../components/readableToolValue";

// These are Introspection's record-envelope coordinates, never keys inside a
// tool's authored value. Unknown fields remain visible, in their original order.
const sourceFields = new Set([
	"view_boundary", "event_seq", "tool_invocation_id", "operation_id",
	"typescript_execution_id", "source_kind", "invocation_surface", "source",
	"provenance", "conversation_id", "turn_id", "flow_run_id", "node_run_id",
	"graph_snapshot_id", "graph_node_id", "model_call_id", "created_at",
	"updated_at", "terminal_at",
]);

export function IntrospectionRecord(props: { value: JsonValue }) {
	if (!isRecord(props.value)) {
		return <p className="structured-scalar">{readableToolValue(props.value)}</p>;
	}
	const content: [string, JsonValue][] = [];
	const source: [string, JsonValue][] = [];
	const file = fileReadPreview(props.value);
	for (const [key, value] of Object.entries(props.value)) {
		if (file && (key === "input" || key === "result")) {
			source.push([key, file[key]]);
		} else if (sourceFields.has(key)) {
			source.push([key, value]);
		} else if ((key === "input" || key === "result") && isRecord(value) &&
			"value_kind" in value) {
			// The runtime envelope distinguishes payload from presence/type/refs.
			// Do not recursively reinterpret or discard anything in the payload.
			if ("value" in value) content.push([key, value.value as JsonValue]);
			const metadata = Object.fromEntries(Object.entries(value).filter(([field]) => field !== "value"));
			if (Object.keys(metadata).length) source.push([key, metadata]);
		} else {
			content.push([key, value]);
		}
	}
	return (
		<div className="introspection-record-detail">
			{file ? <p className="introspection-file-path">{file.path}</p> : null}
			{content.length ? <RecordFields entries={content} /> : (
				<p className="muted">No content fields in this record.</p>
			)}
			{file ? <div className="introspection-file-preview">
				<p className="muted">Content preview{file.truncated ? " · Truncated" : ""}</p>
				<p className="structured-scalar">{file.preview}</p>
			</div> : null}
			{source.length ? (
				<details className="operation-input-disclosure introspection-source">
					<summary>Record source and metadata</summary>
					<RecordFields entries={source} />
				</details>
			) : null}
		</div>
	);
}

/** Only File Read's defined envelope has a path + source preview contract. */
function fileReadPreview(record: { [key: string]: JsonValue }) {
	if (record.tool_id !== "tool:file.read" || !isRecord(record.input ?? null) ||
		!isRecord(record.result ?? null)) return undefined;
	const input = record.input as { [key: string]: JsonValue };
	const result = record.result as { [key: string]: JsonValue };
	if (!("value_kind" in input) || !("value_kind" in result) ||
		!isRecord(input.value ?? null) || !isRecord(result.value ?? null)) return undefined;
	const request = input.value as { [key: string]: JsonValue };
	const response = result.value as { [key: string]: JsonValue };
	if (typeof request.path !== "string" || !isRecord(response.structured ?? null)) return undefined;
	const structured = response.structured as { [key: string]: JsonValue };
	if (typeof structured.preview !== "string") return undefined;
	const { path, ...requestMetadata } = request;
	const { preview, ...resultMetadata } = structured;
	return {
		path, preview, truncated: structured.truncated === true,
		input: { ...input, value: requestMetadata },
		result: { ...result, value: { ...response, structured: resultMetadata } },
	};
}

function RecordFields(props: { entries: [string, JsonValue][] }) {
	return <dl className="introspection-record-fields">
		{props.entries.map(([key, value]) => <div key={key}>
			<dt>{key === "tool_id" ? "Tool" : displayStatusText(key)}</dt>
			<dd>{readableToolValue(readableToolFieldValue(key, value))}</dd>
		</div>)}
	</dl>;
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
