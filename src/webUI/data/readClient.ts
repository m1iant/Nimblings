import type {
	SessionReopenReportsDTO,
	TeammateDetailRouteReadDTO,
	TeammateListRouteReadDTO,
	ArtifactDetailReadDTO,
	CommandDetailReadDTO,
	ConversationPageRouteReadDTO,
	ElementPageRouteReadDTO,
	ElementTreeRouteReadDTO,
	FlowRunPageRouteReadDTO,
	FlowRunSummaryRouteReadDTO,
	GraphPreviewReadDTO,
	GraphVariableDetailReadDTO,
	GraphVersionPageRouteReadDTO,
	MessageDetailReadDTO,
	OperationDetailReadDTO,
	SessionListReadDTO,
	SessionPageNotFoundDTO,
	SessionProcessesReadDTO,
	SessionPageDTO,
	ShellLiveOutputSnapshotReadDTO,
	TypeScriptSourceDetailReadDTO,
} from "../../server";
import { serverNetworkErrorMessage } from "./commandErrors";
import type { QueuePageDTO, QueuePageRouteParams, QueueEditDTO, QueueEditRouteParams } from "../../server";
import type { TurnSteersDTO, TurnSteersRouteParams } from "../../server";
import { readQueuePage, readQueueEdit } from "../conversations/input/conversationQueueClient";
import { readTurnSteers } from "../conversations/conversationSteerClient";
import {
	detailCoordinateQuerySuffix,
	type DetailReadCoordinate,
} from "../components/detailCoordinate";

type SessionPageRouteReadDTO =
	| SessionPageDTO
	| SessionPageNotFoundDTO;

export type ConversationReadScope =
	| Readonly<{ kind: "root" }>
	| Readonly<{ kind: "turn"; turnId: string }>
	| Readonly<{
			kind: "node_run";
			nodeRunId: string;
			graphNodeId?: string;
	  }>;

type ReadClient = {
	reopenReports(sessionId: string): Promise<SessionReopenReportsDTO>;
	queuePage(input: QueuePageRouteParams, options?: Pick<ReadRequestOptions, "signal" | "timeoutMs">): Promise<QueuePageDTO>;
	queueEdit(input: QueueEditRouteParams, options?: Pick<ReadRequestOptions, "signal" | "timeoutMs">): Promise<QueueEditDTO>;
	turnSteers(input: TurnSteersRouteParams, options?: Pick<ReadRequestOptions, "signal" | "timeoutMs">): Promise<TurnSteersDTO>;
	sessionList(): Promise<SessionListReadDTO>;
	sessionPage(sessionId: string): Promise<SessionPageRouteReadDTO>;
	elementTree(sessionId: string): Promise<ElementTreeRouteReadDTO>;
	elementPage(
		sessionId: string,
		elementId: string,
	): Promise<ElementPageRouteReadDTO>;
	conversation(
		sessionId: string,
		conversationId: string,
		scope?: ConversationReadScope,
		page?: { turnLimit?: number; beforeTurnOrdinal?: number; fromTurnOrdinal?: number; itemLimit?: number; beforeItemOrdinal?: number; fromItemOrdinal?: number; actualTurns?: boolean },
	): Promise<ConversationPageRouteReadDTO>;
	message(
		sessionId: string,
		messageId: string,
		options?: DetailReadOptions,
	): Promise<MessageDetailReadDTO>;
	command(
		sessionId: string,
		commandId: string,
		options?: DetailReadOptions,
	): Promise<CommandDetailReadDTO>;
	artifact(
		sessionId: string,
		artifactId: string,
		options?: DetailReadOptions,
	): Promise<ArtifactDetailReadDTO>;
	graphVersion(
		sessionId: string,
		graphVersionId: string,
	): Promise<GraphVersionPageRouteReadDTO>;
	graphPreview(
		sessionId: string,
		graphPreviewId: string,
	): Promise<GraphPreviewReadDTO>;
	graphVariable(
		sessionId: string,
		graphId: string,
		variableName: string,
		flowRunId?: string,
	): Promise<GraphVariableDetailReadDTO>;
	typeScriptSource(
		sessionId: string,
		coordinate:
			| { kind: "graph_preview"; graphPreviewId: string }
			| { kind: "graph_version"; graphVersionId: string },
		graphNodeId: string,
	): Promise<TypeScriptSourceDetailReadDTO>;
	flowRun(
		sessionId: string,
		flowRunId: string,
	): Promise<FlowRunPageRouteReadDTO>;
	flowRunSummary(sessionId: string, flowRunId: string): Promise<FlowRunSummaryRouteReadDTO>;
	operation(
		sessionId: string,
		operationId: string,
		options?: DetailReadOptions,
	): Promise<OperationDetailReadDTO>;
	currentFileRead(sessionId: string, operationId: string, offset: number): Promise<OperationDetailReadDTO>;
	shellOutput(
		sessionId: string,
		operationId: string,
	): Promise<ShellLiveOutputSnapshotReadDTO>;
	/** Async Shell processes: running ones whole, `endedLimit` ended ones newest first. */
	processes(sessionId: string, page?: { limit?: number; before?: string }): Promise<SessionProcessesReadDTO>;
	teammates(sessionId: string): Promise<TeammateListRouteReadDTO>;
	teammate(
		sessionId: string,
		teammateId: string,
	): Promise<TeammateDetailRouteReadDTO>;
};

export const readClient: ReadClient = createReadClient();

/** A query attempt gets a stateless client with its own deadline. */
export function createReadClient(timeoutMs?: number): ReadClient {
	const read = <T>(path: string, options: ReadRequestOptions = {}) => readJson<T>(path, { timeoutMs, ...options });
	return {
		queuePage: (input, options) => readQueuePage(input, { timeoutMs, ...options }),
		queueEdit: (input, options) => readQueueEdit(input, { timeoutMs, ...options }),
		turnSteers: (input, options) => readTurnSteers(input, { timeoutMs, ...options }),
		sessionList: () => read("/sessions"),
		reopenReports: (sessionId) => read(`/sessions/${enc(sessionId)}/reopen-reports?include_resolved=true`),
		sessionPage: (sessionId) => read(`/sessions/${enc(sessionId)}`),
		elementTree: (sessionId) =>
			read(`/sessions/${enc(sessionId)}/elements/tree?view=navigation`),
		elementPage: (sessionId, elementId) =>
			read(`/sessions/${enc(sessionId)}/elements/${enc(elementId)}`),
		conversation: (sessionId, conversationId, scope, page) => {
			const query = new URLSearchParams();
			if (page?.actualTurns) query.set("paging", "actual");
			if (page?.turnLimit !== undefined) query.set("turn_limit", String(page.turnLimit));
			if (page?.beforeTurnOrdinal !== undefined) query.set("before_turn_ordinal", String(page.beforeTurnOrdinal));
			if (page?.fromTurnOrdinal !== undefined) query.set("from_turn_ordinal", String(page.fromTurnOrdinal));
			if (page?.itemLimit !== undefined) query.set("item_limit", String(page.itemLimit));
			if (page?.beforeItemOrdinal !== undefined) query.set("before_item_ordinal", String(page.beforeItemOrdinal));
			if (page?.fromItemOrdinal !== undefined) query.set("from_item_ordinal", String(page.fromItemOrdinal));
			if (scope?.kind === "root") query.set("scope", "root");
			if (scope?.kind === "turn") query.set("turn_id", scope.turnId);
			if (scope?.kind === "node_run") {
				query.set("node_run_id", scope.nodeRunId);
				if (scope.graphNodeId) query.set("graph_node_id", scope.graphNodeId);
			}
			const suffix = query.size > 0 ? `?${query}` : "";
			return read(
				`/sessions/${enc(sessionId)}/conversations/${enc(conversationId)}${suffix}`,
			);
		},
		message: (sessionId, messageId, options) =>
			read(
				`/sessions/${enc(sessionId)}/messages/${enc(messageId)}${detailCoordinateQuerySuffix(options)}`,
				options,
			),
		command: (sessionId, commandId, options) =>
			read(
				`/sessions/${enc(sessionId)}/commands/${enc(commandId)}${detailCoordinateQuerySuffix(options)}`,
				options,
			),
		artifact: (sessionId, artifactId, options) =>
			read(
				`/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}${detailCoordinateQuerySuffix(options)}`,
				options,
			),
		graphVersion: (sessionId, graphVersionId) =>
			read(
				`/sessions/${enc(sessionId)}/graph-versions/${enc(graphVersionId)}`,
			),
		graphPreview: (sessionId, graphPreviewId) =>
			read(
				`/sessions/${enc(sessionId)}/graph-previews/${enc(graphPreviewId)}`,
			),
		graphVariable: (sessionId, graphId, variableName, flowRunId) => {
			const query = new URLSearchParams();
			if (flowRunId) query.set("flow_run_id", flowRunId);
			const suffix = query.size > 0 ? `?${query}` : "";
			return read(
				`/sessions/${enc(sessionId)}/graphs/${enc(graphId)}/variables/${enc(variableName)}${suffix}`,
			);
		},
		typeScriptSource: (sessionId, coordinate, graphNodeId) =>
			coordinate.kind === "graph_preview"
				? read(
						`/sessions/${enc(sessionId)}/graph-previews/${enc(coordinate.graphPreviewId)}/nodes/${enc(graphNodeId)}/source`,
					)
				: read(
						`/sessions/${enc(sessionId)}/graph-versions/${enc(coordinate.graphVersionId)}/nodes/${enc(graphNodeId)}/source`,
					),
		flowRun: (sessionId, flowRunId) =>
			read(`/sessions/${enc(sessionId)}/flow-runs/${enc(flowRunId)}`),
		flowRunSummary: (sessionId, flowRunId) =>
			read(`/sessions/${enc(sessionId)}/flow-runs/${enc(flowRunId)}/summary`),
		operation: (sessionId, operationId, options) =>
			read(`/sessions/${enc(sessionId)}/operations/${enc(operationId)}${detailCoordinateQuerySuffix(options)}`, {
				...options,
				timeoutMs: options?.timeoutMs ?? timeoutMs ?? OPERATION_READ_TIMEOUT_MS,
				throwOnHttpError: true,
			}),
		currentFileRead: (sessionId: string, operationId: string, offset: number) =>
			read<OperationDetailReadDTO>(`/sessions/${enc(sessionId)}/operations/${enc(operationId)}?current_file_offset=${offset}`, { throwOnHttpError: true }),
		shellOutput: (sessionId, operationId) =>
			read(
				`/sessions/${enc(sessionId)}/operations/${enc(operationId)}/shell-output`,
			),
		processes: (sessionId, page) => {
			const query = new URLSearchParams();
			if (page?.limit !== undefined) query.set("limit", String(page.limit));
			if (page?.before !== undefined) query.set("before", page.before);
			return read(`/sessions/${enc(sessionId)}/processes${query.size > 0 ? `?${query}` : ""}`);
		},
		teammates: (sessionId) => read(`/sessions/${enc(sessionId)}/teammates`),
		teammate: (sessionId, teammateId) =>
			read(`/sessions/${enc(sessionId)}/teammates/${enc(teammateId)}`),
	};
}

export type ReadRouteBody = { status?: string };

export class ReadRouteNetworkError extends Error {
	readonly code: "network" | "timeout" | "aborted" | "http" | "invalid_json";
	readonly httpStatus?: number;
	readonly retryAt?: number;

	constructor(
		message: string,
		code: ReadRouteNetworkError["code"] = "network",
		metadata: { httpStatus?: number; retryAt?: number } = {},
	) {
		super(message);
		this.name = "ReadRouteNetworkError";
		this.code = code;
		this.httpStatus = metadata.httpStatus;
		this.retryAt = metadata.retryAt;
	}
}

type ReadRequestOptions = {
	signal?: AbortSignal;
	timeoutMs?: number;
	throwOnHttpError?: boolean;
};

type DetailReadOptions = ReadRequestOptions & DetailReadCoordinate;

export const OPERATION_READ_TIMEOUT_MS = 30_000;
// An unresponsive page read must release the query before later live updates queue behind it.
export const DEFAULT_READ_TIMEOUT_MS = 30_000;
export const RETRY_READ_TIMEOUT_MS = 60_000;
export const DEFAULT_MUTATION_TIMEOUT_MS = 60_000;

export async function readJson<T>(
	path: string,
	options: ReadRequestOptions = {},
): Promise<T> {
	const controller = new AbortController();
	let deadlineReached = false;
	const abortFromCaller = () => controller.abort(options.signal?.reason);
	if (options.signal?.aborted) abortFromCaller();
	else
		options.signal?.addEventListener("abort", abortFromCaller, { once: true });
	const timeout =
		(options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS) > 0
			? setTimeout(() => {
					deadlineReached = true;
					controller.abort();
				}, options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS)
			: undefined;
	let response: Response;
	let text: string;
	try {
		response = await fetch(path, {
			method: "GET",
			headers: { accept: "application/json" },
			signal: controller.signal,
		});
		text = await response.text();
	} catch (error) {
		if (deadlineReached) {
			throw new ReadRouteNetworkError(
				"Details did not respond before the read deadline.",
				"timeout",
			);
		}
		if (options.signal?.aborted || controller.signal.aborted) {
			throw new ReadRouteNetworkError("Details read was cancelled.", "aborted");
		}
		throw new ReadRouteNetworkError(serverNetworkErrorMessage(error));
	} finally {
		if (timeout) clearTimeout(timeout);
		options.signal?.removeEventListener("abort", abortFromCaller);
	}
	if (response.status === 401 && typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent("nimblings:auth-required"));
	}
	const transientHttpFailure =
		response.status === 408 || response.status === 429 || response.status >= 500;
	const retryAfter = response.headers.get("retry-after");
	const retryAt = retryAfter === null ? undefined : /^\d+(\.\d+)?$/u.test(retryAfter.trim())
		? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
	const httpError = () => new ReadRouteNetworkError(`Details read failed (${response.status}).`, "http", {
		httpStatus: response.status,
		...(retryAt !== undefined && Number.isFinite(retryAt) ? { retryAt } : {}),
	});
	if ((options.throwOnHttpError || transientHttpFailure) && !response.ok) throw httpError();
	if (text.length === 0) return { status: "unavailable" } as T;
	try {
		return JSON.parse(text) as T;
	} catch (error) {
		if (error instanceof ReadRouteNetworkError) throw error;
		throw new ReadRouteNetworkError(
			error instanceof Error
				? error.message
				: "Read route returned invalid JSON.",
			"invalid_json",
		);
	}
}

/** Read an AppServer supplied same-origin content URL, keeping binary/text routes out of JSON DTO parsing. */
export async function readContentText(path: string, signal?: AbortSignal, timeoutMs = DEFAULT_READ_TIMEOUT_MS): Promise<string> {
	if (!path.startsWith("/sessions/") || path.startsWith("//"))
		throw new ReadRouteNetworkError("Invalid content path.");
	const controller = new AbortController();
	const abort = () => controller.abort(signal?.reason);
	if (signal?.aborted) abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(path, { method: "GET", headers: { accept: "text/plain" }, signal: controller.signal });
		if (!response.ok) throw new ReadRouteNetworkError(`Content read failed (${response.status}).`, "http", { httpStatus: response.status });
		return await response.text();
	} catch (error) {
		if (error instanceof ReadRouteNetworkError) throw error;
		throw new ReadRouteNetworkError(signal?.aborted ? "Content read was cancelled." : controller.signal.aborted
			? "Content did not respond before the read deadline." : serverNetworkErrorMessage(error));
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}
}

function enc(value: string): string {
	return encodeURIComponent(value);
}
