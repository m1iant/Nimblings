import type { GraphSelection } from "../graphs/graphFocus";

export type TabKind =
	| "reopen-report"
	| "captain"
	| "agent"
	| "teammate"
	| "graph"
	| "variable"
	| "typescript-source"
	| "flowrun"
	| "output"
	| "ai-node"
	| "operation"
	| "artifact"
	| "message"
	| "command"
	| "teammates";

export type WebTab = {
	id: string;
	kind: TabKind;
	title: string;
	/** The title is a generic name supplied by whoever opened the tab (the Session tree's "FlowRun N"), not one read from the page's data. */
	titleIsDefault?: true;
	pinned?: boolean;
	elementId?: string;
	conversationId?: string;
	/** A Nimbling identity mark; its source is an exact Actor kind from the read DTO. */
	nimblingConversationId?: string;
	conversationTurnId?: string;
	parentConversationId?: string;
	parentTurnId?: string;
	returnTab?: WebTab;
	graphId?: string;
	graphMode?: GraphTabMode;
	/** A FlowRun receipt can precede the Session read that exposes its new Snapshot. */
	graphAwaitingRunId?: string;
	graphNodeId?: string;
	graphVersionId?: string;
	graphPreviewId?: string;
	graphFlowRunId?: string;
	flowRunId?: string;
	nodeRunId?: string;
	/** Output tab: the NodeResult or OutputNode emission it shows whole. */
	nodeResultId?: string;
	outputEmissionId?: string;
	operationId?: string;
	artifactId?: string;
	messageId?: string;
	commandId?: string;
	snapshotEventSeq?: number;
	teammateId?: string;
	focusTeammateModel?: boolean;
	variableName?: string;
	selectedFlowRunId?: string;
	graphFocus?: GraphSelection | null;
};

export type GraphTabMode = "latest" | "version" | "run";

export function graphTabMode(tab: WebTab): GraphTabMode {
	return tab.graphMode ?? (tab.graphFlowRunId ? "run" : tab.graphVersionId || tab.graphPreviewId ? "version" : "latest");
}
