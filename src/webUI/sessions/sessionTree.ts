import type {
	ArchivedItems, ArchiveChange,
	ElementPageRefDTO,
	ElementTreeDTO,
	ElementTreeNodeDTO,
	SessionGraphSummaryDTO,
	SessionPageDTO,
	SessionBackgroundAgentDTO,
	SessionProcessDTO,
	SessionProcessesDTO,
} from "../../server";
import {
	agentMarkerStatus,
	agentStatusText,
	processMarkerStatus,
	processMarkerTitle,
	processShortName,
	processStatusText,
} from "../operations/processPresentation";
import { buildSessionBackgroundViewModel, type BackgroundWorkRowVM, type SessionBackgroundViewModel } from "./sessionBackground";
import { isTerminalMarkerStatus } from "../components/statusMarker";
import { displayNimblingName } from "../conversations/conversationLabels";
import type { ActiveSubgraphContext } from "../graphs/subgraphCanvasProjection";

type TreeItemKind =
	| "captain"
	| "group"
	| "graph"
	| "graph_variable"
	| "flow"
	| "graph_node"
	| "agent"
	| "teammate"
	| "nimbling"
	| "process"
	| "background_agent"
	| "background_reminder"
	| "background_flow"
	| "background_notice"
	| "show_more_processes";

export type TreeItem = {
	archiveAction?: ArchiveChange;
	backgroundWork?: BackgroundWorkRowVM;
	/** Exact caller Conversation for sidebar ownership, independent of the latest Turn. */
	conversationId?: string;
	id: string;
	kind: TreeItemKind;
	label: string;
	graphId?: string;
	graphVersionId?: string;
	graphPreviewId?: string;
	flowRunId?: string;
	graphName?: string;
	variableName?: string;
	variableType?: SessionGraphSummaryDTO["variables"][number]["type"];
	variableWatchValue?: SessionGraphSummaryDTO["variables"][number]["watch_value"];
	subgraphScoped?: boolean;
	status?: string;
	/** Hover text for the whole entry (a process: its full command). */
	title?: string;
	/** A second line under the label (a process: who started it and how it ended). */
	subtitle?: string;
	/** Replaces the marker's default tooltip (a process: Stopping…, Stop failed, …). */
	statusTitle?: string;
	/** A process: the Tool call that started it, which names its page, output and Stop. */
	processOperationId?: string;
	/** A background Agent: where its own page opens (its Conversation and Turn, and the Turn that started it). */
	backgroundAgent?: {
		conversationId: string;
		turnId: string;
		title: string;
		nimbling?: true;
		parentConversationId?: string;
		parentTurnId?: string;
		agentSpawnId: string;
		/** Running, and a Nimbling the user may stop from its row. */
		canStop: boolean;
	};
	/** Show more ended processes: how many are not shown yet. */
	remaining?: number;
	/** Grey text after the label on the same line (a process: its arguments). */
	labelDetail?: string;
	/** A section heading's count on the right (Teammates 12, Processes 1 running). */
	count?: string;
	/** A folded group drawn as one small grey line ("+8 more"). */
	more?: true;
	/** Identity of the latest finished work (a Turn id, or a FlowRun id with its status) for browser-local read marks. */
	terminalKey?: string;
	/** True when this Level-1 Graph is currently highlighted as an active Subgraph inside the open parent Graph canvas. */
	subgraphActive?: true;
	badge?: string;
	modelSelection?: ElementTreeNodeDTO["model_selection"];
	/** The node room a Teammate or nimbling is in right now. */
	room?: string;
	pageRef?: ElementPageRefDTO;
	children?: TreeItem[];
};

export type SessionRuntimeIndex = {
	flowRunIdByGraphVersion: Map<string, string>;
	flowRunStatusById: Map<string, string>;
};

export function buildSessionTree(
	session: SessionPageDTO | undefined,
	tree: ElementTreeDTO | undefined,
	processes?: SessionProcessesDTO,
	background?: SessionBackgroundViewModel,
	activeSubgraph?: ActiveSubgraphContext | null,
	archivedItems?: Omit<ArchivedItems, "version">,
): TreeItem[] {
	if (!session || !tree || tree.status !== "ok") return [];
	const nodes = flattenTreeNodes(tree.nodes);
	const archived: Record<ArchiveChange["kind"], TreeItem[]> = { nimbling: [], conversation: [], graph: [] };
	const activeConversations = new Set(tree.active_conversation_ids);
	const membership = {
		nimbling: new Set(archivedItems?.nimblings),
		conversation: new Set(archivedItems?.conversations),
		graph: new Set(archivedItems?.graphs),
	};
	const activeGraphs = new Set(session.active_flow_runs.filter(run => !isTerminalMarkerStatus(run.status)).map(run => run.graph_id));
	const keepInSection = (item: TreeItem): boolean => {
		let kind: ArchiveChange["kind"];
		let id: string | undefined;
		if (item.kind === "graph") {
			kind = "graph";
			id = item.graphId;
			if (!id || activeGraphs.has(id) || (item.status !== "invalid" && isWorkingStatus(item.status))) return true;
			if (item.children?.some(child => child.kind === "flow" && child.status && !isTerminalMarkerStatus(child.status))) return true;
		} else if (item.backgroundAgent?.nimbling && item.backgroundWork?.history) {
			kind = "nimbling";
			const agent = item.backgroundAgent;
			if (agent.canStop || activeConversations.has(agent.conversationId)) return true;
			id = membership.nimbling.has(agent.conversationId) ? agent.conversationId : agent.agentSpawnId;
		} else if (item.kind === "teammate" || item.kind === "nimbling") {
			if (item.children?.length || isWorkingStatus(item.status)) return true;
			kind = item.kind === "teammate" ? "conversation" : "nimbling";
			id = item.conversationId;
			if (!id || id === "conversation_captain" || activeConversations.has(id)) return true;
		} else return true;
		const hidden = membership[kind].has(id);
		item.archiveAction = { kind, id, archived: !hidden };
		if (hidden) archived[kind].push(item);
		return !hidden;
	};
	const captainNode = nodes.find((node) => node.kind === "captain_agent");
	const graphItems = session.graphs.map((graph) =>
		graphItem(session, graph, nodes),
	);
	for (const preview of session.preview_graphs ?? []) {
		const existingIndex = graphItems.findIndex(
			(item) => item.graphId === preview.graph_id,
		);
		const variables: TreeItem[] = (preview.variables ?? [])
			.filter((variable) => !variable.name.startsWith("sg__"))
			.map((variable) => ({
			id: `graph:${preview.graph_id}:variable:${variable.name}`,
			kind: "graph_variable",
			graphId: preview.graph_id,
			graphPreviewId: preview.graph_preview_id,
			graphName: preview.name,
			variableName: variable.name,
			variableType: variable.type,
			variableWatchValue: variable.watch_value,
			label: variable.name,
		}));
		const item: TreeItem = {
			...graphItems[existingIndex],
			id: graphTreeItemId(preview.graph_id),
			kind: "graph",
			graphId: preview.graph_id,
			graphVersionId: undefined,
			label: preview.name,
			status: preview.eligible_for_confirmation ? "ready" : "invalid",
			badge: `V${preview.revision_ordinal} · Preview`,
			children: [
				...(graphItems[existingIndex]?.children?.filter((child) => child.kind === "flow") ?? []),
				...variables,
			],
			pageRef: {
				element_id: graphTreeItemId(preview.graph_id),
				page_kind: "graph",
				target_ref: {
					kind: "graph_preview",
					session_id: session.session_id,
					graph_id: preview.graph_id,
					graph_preview_id: preview.graph_preview_id,
				},
			},
		};
		if (existingIndex === -1) graphItems.push(item);
		else graphItems[existingIndex] = item;
	}
	applyActiveSubgraphSidebarHighlight(session, graphItems, activeSubgraph);
	// Execution Actors are inspected inside their Graph, except spawned Nimblings which appear under their parent.
	const actorNodes = nodes.filter((node) => node.kind === "actor");
	const captainNimblings = spawnedNimblingItems(captainNode?.children ?? []);
	const captainEntry = captainNode && {
		...captainItem(captainNode),
		conversationId: nodeConversationId(captainNode),
		...(captainNimblings.length > 0 ? { children: captainNimblings } : {}),
	};
	const teammateItems = nodes
		.filter((node) => node.kind === "teammate")
		.map((node) => {
			const item = {
				...agentItem(node),
				kind: "teammate" as const,
				badge: undefined,
			};
			const spawned = spawnedNimblingsForTeammate(node, item.conversationId, actorNodes);
			return spawned.length > 0 ? { ...item, children: spawned } : item;
		}).filter(keepInSection);
	// Sidebar nimblings are leaf Agents the user talks to directly; they sit beside the Teammates.
	const nimblingItems = nodes
		.filter((node) => node.kind === "nimbling")
		.map((node) => ({ ...agentItem(node), kind: "nimbling" as const, badge: undefined })).filter(keepInSection);

	// Teammates this Session has used come first; the rest fold into one small "+N more" line.
	const usedTeammates = teammateItems.filter(teammateUsedInSession);
	const unusedTeammates = teammateItems.filter(item => !teammateUsedInSession(item));
	// Folding one to three would save no room: the "+N more" line takes about as much as they do.
	const fold = unusedTeammates.length > TEAMMATES_SHOWN_UNUSED;
	const shown = [...(fold ? usedTeammates : teammateItems), ...nimblingItems];
	// "+N more" reads as "more than the rows above"; with nothing above it says what the folded ones are.
	const moreLabel = shown.length > 0 ? `+${unusedTeammates.length} more` : `${unusedTeammates.length} not used yet`;
	const people = [
		...shown,
		...(fold ? [{ ...group(TEAMMATES_MORE_GROUP_ID, moreLabel, unusedTeammates), more: true as const }] : []),
	];
	const graphs = graphItems.filter(keepInSection);
	const backgroundGroups = backgroundTreeGroups(session, processes, background ?? buildSessionBackgroundViewModel(session, processes), keepInSection);
	const archiveGroups = [
		group("section:archived:nimblings", "Nimblings", archived.nimbling),
		group("section:archived:conversations", "Conversations", archived.conversation),
		group("section:archived:graphs", "Graphs", archived.graph),
	].filter(section => section.children?.length);
	return [
		...(captainEntry ? [captainEntry] : []),
		...(people.length > 0 ? [{ ...group(TEAMMATES_GROUP_ID, "Teammates", people), count: String(teammateItems.length + nimblingItems.length) }] : []),
		...(graphs.length > 0 ? [{ ...group("graphs", "Graphs", graphs), count: String(graphs.length) }] : []),
		...backgroundGroups,
		...(archiveGroups.length ? [group("section:archived", "Archived", archiveGroups)] : []),
	];
}

export function buildSessionRuntimeIndex(
	session: SessionPageDTO | undefined,
	tree: ElementTreeDTO | undefined,
): SessionRuntimeIndex {
	const index: SessionRuntimeIndex = {
		flowRunIdByGraphVersion: new Map(),
		flowRunStatusById: new Map(),
	};
	if (!session) return index;
	const activeFlowRunIds = new Set<string>();
	for (const flowRun of session.active_flow_runs) {
		activeFlowRunIds.add(flowRun.flow_run_id);
		index.flowRunIdByGraphVersion.set(flowRun.graph_version_id, flowRun.flow_run_id);
		index.flowRunStatusById.set(flowRun.flow_run_id, flowRun.status);
	}
	const nodes = tree?.status === "ok" ? flattenTreeNodes(tree.nodes) : [];
	const graphVersionByElementId = new Map<string, string>();
	for (const node of nodes) {
		if (node.kind !== "graph") continue;
		const graphId = runtimeGraphId(node);
		const graph = session.graphs.find(
			(candidate) => candidate.graph_id === graphId,
		);
		if (graph) {
			graphVersionByElementId.set(
				node.element_id,
				graph.selected_graph_version_id,
			);
		}
	}
	for (const node of nodes) {
		if (node.kind !== "flow_run") continue;
		const flowRunId = runtimeFlowRunId(node);
		if (!flowRunId) continue;
		if (node.status) index.flowRunStatusById.set(flowRunId, node.status);
		const graphVersionId = graphVersionByElementId.get(
			node.parent_element_id ?? "",
		);
		if (
			graphVersionId &&
			activeFlowRunIds.has(flowRunId) &&
			!index.flowRunIdByGraphVersion.has(graphVersionId)
		) {
			index.flowRunIdByGraphVersion.set(graphVersionId, flowRunId);
		}
	}
	return index;
}

export function graphTreeItemId(graphId: string): string {
	return `graph:${graphId}`;
}

export function runningGraphIdsToAutoExpand(
	activeFlowRuns:
		| readonly { flow_run_id: string; graph_id: string; status?: string }[]
		| undefined,
	seenFlowRunIds: Set<string>,
): string[] {
	const toExpand: string[] = [];
	for (const flowRun of activeFlowRuns ?? []) {
		if (flowRun.status && isTerminalMarkerStatus(flowRun.status)) continue;
		if (seenFlowRunIds.has(flowRun.flow_run_id)) continue;
		seenFlowRunIds.add(flowRun.flow_run_id);
		toExpand.push(graphTreeItemId(flowRun.graph_id));
	}
	return toExpand;
}

function flattenTreeNodes(nodes: ElementTreeNodeDTO[]): ElementTreeNodeDTO[] {
	const byId = new Map<string, ElementTreeNodeDTO>();
	const visit = (node: ElementTreeNodeDTO) => {
		byId.set(node.element_id, node);
		for (const child of node.children ?? []) visit(child);
	};
	for (const node of nodes) visit(node);
	return [...byId.values()];
}

function captainItem(node: ElementTreeNodeDTO): TreeItem {
	return {
		id: node.element_id,
		kind: "captain",
		modelSelection: node.model_selection,
		label: displayTreeLabel(node.label || "Captain agent", node.kind),
		status: node.status,
		terminalKey: latestTurnKey(node),
		badge: node.badge?.label,
		pageRef: node.page_ref,
	};
}

/** The latest Turn a navigation node points at, as the key of "has the user seen this result". */
function latestTurnKey(node: ElementTreeNodeDTO): string | undefined {
	const ref = node.related_refs?.find((candidate) => candidate.kind === "conversation_turn");
	return ref && ref.kind === "conversation_turn" ? ref.turn_id : undefined;
}

function graphItem(
	session: SessionPageDTO,
	graph: SessionGraphSummaryDTO,
	nodes: ElementTreeNodeDTO[],
): TreeItem {
	const source = graphSourceNode(graph, nodes);
	const graphNodes = source
		? nodes
				.filter(
					(node) =>
						node.kind === "graph_node" &&
						node.parent_element_id === source.element_id,
				)
				.map((node) => graphNodeItem(node, graph.graph_id))
		: [];
	const flowRunNodes = nodes.filter(
		(node) =>
			node.kind === "flow_run" && relatedGraphId(node) === graph.graph_id,
	);
	const flowRunItems = flowRunNodes.map((node, index) =>
		flowRunItem(
			node,
			graph.graph_id,
			flowRunNodes.length > 1 ? index + 1 : undefined,
		),
	);
	const activeFlowRun = session.active_flow_runs.find(
		(flowRun) => flowRun.graph_id === graph.graph_id,
	);
	// A finished Run keeps the Graph's marker (and its unread identity) until the next Run;
	// active_flow_runs alone forgets the Run the moment it ends. Only a Run of the selected
	// version counts: the latest Graph page shows that version, so an older version's Run must
	// not be marked as seen from it (that Run keeps its own Flow run item).
	const latestFlowRun = activeFlowRun ?? (graph.latest_flow_run?.graph_version_id === graph.selected_graph_version_id ? graph.latest_flow_run : undefined);
	const pageRef = graphPageRef(session.session_id, graph);
	const variableItems = graph.variables
		.filter((variable) => !variable.name.startsWith("sg__"))
		.map((variable) => ({
		id: `graph:${graph.graph_id}:variable:${variable.name}`,
		kind: "graph_variable" as const,
		graphId: graph.graph_id,
		graphVersionId: graph.selected_graph_version_id,
		graphName: graph.name,
		variableName: variable.name,
		label: variable.name,
		variableType: variable.type,
		variableWatchValue: variable.watch_value,
		pageRef,
	}));
	return {
		id: graphTreeItemId(graph.graph_id),
		kind: "graph",
		graphId: graph.graph_id,
		graphVersionId: graph.selected_graph_version_id,
		label: graph.name,
		status: latestFlowRun?.status ?? source?.status ?? "ready",
		...(latestFlowRun ? { terminalKey: `${latestFlowRun.flow_run_id}:${latestFlowRun.status}` } : {}),
		badge: `V${graph.revision_ordinal}`,
		pageRef,
		children: [
			...flowRunItems,
			...graphNodes,
			...variableItems,
		],
	};
}

function graphSourceNode(
	graph: SessionGraphSummaryDTO,
	nodes: ElementTreeNodeDTO[],
): ElementTreeNodeDTO | undefined {
	return nodes.find(
		(node) => node.kind === "graph" && runtimeGraphId(node) === graph.graph_id,
	);
}

function graphPageRef(
	sessionId: string,
	graph: SessionGraphSummaryDTO,
): ElementPageRefDTO {
	const elementId = graphTreeItemId(graph.graph_id);
	return {
		element_id: elementId,
		page_kind: "graph",
		target_ref: {
			kind: "graph",
			session_id: sessionId,
			graph_id: graph.graph_id,
		},
	};
}

function flowRunItem(
	node: ElementTreeNodeDTO,
	graphId: string,
	index?: number,
): TreeItem {
	const flowRunId = runtimeFlowRunId(node);
	return {
		id: node.element_id,
		kind: "flow",
		graphId,
		// "Run N", like the FlowRun page title and tab.
		label: `FlowRun ${index ?? 1}`,
		status: node.status,
		...(flowRunId && node.status ? { terminalKey: `${flowRunId}:${node.status}` } : {}),
		// The status marker already shows the exact state; `active` only means nonterminal.
		pageRef: node.page_ref,
	};
}

function graphNodeItem(node: ElementTreeNodeDTO, graphId: string): TreeItem {
	return {
		id: node.element_id,
		kind: "graph_node",
		graphId,
		label: displayTreeLabel(node.label, node.kind),
		status: node.status,
		badge: node.badge?.label,
		pageRef: node.page_ref,
	};
}

function scopedVariablePrefixForCallPath(callPath: readonly string[]): string {
	return callPath
		.map((segment) => `sg__${segment.replace(/[^A-Za-z0-9_]/g, "_")}__`)
		.join("");
}

function watchValueFromFlowVariable(
	variable: NonNullable<ActiveSubgraphContext["liveVariables"]>[number],
): SessionGraphSummaryDTO["variables"][number]["watch_value"] {
	if (!variable.has_value) return { state: "unset" };
	const state = variable.is_set ? "current" : "initial";
	if (variable.value_kind === "null") return { state, marker: "null" };
	if (variable.value_preview) {
		if (variable.value_preview.text === "" && !variable.value_preview.truncated) {
			return { state, marker: "empty" };
		}
		return { state, preview: variable.value_preview };
	}
	return { state: "unset" };
}

/**
 * Highlights the Level-1 Graph currently inspected/drilled as a Subgraph inside an open parent Graph,
 * marks it with a `Subgraph` state badge, and projects the parent Graph's live scoped variables
 * for that exact callPath under the highlighted Level-1 Graph item with clean unprefixed names.
 */
function applyActiveSubgraphSidebarHighlight(
	session: SessionPageDTO,
	graphItems: TreeItem[],
	activeSubgraph: ActiveSubgraphContext | null | undefined,
): void {
	if (!activeSubgraph) return;
	const targetIndex = graphItems.findIndex(
		(item) => item.graphId === activeSubgraph.targetGraphId,
	);
	if (targetIndex === -1) return;
	const targetItem = graphItems[targetIndex]!;

	const parentConfirmed = session.graphs.find(
		(graph) => graph.graph_id === activeSubgraph.parentGraphId,
	);
	const parentPreview = (session.preview_graphs ?? []).find(
		(preview) =>
			activeSubgraph.parentGraphPreviewId
				? preview.graph_preview_id === activeSubgraph.parentGraphPreviewId
				: preview.graph_id === activeSubgraph.parentGraphId,
	);
	const requestedPreview = Boolean(activeSubgraph.parentGraphPreviewId);
	const usePreviewSource = Boolean(requestedPreview && parentPreview);
	const useConfirmedSource = Boolean(
		!requestedPreview &&
			parentConfirmed &&
			(!activeSubgraph.parentGraphVersionId ||
				parentConfirmed.selected_graph_version_id === activeSubgraph.parentGraphVersionId),
	);
	const sessionParentVariables = requestedPreview
		? (parentPreview?.variables ?? [])
		: useConfirmedSource
			? (parentConfirmed?.variables ?? [])
			: (!activeSubgraph.parentGraphVersionId
					? (parentConfirmed?.variables ?? parentPreview?.variables ?? [])
					: []);
	const hasExactLiveVariables = activeSubgraph.liveVariables !== undefined;
	const sessionVarByName = new Map(
		sessionParentVariables.map((variable) => [variable.name, variable] as const),
	);
	const liveVarByName = new Map(
		(activeSubgraph.liveVariables ?? []).map((variable) => [variable.variable_name, variable] as const),
	);
	const parentVersionId =
		activeSubgraph.parentGraphVersionId ??
		(useConfirmedSource ? parentConfirmed?.selected_graph_version_id : undefined);
	const parentPreviewId =
		activeSubgraph.parentGraphPreviewId ??
		(usePreviewSource ? parentPreview?.graph_preview_id : undefined);

	const scopedVariables: TreeItem[] = [];
	const pushScopedVariable = (
		localName: string,
		storageName: string,
		fallbackType?: SessionGraphSummaryDTO["variables"][number]["type"],
	) => {
		const liveVar = liveVarByName.get(storageName);
		const sessionVar = sessionVarByName.get(storageName);
		// Fail closed: when an exact FlowRun's liveVariables were provided, never fall back to latest-run session values.
		const watchValue = hasExactLiveVariables
			? (liveVar ? watchValueFromFlowVariable(liveVar) : { state: "unset" as const })
			: sessionVar?.watch_value;
		scopedVariables.push({
			id: `graph:${activeSubgraph.targetGraphId}:subgraph-var:${activeSubgraph.callPathKey}:${localName}`,
			kind: "graph_variable",
			graphId: activeSubgraph.parentGraphId,
			...(parentPreviewId
				? { graphPreviewId: parentPreviewId }
				: parentVersionId
					? { graphVersionId: parentVersionId }
					: {}),
			...(activeSubgraph.parentFlowRunId ? { flowRunId: activeSubgraph.parentFlowRunId } : {}),
			graphName: activeSubgraph.targetGraphName || targetItem.label,
			variableName: storageName,
			variableType: liveVar?.variable_type ?? sessionVar?.type ?? fallbackType,
			variableWatchValue: watchValue,
			subgraphScoped: true,
			label: localName,
		});
	};

	if (activeSubgraph.variableBindings !== undefined) {
		for (const binding of activeSubgraph.variableBindings) {
			pushScopedVariable(binding.local_name, binding.storage_name, binding.type);
		}
	} else {
		const prefix = scopedVariablePrefixForCallPath(activeSubgraph.callPath);
		const seenNames = new Set<string>();
		for (const liveVar of activeSubgraph.liveVariables ?? []) {
			if (!liveVar.variable_name.startsWith(prefix)) continue;
			const localName = liveVar.variable_name.slice(prefix.length);
			if (!localName || localName.startsWith("sg__")) continue;
			seenNames.add(liveVar.variable_name);
			pushScopedVariable(localName, liveVar.variable_name, liveVar.variable_type);
		}
		for (const variable of sessionParentVariables) {
			if (seenNames.has(variable.name) || !variable.name.startsWith(prefix)) continue;
			const localName = variable.name.slice(prefix.length);
			if (!localName || localName.startsWith("sg__")) continue;
			pushScopedVariable(localName, variable.name, variable.type);
		}
	}

	const existingNonVars = (targetItem.children ?? []).filter(
		(child) => child.kind !== "graph_variable",
	);
	// Never leak the target Graph's unrelated standalone run values when authoritative bindings are known.
	const nextVariables =
		activeSubgraph.variableBindings !== undefined || scopedVariables.length > 0
			? scopedVariables
			: (targetItem.children ?? []).filter((child) => child.kind === "graph_variable");

	graphItems[targetIndex] = {
		...targetItem,
		subgraphActive: true,
		badge: "Subgraph",
		subtitle: `via ${activeSubgraph.callPath.join(" › ")}`,
		children: [...existingNonVars, ...nextVariables],
	};
}

function nodeConversationId(node: ElementTreeNodeDTO): string | undefined {
	const ref = [node.page_ref?.target_ref, node.target_ref, ...(node.related_refs ?? [])].find(ref => ref?.kind === "conversation" || ref?.kind === "conversation_turn");
	return ref && (ref.kind === "conversation" || ref.kind === "conversation_turn") ? ref.conversation_id : undefined;
}

function agentItem(node: ElementTreeNodeDTO): TreeItem {
	return {
		id: node.element_id,
		kind: "agent",
		conversationId: nodeConversationId(node),
		modelSelection: node.model_selection,
		label: displayTreeLabel(node.label, node.kind),
		status: node.status,
		terminalKey: latestTurnKey(node),
		badge: node.badge?.label,
		...(node.room ? { room: node.room.node_label } : {}),
		pageRef: node.page_ref,
	};
}

function backgroundTreeGroups(session: SessionPageDTO, processes: SessionProcessesDTO | undefined, background: SessionBackgroundViewModel, keepInSection: (item: TreeItem) => boolean): TreeItem[] {
	const toItem = (row: BackgroundWorkRowVM): TreeItem => {
		if (row.process) return { ...processItem(row.process), backgroundWork: row };
		if (row.agent) return { ...backgroundAgentItem(row.agent), label: row.label, backgroundWork: row };
		return { id: row.id, kind: row.kind === "reminder" ? "background_reminder" : row.kind === "flow" ? "background_flow" : "background_notice", label: row.label, subtitle: row.status, backgroundWork: row,
			...(row.flow ? { pageRef: { element_id: row.id, page_kind: "flow_run", target_ref: { kind: "flow_run", session_id: session.session_id, flow_run_id: row.flow.flow_run_id } } } : {}) };
	};
	const active = background.rows.filter(row => !row.history || row.reminderCancelError);
	const historyRows = background.rows.filter(row => row.history && !row.reminderCancelError);
	const history = historyRows.map(toItem).filter(keepInSection);
	const endedShownCount = history.length;
	const endedShown = (processes?.processes.length ?? 0) - (processes?.running_count ?? 0);
	const remaining = Math.max(0, (processes?.ended_total ?? 0) - endedShown);
	if (remaining > 0) {
		history.push({
			id: "processes:show-more-ended",
			kind: "show_more_processes",
			label: `Show more ended (${remaining})`,
			remaining,
		});
	}
	const activeCount = active.filter(row => !row.history).length;
	const endedCount = endedShownCount + remaining;
	return [
		...(active.length ? [{ ...group("processes", "Background", active.map(toItem)), count: activeCount ? String(activeCount) : undefined }] : []),
		...(history.length ? [{ ...group("processes:ended", "Ended background", history), count: String(endedCount) }] : []),
	];
}

function backgroundAgentItem(agent: SessionBackgroundAgentDTO): TreeItem {
	const text = agentStatusText(agent);
	return {
		id: `agent_spawn:${agent.agent_spawn_id}`,
		kind: "background_agent",
		label: agent.title,
		title: agent.title,
		subtitle: text,
		status: agentMarkerStatus(agent),
		statusTitle: text,
		terminalKey: `${agent.agent_spawn_id}:${agent.state}`,
		backgroundAgent: {
			conversationId: agent.child_conversation_id,
			turnId: agent.child_turn_id,
			title: agent.title,
			...(agent.kind === "nimbling" ? { nimbling: true as const } : {}),
			...(agent.origin.conversation_id ? { parentConversationId: agent.origin.conversation_id } : {}),
			...(agent.origin.turn_id ? { parentTurnId: agent.origin.turn_id } : {}),
			agentSpawnId: agent.agent_spawn_id,
			canStop: agent.can_stop,
		},
	};
}

function processItem(process: SessionProcessDTO): TreeItem {
	const status = processMarkerStatus(process);
	const text = processStatusText(process);
	return {
		id: `process:${process.operation_id}`,
		kind: "process",
		label: processShortName(process.command).name,
		labelDetail: processShortName(process.command).detail || undefined,
		title: process.command,
		subtitle: text,
		status,
		statusTitle: processMarkerTitle(process),
		processOperationId: process.operation_id,
		// A clean exit shows as unread until the page was opened, like any finished work.
		terminalKey: `${process.process_ref}:${process.state}`,
	};
}

/** Not "teammates": that is the Teammates manager tab's id, and the heading must not light up with it. */
export const TEAMMATES_GROUP_ID = "section:teammates";
export const TEAMMATES_MORE_GROUP_ID = "section:teammates:more";
/** Up to this many unused Teammates stay listed; more fold into "+N more". */
const TEAMMATES_SHOWN_UNUSED = 3;

const NON_WORKING_STATUSES = new Set([
	"idle",
	"ready",
	"open",
	"closed",
	"archived",
	"retired",
]);

function isWorkingStatus(status: string | undefined): boolean {
	const normalized = (status ?? "").trim().toLowerCase();
	if (!normalized || isTerminalMarkerStatus(normalized)) return false;
	return !NON_WORKING_STATUSES.has(normalized);
}

function isSpawnedNimblingNode(node: ElementTreeNodeDTO): boolean {
	return node.kind === "actor" && node.badge?.label === "Nimbling";
}

function hasCustomSpawnedNimblingTitle(raw: string): boolean {
	return (
		raw.length > 0 &&
		!/^agent$/iu.test(raw) &&
		!/^nimbling(?:\s+\d+)?$/iu.test(raw)
	);
}

function spawnedNimblingItems(nodes: readonly ElementTreeNodeDTO[]): TreeItem[] {
	const active = nodes
		.filter(isSpawnedNimblingNode)
		.map((node) => ({
			node,
			nested: spawnedNimblingItems(node.children ?? []),
		}))
		.filter(
			({ node, nested }) =>
				isWorkingStatus(node.status) || nested.length > 0,
		);
	const untitledCount = active.filter(
		({ node }) => !hasCustomSpawnedNimblingTitle(node.label.trim()),
	).length;
	let untitledIndex = 0;
	return active.map(({ node, nested }) => {
		const raw = node.label.trim();
		const label = hasCustomSpawnedNimblingTitle(raw)
			? raw
			: untitledCount > 1
				? `Nimbling ${++untitledIndex}`
				: "Nimbling";
		return {
			...agentItem(node),
			kind: "nimbling" as const,
			label,
			badge: undefined,
			...(nested.length > 0 ? { children: nested } : {}),
		};
	});
}

function spawnedNimblingsForTeammate(
	teammateNode: ElementTreeNodeDTO,
	teammateConversationId: string | undefined,
	actorNodes: readonly ElementTreeNodeDTO[],
): TreeItem[] {
	const teammateId = teammateNode.target_ref.kind === "teammate"
		? teammateNode.target_ref.teammate_id
		: undefined;
	const seen = new Set<string>();
	const matched: ElementTreeNodeDTO[] = [];
	for (const actorNode of actorNodes) {
		const matchesTeammate =
			(teammateId !== undefined && actorNode.model_selection?.teammate_id === teammateId) ||
			(teammateConversationId !== undefined && nodeConversationId(actorNode) === teammateConversationId) ||
			(actorNode.badge?.label === "Teammate" && actorNode.label === teammateNode.label);
		if (!matchesTeammate) continue;
		for (const child of actorNode.children ?? []) {
			if (!isSpawnedNimblingNode(child) || seen.has(child.element_id)) continue;
			seen.add(child.element_id);
			matched.push(child);
		}
	}
	return spawnedNimblingItems(matched);
}

/** A Teammate with no Conversation in this Session reads "ready"; any other state, or none known, keeps it in view. */
function teammateUsedInSession(item: TreeItem): boolean {
	return item.status !== "ready" || (item.children?.length ?? 0) > 0;
}

function group(id: string, label: string, children: TreeItem[]): TreeItem {
	return { id, kind: "group", label, children };
}

function displayTreeLabel(
	label: string,
	kind: ElementTreeNodeDTO["kind"],
): string {
	const trimmed = label.trim();
	if (kind === "captain_agent" && trimmed === "Captain Agent") return "Captain agent";
	if (kind === "nimbling") return displayNimblingName(trimmed);
	if (kind === "operation" && /^NodeRun\s+\S+\s+status\s+\S+$/i.test(trimmed))
		return "Node run";
	return trimmed;
}

function relatedGraphId(node: ElementTreeNodeDTO): string | undefined {
	return node.related_refs?.find(
		(ref): ref is Extract<typeof ref, { kind: "graph" }> =>
			ref.kind === "graph",
	)?.graph_id;
}

function runtimeGraphId(node: ElementTreeNodeDTO): string | undefined {
	const ref = node.target_ref as { kind?: string; graph_id?: string };
	return ref.kind === "graph" ? ref.graph_id : relatedGraphId(node);
}

function runtimeFlowRunId(node: ElementTreeNodeDTO): string | undefined {
	const ref = node.target_ref as { kind?: string; flow_run_id?: string };
	return ref.kind === "flow_run" ? ref.flow_run_id : undefined;
}
