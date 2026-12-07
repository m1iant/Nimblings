import { ExecutionIntentionalYieldError } from "../../../../execution/types";
import type { ModelAdapterCallContext, ModelRequest } from "../../../../model";
import type { ModelCallRow, SessionDbHandle } from "../../../../storage";
import {
	ModelCallChannelResolverError,
	resolveModelCallChannel,
	revalidateHistoricalModelCallChannel,
	type ModelCallChannelResolution,
} from "./modelCallChannelResolver";
import type { AuthoringWaitRegistryEvidence, ReplayLedger } from "./replayLedger";
import type { ActionTimeoutContext } from "./waitObserver";
import type { LoadedScenarioInput, ScenarioMappedModelResponse } from "./scenarioInput";

export type AuthoringYieldEvidence = Readonly<{
	scenario: LoadedScenarioInput;
	blocked_by: AuthoringWaitRegistryEvidence;
	model_call_id: string;
	operation_id: string;
	resolution?: ModelCallChannelResolution;
}>;

const issuedYields = new WeakSet<AuthoringYieldEvidence>();

/** Each adapter owns its evidence; recording is inseparable from throwing before claim. */
export function createAuthoringWork(scenario: LoadedScenarioInput) {
	const records: AuthoringYieldEvidence[] = [];
	return Object.freeze({
		evidence: () => Object.freeze([...records]),
		yieldBeforeClaim(input: Readonly<{
			call_context: ModelAdapterCallContext;
			request: ModelRequest;
			product_db: SessionDbHandle;
			blocked_by: AuthoringWaitRegistryEvidence | undefined;
			message: string;
		}>): never {
			if (input.blocked_by) {
				let resolution: ModelCallChannelResolution | undefined;
				try {
					resolution = resolveModelCallChannel({ scenario_input: scenario,
						call_context: input.call_context, request: input.request, db: input.product_db });
				} catch (error) {
					// Admission is already closed. An undeclared/unresolvable call still yields,
					// but cannot exempt any response from causal validation.
					if (!(error instanceof ModelCallChannelResolverError)) throw error;
				}
				const evidence = Object.freeze({ scenario, blocked_by: input.blocked_by,
					model_call_id: input.call_context.model_call_id,
					operation_id: input.call_context.operation_id, resolution });
				issuedYields.add(evidence);
				records.push(evidence);
			}
			throw new ExecutionIntentionalYieldError(input.message);
		},
	});
}

type AuthoringYieldValidation = Readonly<{
	scenario: LoadedScenarioInput;
	blocked_by: AuthoringWaitRegistryEvidence | undefined;
	evidence: readonly AuthoringYieldEvidence[];
	model_calls: readonly ModelCallRow[];
	routes: readonly Readonly<{ model_call_id: string }>[];
	product_db: SessionDbHandle;
}>;

/** Only an actually yielded, unclaimed identity can defer its exact authored response. */
export function isDeferredAuthoringYieldResponse(input: AuthoringYieldValidation & Readonly<{
	response: ScenarioMappedModelResponse;
}>): boolean {
	return readYieldedCall(input, input.response) !== undefined;
}

/** A consumed tool reply still needs native result proof; only its exact next call is deferred. */
export function readDeferredAuthoringYieldFollowup(input: AuthoringYieldValidation & Readonly<{
	response: ScenarioMappedModelResponse;
	current: Readonly<{actor_id: string | null; conversation_id: string | null; turn_id: string | null}>;
}>): ModelCallRow | undefined {
	const model = readYieldedCall(input, {...input.response, call_ordinal: input.response.call_ordinal + 1});
	return model && model.actor_id === input.current.actor_id && model.conversation_id === input.current.conversation_id &&
		model.turn_id === input.current.turn_id ? model : undefined;
}

function readYieldedCall(input: AuthoringYieldValidation, coordinate: Readonly<{
	channel_id: string; turn_ordinal: number; call_ordinal: number;
}>): ModelCallRow | undefined {
	for (const evidence of input.evidence) {
		const resolution = evidence.resolution;
		if (!issuedYields.has(evidence) || evidence.scenario !== input.scenario ||
			evidence.blocked_by !== input.blocked_by || !resolution ||
			resolution.channel_id !== coordinate.channel_id ||
			resolution.turn_ordinal !== coordinate.turn_ordinal ||
			resolution.call_ordinal !== coordinate.call_ordinal ||
			input.routes.some(route => route.model_call_id === evidence.model_call_id)) continue;
		const model = input.model_calls.find(call => call.model_call_id === evidence.model_call_id &&
			call.operation_id === evidence.operation_id);
		if (!model || model.operation_status !== "running" || model.outcome !== undefined ||
			model.response_first_item_id !== undefined || model.response_last_item_id !== undefined) continue;
		try {
			revalidateHistoricalModelCallChannel({ scenario_input: input.scenario,
				model_call_id: evidence.model_call_id, operation_id: evidence.operation_id,
				expected_resolution: resolution, db: input.product_db });
			return model;
		} catch (error) {
			if (!(error instanceof ModelCallChannelResolverError)) throw error;
			continue;
		}
	}
	return undefined;
}


/** Interrupt the impossible action wait first; the host's final barrier still joins all real work. */
export function readAuthoringActionWait(input: Readonly<{
	context: ActionTimeoutContext;
	record: AuthoringWaitRegistryEvidence;
	ledger: ReplayLedger;
	product_db: SessionDbHandle;
}>): AuthoringWaitRegistryEvidence["waiting"] | undefined {
	const boundary = input.ledger.captureAuthoringActionMissingCallBoundary(input.context, input.product_db);
	if (boundary && input.ledger.authoringActionMissingCallMatchesRegistry(boundary, input.record, input.product_db))
		return input.record.waiting;
	// Response delivery can still be in flight. Poll until it finishes, without
	// waiting here for tools that depend on the missing parent response.
	if (input.ledger.readRowsForExport().routes.some(route => route.route_status === "matched" && route.terminal_status === "pending"))
		return undefined;
	throw new Error("Normalized authoring wait does not belong to the active Scenario action and FlowRun.");
}
