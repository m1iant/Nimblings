import type { JsonValue } from "../core";
import { utf8PrefixWithinByteLimit } from "../core";
import type { ToolResultFollowupSnapshot } from "./types";

type RecordValue = Record<string, JsonValue>;
function object(value: unknown): RecordValue | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as RecordValue)
		: undefined;
}

/** Keep a behavioral Graph read valid when the request budget is smaller than its tool budget. */
export function introspectionGraphReadProjector(
	source: ToolResultFollowupSnapshot,
): ((bytes: number) => ToolResultFollowupSnapshot | undefined) | undefined {
	const structured = object(source.structured);
	if (!structured || !source.ok) return undefined;
	const value = ["tool:graph.inspect", "tool:graph.list"].includes(source.toolId)
		? structured
		: undefined;
	if (!value || !["nodes", "structure", "list"].includes(String(value.view)))
		return undefined;
	const query = object(source.toolArguments);
	const selector: RecordValue = {
		graph_id: value.graph_id!,
		...(value.graph_preview_id
			? { graph_preview_id: value.graph_preview_id }
			: { graph_version_id: value.graph_version_id! }),
	};
	const next = (fields: RecordValue): RecordValue => ({ ...selector, ...fields });
	return (bytes) => {
		const visible = structuredClone(value);
		if (visible.view === "list") {
			const graphs = visible.graph_summaries as JsonValue[];
			while (
				Buffer.byteLength(JSON.stringify(visible)) > bytes &&
				graphs.length > 1
			)
				graphs.pop();
			const end = Number(query?.list_offset ?? 0) + graphs.length;
			visible.truncated = end < Number(value.total_count);
			if (visible.truncated)
				visible.next_read = { view: "list", list_offset: end };
		} else if (visible.view === "structure") {
			const nodes = (visible.nodes ?? []) as JsonValue[],
				edges = (visible.edges ?? []) as JsonValue[];
			// Preserve a whole behavioral row, then continue at the first unseen row.
			while (
				Buffer.byteLength(JSON.stringify(visible)) > bytes &&
				nodes.length + edges.length > 1
			) {
				if (nodes.length >= edges.length && nodes.length > 0) nodes.pop();
				else edges.pop();
			}
			const nodeOffset = Number(query?.node_offset ?? 0),
				edgeOffset = Number(query?.edge_offset ?? 0);
			if (
				nodeOffset + nodes.length < Number(value.node_count) ||
				edgeOffset + edges.length < Number(value.edge_count)
			) {
				visible.next_read = next({
					view: "structure",
					node_offset: nodeOffset + nodes.length,
					edge_offset: edgeOffset + edges.length,
				});
			}
		} else {
			const nodes = visible.nodes as RecordValue[];
			const count = nodes.reduce(
				(n, node) => n + Object.keys(object(node.content) ?? {}).length,
				0,
			);
			const allowance = Math.floor(bytes / Math.max(1, count));
			for (const node of nodes) {
				const content = object(node.content)!;
				for (const [field, original] of Object.entries(content)) {
					if (original === null) continue;
					const part = object(original);
					if (part?.omitted === true) continue;
					const paged =
						query?.content_offset !== undefined &&
						part &&
						typeof part.text === "string" &&
						typeof part.offset_chars === "number";
					const text = paged
						? (part.text as string)
						: typeof original === "string"
							? original
							: JSON.stringify(original);
					const start = paged ? (part.offset_chars as number) : 0;
					const total = paged ? (part.total_chars as number) : text.length;
					const body = utf8PrefixWithinByteLimit(text, allowance).text,
						end = start + body.length;
					if (text.length > 0 && body.length === 0) return undefined;
					if (end === total && !paged) continue;
					content[field] = {
						text: body,
						encoding: paged
							? part.encoding!
							: typeof original === "string"
								? "text"
								: "json",
						offset_chars: start,
						end_chars: end,
						total_chars: total,
						complete: end === total,
						...(end < total
							? {
									next_read: next({
										view: "nodes",
										node_ids: [node.id!],
										fields: [field],
										content_offset: end,
									}),
								}
							: {}),
					};
				}
			}
		}
		return { ...source, structured: visible, modelText: JSON.stringify(visible) };
	};
}
