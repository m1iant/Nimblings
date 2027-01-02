import type { QueuePageRouteParams, QueueEditRouteParams } from "../../server";
import type { TurnSteersRouteParams } from "../../server";
import { detailCoordinateQueryKey } from "../components/detailCoordinate";

export const qk = {
	workspaceStorage: ["workspace", "storage"] as const,
	reopenReports: (sessionId: string) => ["read", sessionId, "reopen-reports"] as const,
	queue: (sessionId: string, queueScope?: string) => queueScope === undefined ? ["read", sessionId, "queue"] as const : ["read", sessionId, "queue", queueScope] as const,
	queuePage: (input: QueuePageRouteParams) => ["read", input.sessionId, "queue", input.queueScope, { kind: "page", limit: input.limit ?? 30, cursor: input.cursor ?? null }] as const,
	queueEdit: (input: QueueEditRouteParams) => ["read", input.sessionId, "queue", input.queueScope, { kind: "edit", commandId: input.commandId, expectedSnapshotEventSeq: input.expectedSnapshotEventSeq }] as const,
	steers: (sessionId: string, conversationId?: string) => conversationId === undefined ? ["read", sessionId, "steers"] as const : ["read", sessionId, "steers", conversationId] as const,
	steerPage: (input: TurnSteersRouteParams) => ["read", input.sessionId, "steers", input.conversationId, { turnId: input.turnId ?? null, snapshotEventSeq: input.snapshotEventSeq ?? "current", limit: input.limit ?? 50, cursor: input.cursor ?? null }] as const,
	sessions: ["read", "sessions"] as const,
	session: (sessionId: string) => ["read", sessionId, "session"] as const,
	archivedItems: (sessionId: string) => ["read", sessionId, "archived-items"] as const,
	tree: (sessionId: string) => ["read", sessionId, "tree"] as const,
	element: (sessionId: string, elementId: string) =>
		["read", sessionId, "element", elementId] as const,
	conversation: (
		sessionId: string,
		conversationId: string,
		scopeKey = "all",
	) => ["read", sessionId, "conversation", conversationId, scopeKey] as const,
	message: (sessionId: string, messageId: string, snapshotEventSeq?: number) =>
		[
			"read",
			sessionId,
			"message",
			messageId,
			detailCoordinateQueryKey({ snapshotEventSeq }),
		] as const,
	command: (sessionId: string, commandId: string, snapshotEventSeq?: number) =>
		[
			"read",
			sessionId,
			"command",
			commandId,
			detailCoordinateQueryKey({ snapshotEventSeq }),
		] as const,
	artifact: (sessionId: string, artifactId: string, snapshotEventSeq?: number) =>
		[
			"read",
			sessionId,
			"artifact",
			artifactId,
			detailCoordinateQueryKey({ snapshotEventSeq }),
		] as const,
	graphVersion: (sessionId: string, graphVersionId: string) =>
		["read", sessionId, "graph-version", graphVersionId] as const,
	graphPreview: (sessionId: string, graphPreviewId: string) =>
		["read", sessionId, "graph-preview", graphPreviewId] as const,
	graphVariable: (
		sessionId: string,
		graphId: string,
		variableName: string,
		flowRunId?: string,
	) =>
		[
			"read",
			sessionId,
			"graph-variable",
			graphId,
			variableName,
			flowRunId ?? "all",
		] as const,
	graphVariableContent: (sessionId: string, graphId: string, variableName: string, flowRunId: string) =>
		["read", sessionId, "graph-variable", graphId, variableName, flowRunId, "content"] as const,
	typeScriptSource: (
		sessionId: string,
		coordinateKind: "graph_preview" | "graph_version",
		coordinateId: string,
		graphNodeId: string,
	) =>
		[
			"read",
			sessionId,
			"typescript-source",
			coordinateKind,
			coordinateId,
			graphNodeId,
		] as const,
	flowRun: (sessionId: string, flowRunId: string) =>
		["read", sessionId, "flow-run", flowRunId] as const,
	flowRunSummary: (sessionId: string, flowRunId: string) =>
		["read", sessionId, "flow-run", flowRunId, "summary"] as const,
	operation: (sessionId: string, operationId: string, snapshotEventSeq?: number) =>
		[
			"read",
			sessionId,
			"operation",
			operationId,
			detailCoordinateQueryKey({ snapshotEventSeq }),
		] as const,
	shellOutput: (sessionId: string, operationId: string) =>
		["read", sessionId, "operation", operationId, "shell-output"] as const,
	/** Async Shell processes of the Session; the last part is how many extra pages of ended ones were asked for. */
	processes: (sessionId: string, extraPages: number) =>
		["read", sessionId, "processes", extraPages] as const,
	teammates: (sessionId: string) =>
		["read", sessionId, "teammates"] as const,
	teammate: (sessionId: string, teammateId: string) =>
		["read", sessionId, "teammate", teammateId] as const,
};
