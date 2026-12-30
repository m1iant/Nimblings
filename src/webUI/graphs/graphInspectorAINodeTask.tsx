import { useState } from "react";
import type { GraphPreviewReadDTO, GraphVersionPageRouteReadDTO } from "../../server";
import type { GraphVisualNodeDTO } from "../../graphCanvas";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { ReadState } from "../data/pageReadState";
import { AINodeEditorBody, type AINodeEditController } from "./graphAINodeEditor";
import type { NodeDefinitionCoordinate } from "./pageGraphInspector";

const TASK_INLINE_MAX_CHARS = 12_000;
const TASK_INLINE_MAX_LINES = 120;

export function useAINodeDefinition(
	node: GraphVisualNodeDTO | undefined,
	coordinate: NodeDefinitionCoordinate | undefined,
) {
	const isAINode = node?.node_kind === "AINode";
	const sessionId = coordinate?.sessionId ?? "";
	const snapshotId = coordinate?.graphVersionId;
	const previewId = coordinate?.graphPreviewId;
	const exactCoordinate = Boolean(isAINode && coordinate) && Boolean(snapshotId) !== Boolean(previewId);
	const snapshot = useReadQuery(
		qk.graphVersion(sessionId, snapshotId ?? "__no_snapshot__"),
		({ readClient }) => readClient.graphVersion(sessionId, snapshotId ?? ""),
		{ enabled: exactCoordinate && Boolean(snapshotId) },
	);
	const preview = useReadQuery(
		qk.graphPreview(sessionId, previewId ?? "__no_preview__"),
		({ readClient }) => readClient.graphPreview(sessionId, previewId ?? ""),
		{ enabled: exactCoordinate && Boolean(previewId) },
	);
	const source = snapshotId ? snapshot.displayData : preview.displayData;
	const fullPrompt =
		node && coordinate && exactCoordinate
			? aiNodeDefinitionPrompt(coordinate, node.graph_node_id, source)
			: undefined;
	const authored =
		node && fullPrompt !== undefined && source && (source.status === "ok" || source.status === "invalid")
			? ("graph_payload" in source ? source.graph_payload : "draft_graph" in source ? source.draft_graph : undefined)?.nodes.find(
					(candidate) => candidate.graph_node_id === node.graph_node_id,
				)
			: undefined;
	return {
		fullPrompt,
		authored,
		query: snapshotId ? snapshot : preview,
		teammateId: authored?.kind === "AINode" ? authored.teammate_ref?.teammateId : undefined,
		visitScope: authored?.kind === "AINode" && authored.config.conversation_scope === "visit",
		contextMode: authored?.kind === "AINode" ? authored.config.context_mode : undefined,
	};
}

function truncateLongText(text: string): { display: string; clipped: boolean } {
	const lines = text.split("\n");
	if (text.length <= TASK_INLINE_MAX_CHARS && lines.length <= TASK_INLINE_MAX_LINES) {
		return { display: text, clipped: false };
	}
	const byLines = lines.slice(0, TASK_INLINE_MAX_LINES).join("\n");
	const display = byLines.length > TASK_INLINE_MAX_CHARS ? byLines.slice(0, TASK_INLINE_MAX_CHARS) : byLines;
	return { display, clipped: true };
}

export function AINodeTaskDetail(props: {
	node: GraphVisualNodeDTO;
	coordinate?: NodeDefinitionCoordinate;
	definition?: ReturnType<typeof useAINodeDefinition>;
	editController?: AINodeEditController;
	nodeLabel?: (nodeId: string) => string;
	onLocateNode?: (nodeId: string) => void;
}) {
	const [expandedLong, setExpandedLong] = useState(false);
	const definition = props.definition;
	if (!props.coordinate || !definition) {
		return (
			<section className="graph-inspector-code ai-node-task" aria-label="Initial task">
				<h4 className="graph-inspector-section-title">Initial task</h4>
				<pre>{props.node.config_preview?.text ?? "Initial task unavailable."}</pre>
			</section>
		);
	}
	const text = definition.fullPrompt ?? props.node.config_preview?.text ?? "Initial task unavailable.";
	const { display, clipped } = expandedLong ? { display: text, clipped: false } : truncateLongText(text);
	return (
		<>
			{definition.contextMode ? (
				<p className="inspector-context">
					Context: {definition.contextMode === "fresh" ? "Fresh" : "Fork Captain"}
				</p>
			) : null}
			{props.editController?.showingEditor ? (
				<AINodeEditorBody
					controller={props.editController}
					nodeLabel={props.nodeLabel ?? ((nodeId) => nodeId)}
					onLocateNode={props.onLocateNode}
				/>
			) : (
				<section className="graph-inspector-code ai-node-task" aria-label="Initial task">
					<h4 className="graph-inspector-section-title">Initial task</h4>
					<pre>{display}</pre>
					{clipped ? (
						<button type="button" className="text-button" onClick={() => setExpandedLong(true)}>
							Show full task
						</button>
					) : null}
					{definition.fullPrompt === undefined ? (
						<>
							<ReadState query={definition.query} label="Initial task" />
							{!definition.query.isLoading ? (
								<p className="muted">Full task is unavailable for this view.</p>
							) : null}
						</>
					) : null}
				</section>
			)}
		</>
	);
}

/** A viewed definition cannot borrow a different Graph's or revision's task. */
export function aiNodeDefinitionPrompt(
	coordinate: NodeDefinitionCoordinate,
	graphNodeId: string,
	data: GraphVersionPageRouteReadDTO | GraphPreviewReadDTO | undefined,
): string | undefined {
	if (
		!data ||
		(data.status !== "ok" && data.status !== "invalid") ||
		data.session_id !== coordinate.sessionId ||
		data.graph_id !== coordinate.graphId
	)
		return undefined;
	const graph =
		coordinate.graphVersionId &&
		!coordinate.graphPreviewId &&
		"graph_version_id" in data &&
		data.graph_version_id === coordinate.graphVersionId
			? data.graph_payload
			: coordinate.graphPreviewId &&
					!coordinate.graphVersionId &&
					"graph_preview_id" in data &&
					data.graph_preview_id === coordinate.graphPreviewId
				? data.draft_graph
				: undefined;
	const node = graph?.nodes.find(
		(candidate) => candidate.graph_node_id === graphNodeId,
	);
	return node?.kind === "AINode" ? node.config.initial_prompt : undefined;
}
