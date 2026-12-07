import { createHash } from "node:crypto";
import { isReplayAsyncWait, type ReplayAsyncWait } from "./scenarioAsyncContracts";

import type { ConversationOwnerDTO } from "../../../../server/conversations/conversationContracts";
import { questionnaireAnswerFromChoices, type QuestionnaireAnswer, type QuestionnaireQuestion } from "../../../../core";
import type { NodeRunAINodeRuntimeDTO } from "../../../../server/flowRuns/flowRunPageContracts";
import type {
	WebUIReferenceHandle,
	WebUIWaitFor,
} from "../webuiActionSchema";

export const PUBLIC_READ_POLL_INTERVAL_MS = 250;

type NormalizedPublicRequest = Readonly<{
	method: "GET" | "POST";
	path: string;
	body?: unknown;
	signal?: AbortSignal;
}>;

export type ActionDeadline = Readonly<{
	action_id: string;
	timeout_ms: number;
	expires_at: number;
	monotonic_now: () => number;
	abort_controller: AbortController;
}>;

export type ActionTimeoutContext = Readonly<{
	action_id: string;
	wait_for: WebUIWaitFor;
	state: WaitState;
	wall_started_at_ms: number;
	wall_expires_at_ms: number;
}>;

type DeadlineAuthority = {
	wall_started_at_ms: number;
	wall_expires_at_ms: number;
	timeout_capture?: {
		context: ActionTimeoutContext;
		capture(
			context: ActionTimeoutContext,
		): unknown;
		attempted: boolean;
	};
};

const deadlineAuthorities = new WeakMap<
	object,
	DeadlineAuthority
>();
const normalizedTimeoutCaptures = new WeakMap<
	object,
	Readonly<{ capture: unknown }>
>();
const waitInterruptions = new WeakMap<
	object,
	Readonly<{ value: unknown }>
>();

export type WaitState = Readonly<{
	session_id: string | null;
	graphs: readonly Readonly<{
		binding_id: string;
		graph_id: string;
		graph_preview_id: string | null;
		graph_version_id: string | null;
		flow_run_id: string | null;
	}>[];
}>;

export type WaitObservation = Readonly<{
	available: boolean;
	request_path: string | null;
	fingerprint: string | null;
	event_seq: number | null;
	flow_status: string | null;
	business_identity: string | null;
}>;
export type RuntimeObserver = (wait: ReplayAsyncWait) => Promise<WaitObservation>;

export type WaitEvidence = Readonly<{
	action_id: string;
	wait_kind: WebUIWaitFor["kind"];
	status: "satisfied";
	attempt_count: number;
	request_path: string | null;
	observation_fingerprint: string | null;
	observed_event_seq: number | null;
	observed_status: string | null;
	business_identity: string | null;
}>;

export class WaitObservationError extends Error {
	readonly code:
		| "ACTION_REFERENCE_UNRESOLVED"
		| "ACTION_WAIT_TIMEOUT"
		| "ACTION_WAIT_UNSATISFIED"
		| "VISUAL_ACTION_HOST_REQUIRED";

	constructor(code: WaitObservationError["code"], message: string) {
		super(message);
		this.name = "NormalizedWaitObservationError";
		this.code = code;
	}
}

export function createActionDeadline(input: Readonly<{
	action_id: string;
	timeout_ms: number;
	monotonic_now?: () => number;
	wall_clock_now?: () => number;
}>): ActionDeadline {
	const monotonicNow = input.monotonic_now ?? (() => performance.now());
	const wallClockNow = input.wall_clock_now ?? (() => Date.now());
	const deadline = Object.freeze({
		action_id: input.action_id,
		timeout_ms: input.timeout_ms,
		expires_at: monotonicNow() + input.timeout_ms,
		monotonic_now: monotonicNow,
		abort_controller: new AbortController(),
	});
	const wallStartedAtMs = wallClockNow();
	deadlineAuthorities.set(deadline, {
		wall_started_at_ms: wallStartedAtMs,
		wall_expires_at_ms: wallStartedAtMs + input.timeout_ms,
	});
	return deadline;
}

export async function runWithinActionDeadline<T>(
	deadline: ActionDeadline,
	operation: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
	assertActionDeadline(deadline);
	const remaining = Math.max(0, deadline.expires_at - deadline.monotonic_now());
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((ignoredResolve, reject) => {
		timer = setTimeout(() => {
			deadline.abort_controller.abort();
			reject(actionTimeoutError(deadline));
		}, remaining);
	});
	try {
		const result = await Promise.race([
			Promise.resolve().then(() => operation(deadline.abort_controller.signal)),
			timeout,
		]);
		assertActionDeadline(deadline);
		return result;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export function assertActionDeadline(
	deadline: ActionDeadline,
): void {
	if (!deadlineAuthorities.has(deadline)) {
		throw new Error("Normalized action deadline was not issued by its authority.");
	}
	if (
		deadline.abort_controller.signal.aborted ||
		deadline.monotonic_now() >= deadline.expires_at
	) {
		deadline.abort_controller.abort();
		throw actionTimeoutError(deadline);
	}
}

export async function captureWaitObservation(input: Readonly<{
	observe_runtime?: RuntimeObserver;
	wait_for: WebUIWaitFor;
	state: WaitState;
	request(request: NormalizedPublicRequest): Promise<unknown>;
	deadline?: ActionDeadline;
}>): Promise<WaitObservation> {
	if (input.deadline) assertActionDeadline(input.deadline);
	if (isReplayAsyncWait(input.wait_for)) {
		if (!input.observe_runtime) throw new WaitObservationError("ACTION_REFERENCE_UNRESOLVED", "Async waits require the selected product database observer.");
		return input.observe_runtime(input.wait_for);
	}
	if (
		input.wait_for.kind === "none" ||
		input.wait_for.kind === "command.result" ||
		input.wait_for.kind === "ui.visible" ||
		input.wait_for.kind === "ui.hidden"
	) {
		return emptyObservation();
	}
	if (input.wait_for.kind === "flow.status") {
		return observeFlowStatus(input.wait_for, input.state, input.request, input.deadline);
	}
	const reference = input.wait_for.kind === "event_seq.at_least"
		? input.wait_for.flow_run
		: input.wait_for.reference;
	return observeReference(reference, input.state, input.request, input.deadline);
}

export async function waitForObservation(input: Readonly<{
	observe_runtime?: RuntimeObserver;
	action_id: string;
	wait_for: WebUIWaitFor;
	timeout_ms: number;
	state: WaitState;
	request(request: NormalizedPublicRequest): Promise<unknown>;
	command_response?: Readonly<Record<string, unknown>>;
	baseline?: WaitObservation;
	execute_visual_wait?: () => void | Promise<void>;
	visual_wait_already_observed?: boolean;
	monotonic_now?: () => number;
	wall_clock_now?: () => number;
	retry_delay?: (milliseconds: number) => Promise<void>;
	deadline?: ActionDeadline;
	capture_action_timeout?: (
		context: ActionTimeoutContext,
	) => unknown;
	wait_for_action_interruption?: (
		context: ActionTimeoutContext,
		signal: AbortSignal,
	) => Promise<unknown>;
}>): Promise<WaitEvidence> {
	const waitFor = input.wait_for;
	const deadline = input.deadline ?? createActionDeadline({
		action_id: input.action_id,
		timeout_ms: input.timeout_ms,
		monotonic_now: input.monotonic_now,
		wall_clock_now: input.wall_clock_now,
	});
	assertActionDeadline(deadline);
	if (input.capture_action_timeout) {
		bindActionTimeoutCapture(deadline, {
			action_id: input.action_id,
			wait_for: input.wait_for,
			state: input.state,
			capture: input.capture_action_timeout,
		});
	}
	if (waitFor.kind === "none") {
		return completeWaitEvidence(
			deadline,
			evidence(input.action_id, waitFor.kind, 0, emptyObservation()),
		);
	}
	if (waitFor.kind === "command.result") {
		const actual = input.command_response?.status;
		const error = input.command_response?.error as Record<string, unknown> | undefined;
		if (actual !== waitFor.status || waitFor.code !== undefined && (input.command_response?.code ?? error?.code) !== waitFor.code) {
			throw new WaitObservationError(
				"ACTION_WAIT_UNSATISFIED",
				`Action ${input.action_id} required command status ${waitFor.status}, received ${String(actual)}.`,
			);
		}
		return completeWaitEvidence(
			deadline,
			evidence(input.action_id, waitFor.kind, 1, {
				...emptyObservation(),
				available: true,
				flow_status: waitFor.status,
			}),
		);
	}
	if (waitFor.kind === "ui.visible" || waitFor.kind === "ui.hidden") {
		if (!input.visual_wait_already_observed) {
			if (!input.execute_visual_wait) {
				throw new WaitObservationError(
					"VISUAL_ACTION_HOST_REQUIRED",
					`Action ${input.action_id} has ${waitFor.kind}, which requires the browser-owned visual action host.`,
				);
			}
			await runWithinActionDeadline(
				deadline,
				() => input.execute_visual_wait!(),
			);
		}
		assertActionDeadline(deadline);
		return completeWaitEvidence(
			deadline,
			evidence(input.action_id, waitFor.kind, 1, {
				...emptyObservation(),
				available: true,
			}),
		);
	}

	const interruption = input.wait_for_action_interruption
		? beginWaitInterruption(
				deadline,
				actionContext(deadline, input),
				input.wait_for_action_interruption,
			)
		: undefined;
	const retry = input.retry_delay ?? delay;
	let attempts = 0;
	try {
		while (true) {
			assertActionDeadline(deadline);
			attempts += 1;
			const observation = interruption
				? await interruptibleObservation({
						observe_runtime: input.observe_runtime,
						wait_for: waitFor,
						state: input.state,
						request: input.request,
						deadline,
						baseline: input.baseline,
						interruption,
					})
				: await captureWaitObservation({
						observe_runtime: input.observe_runtime,
						wait_for: waitFor,
						state: input.state,
						request: input.request,
						deadline,
					});
			assertActionDeadline(deadline);
			if (observationSatisfies(waitFor, observation, input.baseline)) {
				return completeWaitEvidence(
					deadline,
					evidence(input.action_id, waitFor.kind, attempts, observation),
				);
			}
			const remaining = deadline.expires_at - deadline.monotonic_now();
			if (remaining <= 0) {
				throw actionTimeoutError(deadline);
			}
			await runWithinActionDeadline(
				deadline,
				() =>
					retry(
						Math.max(
							0,
							Math.min(PUBLIC_READ_POLL_INTERVAL_MS, remaining),
						),
					),
			);
		}
	} finally {
		await interruption?.stop();
	}
}

type WaitInterruptionOutcome =
	| Readonly<{ kind: "interrupted"; value: unknown }>
	| Readonly<{ kind: "interruption_failed"; error: unknown }>;

type WaitInterruption = Readonly<{
	outcome: Promise<WaitInterruptionOutcome>;
	stop(): Promise<void>;
}>;

function beginWaitInterruption(
	deadline: ActionDeadline,
	context: ActionTimeoutContext,
	wait: (
		context: ActionTimeoutContext,
		signal: AbortSignal,
	) => Promise<unknown>,
): WaitInterruption {
	const controller = new AbortController();
	const stopReason = new Error("Normalized action wait observation completed.");
	const abort = () => controller.abort(deadline.abort_controller.signal.reason);
	deadline.abort_controller.signal.addEventListener("abort", abort, { once: true });
	const outcome = wait(context, controller.signal).then(
		(value) => Object.freeze({ kind: "interrupted" as const, value }),
		(error) => Object.freeze({ kind: "interruption_failed" as const, error }),
	);
	return Object.freeze({
		outcome,
		async stop() {
			deadline.abort_controller.signal.removeEventListener("abort", abort);
			if (!controller.signal.aborted) controller.abort(stopReason);
			await outcome;
		},
	});
}

async function interruptibleObservation(input: Readonly<{
	observe_runtime?: RuntimeObserver;
	wait_for: WebUIWaitFor;
	state: WaitState;
	request(request: NormalizedPublicRequest): Promise<unknown>;
	deadline: ActionDeadline;
	baseline?: WaitObservation;
	interruption: WaitInterruption;
}>): Promise<WaitObservation> {
	const pollController = new AbortController();
	const abortPoll = () =>
		pollController.abort(input.deadline.abort_controller.signal.reason);
	input.deadline.abort_controller.signal.addEventListener("abort", abortPoll, {
		once: true,
	});
	const observation = captureWaitObservation({
		observe_runtime: input.observe_runtime,
		wait_for: input.wait_for,
		state: input.state,
		request: (request) =>
			input.request({ ...request, signal: pollController.signal }),
		deadline: input.deadline,
	}).then(
		(value) => Object.freeze({ kind: "observed" as const, value }),
		(error) => Object.freeze({ kind: "observation_failed" as const, error }),
	);
	try {
		const winner = await Promise.race([observation, input.interruption.outcome]);
		if (winner.kind === "observed") return winner.value;
		if (winner.kind === "observation_failed") throw winner.error;
		if (winner.kind === "interruption_failed") {
			pollController.abort(winner.error);
			await observation;
			throw winner.error;
		}

		let settleTimer: ReturnType<typeof setTimeout> | undefined;
		const settled = await Promise.race([
			observation,
			new Promise<Readonly<{ kind: "pending" }>>((resolve) => {
				settleTimer = setTimeout(
					() => resolve(Object.freeze({ kind: "pending" as const })),
					0,
				);
			}),
		]);
		if (settleTimer !== undefined) clearTimeout(settleTimer);
		if (
			settled.kind === "observed" &&
			observationSatisfies(input.wait_for, settled.value, input.baseline)
		) {
			return settled.value;
		}

		pollController.abort(new Error("Normalized action wait was interrupted."));
		const joined = await observation;
		if (
			joined.kind === "observed" &&
			observationSatisfies(input.wait_for, joined.value, input.baseline)
		) {
			return joined.value;
		}
		if (joined.kind === "observation_failed") throw joined.error;
		throw waitInterruptionError(winner.value);
	} finally {
		input.deadline.abort_controller.signal.removeEventListener("abort", abortPoll);
	}
}

async function observeFlowStatus(
	waitFor: Extract<WebUIWaitFor, { kind: "flow.status" }>,
	state: WaitState,
	request: (request: NormalizedPublicRequest) => Promise<unknown>,
	deadline?: ActionDeadline,
): Promise<WaitObservation> {
	const sessionId = state.session_id;
	if (!sessionId) return emptyObservation();
	const graph = boundGraphState(waitFor.flow_run.graph_binding_id, state);
	const flowRunId = graph.flow_run_id;
	if (!flowRunId) return emptyObservation();
	let path = `/sessions/${sessionId}`;
	const unavailable = () => ({ ...emptyObservation(), request_path: path });
	const read = async () => {
		try {
			return asRecord(deadline
				? await runWithinActionDeadline(deadline,
					(signal) => request({ method: "GET", path, signal }))
				: await request({ method: "GET", path }));
		} catch (error) {
			if (error instanceof WaitObservationError) throw error;
			return undefined;
		}
	};
	const session = await read();
	if (session?.status !== "ok" || session.kind !== "session" ||
		session.session_id !== sessionId || !Array.isArray(session.active_flow_run_ids) ||
		!Array.isArray(session.active_flow_runs)) return unavailable();
	const activeIds = session.active_flow_run_ids.filter((id) => id === flowRunId);
	const activeFlowRuns = session.active_flow_runs.map(asRecord)
		.filter((flowRun) => flowRun?.flow_run_id === flowRunId);
	let status: unknown;
	if (activeIds.length || activeFlowRuns.length) {
		const flowRun = activeFlowRuns[0];
		if (activeIds.length !== 1 || activeFlowRuns.length !== 1 ||
			flowRun?.graph_id !== graph.graph_id) return unavailable();
		status = flowRun.status;
	} else {
		// Session DTOs contain active runs only. As in the final settlement
		// barrier, read the exact run once it leaves that list (including races).
		path = `/sessions/${sessionId}/flow-runs/${flowRunId}`;
		const flowRun = await read();
		if (flowRun?.status !== "ok" || flowRun.kind !== "flow_run" ||
			flowRun.session_id !== sessionId || flowRun.graph_id !== graph.graph_id ||
			flowRun.flow_run_id !== flowRunId) return unavailable();
		status = flowRun.flow_status;
	}
	if (typeof status !== "string" || !status) return unavailable();
	// A status wait never needs embedded Graph source or timeline fingerprints.
	// Other wait kinds retain the complete public DTO observation below.
	return Object.freeze({
		available: true,
		request_path: path,
		fingerprint: fingerprint({ session_id: sessionId, graph_id: graph.graph_id,
			flow_run_id: flowRunId, flow_status: status }),
		event_seq: null,
		flow_status: status,
		business_identity: flowRunId,
	});
}

async function observeReference(
	reference: WebUIReferenceHandle,
	state: WaitState,
	request: (request: NormalizedPublicRequest) => Promise<unknown>,
	deadline?: ActionDeadline,
): Promise<WaitObservation> {
	if (reference.type === "tab") {
		return observeReference(reference.target, state, request, deadline);
	}
	const resolved = resolveReferenceRequest(reference, state);
	if (!resolved) return emptyObservation();
	let raw: unknown;
	try {
		raw = deadline
			? await runWithinActionDeadline(
					deadline,
					(signal) => request({ method: "GET", path: resolved.path, signal }),
				)
			: await request({ method: "GET", path: resolved.path });
	} catch (error) {
		if (error instanceof WaitObservationError) throw error;
		return { ...emptyObservation(), request_path: resolved.path };
	}
	const body = asRecord(raw);
	if (!body || body.status !== "ok" || !resolved.matchesPage(body)) {
		return { ...emptyObservation(), request_path: resolved.path };
	}
	if (reference.type === "pending_input") {
		const pending = await readPendingInputReference({
			flow_page: body,
			session_id: state.session_id!,
			graph_node_id: reference.node.name,
			request: (read) => deadline
				? runWithinActionDeadline(deadline, (signal) => request({ ...read, signal }))
				: request(read),
		});
		return Object.freeze({
			available: pending.input_request_id !== null,
			request_path: pending.path,
			fingerprint: fingerprint({ flow: body, conversation: pending.page }),
			event_seq: maxEventSeq(pending.page),
			flow_status: typeof body.flow_status === "string" ? body.flow_status : null,
			business_identity: pending.input_request_id,
		});
	}
	const matched = resolved.matchBusiness(body);
	return Object.freeze({
		available: matched.available,
		request_path: resolved.path,
		fingerprint: fingerprint(body),
		event_seq: maxEventSeq(body),
		flow_status: typeof body.flow_status === "string" ? body.flow_status : null,
		business_identity: matched.identity,
	});
}

type ResolvedReferenceRequest = Readonly<{
	path: string;
	matchesPage(body: Record<string, unknown>): boolean;
	matchBusiness(body: Record<string, unknown>): {
		available: boolean;
		identity: string | null;
	};
}>;

function resolveReferenceRequest(
	reference: WebUIReferenceHandle,
	state: WaitState,
): ResolvedReferenceRequest | null {
	if (reference.type === "tab") {
		return resolveReferenceRequest(reference.target, state);
	}
	const sessionId = state.session_id;
	if (!sessionId) return null;
	if (reference.type === "session") {
		return pageReference(
			`/sessions/${sessionId}`,
			(body) => body.session_id === sessionId && body.kind === "session",
			() => ({ available: true, identity: sessionId }),
		);
	}
	if (reference.type === "preview") {
		const graph = boundGraphState(reference.graph_binding_id, state);
		const previewId = graph.graph_preview_id;
		if (!previewId) return null;
		return pageReference(
			`/sessions/${sessionId}/graph-previews/${previewId}`,
			(body) =>
				body.session_id === sessionId &&
				body.graph_id === graph.graph_id &&
				body.graph_preview_id === previewId,
			() => ({ available: true, identity: previewId }),
		);
	}
	if (reference.type === "graph_version") {
		const graph = boundGraphState(reference.graph_binding_id, state);
		const versionId = graph.graph_version_id;
		if (!versionId) return null;
		return pageReference(
			`/sessions/${sessionId}/graph-versions/${versionId}`,
			(body) =>
				body.session_id === sessionId &&
				body.graph_id === graph.graph_id &&
				body.graph_version_id === versionId,
			() => ({ available: true, identity: versionId }),
		);
	}
	const graphBindingId = graphBindingIdForReference(reference);
	if (!graphBindingId) return null;
	const graph = boundGraphState(graphBindingId, state);
	const flowRunId = graph.flow_run_id;
	if (!flowRunId) return null;
	const flowPath = `/sessions/${sessionId}/flow-runs/${flowRunId}`;
	const matchesFlow = (body: Record<string, unknown>) =>
		body.kind === "flow_run" &&
		body.session_id === sessionId &&
		body.graph_id === graph.graph_id &&
		body.flow_run_id === flowRunId;
	if (reference.type === "flow_run") {
		return pageReference(
			flowPath,
			matchesFlow,
			() => ({ available: true, identity: flowRunId }),
		);
	}
	if (reference.type === "graph_node") {
		return pageReference(flowPath, matchesFlow, (body) => {
			const match = findRecord(body, (candidate) =>
				candidate.graph_node_id === reference.name,
			);
			return { available: Boolean(match), identity: match ? reference.name : null };
		});
	}
	if (reference.type === "actor") {
		const nodeId = reference.node.name;
		return pageReference(flowPath, matchesFlow, (body) => {
			const node = findRecord(body, (candidate) =>
				candidate.graph_node_id === nodeId && containsStringKey(candidate, "actor_id"),
			);
			const actorId = node ? findStringKey(node, "actor_id") : undefined;
			return { available: Boolean(actorId), identity: actorId ?? null };
		});
	}
	if (reference.type === "conversation" && reference.scope === "for_actor") {
		const nodeId = reference.actor.node.name;
		return pageReference(flowPath, matchesFlow, (body) => {
			const node = findRecord(body, (candidate) =>
				candidate.graph_node_id === nodeId && containsStringKey(candidate, "conversation_id"),
			);
			const conversationId = node ? findStringKey(node, "conversation_id") : undefined;
			return { available: Boolean(conversationId), identity: conversationId ?? null };
		});
	}
	if (reference.type === "pending_input") {
		return pageReference(flowPath, matchesFlow, () => ({ available: false, identity: null }));
	}
	if (reference.type === "operation" || reference.type === "file_change") {
		const operation = reference.type === "operation" ? reference : reference.operation;
		return pageReference(flowPath, matchesFlow, (body) => {
			const match = findRecord(body, (candidate) =>
				typeof candidate.operation_id === "string" &&
				candidate.operation_kind === operation.operation_kind &&
				containsExactValue(candidate, "graph_node_id", operation.node.name),
			);
			return {
				available: Boolean(match),
				identity: typeof match?.operation_id === "string" ? match.operation_id : null,
			};
		});
	}
	if (reference.type === "guard") {
		return pageReference(flowPath, matchesFlow, (body) => {
			const match = findRecord(body, (candidate) =>
				typeof candidate.guard_check_id === "string" &&
				candidate.graph_node_id === reference.node.name,
			);
			return {
				available: Boolean(match),
				identity: typeof match?.guard_check_id === "string" ? match.guard_check_id : null,
			};
		});
	}
	return null;
}

// Callers first verify the public page's bound Session, Graph and FlowRun.
export function normalizedAINode(
	page: Readonly<Record<string, unknown>>,
	graphNodeId: string,
): { node_run_id: string; ai_node_runtime?: NodeRunAINodeRuntimeDTO } {
	const nodes = Array.isArray(page.nodes)
		? page.nodes.map(asRecord).filter((node) => node?.graph_node_id === graphNodeId)
		: [];
	const node = nodes[0];
	if (nodes.length !== 1 || !node || !referenceText(node.node_run_id)) {
		throw inputReferenceError("Graph node does not resolve to exactly one NodeRun.");
	}
	return {
		node_run_id: node.node_run_id,
		ai_node_runtime: asRecord(node.ai_node_runtime) as NodeRunAINodeRuntimeDTO | undefined,
	};
}

export async function readPendingInputReference(input: Readonly<{
	flow_page: Readonly<Record<string, unknown>>;
	session_id: string;
	graph_node_id: string;
	request(request: NormalizedPublicRequest): Promise<unknown>;
}>): Promise<{ input_request_id: string | null; path: string; page: Record<string, unknown>; questions?: QuestionnaireQuestion[] }> {
	const node = normalizedAINode(input.flow_page, input.graph_node_id);
	const runtime = node.ai_node_runtime;
	const conversationId = runtime?.conversation_id;
	const turnId = runtime?.turn_id;
	if (!referenceText(conversationId) || !referenceText(turnId)) {
		throw inputReferenceError("NodeRun has no current Conversation and Turn.");
	}
	const query = new URLSearchParams({ node_run_id: node.node_run_id, graph_node_id: input.graph_node_id });
	const path = `/sessions/${input.session_id}/conversations/${encodeURIComponent(conversationId)}?${query}`;
	const page = asRecord(await input.request({ method: "GET", path }));
	const conversation = asRecord(page?.conversation);
	if (!page || page.status !== "ok" || page.kind !== "conversation" ||
		page.session_id !== input.session_id || page.conversation_id !== conversationId ||
		conversation?.conversation_id !== conversationId ||
		!matchesInputOwner(conversation?.owner, runtime?.actor_id)) {
		throw inputReferenceError("Input Conversation does not match its owning NodeRun.");
	}
	const turns = Array.isArray(page.recent_turns)
		? page.recent_turns.map(asRecord).filter((turn) => turn?.turn_id === turnId)
		: [];
	const turn = turns[0];
	if (turns.length !== 1 || !turn || turn.conversation_id !== conversationId ||
		turn.node_run_id !== node.node_run_id || !matchesInputOwner(turn.actor, runtime?.actor_id) ||
		!Array.isArray(turn.dependencies) || !Array.isArray(page.pending_input_requests)) {
		throw inputReferenceError("Input Turn is missing, ambiguous or belongs to another NodeRun.");
	}
	const dependencies = turn.dependencies.map(asRecord).filter((dependency) =>
		dependency?.kind === "input_request" && dependency.status === "pending",
	);
	if (dependencies.length === 0) return { input_request_id: null, path, page };
	if (dependencies.length !== 1 || !referenceText(dependencies[0]?.input_request_id)) {
		throw inputReferenceError("Current Turn does not have exactly one pending Input.");
	}
	const requestId = dependencies[0]!.input_request_id as string;
	const pending = page.pending_input_requests.map(asRecord).filter((candidate) =>
		candidate?.input_request_id === requestId,
	);
	if (pending.length !== 1 || pending[0]?.status !== "pending" ||
		pending[0]?.source_kind !== "conversation" || pending[0]?.has_answer !== false) {
		throw inputReferenceError("Current Turn Input is missing from the pending Conversation inputs.");
	}
	const questions = Array.isArray(pending[0]?.questions) ? pending[0].questions as QuestionnaireQuestion[] : undefined;
	return { input_request_id: requestId, path, page, ...(questions ? { questions } : {}) };
}

/**
 * The answer the product's Input form sends for one Scenario user message: the text itself for a
 * prompt; for a questionnaire, the option whose label is that text, otherwise Other with the text.
 * The browser action host picks the same choice, so both paths issue the same command.
 */
export function assertQuestionnaireSupported(count: number): void {
	if (count !== 1) throw inputReferenceError(`A Scenario answer is one user message, but the questionnaire asks ${count} questions.`);
}

export function normalizedInputAnswer(questions: readonly QuestionnaireQuestion[] | undefined, text: string): string | QuestionnaireAnswer {
	if (!questions?.length) return text;
	assertQuestionnaireSupported(questions.length);
	const question = questions[0]!;
	const option = question.options.find((candidate) => candidate.label === text);
	const answer = questionnaireAnswerFromChoices(questions, {
		[question.id]: option ? { kind: "option", label: option.label } : { kind: "other", text },
	});
	if (!answer) throw inputReferenceError("The Scenario answer is empty.");
	return answer;
}

function referenceText(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function matchesInputOwner(value: unknown, actorId: string | undefined): boolean {
	const owner = asRecord(value) as ConversationOwnerDTO | undefined;
	return referenceText(actorId)
		? owner?.kind === "actor" && owner.actor_id === actorId
		: owner?.kind === "default_ai_node" && owner.discriminator === "actor_default_ai_node";
}

function inputReferenceError(message: string): WaitObservationError {
	return new WaitObservationError("ACTION_REFERENCE_UNRESOLVED", message);
}

function boundGraphState(
	bindingId: string,
	state: WaitState,
): WaitState["graphs"][number] {
	const matches = state.graphs.filter(
		(graph) => graph.binding_id === bindingId,
	);
	if (
		matches.length !== 1 ||
		state.graphs.filter((graph) => graph.graph_id === matches[0]?.graph_id)
			.length !== 1
	) {
		throw new WaitObservationError(
			"ACTION_REFERENCE_UNRESOLVED",
			`Scenario Graph binding ${bindingId} is unavailable or ambiguous.`,
		);
	}
	return matches[0]!;
}

function graphBindingIdForReference(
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
			return graphBindingIdForReference(reference.node);
		case "conversation":
			return reference.scope === "for_actor" ? graphBindingIdForReference(reference.actor) : undefined;
		case "turn": return undefined;
		case "file_change":
			return graphBindingIdForReference(reference.operation);
		case "tab":
			return graphBindingIdForReference(reference.target);
		case "session":
			return undefined;
	}
}

function pageReference(
	path: string,
	matchesPage: ResolvedReferenceRequest["matchesPage"],
	matchBusiness: ResolvedReferenceRequest["matchBusiness"],
): ResolvedReferenceRequest {
	return Object.freeze({ path, matchesPage, matchBusiness });
}

function observationSatisfies(
	waitFor: WebUIWaitFor,
	observation: WaitObservation,
	baseline?: WaitObservation,
): boolean {
	if (!observation.available) return false;
	switch (waitFor.kind) {
		case "tool.result":
		case "agent.returned":
		case "tool.status":
		case "notice.delivered":
		case "notice.turn.completed":
		case "conversation.turn.status": return true;
		case "business_ref.available": return true;
		case "read_model.changed":
			return observation.fingerprint !== (baseline?.fingerprint ?? null);
		case "event_seq.at_least":
			return observation.event_seq !== null && observation.event_seq >= waitFor.value;
		case "flow.status": return observation.flow_status === waitFor.status;
		case "none":
		case "command.result":
		case "ui.visible":
		case "ui.hidden":
			return false;
	}
}

function evidence(
	actionId: string,
	waitKind: WebUIWaitFor["kind"],
	attemptCount: number,
	observation: WaitObservation,
): WaitEvidence {
	return Object.freeze({
		action_id: actionId,
		wait_kind: waitKind,
		status: "satisfied" as const,
		attempt_count: attemptCount,
		request_path: observation.request_path,
		observation_fingerprint: observation.fingerprint,
		observed_event_seq: observation.event_seq,
		observed_status: observation.flow_status,
		business_identity: observation.business_identity,
	});
}

function emptyObservation(): WaitObservation {
	return Object.freeze({
		available: false,
		request_path: null,
		fingerprint: null,
		event_seq: null,
		flow_status: null,
		business_identity: null,
	});
}

function maxEventSeq(value: unknown): number | null {
	let maximum: number | null = null;
	visit(value, (candidate, key) => {
		if ((key === "event_seq" || key === "last_event_seq" || key === "newest_event_seq") &&
			typeof candidate === "number" && Number.isSafeInteger(candidate)) {
			maximum = maximum === null ? candidate : Math.max(maximum, candidate);
		}
	});
	return maximum;
}

function fingerprint(value: unknown): string {
	return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function findRecord(
	value: unknown,
	predicate: (candidate: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
	if (Array.isArray(value)) {
		for (const child of value) {
			const found = findRecord(child, predicate);
			if (found) return found;
		}
		return undefined;
	}
	const candidate = asRecord(value);
	if (!candidate) return undefined;
	if (predicate(candidate)) return candidate;
	for (const child of Object.values(candidate)) {
		const found = findRecord(child, predicate);
		if (found) return found;
	}
	return undefined;
}

function containsStringKey(value: unknown, key: string): boolean {
	return Boolean(findStringKey(value, key));
}

function findStringKey(value: unknown, key: string): string | undefined {
	let found: string | undefined;
	visit(value, (candidate, candidateKey) => {
		if (!found && candidateKey === key && typeof candidate === "string") found = candidate;
	});
	return found;
}

function containsExactValue(value: unknown, key: string, expected: string): boolean {
	let found = false;
	visit(value, (candidate, candidateKey) => {
		if (candidateKey === key && candidate === expected) found = true;
	});
	return found;
}

function visit(
	value: unknown,
	visitor: (candidate: unknown, key: string | null) => void,
	key: string | null = null,
): void {
	visitor(value, key);
	if (Array.isArray(value)) {
		for (const child of value) visit(child, visitor);
		return;
	}
	const object = asRecord(value);
	if (!object) return;
	for (const [childKey, child] of Object.entries(object)) visit(child, visitor, childKey);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function actionTimeoutError(
	deadline: ActionDeadline,
): WaitObservationError {
	const error = new WaitObservationError(
		"ACTION_WAIT_TIMEOUT",
		`Action ${deadline.action_id} exceeded its hard ${deadline.timeout_ms}ms deadline.`,
	);
	const authority = deadlineAuthorities.get(deadline);
	const timeoutCapture = authority?.timeout_capture;
	if (timeoutCapture && !timeoutCapture.attempted) {
		timeoutCapture.attempted = true;
		try {
			const capture = timeoutCapture.capture(timeoutCapture.context);
			if (capture !== undefined) {
				normalizedTimeoutCaptures.set(error, Object.freeze({ capture }));
			}
		} catch {
			// The original timeout remains authoritative when capture fails.
		}
	}
	return error;
}

function completeWaitEvidence(
	deadline: ActionDeadline,
	value: WaitEvidence,
): WaitEvidence {
	const timeoutCapture =
		deadlineAuthorities.get(deadline)?.timeout_capture;
	if (timeoutCapture) timeoutCapture.attempted = true;
	return value;
}

export function claimActionTimeoutCapture<T>(
	error: unknown,
): T | undefined {
	if (!error || typeof error !== "object") return undefined;
	const state = normalizedTimeoutCaptures.get(error);
	if (!state) return undefined;
	normalizedTimeoutCaptures.delete(error);
	return state.capture as T;
}

export function claimActionWaitInterruption<T>(
	error: unknown,
): T | undefined {
	if (!error || typeof error !== "object") return undefined;
	const state = waitInterruptions.get(error);
	if (!state) return undefined;
	waitInterruptions.delete(error);
	return state.value as T;
}

function waitInterruptionError(value: unknown): Error {
	const error = new Error("Normalized action wait was intentionally interrupted.");
	error.name = "NormalizedActionWaitInterruption";
	waitInterruptions.set(error, Object.freeze({ value }));
	return error;
}

function bindActionTimeoutCapture(
	deadline: ActionDeadline,
	input: Readonly<{
		action_id: string;
		wait_for: WebUIWaitFor;
		state: WaitState;
		capture(context: ActionTimeoutContext): unknown;
	}>,
): void {
	const authority = deadlineAuthorities.get(deadline);
	if (!authority) {
		throw new Error("Normalized action deadline was not issued by its authority.");
	}
	if (authority.timeout_capture) {
		throw new Error("Normalized action deadline timeout context was rebound.");
	}
	if (input.action_id !== deadline.action_id) {
		throw new Error("Normalized action timeout context has the wrong action.");
	}
	authority.timeout_capture = {
		context: actionContext(deadline, input),
		capture: input.capture,
		attempted: false,
	};
}

function actionContext(
	deadline: ActionDeadline,
	input: Readonly<{
		action_id: string;
		wait_for: WebUIWaitFor;
		state: WaitState;
	}>,
): ActionTimeoutContext {
	const authority = deadlineAuthorities.get(deadline);
	if (!authority) {
		throw new Error("Normalized action deadline was not issued by its authority.");
	}
	if (input.action_id !== deadline.action_id) {
		throw new Error("Normalized action wait context has the wrong action.");
	}
	return Object.freeze({
		action_id: input.action_id,
		wait_for: freezePlain(structuredClone(input.wait_for)),
		state: freezePlain(structuredClone(input.state)),
		wall_started_at_ms: authority.wall_started_at_ms,
		wall_expires_at_ms: authority.wall_expires_at_ms,
	});
}

function freezePlain<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value as Record<string, unknown>)) {
			freezePlain(child);
		}
		Object.freeze(value);
	}
	return value;
}
