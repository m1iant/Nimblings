import type { CommandResultDTO, JsonValue } from "../../core";
import type { TeammateDefaultAbilityRequest, TeammateDefinition } from "../../config";
import {
	CommandRequestRejectedError,
	CommandRouteError,
	serverNetworkErrorMessage,
} from "./commandErrors";
import {
	admitProductCommandRequest,
	type ProductCommandRequestedBy,
	type ProductCommandRequestInput,
	type ProductCommandRouteIdentity,
	snapshotProductCommandOwnData,
} from "./productCommandRequestContracts";

export type CommandRequestedBy = ProductCommandRequestedBy;

export type CommandClient = {
	cancelReminderAsUser(input: { sessionId: string; reminderId: string; conversationId: string; clientCommandId?: string }): Promise<CommandResultDTO>;
	abandonInterruptedTurn(input: { sessionId: string; conversationId: string; turnId: string; expectedRetryableEventSeq: number; requestedBy: CommandRequestedBy; clientCommandId?: string }): Promise<CommandResultDTO>;
	controlCaptainTurn(input: {
		sessionId: string;
		conversationId: string;
		turnId: string;
		action: "pause" | "continue" | "resume";
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	/** Resume of a Teammate's interrupted direct chat Turn: the Teammate's own route, not Captain's. */
	resumeAgentTurn(input: {
		sessionId: string;
		conversationId: string;
		turnId: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	confirmGraphPreview(input: {
		sessionId: string;
		graphId: string;
		previewId: string;
		previewHash: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	restoreGraphPreview(input: {
		sessionId: string;
		graphId: string;
		basePreviewId: string;
		basePreviewHash: string;
		sourcePreviewId: string;
		sourcePreviewHash: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	updateAINode(input: {
		sessionId: string;
		graphId: string;
		baseSnapshotId: string;
		graphNodeId: string;
		/** Left out keeps the task; a value replaces it. */
		initialPrompt?: string;
		/** Left out keeps the Teammate; null unbinds it. */
		teammateId?: string | null;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	runGraphVersion(input: {
		sessionId: string;
		graphId: string;
		graphVersionId: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	runGraph(input: {
		sessionId: string;
		graphId: string;
		conversationId: string;
		requestedBy?: CommandRequestedBy;
		/** An attempt of an ended Run of this Graph to continue from instead of starting over. */
		continueFromNodeRunId?: string;
		initialVariables?: Record<string, JsonValue>;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	pauseFlowRun(input: FlowRunCommandInput): Promise<CommandResultDTO>;
	resumeFlowRun(input: FlowRunCommandInput): Promise<CommandResultDTO>;
	cancelFlowRun(input: FlowRunCommandInput): Promise<CommandResultDTO>;
	restartRecovery(input: RecoveryCommandInput): Promise<CommandResultDTO>;
	cancelRecovery(input: RecoveryCommandInput): Promise<CommandResultDTO>;
	/** Restart a failed or interrupted Flow as a fresh FlowRun of the same Graph revision. */
	restartFlowRun(input: FlowRunRestartCommandInput): Promise<CommandResultDTO>;
	/** Interrupt what a Conversation is doing now without ending it (an AINode Turn pauses its node and Flow). */
	interruptConversation(input: ConversationInterruptCommandInput): Promise<CommandResultDTO>;
	createTeammate(
		input: TeammateCreateCommandInput,
	): Promise<CommandResultDTO>;
	updateTeammate(
		input: TeammateUpdateCommandInput,
	): Promise<CommandResultDTO>;
	deleteTeammate(input: {
		sessionId: string;
		teammateId: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	refreshTeammate(input: {
		sessionId: string;
		mode?: "read_only_diagnostics";
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	stopShellProcess(input: {
		sessionId: string;
		operationId: string;
		signal?: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	/** Records that the user checked an unknown or stop_failed process is gone. Sends no signal. */
	confirmShellProcessEnded(input: {
		sessionId: string;
		operationId: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	/** Moves a running foreground shell.exec or graph.run call of Captain to the background (the button on its row). */
	moveToolCallToBackground(input: {
		sessionId: string;
		operationId: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
	/** Stops a background Nimbling (a background spawn) a Teammate or Captain started; the owner still gets its notice. */
	stopBackgroundAgent(input: {
		sessionId: string;
		agentSpawnId: string;
		requestedBy?: CommandRequestedBy;
		clientCommandId?: string;
	}): Promise<CommandResultDTO>;
};

export type FlowRunCommandInput = {
	sessionId: string;
	flowRunId: string;
	requestedBy?: CommandRequestedBy;
	clientCommandId?: string;
};

export type RecoveryCommandInput = FlowRunCommandInput & {
	recoveryId: string;
};

export type FlowRunRestartCommandInput = FlowRunCommandInput & {
	initialVariables?: Record<string, JsonValue>;
};

export type ConversationInterruptCommandInput = {
	sessionId: string;
	conversationId: string;
	expectedTurnId?: string;
	requestedBy?: CommandRequestedBy;
	clientCommandId?: string;
};

export type TeammateCreateCommandInput = {
	sessionId: string;
	teammateId?: string;
	name: string;
	description: string;
	prompt: string;
	requestedBy?: CommandRequestedBy;
	model?: "inherit" | string;
	reasoningEffort?: TeammateDefinition["reasoningEffort"];
	maxTurns?: number;
	tags?: string[];
	ui?: TeammateDefinition["ui"];
	defaultAbilityRequest?: TeammateDefaultAbilityRequest;
	clientCommandId?: string;
};

export type TeammateUpdateCommandInput = {
	sessionId: string;
	teammateId: string;
	requestedBy?: CommandRequestedBy;
	name?: string;
	description?: string;
	prompt?: string;
	model?: "inherit" | string;
	reasoningEffort?: TeammateDefinition["reasoningEffort"];
	maxTurns?: number | null;
	tags?: string[];
	ui?: TeammateDefinition["ui"];
	/** null removes the authored default ability request. */
	defaultAbilityRequest?: TeammateDefaultAbilityRequest | null;
	clientCommandId?: string;
};

export const commandClient: CommandClient = {
	cancelReminderAsUser: input => postCommand(`/sessions/${enc(input.sessionId)}/reminders/${enc(input.reminderId)}/cancel`, { expected_conversation_id: input.conversationId }, input.clientCommandId),
	abandonInterruptedTurn: input => postCommand(`/sessions/${enc(input.sessionId)}/conversations/${enc(input.conversationId)}/turns/${enc(input.turnId)}/abandon`, {
		expected_retryable_event_seq: input.expectedRetryableEventSeq, requested_by: requestedBy(input.requestedBy),
	}, input.clientCommandId),
	controlCaptainTurn: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/captain-turns/${enc(input.turnId)}/${input.action}`,
			{
				conversation_id: input.conversationId,
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
	resumeAgentTurn: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/agent-turns/${enc(input.turnId)}/resume`,
			{
				conversation_id: input.conversationId,
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
	confirmGraphPreview: (input) =>
		postPublicProductCommand(input, (snapshot) => ({
			input: {
				kind: "graph.preview.confirm",
				graph_id: snapshot.graphId,
				preview_id: snapshot.previewId,
				preview_hash: snapshot.previewHash,
				requested_by: requestedBy(snapshot.requestedBy),
			},
			route: {
				kind: "graph.preview.confirm",
				session_id: snapshot.sessionId,
			},
			clientCommandId: snapshot.clientCommandId,
		})),
	restoreGraphPreview: (input) =>
		postPublicProductCommand(input, (snapshot) => ({
			input: {
				kind: "graph.preview.restore",
				graph_id: snapshot.graphId,
				base_preview_id: snapshot.basePreviewId,
				base_preview_hash: snapshot.basePreviewHash,
				source_preview_id: snapshot.sourcePreviewId,
				source_preview_hash: snapshot.sourcePreviewHash,
				requested_by: requestedBy(snapshot.requestedBy),
			},
			route: {
				kind: "graph.preview.restore",
				session_id: snapshot.sessionId,
			},
			clientCommandId: snapshot.clientCommandId,
		})),
	updateAINode: (input) =>
		postPublicProductCommand(input, (snapshot) => ({
			input: {
				kind: "graph.ai_node.update",
				graph_id: snapshot.graphId,
				base_snapshot_id: snapshot.baseSnapshotId,
				graph_node_id: snapshot.graphNodeId,
				...(snapshot.initialPrompt !== undefined ? { initial_prompt: snapshot.initialPrompt } : {}),
				...(snapshot.teammateId !== undefined ? { teammate_id: snapshot.teammateId } : {}),
				requested_by: requestedBy(snapshot.requestedBy),
			},
			route: {
				kind: "graph.ai_node.update",
				session_id: snapshot.sessionId,
			},
			clientCommandId: snapshot.clientCommandId,
		})),
	runGraphVersion: (input) =>
		postPublicProductCommand(input, (snapshot) => ({
			input: {
				kind: "graph.run.start",
				graph_id: snapshot.graphId,
				requested_by: requestedBy(snapshot.requestedBy),
			},
			route: {
				kind: "graph.run.start",
				session_id: snapshot.sessionId,
				graph_version_id: snapshot.graphVersionId,
			},
			clientCommandId: snapshot.clientCommandId,
		})),
	runGraph: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/graph/runs`,
			{
				graph_id: input.graphId,
				conversation_id: input.conversationId,
				requested_by: requestedBy(input.requestedBy),
				...(input.continueFromNodeRunId ? { continue_from_node_run_id: input.continueFromNodeRunId } : {}),
				...(input.initialVariables ? { initial_variables: input.initialVariables } : {}),
			},
			input.clientCommandId,
		),
	pauseFlowRun: (input) =>
		postPublicProductCommand(input, (snapshot) => ({
			input: {
				kind: "flow.pause",
				requested_by: requestedBy(snapshot.requestedBy),
			},
			route: {
				kind: "flow.pause",
				session_id: snapshot.sessionId,
				flow_run_id: snapshot.flowRunId,
			},
			clientCommandId: snapshot.clientCommandId,
		})),
	resumeFlowRun: (input) =>
		postPublicProductCommand(input, (snapshot) => ({
			input: {
				kind: "flow.resume",
				requested_by: requestedBy(snapshot.requestedBy),
			},
			route: {
				kind: "flow.resume",
				session_id: snapshot.sessionId,
				flow_run_id: snapshot.flowRunId,
			},
			clientCommandId: snapshot.clientCommandId,
		})),
	cancelFlowRun: (input) =>
		postPublicProductCommand(input, (snapshot) => ({
			input: {
				kind: "flow.cancel",
				requested_by: requestedBy(snapshot.requestedBy),
			},
			route: {
				kind: "flow.cancel",
				session_id: snapshot.sessionId,
				flow_run_id: snapshot.flowRunId,
			},
			clientCommandId: snapshot.clientCommandId,
		})),
	restartRecovery: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/recoveries/restart`,
			{
				flow_run_id: input.flowRunId,
				recovery_id: input.recoveryId,
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
	restartFlowRun: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/flow-runs/${enc(input.flowRunId)}/restart`,
			{
				requested_by: requestedBy(input.requestedBy),
				initial_variables: input.initialVariables,
			},
			input.clientCommandId,
		),
	interruptConversation: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/conversations/${enc(input.conversationId)}/pause`,
			{
				requested_by: requestedBy(input.requestedBy),
				expected_turn_id: input.expectedTurnId,
			},
			input.clientCommandId,
		),
	cancelRecovery: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/recoveries/cancel`,
			{
				flow_run_id: input.flowRunId,
				recovery_id: input.recoveryId,
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
	createTeammate: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/teammates`,
			{
				id: input.teammateId,
				name: input.name,
				description: input.description,
				prompt: input.prompt,
				model: input.model,
				reasoning_effort: input.reasoningEffort,
				max_turns: input.maxTurns,
				tags: input.tags,
				ui: input.ui,
				default_ability_request: input.defaultAbilityRequest,
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
	updateTeammate: (input) =>
		sendCommand(
			"PATCH",
			`/sessions/${enc(input.sessionId)}/teammates/${enc(input.teammateId)}`,
			{
				name: input.name,
				description: input.description,
				prompt: input.prompt,
				model: input.model,
				reasoning_effort: input.reasoningEffort,
				max_turns: input.maxTurns,
				tags: input.tags,
				ui: input.ui,
				default_ability_request: input.defaultAbilityRequest,
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
	deleteTeammate: (input) =>
		sendCommand(
			"DELETE",
			`/sessions/${enc(input.sessionId)}/teammates/${enc(input.teammateId)}`,
			{ requested_by: requestedBy(input.requestedBy) },
			input.clientCommandId,
		),
	refreshTeammate: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/teammates/refresh`,
			{
				mode: input.mode ?? "read_only_diagnostics",
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
	confirmShellProcessEnded: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/operations/${enc(input.operationId)}/shell-process/confirm-ended`,
			{ requested_by: requestedBy(input.requestedBy) },
			input.clientCommandId,
		),
	moveToolCallToBackground: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/operations/${enc(input.operationId)}/move-to-background`,
			{ requested_by: requestedBy(input.requestedBy) },
			input.clientCommandId,
		),
	stopBackgroundAgent: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/agent-spawns/${enc(input.agentSpawnId)}/stop`,
			{ requested_by: requestedBy(input.requestedBy) },
			input.clientCommandId,
		),
	stopShellProcess: (input) =>
		postCommand(
			`/sessions/${enc(input.sessionId)}/operations/${enc(input.operationId)}/shell-process/stop`,
			{
				signal: input.signal,
				requested_by: requestedBy(input.requestedBy),
			},
			input.clientCommandId,
		),
};

type PublicProductCommand = Readonly<{
	input: ProductCommandRequestInput;
	route: ProductCommandRouteIdentity;
	clientCommandId?: string;
}>;

function postPublicProductCommand<TInput extends object>(
	input: TInput,
	build: (snapshot: TInput) => PublicProductCommand | undefined,
	snapshotInput: (value: TInput) => TInput | undefined =
		snapshotProductCommandOwnData,
): Promise<CommandResultDTO> {
	const snapshot = snapshotInput(input);
	if (
		snapshot === undefined ||
		snapshot === null ||
		typeof snapshot !== "object" ||
		Array.isArray(snapshot)
	) {
		return rejectProductCommandInput();
	}
	const command = build(snapshot);
	if (!command) return rejectProductCommandInput();
	return postProductCommand(
		command.input,
		command.route,
		command.clientCommandId,
	);
}

function postProductCommand(
	input: ProductCommandRequestInput,
	route: ProductCommandRouteIdentity,
	clientCommandId = createClientCommandId(),
): Promise<CommandResultDTO> {
	const request = admitProductCommandRequest(input, clientCommandId, route);
	if (!request) return rejectProductCommandInput();
	return sendCommandEnvelope(request.method, request.path, request.body);
}

function rejectProductCommandInput(): Promise<CommandResultDTO> {
	return Promise.reject(
		new CommandRouteError("Command request failed product admission."),
	);
}

function postCommand(
	path: string,
	payload: Record<string, unknown>,
	clientCommandId?: string,
): Promise<CommandResultDTO> {
	return sendCommand("POST", path, payload, clientCommandId);
}

async function sendCommand(
	method: "POST" | "PATCH" | "DELETE",
	path: string,
	payload: Record<string, unknown>,
	clientCommandId = createClientCommandId(),
): Promise<CommandResultDTO> {
	return sendCommandEnvelope(method, path, {
		client_command_id: clientCommandId,
		payload: dropUndefined(payload),
	});
}

async function sendCommandEnvelope(
	method: "POST" | "PATCH" | "DELETE",
	path: string,
	envelope: Readonly<{
		client_command_id: string;
		payload: Readonly<Record<string, unknown>>;
	}>,
): Promise<CommandResultDTO> {
	let response: Response;
	try {
		response = await fetch(path, {
			method,
			headers: {
				accept: "application/json",
				"content-type": "application/json",
			},
			body: JSON.stringify(envelope),
		});
	} catch (error) {
		throw new CommandRouteError(serverNetworkErrorMessage(error));
	}

	const body = await readCommandResponseBody(response);
	if (!response.ok) {
		throw new CommandRouteError(commandBodyMessage(body, response.status), {
			statusCode: response.status,
			body,
		});
	}
	if (!isCommandResultDTO(body)) {
		throw new CommandRouteError(
			"Command route returned an unexpected response.",
			{
				statusCode: response.status,
				body,
			},
		);
	}
	if (body.status === "failed" || body.status === "command_conflict") {
		throw new CommandRequestRejectedError(body);
	}
	return body;
}

async function readCommandResponseBody(response: Response): Promise<unknown> {
	const text = await response.text();
	if (text.length === 0) return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new CommandRouteError("Command route returned invalid JSON.", {
			statusCode: response.status,
		});
	}
}

function commandBodyMessage(body: unknown, statusCode: number): string {
	if (body && typeof body === "object" && "message" in body) {
		const message = (body as { message?: unknown }).message;
		if (typeof message === "string" && message.length > 0) return message;
	}
	return `Command failed with HTTP ${statusCode}.`;
}

function requestedBy(
	value: CommandRequestedBy | undefined,
): CommandRequestedBy {
	return value ?? { actor_id: "actor_captain" };
}

export function createClientCommandId(): string {
	const crypto = globalThis.crypto;
	if (!crypto?.randomUUID) {
		throw new Error("Web Crypto randomUUID is required for Command identity.");
	}
	return `client_command_web_${crypto.randomUUID()}`;
}

function isCommandResultDTO(value: unknown): value is CommandResultDTO {
	if (!value || typeof value !== "object") return false;
	const status = (value as { status?: unknown }).status;
	return (
		status === "accepted" ||
		status === "completed" ||
		status === "failed" ||
		status === "command_conflict" ||
		status === "already_applied"
	);
}

function dropUndefined(
	input: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(input).filter(([, value]) => value !== undefined),
	);
}

function enc(value: string): string {
	return encodeURIComponent(value);
}
