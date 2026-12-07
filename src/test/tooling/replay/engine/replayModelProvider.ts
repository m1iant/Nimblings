import { materializeRuntimeReferences } from "./runtimeReferenceMap";
import { createAuthoringWork, type AuthoringYieldEvidence } from "./authoringWork";
import type {
	AdapterStreamInput,
	ModelCallPersistenceEvent,
	ModelCallPersistenceDecorator,
	ModelCapabilities,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelResponse,
	ModelStreamEvent,
} from "../../../../model";
import { readRuntimeTriggeredTurnProof } from "./runtimeNoticeAuthority";
import { ExecutionIntentionalYieldError } from "../../../../execution/types";
import type { SessionDbHandle } from "../../../../storage";
import {
	createAuthoringWaitingResponse,
	type AuthoringWaitingResponse,
	type LoadedScenarioInput,
} from "./scenarioInput";
import {
	createReplayLedgerModelCallPersistence,
	ReplayLedgerError,
	type AuthoringWaitRegistryEvidence,
	type ReplayClaimedResponse,
	type ReplayLedger,
} from "./replayLedger";

export const REPLAY_PROVIDER_ID = "nimblings-normalized-replay" as const;

export type ReplayMode = "authoring" | "strict";

export class ReplayProviderError extends Error {
	readonly code:
		| "DURABLE_CALL_CONTEXT_REQUIRED"
		| "AUTHORING_COORDINATE_INVALID"
		| "AUTHORING_ALREADY_WAITING"
		| "AUTHORING_WAIT_REJECTED";

	constructor(
		code: ReplayProviderError["code"],
		message: string,
	) {
		super(message);
		this.name = "NormalizedReplayProviderError";
		this.code = code;
	}
}

export class ReplayAuthoringWaitingError extends ExecutionIntentionalYieldError {
	readonly code = "AUTHORING_WAITING_RESPONSE" as const;
	readonly exitCode = 20 as const;
	readonly waiting: AuthoringWaitingResponse;

	constructor(waiting: AuthoringWaitingResponse) {
		super(waiting.message);
		this.name = "NormalizedReplayAuthoringWaitingError";
		this.waiting = waiting;
	}
}

type ReplayAuthoringWaitRecordAuthority = Readonly<{
	kind: "normalized_replay_authoring_wait_record";
}>;

const replayAuthoringWaitRecordAuthorities = new WeakMap<
	object,
	AuthoringWaitRegistryEvidence
>();
const replayAuthoringWaitRegistryEvidence = new WeakSet<object>();

export function isAuthenticReplayAuthoringWaitRegistryEvidence(
	evidence: AuthoringWaitRegistryEvidence,
): boolean {
	return replayAuthoringWaitRegistryEvidence.has(evidence);
}

type ReplayAuthoringWaitRecord = Readonly<{
	model_call_id: string;
	waiting: AuthoringWaitingResponse;
	authenticated?: AuthoringWaitRegistryEvidence;
}>;

export class ReplayAuthoringWaitRegistry {
	private readonly byModelCall = new Map<string, AuthoringWaitingResponse>();
	private readonly firstWaitListeners = new Set<
		(result:
			| Readonly<{
					kind: "recorded";
					record: ReplayAuthoringWaitRecord;
			  }>
			| Readonly<{ kind: "rejected"; reason: unknown }>) => void
	>();
	private firstWaiting: AuthoringWaitingResponse | undefined;
	private firstModelCallId: string | undefined;
	private firstAuthenticated:
		| AuthoringWaitRegistryEvidence
		| undefined;
	private rejected = false;
	private rejectionReason: unknown;

	record(
		modelCallId: string,
		waiting: AuthoringWaitingResponse,
		authority?: object,
	): void {
		if (this.rejected) {
			throw new ReplayProviderError(
				"AUTHORING_WAIT_REJECTED",
				"The bounded authoring wait was already rejected and cannot be recovered.",
			);
		}
		if (this.byModelCall.has(modelCallId) || this.firstWaiting) {
			throw new ReplayProviderError(
				"AUTHORING_ALREADY_WAITING",
				"Authoring already stopped at its first exact missing response.",
			);
		}
		const authenticated = authority
			? replayAuthoringWaitRecordAuthorities.get(authority)
			: undefined;
		if (
			authority &&
			(!authenticated ||
				authenticated.model_call_id !== modelCallId ||
				authenticated.waiting !== waiting)
		) {
			throw new ReplayProviderError(
				"AUTHORING_WAIT_REJECTED",
				"The authoring wait record authority is invalid.",
			);
		}
		this.byModelCall.set(modelCallId, waiting);
		this.firstModelCallId = modelCallId;
		this.firstWaiting = waiting;
		this.firstAuthenticated = authenticated;
		const record = Object.freeze({
			model_call_id: modelCallId,
			waiting,
			...(authenticated ? { authenticated } : {}),
		});
		for (const listener of [...this.firstWaitListeners]) {
			listener({ kind: "recorded", record });
		}
	}

	waitingForModelCall(modelCallId: string): AuthoringWaitingResponse | undefined {
		return this.byModelCall.get(modelCallId);
	}

	waitForFirst(signal: AbortSignal): Promise<AuthoringWaitingResponse> {
		return this.waitForFirstRecord(signal).then((record) => record.waiting);
	}

	waitForFirstAuthenticatedRecord(
		signal: AbortSignal,
	): Promise<AuthoringWaitRegistryEvidence> {
		return this.waitForFirstRecord(signal).then((record) => {
			if (record.authenticated) return record.authenticated;
			throw new ReplayProviderError(
				"AUTHORING_WAIT_REJECTED",
				"The first authoring wait lacks provider-issued identity authority.",
			);
		});
	}

	private waitForFirstRecord(
		signal: AbortSignal,
	): Promise<ReplayAuthoringWaitRecord> {
		if (this.firstWaiting && this.firstModelCallId) {
			return Promise.resolve(
				Object.freeze({
					model_call_id: this.firstModelCallId,
					waiting: this.firstWaiting,
					...(this.firstAuthenticated
						? { authenticated: this.firstAuthenticated }
						: {}),
				}),
			);
		}
		if (this.rejected) return Promise.reject(this.rejectionReason);
		if (signal.aborted) {
			this.reject(signal.reason);
			return Promise.reject(signal.reason);
		}
		return new Promise((resolve, reject) => {
			const cleanup = () => {
				this.firstWaitListeners.delete(onResult);
				signal.removeEventListener("abort", onAbort);
			};
			const onResult = (
				result:
					| Readonly<{
							kind: "recorded";
							record: ReplayAuthoringWaitRecord;
					  }>
					| Readonly<{ kind: "rejected"; reason: unknown }>,
			) => {
				cleanup();
				if (result.kind === "recorded") resolve(result.record);
				else reject(result.reason);
			};
			const onAbort = () => {
				this.reject(signal.reason);
			};
			this.firstWaitListeners.add(onResult);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	first(): AuthoringWaitingResponse | undefined {
		return this.firstWaiting;
	}

	firstRecord(): Readonly<{
		model_call_id: string;
		waiting: AuthoringWaitingResponse;
	}> | undefined {
		return this.firstModelCallId && this.firstWaiting
			? Object.freeze({
					model_call_id: this.firstModelCallId,
					waiting: this.firstWaiting,
				})
			: undefined;
	}

	firstAuthenticatedRecord():
		| AuthoringWaitRegistryEvidence
		| undefined {
		return this.firstAuthenticated;
	}

	private reject(reason: unknown): void {
		if (this.firstWaiting || this.rejected) return;
		this.rejected = true;
		this.rejectionReason = reason;
		for (const listener of [...this.firstWaitListeners]) {
			listener({ kind: "rejected", reason });
		}
	}
}

export type ReplayModelProviderAdapter = ModelProviderAdapter & Readonly<{
	authoring_waits: ReplayAuthoringWaitRegistry;
	authoring_yields: readonly AuthoringYieldEvidence[];
	preclaim_cancellations: ReplayPreclaimCancellationRegistry;
}>;

type ReplayResponseLedger = Pick<ReplayLedger, "claimResponse">;
type ReplayResponseLedgerSource =
	| ReplayResponseLedger
	| (() => ReplayResponseLedger);
type ReplayLedgerSource = ReplayLedger | (() => ReplayLedger);

export class ReplayPreclaimCancellationRegistry {
	private readonly modelCallIds = new Set<string>();

	record(modelCallId: string): void {
		this.modelCallIds.add(modelCallId);
	}

	consumeTerminal(event: ModelCallPersistenceEvent): boolean {
		if (
			event.event_type !== "model.model_call.cancelled" &&
			event.event_type !== "model.model_call.interrupted"
		) {
			return false;
		}
		return this.modelCallIds.delete(event.model_call_id);
	}
}

export function createReplayModelProviderAdapter(input: Readonly<{
	mode: ReplayMode;
	ledger: ReplayResponseLedgerSource;
	scenario_input: LoadedScenarioInput;
	product_db: () => SessionDbHandle;
	authoring_waits?: ReplayAuthoringWaitRegistry;
	/** Deterministic focused-test seam after the missing Route commits. */
	before_authoring_wait_record?: () => void | Promise<void>;
	/** Demo/test-only pacing after an exact response is claimed and before delivery. */
	before_response_delivery?: (input: Readonly<{
		model_call_id: string;
		operation_id: string;
	}>) => void | Promise<void>;
	/** Explicit recording controls run before cancellation and claim. */
	before_response_claim?: (input: Readonly<{ model_call_id: string }>) => Promise<void>;
	/** Request-export observer: every request with a durable call context, before admission or claim. */
	on_model_request?: (input: Readonly<{
		model_call_id: string;
		operation_id: string;
		request: AdapterStreamInput["request"];
	}>) => void;
}>): ReplayModelProviderAdapter {
	const waits = input.authoring_waits ?? new ReplayAuthoringWaitRegistry();
	const authoringWork = createAuthoringWork(input.scenario_input);
	const preclaimCancellations =
		new ReplayPreclaimCancellationRegistry();
	// Serialize only authoring admission through missing-request registration.
	// Response delivery and managed tool work remain outside this boundary.
	let authoringAdmission: Promise<void> = Promise.resolve();
	return Object.freeze({
		id: REPLAY_PROVIDER_ID,
		authoring_waits: waits,
		get authoring_yields() { return authoringWork.evidence(); },
		preclaim_cancellations: preclaimCancellations,
		capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
			return {};
		},
		async *stream(adapterInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
			const callContext = adapterInput.call_context;
			if (
				!callContext ||
				!nonblank(callContext.model_call_id) ||
				!nonblank(callContext.operation_id)
			) {
				throw new ReplayProviderError(
					"DURABLE_CALL_CONTEXT_REQUIRED",
					"Normalized Replay requires the durable ModelCall context allocated after product start persistence.",
				);
			}
			input.on_model_request?.({
				model_call_id: callContext.model_call_id,
				operation_id: callContext.operation_id,
				request: adapterInput.request,
			});
			await input.before_response_claim?.({ model_call_id: callContext.model_call_id });
			let releaseAdmission: (() => void) | undefined;
			if (input.mode === "authoring") {
				const precedingAdmission = authoringAdmission;
				authoringAdmission = new Promise<void>((resolve) => {
					releaseAdmission = resolve;
				});
				await precedingAdmission;
			}
			let claimed: ReplayClaimedResponse;
			try {
				const earlierWait =
					input.mode === "authoring" ? waits.first() : undefined;
				if (earlierWait) {
					// This call has no response claim or terminal result. Yield its
					// managed work without recording another authoring coordinate.
					return authoringWork.yieldBeforeClaim({ call_context: callContext,
						request: adapterInput.request, product_db: input.product_db(),
						blocked_by: waits.firstAuthenticatedRecord(), message: earlierWait.message });
				}
				const cancelledBeforeClaim = cancellationEvent(adapterInput);
				if (cancelledBeforeClaim) {
					preclaimCancellations.record(callContext.model_call_id);
					yield cancelledBeforeClaim;
					return;
				}
				claimed = await resolveResponseLedger(input.ledger).claimResponse({
					scenario_input: input.scenario_input,
					request: adapterInput.request,
					call_context: callContext,
					product_db: input.product_db(),
				});
			} catch (error) {
				if (
					input.mode !== "authoring" ||
					!(error instanceof ReplayLedgerError) ||
					error.code !== "RESPONSE_MISSING"
				) {
					throw error;
				}
				const resolvedRoute = exactMissingRoute(error.details);
				const coordinate = {
					channel_id: resolvedRoute.channel_id,
					turn_ordinal: resolvedRoute.turn_ordinal,
					call_ordinal: resolvedRoute.call_ordinal,
				};
				const waiting = createAuthoringWaitingResponse(input.scenario_input, {
					...coordinate,
					channel_kind: resolvedRoute.channel_kind,
					actual_request: adapterInput.request,
				}, (resolvedRoute.channel_kind === "captain" || resolvedRoute.channel_kind === "teammate_direct") && typeof adapterInput.request.provenance?.turn_id === "string" ? readRuntimeTriggeredTurnProof(input.product_db(), adapterInput.request.provenance.turn_id) : undefined);
				const recordAuthority = issueReplayAuthoringWaitRecord({
					model_call_id: exactText(
						error.details.model_call_id,
						"missing ModelCall identity",
					),
					operation_id: exactText(
						error.details.operation_id,
						"missing ModelCall operation identity",
					),
					request_ref: exactText(
						error.details.request_ref,
						"missing ModelCall request ref",
					),
					coordinate,
					waiting,
				});
				if (
					error.details.model_call_id !== callContext.model_call_id ||
					error.details.operation_id !== callContext.operation_id
				) {
					throw new ReplayProviderError(
						"AUTHORING_WAIT_REJECTED",
						"The ledger missing-response identity differs from the durable call context.",
					);
				}
				await input.before_authoring_wait_record?.();
				waits.record(callContext.model_call_id, waiting, recordAuthority);
				throw new ReplayAuthoringWaitingError(waiting);
			} finally {
				releaseAdmission?.();
			}

			const cancelledAfterClaim = cancellationEvent(adapterInput);
			if (cancelledAfterClaim) {
				yield cancelledAfterClaim;
				return;
			}
			await input.before_response_delivery?.({
				model_call_id: callContext.model_call_id,
				operation_id: callContext.operation_id,
			});
			const cancelledBeforeDelivery = cancellationEvent(adapterInput);
			if (cancelledBeforeDelivery) { yield cancelledBeforeDelivery; return; }
			const response = materializeRuntimeReferences({ scenario: input.scenario_input, db: input.product_db(), model_call_id: callContext.model_call_id, response: claimed.response });
			if (typeof response.assistant_text === "string") {
				yield { kind: "text_delta", text: response.assistant_text };
			}
			for (const toolCall of response.tool_calls ?? []) {
				yield { kind: "tool_call_completed", tool_call: toolCall };
			}
			yield { kind: "completed", response };
		},
	});
}

function cancellationEvent(
	input: AdapterStreamInput,
): Extract<ModelStreamEvent, { kind: "failed" }> | undefined {
	if (input.cancellation?.aborted !== true) return undefined;
	const interrupted =
		input.cancellation.reason === "interrupted" ||
		input.cancellation.reason === "shutdown";
	return {
		kind: "failed",
		error: {
			code: interrupted ? "interrupted" : "cancelled",
			message: `Model call was ${interrupted ? "interrupted" : "cancelled"}.`,
			retryable: false,
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
		},
	};
}

export function createReplayPersistenceDecorator(input: Readonly<{
	ledger: ReplayLedgerSource;
	product_db: () => SessionDbHandle;
	authoring_waits: ReplayAuthoringWaitRegistry;
	preclaim_cancellations?: ReplayPreclaimCancellationRegistry;
}>): ModelCallPersistenceDecorator {
	return (delegate) => createReplayLedgerModelCallPersistence({
		delegate,
		ledger: input.ledger,
		product_db: input.product_db,
		skip_sidecar_finalization: (event) =>
			input.authoring_waits.waitingForModelCall(event.model_call_id) !==
				undefined ||
			input.preclaim_cancellations?.consumeTerminal(event) === true,
	});
}


function resolveResponseLedger(
	source: ReplayResponseLedgerSource,
): ReplayResponseLedger {
	return typeof source === "function" ? source() : source;
}

function exactMissingRoute(details: Readonly<Record<string, unknown>>): {
	channel_id: string;
	channel_kind: "captain" | "graph_ai_node" | "spawned_agent" | "teammate_direct";
	turn_ordinal: number;
	call_ordinal: number;
} {
	if (
		!nonblank(details.channel_id) ||
		(details.channel_kind !== "captain" &&
			details.channel_kind !== "teammate_direct" &&
			details.channel_kind !== "graph_ai_node" &&
			details.channel_kind !== "spawned_agent") ||
		!positiveInteger(details.turn_ordinal) ||
		!positiveInteger(details.call_ordinal)
	) {
		throw new ReplayProviderError(
			"AUTHORING_COORDINATE_INVALID",
			"The accepted ledger missing-response failure lacks one exact routed coordinate.",
		);
	}
	return {
		channel_id: details.channel_id,
		channel_kind: details.channel_kind,
		turn_ordinal: details.turn_ordinal,
		call_ordinal: details.call_ordinal,
	};
}

function issueReplayAuthoringWaitRecord(
	evidence: AuthoringWaitRegistryEvidence,
): ReplayAuthoringWaitRecordAuthority {
	const authority = Object.freeze({
		kind: "normalized_replay_authoring_wait_record" as const,
	});
	const authenticatedEvidence = Object.freeze({
		...evidence,
		coordinate: Object.freeze({ ...evidence.coordinate }),
	});
	replayAuthoringWaitRegistryEvidence.add(authenticatedEvidence);
	replayAuthoringWaitRecordAuthorities.set(
		authority,
		authenticatedEvidence,
	);
	return authority;
}

function exactText(value: unknown, label: string): string {
	if (nonblank(value)) return value;
	throw new ReplayProviderError(
		"AUTHORING_WAIT_REJECTED",
		`The ledger ${label} is invalid.`,
	);
}

function nonblank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
