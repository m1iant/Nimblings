import {
	type ProductTabRuntimeRef,
	productTabIdForRuntimeRef,
} from "./productTabContracts";
import type { WebTab } from "./tab";

/** A Teammate can reuse a Conversation; a delegation still owns one exact Turn. */
export function openAgentExecutionTab(input: {
	conversationId: string;
	nimblingConversationId?: string;
	turnId: string;
	title: string;
	parentConversationId?: string;
	parentTurnId?: string;
}): WebTab {
	return {
		id: `${requiredProductTabId({ kind: "conversation", conversation_id: input.conversationId })}:turn:${encodeURIComponent(input.turnId)}`,
		kind: "agent",
		title: input.title,
		conversationId: input.conversationId,
		conversationTurnId: input.turnId,
		...(input.nimblingConversationId ? { nimblingConversationId: input.nimblingConversationId } : {}),
		parentConversationId: input.parentConversationId,
		parentTurnId: input.parentTurnId,
	};
}

export function openTeammateConversationTab(teammateId: string, name: string): WebTab {
	return {
		id: `teammate:${teammateId}`,
		kind: "teammate",
		title: name,
		teammateId: teammateId,
		elementId: `teammate:${teammateId}`,
	};
}

/** One immutable execution owns one tab; visits and runs never replace its Graph. */
export function aiNodeExecutionTab(tab: WebTab): WebTab | undefined {
	if (tab.kind !== "ai-node" || !tab.graphId || !tab.graphVersionId || !tab.graphNodeId || !tab.flowRunId || !tab.nodeRunId) return undefined;
	return { ...tab, id: `ai-node:${encodeURIComponent(tab.graphId)}:${encodeURIComponent(tab.flowRunId)}:${encodeURIComponent(tab.nodeRunId)}` };
}

export function openVariableTab(input: {
	graphId: string;
	variableName: string;
	flowRunId?: string;
	graphPreviewId?: string;
}): WebTab {
	return {
		id: `variable:${encodeURIComponent(input.graphId)}:${encodeURIComponent(input.variableName)}`,
		kind: "variable",
		title: input.variableName,
		graphId: input.graphId,
		variableName: input.variableName,
		graphPreviewId: input.graphPreviewId,
		selectedFlowRunId: input.graphPreviewId ? undefined : input.flowRunId,
	};
}

/** One step's complete output (a NodeResult) or one published output, in its own tab. */
export function openFlowRunOutputTab(input: {
	flowRunId: string;
	title: string;
} & ({ nodeResultId: string; outputEmissionId?: undefined } | { outputEmissionId: string; nodeResultId?: undefined })): WebTab {
	const target = input.nodeResultId ? `result:${input.nodeResultId}` : `emission:${input.outputEmissionId}`;
	return {
		id: `output:${encodeURIComponent(input.flowRunId)}:${encodeURIComponent(target)}`,
		kind: "output",
		title: input.title,
		flowRunId: input.flowRunId,
		...(input.nodeResultId ? { nodeResultId: input.nodeResultId } : { outputEmissionId: input.outputEmissionId }),
	};
}

export function openTypeScriptSourceTab(input: {
	graphNodeId: string;
	graphPreviewId?: string;
	graphVersionId?: string;
	title: string;
}): WebTab {
	if (Boolean(input.graphPreviewId) === Boolean(input.graphVersionId)) {
		throw new Error(
			"TypeScript source requires exactly one immutable Graph coordinate.",
		);
	}
	const coordinateKind = input.graphPreviewId ? "preview" : "version";
	const coordinateId = input.graphPreviewId ?? (input.graphVersionId as string);
	return {
		id: `typescript-source:${coordinateKind}:${encodeURIComponent(coordinateId)}:${encodeURIComponent(input.graphNodeId)}`,
		kind: "typescript-source",
		title: input.title,
		graphNodeId: input.graphNodeId,
		graphPreviewId: input.graphPreviewId,
		graphVersionId: input.graphVersionId,
	};
}

export function openOperationTab(
	operationId: string,
	title: string,
	snapshotEventSeq?: number,
): WebTab {
	return {
		id: requiredProductTabId({
			kind: "operation",
			operation_id: operationId,
			snapshot_event_seq: snapshotEventSeq,
		}),
		kind: "operation",
		title,
		operationId,
		snapshotEventSeq,
	};
}

export type RuntimeTabOptions = {
	graphId?: string;
	title?: string;
};

export function tabFromRuntimeRef(
	ref: ProductTabRuntimeRef,
	options: RuntimeTabOptions = {},
): WebTab | undefined {
	const graphId = options.graphId ?? ref.graph_id;
	const id = productTabIdForRuntimeRef(ref, graphId);
	if (!id) return undefined;
	switch (ref.kind) {
		case "graph":
			return {
				id,
				kind: "graph",
				title: options.title ?? "Graph",
				graphId,
				graphMode: "latest",
			};
		case "graph_preview":
			return {
				id,
				kind: "graph",
				title: options.title ?? "Graph",
				graphId,
				graphMode: "version",
				graphPreviewId: ref.graph_preview_id,
			};
		case "graph_version":
			return {
				id,
				kind: "graph",
				title: options.title ?? "Graph",
				graphId,
				graphMode: "version",
				graphVersionId: ref.graph_version_id,
			};
		case "flow_run":
			return {
				id,
				kind: "flowrun",
				title: options.title ?? "FlowRun",
				flowRunId: ref.flow_run_id,
			};
		case "operation":
			return {
				id,
				kind: "operation",
				title: options.title ?? "Operation",
				operationId: ref.operation_id,
				snapshotEventSeq: ref.snapshot_event_seq,
			};
		case "artifact":
			return {
				id,
				kind: "artifact",
				title: options.title ?? "Artifact",
				artifactId: ref.artifact_id,
				snapshotEventSeq: ref.snapshot_event_seq,
			};
		case "message":
			return {
				id,
				kind: "message",
				title: options.title ?? "Message",
				messageId: ref.message_id,
				snapshotEventSeq: ref.snapshot_event_seq,
			};
		case "command":
			return {
				id,
				kind: "command",
				title: options.title ?? "Command",
				commandId: ref.command_id,
				snapshotEventSeq: ref.snapshot_event_seq,
			};
		case "conversation":
			return {
				id,
				kind: "agent",
				title: options.title ?? "Conversation",
				conversationId: ref.conversation_id,
			};
		default:
			return undefined;
	}
}

const DEFAULT_TAB_TITLES = new Set([
	"FlowRun",
	"Operation",
	"Graph",
	"Artifact",
	"Message",
	"Command",
]);

function hasDefaultTabTitle(tab: WebTab): boolean {
	return tab.titleIsDefault === true || DEFAULT_TAB_TITLES.has(tab.title);
}

/** Whether merging keeps the open tab's title: the incoming one is a generic default and the open one is not. */
export function keepsCurrentTabTitle(current: WebTab, incoming: WebTab): boolean {
	return Boolean(hasDefaultTabTitle(incoming) &&
		current.title &&
		!hasDefaultTabTitle(current));
}

/** The tab with the title its page worked out from data; the title is no longer a generic default. */
export function withPageTitle(tab: WebTab, title: string): WebTab {
	const { titleIsDefault: ignoredGeneric, ...rest } = tab;
	return { ...rest, title };
}

function requiredProductTabId(ref: ProductTabRuntimeRef): string {
	const id = productTabIdForRuntimeRef(ref);
	if (!id) throw new Error("Unsupported product Tab target.");
	return id;
}

/** Opening full history from a delegated turn continues in its existing tab slot. */
export function agentConversationContinuation(requested: WebTab, active?: WebTab): WebTab {
	if (requested.kind !== "agent" || requested.conversationTurnId || !requested.conversationId ||
		active?.kind !== "agent" || !active.conversationTurnId || active.conversationId !== requested.conversationId) return requested;
	return { ...active, ...requested, conversationTurnId: undefined,
		title: requested.title?.trim() || active.title || "Conversation",
		returnTab: active.returnTab, parentConversationId: active.parentConversationId, parentTurnId: active.parentTurnId };
}
