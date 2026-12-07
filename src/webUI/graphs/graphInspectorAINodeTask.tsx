import { useCallback, useState, useSyncExternalStore } from "react";
import type { GraphPreviewReadDTO, GraphVersionPageRouteReadDTO } from "../../server";
import type { GraphVisualNodeDTO } from "../../graphCanvas";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { ReadState } from "../data/pageReadState";
import { aiNodeDraftKey, AINodeEditor, hasAINodeDraft, subscribeAINodeDraft } from "./graphAINodeEditor";
import type { NodeDefinitionCoordinate } from "./pageGraphInspector";

type AINodeTaskProps = {
	/** Bumped by the header's Edit task: opens the editor when editing is allowed. */
	editRequest?: number;
	node: GraphVisualNodeDTO;
	coordinate?: NodeDefinitionCoordinate;
	/** The latest revision the user is looking at; only then can the task be edited. */
	baseSnapshotId?: string;
	nodeLabel?: (nodeId: string) => string;
	onLocateNode?: (nodeId: string) => void;
};

export function AINodeTaskDetail(props: AINodeTaskProps) {
	if (!props.coordinate) return <details className="graph-inspector-code ai-node-task"><summary>Initial task</summary><pre>{props.node.config_preview?.text ?? "Initial task unavailable."}</pre></details>;
	return <FullAINodeTask {...props} />;
}

function FullAINodeTask(props: AINodeTaskProps) {
	// Explicitly opening an unchanged editor is local. A persisted draft also
	// opens a remounted editor, and saving it closes whichever instance is current.
	const [editing, setEditing] = useState(false);
	const coordinate = props.coordinate;
	const sessionId = coordinate?.sessionId ?? "";
	const draftKey = aiNodeDraftKey(sessionId, coordinate?.graphId ?? "", props.node.graph_node_id);
	const subscribe = useCallback((listener: () => void) => subscribeAINodeDraft(draftKey, listener), [draftKey]);
	const getDraftSnapshot = useCallback(() => hasAINodeDraft(draftKey), [draftKey]);
	const hasDraft = useSyncExternalStore(subscribe, getDraftSnapshot, getDraftSnapshot);
	const editorOpen = editing || hasDraft;
	const snapshotId = coordinate?.graphVersionId;
	const previewId = coordinate?.graphPreviewId;
	const exactCoordinate = Boolean(snapshotId) !== Boolean(previewId);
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
	const fullPrompt =
		coordinate && exactCoordinate
			? aiNodeDefinitionPrompt(
					coordinate,
					props.node.graph_node_id,
					snapshotId ? snapshot.displayData : preview.displayData,
				)
			: undefined;
	const source = snapshotId ? snapshot.displayData : preview.displayData;
	const authored = fullPrompt !== undefined && source && (source.status === "ok" || source.status === "invalid")
		? ("graph_payload" in source ? source.graph_payload : "draft_graph" in source ? source.draft_graph : undefined)?.nodes.find(node => node.graph_node_id === props.node.graph_node_id)
		: undefined;
	const canEdit = Boolean(coordinate && props.baseSnapshotId);
	const [seenEditRequest, setSeenEditRequest] = useState(props.editRequest ?? 0);
	// A request made while the task is still loading waits for it; one that cannot be served is dropped.
	if ((props.editRequest ?? 0) !== seenEditRequest && (!canEdit || fullPrompt !== undefined)) {
		setSeenEditRequest(props.editRequest ?? 0);
		if (canEdit) setEditing(true);
	}
	// Playback or a newer revision takes the edit away: close the editor rather than leave a dead Save.
	if (editing && !canEdit) setEditing(false);
	return <>
		{authored?.kind === "AINode" ? <p className="inspector-context">Context: {authored.config.context_mode === "fresh" ? "Fresh" : "Fork Captain"}</p> : null}
		{editorOpen && coordinate && props.baseSnapshotId && fullPrompt !== undefined ? (
			<AINodeEditor
				sessionId={coordinate.sessionId}
				graphId={coordinate.graphId}
				baseSnapshotId={props.baseSnapshotId}
				graphNodeId={props.node.graph_node_id}
				prompt={fullPrompt}
				teammateId={authored?.kind === "AINode" ? authored.teammate_ref?.teammateId : undefined}
				visitScope={authored?.kind === "AINode" && authored.config.conversation_scope === "visit"}
				nodeLabel={props.nodeLabel ?? ((nodeId) => nodeId)}
				onLocateNode={props.onLocateNode}
				onCancel={() => setEditing(false)}
				onSaved={() => setEditing(false)}
			/>
		) : (
			<details className="graph-inspector-code ai-node-task">
				<summary>Initial task · Read full task</summary>
				<pre>{fullPrompt ?? props.node.config_preview?.text ?? "Initial task unavailable."}</pre>
				{fullPrompt === undefined ? <><ReadState query={snapshotId ? snapshot : preview} label="Initial task" />{!(snapshotId ? snapshot : preview).isLoading ? <p className="muted">Full task is unavailable for this view.</p> : null}</> : null}
			</details>
		)}
		{canEdit && !editorOpen ? (
			<button
				type="button"
				className="text-button graph-prompt-edit"
				disabled={!fullPrompt || authored?.kind !== "AINode"}
				onClick={() => setEditing(true)}
			>
				Edit task or Teammate
			</button>
		) : null}
	</>;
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
