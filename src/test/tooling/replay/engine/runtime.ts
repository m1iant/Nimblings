import { resolvePreviewRequester as requestedByForPreview, resolveFlowRestart, resolvePreviewRunPair, resolveAINodeQueueRequester } from "./batch2ActionResolution";
import { buildInputAnswerRequest, buildAINodeQueueRequest, buildPreviewConfirmRequest, buildPairedRunRequest, buildFlowCancelRequest, buildRestartRequest } from "./batch2ActionRequest";
import { createReplayRequestRecorder } from "./replayRequestExport";
import { readPublishedGraphPreviewVersion } from "./publishedPreview";
import { readAuthoringActionWait } from "./authoringWork";
import { writeRuntimeReferenceSources } from "./runtimeReferenceMap";
import { loadAuthorCheckpoint, saveAuthorCheckpoint } from "./authorCheckpoint";
import { checkpointTakeoverClaims, freezeAuthorCheckpointTakeovers, reattachAuthorCheckpointTakeovers } from "./authorCheckpointTakeover";
import type { AuthorCheckpointTakeover } from "./authorCheckpointState";
import type { ModelCallPersistenceDecorator } from "../../../../model/call/callPersistence";
import { createReplayModelFenceDiagnostics } from "./modelFenceDiagnostics";
import { DurableModelCallIntentionalYieldError } from "../../../../model/intentionalYield";
import { AuthorCheckpointBoundary, AuthorCheckpointError, assertAuthorCheckpointQuiet, assertAuthorCheckpointLedgerQuiet, checkpointProgress, type AuthorCheckpointOption, type AuthorCheckpointActionState, type AuthorCheckpointState } from "./authorCheckpointState";
import { captureTriggerSourceCheckpointState, restoreTriggerSourceCheckpointState } from "./triggerSourceCompat";
import { startProductHost, hardKillProductHost, productHostIdentity, type ProductHost } from "./productHost";
import { executeExtendedAction } from "./extendedActions";
import { buildCaptainPromptRequest, buildFlowRunRequest, buildFlowControlRequest } from "./batch1ActionRequest";
import { observeReplayCheckpointResources, signalReplayOwnedProcess } from "./replayResourceRuntimeBinding";
import { createTriggerSourceCommandObserver, handleInsertedCaptainTurn, triggerSourceCompatibilityEnabled, isCaptainQueueAction } from "./triggerSourceCompat";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync, rmSync, renameSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, relative } from "node:path";
import { clearAuthoringModelRequest, writeAuthoringModelRequest } from "./authoringModelRequest";

import {
	type StartedNimblingsServer,
	startNimblingsServer,
} from "../../../../server";
import {
	closeSessionDb,
	createSessionDbHandle,
	getArtifactTextSync,
	readCommandByIdSync,
	readToolInvocationSync,
	type SessionDbHandle,
} from "../../../../storage";
import type {
	WebUIAction,
	WebUIReferenceHandle,
} from "../webuiActionSchema";
import {
	assertActionDeadline,
	PUBLIC_READ_POLL_INTERVAL_MS,
	type ActionDeadline,
	type ActionTimeoutContext,
	type WaitEvidence,
	WaitObservationError,
	normalizedAINode,
	captureWaitObservation,
	claimActionTimeoutCapture,
	claimActionWaitInterruption,
	createActionDeadline,
	normalizedInputAnswer,
	readPendingInputReference,
	runWithinActionDeadline,
	waitForObservation,
} from "./waitObserver";
import { waitForCaptainCommand, type CaptainCommandTerminal } from "./captainCommand";
import {
	type CausalValidationReport,
	type RecoveryReopenEvidence,
	authoringWaitingIsSoleIncompleteness,
	captureRecoveryReopenEvidence,
	validateReplayCausality,
	writeCausalLinks,
} from "./causalValidator";
import {
	readAuthenticatedModelCallCoordinateCandidates,
	readAuthenticatedTurnCoordinateCandidates,
} from "./modelCallCoordinateSourceAuthority";
import {
	type AuthoringTimeoutMissingCallBoundary,
	exportReplayLedger,
	initializeReplayLedger,
	openReplayLedger,
	type ReplayLedger,
} from "./replayLedger";
import {
	type ReplayAuthoringWaitRegistry,
	createReplayModelProviderAdapter,
	createReplayPersistenceDecorator,
} from "./replayModelProvider";
import { resolveScenarioGraphBinding } from "./modelCallChannelResolver";
import {
	attestReplayResourceRuntimeQuiescence,
	claimReplayResourceExecutionAuthority,
	claimReplayResourceRuntimeQuiescenceAttestation,
	type ReplayResourceExecutionCapability,
	type ReplayResourceRuntimeBinding,
	type ReplayResourceRuntimeQuiescenceAttestation,
} from "./replayResourceRuntimeBinding";
import { resolveReplayPathWithin } from "./safety";
import { isChannelConversationReference, isChannelTurnReference, isReplayAsyncWait } from "./scenarioAsyncContracts";
import { executeConversationAction } from "./conversationActions";
import { readAsyncObservation } from "./asyncObserver";
import { resolveScenarioChannelOwner, resolveScenarioChannelTurn } from "./modelCallChannelResolver";
import { ModelCallChannelResolverError } from "./modelCallChannelResolver";
import type { ConversationTurnPageDTO } from "../../../../server/conversations/conversationTurnContracts";
import type { ScenarioConversationOwner } from "./teammateDirectChannel";
import type { RuntimeObserver } from "./waitObserver";
import {
	type AuthoringWaitingResponse,
	isAuthenticAuthoringWaitingResponse,
	type LoadedScenarioInput,
} from "./scenarioInput";

const INTERNAL_MODEL_ID = "normalized-replay";
const CAPTAIN_ACTOR_ID = "actor_captain";
const CAPTAIN_CONVERSATION_ID = "conversation_captain";
const AUTHORING_TIMEOUT_CAPTURE_GRACE_MS = 5_000;
const MISSING_ROUTE_TERMINAL_MESSAGE =
	"Terminal finalization requires the exact previously matched ModelCall route.";

export type AppServerRequest = Readonly<{
	presentation_ref?: Readonly<{ flow_run_id: string; node_run_id: string }>;
	page_action_plan?: import("./batch2ActionResolution").Batch2PagePlan;
	method: "GET" | "POST";
	path: string;
	body?: unknown;
	signal?: AbortSignal;
	expected_rejection_code?: string;
}>;

export type ScenarioGraphState = Readonly<{
	binding_id: string;
	graph_id: string;
	graph_preview_id: string | null;
	graph_version_id: string | null;
	flow_run_id: string | null;
}>;

type MutableScenarioGraphState = {
	binding_id: string;
	graph_id: string;
	graph_preview_id?: string;
	graph_version_id?: string;
	flow_run_id?: string;
};

export type ScenarioActionResult = Readonly<{
	status: "completed";
	executed_action_ids: readonly string[];
	session_id: string | null;
	graphs: readonly ScenarioGraphState[];
	observation_evidence: readonly WaitEvidence[];
}>;

export class ScenarioActionError extends Error {
	readonly code:
		| "APP_SERVER_ACTION_FAILED"
		| "ACTION_REFERENCE_UNRESOLVED"
		| "ACTION_WAIT_TIMEOUT"
		| "ACTION_WAIT_UNSATISFIED"
		| "VISUAL_ACTION_HOST_REQUIRED";
	readonly productError?: Readonly<{ code?: string; message?: string }>;
	readonly actionIdentity?: FailedCaptainActionIdentity;

	constructor(
		code: ScenarioActionError["code"],
		message: string,
		productError?: Readonly<{ code?: string; message?: string }>,
		actionIdentity?: FailedCaptainActionIdentity,
	) {
		super(message);
		this.name = "NormalizedScenarioActionError";
		this.code = code;
		this.productError = productError;
		this.actionIdentity = actionIdentity;
	}
}

type FailedCaptainActionIdentity = Readonly<{
	client_command_id?: string;
	action_id: string;
	action_kind: string;
	session_id: string;
	requested_by: Readonly<{
		actor_id: string;
		conversation_id: string;
		turn_id: string;
	}>;
	coordinate: Readonly<{
		channel_id: string;
		turn_ordinal: number;
		call_ordinal: number;
	}>;
}>;

export async function executeRestartLifecycle(
	input: Readonly<{
		control_id: string;
		wait_for: WebUIAction["wait_for"];
		timeout_ms: number;
		state: ScenarioActionResult;
		request(request: AppServerRequest): Promise<unknown>;
		close_and_reopen(): Promise<void>;
		deadline?: ActionDeadline;
	}>,
): Promise<WaitEvidence> {
	const deadline =
		input.deadline ??
		createActionDeadline({
			action_id: `lifecycle:${input.control_id}`,
			timeout_ms: input.timeout_ms,
		});
	const baseline =
		input.wait_for.kind === "read_model.changed"
			? await captureWaitObservation({
					wait_for: input.wait_for,
					state: input.state,
					request: input.request,
					deadline,
				})
			: undefined;
	await runWithinActionDeadline(deadline, input.close_and_reopen);
	return waitForObservation({
		action_id: `lifecycle:${input.control_id}`,
		wait_for: input.wait_for,
		timeout_ms: input.timeout_ms,
		state: input.state,
		request: input.request,
		baseline,
		deadline,
	});
}

export async function closeReplayProductServerForRestart(
	server: ProductHost,
): Promise<void> {
	const lifecycle = server.replayLifecycle;
	if (!lifecycle) {
		throw new Error(
			"Normalized restart requires the product host's Replay-only unclean restart capability.",
		);
	}
	await lifecycle.closeUncleanForRestart();
}

export type ReplayFrozenSession = Readonly<{
	product_db: SessionDbHandle;
	source_path: string;
	session_id: string;
	close(): Promise<void>;
}>;

export async function reopenSelectedSessionForFrozenExport(
	input: Readonly<{
		workspace_root: string;
		source_path: string;
		session_id: string;
	}>,
	dependencies: Readonly<{
		open_readonly_session_db(
			input: Readonly<{
				workspace_root: string;
				source_path: string;
				session_id: string;
			}>,
		): Promise<
			Readonly<{ db: SessionDbHandle; session: SessionDbHandle["session"] }>
		>;
		close_session_db: typeof closeSessionDb;
	}> = {
		open_readonly_session_db: openReadonlySessionDb,
		close_session_db: closeSessionDb,
	},
): Promise<ReplayFrozenSession> {
	const reopened = await dependencies.open_readonly_session_db({
		session_id: input.session_id,
		workspace_root: input.workspace_root,
		source_path: input.source_path,
	});
	if (reopened.session.db_path !== input.source_path) {
		await dependencies.close_session_db(reopened.db);
		throw new Error(
			"Normalized Replay reopened a different Session DB for frozen validation.",
		);
	}
	let closed = false;
	return Object.freeze({
		product_db: reopened.db,
		source_path: input.source_path,
		session_id: input.session_id,
		async close() {
			if (closed) return;
			closed = true;
			await dependencies.close_session_db(reopened.db);
		},
	});
}

async function openReadonlySessionDb(
	input: Readonly<{
		workspace_root: string;
		source_path: string;
		session_id: string;
	}>,
): Promise<
	Readonly<{
		db: SessionDbHandle;
		session: SessionDbHandle["session"];
	}>
> {
	const sqlite = new Database(input.source_path, {
		readonly: true,
		strict: true,
	});
	try {
		sqlite.exec(
			"PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA busy_timeout = 5000",
		);
		const session = Object.freeze({
			session_id: input.session_id,
			project_root: input.workspace_root,
			db_path: input.source_path,
		});
		return Object.freeze({
			db: createSessionDbHandle(
				sqlite as unknown as SessionDbHandle["sqlite"],
				session,
			),
			session,
		});
	} catch (error) {
		sqlite.close(true);
		throw error;
	}
}

export async function finalizeReplayAttemptArtifacts(
	input: Readonly<{
		server?: Pick<StartedNimblingsServer, "close">;
		binding: ReplayResourceRuntimeBinding;
		frozen_validation_session?: ReplayFrozenSession;
		snapshot_source?: string;
		snapshot_session_id?: string;
		artifact_directory: string;
		ledger?: Pick<ReplayLedger, "close">;
		quiescence_proven: boolean;
	}>,
	dependencies: Readonly<{
		attest_runtime_quiescence(binding: ReplayResourceRuntimeBinding): void;
		export_product_db_snapshot: typeof exportProductDbSnapshot;
	}> = {
		attest_runtime_quiescence: attestReplayResourceRuntimeQuiescence,
		export_product_db_snapshot: exportProductDbSnapshot,
	},
): Promise<void> {
	let cleanupError: unknown;
	let quiescenceProven = input.quiescence_proven;
	if (input.server) {
		try {
			await input.server.close();
			dependencies.attest_runtime_quiescence(input.binding);
			quiescenceProven = true;
		} catch (error) {
			cleanupError = error;
			quiescenceProven = false;
		}
	}
	if (input.frozen_validation_session) {
		try {
			await input.frozen_validation_session.close();
		} catch (error) {
			cleanupError ??= error;
		}
	}
	if (
		quiescenceProven &&
		input.snapshot_source &&
		input.snapshot_session_id &&
		existsSync(input.snapshot_source)
	) {
		try {
			const snapshotDirectory = join(input.artifact_directory, "product-db");
			mkdirSync(snapshotDirectory, { recursive: true });
			dependencies.export_product_db_snapshot({
				source_path: input.snapshot_source,
				destination_path: join(
					snapshotDirectory,
					`${input.snapshot_session_id}.sqlite`,
				),
			});
		} catch (error) {
			cleanupError ??= error;
		}
	}
	try {
		input.ledger?.close();
	} catch (error) {
		cleanupError ??= error;
	}
	if (cleanupError) throw cleanupError;
}

export async function executeScenarioActions(
	input: Readonly<{
		execute_extended_action?: (action: WebUIAction, request: (request: AppServerRequest) => Promise<unknown>) => Promise<Record<string, unknown>>;
		observe_runtime?: RuntimeObserver;
		resolve_conversation_channel?: (channelId: string) => ScenarioConversationOwner;
		resolve_channel_turn?: (channelId: string, turnOrdinal: number) => { turn_id: string; conversation_id: string; status: string };
		scenario_input: LoadedScenarioInput;
		request(request: AppServerRequest): Promise<unknown>;
		resolve_graph_binding(bindingId: string): string;
		/** Read this submitted Captain Turn's real successful Graph ToolResult, even before the Turn ends. */
		resolve_captain_graph_preview?: (action: WebUIAction, signal: AbortSignal) => Promise<{ result_ref?: Record<string, unknown>; settled: boolean }>;
		resolve_captain_command_terminal?: (terminal: CaptainCommandTerminal) =>
			Promise<{ result_ref?: Record<string, unknown>; failure_message?: string }> |
			{ result_ref?: Record<string, unknown>; failure_message?: string };
		on_session_selected?: (sessionId: string) => void | Promise<void>;
		execute_visual_action?: (action: WebUIAction) => Promise<void>;
		execute_action_command?: (
			input: Readonly<{
				action: WebUIAction;
				request: AppServerRequest;
				execute(request: AppServerRequest): Promise<unknown>;
				/** Observe the unmodified browser request for exact input correlation. */
				observe_dispatch?(request: AppServerRequest): void;
			}>,
		) => Promise<unknown>;
		after_action?: (
			action: WebUIAction,
			state: ScenarioActionResult,
			deadline: ActionDeadline,
		) =>
			| void
			| WaitEvidence
			| readonly WaitEvidence[]
			| Promise<
					void | WaitEvidence | readonly WaitEvidence[]
			  >;
		capture_action_timeout?: (
			context: ActionTimeoutContext,
		) => unknown;
		wait_for_action_interruption?: (
			context: ActionTimeoutContext,
			signal: AbortSignal,
		) => Promise<unknown>;
		on_captain_command_nonterminal?: (input: Readonly<{
			action: WebUIAction;
			session_id: string;
			terminal: CaptainCommandTerminal;
			client_command_id?: string;
		}>) => void | Promise<void>;
		before_action_boundary?: (
			action: WebUIAction,
			state: ScenarioActionResult,
		) => void | Promise<void>;
		after_action_boundary?: (
			action: WebUIAction,
			state: ScenarioActionResult,
		) => void | Promise<void>;
		/** Demo/test notification after a command succeeds, before its wait begins. */
		on_action_commanded?: (
			action: WebUIAction,
			state: ScenarioActionResult,
		) => void;
		on_action_executed?: (actionId: string) => void;
		checkpoint?: { restore?: AuthorCheckpointActionState; register?(read: () => AuthorCheckpointActionState): void; action_started?(actionId: string): void; boundary(state: AuthorCheckpointActionState): void | Promise<void> };
	}>,
): Promise<ScenarioActionResult> {
	const observeCommand = createTriggerSourceCommandObserver(input.scenario_input);
	let sessionId: string | undefined;
	const graphStates = new Map<string, MutableScenarioGraphState>();
	const previewHashes = new Map<string, string>();
	const previewRequesters = new Map<
		string,
		ReturnType<typeof requestedByForPreview>
	>();
	const executed: string[] = [];
	const observations: WaitEvidence[] = [];
	const pendingCaptainPreviews = new Map<string, WebUIAction>();
	const observedCaptainPreviews = new Map<string, Set<string>>();
	// Only a fresh confirmation also dispatches the page's automatic Run. Consume once.
	const pendingPairedRuns = new Map<string, string>();
	let currentActionId: string | undefined;
	let pendingCaptainCommand: AuthorCheckpointActionState["pending_captain_command"] = input.checkpoint?.restore?.pending_captain_command;
	const checkpointState = (): AuthorCheckpointActionState => ({ session_id: sessionId, graph_states: [...graphStates], preview_hashes: [...previewHashes],
		preview_requesters: [...previewRequesters], pending_paired_runs: [...pendingPairedRuns], pending_captain_previews: [...pendingCaptainPreviews.keys()], executed: [...executed], observations: [...observations],
		...(currentActionId ? { current_action_id: currentActionId } : {}), ...(pendingCaptainCommand ? { pending_captain_command: pendingCaptainCommand } : {}) });
	input.checkpoint?.register?.(checkpointState);
	const restored = input.checkpoint?.restore;
	if (restored) {
		sessionId = restored.session_id;
		for (const [key, value] of restored.graph_states) graphStates.set(key, { ...value });
		for (const [key, value] of restored.preview_hashes) previewHashes.set(key, value);
		for (const [key, value] of restored.preview_requesters) previewRequesters.set(key, { actor_id: value.actor_id, conversation_id: value.conversation_id ?? CAPTAIN_CONVERSATION_ID });
		for (const [key, value] of restored.pending_paired_runs ?? []) pendingPairedRuns.set(key, value);
		executed.push(...restored.executed); observations.push(...restored.observations);
		if (sessionId) await input.on_session_selected?.(sessionId);
	}
	const registerCaptainPreview = (action: WebUIAction, resultRef: Record<string, unknown>) => {
		if (resultRef.kind !== "graph_preview") return;
		const graphId = requiredText(resultRef.graph_id, "graph_id");
		const previewId = requiredText(resultRef.graph_preview_id, "graph_preview_id");
		const graphState = bindCaptainGraphResult({ scenarioInput: input.scenario_input, action,
			graphId, graphStates, resolveGraphBinding: input.resolve_graph_binding });
		const observed = observedCaptainPreviews.get(action.action_id) ?? new Set<string>();
		observed.add(graphState.binding_id); observedCaptainPreviews.set(action.action_id, observed);
		if (graphState.graph_id === graphId && graphState.graph_preview_id === previewId) return;
		graphState.graph_preview_id = previewId;
		graphState.graph_version_id = undefined;
		previewHashes.delete(graphState.binding_id);
		previewRequesters.delete(graphState.binding_id);
		pendingPairedRuns.delete(graphState.binding_id);
	};
	const refreshCaptainPreviews = async (deadline: ActionDeadline) => {
		if (!input.resolve_captain_graph_preview) return;
		for (const [id, captainAction] of pendingCaptainPreviews) {
			const result = await runWithinActionDeadline(deadline, signal => input.resolve_captain_graph_preview!(captainAction, signal));
			if (result.result_ref) registerCaptainPreview(captainAction, result.result_ref);
			if (result.settled) pendingCaptainPreviews.delete(id);
		}
	};
	const currentResult = () =>
		actionResult({ executed, observations, sessionId, graphStates });

	for (const action of input.scenario_input.actions) {
		if (restored?.executed.includes(action.action_id)) continue;
		currentActionId = action.action_id;
		if (["graph.preview.wait", "graph.preview.confirm"].includes(action.kind)) {
			const preparation = createActionDeadline({ action_id: action.action_id, timeout_ms: action.timeout_ms });
			const bindingId = actionGraphBindingId(action);
			const binding = input.scenario_input.scenario.graph_bindings.find(binding => binding.binding_id === bindingId);
			const sources = binding ? [binding.source, ...(binding.later_revision_sources ?? [])] : [];
			const expectedSources = [...pendingCaptainPreviews.values()].filter(captainAction => sources.some(source => source.turn_ordinal === captainTurnOrdinalForAction(input.scenario_input, captainAction))).map(captainAction => captainAction.action_id);
			await refreshCaptainPreviews(preparation);
			while (input.resolve_captain_graph_preview && expectedSources.some(id => !observedCaptainPreviews.get(id)?.has(bindingId))) {
				if (expectedSources.some(id => !pendingCaptainPreviews.has(id) && !observedCaptainPreviews.get(id)?.has(bindingId))) throw graphBindingError("The declared Captain source settled without this binding's preview.");
				await runWithinActionDeadline(preparation, () => new Promise(resolve => setTimeout(resolve, PUBLIC_READ_POLL_INTERVAL_MS)));
				await refreshCaptainPreviews(preparation);
			}
		}
		await input.before_action_boundary?.(action, currentResult());
		const deadline = createActionDeadline({
			action_id: action.action_id,
			timeout_ms: action.timeout_ms,
		});
		input.checkpoint?.action_started?.(action.action_id);
		const boundedRequest = (request: AppServerRequest) =>
			runWithinActionDeadline(deadline, (signal) =>
				input.request({ ...request, signal }),
			);
		let dispatchedClientCommandId: string | undefined;
		const bindDispatch = (actual: AppServerRequest) => {
			if (actual.method !== "POST") return;
			dispatchedClientCommandId = record(actual.body, "Action command").client_command_id as string;
			// A Teammate's preliminary Conversation bootstrap does not create its user Turn.
			if (browserCommandBindsUserTrigger(action, input.scenario_input) && /\/(?:captain-turns|agent-messages|reopen-reports\/hand-back)$/u.test(actual.path)) {
				if (typeof dispatchedClientCommandId !== "string") throw new Error("Observed Captain command has no client identity.");
				observeCommand(action.action_id, dispatchedClientCommandId);
			}
		};
		const dispatch = (actual: AppServerRequest) => {
			bindDispatch(actual);
			return input.request(actual);
		};
		const actionCommandRequest = (request: AppServerRequest) =>
			runWithinActionDeadline(deadline, (signal) => {
				const bounded = Object.freeze({ ...request, signal, ...(action.wait_for.kind === "command.result" && action.wait_for.code ? { expected_rejection_code: action.wait_for.code } : {}) });
				return input.execute_action_command
					? input.execute_action_command({ action, request: bounded, execute: dispatch, observe_dispatch: bindDispatch })
					: dispatch(bounded);
			});
		const beforeState = currentResult();
		const baseline =
			action.wait_for.kind === "read_model.changed"
				? await captureWaitObservation({
						wait_for: action.wait_for,
						state: beforeState,
						request: input.request,
						deadline,
					})
				: undefined;
		const requestedBy = requestedByFor(action.action_id);
		let response: Record<string, unknown> | undefined;
		let visualActionExecuted = false;
		if (action.kind === "graph.run.start") await refreshCaptainPreviews(deadline);
		switch (action.kind) {
			case "process.stop": case "process.signal": case "reopen_report.send_to_captain": case "reopen_report.hand_back": case "flow.continue_from": {
				if (!input.execute_extended_action) throw new Error("Extended actions require a source-authenticating native host.");
				response = await input.execute_extended_action(action, actionCommandRequest);
				if (action.kind === "flow.continue_from") graphStateForAction(action, graphStates).flow_run_id = targetIdentifier(response, "flow_run_id");
				break;
			}
			case "ui.wait_for": {
				if (!isReplayAsyncWait(action.wait_for)) {
					if (!input.execute_visual_action) throw new ScenarioActionError("VISUAL_ACTION_HOST_REQUIRED", "Visual waits require a browser-owned WebUI action host.");
					await runWithinActionDeadline(deadline, () => input.execute_visual_action!(action));
					visualActionExecuted = true;
				}
				break;
			}
			case "session.create": {
				response = await requestRecord(actionCommandRequest, {
					method: "POST",
					path: "/sessions",
					body: commandEnvelope(action, {
						title: optionalText(action.payload.title),
						requested_by: { actor_id: CAPTAIN_ACTOR_ID },
					}),
				});
				sessionId = resultIdentifier(response, "session_id");
				if (input.on_session_selected) {
					await runWithinActionDeadline(deadline, () =>
						input.on_session_selected!(sessionId!),
					);
				}
				break;
			}
			case "captain.prompt.submit": {
				const currentSession = requireReference(sessionId, "Session");
				const savedCommand = pendingCaptainCommand?.action_id === action.action_id ? pendingCaptainCommand : undefined;
				if (savedCommand) dispatchedClientCommandId = savedCommand.client_command_id;
				response = savedCommand?.admission ?? await requestRecord(actionCommandRequest, buildCaptainPromptRequest({
					session_id: currentSession,
					client_command_id: commandEnvelope(action, {}).client_command_id as string,
					text: requiredText(action.payload.text, "Captain prompt text"),
					conversation_id: CAPTAIN_CONVERSATION_ID,
					requested_by: { actor_id: requestedBy.actor_id, conversation_id: CAPTAIN_CONVERSATION_ID },
				}));
				pendingCaptainCommand = { action_id: action.action_id, admission: response, client_command_id: dispatchedClientCommandId };
				assertCommandSucceeded(
					action,
					response,
					Object.freeze({
						...captainActionIdentity(input.scenario_input, action),
						client_command_id: dispatchedClientCommandId,
						session_id: currentSession,
						requested_by: Object.freeze({ ...requestedBy }),
					}),
				);
					const nonblocking = isReplayAsyncWait(action.wait_for) || action.wait_for.kind === "command.result" && action.wait_for.status === "accepted";
					if (response.status === "accepted" && !nonblocking) {
					if (!input.resolve_captain_command_terminal) {
						throw new Error("Accepted Captain command requires its native terminal resolver.");
					}
					response = await waitForCaptainCommand({
						action_id: action.action_id, session_id: currentSession,
						admission: response, deadline, request: input.request,
						client_command_id: dispatchedClientCommandId,
						resolve_terminal: input.resolve_captain_command_terminal,
						...(input.on_captain_command_nonterminal ? { on_nonterminal: terminal => input.on_captain_command_nonterminal!({ action, session_id: currentSession, terminal, client_command_id: dispatchedClientCommandId }) } : {}),
					});
					assertCommandSucceeded(action, response, Object.freeze({
						...captainActionIdentity(input.scenario_input, action),
						client_command_id: dispatchedClientCommandId,
						session_id: currentSession, requested_by: Object.freeze({ ...requestedBy }),
					}));
				}
				if (response.status === "accepted" && nonblocking) {
					const ordinal = captainTurnOrdinalForAction(input.scenario_input, action);
					if (input.scenario_input.scenario.graph_bindings.some(binding => binding.source.turn_ordinal === ordinal || binding.later_revision_sources?.some(source => source.turn_ordinal === ordinal))) pendingCaptainPreviews.set(action.action_id, action);
					break;
				}
				const resultRef = record(response.result_ref, "Captain command result_ref");
				// An older admitted Captain can only have settled before this later synchronous Turn.
				// Observe it first so its final preview cannot overwrite this newer result afterward.
				await refreshCaptainPreviews(deadline);
				registerCaptainPreview(action, resultRef);
				break;
			}
			case "graph.preview.wait": {
				const currentSession = requireReference(sessionId, "Session");
				const graphState = graphStateForAction(action, graphStates);
				const currentPreview = requireReference(
					graphState.graph_preview_id,
					"GraphPreview",
				);
				response = await requestRecord(boundedRequest, {
					method: "GET",
					path: `/sessions/${currentSession}/graph-previews/${currentPreview}`,
				});
				assertGraphOwnedPage(response, {
					kind: "GraphPreview",
					sessionId: currentSession,
					graphId: graphState.graph_id,
					identityKey: "graph_preview_id",
					identity: currentPreview,
				});
				previewHashes.set(
					graphState.binding_id,
					requiredText(response.preview_hash, "GraphPreview hash"),
				);
				previewRequesters.set(
					graphState.binding_id,
					requestedByForPreview(response),
				);
				break;
			}
			case "graph.preview.confirm": {
				const currentSession = requireReference(sessionId, "Session");
				const graphState = graphStateForAction(action, graphStates);
				const currentPreview = requireReference(
					graphState.graph_preview_id,
					"GraphPreview",
				);
				// Resolve publication, hash and ownership once on the shared read path. A published
				// preview has no confirmation button and must not acquire an invented POST receipt.
				const preview = await requestRecord(boundedRequest, { method: "GET", path: `/sessions/${currentSession}/graph-previews/${currentPreview}` });
				assertGraphOwnedPage(preview, { kind: "GraphPreview", sessionId: currentSession, graphId: graphState.graph_id, identityKey: "graph_preview_id", identity: currentPreview });
				const previewHash = requiredText(preview.preview_hash, "GraphPreview hash");
				const previewRequestedBy = requestedByForPreview(preview);
				previewHashes.set(graphState.binding_id, previewHash); previewRequesters.set(graphState.binding_id, previewRequestedBy);
				if (typeof preview.confirmed_graph_version_id === "string" && preview.confirmed_graph_version_id) {
					const published = await readPublishedGraphPreviewVersion({ read: path => requestRecord(boundedRequest, { method: "GET", path }), sessionId: currentSession, graphId: graphState.graph_id,
						previewId: currentPreview, versionId: preview.confirmed_graph_version_id, previewHash });
					if (!published) throw graphBindingError("Publication does not name this preview's exact GraphVersion.");
					graphState.graph_version_id = published.versionId; pendingPairedRuns.delete(graphState.binding_id);
					break;
				}
				const pair = resolvePreviewRunPair(input.scenario_input.actions, graphState.binding_id, action.action_id);
				if (!pair) throw graphBindingError("Unpublished confirmation requires its declared paired Run action.");
				response = await requestRecord(actionCommandRequest, { ...buildPreviewConfirmRequest({
					session_id: currentSession, client_command_id: commandEnvelope(action, {}).client_command_id as string,
					graph_id: graphState.graph_id, preview_id: currentPreview, preview_hash: previewHash, requested_by: previewRequestedBy,
				}), page_action_plan: { kind: "preview-confirm", run: { action_id: pair.run.action_id, session_id: currentSession,
					client_command_id: commandEnvelope(pair.run, {}).client_command_id as string, graph_id: graphState.graph_id, requested_by: previewRequestedBy } } });
				const versionId = resultIdentifier(response, "graph_version_id");
				if (response.status === "already_applied") {
					const ref = record(response.current_ref, "confirmation current_ref");
					if (ref.kind !== "graph_version" || ref.session_id !== currentSession || ref.graph_id !== undefined && ref.graph_id !== graphState.graph_id ||
						!await readPublishedGraphPreviewVersion({ read: path => requestRecord(boundedRequest, { method: "GET", path }), sessionId: currentSession, graphId: graphState.graph_id,
							previewId: currentPreview, versionId, previewHash }))
						throw graphBindingError("Confirmation does not name this preview's published GraphVersion.");
				}
				graphState.graph_version_id = versionId;
				pendingPairedRuns.set(graphState.binding_id, versionId);
				break;
			}
			case "graph.run.start": {
				const currentSession = requireReference(sessionId, "Session");
				const graphState = graphStateForAction(action, graphStates);
				const currentVersion = requireReference(
					graphState.graph_version_id,
					"GraphVersion",
				);
				const runRequester = previewRequesters.get(graphState.binding_id) ?? { actor_id: requestedBy.actor_id, conversation_id: CAPTAIN_CONVERSATION_ID };
				const pairedRun = pendingPairedRuns.get(graphState.binding_id) === currentVersion;
				pendingPairedRuns.delete(graphState.binding_id);
				response = await requestRecord(actionCommandRequest, !pairedRun ? buildFlowRunRequest({
					session_id: currentSession,
					client_command_id: commandEnvelope(action, {}).client_command_id as string,
					graph_id: graphState.graph_id,
					graph_version_id: currentVersion,
					requested_by: { actor_id: runRequester.actor_id, conversation_id: runRequester.conversation_id ?? CAPTAIN_CONVERSATION_ID },
				}) : { ...buildPairedRunRequest({
					session_id: currentSession, client_command_id: commandEnvelope(action, {}).client_command_id as string,
					graph_id: graphState.graph_id, graph_version_id: currentVersion, requested_by: runRequester,
				}), page_action_plan: { kind: "paired-run", source_action_id: requireReference(resolvePreviewRunPair(input.scenario_input.actions, graphState.binding_id, action.action_id)?.confirm.action_id, "Paired confirmation"),
					...(restored?.pending_paired_runs?.some(([binding, version]) => binding === graphState.binding_id && version === currentVersion) ? { restore_without_hold: true as const } : {}) } });
				if (!(action.wait_for.kind === "command.result" && action.wait_for.code)) graphState.flow_run_id = targetIdentifier(response, "flow_run_id");
				break;
			}
			case "flow.pause":
			case "flow.resume":
			case "flow.cancel": {
				const currentSession = requireReference(sessionId, "Session");
				const graphState = graphStateForAction(action, graphStates);
				const currentFlowRun = requireReference(graphState.flow_run_id, "FlowRun");
				const control = action.kind.slice("flow.".length);
				response = await requestRecord(actionCommandRequest, action.kind !== "flow.cancel" ? buildFlowControlRequest({
					session_id: currentSession,
					client_command_id: commandEnvelope(action, {}).client_command_id as string,
					flow_run_id: currentFlowRun,
					control: action.kind === "flow.pause" ? "pause" : "resume",
					requested_by: { actor_id: requestedBy.actor_id },
				}) : buildFlowCancelRequest({ session_id: currentSession,
					client_command_id: commandEnvelope(action, {}).client_command_id as string, flow_run_id: currentFlowRun, requested_by: { actor_id: requestedBy.actor_id } }));
				break;
			}
			case "recovery.restart": {
				const currentSession = requireReference(sessionId, "Session");
				const graphState = graphStateForAction(action, graphStates);
				const currentFlowRun = requireReference(graphState.flow_run_id, "FlowRun");
				const page = await requestRecord(boundedRequest, {
					method: "GET",
					path: `/sessions/${currentSession}/flow-runs/${currentFlowRun}`,
				});
				assertGraphOwnedPage(page, {
					kind: "FlowRun",
					sessionId: currentSession,
					graphId: graphState.graph_id,
					identityKey: "flow_run_id",
					identity: currentFlowRun,
				});
				const restartFlow = resolveFlowRestart(page, currentSession, currentFlowRun);
				if (!restartFlow) throw new ScenarioActionError("APP_SERVER_ACTION_FAILED", "FlowRun public actions do not expose an enabled Restart action.");
				response = await requestRecord(actionCommandRequest, buildRestartRequest({ session_id: currentSession,
					client_command_id: commandEnvelope(action, {}).client_command_id as string, flow_run_id: restartFlow, requested_by: { actor_id: CAPTAIN_ACTOR_ID } }));
				if (action.kind === "recovery.restart") {
					const restartedFlow = resultIdentifier(response, "flow_run_id");
					if (restartedFlow === currentFlowRun) {
						throw new ScenarioActionError(
							"APP_SERVER_ACTION_FAILED",
							"Recovery Restart did not create one distinct FlowRun.",
						);
					}
					graphState.flow_run_id = restartedFlow;
				}
				break;
			}
			case "conversation.message.submit":
			case "conversation.interrupt":
			case "input.answer": {
				const currentSession = requireReference(sessionId, "Session");
				const reference = "ref" in action.target ? action.target.ref : undefined;
				if (isChannelConversationReference(reference) || isChannelTurnReference(reference)) {
					if (!input.resolve_conversation_channel || !input.resolve_channel_turn) throw new Error("Graph-free actions require product channel resolvers.");
					response = await executeConversationAction({ action, session_id: currentSession, request: actionCommandRequest, read: boundedRequest, deadline, resolve_channel: input.resolve_conversation_channel, resolve_turn: input.resolve_channel_turn });
					break;
				}
				const graphState = graphStateForAction(action, graphStates);
				const currentFlowRun = requireReference(graphState.flow_run_id, "FlowRun");
				const page = await requestRecord(boundedRequest, {
					method: "GET",
					path: `/sessions/${currentSession}/flow-runs/${currentFlowRun}`,
				});
				assertGraphOwnedPage(page, {
					kind: "FlowRun",
					sessionId: currentSession,
					graphId: graphState.graph_id,
					identityKey: "flow_run_id",
					identity: currentFlowRun,
				});
				const graphNodeId = targetGraphNodeId(action);
				if (action.kind === "input.answer") {
					const pending = await readPendingInputReference({
						flow_page: page,
						session_id: currentSession,
						graph_node_id: graphNodeId,
						request: boundedRequest,
					});
					const requestId = requireReference(pending.input_request_id ?? undefined, "pending Input of current Turn");
					response = await requestRecord(actionCommandRequest, buildInputAnswerRequest({ session_id: currentSession,
						client_command_id: commandEnvelope(action, {}).client_command_id as string, input_request_id: requestId,
						answer: normalizedInputAnswer(pending.questions, requiredText(action.payload.text, "Input answer")), requested_by: { actor_id: CAPTAIN_ACTOR_ID } }));
				} else {
					const node = normalizedAINode(page, graphNodeId);
					const nodeRunId = node.node_run_id;
					const mode = messageMode(action.payload.mode);
					if (mode === "interrupt" || mode === "guide") {
						throw new ScenarioActionError(
							"APP_SERVER_ACTION_FAILED",
							`AINode message mode ${mode} was removed; use the ordinary FIFO queue.`,
						);
					}
					const continuation = mode === "continue";
					const queueRequester = continuation ? undefined : resolveAINodeQueueRequester(node.ai_node_runtime);
					if (!continuation && !queueRequester) throw graphBindingError("AINode queue has no bound Actor and Conversation.");
					response = await requestRecord(actionCommandRequest, !continuation ? buildAINodeQueueRequest({
						session_id: currentSession, client_command_id: commandEnvelope(action, {}).client_command_id as string, node_run_id: nodeRunId,
						text: requiredText(action.payload.text, "Conversation message"), requested_by: queueRequester!,
					}) : {
						method: "POST",
						path: continuation
							? `/sessions/${currentSession}/ai-nodes/${nodeRunId}/continue`
							: `/sessions/${currentSession}/ai-nodes/${nodeRunId}/messages`,
						body: commandEnvelope(
							action,
							continuation
								? {
										handoff_text: requiredText(
											action.payload.text,
											"Continuation text",
										),
										requested_by: { actor_id: CAPTAIN_ACTOR_ID },
									}
								: {
										message_text: requiredText(
											action.payload.text,
											"Conversation message",
										),
										requested_by: { actor_id: CAPTAIN_ACTOR_ID },
									},
						),
					});
				}
				break;
			}
			default:
				if (!input.execute_visual_action) {
					throw new ScenarioActionError(
						"VISUAL_ACTION_HOST_REQUIRED",
						`Scenario action ${action.kind} requires the later browser-owned WebUI action host.`,
					);
				}
				await runWithinActionDeadline(deadline, () =>
					input.execute_visual_action!(action),
				);
				visualActionExecuted = true;
		}
		if (response) assertCommandSucceeded(action, response);
		input.on_action_commanded?.(action, currentResult());
		const waitEvidence = await waitForObservation({
			observe_runtime: input.observe_runtime,
			action_id: action.action_id,
			wait_for: action.wait_for,
			timeout_ms: action.timeout_ms,
			state: currentResult(),
			request: input.request,
			command_response: response,
			baseline,
			execute_visual_wait: input.execute_visual_action
				? () => input.execute_visual_action!(action)
				: undefined,
			visual_wait_already_observed: visualActionExecuted,
			deadline,
			...(input.capture_action_timeout
				? { capture_action_timeout: input.capture_action_timeout }
				: {}),
			...(isAuthoringInterruptibleFlowWait(action) &&
			input.wait_for_action_interruption
				? {
						wait_for_action_interruption:
							input.wait_for_action_interruption,
					}
				: {}),
		});
		await refreshCaptainPreviews(deadline);
		observations.push(waitEvidence);
		executed.push(action.action_id);
		input.on_action_executed?.(action.action_id);
		const lifecycleEvidence = input.after_action
			? await runWithinActionDeadline(deadline, () =>
					input.after_action!(action, currentResult(), deadline),
				)
			: undefined;
		if (lifecycleEvidence) {
			observations.push(
				...(Array.isArray(lifecycleEvidence)
					? lifecycleEvidence
					: [lifecycleEvidence as WaitEvidence]),
			);
		}
		await input.after_action_boundary?.(action, currentResult());
		currentActionId = undefined;
		pendingCaptainCommand = undefined;
		await input.checkpoint?.boundary(checkpointState());
	}

	return currentResult();
}

function actionResult(input: {
	executed: readonly string[];
	observations: readonly WaitEvidence[];
	sessionId?: string;
	graphStates: ReadonlyMap<string, MutableScenarioGraphState>;
}): ScenarioActionResult {
	return Object.freeze({
		status: "completed" as const,
		executed_action_ids: Object.freeze([...input.executed]),
		session_id: input.sessionId ?? null,
		graphs: Object.freeze(
			[...input.graphStates.values()].map((state) =>
				Object.freeze({
					binding_id: state.binding_id,
					graph_id: state.graph_id,
					graph_preview_id: state.graph_preview_id ?? null,
					graph_version_id: state.graph_version_id ?? null,
					flow_run_id: state.flow_run_id ?? null,
				}),
			),
		),
		observation_evidence: Object.freeze([...input.observations]),
	});
}

function graphStateForResultAction(
	state: ScenarioActionResult,
	action: WebUIAction,
): ScenarioGraphState | undefined {
	const bindingId =
		"ref" in action.target
			? referenceGraphBindingId(action.target.ref)
			: undefined;
	return bindingId
		? state.graphs.find((graph) => graph.binding_id === bindingId)
		: undefined;
}

export type ReplayAttemptExecutionResult =
	| Readonly<{ status: "checkpoint_saved"; checkpoint_directory: string; causal_report: CausalValidationReport }>
	| Readonly<{ status: "checkpoint_rejected"; failure_code: string; message: string; causal_report: CausalValidationReport }>
	| Readonly<{
			status: "authoring_waiting_response";
			waiting: AuthoringWaitingResponse;
			causal_report: CausalValidationReport;
	  }>
	| Readonly<{
			status: "completed";
			causal_report: CausalValidationReport;
	  }>
	| Readonly<{
			status: "failed";
			failure_code: string;
			causal_report: CausalValidationReport;
	  }>;

export type ReplayAttemptTestHooks = Readonly<{
	/** Focused-test scheduling before admission, without changing the request. */
	before_response_claim?: NonNullable<Parameters<typeof createReplayModelProviderAdapter>[0]["before_response_claim"]>;
	on_product_process?: (identity: Readonly<{pid: number; runner_pid: number}>) => void;
	/** Focused-test seam after a missing Route commits and before registry record. */
	before_authoring_wait_record?: () => void | Promise<void>;
	/** Focused-test observation of the exact synchronous timeout capture result. */
	on_authoring_timeout_candidate?: (
		boundary: AuthoringTimeoutMissingCallBoundary | undefined,
	) => void;
	/** Focused-test observation after an action has actually satisfied its wait. */
	on_action_executed?: (actionId: string) => void;
	/** Demo/test notification after a command succeeds, before its wait begins. */
	on_action_commanded?: NonNullable<
		Parameters<typeof executeScenarioActions>[0]["on_action_commanded"]
	>;
	/** Demo/test host for issuing the exact normalized command through the visible product client. */
	execute_action_command?: NonNullable<
		Parameters<
			typeof executeScenarioActions
		>[0]["execute_action_command"]
	>;
	/** Demo/test-only pause outside the action deadline, before execution starts. */
	before_action_boundary?: NonNullable<
		Parameters<
			typeof executeScenarioActions
		>[0]["before_action_boundary"]
	>;
	/** Demo/test-only pause outside the action deadline, after its wait is satisfied. */
	after_action_boundary?: NonNullable<
		Parameters<
			typeof executeScenarioActions
		>[0]["after_action_boundary"]
	>;
	/** Demo/test-only pacing after an exact Replay response claim. */
	before_replay_response_delivery?: (
		input: Readonly<{
			model_call_id: string;
			operation_id: string;
		}>,
	) => void | Promise<void>;
	/** Request-export observer for every adapter request with a durable call context. */
	on_model_request?: NonNullable<
		Parameters<typeof createReplayModelProviderAdapter>[0]["on_model_request"]
	>;
	/** Demo/test-only UI freeze immediately before the product writer closes. */
	before_product_close?: () => void | Promise<void>;
	/** Focused-test barrier after product close and before frozen export/handoff. */
	after_product_close?: (
		input: Readonly<{
			session_id: string;
			source_path: string;
		}>,
	) => void | Promise<void>;
}>;

export async function executeReplayAttempt(
	input: Readonly<{
		mode: "authoring" | "strict";
		run_id: string;
		scenario_input: LoadedScenarioInput;
		artifact_directory: string;
		authority: ReplayResourceExecutionCapability;
		binding: ReplayResourceRuntimeBinding;
		author_checkpoint?: AuthorCheckpointOption;
		author_checkpoint_wrapper?: { capture(): Record<string, unknown>; restore(state: Record<string, unknown>): void };
		test_hooks?: ReplayAttemptTestHooks;
		/** Pins the host-level config and skill inputs the product would otherwise read from the user's home. */
		product_isolation?: Readonly<{
			global_config_path: string;
			skill_user_home: string;
		}>;
	}>,
): Promise<ReplayAttemptExecutionResult> {
	const claim = claimReplayResourceExecutionAuthority(
		input.authority,
		"replay",
	);
	if (
		claim.run_id !== input.run_id ||
		claim.scenario_id !== input.scenario_input.scenario.scenario_id ||
		claim.binding !== input.binding
	) {
		throw new Error(
			"Normalized Replay resource authority identity is inconsistent.",
		);
	}
	mkdirSync(input.artifact_directory, { recursive: true });
	clearAuthoringModelRequest(input.artifact_directory);
	const ledgerPath = join(input.artifact_directory, "replay-ledger.sqlite");
	const checkpoint = input.author_checkpoint;
	let resumed: ReturnType<typeof loadAuthorCheckpoint> | undefined;
	let checkpointFailure: AuthorCheckpointError | undefined;
	const checkpointReport = (code: string): CausalValidationReport => ({ schema_version: 1, evidence_source: "derived_product_facts",
		run_id: input.run_id, scenario_id: input.scenario_input.scenario.scenario_id, mode: input.mode,
		ok: false, result: "incomplete", links: [], failures: [code] });
	const rejectedCheckpoint = (error: unknown): ReplayAttemptExecutionResult => {
		const failure = error instanceof AuthorCheckpointError ? error : new AuthorCheckpointError("checkpoint_invalid", error instanceof Error ? error.message : String(error));
		writeFileSync(join(input.artifact_directory, "checkpoint-rejected.json"), JSON.stringify({ code: failure.code, message: failure.message }));
		return { status: "checkpoint_rejected", failure_code: failure.code, message: failure.message, causal_report: checkpointReport(failure.code) };
	};
	try {
		if (checkpoint && input.mode !== "authoring") throw new AuthorCheckpointError("checkpoint_author_only", "Strict mode does not load checkpoints");
		if (checkpoint?.kind === "save" && (!Number.isSafeInteger(checkpoint.after_responses) || checkpoint.after_responses < 0)) throw new AuthorCheckpointError("checkpoint_invalid", "N must be a nonnegative integer");
		if (checkpoint?.kind === "resume") {
			resumed = loadAuthorCheckpoint({ directory: checkpoint.directory, binding: input.binding, artifact_directory: input.artifact_directory,
				scenario: input.scenario_input, ledger_path: ledgerPath, run_id: input.run_id, isolation: input.product_isolation });
			restoreTriggerSourceCheckpointState(input.scenario_input, resumed.state.trigger);
			input.author_checkpoint_wrapper?.restore(resumed.state.wrapper);
		} else seedWorkspace(input.binding.owned_paths.workspace, input.scenario_input);
	} catch (error) { if (!checkpoint) throw error; attestReplayResourceRuntimeQuiescence(input.binding); return rejectedCheckpoint(error); }

	const checkpointRecorder = checkpoint ? createReplayRequestRecorder() : undefined;
	const openedCheckpointDbs = new Map<string, SessionDbHandle>();
	let checkpointModels = 0, checkpointRequests = 0;
	const checkpointSupervisors: ReplayResourceRuntimeBinding["shell_supervisor"][] = [];
	const parkedTurns = new Set<string>();
	const parkedRejectors = new Set<(error: Error) => void>();
	const resumedTurnIds = new Set(resumed?.state.takeovers?.flatMap(item => item.kind === "shell" ? [] : [item.turn_id]));
	let resumedActionStarted = resumed?.state.actions.current_action_id === undefined;
	const resumedAllocations = new Set<() => void>();
	let readCheckpointActions: (() => AuthorCheckpointActionState) | undefined;
	const releaseParked = () => {
		for (const reject of parkedRejectors) reject(new DurableModelCallIntentionalYieldError("Author checkpoint host closing before model allocation."));
		parkedRejectors.clear(); resumedAllocations.clear();
	};
	let activeDb: SessionDbHandle | undefined;
	let selectedSessionId: string | undefined;
	let ledger: ReplayLedger | undefined;
	let server: ProductHost | undefined;
	let frozenValidationSession: ReplayFrozenSession | undefined;
	let snapshotSource: string | undefined;
	let snapshotSessionId: string | undefined;
	let quiescenceProven = false;
	let quiescenceAttestation:
		| ReplayResourceRuntimeQuiescenceAttestation
		| undefined;
	let report: CausalValidationReport | undefined;
	let waiting: AuthoringWaitingResponse | undefined;
	let failureCode: string | undefined;
	const recoveryReopenEvidence: RecoveryReopenEvidence[] = [];
	const requireDb = () => {
		if (selectedSessionId && server) {
			const selected = server.getSessionDb(selectedSessionId);
			if (!selected) {
				throw new Error("Selected Session DB is not open in the product host.");
			}
			activeDb = selected;
		}
		if (!activeDb)
			throw new Error("Normalized Replay product DB is not selected.");
		if (
			selectedSessionId &&
			activeDb.session.session_id !== selectedSessionId
		) {
			throw new Error("Normalized Replay product DB selection drifted.");
		}
		return activeDb;
	};
	const requireLedger = () => {
		if (!ledger)
			throw new Error("Normalized Replay response ledger is not open.");
		return ledger;
	};
	const selectActiveProductDb = (sessionId: string): SessionDbHandle => {
		const selected = server?.getSessionDb(sessionId);
		if (!selected) {
			throw new Error("Selected Session DB is not open in the product host.");
		}
		selectedSessionId = sessionId;
		activeDb = selected;
		return selected;
	};
	const fenceDiagnosticsPath = join(input.artifact_directory, "model-completion-fenced.json");
	const fenceDiagnostics = createReplayModelFenceDiagnostics({ path: fenceDiagnosticsPath,
		product_db: sessionId => sessionId ? server?.getSessionDb(sessionId) ?? (activeDb?.session.session_id === sessionId ? activeDb : undefined) : activeDb });
	const adapter = createReplayModelProviderAdapter({
		mode: input.mode,
		ledger: requireLedger,
		scenario_input: input.scenario_input,
		product_db: requireDb,
		...(checkpoint?.kind === "save" || triggerSourceCompatibilityEnabled(input.scenario_input) || input.test_hooks?.before_response_claim ? { before_response_claim: async ({ model_call_id: modelCallId }: { model_call_id: string }) => {
			if (checkpoint?.kind === "save" && checkpointProgress(ledgerPath).length >= checkpoint.after_responses) {
				checkpointFailure = new AuthorCheckpointError("checkpoint_turn_active", "N is inside an unfinished turn; choose a quiet action boundary");
				throw checkpointFailure;
			}
			if (triggerSourceCompatibilityEnabled(input.scenario_input)) await handleInsertedCaptainTurn({
				db: requireDb(), scenario: input.scenario_input, model_call_id: modelCallId,
				resolve_graph: binding => resolveScenarioGraphBinding(requireDb(), input.scenario_input, binding),
			});
			return input.test_hooks?.before_response_claim?.({ model_call_id: modelCallId });
		} } : {}),
		...(input.test_hooks?.before_authoring_wait_record
			? {
					before_authoring_wait_record:
						input.test_hooks.before_authoring_wait_record,
				}
			: {}),
		...(input.test_hooks?.before_replay_response_delivery
			? {
					before_response_delivery:
						input.test_hooks.before_replay_response_delivery,
				}
			: {}),
		...(input.test_hooks?.on_model_request || checkpointRecorder
			? { on_model_request: (call: Parameters<NonNullable<ReplayAttemptTestHooks["on_model_request"]>>[0]) => { checkpointRecorder?.on_model_request(call); input.test_hooks?.on_model_request?.(call); } }
			: {}),
	});
	const observedAdapter = fenceDiagnostics.observeAdapter(adapter);
	const checkpointAdapter: typeof adapter = checkpoint ? { ...observedAdapter, async *stream(call) {
		checkpointModels += 1;
		try { yield* observedAdapter.stream(call); } finally { checkpointModels -= 1; }
	} } : observedAdapter;
	const checkpointRequest = async (request: Parameters<typeof requestProduct>[1]) => {
		checkpointRequests += 1;
		try { return await requestProduct(server!, request); } finally { checkpointRequests -= 1; }
	};
	const assertCheckpointBoundary = async (takeovers: readonly AuthorCheckpointTakeover[] = []) => {
		const claimed = new Set(takeovers.flatMap(item => item.kind === "shell" ? [item.process_ref] : []));
		for (const db of openedCheckpointDbs.values()) assertAuthorCheckpointQuiet(db, checkpointTakeoverClaims(takeovers, db.session.session_id));
		assertAuthorCheckpointLedgerQuiet(ledgerPath);
		const resources = await observeReplayCheckpointResources(input.binding);
		const shells = checkpointSupervisors.flatMap(supervisor => supervisor.listHeldProcessRefs().filter(ref => !claimed.has(ref)).map(ref => supervisor.snapshot(ref))).filter(shell => shell && !["exited", "failed"].includes(shell.status));
		const live = resources.live.filter(resource => !resource.process_ref || !claimed.has(resource.process_ref));
		if (checkpointModels || checkpointRequests || shells.length || live.length || resources.violations.length) throw new AuthorCheckpointError("checkpoint_memory_active", `Host work remains in flight: ${JSON.stringify({ models: checkpointModels, requests: checkpointRequests, shells, live, violations: resources.violations })}`);
		// Observation is asynchronous; check the committed facts once more before fencing normal close.
		for (const db of openedCheckpointDbs.values()) assertAuthorCheckpointQuiet(db, checkpointTakeoverClaims(takeovers, db.session.session_id));
	};
	const ledgerDecorator = createReplayPersistenceDecorator({
		ledger: requireLedger,
		product_db: requireDb,
		authoring_waits: adapter.authoring_waits,
		preclaim_cancellations: adapter.preclaim_cancellations,
	});
	const decorator: ModelCallPersistenceDecorator = base => {
		const persistence = ledgerDecorator(fenceDiagnostics.decorate(base));
		if (checkpoint?.kind === "resume" && resumedTurnIds.size) return { ...persistence, async allocateIds(allocation) {
			// Startup restores native Turns before Scenario actions resume. Do not let
			// their next request precede the restored action's authenticated wait window.
			if (!resumedActionStarted && resumedTurnIds.has(allocation.request.provenance.turn_id ?? "")) {
				await new Promise<void>((resolve, reject) => {
					const release = () => { parkedRejectors.delete(reject); resolve(); };
					resumedAllocations.add(release); parkedRejectors.add(reject);
				});
			}
			return persistence.allocateIds(allocation);
		} };
		if (checkpoint?.kind !== "save" || !checkpoint.allow_takeover) return persistence;
		return { ...persistence, async allocateIds(allocation) {
			if (checkpointProgress(ledgerPath).length >= checkpoint.after_responses) {
				const turnId = allocation.request.provenance.turn_id;
				if (!turnId) throw new AuthorCheckpointError("checkpoint_turn_active", "The model allocation has no original Turn");
				parkedTurns.add(turnId);
				await new Promise<never>((ignoredResolve, reject) => parkedRejectors.add(reject));
			}
			return persistence.allocateIds(allocation);
		} };
	};
	const takeCheckpoint = async (actions: AuthorCheckpointActionState) => {
		if (checkpoint?.kind !== "save") return;
		const n = checkpointProgress(ledgerPath).length;
		if (n < checkpoint.after_responses || checkpoint.after_action_id && actions.executed.at(-1) !== checkpoint.after_action_id) return;
		if (n !== checkpoint.after_responses) throw new AuthorCheckpointError("checkpoint_response_count_mismatch", "The consumed count has passed N; cannot checkpoint");
		if (actions.current_action_id) {
			const action = input.scenario_input.actions.find(action => action.action_id === actions.current_action_id);
			if (action?.kind !== "captain.prompt.submit" || actions.pending_captain_command?.action_id !== action.action_id || actions.pending_captain_command.admission.status !== "accepted")
				throw new AuthorCheckpointError("checkpoint_action_unsupported", `Action ${action?.kind ?? "unknown"} (${actions.current_action_id}) is still running; only Captain message actions with their original accepted receipt support mid-action checkpoints. Wait for a complete boundary for other actions`);
		}
		if (actions.pending_captain_previews.length || adapter.authoring_waits.first()) throw new AuthorCheckpointError("checkpoint_operation_active", "A preview or authoring wait has not settled");
		throw new AuthorCheckpointBoundary({ actions, trigger: captureTriggerSourceCheckpointState(input.scenario_input), wrapper: input.author_checkpoint_wrapper?.capture() ?? {}, requests: [...(resumed?.state.requests ?? []), ...(checkpointRecorder?.captured() ?? [])] });
	};
	const hostSessionId = `replay-host-${claim.attempt_id}`;
	const isolatedProduct = input.scenario_input.scenario.lifecycle_controls.some(control => control.kind === "server.sigkill");
	const startProduct = async (sessionId: string) => {
		const options: Parameters<typeof startNimblingsServer>[0] = {
			workspaceRoot: input.binding.owned_paths.workspace,
			sessionId,
			host: input.binding.listener.host,
			port: input.binding.listener.port,
			liveProviderCalls: false,
			modelAdapters: [checkpointAdapter],
			model: { provider_id: adapter.id, model_id: INTERNAL_MODEL_ID },
			// The recordings were made against 272K-window OpenAI models; the replay model must budget the same way.
			modelLimits: { [INTERNAL_MODEL_ID]: { context_window: 272_000, max_output_tokens: 128_000 } },
			graphGeneratorModel: {
				provider_id: adapter.id,
				model_id: INTERNAL_MODEL_ID,
			},
			modelCallPersistenceDecorator: decorator,
			...(resumed?.state.takeovers?.length ? { testCheckpointTakeover: ({ sessionId, db, context }: Parameters<NonNullable<NonNullable<Parameters<typeof startNimblingsServer>[0]>["testCheckpointTakeover"]>>[0]) =>
				reattachAuthorCheckpointTakeovers({ sessionId, db, context, items: resumed!.state.takeovers! }) } : {}),
			async beforeSessionRuntimeStart({ db }) {
				if (checkpoint) openedCheckpointDbs.set(db.session.session_id, db);
				if (!selectedSessionId || db.session.session_id === selectedSessionId) {
					activeDb = db;
				}
				if (ledger) return;
				ledger = existsSync(ledgerPath)
					? openReplayLedger({
							artifact_path: ledgerPath,
							run_id: input.run_id,
							product_db: db,
						})
					: initializeReplayLedger({
							artifact_path: ledgerPath,
							run_id: input.run_id,
							scenario_input: input.scenario_input,
						});
			},
			// The existing Replay-only injection is read once for each Session the host constructs.
			// A getter keeps that Session's ownership separate without changing normal product startup.
			get shellSupervisor() { const supervisor = input.binding.create_session_shell_supervisor(); if (checkpoint) checkpointSupervisors.push(supervisor); return supervisor; },
			replayMutationBoundary: input.binding.file_mutation_boundary,
			replayWaitForQuiescence: checkpoint?.kind !== "save",
			replayCancellationSignal: input.binding.cancellation_signal,
			...(input.product_isolation
				? {
						globalConfigPath: input.product_isolation.global_config_path,
						skillUserHome: input.product_isolation.skill_user_home,
					}
				: {}),
		};
		const host = isolatedProduct ? await startProductHost({ options, binding: input.binding, adapter: checkpointAdapter, fenced_diagnostics_path: fenceDiagnosticsPath }) : await startNimblingsServer(options);
		const identity = productHostIdentity(host);
		if (identity) input.test_hooks?.on_product_process?.(identity);
		return host;
	};

	try {
		if (isolatedProduct && (checkpoint?.kind === "save" && checkpoint.allow_takeover || resumed?.state.takeovers?.length))
			throw new AuthorCheckpointError("checkpoint_takeover_isolation_unsupported", "Takeover requires an in-process test host; isolated hosts using server.sigkill must run from the start");
		server = await startProduct(resumed?.manifest.session_id ?? hostSessionId);
		if (resumed) {
			selectedSessionId = resumed.manifest.session_id; selectActiveProductDb(selectedSessionId);
			// Takeover admission checked the frozen facts before startup; recovered work may already have produced new notices.
			if (!resumed.state.takeovers?.length) assertAuthorCheckpointQuiet(requireDb());
		}
		if (!activeDb || !ledger) {
			throw new Error(
				"Normalized Replay startup gate did not open its product DB and ledger.",
			);
		}
		let actionState: ScenarioActionResult | undefined;
		let checkpointState: AuthorCheckpointState | undefined;
		try {
			actionState = await executeScenarioActions({
				...(checkpoint ? { checkpoint: { restore: resumed?.state.actions, register(read: () => AuthorCheckpointActionState) { readCheckpointActions = read; },
					action_started(actionId: string) {
						if (actionId !== resumed?.state.actions.current_action_id) return;
						resumedActionStarted = true;
						for (const release of resumedAllocations) release();
						resumedAllocations.clear();
					}, boundary: takeCheckpoint } } : {}),
				execute_extended_action: (action, request) => executeExtendedAction({ action, request, scenario: input.scenario_input, db: requireDb(), signal_process: (ref, signal) => signalReplayOwnedProcess(input.binding, ref, signal) }),
				observe_runtime: async wait => readAsyncObservation(requireDb(), input.scenario_input, wait),
				resolve_conversation_channel: channel => resolveScenarioChannelOwner(requireDb(), input.scenario_input, channel),
				resolve_channel_turn: (channel, ordinal) => resolveScenarioChannelTurn(requireDb(), input.scenario_input, channel, ordinal),
				scenario_input: input.scenario_input,
				request: (request) => checkpoint ? checkpointRequest(request) : requestProduct(server!, request),
				resolve_captain_graph_preview: (action, signal) => resolveAsyncCaptainGraphPreview({ db: requireDb(), scenario_input: input.scenario_input, action,
					request: request => checkpoint ? checkpointRequest({ ...request, signal }) : requestProduct(server!, { ...request, signal }) }),
				resolve_captain_command_terminal(terminal) {
					return resolveCaptainCommandTerminal({
						db: requireDb(), terminal,
						authoring_failure_message: input.mode === "authoring"
							? adapter.authoring_waits.firstAuthenticatedRecord()?.waiting.message : undefined,
					});
				},
				on_captain_command_nonterminal: input.mode === "authoring" ? async ({ action, session_id: sessionId, client_command_id: clientCommandId }) => {
					if (parkedTurns.size && readCheckpointActions) await takeCheckpoint(readCheckpointActions());
					const first = adapter.authoring_waits.firstAuthenticatedRecord();
					if (!first || !activeDb) return;
					const actionIdentity = Object.freeze({ ...captainActionIdentity(input.scenario_input, action), session_id: sessionId, client_command_id: clientCommandId,
						requested_by: Object.freeze({ ...requestedByFor(action.action_id) }) });
					const interruption = new ScenarioActionError("APP_SERVER_ACTION_FAILED", first.waiting.message,
						{ code: "captain_user_message_failed", message: first.waiting.message }, actionIdentity);
					if (directCaptainWaitMatchesAction({ error: interruption, first, scenario_input: input.scenario_input, product_db: activeDb })) throw interruption;
				} : undefined,
				resolve_graph_binding(bindingId) {
					if (!activeDb) {
						throw new Error(
							"Normalized Scenario Graph binding has no selected Session DB.",
						);
					}
					return resolveScenarioGraphBinding(
						activeDb,
						input.scenario_input,
						bindingId,
					);
				},
				...(input.test_hooks?.execute_action_command
					? { execute_action_command: input.test_hooks.execute_action_command }
					: {}),
				...(input.test_hooks?.before_action_boundary
					? { before_action_boundary: input.test_hooks.before_action_boundary }
					: {}),
				...(input.test_hooks?.after_action_boundary
					? { after_action_boundary: input.test_hooks.after_action_boundary }
					: {}),
				...(input.test_hooks?.on_action_commanded
					? { on_action_commanded: input.test_hooks.on_action_commanded }
					: {}),
				...(input.mode === "authoring"
					? {
							async wait_for_action_interruption(
								context: ActionTimeoutContext,
								signal: AbortSignal,
							) {
								if (!activeDb || !ledger) {
									throw new Error(
										"Normalized authoring action wait lost its product DB or ledger.",
									);
								}
								const controller = new AbortController();
								const abort = () => controller.abort(signal.reason);
								signal.addEventListener("abort", abort, { once: true });
								if (signal.aborted) abort();
								const ordinary = waitForAuthoringActionInterruption({
									context,
									signal: controller.signal,
									waits: adapter.authoring_waits,
									ledger,
									product_db: activeDb,
								});
								try {
									if (checkpoint?.kind !== "save" || !checkpoint.allow_takeover) return await ordinary;
									return await Promise.race([ordinary, (async () => {
										while (!controller.signal.aborted) {
											if (parkedTurns.size && readCheckpointActions) await takeCheckpoint(readCheckpointActions());
											await new Promise(resolve => setTimeout(resolve, 10));
										}
										throw controller.signal.reason;
									})()]);
								} finally { controller.abort(); signal.removeEventListener("abort", abort); }
							},
							capture_action_timeout(context: ActionTimeoutContext) {
								if (!activeDb || !ledger) return undefined;
								const boundary =
									ledger.captureAuthoringTimeoutMissingCallBoundary(
										context,
										activeDb,
									);
								input.test_hooks?.on_authoring_timeout_candidate?.(boundary);
								return boundary;
							},
						}
					: {}),
				...(input.test_hooks?.on_action_executed
					? {
							on_action_executed: input.test_hooks.on_action_executed,
						}
					: {}),
				async on_session_selected(sessionId) {
					selectActiveProductDb(sessionId);
				},
				async after_action(action, state, deadline) {
					if (state.session_id) selectActiveProductDb(state.session_id);
					const controls =
						input.scenario_input.scenario.lifecycle_controls.filter(
							(control) => control.after_action_id === action.action_id,
						);
					const lifecycleEvidence: WaitEvidence[] = [];
					for (const control of controls) {
						if (control.kind !== "server.restart" && control.kind !== "server.sigkill") continue;
						if (!server || !ledger) {
							throw new Error(
								"Normalized restart has no active product host or ledger.",
							);
						}
						const lifecycleWait =
							control.wait_for as unknown as WebUIAction["wait_for"];
						lifecycleEvidence.push(
							await executeRestartLifecycle({
								control_id: control.control_id,
								wait_for: lifecycleWait,
								timeout_ms: control.timeout_ms,
								state,
								request: (request) => checkpoint ? checkpointRequest(request) : requestProduct(server!, request),
								deadline,
								async close_and_reopen() {
									const closingServer = server;
									const closingLedger = ledger;
									const closingDb = activeDb;
									if (!closingServer || !closingLedger || !closingDb) {
										throw new Error(
											"Normalized restart lost its active product host, DB, or ledger.",
										);
									}
									const reopened = await captureRecoveryReopenEvidence(
										{
											product_db: closingDb,
                                            ...(control.kind === "server.sigkill" ? { sigkill_control_id: control.control_id } : {}),
											async reopen() {
												if (control.kind === "server.sigkill") await hardKillProductHost(closingServer);
												else await closeReplayProductServerForRestart(closingServer);
												// Hard restart kills only the product. Keep the parent ledger alive through native recovery.
												if (control.kind !== "server.sigkill") closingLedger.close();
												server = undefined;
												if (control.kind !== "server.sigkill") ledger = undefined;
												activeDb = undefined;
												const selectedSessionId =
													state.session_id ?? hostSessionId;
												server = await startProduct(selectedSessionId);
												selectActiveProductDb(selectedSessionId);
												if (control.kind === "server.sigkill" && activeDb) ledger?.reconcileOnOpen(activeDb);
												if (!activeDb || !ledger) {
													throw new Error(
														"Normalized restart did not reconstruct its ledger before startup recovery.",
													);
												}
												return activeDb;
											},
										},
									);
									activeDb = reopened.product_db;
									recoveryReopenEvidence.push(reopened.evidence);
								},
							}),
						);
					}
					return lifecycleEvidence;
				},
			});
		} catch (error) {
			if (checkpoint?.kind === "resume" && !resumedActionStarted) releaseParked();
			if (checkpoint?.kind === "save") {
				if (error instanceof AuthorCheckpointBoundary) checkpointState = error.state;
				else checkpointFailure ??= error instanceof AuthorCheckpointError ? error : new AuthorCheckpointError("checkpoint_not_quiet", error instanceof Error ? error.message : String(error));
			} else {
			waiting = input.mode === "authoring"
				? claimActionWaitInterruption<AuthoringWaitingResponse>(error) ??
					directActionAuthoringWait({
						error,
						waits: adapter.authoring_waits,
						scenario_input: input.scenario_input,
						product_db: activeDb,
					})
				: undefined;
			if (!waiting && input.mode === "authoring" && activeDb && ledger) {
				const boundary =
					claimActionTimeoutCapture<AuthoringTimeoutMissingCallBoundary>(
						error,
					);
				if (boundary) {
					try {
						waiting = await completeAuthoringTimeoutWait({
							error,
							boundary,
							waits: adapter.authoring_waits,
							ledger,
							product_db: activeDb,
						});
					} catch {
						// The caught action timeout remains authoritative.
					}
				}
			}
			if (!waiting) failureCode = safeFailureCode(error);
			}
		}
		if (checkpoint?.kind === "save") {
			if (checkpointFailure) return rejectedCheckpoint(checkpointFailure);
			if (!checkpointState) {
				await assertCheckpointBoundary();
				return rejectedCheckpoint(new AuthorCheckpointError("checkpoint_target_not_reached", `The requested checkpoint was not reached: consumed ${checkpointProgress(ledgerPath).length}, target ${checkpoint.after_responses}`));
			}
			if (checkpoint.allow_takeover) checkpointState.takeovers = await freezeAuthorCheckpointTakeovers({ dbs: [...openedCheckpointDbs.values()], supervisors: checkpointSupervisors, parked_turn_ids: parkedTurns });
			await assertCheckpointBoundary(checkpointState.takeovers);
			snapshotSource = requireDb().session.db_path; snapshotSessionId = requireDb().session.session_id;
			const pending = `${checkpoint.directory}.freezing-${claim.attempt_id}`;
			const save = (directory: string) => saveAuthorCheckpoint({ directory, binding: input.binding, artifact_directory: input.artifact_directory,
				scenario: input.scenario_input, state: checkpointState!, ledger_path: ledgerPath, run_id: input.run_id, session_id: snapshotSessionId!,
				n: checkpoint.after_responses, isolation: input.product_isolation });
			if (checkpointState.takeovers?.length) save(pending);
			try {
				for (const supervisor of checkpointSupervisors) supervisor.releaseCheckpointFreeze();
				await input.test_hooks?.before_product_close?.();
				const close = server!.close(); releaseParked(); await close; server = undefined; activeDb = undefined;
				attestReplayResourceRuntimeQuiescence(input.binding); quiescenceProven = true;
				const closed = new Database(snapshotSource, { readonly: true });
				try {
					if (closed.query("SELECT 1 FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get()) throw new AuthorCheckpointError("checkpoint_close_unproven", "Normal shutdown did not close every epoch");
				} finally { closed.close(); }
				if (checkpointState.takeovers?.length) {
					if (existsSync(checkpoint.directory)) throw new AuthorCheckpointError("checkpoint_output_exists", "The checkpoint directory already exists");
					renameSync(pending, checkpoint.directory);
				} else save(checkpoint.directory);
			} finally { rmSync(pending, { recursive: true, force: true }); }
			return { status: "checkpoint_saved", checkpoint_directory: checkpoint.directory, causal_report: checkpointReport("author_checkpoint_not_strict_pass") };
		}
		let finalFlowIsTerminal = false;
		const finalRunAction = [...input.scenario_input.actions]
			.reverse()
			.find((action) => action.kind === "graph.run.start");
		const finalRunState =
			actionState && finalRunAction
				? graphStateForResultAction(actionState, finalRunAction)
				: undefined;
		if (
			!failureCode &&
			!waiting &&
			actionState?.session_id &&
			finalRunState?.flow_run_id
		) {
			try {
				const settledFlowRun = await waitForFinalFlowRunState({
					request: (request) => checkpoint ? checkpointRequest(request) : requestProduct(server!, request),
					session_id: actionState.session_id,
					flow_run_id: finalRunState.flow_run_id,
					timeout_ms: finalRunAction!.timeout_ms,
					mode: input.mode,
					authoring_waits: adapter.authoring_waits,
				});
				// Accept only the value returned by this successfully bounded barrier.
				waiting = settledFlowRun.waiting;
				finalFlowIsTerminal = ["succeeded", "failed", "cancelled", "interrupted"].includes(settledFlowRun.status);
			} catch (error) {
				const recordedWait =
					input.mode === "authoring"
						? adapter.authoring_waits.first()
						: undefined;
				if (recordedWait) waiting = recordedWait;
				else failureCode = safeFailureCode(error);
			}
		}
		if (actionState?.session_id) {
			selectActiveProductDb(actionState.session_id);
		}
		if (!activeDb)
			throw new Error("Normalized Replay did not select a product Session.");
		if (!server)
			throw new Error("Normalized Replay lost its product host before export.");
		snapshotSource = activeDb.session.db_path;
		snapshotSessionId = activeDb.session.session_id;

		// The Replay host is the owner of every product-side writer. Its close
		// boundary cancels and joins HTTP, Flow, subagent, ModelCall,
		// ToolInvocation, and Shell work before the ledger or product DB can be
		// read for acceptance. Only then reopen the selected Session as a frozen
		// validation/export reader.
		const closingServer = server;
		if (input.mode === "authoring" && (finalFlowIsTerminal || adapter.authoring_waits.first())) {
			// A terminal Flow may still be enqueuing its automatic Captain notice.
			// Another child may still be applying its already-admitted response.
			// The authoring admission gate yields at its next ModelRequest; join
			// that work before shutdown attempts to cancel any owning Turn. This
			// also preserves cleanup if the enclosing action already timed out;
			// the recorded action failure remains authoritative.
			if (!closingServer.replayLifecycle)
				throw new Error("Authoring wait requires the Replay background-work barrier.");
			await closingServer.replayLifecycle.waitForBackgroundWork();
			if (!failureCode) waiting ??= adapter.authoring_waits.first();
		}
		await input.test_hooks?.before_product_close?.();
		await closingServer.close();
		server = undefined;
		activeDb = undefined;
		attestReplayResourceRuntimeQuiescence(input.binding);
		quiescenceProven = true;
		quiescenceAttestation = claimReplayResourceRuntimeQuiescenceAttestation(
			input.binding,
		);
		if (!quiescenceAttestation) {
			throw new Error(
				"Normalized Replay failed to claim its post-close quiescence attestation.",
			);
		}
		await input.test_hooks?.after_product_close?.({
			session_id: snapshotSessionId,
			source_path: snapshotSource,
		});
		frozenValidationSession =
			await reopenSelectedSessionForFrozenExport({
				session_id: snapshotSessionId,
				workspace_root: input.binding.owned_paths.workspace,
				source_path: snapshotSource,
			});
		activeDb = frozenValidationSession.product_db;
		ledger.bindPostQuiescenceProductDb(activeDb);

		// Join the resource observer only after the product writer boundary.
		// Sandbox finalization remains responsible for a fresh final observation
		// and cleanup after the frozen exports are complete.
		await input.binding.stop_observation();
		if (waiting) {
			writeAuthoringModelRequest(input.artifact_directory, waiting);
			writeRuntimeReferenceSources(input.artifact_directory, activeDb, input.scenario_input, waiting);
			writeFileSync(
				join(input.artifact_directory, "authoring-waiting-response.json"),
				`${JSON.stringify(waiting, null, 2)}\n`,
				"utf8",
			);
		}

		const productDbRelativePath = relative(
			input.binding.owned_paths.workspace,
			activeDb.session.db_path,
		);
		report = validateReplayCausality({
			mode: input.mode,
			authoring_yields: adapter.authoring_yields,
			scenario_input: input.scenario_input,
			ledger,
			product_db: activeDb,
			defer_resource_cleanup: true,
			expected_attempt_id: claim.attempt_id,
			...(waiting
				? {
						authoring_waiting_response: waiting,
						authoring_waiting_record:
							adapter.authoring_waits.firstAuthenticatedRecord(),
					}
				: {}),
			recovery_reopen_evidence: recoveryReopenEvidence,
			resource_runtime_binding: input.binding,
			resource_runtime_quiescence_attestation: quiescenceAttestation,
			oracle_runtime_roots: [
				{
					kind: "owned_workspace",
					path: input.binding.owned_paths.workspace,
					content_scanned_files: [
						productDbRelativePath,
						`${productDbRelativePath}-shm`,
						`${productDbRelativePath}-wal`,
					],
					trusted_internal_directory_symlinks: [
						{
							relative_path: ".nimblings",
							target_path: input.binding.owned_paths.session,
						},
					],
				},
				{
					kind: "runtime_artifacts",
					path: input.artifact_directory,
					// These SQLite bytes are covered field-by-field above through the
					// ledger API; raw pages also contain the harness-owned oracle snapshot.
					content_scanned_files: [
						"replay-ledger.sqlite",
						"replay-ledger.sqlite-shm",
						"replay-ledger.sqlite-wal",
					],
				},
			],
		});
		if (input.mode === "authoring" && !waiting && !failureCode && report.ok) {
			ledger.completeSuccessfulAuthoringRun();
		}
		exportReplayLedger({ ledger, output_directory: input.artifact_directory });
		writeCausalLinks({
			report,
			output_directory: input.artifact_directory,
		});
	} catch (error) {
		if (checkpoint) return rejectedCheckpoint(error);
		throw error;
	} finally {
		for (const supervisor of checkpointSupervisors) supervisor.releaseCheckpointFreeze();
		releaseParked();
		snapshotSource ??= activeDb?.session.db_path;
		snapshotSessionId ??= activeDb?.session.session_id;
		await finalizeReplayAttemptArtifacts({
			server,
			binding: input.binding,
			frozen_validation_session: frozenValidationSession,
			snapshot_source: snapshotSource,
			snapshot_session_id: snapshotSessionId,
			artifact_directory: input.artifact_directory,
			ledger,
			quiescence_proven: quiescenceProven,
		});
		server = undefined;
		frozenValidationSession = undefined;
		activeDb = undefined;
		ledger = undefined;
	}

	if (!report)
		throw new Error("Normalized Replay did not produce a causal report.");
	if (
		waiting &&
		authoringWaitingIsSoleIncompleteness({
			report,
			waiting,
			require_final_cleanup: false,
		})
	) {
		return Object.freeze({
			status: "authoring_waiting_response" as const,
			waiting,
			causal_report: report,
		});
	}
	if (waiting)
		return Object.freeze({
			status: "failed" as const,
			failure_code: "authoring_waiting_response_invalid",
			causal_report: report,
		});
	if (failureCode || !report.ok)
		return Object.freeze({
			status: "failed" as const,
			failure_code: failureCode ?? "causal_validation_failed",
			causal_report: report,
		});
	return Object.freeze({ status: "completed" as const, causal_report: report });
}

export function exportProductDbSnapshot(
	input: Readonly<{
		source_path: string;
		destination_path: string;
	}>,
): void {
	const source = new Database(input.source_path, {
		readonly: true,
		strict: true,
	});
	const fileBlobStatement = source.prepare(`
			SELECT artifact_id AS content_id, size_bytes, sha256, storage_path
			FROM artifacts
			WHERE storage_kind = 'file'
			ORDER BY artifact_id
		`);
	const artifactUpdateTriggerStatement = source.prepare(
		"SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'artifacts_no_update'",
	);
	let artifactUpdateTrigger: { sql: string } | undefined;
	try {
		artifactUpdateTrigger = artifactUpdateTriggerStatement.get() as
			| { sql: string }
			| undefined;
	} finally {
		artifactUpdateTriggerStatement.finalize();
	}
	if (!artifactUpdateTrigger?.sql) {
		fileBlobStatement.finalize();
		source.close(true);
		throw new Error(
			"Normalized Artifact snapshot export requires the immutable Artifact trigger.",
		);
	}
	let fileBlobs: Array<{
		content_id: string;
		size_bytes: number;
		sha256: string;
		storage_path: string | null;
	}>;
	try {
		fileBlobs = fileBlobStatement.all() as typeof fileBlobs;
	} finally {
		fileBlobStatement.finalize();
	}
	let failure: unknown;
	try {
		// VACUUM INTO reads the closed database's complete logical state, including
		// final WAL frames, and creates one rollback-journal standalone core.
		source.run("VACUUM INTO ?", [input.destination_path]);
	} catch (error) {
		failure = error;
	}
	try {
		source.close(true);
	} catch (error) {
		failure ??= error;
	}
	if (failure) throw failure;

	const blobRoot = join(dirname(input.destination_path), "artifacts");
	const copiedBlobs: Array<Readonly<{ content_id: string; path: string }>> = [];
	let snapshot: Database | undefined;
	try {
		for (const blob of fileBlobs) {
			if (!blob.storage_path) {
				throw new Error(
					`File-backed Artifact ${blob.content_id} has no storage path.`,
				);
			}
			const shard = blob.content_id.replace(/^artifact_/u, "").slice(0, 2) || "00";
			const destination = join(
				blobRoot,
				shard,
				`${blob.content_id}.artifact`,
			);
			mkdirSync(dirname(destination), { recursive: true });
			copyFileSync(blob.storage_path, destination);
			const bytes = readFileSync(destination);
			if (
				statSync(destination).size !== blob.size_bytes ||
				createHash("sha256").update(bytes).digest("hex") !== blob.sha256
			) {
				throw new Error(
					`Exported Artifact ${blob.content_id} failed integrity verification.`,
				);
			}
			copiedBlobs.push(
				Object.freeze({ content_id: blob.content_id, path: destination }),
			);
		}

		snapshot = new Database(input.destination_path, { strict: true });
		snapshot.exec("BEGIN IMMEDIATE");
		snapshot.exec("DROP TRIGGER artifacts_no_update");
		const update = snapshot.prepare(`
			UPDATE artifacts
			SET storage_path = ?
			WHERE artifact_id = ? AND storage_kind = 'file'
		`);
		try {
			for (const blob of copiedBlobs) {
				const result = update.run(blob.path, blob.content_id);
				if (result.changes !== 1) {
					throw new Error(
						`Exported product DB lost file-backed Artifact ${blob.content_id}.`,
					);
				}
			}
		} finally {
			update.finalize();
		}
		snapshot.exec(artifactUpdateTrigger.sql);
		snapshot.exec("COMMIT");
		snapshot.close(true);
		snapshot = undefined;
	} catch (error) {
		try {
			snapshot?.exec("ROLLBACK");
		} catch {}
		try {
			snapshot?.close(true);
		} catch {}
		if (existsSync(blobRoot)) rmSync(blobRoot, { recursive: true, force: true });
		if (existsSync(input.destination_path)) {
			rmSync(input.destination_path, { recursive: true, force: true });
		}
		throw error;
	}
}

export async function waitForFinalFlowRunState(
	input: Readonly<{
		request(request: AppServerRequest): Promise<unknown>;
		session_id: string;
		flow_run_id: string;
		timeout_ms: number;
		mode?: "authoring" | "strict";
		authoring_waits?: ReplayAuthoringWaitRegistry;
		on_settled?: (status: string) => void;
		monotonic_now?: () => number;
	}>,
): Promise<
	Readonly<{
		status: string;
		deadline: ActionDeadline;
		waiting?: AuthoringWaitingResponse;
	}>
> {
	const deadline = createActionDeadline({
		action_id: `flow-settle:${input.flow_run_id}`,
		timeout_ms: input.timeout_ms,
		monotonic_now: input.monotonic_now,
	});
	let observedAuthoringActiveStatus:
		| "running"
		| "waiting_agent"
		| "waiting_tool"
		| "pausing"
		| undefined;
	let pendingAuthoringWait: Promise<AuthoringWaitingResponse> | undefined;
	let sessionReadBudgetMs = 1_000;
	const waitForNextPoll = async () => {
		const poll = new Promise<Readonly<{ kind: "poll" }>>((resolve) =>
			setTimeout(
				() => resolve(Object.freeze({ kind: "poll" })),
				PUBLIC_READ_POLL_INTERVAL_MS,
			),
		);
		if (!pendingAuthoringWait) {
			await runWithinActionDeadline(deadline, () => poll);
			return undefined;
		}
		const outcome = await runWithinActionDeadline(deadline, () =>
			Promise.race([
				poll,
				pendingAuthoringWait!.then((waiting) =>
					Object.freeze({ kind: "waiting" as const, waiting }),
				),
			]),
		);
		return outcome.kind === "waiting" ? outcome.waiting : undefined;
	};
	const readPage = async (path: string, budgetMs: number) => {
		const readDeadline = createActionDeadline({
			action_id: `flow-settle-read:${input.flow_run_id}`,
			timeout_ms: Math.max(1, Math.min(budgetMs, Math.floor(
				deadline.expires_at - deadline.monotonic_now(),
			))),
			monotonic_now: input.monotonic_now,
		});
		try {
			return await runWithinActionDeadline(readDeadline, (signal) => {
				const page = input.request({ method: "GET", path, signal }).then(
					(value) => Object.freeze({ kind: "page" as const, value }),
					() => Object.freeze({ kind: "failed" as const }),
				);
				return pendingAuthoringWait ? Promise.race([
					page,
					pendingAuthoringWait.then((waiting) =>
						Object.freeze({ kind: "waiting" as const, waiting })),
				]) : page;
			});
		} catch {
			return Object.freeze({ kind: "failed" as const });
		} finally {
			// A winning authoring wait must also release the HTTP read and its timer.
			readDeadline.abort_controller.abort();
		}
	};

	while (true) {
		assertActionDeadline(deadline);
		const registeredBeforeRead =
			input.mode === "authoring" && input.authoring_waits
				? input.authoring_waits.first()
				: undefined;
		if (registeredBeforeRead && observedAuthoringActiveStatus) {
			input.on_settled?.(observedAuthoringActiveStatus);
			return Object.freeze({
				status: observedAuthoringActiveStatus,
				deadline,
				waiting: registeredBeforeRead,
			});
		}
		if (
			!pendingAuthoringWait &&
			observedAuthoringActiveStatus &&
			input.mode === "authoring" &&
			input.authoring_waits
		) {
			pendingAuthoringWait = input.authoring_waits.waitForFirst(
				deadline.abort_controller.signal,
			);
		}
		const pageOutcome = await readPage(
			`/sessions/${input.session_id}`, sessionReadBudgetMs,
		);
		assertActionDeadline(deadline);
		if (pageOutcome.kind === "waiting") {
			if (!observedAuthoringActiveStatus) {
				throw new Error(
					"Normalized Replay authoring wait raced before an active Flow status.",
				);
			}
			input.on_settled?.(observedAuthoringActiveStatus);
			return Object.freeze({
				status: observedAuthoringActiveStatus,
				deadline,
				waiting: pageOutcome.waiting,
			});
		}
		if (pageOutcome.kind === "failed") {
			// Keep the initial hung-read retry, then allow slower valid Session reads.
			sessionReadBudgetMs = Math.min(input.timeout_ms, sessionReadBudgetMs * 2);
			const waiting = await waitForNextPoll();
			if (waiting && observedAuthoringActiveStatus) {
				input.on_settled?.(observedAuthoringActiveStatus);
				return Object.freeze({
					status: observedAuthoringActiveStatus,
					deadline,
					waiting,
				});
			}
			continue;
		}
		const settlementPage = record(pageOutcome.value, "FlowRun settlement page");
		let status = optionalText(settlementPage.flow_status);
		if (!status) {
			if (
				settlementPage.status !== "ok" ||
				settlementPage.kind !== "session" ||
				settlementPage.session_id !== input.session_id ||
				!Array.isArray(settlementPage.active_flow_run_ids) ||
				!Array.isArray(settlementPage.active_flow_runs)
			) {
				throw new Error(
					"Normalized Replay received an invalid public Session settlement page.",
				);
			}
			const activeFlowRun = settlementPage.active_flow_runs.find(
				(candidate) =>
					candidate !== null &&
					typeof candidate === "object" &&
					(candidate as Record<string, unknown>).flow_run_id ===
						input.flow_run_id,
			) as Record<string, unknown> | undefined;
			if (settlementPage.active_flow_run_ids.includes(input.flow_run_id)) {
				if (!activeFlowRun) {
					throw new Error(
						"Normalized Replay public Session settlement identities are inconsistent.",
					);
				}
				status = optionalText(activeFlowRun.status);
			} else {
				// This full product page can take longer than a lightweight poll.
				const terminalPageOutcome = await readPage(
					`/sessions/${input.session_id}/flow-runs/${input.flow_run_id}`,
					deadline.expires_at - deadline.monotonic_now(),
				);
				assertActionDeadline(deadline);
				if (terminalPageOutcome.kind === "waiting") {
					if (!observedAuthoringActiveStatus) {
						throw new Error(
							"Normalized Replay authoring wait raced before an active Flow status.",
						);
					}
					input.on_settled?.(observedAuthoringActiveStatus);
					return Object.freeze({
						status: observedAuthoringActiveStatus,
						deadline,
						waiting: terminalPageOutcome.waiting,
					});
				}
				if (terminalPageOutcome.kind === "failed") {
					const waiting = await waitForNextPoll();
					if (waiting && observedAuthoringActiveStatus) {
						input.on_settled?.(observedAuthoringActiveStatus);
						return Object.freeze({
							status: observedAuthoringActiveStatus,
							deadline,
							waiting,
						});
					}
					continue;
				}
				status = optionalText(
					record(terminalPageOutcome.value, "FlowRun page").flow_status,
				);
			}
		}
		// Tool/child waits and pausing still own live Operations. Closing the
		// product here would cancel them before their normal result boundary.
		const activeStatus =
			status === "running" || status === "waiting_agent" ||
			status === "waiting_tool" || status === "pausing" ? status : undefined;
		const waitingForRuntime = activeStatus !== undefined && activeStatus !== "running";
		if (input.mode === "authoring" && activeStatus) {
			observedAuthoringActiveStatus = activeStatus;
			if (!pendingAuthoringWait && input.authoring_waits) {
				pendingAuthoringWait = input.authoring_waits.waitForFirst(
					deadline.abort_controller.signal,
				);
			}
		}
		const authoringWaits = input.authoring_waits;
		const runningWaiting =
			status === "running" && input.mode === "authoring" && authoringWaits
				? authoringWaits.first()
				: undefined;
		if (runningWaiting) {
			const waiting = await runWithinActionDeadline(
				deadline,
				() => runningWaiting,
			);
			input.on_settled?.("running");
			return Object.freeze({ status: "running", deadline, waiting });
		}
		if (waitingForRuntime && input.mode !== "authoring") {
			await waitForNextPoll();
			continue;
		}
		if (status && status !== "queued" && status !== "running") {
			input.on_settled?.(status);
			const registeredWaiting =
				input.mode === "authoring" && authoringWaits
					? authoringWaits.first()
					: undefined;
			if (
				waitingForRuntime &&
				input.mode === "authoring" &&
				!registeredWaiting
			) {
				const waiting = await waitForNextPoll();
				if (waiting) {
					return Object.freeze({ status, deadline, waiting });
				}
				continue;
			}
			const waiting = registeredWaiting
				? await runWithinActionDeadline(
						deadline,
						() => registeredWaiting,
					)
				: undefined;
			return Object.freeze({
				status,
				deadline,
				...(waiting ? { waiting } : {}),
			});
		}
		const waiting = await waitForNextPoll();
		if (waiting && observedAuthoringActiveStatus) {
			input.on_settled?.(observedAuthoringActiveStatus);
			return Object.freeze({
				status: observedAuthoringActiveStatus,
				deadline,
				waiting,
			});
		}
	}
}

async function requestProduct(
	server: ProductHost,
	request: AppServerRequest,
): Promise<unknown> {
	const requestBody =
		request.body === undefined ? undefined : JSON.stringify(request.body);
	const response = await new Promise<{
		status: number;
		body: string;
	}>((resolve, reject) => {
		const url = new URL(request.path, server.url);
		const chunks: Buffer[] = [];
		let settled = false;
		const socket = connect({
			host: url.hostname,
			port: Number(url.port),
		});
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			request.signal?.removeEventListener("abort", abort);
			socket.destroy();
			reject(error);
		};
		const finishResponse = (socketEnded: boolean) => {
			if (settled) return;
			const raw = Buffer.concat(chunks);
			const headerEnd = raw.indexOf("\r\n\r\n");
			if (headerEnd < 0) {
				if (socketEnded) {
					fail(
						new Error("Normalized AppServer returned an invalid HTTP response."),
					);
				}
				return;
			}
			const head = raw.subarray(0, headerEnd).toString("utf8");
			const [statusLine, ...headerLines] = head.split("\r\n");
			const statusMatch =
				/^HTTP\/1\.[01] ([1-5]\d{2})(?: [\t\x20-\x7e]*)?$/u.exec(
					statusLine ?? "",
				);
			if (!statusMatch) {
				fail(new Error("Normalized AppServer returned an invalid HTTP status."));
				return;
			}
			const status = Number(statusMatch[1]);
			const bodyStart = headerEnd + 4;
			const contentLengthLines = headerLines.filter((line) =>
				/^content-length\b/iu.test(line),
			);
			if (contentLengthLines.length > 1) {
				fail(
					new Error(
						"Normalized AppServer returned ambiguous HTTP content length.",
					),
				);
				return;
			}
			let bodyLength: number | undefined;
			if (contentLengthLines.length === 1) {
				const bodyLengthMatch = /^content-length:\s*(\d+)\s*$/iu.exec(
					contentLengthLines[0]!,
				);
				if (!bodyLengthMatch) {
					fail(
						new Error(
							"Normalized AppServer returned an invalid HTTP content length.",
						),
					);
					return;
				}
				bodyLength = Number(bodyLengthMatch[1]);
			}
			if (
				bodyLength !== undefined &&
				(!Number.isSafeInteger(bodyLength) || bodyLength < 0)
			) {
				fail(
					new Error(
						"Normalized AppServer returned an invalid HTTP content length.",
					),
				);
				return;
			}
			if (bodyLength !== undefined && raw.byteLength - bodyStart < bodyLength) {
				if (socketEnded) {
					fail(
						new Error(
							"Normalized AppServer returned a truncated HTTP response.",
						),
					);
				}
				return;
			}
			if (bodyLength === undefined && !socketEnded) return;
			settled = true;
			request.signal?.removeEventListener("abort", abort);
			socket.destroy();
			resolve({
				status,
				body: raw
					.subarray(
						bodyStart,
						bodyLength === undefined ? undefined : bodyStart + bodyLength,
					)
					.toString("utf8"),
			});
		};
		const abort = () => {
			socket.destroy(
				request.signal?.reason instanceof Error
					? request.signal.reason
					: new Error("Normalized AppServer request aborted."),
			);
		};
		request.signal?.addEventListener("abort", abort, { once: true });
		socket.on("connect", () => {
			const headers = [
				`${request.method} ${url.pathname}${url.search} HTTP/1.1`,
				`Host: ${url.host}`,
				"Accept: application/json",
				"Connection: close",
				...(requestBody === undefined
					? []
					: [
							"Content-Type: application/json",
							`Content-Length: ${Buffer.byteLength(requestBody)}`,
						]),
				"",
				requestBody ?? "",
			];
			socket.write(headers.join("\r\n"));
		});
		socket.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			finishResponse(false);
		});
		socket.on("end", () => {
			finishResponse(true);
		});
		socket.on("error", (error) => {
			fail(error);
		});
		if (request.signal?.aborted) abort();
	});
	const body = JSON.parse(response.body) as unknown;
	if (
		(response.status < 200 || response.status >= 300) &&
		request.method !== "GET" &&
		!(request.expected_rejection_code && body && typeof body === "object" &&
			["rejected", "failed"].includes(String((body as Record<string, unknown>).status)) &&
			((body as Record<string, unknown>).code ?? ((body as Record<string, unknown>).error as Record<string, unknown> | undefined)?.code) === request.expected_rejection_code)
	) {
		throw new ScenarioActionError(
			"APP_SERVER_ACTION_FAILED",
			`AppServer action returned HTTP ${response.status}.`,
		);
	}
	return body;
}

function seedWorkspace(root: string, scenarioInput: LoadedScenarioInput): void {
	for (const file of scenarioInput.scenario.workspace.seed_files) {
		const path = resolveReplayPathWithin(
			root,
			file.relative_path,
			"seed file path",
		);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, file.content, "utf8");
	}
}

async function requestRecord(
	request: (request: AppServerRequest) => Promise<unknown>,
	input: AppServerRequest,
): Promise<Record<string, unknown>> {
	return record(await request(input), `AppServer response for ${input.path}`);
}

function commandEnvelope(
	action: WebUIAction,
	payload: Record<string, unknown>,
): Record<string, unknown> {
	return {
		client_command_id: `normalized_${action.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`,
		payload: Object.fromEntries(
			Object.entries(payload).filter(([, value]) => value !== undefined),
		),
	};
}

function requestedByFor(actionId: string) {
	return {
		actor_id: CAPTAIN_ACTOR_ID,
		conversation_id: CAPTAIN_CONVERSATION_ID,
		turn_id: `turn_${actionId.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`,
	};
}

function assertCommandSucceeded(
	action: WebUIAction,
	response: Record<string, unknown>,
	actionIdentity?: FailedCaptainActionIdentity,
): void {
	if (action.wait_for.kind === "command.result" && action.wait_for.code && response.status === action.wait_for.status &&
		(response.code ?? (response.error as Record<string, unknown> | undefined)?.code) === action.wait_for.code) return;
	if (
		response.status === "applied" ||
		response.status === "completed" ||
		response.status === "accepted" ||
		response.status === "already_applied" ||
		response.status === "ok"
	)
		return;
	throw new ScenarioActionError(
		"APP_SERVER_ACTION_FAILED",
		`Scenario action ${action.action_id} returned a non-success product result.`,
		productErrorFrom(response),
		actionIdentity,
	);
}

function directActionAuthoringWait(
	input: Readonly<{
		error: unknown;
		waits: ReplayAuthoringWaitRegistry;
		scenario_input: LoadedScenarioInput;
		product_db: SessionDbHandle | undefined;
	}>,
): AuthoringWaitingResponse | undefined {
	const error = input.error;
	if (
		!(error instanceof ScenarioActionError) ||
		error.code !== "APP_SERVER_ACTION_FAILED" ||
		error.productError?.code !== "captain_user_message_failed"
	)
		return undefined;
	const first = input.waits.firstAuthenticatedRecord();
	if (
		!first ||
		(error.productError.message !== first.waiting.message &&
			error.productError.message !== MISSING_ROUTE_TERMINAL_MESSAGE) ||
		!input.product_db ||
		!directCaptainWaitMatchesAction({
			error,
			first,
			scenario_input: input.scenario_input,
			product_db: input.product_db,
		})
	)
		throw error;
	return first.waiting;
}

export async function completeAuthoringTimeoutWait(
	input: Readonly<{
		error: unknown;
		boundary: AuthoringTimeoutMissingCallBoundary;
		waits: ReplayAuthoringWaitRegistry;
		ledger: ReplayLedger;
		product_db: SessionDbHandle;
		grace_ms?: number;
	}>,
): Promise<AuthoringWaitingResponse> {
	const controller = new AbortController();
	const graceMs = input.grace_ms ?? AUTHORING_TIMEOUT_CAPTURE_GRACE_MS;
	if (!Number.isSafeInteger(graceMs) || graceMs < 1) throw input.error;
	const timer = setTimeout(() => controller.abort(input.error), graceMs);
	try {
		const record = await input.waits.waitForFirstAuthenticatedRecord(
			controller.signal,
		);
		if (
			input.waits.firstAuthenticatedRecord() !== record ||
			!input.ledger.authoringTimeoutMissingCallMatchesRegistry(
				input.boundary,
				record,
				input.product_db,
			)
		) {
			throw input.error;
		}
		return record.waiting;
	} catch {
		throw input.error;
	} finally {
		clearTimeout(timer);
		if (!controller.signal.aborted) controller.abort(input.error);
	}
}

async function waitForAuthoringActionInterruption(
	input: Readonly<{
		context: ActionTimeoutContext;
		signal: AbortSignal;
		waits: ReplayAuthoringWaitRegistry;
		ledger: ReplayLedger;
		product_db: SessionDbHandle;
	}>,
): Promise<AuthoringWaitingResponse> {
	while (!input.signal.aborted) {
		const record = input.waits.firstAuthenticatedRecord();
		if (record) {
			const waiting = readAuthoringActionWait({context: input.context, record,
				ledger: input.ledger, product_db: input.product_db});
			if (waiting && input.waits.firstAuthenticatedRecord() === record) return waiting;
		}
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				input.signal.removeEventListener("abort", abort);
				resolve();
			}, PUBLIC_READ_POLL_INTERVAL_MS);
			const abort = () => {
				clearTimeout(timer);
				input.signal.removeEventListener("abort", abort);
				reject(
					input.signal.reason ??
						new Error("Normalized authoring action wait was cancelled."),
				);
			};
			input.signal.addEventListener("abort", abort, { once: true });
			if (input.signal.aborted) abort();
		});
	}
	throw (
		input.signal.reason ??
		new Error("Normalized authoring action wait was cancelled.")
	);
}

function directCaptainWaitMatchesAction(
	input: Readonly<{
		error: ScenarioActionError;
		first: NonNullable<
			ReturnType<ReplayAuthoringWaitRegistry["firstAuthenticatedRecord"]>
		>;
		scenario_input: LoadedScenarioInput;
		product_db: SessionDbHandle;
	}>,
): boolean {
	try {
		const identity = input.error.actionIdentity;
		const action = input.scenario_input.actions.find(
			(candidate) => candidate.action_id === identity?.action_id,
		);
		if (!action) return false;
		const expectedIdentity = captainActionIdentity(input.scenario_input, action);
		const expectedRequester = requestedByFor(expectedIdentity.action_id);
		if (
			identity?.action_id !== expectedIdentity.action_id ||
			identity.action_kind !== expectedIdentity.action_kind ||
			identity.action_kind !== "captain.prompt.submit" ||
			identity.session_id !== input.product_db.session.session_id ||
			identity.requested_by.actor_id !== expectedRequester.actor_id ||
			identity.requested_by.conversation_id !==
				expectedRequester.conversation_id ||
			identity.requested_by.turn_id !== expectedRequester.turn_id ||
			input.first.waiting.scenario_id !==
				input.scenario_input.scenario.scenario_id ||
			input.first.coordinate.channel_id !== expectedIdentity.coordinate.channel_id ||
			input.first.coordinate.turn_ordinal !==
				expectedIdentity.coordinate.turn_ordinal ||
			input.first.coordinate.call_ordinal !==
				expectedIdentity.coordinate.call_ordinal ||
			input.first.waiting.coordinate.channel_id !==
				input.first.coordinate.channel_id ||
			input.first.waiting.coordinate.turn_ordinal !==
				input.first.coordinate.turn_ordinal ||
			input.first.waiting.coordinate.call_ordinal !==
				input.first.coordinate.call_ordinal ||
			identity.coordinate.channel_id !== input.first.coordinate.channel_id ||
			identity.coordinate.turn_ordinal !== input.first.coordinate.turn_ordinal ||
			identity.coordinate.call_ordinal !== input.first.coordinate.call_ordinal
		)
			return false;
		const row = input.product_db.sqlite
			.prepare(`
			SELECT
				mc.model_call_id AS operation_id,
				mc.turn_id,
				t.conversation_id AS turn_conversation_id,
				t.actor_id AS turn_actor_id,
				command.client_command_id,
				'model-call:' || mc.model_call_id || ':' ||
					(SELECT MIN(event.event_seq)
					 FROM events event
					 WHERE event.operation_id=mc.model_call_id) AS request_ref
			FROM model_calls mc
			JOIN turns t ON t.turn_id = mc.turn_id
			JOIN commands command ON command.applied_turn_id = t.turn_id
			WHERE mc.model_call_id = ?
		`)
			.get(input.first.model_call_id) as Record<string, unknown> | undefined;
		const requestedBy = identity.requested_by;
		if (
			!row ||
			row.operation_id !== input.first.operation_id ||
			row.client_command_id !==
				(identity.client_command_id ?? `normalized_${identity.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`) ||
			row.request_ref !== input.first.request_ref ||
			row.turn_actor_id !== requestedBy.actor_id ||
			row.turn_conversation_id !== requestedBy.conversation_id
		)
			return false;
		return isAuthenticAuthoringWaitingResponse(input.first.waiting);
	} catch {
		return false;
	}
}

function captainActionIdentity(
	scenarioInput: LoadedScenarioInput,
	action: WebUIAction,
): Pick<
	FailedCaptainActionIdentity,
	"action_id" | "action_kind" | "coordinate"
> {
	const captainChannels = scenarioInput.scenario.channels.filter(
		(channel) => channel.kind === "captain",
	);
	const sourceActions = scenarioInput.scenario.actions.filter(
		(candidate) => candidate.action_id === action.action_id,
	);
	const messages = scenarioInput.conversation.filter(
		(entry) =>
			entry.kind === "message" &&
			entry.entry_id === sourceActions[0]?.message_entry_id,
	);
	const captainChannel = captainChannels[0];
	const message = messages[0];
	if (
		captainChannels.length !== 1 ||
		!captainChannel ||
		sourceActions.length !== 1 ||
		sourceActions[0]?.kind !== "captain.prompt.submit" ||
		messages.length !== 1 ||
		!message ||
		message.channel_id !== captainChannel.channel_id ||
		action.kind !== "captain.prompt.submit" ||
		action.payload.text !== message.content
	) {
		throw new Error("Validated Captain action lost its unique source coordinate.");
	}
	return Object.freeze({
		action_id: action.action_id,
		action_kind: action.kind,
		coordinate: Object.freeze({
			channel_id: message.channel_id,
			turn_ordinal: message.turn_ordinal,
			call_ordinal:
				scenarioInput.model_responses.filter(
					(response) =>
						response.channel_id === message.channel_id &&
						response.turn_ordinal === message.turn_ordinal,
				).length + 1,
		}),
	});
}

function productErrorFrom(
	response: Record<string, unknown>,
): Readonly<{ code?: string; message?: string }> | undefined {
	if (!response.error || typeof response.error !== "object") return undefined;
	const error = response.error as Record<string, unknown>;
	return Object.freeze({
		code: optionalText(error.code),
		message: optionalText(error.message),
	});
}

function resultIdentifier(
	response: Record<string, unknown>,
	key: string,
): string {
	return requiredText(
		record(response.status === "already_applied" ? response.current_ref : response.result_ref, "command result reference")[key],
		key,
	);
}

function targetIdentifier(
	response: Record<string, unknown>,
	key: string,
): string {
	return requiredText(
		record(response.target_ref, "command target_ref")[key],
		key,
	);
}

function requireReference(value: string | undefined, label: string): string {
	if (value) return value;
	throw new ScenarioActionError(
		"ACTION_REFERENCE_UNRESOLVED",
		`${label} reference is unavailable at this action.`,
	);
}

function bindCaptainGraphResult(input: Readonly<{
	scenarioInput: LoadedScenarioInput;
	action: WebUIAction;
	graphId: string;
	graphStates: Map<string, MutableScenarioGraphState>;
	resolveGraphBinding(bindingId: string): string;
}>): MutableScenarioGraphState {
	const existing = [...input.graphStates.values()].filter(
		(state) => state.graph_id === input.graphId,
	);
	if (existing.length === 1) return existing[0]!;
	if (existing.length > 1) {
		throw graphBindingError("One actual Graph was bound more than once.");
	}
	const turnOrdinal = captainTurnOrdinalForAction(
		input.scenarioInput,
		input.action,
	);
	const declarations = input.scenarioInput.scenario.graph_bindings.filter(
		(binding) =>
			binding.source.captain_channel_id === "captain" &&
			binding.source.turn_ordinal === turnOrdinal,
	);
	if (declarations.length === 0) {
		throw graphBindingError(
			"Captain returned a new Graph without one exact Scenario Graph binding.",
		);
	}
	const resolved = declarations.map((binding) => ({
		binding_id: binding.binding_id,
		graph_id: input.resolveGraphBinding(binding.binding_id),
	}));
	if (
		new Set(resolved.map((binding) => binding.binding_id)).size !==
			resolved.length ||
		new Set(resolved.map((binding) => binding.graph_id)).size !== resolved.length
	) {
		throw graphBindingError("Scenario Graph bindings did not resolve one-to-one.");
	}
	for (const binding of resolved) {
		if (
			input.graphStates.has(binding.binding_id) ||
			[...input.graphStates.values()].some(
				(state) => state.graph_id === binding.graph_id,
			)
		) {
			throw graphBindingError("Scenario Graph binding attempted a rebind.");
		}
		input.graphStates.set(binding.binding_id, { ...binding });
	}
	const matched = resolved.filter((binding) => binding.graph_id === input.graphId);
	if (matched.length !== 1) {
		throw graphBindingError(
			"Captain Graph result did not match its exact Scenario Graph binding.",
		);
	}
	return input.graphStates.get(matched[0]!.binding_id)!;
}

function captainTurnOrdinalForAction(
	scenarioInput: LoadedScenarioInput,
	action: WebUIAction,
): number {
	const sourceAction = scenarioInput.scenario.actions.filter(
		(candidate) => candidate.action_id === action.action_id,
	);
	const messages = scenarioInput.conversation.filter(
		(entry) =>
			entry.kind === "message" &&
			entry.entry_id === sourceAction[0]?.message_entry_id,
	);
	if (
		sourceAction.length !== 1 ||
		sourceAction[0]?.kind !== "captain.prompt.submit" ||
		messages.length !== 1 ||
		messages[0]?.channel_id !== "captain"
	) {
		throw graphBindingError("Captain action lost its unique Scenario turn.");
	}
	return messages[0].turn_ordinal;
}

function graphStateForAction(
	action: WebUIAction,
	graphStates: ReadonlyMap<string, MutableScenarioGraphState>,
): MutableScenarioGraphState {
	const bindingId = actionGraphBindingId(action);
	const state = graphStates.get(bindingId);
	if (!state) {
		throw graphBindingError(
			`Scenario Graph binding ${bindingId} was used before its exact ToolResult.`,
		);
	}
	return state;
}

function actionGraphBindingId(action: WebUIAction): string {
	if (!("ref" in action.target)) {
		throw graphBindingError("Action has no Graph-qualified target.");
	}
	const bindingId = referenceGraphBindingId(action.target.ref);
	if (!bindingId) {
		throw graphBindingError("Action target has no Graph binding.");
	}
	return bindingId;
}

function referenceGraphBindingId(
	reference: WebUIReferenceHandle,
): string | undefined {
	switch (reference.type) {
		case "preview":
		case "graph_version":
		case "flow_run":
		case "graph_node":
			return reference.graph_binding_id;
		case "pending_input":
		case "operation":
		case "actor":
		case "guard":
			return referenceGraphBindingId(reference.node);
		case "conversation":
			return reference.scope === "for_actor" ? referenceGraphBindingId(reference.actor) : undefined;
		case "turn":
			return undefined;
		case "file_change":
			return referenceGraphBindingId(reference.operation);
		case "tab":
			return referenceGraphBindingId(reference.target);
		case "session":
			return undefined;
	}
}

function graphBindingError(message: string): ScenarioActionError {
	return new ScenarioActionError(
		"ACTION_REFERENCE_UNRESOLVED",
		message,
	);
}

function assertGraphOwnedPage(
	page: Readonly<Record<string, unknown>>,
	input: Readonly<{
		kind: "GraphPreview" | "GraphVersion" | "FlowRun";
		sessionId: string;
		graphId: string;
		identityKey: "graph_preview_id" | "graph_version_id" | "flow_run_id";
		identity: string;
	}>,
): void {
	if (
		page.status !== "ok" ||
		page.session_id !== input.sessionId ||
		page.graph_id !== input.graphId ||
		page[input.identityKey] !== input.identity
	) {
		throw graphBindingError(
			`${input.kind} public page does not match its exact bound Graph.`,
		);
	}
}

function targetGraphNodeId(action: WebUIAction): string {
	let value: unknown = "ref" in action.target ? action.target.ref : undefined;
	const root = record(value, "action target reference");
	if (root.type === "pending_input") value = root.node;
	else if (root.type === "conversation") value = root.actor;
	if (record(value, "action target reference").type === "actor") {
		value = record(value, "actor target").node;
	}
	const node = record(value, "graph node target");
	if (node.type !== "graph_node") {
		throw new ScenarioActionError(
			"ACTION_REFERENCE_UNRESOLVED",
			"Action target does not resolve to one Graph node.",
		);
	}
	return requiredText(node.name, "graph node name");
}

function messageMode(
	value: unknown,
): "queue" | "interrupt" | "guide" | "continue" {
	return value === "interrupt" || value === "guide" || value === "continue"
		? value
		: "queue";
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ScenarioActionError(
			"APP_SERVER_ACTION_FAILED",
			`${label} is not an object.`,
		);
	}
	return value as Record<string, unknown>;
}

function requiredText(value: unknown, label: string): string {
	if (typeof value === "string" && value.trim().length > 0) return value;
	throw new ScenarioActionError(
		"ACTION_REFERENCE_UNRESOLVED",
		`${label} is missing.`,
	);
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0
		? value
		: undefined;
}

function safeFailureCode(error: unknown): string {
	if (error instanceof ScenarioActionError) return error.code;
	if (error instanceof WaitObservationError) return error.code;
	return "normalized_runtime_failed";
}

/** Visible commands whose actual identity names a declared user Turn or report-handback source. */
export function browserCommandBindsUserTrigger(action: WebUIAction, scenarioInput: LoadedScenarioInput): boolean {
	if (action.kind === "captain.prompt.submit" || action.kind === "reopen_report.send_to_captain" || action.kind === "reopen_report.hand_back" || isCaptainQueueAction(action, scenarioInput)) return true;
	const ref = "ref" in action.target ? action.target.ref : undefined;
	return action.kind === "conversation.message.submit" && action.payload.mode === "queue" &&
		ref?.type === "conversation" && ref.scope === "for_channel" &&
		scenarioInput.scenario.channels.some(channel => channel.channel_id === ref.channel_id && channel.kind === "teammate_direct");
}

/** Public Command/Turn reads select the scope; only real native ToolResults supply preview identity. */
export async function resolveAsyncCaptainGraphPreview(input: {
	db: SessionDbHandle; scenario_input: LoadedScenarioInput; action: WebUIAction;
	request(request: AppServerRequest): Promise<unknown>;
}): Promise<{ result_ref?: Record<string, unknown>; settled: boolean }> {
	let turn: ReturnType<typeof resolveScenarioChannelTurn>;
	try { turn = resolveScenarioChannelTurn(input.db, input.scenario_input, "captain", captainTurnOrdinalForAction(input.scenario_input, input.action)); }
	catch (error) { if (error instanceof ModelCallChannelResolverError && error.code === "LINEAGE_MISSING") return { settled: false }; throw error; }
	const page = await input.request({ method: "GET", path: `/sessions/${input.db.session.session_id}/conversations/${turn.conversation_id}/turns/${turn.turn_id}` }) as ConversationTurnPageDTO;
	if (page.turn_id !== turn.turn_id || page.conversation_id !== turn.conversation_id || page.turn_status !== page.turn.status) throw graphBindingError("Captain Graph observation changed its authenticated Turn.");
	return { result_ref: readCaptainGraphPreview(input.db, page), settled: ["completed", "failed", "cancelled", "interrupted"].includes(page.turn_status) };
}

/** Public Command/Turn reads select the scope; only real native ToolResults supply preview identity. */
export function resolveCaptainCommandTerminal(input: {
	db: SessionDbHandle;
	terminal: CaptainCommandTerminal;
	authoring_failure_message?: string;
}): { result_ref?: Record<string, unknown>; failure_message?: string } {
	const { command, turn } = input.terminal;
	const native = readCommandByIdSync(input.db, command.command_id);
	if (input.db.session.session_id !== turn.session_id || !native ||
		native.command_type !== "captain.send_message" || native.status !== "applied" ||
		native.applied_turn_id !== turn.turn_id || native.target_conversation_id !== turn.conversation_id ||
		native.input_item_id !== turn.turn.input_item_id ||
		native.client_command_id !== turn.turn.input_item?.accepted_client_command_id) {
		throw new Error("Captain native command provenance differs from its public completed Turn.");
	}
	if (turn.turn_status !== "completed") return { failure_message: input.authoring_failure_message };
	return { result_ref: readCaptainGraphPreview(input.db, turn) ?? {
		kind: "conversation_turn", session_id: turn.session_id, conversation_id: turn.conversation_id, turn_id: turn.turn_id,
	} };
}

/** Shared by completed commands and async Captain observations; only native successful tools supply identities. */
function readCaptainGraphPreview(db: SessionDbHandle, turn: ConversationTurnPageDTO): Record<string, unknown> | undefined {
	if (turn.status !== "ok" || turn.kind !== "conversation_turn" || turn.session_id !== db.session.session_id ||
		turn.turn_id !== turn.turn.turn_id || turn.conversation_id !== CAPTAIN_CONVERSATION_ID || turn.turn.conversation_id !== CAPTAIN_CONVERSATION_ID)
		throw graphBindingError("Captain Graph observation is not the exact public Captain Turn.");
	const seen = new Set<string>();
	let resultRef: Record<string, unknown> | undefined;
	for (const item of [...turn.turn.items].sort((a, b) => a.item_ordinal - b.item_ordinal)) {
		if (!item.tool || seen.has(item.tool.tool_invocation_id) ||
			!["tool:graph.create", "tool:graph.update", "tool:graph.restore"].includes(item.tool.tool_id)) continue;
		seen.add(item.tool.tool_invocation_id);
		const invocation = readToolInvocationSync(db, item.tool.tool_invocation_id);
		if (!invocation || invocation.turn_id !== turn.turn_id || invocation.conversation_id !== turn.conversation_id ||
			invocation.actor_id !== CAPTAIN_ACTOR_ID || invocation.tool_id !== item.tool.tool_id || !invocation.source_model_call_id) {
			throw new Error("Captain Graph ToolInvocation is not owned by the exact submitted Turn.");
		}
		if (invocation.operation_status !== "finished" || invocation.outcome !== "success") continue;
		const nativeResult = record(invocation.result_json, "Captain Graph native ToolResult");
		if (nativeResult.ok !== true) throw new Error("Successful Captain Graph operation has no successful native result.");
		const structured = record(nativeResult.structured, "Captain Graph structured result");
		resultRef = {
			kind: "graph_preview", session_id: turn.session_id,
			graph_id: requiredText(structured.graph_id, "native graph_id"),
			graph_preview_id: requiredText(structured.graph_preview_id, "native graph_preview_id"),
		};
	}
	return resultRef;
}


/**
 * Actions whose wait on a Flow status ends early when authoring reaches a missing model response: the
 * missing response is what the author must write next, so waiting out the deadline for it is pointless.
 * An answer to a question is one of them (the branch that asked continues in its own conversation).
 */
export function isAuthoringInterruptibleFlowWait(action: Readonly<{ kind: string; wait_for: Readonly<{ kind: string; status?: string }> }>): boolean {
	return (
		["tool.status", "tool.result", "agent.returned", "notice.delivered", "notice.turn.completed", "conversation.turn.status"].includes(action.wait_for.kind) ||
		(action.kind === "graph.run.start" ||
			action.kind === "flow.continue_from" ||
			action.kind === "conversation.message.submit" ||
			action.kind === "input.answer") &&
		action.wait_for.kind === "flow.status" &&
		(action.wait_for.status === "succeeded" || action.wait_for.status === "waiting_input")
	);
}
