import { readHostRestartToolProof, type HostSigkillBoundary } from "./hostRestartAuthority";
import { isDeferredAuthoringYieldResponse, readDeferredAuthoringYieldFollowup, type AuthoringYieldEvidence } from "./authoringWork";
import { readBackgroundRestartReport, backgroundAgentAdmissionMatches, backgroundChildIsAuthoringCut, backgroundParentFollowupIsPending, readBackgroundAgentDelivery } from "./backgroundAgentCausality";
import { runtimeReferenceResponseMatches } from "./runtimeReferenceMap";
import { readInterruptedToolProof } from "./interruptedToolAuthority";
import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { isJsonSafe, type JsonValue } from "../../../../core";
import { parallelStructure, type GraphDefinition } from "../../../../graph";
import {
	listFlowRunsSync,
	listGuardChecksSync,
	listInputRequestsSync,
	listModelCallsSync,
	listNodeResultsSync,
	listNodeRunsSync,
	listOutputNodeEmissionsSync,
	listToolInvocationsSync,
	materializeModelResponseSync,
	readGraphSnapshotSync,
	type ModelCallRow,
	type SessionDbHandle,
	stableJson,
	type ToolInvocationRow,
} from "../../../../storage";
import {
	readAuthenticatedModelCallCoordinateCandidates,
	readAgentSpawnByChildTurn,
} from "./modelCallCoordinateSourceAuthority";
import { operationStartingWorkCountPayloadSchema } from "../../../../storage/operations/toolWorkCountSchemas";
import type {
	AuthoringWaitRegistryEvidence,
	ReplayLedger,
} from "./replayLedger";
import { isAuthenticReplayAuthoringWaitRegistryEvidence } from "./replayModelProvider";
import type { ReplayResourceFinalReport } from "./replayResourceContract";
import {
	isReplayResourceRuntimeQuiescenceAttestationForBinding,
	type ReplayResourceRuntimeBinding,
	type ReplayResourceRuntimeQuiescenceAttestation,
} from "./replayResourceRuntimeBinding";
import type {
	AuthoringWaitingResponse,
	LoadedScenarioInput,
	ScenarioMappedModelResponse,
} from "./scenarioInput";

export const CAUSAL_LINK_KINDS = [
	"response_to_model_call",
	"model_to_tool",
	"tool_result_to_next_model_request",
	"captain_to_graph",
	"agent_spawn_to_handoff",
	"guard_outcome",
	"input_wait_to_resume",
	"recovery_no_rerun",
	"output_provenance",
	"expected_oracle_isolation",
	"resource_cleanup",
] as const;

export type CausalLinkKind =
	(typeof CAUSAL_LINK_KINDS)[number];

export type CausalLink = Readonly<{
	link_id: string;
	link_kind: CausalLinkKind;
	applicability: "implied" | "declared" | "inapplicable";
	source: Readonly<{ kind: string; id: string }>;
	target: Readonly<{ kind: string; id: string }>;
	status: "verified" | "failed" | "inapplicable";
	failure_code: string | null;
	diagnostic_code?: string;
	evidence_event_seq: number | null;
}>;

export type CausalValidationReport = Readonly<{
	schema_version: 1;
	evidence_source: "derived_product_facts";
	run_id: string;
	scenario_id: string;
	mode: "authoring" | "strict";
	ok: boolean;
	result: "verified" | "failed" | "incomplete";
	links: readonly CausalLink[];
	failures: readonly string[];
	cleanup_pending?: true;
}>;

type Route = Readonly<{
	model_call_id: string;
	operation_id: string;
	request_ref: string | null;
	model_call_created_event_seq: number | null;
	channel_id: string | null;
	channel_kind: string | null;
	turn_ordinal: number | null;
	call_ordinal: number | null;
	response_entry_id: string | null;
	route_status: string;
	terminal_status: string;
	failure_code: string | null;
	product_terminal_event_seq: number | null;
	actor_id: string | null;
	conversation_id: string | null;
	turn_id: string | null;
	flow_run_id: string | null;
	graph_version_id: string | null;
	node_run_id: string | null;
	graph_node_id: string | null;
	spawn_input_message_id: string | null;
	parent_channel_id: string | null;
	parent_turn_ordinal: number | null;
	parent_call_ordinal: number | null;
	parent_model_call_id: string | null;
	spawn_tool_invocation_id: string | null;
	spawn_model_tool_call_id: string | null;
	route_source: string | null;
}>;

type ExactAuthoringMissingResponse = Readonly<{
	route: Route;
	model: ModelCallRow;
}>;

type LinkDraft = Omit<CausalLink, "link_id"> & { link_id?: string };

const MAX_LINKS = 4_096;
const MAX_FAILURES = 256;
const MAX_ORACLE_CANARIES = 2_048;
export const ORACLE_SCAN_MAX_VALUES = 500_000;
export const ORACLE_SCAN_MAX_BYTES = 128 * 1024 * 1024;
const SUPPORTED = new Set<string>(CAUSAL_LINK_KINDS);
const TERMINAL_WITHOUT_FOLLOWUP = new Set([
	"tool:ai_node.complete",
	"tool:ai_node.fail",
]);
const exactToolTerminalProofCaches = new WeakMap<
	SessionDbHandle,
	Map<string, ExactSupportedToolTerminalProof | undefined>
>();

export type RecoveryReopenEvidence = Readonly<{
	kind: "normalized_in_process_db_reopen";
	scope: "offline_in_process_pre_gate";
}>;

type RecoveryReopenEvidenceDetails = Readonly<{
	sigkillControlId?: string;
	reopenedEventSeq: number;
	dbPath: string;
	sessionId: string;
	boundaryEventSeq: number;
	identitiesBeforeReopen: Readonly<Record<string, readonly string[]>>;
	identitiesAtReopen: Readonly<Record<string, readonly string[]>>;
	completedSideEffectEventIds: readonly string[];
	continuationBaseline: RecoveryContinuationBaseline;
	pendingInputWaits: readonly RecoveryInputWait[];
	hostPauses: readonly HostReopenPause[];
}>;

type HostReopenPause = Readonly<{
	flowRunId: string;
	eventSeq: number;
	epochId: string;
	cutSeq: number;
	members: readonly string[];
	snapshotId: string;
}>;

type RecoveryInputWait = Readonly<{
	inputRequestId: string;
	flowRunId: string;
	turnId: string;
	identity: string;
	pending: boolean;
}>;

type RecoveryBehavioralFact = Readonly<{
	identityId: string;
	flowRunId: string;
	requestMatchKey: string;
}>;

type RecoveryContinuationBaseline = Readonly<{
	recoverableFlowRunIds: readonly string[];
	completedModelCalls: readonly RecoveryBehavioralFact[];
	completedToolInvocations: readonly RecoveryBehavioralFact[];
	nodeResults: readonly RecoveryBehavioralFact[];
	outputEmissions: readonly RecoveryBehavioralFact[];
}>;

const recoveryReopenEvidenceDetails = new WeakMap<
	object,
	RecoveryReopenEvidenceDetails
>();

export async function captureRecoveryReopenEvidence(
	input: Readonly<{
		product_db: SessionDbHandle;
		sigkill_control_id?: string;
		reopen(): Promise<SessionDbHandle>;
	}>,
): Promise<
	Readonly<{
		product_db: SessionDbHandle;
		evidence: RecoveryReopenEvidence;
	}>
> {
	const before = recoveryIdentitySnapshot(input.product_db);
	const dbPath = input.product_db.session.db_path;
	const sessionId = input.product_db.session.session_id;
	const boundaryEventSeq = maximumEventSeq(input.product_db);
	const completedSideEffectEventIds = completedSideEffectEvents(
		input.product_db,
	);
	const continuationBaseline = recoveryContinuationBaseline(input.product_db);
	const pendingInputWaits = recoveryInputWaits(input.product_db).filter((wait) => wait.pending);
	const reopened = await input.reopen();
	let oldHandleClosed = false;
	try {
		input.product_db.sqlite.prepare("SELECT 1 AS value").get();
	} catch {
		oldHandleClosed = true;
	}
	if (
		!oldHandleClosed ||
		reopened === input.product_db ||
		reopened.session.db_path !== dbPath ||
		reopened.session.session_id !== sessionId
	) {
		throw new Error(
			"Normalized recovery evidence requires an actual close and same-Session reopen.",
		);
	}
	const atReopen = recoveryIdentitySnapshot(reopened);
	for (const table of [
		"flow_runs",
		"node_runs",
		"model_calls",
		"tool_invocations",
		"node_results",
		"output_node_emissions",
		"artifacts",
	] as const) {
		if (stableJson(atReopen[table] ?? []) !== stableJson(before[table] ?? [])) {
			throw new Error(
				`Normalized recovery reopen changed preexisting ${table} identities.`,
			);
		}
	}
	const operationsBefore = before.operations ?? [];
	const operationsAtReopen = atReopen.operations ?? [];
	if (!operationsBefore.every((id) => operationsAtReopen.includes(id))) {
		throw new Error(
			"Normalized recovery reopen lost a preexisting operation identity.",
		);
	}
	// Startup may settle old unknown work. It may not complete a new side effect,
	// alter completed work, answer a questionnaire or grant scheduling authority.
	if (stableJson(recoveryInputWaits(reopened).filter(wait => wait.pending)) !== stableJson(pendingInputWaits)) {
		throw new Error("Normalized recovery reopen changed a persisted Input waiting Turn or dependency.");
	}
	const addedEffects = reopened.sqlite.prepare(`SELECT event_type, operation_id, payload_json FROM events
 WHERE event_seq>? AND event_type IN ('operation.terminal','node_result.published','output_node_emission.published')
 ORDER BY event_seq`).all(boundaryEventSeq) as Array<{event_type:string;operation_id:string|null;payload_json:string}>;
	if (!completedSideEffectEventIds.every(id => completedSideEffectEvents(reopened).includes(id)) ||
		addedEffects.some(event => event.event_type !== "operation.terminal" || !event.operation_id ||
			!before.operations?.includes(event.operation_id) ||
			!["unknown", "interrupted", "cancelled"].includes(String(object(parseJson(event.payload_json))?.outcome)))) {
		throw new Error("Normalized recovery reopen reran a completed side effect before recovery continuation.");
	}
	if (stableJson(recoveryContinuationBaseline(reopened).recoverableFlowRunIds) !==
		stableJson(continuationBaseline.recoverableFlowRunIds) ||
		continuationBaseline.recoverableFlowRunIds.some(flowRunId =>
			!validateRecoveryContinuation({ db: reopened, baseline: continuationBaseline, flowRunId: flowRunId }).ok)) {
		throw new Error("Normalized recovery reopen changed completed-work or recoverable-Flow lineage.");
	}
	if (reopened.sqlite.prepare(`SELECT 1 FROM commands c JOIN events e ON e.subject_id=c.command_id
 WHERE c.command_type='flow.continue' AND e.event_type='command.applied' AND e.event_seq>? LIMIT 1`).get(boundaryEventSeq)) {
		throw new Error("Normalized recovery reopen continued a Flow before the post-reopen command.");
	}
	const evidence = Object.freeze({
		kind: "normalized_in_process_db_reopen" as const,
		scope: "offline_in_process_pre_gate" as const,
	});
	recoveryReopenEvidenceDetails.set(
		evidence,
		Object.freeze({
			dbPath,
			sessionId,
			boundaryEventSeq,
			reopenedEventSeq: maximumEventSeq(reopened),
			...(input.sigkill_control_id ? { sigkillControlId: input.sigkill_control_id } : {}),
			identitiesBeforeReopen: before,
			identitiesAtReopen: atReopen,
			completedSideEffectEventIds,
			continuationBaseline,
			pendingInputWaits: Object.freeze(pendingInputWaits),
			hostPauses: readHostReopenPauses(reopened, boundaryEventSeq),
		}),
	);
	return Object.freeze({ product_db: reopened, evidence });
}

function hostSigkillBoundaries(input: Parameters<typeof validateReplayCausality>[0]): HostSigkillBoundary[] {
    return (input.recovery_reopen_evidence ?? []).flatMap(token => {
        const details = recoveryReopenEvidenceDetails.get(token);
        return details && details.dbPath === input.product_db.session.db_path && details.sessionId === input.product_db.session.session_id &&
            input.scenario_input.scenario.lifecycle_controls.some(control => control.kind === "server.sigkill" && control.control_id === details.sigkillControlId)
            ? [{ control_id: details.sigkillControlId!, event_seq: details.boundaryEventSeq, reopened_event_seq: details.reopenedEventSeq }] : [];
    });
}

export function validateReplayCausality(
	input: Readonly<{
		mode: "authoring" | "strict";
		scenario_input: LoadedScenarioInput;
		ledger: ReplayLedger;
		product_db: SessionDbHandle;
		resource_report?: ReplayResourceFinalReport;
		defer_resource_cleanup?: boolean;
		expected_attempt_id?: string;
		oracle_runtime_roots?: readonly Readonly<{
			kind: "owned_workspace" | "runtime_artifacts";
			path: string;
			content_scanned_files?: readonly string[];
			trusted_internal_directory_symlinks?: readonly Readonly<{
				relative_path: string;
				target_path: string;
			}>[];
		}>[];
		oracle_isolation_canaries?: readonly string[];
		authoring_waiting_response?: AuthoringWaitingResponse;
		authoring_waiting_record?: AuthoringWaitRegistryEvidence;
		authoring_yields?: readonly AuthoringYieldEvidence[];
		recovery_reopen_evidence?: readonly RecoveryReopenEvidence[];
		resource_runtime_binding?: ReplayResourceRuntimeBinding;
		resource_runtime_quiescence_attestation?: ReplayResourceRuntimeQuiescenceAttestation;
	}>,
): CausalValidationReport {
	resetExactToolTerminalProofCaches(input.product_db);
	const rows = input.ledger.readRowsForExport();
	const routes = rows.routes.map(routeFromRow);
	const responseRows = rows.responses;
	// Validation may revalidate product authority already captured by the live
	// Replay sidecar, but it never creates a missing claim, terminal response,
	// or route from a final product snapshot.
	//
	// Authoring's accepted missing-response path is likewise represented by the
	// persisted route failure emitted during the actual provider call. It stays
	// incomplete and cannot retroactively consume earlier authored responses.
	//
	// Keeping the raw sidecar rows here makes every verified response link depend
	// on the normalized provider claim and persistence decorator having executed
	// before causal validation.

	const modelCalls = listModelCallsSync(input.product_db);
	const toolInvocations = listToolInvocationsSync(input.product_db);
	const drafts: LinkDraft[] = [];
	const failures: string[] = [];

	deriveResponses(input, routes, modelCalls, drafts);
	const exactAuthoringMissing = deriveExactAuthoringMissingResponse({
		input,
		routes,
		modelCalls,
		rows,
		drafts,
	});
	deriveTools(
		input,
		routes,
		toolInvocations,
		responseRows,
		exactAuthoringMissing,
		drafts,
	);
	deferUnconsumedSiblingBranchLinks(input, routes, exactAuthoringMissing, drafts);
	deriveCaptainGraphChains(input, routes, drafts);
	deriveGuards(input, drafts);
	deriveInputs(input, drafts, exactAuthoringMissing, routes);
	deriveRecovery(input, drafts);
	deriveOutputs(input, drafts);
	deriveExpectedIsolation(input, drafts);
	deriveCleanup(input, rows.run.run_id, drafts);
	validateDeclaredVocabulary(
		input,
		drafts,
		failures,
		exactAuthoringMissing !== undefined,
	);
	if (exactAuthoringMissing) failures.push("response_missing");

	if (rows.causalLinks.length > 0) failures.push("fabricated_causal_row");
	if (rows.run.status === "failed" && !exactAuthoringMissing) {
		failures.push("response_ledger_failed");
	}
	if (input.mode === "strict") {
		if (!strictLedgerRunCompleted(input, rows)) {
			failures.push("strict_ledger_run_incomplete");
		}
		if (input.scenario_input.scenario.input_state !== "strict_ready") {
			failures.push("strict_input_state_invalid");
		}
		if (routes.length !== input.scenario_input.model_responses.length) {
			failures.push("route_set_incomplete");
		}
		if (rows.responses.some((row) => row.state !== "completed")) {
			failures.push("response_consumption_incomplete");
		}
	}

	const links = finalizeLinks(drafts, failures);
	if (links.length === 0) failures.push("zero_derived_links");
	if (links.some((link) => link.status === "failed")) {
		failures.push("causal_link_failed");
	}
	const uniqueFailures = [...new Set(failures)].sort().slice(0, MAX_FAILURES);
	const ok =
		uniqueFailures.length === 0 &&
		links.length > 0 &&
		links.every((link) => link.status !== "failed") &&
		(input.mode !== "strict" ||
			links.some((link) => link.status === "verified"));
	return deepFreeze({
		schema_version: 1 as const,
		evidence_source: "derived_product_facts" as const,
		run_id: rows.run.run_id,
		scenario_id: input.scenario_input.scenario.scenario_id,
		mode: input.mode,
		ok,
		result: ok
			? ("verified" as const)
			: input.mode === "authoring"
				? ("incomplete" as const)
				: ("failed" as const),
		links,
		failures: uniqueFailures,
		...(input.defer_resource_cleanup ? { cleanup_pending: true as const } : {}),
	});
}

export function authoringWaitingIsSoleIncompleteness(
	input: Readonly<{
		report: CausalValidationReport;
		waiting: AuthoringWaitingResponse;
		require_final_cleanup: boolean;
	}>,
): boolean {
	const coordinate = input.waiting.coordinate;
	const expectedSourceId = `${coordinate.channel_id}:${coordinate.turn_ordinal}:${coordinate.call_ordinal}`;
	const missing = input.report.links.filter(
		(link) => link.link_id === `authoring-missing:${linkId(expectedSourceId)}`,
	);
	const cleanup = input.report.links.filter(
		(link) => link.link_kind === "resource_cleanup",
	);
	return (
		input.waiting.status === "authoring_waiting_response" &&
		input.waiting.code === "AUTHORING_WAITING_RESPONSE" &&
		input.waiting.exit_code === 20 &&
		input.report.mode === "authoring" &&
		!input.report.ok &&
		input.report.failures.length === 1 &&
		input.report.failures[0] === "response_missing" &&
		missing.length === 1 &&
		missing[0]?.applicability === "inapplicable" &&
		missing[0]?.status === "inapplicable" &&
		missing[0]?.source.kind === "normalized_response_missing" &&
		missing[0]?.source.id === expectedSourceId &&
		input.report.links.every((link) => link.status !== "failed") &&
		cleanup.length === 1 &&
		(input.require_final_cleanup
			? cleanup[0]?.status === "verified"
			: cleanup[0]?.status === "inapplicable" ||
				cleanup[0]?.status === "verified")
	);
}

function deriveExactAuthoringMissingResponse(
	input: Readonly<{
		input: Parameters<typeof validateReplayCausality>[0];
		routes: readonly Route[];
		modelCalls: readonly ModelCallRow[];
		rows: ReturnType<ReplayLedger["readRowsForExport"]>;
		drafts: LinkDraft[];
	}>,
): ExactAuthoringMissingResponse | undefined {
	const waiting = input.input.authoring_waiting_response;
	const record = input.input.authoring_waiting_record;
	if (
		input.input.mode !== "authoring" ||
		!waiting ||
		!record ||
		input.rows.run.status !== "failed" ||
		input.rows.run.failure_code !== "RESPONSE_MISSING"
	) {
		return undefined;
	}
	const unresolved = input.routes.filter(
		(route) => route.route_status !== "matched",
	);
	if (unresolved.length !== 1) return undefined;
	const route = unresolved[0]!;
	const models = input.modelCalls.filter(
		(model) => model.model_call_id === route.model_call_id,
	);
	if (
		models.length !== 1 ||
		!exactAuthoringWaitingRoute(input.input, route, models[0]!)
	) {
		return undefined;
	}
	const coordinate = `${waiting.coordinate.channel_id}:${waiting.coordinate.turn_ordinal}:${waiting.coordinate.call_ordinal}`;
	input.drafts.push({
		link_id: `authoring-missing:${linkId(coordinate)}`,
		link_kind: "response_to_model_call",
		applicability: "inapplicable",
		source: { kind: "normalized_response_missing", id: coordinate },
		target: { kind: "model_request", id: route.model_call_id },
		status: "inapplicable",
		failure_code: null,
		evidence_event_seq: route.model_call_created_event_seq,
	});
	return { route, model: models[0]! };
}

function exactAuthoringWaitingRoute(
	input: Parameters<typeof validateReplayCausality>[0],
	route: Route,
	model: ModelCallRow,
): boolean {
	const waiting = input.authoring_waiting_response;
	const record = input.authoring_waiting_record;
	const error = object(model.error_json);
	const exactLifecycle =
		(model.operation_status === "running" &&
			model.outcome === undefined &&
			model.terminal_at === undefined) ||
		(model.operation_status === "finished" &&
			model.outcome === "failure" &&
			model.stop_reason === "runtime_exception" &&
			text(error?.code) === "runtime_dependency_failed" &&
			text(error?.message) === waiting?.message &&
				nonblank(model.terminal_at));
	return Boolean(
		input.mode === "authoring" &&
		waiting &&
		record &&
		isAuthenticReplayAuthoringWaitRegistryEvidence(record) &&
		record.waiting === waiting &&
		record.model_call_id === route.model_call_id &&
		record.operation_id === route.operation_id &&
		record.request_ref === route.request_ref &&
		record.coordinate.channel_id === route.channel_id &&
		record.coordinate.turn_ordinal === route.turn_ordinal &&
		record.coordinate.call_ordinal === route.call_ordinal &&
		waiting.scenario_id === input.scenario_input.scenario.scenario_id &&
		waiting.coordinate.channel_id === record.coordinate.channel_id &&
		waiting.coordinate.turn_ordinal === record.coordinate.turn_ordinal &&
		waiting.coordinate.call_ordinal === record.coordinate.call_ordinal &&
		waiting.channel_kind === route.channel_kind &&
		route.route_status === "missing" &&
		route.failure_code === "RESPONSE_MISSING" &&
		route.response_entry_id === null &&
		route.terminal_status === "pending" &&
		route.product_terminal_event_seq === null &&
		model.model_call_id === record.model_call_id &&
		model.operation_id === record.operation_id &&
		model.created_event_seq === route.model_call_created_event_seq &&
		sameOptional(model.actor_id, route.actor_id) &&
		sameOptional(model.conversation_id, route.conversation_id) &&
		sameOptional(model.turn_id, route.turn_id) &&
		sameOptional(model.flow_run_id, route.flow_run_id) &&
		sameOptional(model.node_run_id, route.node_run_id) &&
		sameOptional(model.graph_version_id, route.graph_version_id) &&
		sameOptional(model.graph_node_id, route.graph_node_id) &&
		exactLifecycle &&
		model.response_first_item_id === undefined &&
		model.response_last_item_id === undefined
	);
}

export function finalizeReplayCleanup(
	input: Readonly<{
		report: CausalValidationReport;
		resource_report: ReplayResourceFinalReport;
		expected_run_id: string;
		expected_attempt_id: string;
		expected_outcome?: ReplayResourceFinalReport["outcome"];
	}>,
): CausalValidationReport {
	const cleanup = cleanupLink(
		input.resource_report,
		input.expected_run_id,
		input.expected_attempt_id,
		input.expected_outcome ?? "succeeded",
	);
	const links = deepFreeze(
		[
			...input.report.links.filter(
				(link) => link.link_kind !== "resource_cleanup",
			),
			cleanup,
		].sort((left, right) => left.link_id.localeCompare(right.link_id)),
	);
	const failures = [...input.report.failures].filter(
		(failure) =>
			failure !== "resource_cleanup_incomplete" &&
			failure !== "causal_link_failed",
	);
	if (cleanup.status === "failed") failures.push("resource_cleanup_incomplete");
	if (links.some((link) => link.status === "failed"))
		failures.push("causal_link_failed");
	if (input.report.run_id !== input.expected_run_id)
		failures.push("causal_run_identity_mismatch");
	const uniqueFailures = [...new Set(failures)].sort().slice(0, MAX_FAILURES);
	const ok =
		uniqueFailures.length === 0 &&
		links.length > 0 &&
		links.some((link) => link.status === "verified") &&
		links.every((link) => link.status !== "failed");
	const { cleanup_pending: ignoredPending, ...settled } = input.report;
	return deepFreeze({
		...settled,
		ok,
		result: ok ? ("verified" as const) : ("failed" as const),
		links,
		failures: uniqueFailures,
	});
}

export function writeCausalLinks(
	input: Readonly<{
		report: CausalValidationReport;
		output_directory: string;
	}>,
): string {
	mkdirSync(input.output_directory, { recursive: true });
	const path = join(input.output_directory, "causal-links.json");
	writeFileSync(path, `${JSON.stringify(input.report, null, 2)}\n`, "utf8");
	return path;
}

function deriveResponses(
	input: Parameters<typeof validateReplayCausality>[0],
	routes: readonly Route[],
	modelCalls: readonly ModelCallRow[],
	drafts: LinkDraft[],
): void {
	for (const response of input.scenario_input.model_responses) {
		const matching = routes.filter(
			(route) =>
				route.channel_id === response.channel_id &&
				route.turn_ordinal === response.turn_ordinal &&
				route.call_ordinal === response.call_ordinal &&
				route.response_entry_id === response.entry_id,
		);
		const route = matching.length === 1 ? matching[0] : undefined;
		const modelCall = route
			? modelCalls.find((row) => row.model_call_id === route.model_call_id)
			: undefined;
		const persistedResponse = modelCall
			? materializeModelResponseSync(input.product_db, modelCall.model_call_id)
			: undefined;
		const verified = !!(
			route &&
			modelCall &&
			route.route_status === "matched" &&
			route.failure_code === null &&
			route.terminal_status === "completed" &&
			modelCall.operation_id === route.operation_id &&
			modelCall.operation_status === "finished" &&
			modelCall.outcome === "success" &&
			runtimeReferenceResponseMatches({ scenario: input.scenario_input, db: input.product_db, model_call_id: modelCall.model_call_id, response: response.response }, projected => responseMatches({ ...response, response: projected }, persistedResponse))
		);
		drafts.push({
			link_id: linkId("response", response.entry_id),
			link_kind: "response_to_model_call",
			applicability: "implied",
			source: { kind: "normalized_response", id: response.entry_id },
			target: {
				kind: "model_call",
				id: route?.model_call_id ?? coordinateId(response),
			},
			status: verified ? "verified" : "failed",
			failure_code: verified
				? null
				: matching.length > 1
					? "response_route_duplicate"
					: !route
						? "response_route_missing"
						: !modelCall
							? "product_model_call_missing"
							: "model_response_mismatch",
			evidence_event_seq: route?.product_terminal_event_seq ?? null,
		});
	}
	for (const route of routes) {
		if (
			route.route_status === "matched" &&
			!input.scenario_input.model_responses.some(
				(response) =>
					response.entry_id === route.response_entry_id &&
					response.channel_id === route.channel_id &&
					response.turn_ordinal === route.turn_ordinal &&
					response.call_ordinal === route.call_ordinal,
			)
		) {
			drafts.push(
				failed(
					"response_to_model_call",
					"replay_route",
					route.model_call_id,
					"normalized_response",
					route.response_entry_id ?? "missing",
					"extra_product_route",
				),
			);
		}
	}
}

function deriveTools(
	input: Parameters<typeof validateReplayCausality>[0],
	routes: readonly Route[],
	invocations: readonly ToolInvocationRow[],
	responseRows: readonly Record<string, unknown>[],
	exactAuthoringMissing: ExactAuthoringMissingResponse | undefined,
	drafts: LinkDraft[],
): void {
	const modelCalls = listModelCallsSync(input.product_db);
	const modelCallsById = new Map(
		modelCalls.map((modelCall) => [modelCall.model_call_id, modelCall]),
	);
	for (const response of input.scenario_input.model_responses) {
		const route = exactRoute(routes, response);
		const modelCall = route
			? modelCalls.find((row) => row.model_call_id === route.model_call_id)
			: undefined;
		for (const toolCall of response.response.tool_calls ?? []) {
			const matches = route
				? invocations.filter(
						(row) =>
							row.source_model_call_id === route.model_call_id &&
							row.source_model_tool_call_id === toolCall.tool_call_id,
					)
				: [];
			const invocation = matches.length === 1 ? matches[0] : undefined;
			const terminalProof = invocation
				? exactSupportedToolTerminalProof(input.product_db, invocation)
				: undefined;
			const exactIdentity = !!(
				invocation &&
				route &&
				modelCall &&
				modelCall.operation_id === route.operation_id &&
				invocation.source_model_call_id === route.model_call_id &&
				sameOptional(invocation.actor_id, route.actor_id) &&
				sameOptional(invocation.conversation_id, route.conversation_id) &&
				sameOptional(invocation.turn_id, route.turn_id) &&
				sameOptional(invocation.flow_run_id, route.flow_run_id) &&
				sameOptional(invocation.graph_version_id, route.graph_version_id) &&
				sameOptional(invocation.node_run_id, route.node_run_id) &&
				sameOptional(invocation.graph_node_id, route.graph_node_id) &&
				integer(invocation.created_event_seq) !== null &&
				(integer(invocation.created_event_seq) as number) >
					modelCall.last_event_seq
			);
			const exactArguments = !!invocation && !!route && runtimeReferenceResponseMatches({
				scenario: input.scenario_input, db: input.product_db, model_call_id: route.model_call_id,
				response: { status: "completed", tool_calls: [toolCall] },
			}, projected => contentJson(normalizedToolArguments(toolCall.tool_id, toolInvocationInput(input.product_db, invocation))) ===
				contentJson(normalizedToolArguments(toolCall.tool_id, projected.tool_calls![0]!.arguments_json)));
			const pendingAuthoringSpawn =
				toolCall.tool_id === "tool:agent.spawn" &&
				invocation !== undefined &&
				exactPendingAuthoringAgentSpawn(
					input.product_db,
					invocation,
					exactAuthoringMissing,
					routes,
				);
			const exactTerminal = !!(
				terminalProof &&
				(!TERMINAL_WITHOUT_FOLLOWUP.has(toolCall.tool_id) ||
					terminalProof.outcome === "success")
			) || pendingAuthoringSpawn || !!(invocation && (readInterruptedToolProof(input.product_db, invocation.tool_invocation_id) || readHostRestartToolProof(input.product_db, invocation.tool_invocation_id, hostSigkillBoundaries(input))));
			const verified = !!(
				invocation &&
				invocation.tool_id === toolCall.tool_id &&
				exactIdentity &&
				exactArguments &&
				exactTerminal
			);
			drafts.push({
				link_id: linkId("tool", response.entry_id, toolCall.tool_call_id),
				link_kind: "model_to_tool",
				applicability: "implied",
				source: {
					kind: "model_call",
					id: route?.model_call_id ?? coordinateId(response),
				},
				target: {
					kind: "tool_invocation",
					id: invocation?.tool_invocation_id ?? toolCall.tool_call_id,
				},
				status: verified ? "verified" : "failed",
				failure_code: verified
					? null
					: matches.length > 1
						? "tool_invocation_duplicate"
						: !invocation
							? "tool_invocation_missing"
							: invocation.tool_id !== toolCall.tool_id
								? "tool_identity_mismatch"
								: !exactArguments
									? "tool_arguments_mismatch"
									: !exactIdentity
										? "tool_provenance_mismatch"
										: !exactTerminal
											? "tool_terminal_mismatch"
											: "tool_handler_terminal_missing",
				evidence_event_seq: invocation?.last_event_seq ?? null,
			});

			const hasToolResultFollowup = routes.some(
				(candidate) =>
					candidate.channel_id === response.channel_id &&
					candidate.turn_ordinal === response.turn_ordinal &&
					candidate.call_ordinal === response.call_ordinal + 1,
			);
			if (
				toolCall.tool_id !== "tool:agent.spawn" &&
				(toolCall.tool_id !== "tool:graph.create" || hasToolResultFollowup)
			) {
				deriveToolFollowup(
					input,
					routes,
					modelCallsById,
					response,
					toolCall,
					invocation,
					exactAuthoringMissing,
					drafts,
				);
			}
			if (toolCall.tool_id === "tool:agent.spawn") {
				deriveAgentSpawn(
					input,
					routes,
					modelCallsById,
					responseRows,
					response,
					route,
					invocation,
					toolCall,
					exactAuthoringMissing,
					drafts,
				);
			}
		}
		if (route) {
			const expectedToolCallIds = new Set(
				(response.response.tool_calls ?? []).map(
					(toolCall) => toolCall.tool_call_id,
				),
			);
			for (const unexpected of invocations.filter(
				(row) =>
					row.source_model_call_id === route.model_call_id &&
					(!row.source_model_tool_call_id ||
						!expectedToolCallIds.has(row.source_model_tool_call_id)),
			)) {
				drafts.push({
					link_id: linkId(
						"tool-unexpected",
						response.entry_id,
						unexpected.tool_invocation_id,
					),
					link_kind: "model_to_tool",
					applicability: "implied",
					source: { kind: "model_call", id: route.model_call_id },
					target: {
						kind: "tool_invocation",
						id: unexpected.tool_invocation_id,
					},
					status: "failed",
					failure_code: "unexpected_tool_invocation",
					evidence_event_seq: integer(unexpected.last_event_seq),
				});
			}
		}
	}
}

function deriveToolFollowup(
	input: Parameters<typeof validateReplayCausality>[0],
	routes: readonly Route[],
	modelCallsById: ReadonlyMap<string, ModelCallRow>,
	response: ScenarioMappedModelResponse,
	toolCall: NonNullable<
		ScenarioMappedModelResponse["response"]["tool_calls"]
	>[number],
	invocation: ToolInvocationRow | undefined,
	exactAuthoringMissing: ExactAuthoringMissingResponse | undefined,
	drafts: LinkDraft[],
	backgroundParentPending = false,
): void {
	const currentRoute = exactRoute(routes, response);
	const next = routes.filter(
		(route) =>
			route.channel_id === response.channel_id &&
			route.turn_ordinal === response.turn_ordinal &&
			route.call_ordinal === response.call_ordinal + 1,
	);
	if (next.length === 0 && TERMINAL_WITHOUT_FOLLOWUP.has(toolCall.tool_id)) {
		const authority = validateTerminalControlAuthority(
			input.product_db,
			currentRoute,
			toolCall,
			invocation,
		);
		drafts.push({
			link_id: linkId(
				"terminal-followup",
				response.entry_id,
				toolCall.tool_call_id,
			),
			link_kind: "tool_result_to_next_model_request",
			applicability: authority.ok ? "inapplicable" : "implied",
			source: {
				kind: "tool_invocation",
				id: invocation?.tool_invocation_id ?? toolCall.tool_call_id,
			},
			target: { kind: "model_request", id: "terminal_control_tool" },
			status: authority.ok ? "inapplicable" : "failed",
			failure_code: authority.ok ? null : "terminal_control_authority_missing",
			evidence_event_seq: authority.evidenceEventSeq,
		});
		return;
	}
    const restarted = next.length === 0 && invocation ? readHostRestartToolProof(input.product_db, invocation.tool_invocation_id, hostSigkillBoundaries(input)) : undefined;
    if (restarted) {
        drafts.push({ link_id: linkId("followup", response.entry_id, toolCall.tool_call_id), link_kind: "tool_result_to_next_model_request", applicability: "inapplicable",
            source: { kind: "tool_invocation", id: invocation!.tool_invocation_id }, target: { kind: "model_request", id: "host_restart_interrupted_turn" }, status: "inapplicable", failure_code: null, evidence_event_seq: restarted.event_seq });
        return;
    }
	const interrupted = next.length === 0 && invocation ? readInterruptedToolProof(input.product_db, invocation.tool_invocation_id) : undefined;
	if (interrupted) {
		drafts.push({ link_id: linkId("interrupted-followup", response.entry_id, toolCall.tool_call_id), link_kind: "tool_result_to_next_model_request", applicability: "inapplicable",
			source: { kind: "tool_invocation", id: invocation!.tool_invocation_id }, target: { kind: "model_request", id: "user_interrupted_turn" },
			status: "inapplicable", failure_code: null, evidence_event_seq: interrupted.event_seq });
		return;
	}
	const route = next.length === 1 ? next[0] : undefined;
	const nextModelCall = route
		? modelCallsById.get(route.model_call_id)
		: undefined;
	const resultItem = invocation?.result_item_id
		? (input.product_db.sqlite
				.prepare(
					`SELECT item.item_id, item.conversation_id, item.producer_turn_id,
					        item.item_kind, item.item_ordinal, published.event_seq
					   FROM conversation_items item
					   JOIN events published
					     ON published.event_type='conversation_item.published'
					    AND published.subject_kind='conversation_item'
					    AND published.subject_id=item.item_id
					  WHERE item.item_id=?`,
				)
				.get(invocation.result_item_id) as
					| {
							item_id: string;
							conversation_id: string;
							producer_turn_id: string | null;
							item_kind: string;
							item_ordinal: number;
							event_seq: number;
					  }
					| undefined)
		: undefined;
	const exactResult = invocation
		? expectedToolResultSnapshot(
				input.product_db,
				response,
				toolCall,
				invocation,
			)
		: undefined;
	const terminalProof = invocation
		? exactSupportedToolTerminalProof(input.product_db, invocation)
		: undefined;
	// A different child's first missing response can stop authoring admission
	// after this child starts its native follow-up. There is no routed request
	// to verify yet; require the actual pending sibling ancestry and tool result.
	const pendingFollowup = next.length === 0 && currentRoute
		? pendingAuthoringToolFollowup(input.product_db, currentRoute, exactAuthoringMissing, routes) ??
			(input.mode === "authoring" && exactAuthoringMissing && currentRoute.route_status === "matched" &&
				currentRoute.terminal_status === "completed" ? readDeferredAuthoringYieldFollowup({
					scenario: input.scenario_input, response, current: currentRoute,
					blocked_by: input.authoring_waiting_record, evidence: input.authoring_yields ?? [],
					model_calls: [...modelCallsById.values()], routes, product_db: input.product_db,
				}) : undefined)
		: undefined;
	const deferredFollowup = Boolean(
		backgroundParentPending && next.length === 0 && invocation && terminalProof && resultItem && exactResult &&
		resultItem.conversation_id === currentRoute?.conversation_id && resultItem.producer_turn_id === currentRoute?.turn_id &&
		resultItem.item_kind === "tool_result" && resultItem.event_seq <= terminalProof.terminalEventSeq,
	) || Boolean(
		pendingFollowup && invocation && terminalProof && resultItem && exactResult &&
		invocation.source_model_call_id === currentRoute?.model_call_id &&
		resultItem.conversation_id === currentRoute?.conversation_id &&
		resultItem.producer_turn_id === currentRoute?.turn_id &&
		resultItem.item_kind === "tool_result" &&
		resultItem.event_seq <= terminalProof.terminalEventSeq &&
		terminalProof.terminalEventSeq < pendingFollowup.created_event_seq,
	) || Boolean(
		// Parallel Flow branches: authoring stops at the first missing response of one branch while another
		// branch's Turn is still running, between a finished tool and the request that would follow it.
		next.length === 0 && currentRoute && !pendingFollowup &&
		invocation && terminalProof && resultItem && exactResult &&
		invocation.source_model_call_id === currentRoute.model_call_id &&
		resultItem.conversation_id === currentRoute.conversation_id &&
		resultItem.producer_turn_id === currentRoute.turn_id &&
		resultItem.item_kind === "tool_result" &&
		resultItem.event_seq <= terminalProof.terminalEventSeq &&
		isInFlightBranchFollowup({
			authoring_missing_response: exactAuthoringMissing !== undefined,
			missing_conversation_id: exactAuthoringMissing?.route.conversation_id ?? null,
			missing_flow_run_id: exactAuthoringMissing?.route.flow_run_id ?? null,
			current_conversation_id: currentRoute.conversation_id,
			current_flow_run_id: currentRoute.flow_run_id,
			current_turn_status: currentRoute.turn_id
				? (input.product_db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(currentRoute.turn_id) as { status: string } | undefined)?.status ?? null
				: null,
			next_request_exists: false,
		}),
	);
	const exactRouteIdentity = !!(
		currentRoute &&
		route &&
		nextModelCall &&
		nextModelCall.model_call_id === route.model_call_id &&
		nextModelCall.operation_id === route.operation_id &&
		sameOptional(route.actor_id, currentRoute.actor_id) &&
		sameOptional(route.conversation_id, currentRoute.conversation_id) &&
		sameOptional(route.turn_id, currentRoute.turn_id) &&
		sameOptional(route.flow_run_id, currentRoute.flow_run_id) &&
		sameOptional(route.graph_version_id, currentRoute.graph_version_id) &&
		sameOptional(route.node_run_id, currentRoute.node_run_id) &&
		sameOptional(route.graph_node_id, currentRoute.graph_node_id) &&
		sameOptional(nextModelCall.actor_id, route.actor_id) &&
		sameOptional(nextModelCall.conversation_id, route.conversation_id) &&
		sameOptional(nextModelCall.turn_id, route.turn_id) &&
		sameOptional(nextModelCall.flow_run_id, route.flow_run_id) &&
		sameOptional(nextModelCall.graph_version_id, route.graph_version_id) &&
		sameOptional(nextModelCall.node_run_id, route.node_run_id) &&
		sameOptional(nextModelCall.graph_node_id, route.graph_node_id)
	);
	const exactNextRouteStatus = !!(
		route &&
		nextModelCall &&
		(route.route_status === "matched" ||
			exactAuthoringWaitingRoute(input, route, nextModelCall))
	);
	const verified = !!(
		invocation &&
		terminalProof &&
		route &&
		nextModelCall &&
		resultItem &&
		terminalProof.terminalEventSeq < nextModelCall.created_event_seq &&
		resultItem?.conversation_id === currentRoute?.conversation_id &&
		resultItem.producer_turn_id === currentRoute?.turn_id &&
		resultItem.item_kind === "tool_result" &&
		resultItem.event_seq <= terminalProof.terminalEventSeq &&
		exactNextRouteStatus &&
		exactRouteIdentity &&
		exactResult
	);
	drafts.push({
		link_id: linkId("followup", response.entry_id, toolCall.tool_call_id),
		link_kind: "tool_result_to_next_model_request",
		applicability: deferredFollowup ? "inapplicable" : "implied",
		source: {
			kind: "tool_invocation",
			id: invocation?.tool_invocation_id ?? toolCall.tool_call_id,
		},
		target: { kind: "model_request", id: route?.model_call_id ?? pendingFollowup?.model_call_id ?? "missing" },
		status: verified ? "verified" : deferredFollowup ? "inapplicable" : "failed",
		failure_code: verified || deferredFollowup
			? null
			: next.length > 1
				? "next_model_request_duplicate"
				: !route
					? "next_model_request_missing"
					: !exactRouteIdentity
						? "next_model_request_lineage_mismatch"
						: !resultItem
							? "tool_result_cardinality_mismatch"
							: !terminalProof
								? "tool_terminal_mismatch"
								: resultItem.conversation_id !==
										currentRoute?.conversation_id ||
									resultItem.producer_turn_id !== currentRoute?.turn_id ||
									resultItem.item_kind !== "tool_result"
									? "tool_result_owner_mismatch"
									: resultItem.event_seq > terminalProof.terminalEventSeq ||
										terminalProof.terminalEventSeq >=
											nextModelCall.created_event_seq
										? "tool_result_event_order_mismatch"
										: !exactNextRouteStatus
											? "next_model_request_status_mismatch"
											: !exactResult
												? "tool_result_content_mismatch"
												: "tool_result_content_mismatch",
		evidence_event_seq: route?.product_terminal_event_seq ?? null,
	});
}

function validateTerminalControlAuthority(
	db: SessionDbHandle,
	route: Route | undefined,
	toolCall: NonNullable<
		ScenarioMappedModelResponse["response"]["tool_calls"]
	>[number],
	invocation: ToolInvocationRow | undefined,
): { ok: boolean; evidenceEventSeq: number | null } {
	if (
		!route ||
		!invocation ||
		invocation.operation_status !== "finished" ||
		invocation.outcome !== "success" ||
		!invocation.terminal_at ||
		!route.turn_id
	) {
		return { ok: false, evidenceEventSeq: null };
	}
	const toolTerminal = exactToolTerminalEvent(db, invocation);
	const toolTerminalSeq = integer(toolTerminal?.event_seq);
	const turn = db.sqlite
		.prepare(
			`SELECT turn_id, conversation_id, actor_id, node_run_id, status,
			        terminal_at
			   FROM turns WHERE turn_id=?`,
		)
		.get(route.turn_id) as Record<string, unknown> | undefined;
	const spawn = db.sqlite
		.prepare(
			`SELECT spawn.agent_spawn_id, tool.result_item_id,
			        operation.operation_status, operation.outcome,
			        operation.terminal_at
			   FROM agent_spawns spawn
			   JOIN tool_invocations tool
			     ON tool.tool_invocation_id=spawn.agent_spawn_id
			   JOIN operations operation
			     ON operation.operation_id=spawn.agent_spawn_id
			  WHERE spawn.child_turn_id=?`,
		)
		.get(route.turn_id) as Record<string, unknown> | undefined;
	if (spawn) {
		return validateChildTerminalControlAuthority({
			db,
			route,
			toolCall,
			invocation,
			toolTerminal,
			turn,
			spawn,
		});
	}
	if (
		!route.node_run_id ||
		!route.flow_run_id ||
		!route.graph_version_id ||
		!route.graph_node_id
	) {
		return { ok: false, evidenceEventSeq: toolTerminalSeq };
	}
	const node = db.sqlite
		.prepare(
			`SELECT node.node_run_id, node.flow_run_id, node.graph_node_id,
			        node.attempt, node.status, node.terminal_at,
			        flow.graph_snapshot_id
			   FROM node_runs node
			   JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			  WHERE node.node_run_id=?`,
		)
		.get(route.node_run_id) as Record<string, unknown> | undefined;
	// A successful completion tool still passes through the owning output Guard.
	// Its rejected candidate fails this attempt without publishing a NodeResult.
	const rejectedCompletion =
		toolCall.tool_id === "tool:ai_node.complete" &&
		turn?.status === "failed" &&
		node?.status === "failed";
	const expectedTurnStatus =
		toolCall.tool_id === "tool:ai_node.complete" && !rejectedCompletion
			? "completed"
			: "failed";
	const expectedNodeStatus =
		toolCall.tool_id === "tool:ai_node.complete" && !rejectedCompletion
			? "succeeded"
			: "failed";
	const turnTerminal = exactSubjectTerminalEvent(
		db,
		"turn",
		route.turn_id,
		"turn.terminal",
		expectedTurnStatus,
	);
	const nodeTerminal = exactSubjectTerminalEvent(
		db,
		"node_run",
		route.node_run_id,
		"node_run.terminal",
		expectedNodeStatus,
	);
	const turnSeq = integer(turnTerminal?.event_seq);
	const nodeSeq = integer(nodeTerminal?.event_seq);
	const ownerMatches = Boolean(
		toolTerminalSeq &&
		turn &&
		node &&
		turn.status === expectedTurnStatus &&
		turn.terminal_at === turnTerminal?.occurred_at &&
		turn.conversation_id === route.conversation_id &&
		turn.actor_id === route.actor_id &&
		turn.node_run_id === route.node_run_id &&
		node.status === expectedNodeStatus &&
		node.terminal_at === nodeTerminal?.occurred_at &&
		node.flow_run_id === route.flow_run_id &&
		node.graph_snapshot_id === route.graph_version_id &&
		node.graph_node_id === route.graph_node_id &&
		turnSeq !== null &&
		nodeSeq !== null &&
		toolTerminalSeq < turnSeq &&
		turnSeq <= nodeSeq,
	);
	if (!ownerMatches) {
		return {
			ok: false,
			evidenceEventSeq: nodeSeq ?? turnSeq ?? toolTerminalSeq,
		};
	}
	if (rejectedCompletion) {
		const guards = db.sqlite
			.prepare(
				`SELECT guard.outcome, guard.result_json, guard.created_at,
				        recorded.event_seq, recorded.occurred_at, recorded.payload_json
				   FROM guard_checks guard
				   LEFT JOIN events recorded
				     ON recorded.event_type='guard_check.recorded'
				    AND recorded.subject_kind='guard_check'
				    AND recorded.subject_id=guard.guard_check_id
				  WHERE guard.node_run_id=? AND guard.guard_id='output_guard'`,
			)
			.all(route.node_run_id) as Array<Record<string, unknown>>;
		const guard = guards.length === 1 ? guards[0] : undefined;
		const guardResult = object(parseJson(text(guard?.result_json)));
		const guardEvent = object(parseJson(text(guard?.payload_json)));
		const guardSeq = integer(guard?.event_seq);
		if (
			!guard ||
			guard.outcome !== "failed" ||
			guardResult?.ok !== false ||
			guardEvent?.outcome !== "failed" ||
			guard.created_at !== guard.occurred_at ||
			guard.created_at !== turn?.terminal_at ||
			guard.created_at !== node?.terminal_at ||
			guardSeq === null ||
			toolTerminalSeq === null ||
			turnSeq === null ||
			!(toolTerminalSeq < guardSeq && guardSeq < turnSeq)
		) {
			return { ok: false, evidenceEventSeq: nodeSeq };
		}
	}
	if (toolCall.tool_id === "tool:ai_node.fail" || rejectedCompletion) {
		const count = db.sqlite
			.prepare(
				"SELECT COUNT(*) AS count FROM node_results WHERE node_run_id=?",
			)
			.get(route.node_run_id) as { count: number };
		return { ok: count.count === 0, evidenceEventSeq: nodeSeq };
	}
	const results = db.sqlite
		.prepare(
			`SELECT result.node_result_id, result.value_kind, result.text_body,
			        result.json_body, result.created_at, published.event_seq
			   FROM node_results result
			   JOIN events published
			     ON published.event_type='node_result.published'
			    AND published.subject_kind='node_result'
			    AND published.subject_id=result.node_result_id
			  WHERE result.node_run_id=?`,
		)
		.all(route.node_run_id) as Array<Record<string, unknown>>;
	const result = results.length === 1 ? results[0] : undefined;
	const argumentsRecord = object(toolCall.arguments_json);
	// The completion publishes `{ text, data? }` exactly as the model called it.
	const expectedText = text(argumentsRecord?.text);
	const expectedResult =
		expectedText === undefined
			? undefined
			: {
					text: expectedText,
					...(argumentsRecord?.data !== undefined ? { data: argumentsRecord.data } : {}),
				};
	const publishedResult = parseJson(text(result?.json_body));
	const resultSeq = integer(result?.event_seq);
	return {
		ok: Boolean(
			result &&
			result.value_kind === "json" &&
			expectedResult !== undefined &&
			contentJson(publishedResult) === contentJson(expectedResult) &&
			result.created_at === turn?.terminal_at &&
			resultSeq !== null &&
			turnSeq !== null &&
			nodeSeq !== null &&
			turnSeq <= resultSeq &&
			resultSeq <= nodeSeq,
		),
		evidenceEventSeq: nodeSeq,
	};
}

function validateChildTerminalControlAuthority(input: Readonly<{
	db: SessionDbHandle;
	route: Route;
	toolCall: NonNullable<
		ScenarioMappedModelResponse["response"]["tool_calls"]
	>[number];
	invocation: ToolInvocationRow;
	toolTerminal: Record<string, unknown> | undefined;
	turn: Record<string, unknown> | undefined;
	spawn: Record<string, unknown>;
}>): { ok: boolean; evidenceEventSeq: number | null } {
	const expectedStatus =
		input.toolCall.tool_id === "tool:ai_node.complete" ? "completed" : "failed";
	const expectedOutcome =
		input.toolCall.tool_id === "tool:ai_node.complete" ? "success" : "failure";
	const terminal = exactSubjectTerminalEvent(
		input.db,
		"turn",
		input.route.turn_id as string,
		"turn.terminal",
		expectedStatus,
	);
	const terminalSeq = integer(terminal?.event_seq);
	const toolTerminalSeq = integer(input.toolTerminal?.event_seq);
	const spawnId = text(input.spawn.agent_spawn_id);
	const resultItemId = text(input.spawn.result_item_id);
	const spawnTerminal = spawnId
		? input.db.sqlite
			.prepare(
			`SELECT event_seq, occurred_at, payload_json
			   FROM events
			  WHERE operation_id=? AND event_type='operation.terminal'`,
		)
			.get(spawnId) as Record<string, unknown> | undefined
		: undefined;
	const spawnTerminalPayload = object(
		parseJson(text(spawnTerminal?.payload_json)),
	);
	const resultItem = resultItemId
		? (input.db.sqlite
				.prepare(
					`SELECT item_id, conversation_id, item_kind, producer_turn_id,
					        json_body, created_at
					   FROM conversation_items WHERE item_id=?`,
				)
					.get(resultItemId) as
					| Record<string, unknown>
					| undefined)
		: undefined;
	const published = resultItem
		? (input.db.sqlite
				.prepare(
					`SELECT event_seq FROM events
					  WHERE event_type='conversation_item.published'
					    AND subject_kind='conversation_item' AND subject_id=?`,
				)
					.get(text(resultItem.item_id) ?? "") as
						| { event_seq: number }
						| undefined)
		: undefined;
	const parent = spawnId
		? input.db.sqlite
			.prepare(
			`SELECT parent.turn_id, parent.conversation_id
			   FROM agent_spawns spawn
			   JOIN tool_invocations tool
			     ON tool.tool_invocation_id=spawn.agent_spawn_id
			   JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			   JOIN turns parent ON parent.turn_id=call.turn_id
			  WHERE spawn.agent_spawn_id=?`,
		)
			.get(spawnId) as
			| { turn_id: string; conversation_id: string }
			| undefined
		: undefined;
	const publishedSeq = integer(published?.event_seq);
	const spawnTerminalSeq = integer(spawnTerminal?.event_seq);
	return {
		ok: Boolean(
			input.turn &&
			parent &&
			resultItem &&
			terminalSeq !== null &&
			toolTerminalSeq !== null &&
			publishedSeq !== null &&
			spawnTerminalSeq !== null &&
			input.turn.turn_id === input.route.turn_id &&
			input.turn.conversation_id === input.route.conversation_id &&
			input.turn.actor_id === input.route.actor_id &&
			input.turn.node_run_id === null &&
			input.turn.status === expectedStatus &&
			input.turn.terminal_at === terminal?.occurred_at &&
			input.spawn.operation_status === "finished" &&
			input.spawn.outcome === expectedOutcome &&
			input.spawn.terminal_at === spawnTerminal?.occurred_at &&
			spawnTerminalPayload?.operation_status === "finished" &&
			spawnTerminalPayload.outcome === expectedOutcome &&
			resultItem.item_kind === "tool_result" &&
			resultItem.conversation_id === parent.conversation_id &&
			resultItem.producer_turn_id === parent.turn_id &&
			toolTerminalSeq <= terminalSeq &&
			terminalSeq <= publishedSeq &&
			publishedSeq <= spawnTerminalSeq,
		),
		evidenceEventSeq: spawnTerminalSeq ?? terminalSeq ?? toolTerminalSeq,
	};
}

function exactSubjectTerminalEvent(
	db: SessionDbHandle,
	subjectKind: "turn" | "node_run",
	subjectId: string,
	eventType: "turn.terminal" | "node_run.terminal",
	status: string,
): Record<string, unknown> | undefined {
	const rows = db.sqlite
		.prepare(
			`SELECT event_seq, event_type, occurred_at, operation_id,
			        caused_by_event_seq, subject_kind, subject_id, payload_json
			   FROM events
			  WHERE event_type=? AND subject_kind=? AND subject_id=?`,
		)
		.all(eventType, subjectKind, subjectId) as Array<Record<string, unknown>>;
	if (rows.length !== 1) return undefined;
	const payload = object(parseJson(text(rows[0]?.payload_json)));
	return payload?.status === status ? rows[0] : undefined;
}
function deriveAgentSpawn(
	input: Parameters<typeof validateReplayCausality>[0],
	routes: readonly Route[],
	modelCallsById: ReadonlyMap<string, ModelCallRow>,
	responseRows: readonly Record<string, unknown>[],
	response: ScenarioMappedModelResponse,
	parentRoute: Route | undefined,
	invocation: ToolInvocationRow | undefined,
	toolCall: NonNullable<
		ScenarioMappedModelResponse["response"]["tool_calls"]
	>[number],
	exactAuthoringMissing: ExactAuthoringMissingResponse | undefined,
	drafts: LinkDraft[],
): void {
	const channelMatches = input.scenario_input.scenario.channels.filter(
		(candidate) =>
			candidate.kind === "spawned_agent" &&
			candidate.parent_channel_id === response.channel_id &&
			candidate.parent_turn_ordinal === response.turn_ordinal &&
			candidate.parent_call_ordinal === response.call_ordinal &&
			candidate.spawn_tool_call_id === toolCall.tool_call_id,
	);
	const channel = channelMatches.length === 1 ? channelMatches[0] : undefined;
	const spawnRows = invocation
		? (input.product_db.sqlite
				.prepare(
					`SELECT spawn.agent_spawn_id, spawn.mode, spawn.child_turn_id,
					        child.actor_id AS child_actor_id,
					        child.conversation_id AS child_conversation_id,
					        child.input_item_id AS child_input_item_id,
					        child.parent_turn_id, child.status AS child_status,
					        child.turn_ordinal AS child_turn_ordinal,
					        child.terminal_at AS child_terminal_at,
					        actor.parent_actor_id,
					        conversation.owner_actor_id,
					        child_input.item_kind AS child_input_kind,
					        child_input.producer_turn_id AS child_input_producer,
					        child_input.json_body AS child_input_json,
					        ready.event_seq AS child_ready_event_seq
					   FROM agent_spawns spawn
					   JOIN turns child ON child.turn_id=spawn.child_turn_id
					   JOIN actors actor ON actor.actor_id=child.actor_id
					   JOIN conversations conversation
					     ON conversation.conversation_id=child.conversation_id
					   JOIN conversation_items child_input
					     ON child_input.item_id=child.input_item_id
					   JOIN events ready
					     ON ready.event_type='turn.ready'
					    AND ready.subject_kind='turn'
					    AND ready.subject_id=child.turn_id
					    AND ready.event_seq=child.ready_event_seq
					  WHERE spawn.agent_spawn_id=?`,
				)
				.all(invocation.tool_invocation_id) as Array<
					Record<string, unknown>
				>)
		: [];
	const spawn = spawnRows.length === 1 ? spawnRows[0] : undefined;
	const parentResponse = parentRoute
		? responseRows.filter(
				(row) => row.entry_id === parentRoute.response_entry_id,
			)
		: [];
	const sourceItem = invocation?.source_tool_call_item_id
		? (input.product_db.sqlite
				.prepare(
					`SELECT item_id, conversation_id, producer_turn_id, item_kind,
					        json_body
					   FROM conversation_items WHERE item_id=?`,
				)
				.get(invocation.source_tool_call_item_id) as
					| Record<string, unknown>
					| undefined)
		: undefined;
	const sourceBody = object(parseJson(text(sourceItem?.json_body)));
	const parentIdentity = Boolean(
		parentRoute &&
		invocation &&
		parentResponse.length === 1 &&
		parentResponse[0]?.state === "completed" &&
		parentRoute.route_status === "matched" &&
		parentRoute.terminal_status === "completed" &&
		invocation.tool_id === "tool:agent.spawn" &&
		invocation.source_model_call_id === parentRoute.model_call_id &&
		invocation.source_model_tool_call_id === toolCall.tool_call_id &&
		sourceItem?.item_kind === "tool_call" &&
		sourceItem.conversation_id === parentRoute.conversation_id &&
		sourceItem.producer_turn_id === parentRoute.turn_id &&
		sourceBody?.model_tool_call_id === toolCall.tool_call_id &&
		sourceBody.tool_id === toolCall.tool_id &&
		runtimeReferenceResponseMatches({ scenario: input.scenario_input, db: input.product_db, model_call_id: parentRoute.model_call_id, response: { status: "completed", tool_calls: [toolCall] } }, projected => contentJson(sourceBody.arguments_json) === contentJson(projected.tool_calls![0]!.arguments_json)),
	);
	const result = object(invocation?.result_json);
	const rejectionCode = text(object(result?.error)?.code);
	const rejected = Boolean(
		parentIdentity &&
		invocation?.operation_status === "finished" &&
		invocation.outcome === "invalid" &&
		spawnRows.length === 0 &&
		(rejectionCode === "agent_spawn_child_busy" ||
			rejectionCode === "agent_spawn_cross_parent"),
	);
	if (rejected) {
		deriveToolFollowup(
			input,
			routes,
			modelCallsById,
			response,
			toolCall,
			invocation,
			exactAuthoringMissing,
			drafts,
		);
		drafts.push({
			link_id: linkId("agent", response.entry_id, toolCall.tool_call_id),
			link_kind: "agent_spawn_to_handoff",
			applicability: "inapplicable",
			source: {
				kind: "tool_invocation",
				id: invocation?.tool_invocation_id ?? toolCall.tool_call_id,
			},
			target: {
				kind: "spawn_rejection",
				id: invocation?.tool_invocation_id ?? toolCall.tool_call_id,
			},
			status: "inapplicable",
			failure_code: null,
			evidence_event_seq: invocation?.last_event_seq ?? null,
		});
		return;
	}

	const childRoutes =
		channel?.kind === "spawned_agent" && spawn
			? routes.filter((route) => route.channel_id === channel.channel_id)
			: [];
	const pendingAuthoringSpawn =
		invocation !== undefined &&
		exactPendingAuthoringAgentSpawn(
			input.product_db,
			invocation,
			exactAuthoringMissing,
			routes,
		);
	const backgroundChildCut = spawn?.mode === "background" && backgroundChildIsAuthoringCut({
		actor_id: text(spawn.child_actor_id) ?? null, conversation_id: text(spawn.child_conversation_id) ?? null,
		turn_id: text(spawn.child_turn_id) ?? null, status: spawn.child_status, mode: spawn.mode,
	}, exactAuthoringMissing?.route);
	const backgroundCallerCut = Boolean(spawn?.mode === "background" && parentRoute && invocation && exactAuthoringMissing &&
		["queued", "running", "waiting_input", "waiting_tool", "waiting_agent"].includes(String(spawn.child_status)) &&
		exactAuthoringMissing.route.actor_id === parentRoute.actor_id &&
		exactAuthoringMissing.route.conversation_id === parentRoute.conversation_id &&
		exactAuthoringMissing.route.turn_id === parentRoute.turn_id &&
		exactAuthoringMissing.route.call_ordinal === (parentRoute.call_ordinal ?? 0) + 1 &&
		exactAuthoringMissing.model.created_event_seq > (invocation.last_event_seq ?? Number.MAX_SAFE_INTEGER));
	const routeIdentity = Boolean(
		channel?.kind === "spawned_agent" &&
			spawn &&
			parentRoute &&
			spawn.parent_turn_id === parentRoute.turn_id &&
			spawn.parent_actor_id === parentRoute.actor_id &&
			spawn.owner_actor_id === spawn.child_actor_id &&
			spawn.child_input_kind === "user_input" &&
			spawn.child_input_producer === null &&
			(childRoutes.length > 0 || pendingAuthoringSpawn || backgroundChildCut || backgroundCallerCut) &&
			childRoutes.every(
				(route) =>
					route.actor_id === spawn.child_actor_id &&
					route.conversation_id === spawn.child_conversation_id &&
					route.turn_id === spawn.child_turn_id &&
					modelCallsById.has(route.model_call_id),
			),
	);
	const reuseOrigin =
		channel?.kind === "spawned_agent" && channel.same_actor_as_channel_id
			? routes.find(
					(candidate) =>
						candidate.channel_id === channel.same_actor_as_channel_id,
				)
			: undefined;
	const reuseIdentity =
		channel?.kind !== "spawned_agent" ||
		!channel.same_actor_as_channel_id ||
		Boolean(
			spawn &&
				reuseOrigin &&
				reuseOrigin.actor_id === spawn.child_actor_id &&
				reuseOrigin.conversation_id === spawn.child_conversation_id &&
				reuseOrigin.turn_id !== spawn.child_turn_id &&
				childRoutes.every((route) => route.actor_id === reuseOrigin.actor_id),
		);
	const handoffItem = invocation?.result_item_id
		? (input.product_db.sqlite
				.prepare(
					`SELECT item_id, conversation_id, producer_turn_id, item_kind,
					        item_ordinal, json_body, text_body
					   FROM conversation_items WHERE item_id=?`,
				)
				.get(invocation.result_item_id) as
					| Record<string, unknown>
					| undefined)
		: undefined;
	const handoffPublished = handoffItem
		? (input.product_db.sqlite
				.prepare(
					`SELECT event_seq FROM events
					  WHERE event_type='conversation_item.published'
					    AND subject_kind='conversation_item' AND subject_id=?`,
				)
					.all(text(handoffItem.item_id) ?? "") as Array<{ event_seq: number }>)
		: [];
	const spawnTerminal = invocation
		? exactToolTerminalEvent(input.product_db, invocation)
		: undefined;
	if (spawn?.mode === "background") {
		const admission = Boolean(parentIdentity && routeIdentity && reuseIdentity && handoffItem &&
			handoffPublished.length === 1 && handoffItem.item_kind === "tool_result" &&
			handoffItem.conversation_id === parentRoute?.conversation_id && handoffItem.producer_turn_id === parentRoute?.turn_id &&
			invocation && backgroundAgentAdmissionMatches({ native_mode: spawn.mode,
				requested_mode: object(toolInvocationInput(input.product_db, invocation))?.mode,
				invocation, spawn_id: spawn.agent_spawn_id, child_actor_id: spawn.child_actor_id,
				child_conversation_id: spawn.child_conversation_id, child_turn_id: spawn.child_turn_id,
				published_event_seq: integer(handoffPublished[0]?.event_seq), terminal_event_seq: integer(spawnTerminal?.event_seq),
			}));
		const parentPending = Boolean(admission && backgroundChildCut && parentRoute &&
			backgroundParentFollowupIsPending(input.product_db, parentRoute, modelCallsById.get(parentRoute.model_call_id), [...modelCallsById.values()]));
		deriveToolFollowup(input, routes, modelCallsById, response, toolCall, invocation, exactAuthoringMissing, drafts, parentPending);
		const deliveries = admission && parentRoute && invocation ? readBackgroundAgentDelivery(input.product_db,
			invocation.tool_invocation_id, text(spawn.child_turn_id)!, parentRoute) : [];
		const delivery = deliveries.find(candidate => routes.some(route => route.model_call_id === candidate.model_call_id &&
			(route.route_status === "matched" || route.model_call_id === exactAuthoringMissing?.route.model_call_id)));
		const report = admission && invocation && !delivery ? readBackgroundRestartReport(input.product_db, invocation.tool_invocation_id, text(spawn.child_turn_id)!, hostSigkillBoundaries(input)) : undefined;
        const pending = admission && !delivery && !report && (backgroundChildCut || backgroundCallerCut);
		drafts.push({ link_id: linkId("agent-admission", response.entry_id, toolCall.tool_call_id), link_kind: "agent_spawn_to_handoff",
			applicability: "implied", source: { kind: "tool_invocation", id: invocation?.tool_invocation_id ?? toolCall.tool_call_id },
			target: { kind: "background_admission", id: text(handoffItem?.item_id) ?? "missing" }, status: admission ? "verified" : "failed",
			failure_code: admission ? null : "agent_background_admission_mismatch", evidence_event_seq: integer(spawnTerminal?.event_seq) });
		drafts.push({ link_id: linkId("agent", response.entry_id, toolCall.tool_call_id), link_kind: "agent_spawn_to_handoff",
			applicability: pending ? "inapplicable" : "implied", source: { kind: "tool_invocation", id: invocation?.tool_invocation_id ?? toolCall.tool_call_id },
			target: { kind: report ? "background_restart_report" : "background_result_delivery", id: report ? String(report.event_seq) : delivery?.item_id ?? text(spawn.child_turn_id) ?? "missing" },
			status: delivery || report ? "verified" : pending ? "inapplicable" : "failed", failure_code: delivery || report || pending ? null : "agent_background_delivery_mismatch",
			evidence_event_seq: report?.event_seq ?? delivery?.event_seq ?? integer(spawnTerminal?.event_seq) });
		return;
	}
    const restarted = spawn?.mode === "foreground" && parentIdentity && routeIdentity && reuseIdentity && invocation
        ? readHostRestartToolProof(input.product_db, invocation.tool_invocation_id, hostSigkillBoundaries(input)) : undefined;
    if (restarted) {
        drafts.push({ link_id: linkId("agent", response.entry_id, toolCall.tool_call_id), link_kind: "agent_spawn_to_handoff", applicability: "inapplicable",
            source: { kind: "tool_invocation", id: invocation!.tool_invocation_id }, target: { kind: "result_handoff", id: "host_restart_interrupted_turn" }, status: "inapplicable", failure_code: null, evidence_event_seq: restarted.event_seq });
        return;
    }
	const terminalHandoff = Boolean(
		spawn?.mode === "foreground" &&
		invocation &&
		handoffItem &&
		handoffPublished.length === 1 &&
		spawnTerminal &&
		invocation.operation_status === "finished" &&
		(invocation.outcome === "success" || invocation.outcome === "failure") &&
		(spawn.child_status === "completed" || spawn.child_status === "failed") &&
		((spawn.child_status === "completed" &&
			invocation.outcome === "success") ||
			(spawn.child_status === "failed" && invocation.outcome === "failure")) &&
		handoffItem.item_kind === "tool_result" &&
		handoffItem.conversation_id === parentRoute?.conversation_id &&
		handoffItem.producer_turn_id === parentRoute?.turn_id &&
		integer(handoffPublished[0]?.event_seq) !== null &&
		integer(spawnTerminal.event_seq) !== null &&
		(integer(handoffPublished[0]?.event_seq) as number) <=
			(integer(spawnTerminal.event_seq) as number),
	);
	const nextParentRoutes = parentRoute
		? routes.filter(
				(route) =>
					route.channel_id === parentRoute.channel_id &&
					route.turn_ordinal === parentRoute.turn_ordinal &&
					route.call_ordinal === (parentRoute.call_ordinal ?? 0) + 1,
			)
		: [];
	const nextParent = nextParentRoutes.length === 1 ? nextParentRoutes[0] : undefined;
	const nextParentModel = nextParent
		? modelCallsById.get(nextParent.model_call_id)
		: undefined;
	const parentResumed = Boolean(
		terminalHandoff &&
		nextParent &&
		nextParentModel &&
		(nextParent.route_status === "matched" ||
			(exactAuthoringMissing?.route.model_call_id ===
				nextParent.model_call_id &&
				exactAuthoringMissing.route.operation_id === nextParent.operation_id &&
				exactAuthoringMissing.model.model_call_id ===
					nextParentModel.model_call_id &&
				exactAuthoringMissing.model.operation_id ===
					nextParentModel.operation_id &&
				exactAuthoringMissing.model.created_event_seq ===
					nextParentModel.created_event_seq)) &&
		nextParent.actor_id === parentRoute?.actor_id &&
		nextParent.conversation_id === parentRoute?.conversation_id &&
		nextParent.turn_id === parentRoute?.turn_id &&
		(integer(spawnTerminal?.event_seq) ?? Number.MAX_SAFE_INTEGER) <
			nextParentModel.created_event_seq,
	);
	const verified = parentIdentity && routeIdentity && reuseIdentity && terminalHandoff && parentResumed;
	const pendingAuthoringChild = Boolean(
		exactAuthoringMissing &&
			parentIdentity &&
			routeIdentity &&
			reuseIdentity &&
			spawn &&
			invocation?.operation_status === "running" &&
			invocation.outcome === undefined &&
			invocation.terminal_at === undefined &&
			spawn.child_status === "running" &&
			pendingAuthoringSpawn,
	);
	const pendingParentResume = Boolean(
		parentIdentity && routeIdentity && reuseIdentity && terminalHandoff &&
		nextParentRoutes.length === 0 && invocation &&
		exactAuthoringParentWaitingForSibling(
			input.product_db, invocation, exactAuthoringMissing, routes,
		),
	);
	const pendingAuthoring = pendingAuthoringChild || pendingParentResume;
	drafts.push({
		link_id: linkId("agent", response.entry_id, toolCall.tool_call_id),
		link_kind: "agent_spawn_to_handoff",
		applicability: pendingAuthoring ? "inapplicable" : "implied",
		source: {
			kind: "tool_invocation",
			id: invocation?.tool_invocation_id ?? toolCall.tool_call_id,
		},
		target: {
			kind: "result_handoff",
			id: text(handoffItem?.item_id) ?? text(spawn?.child_turn_id) ?? "missing",
		},
		status: verified
			? "verified"
			: pendingAuthoring
				? "inapplicable"
				: "failed",
		failure_code: verified || pendingAuthoring
			? null
			: !parentIdentity
				? "agent_parent_route_lineage_mismatch"
				: !routeIdentity || !reuseIdentity
					? "agent_child_response_lineage_mismatch"
					: !terminalHandoff
						? "agent_handoff_lineage_mismatch"
						: "agent_parent_resume_missing",
		evidence_event_seq:
			integer(spawnTerminal?.event_seq) ??
			integer(spawn?.child_ready_event_seq),
	});
}

/**
 * Authoring stops at the first missing response. A response already authored for a *different* parallel
 * Flow branch may not have been asked for yet when that stop happens; which branch reaches its next
 * request first is a matter of timing. Its links stay unverified (inapplicable), never verified, and the
 * strict run, which requires every response to be consumed, is what proves them.
 */
export function isDeferredSiblingBranchResponse(facts: Readonly<{
	authoring_missing_response: boolean;
	missing_channel_kind: string | null;
	missing_channel_id: string | null;
	response_channel_kind: string | null;
	response_channel_id: string;
	response_has_route: boolean;
	/** The routed response's Turn has not ended: its tool may still run (a question waits for the user) or its next request is not made yet. */
	response_turn_in_flight?: boolean;
}>): boolean {
	return (
		facts.authoring_missing_response &&
		(!facts.response_has_route || facts.response_turn_in_flight === true) &&
		facts.missing_channel_kind === "graph_ai_node" &&
		facts.response_channel_kind === "graph_ai_node" &&
		facts.missing_channel_id !== null &&
		facts.missing_channel_id !== facts.response_channel_id
	);
}

function deferUnconsumedSiblingBranchLinks(
	input: Parameters<typeof validateReplayCausality>[0],
	routes: readonly Route[],
	exactAuthoringMissing: ExactAuthoringMissingResponse | undefined,
	drafts: LinkDraft[],
): void {
	if (input.mode !== "authoring" || !exactAuthoringMissing) return;
	const modelCalls = listModelCallsSync(input.product_db);
	const kindOf = (channelId: string) =>
		input.scenario_input.scenario.channels.find((channel) => channel.channel_id === channelId)?.kind ?? null;
	for (const response of input.scenario_input.model_responses) {
		const yielded = isDeferredAuthoringYieldResponse({ scenario: input.scenario_input, response,
			blocked_by: input.authoring_waiting_record, evidence: input.authoring_yields ?? [],
			model_calls: modelCalls, routes, product_db: input.product_db });
		if (!yielded && !isDeferredSiblingBranchResponse({
			authoring_missing_response: true,
			missing_channel_kind: exactAuthoringMissing.route.channel_kind,
			missing_channel_id: exactAuthoringMissing.route.channel_id,
			response_channel_kind: kindOf(response.channel_id),
			response_channel_id: response.channel_id,
			response_has_route: exactRoute(routes, response) !== undefined,
			response_turn_in_flight: (() => {
				const turnId = exactRoute(routes, response)?.turn_id;
				if (!turnId) return false;
				const status = (input.product_db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string } | undefined)?.status;
				return status !== undefined && !TERMINAL_TURN_STATUSES.has(status);
			})(),
		})) continue;
		const responseLinkId = linkId("response", response.entry_id);
		const prefixes = [`${linkId("tool", response.entry_id)}:`, `${linkId("followup", response.entry_id)}:`, `${linkId("terminal-followup", response.entry_id)}:`,
			...(yielded ? [`${linkId("agent", response.entry_id)}:`, `${linkId("agent-admission", response.entry_id)}:`] : [])];
		for (const [at, draft] of drafts.entries()) {
			if (draft.status !== "failed" || !draft.link_id) continue;
			if (draft.link_id !== responseLinkId && !prefixes.some((prefix) => draft.link_id!.startsWith(prefix))) continue;
			if (draft.link_id === responseLinkId && exactRoute(routes, response) !== undefined) continue;
			drafts[at] = { ...draft, status: "inapplicable", applicability: "inapplicable", failure_code: null };
		}
	}
}

const TERMINAL_TURN_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "interrupted", "stopped", "crashed"]);

/**
 * Authoring stops at the first missing response. When Flow branches run side by side, another branch's Turn
 * can still be running right then, after a tool finished and before its next request was made. That
 * follow-up is deferred, not broken: same FlowRun, a different Conversation than the missing response,
 * a Turn that has not ended, and no next request yet. Strict mode and the missing response's own channel
 * never take this path.
 */
export function isInFlightBranchFollowup(facts: Readonly<{
	authoring_missing_response: boolean;
	missing_conversation_id: string | null;
	missing_flow_run_id: string | null;
	current_conversation_id: string | null;
	current_flow_run_id: string | null;
	current_turn_status: string | null;
	next_request_exists: boolean;
}>): boolean {
	return (
		facts.authoring_missing_response &&
		!facts.next_request_exists &&
		facts.missing_flow_run_id !== null &&
		facts.missing_flow_run_id === facts.current_flow_run_id &&
		facts.missing_conversation_id !== null &&
		facts.current_conversation_id !== null &&
		facts.missing_conversation_id !== facts.current_conversation_id &&
		facts.current_turn_status !== null &&
		!TERMINAL_TURN_STATUSES.has(facts.current_turn_status)
	);
}

/** The input exception requires a queued, ready sibling in the same frozen parallel section. */
export function isInFlightInputContinuation(facts: Parameters<typeof isInFlightBranchFollowup>[0] & Readonly<{
	current_node_status: string | null;
	answer_event_seq: number;
	turn_ready_event_seq: number | null;
	node_ready_event_seq: number | null;
	current_graph_node_id: string;
	missing_graph_node_id: string;
	graph: GraphDefinition;
}>): boolean {
	if (!isInFlightBranchFollowup(facts) || facts.current_turn_status !== "queued" ||
		facts.current_node_status !== "ready" || facts.turn_ready_event_seq === null ||
		facts.node_ready_event_seq === null || facts.turn_ready_event_seq <= facts.answer_event_seq ||
		facts.node_ready_event_seq <= facts.answer_event_seq) return false;
	const structure = parallelStructure(facts.graph);
	return structure.diagnostics.length === 0 && structure.sections.some(section => {
		const current = section.branches.find(branch => branch.nodeIds.has(facts.current_graph_node_id));
		const missing = section.branches.find(branch => branch.nodeIds.has(facts.missing_graph_node_id));
		return current !== undefined && missing !== undefined && current !== missing;
	});
}

function pendingAuthoringInputContinuation(
	db: SessionDbHandle,
	source: ModelCallRow,
	invocation: ToolInvocationRow,
	modelCalls: readonly ModelCallRow[],
	missing: ExactAuthoringMissingResponse | undefined,
	answerEventSeq: number,
): boolean {
	if (!missing || missing.route.channel_kind !== "graph_ai_node" ||
		!source.graph_version_id || source.graph_version_id !== missing.model.graph_version_id ||
		!source.graph_node_id || !missing.model.graph_node_id || !source.turn_id ||
		!source.node_run_id || source.turn_id !== invocation.turn_id ||
		source.conversation_id !== invocation.conversation_id || !invocation.source_model_tool_call_id)
		return false;
	const ready = db.sqlite.prepare(`
		SELECT turn.status AS turn_status, node.status AS node_status,
		       turn_ready.event_seq AS turn_ready_event_seq, node_ready.event_seq AS node_ready_event_seq
		FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		JOIN events turn_ready ON turn_ready.event_seq=turn.ready_event_seq
		  AND turn_ready.event_type='turn.ready' AND turn_ready.subject_kind='turn' AND turn_ready.subject_id=turn.turn_id
		JOIN events node_ready ON node_ready.event_seq=node.ready_event_seq
		  AND node_ready.event_type='node_run.ready' AND node_ready.subject_kind='node_run' AND node_ready.subject_id=node.node_run_id
		WHERE turn.turn_id=? AND turn.conversation_id=? AND node.node_run_id=?
		  AND node.flow_run_id=? AND node.graph_node_id=? AND flow.graph_snapshot_id=?
	`).get(source.turn_id, source.conversation_id, source.node_run_id, source.flow_run_id,
		source.graph_node_id, source.graph_version_id) as {
		turn_status: string; node_status: string; turn_ready_event_seq: number; node_ready_event_seq: number;
	} | undefined;
	const snapshot = readGraphSnapshotSync(db, source.graph_version_id);
	return !!ready && !!snapshot && isInFlightInputContinuation({
		authoring_missing_response: true,
		missing_conversation_id: missing.model.conversation_id ?? null,
		missing_flow_run_id: missing.model.flow_run_id ?? null,
		current_conversation_id: source.conversation_id ?? null,
		current_flow_run_id: source.flow_run_id ?? null,
		current_turn_status: ready.turn_status,
		current_node_status: ready.node_status,
		// Product facts, not ledger routes: an unclaimed ModelCall is already a request.
		next_request_exists: modelCalls.some(call => call.turn_id === source.turn_id && call.created_event_seq > source.created_event_seq),
		answer_event_seq: answerEventSeq,
		turn_ready_event_seq: ready.turn_ready_event_seq,
		node_ready_event_seq: ready.node_ready_event_seq,
		current_graph_node_id: source.graph_node_id,
		missing_graph_node_id: missing.model.graph_node_id,
		graph: snapshot.document.graph,
	});
}

function pendingAuthoringToolFollowup(
	db: SessionDbHandle,
	current: Route,
	missing: ExactAuthoringMissingResponse | undefined,
	routes: readonly Route[],
): ModelCallRow | undefined {
	if (!missing || !current.turn_id || current.route_status !== "matched" ||
		current.terminal_status !== "completed") return undefined;
	try {
		const spawn = readAgentSpawnByChildTurn(db, current.turn_id);
		const invocation = listToolInvocationsSync(db).find(
			(row) => row.tool_invocation_id === spawn.agent_spawn_id,
		);
		if (!invocation || !exactPendingAuthoringAgentSpawn(db, invocation, missing, routes))
			return undefined;
		const next = db.sqlite.prepare(
			"SELECT model_call_id FROM model_calls WHERE turn_id=? AND call_ordinal=?",
		).get(current.turn_id, (current.call_ordinal ?? 0) + 1) as { model_call_id: string } | undefined;
		const pending = listModelCallsSync(db).filter((call) =>
			call.turn_id === current.turn_id && call.model_call_id === next?.model_call_id &&
			call.actor_id === current.actor_id && call.conversation_id === current.conversation_id &&
			call.operation_status === "running" && call.outcome === undefined &&
			call.terminal_at === undefined && call.error_json === undefined &&
			call.response_first_item_id === undefined && call.response_last_item_id === undefined &&
			!routes.some((route) => route.model_call_id === call.model_call_id),
		);
		return pending.length === 1 ? pending[0] : undefined;
	} catch {
		return undefined;
	}
}

function exactAuthoringParentWaitingForSibling(
	db: SessionDbHandle,
	completed: ToolInvocationRow,
	missing: ExactAuthoringMissingResponse | undefined,
	routes: readonly Route[],
): boolean {
	if (!missing?.model.turn_id || !completed.turn_id) return false;
	try {
		const selected = readAgentSpawnByChildTurn(db, missing.model.turn_id);
		if (selected.agent_spawn_id === completed.tool_invocation_id ||
			selected.parent_model_call_id !== completed.source_model_call_id) return false;
		const sibling = listToolInvocationsSync(db).find(
			(row) => row.tool_invocation_id === selected.agent_spawn_id,
		);
		const parent = db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(completed.turn_id) as { status: string } | undefined;
		const calls = listModelCallsSync(db).filter((call) => call.turn_id === completed.turn_id);
		const source = calls.find((call) => call.model_call_id === completed.source_model_call_id);
		return Boolean(sibling && sibling.turn_id === completed.turn_id &&
			parent?.status === "waiting_agent" && source &&
			calls.every((call) => call.created_event_seq <= source.created_event_seq) &&
			exactPendingAuthoringAgentSpawn(db, sibling, missing, routes));
	} catch {
		return false;
	}
}

function exactPendingAuthoringAgentSpawn(
	db: SessionDbHandle,
	invocation: ToolInvocationRow,
	exactAuthoringMissing: ExactAuthoringMissingResponse | undefined,
	routes: readonly Route[],
): boolean {
	if (
		!exactAuthoringMissing ||
		invocation.operation_status !== "running" ||
		invocation.outcome !== undefined ||
		invocation.terminal_at !== undefined
	) {
		return false;
	}
	const rows = db.sqlite
		.prepare(
			`SELECT spawn.child_turn_id, child.actor_id, child.conversation_id,
			        child.status
			   FROM agent_spawns spawn
			   JOIN turns child ON child.turn_id=spawn.child_turn_id
			  WHERE spawn.agent_spawn_id=? AND spawn.mode='foreground'`,
		)
		.all(invocation.tool_invocation_id) as Array<{
		child_turn_id: string;
		actor_id: string;
		conversation_id: string;
		status: string;
	}>;
	const child = rows.length === 1 ? rows[0] : undefined;
	if (!child || child.status !== "running") return false;
	if (
		child.child_turn_id === exactAuthoringMissing.route.turn_id &&
		child.actor_id === exactAuthoringMissing.route.actor_id &&
		child.conversation_id === exactAuthoringMissing.route.conversation_id
	)
		return true;

	// Authoring admits one missing request. A sibling from the same real parent
	// response can already have started its request when admission intentionally
	// yields. Its native spawn exists, but no response or handoff has occurred.
	try {
		const selected = readAgentSpawnByChildTurn(
			db,
			exactAuthoringMissing.model.turn_id!,
		);
		const sibling = readAgentSpawnByChildTurn(db, child.child_turn_id);
		if (
			selected.agent_spawn_id === sibling.agent_spawn_id ||
			sibling.agent_spawn_id !== invocation.tool_invocation_id ||
			selected.parent_model_call_id !== sibling.parent_model_call_id ||
			sibling.parent_model_call_id !== invocation.source_model_call_id ||
			selected.child_actor_id === sibling.child_actor_id ||
			sibling.child_actor_id !== child.actor_id ||
			sibling.child_conversation_id !== child.conversation_id ||
			invocation.result_item_id !== undefined ||
			invocation.result_json !== undefined ||
			invocation.error_json !== undefined
		)
			return false;
		const calls = listModelCallsSync(db).filter(
			(call) => call.turn_id === child.child_turn_id,
		);
		const pending = calls.filter(
			(call) =>
				call.operation_status === "running" &&
				call.outcome === undefined &&
				call.terminal_at === undefined &&
				call.error_json === undefined &&
				call.response_first_item_id === undefined &&
				call.response_last_item_id === undefined,
		);
		return (
			pending.length === 1 &&
			!routes.some(
				(route) => route.model_call_id === pending[0]!.model_call_id,
			) &&
			calls.every(
				(call) =>
					call === pending[0] ||
					routes.some(
						(route) =>
							route.model_call_id === call.model_call_id &&
							route.route_status === "matched" &&
							route.terminal_status === "completed",
					),
			)
		);
	} catch {
		return false;
	}
}
function deriveCaptainGraphChains(
	input: Parameters<typeof validateReplayCausality>[0],
	routes: readonly Route[],
	drafts: LinkDraft[],
): void {
	for (const response of input.scenario_input.model_responses.filter(
		(entry) =>
			entry.channel_id === "captain" &&
			entry.response.tool_calls?.some(
				(call) => call.tool_id === "tool:graph.create" || call.tool_id === "tool:graph.update",
			),
	)) {
		const route = exactRoute(routes, response);
		const graphCalls = response.response.tool_calls?.filter(
			(call) => call.tool_id === "tool:graph.create" || call.tool_id === "tool:graph.update",
		);
		const graphCall = graphCalls?.length === 1 ? graphCalls[0] : undefined;
		const invocations =
			route && graphCall
				? listToolInvocationsSync(input.product_db).filter(
						(candidate) =>
							candidate.source_model_call_id === route.model_call_id &&
							candidate.source_model_tool_call_id === graphCall.tool_call_id &&
							candidate.tool_id === graphCall.tool_id,
					)
				: [];
		const invocation = invocations.length === 1 ? invocations[0] : undefined;
		const toolProof = invocation
			? exactSupportedToolTerminalProof(input.product_db, invocation)
			: undefined;
		const invocationExact = !!(
			route && route.route_status === "matched" &&
			route.terminal_status === "completed" &&
			invocations.length === 1 && invocation && toolProof &&
			invocation.source_model_call_id === route.model_call_id &&
			invocation.actor_id === route.actor_id &&
			invocation.conversation_id === route.conversation_id &&
			invocation.turn_id === route.turn_id
		);
		if (invocationExact && toolProof?.outcome !== "success") {
			// A real rejected mutation can be followed by a corrected candidate.
			// Its Model/Tool/result/follow-up chain is still checked separately;
			// rejection itself does not create a Graph revision to confirm or run.
			drafts.push({
				...inapplicable(
					"captain_to_graph", "model_call", route!.model_call_id,
					"tool_invocation", invocation!.tool_invocation_id,
				),
				link_id: linkId("captain-graph", response.entry_id),
				evidence_event_seq: toolProof!.terminalEventSeq,
			});
			continue;
		}
		const structured = object(toolProof?.result.structured);
		const graphId = text(structured?.graph_id);
		const previewId = text(structured?.graph_preview_id);
		// The real Graph ToolResult owns its candidate Snapshot identity. Selection
		// can change after later revisions and must not retarget earlier evidence.
		const snapshotId = text(structured?.graph_snapshot_id);
		const graphs = graphId
			? (input.product_db.sqlite
					.prepare("SELECT * FROM graphs WHERE graph_id = ?")
					.all(graphId) as Record<string, unknown>[])
			: [];
		const graph = graphs.length === 1 ? graphs[0] : undefined;
		const snapshots = graphId && snapshotId
			? (input.product_db.sqlite
					.prepare(
						`SELECT * FROM graph_snapshots
						 WHERE graph_id = ? AND graph_snapshot_id = ?`,
					)
					.all(graphId, snapshotId) as Record<string, unknown>[])
			: [];
		const snapshot = snapshots.length === 1 ? snapshots[0] : undefined;
		const flowRuns = snapshotId
			? (input.product_db.sqlite
					.prepare(
						`SELECT * FROM flow_runs WHERE graph_snapshot_id = ?
						 ORDER BY created_at, flow_run_id`,
					)
					.all(snapshotId) as Record<string, unknown>[])
			: [];
		const toolExact = !!(
			invocationExact &&
			toolProof?.outcome === "success" &&
			graphId &&
			previewId &&
			snapshotId
		);
		// An unconfirmed update is a valid Preview even when its Graph already
		// has an earlier confirmed Snapshot and completed FlowRuns.
		const pendingPreviewExact = snapshots.length === 0 && flowRuns.length === 0;
		const durableGraphExact = !!(
			graphs.length === 1 &&
			graph &&
			graph.graph_id === graphId &&
			snapshotId &&
			snapshots.length === 1 &&
			snapshot &&
			snapshot.graph_id === graphId &&
			snapshot.graph_snapshot_id === snapshotId &&
			flowRuns.every((flowRun) => flowRun.graph_snapshot_id === snapshotId)
		);
		const verified = toolExact && (pendingPreviewExact || durableGraphExact);
		const mutation = graphCall?.tool_id === "tool:graph.update" ? "update" : "create";
		const failureCode = verified
			? null
			: !route
				? "captain_route_missing"
				: invocations.length !== 1 || !toolProof
					? `captain_graph_${mutation}_tool_mismatch`
					: !toolExact
						? `captain_graph_${mutation}_result_mismatch`
						: "captain_graph_ownership_mismatch";
		const firstFlowRunId = text(flowRuns[0]?.flow_run_id);
		drafts.push({
			link_id: linkId("captain-graph", response.entry_id),
			link_kind: "captain_to_graph",
			applicability: "implied",
			source: {
				kind: "model_call",
				id: route?.model_call_id ?? coordinateId(response),
			},
			target: {
				kind: firstFlowRunId
					? "flow_run"
					: snapshot
						? "graph_snapshot"
						: "graph_preview",
				id: firstFlowRunId ?? (snapshot ? snapshotId : previewId) ?? "missing",
			},
			status: verified ? "verified" : "failed",
			failure_code: failureCode,
			evidence_event_seq: toolProof?.terminalEventSeq ?? null,
		});
	}
}

function deriveGuards(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
): void {
	for (const guard of productFlowRunIds(input.product_db).flatMap((flowRunId) =>
		listGuardChecksSync(input.product_db, flowRunId),
	)) {
		const nodeRun = listNodeRunsSync(input.product_db, guard.flow_run_id).find(
			(row) => row.node_run_id === guard.node_run_id,
		);
		const recordedEvents = input.product_db.sqlite
			.prepare(
				`SELECT event_seq, payload_json FROM events
				 WHERE event_type='guard_check.recorded'
				   AND subject_kind='guard_check' AND subject_id=?
				 ORDER BY event_seq`,
			)
			.all(guard.guard_check_id) as Array<{
				event_seq: number;
				payload_json: string;
			}>;
		const recorded = recordedEvents.length === 1 ? recordedEvents[0] : undefined;
		const payload = object(parseJson(recorded?.payload_json));
		const exactNode = !!(
			nodeRun &&
			nodeRun.flow_run_id === guard.flow_run_id &&
			nodeRun.graph_node_id === guard.graph_node_id &&
			nodeRun.attempt === guard.attempt
		);
		const exactEvent = !!(
			recorded &&
			payload &&
			payload.outcome === guard.outcome
		);
		const verified = exactNode && exactEvent;
		drafts.push({
			link_id: linkId("guard", guard.guard_check_id),
			link_kind: "guard_outcome",
			applicability: "implied",
			source: { kind: "guard_check", id: guard.guard_check_id },
			target: { kind: "node_run", id: guard.node_run_id },
			status: verified ? "verified" : "failed",
			failure_code: verified
				? null
				: !exactNode
					? "guard_target_attempt_mismatch"
					: "guard_event_identity_mismatch",
			evidence_event_seq: integer(recorded?.event_seq),
		});
	}
}

function deriveInputs(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
	exactAuthoringMissing: ExactAuthoringMissingResponse | undefined,
	routes: readonly Route[],
): void {
	const invocations = listToolInvocationsSync(input.product_db);
	const modelCalls = listModelCallsSync(input.product_db);
	for (const request of productFlowRunIds(input.product_db).flatMap(
		(flowRunId) => listInputRequestsSync(input.product_db, flowRunId),
	)) {
		const invocation = invocations.find(
			(row) => row.tool_invocation_id === request.input_request_id,
		);
		const createdEvents = inputRequestEvents(
			input.product_db,
			request.input_request_id,
			"input_request.created",
		);
		const answeredEvents = inputRequestEvents(
			input.product_db,
			request.input_request_id,
			"input_request.answered",
		);
		const cancelledEvents = inputRequestEvents(
			input.product_db,
			request.input_request_id,
			"input_request.cancelled",
		);
		const exactOwner = !!(
			invocation &&
			invocation.operation_id === request.input_request_id &&
			invocation.tool_id === "tool:user.input_request" &&
			sameOptional(invocation.flow_run_id, request.flow_run_id) &&
			sameOptional(invocation.node_run_id, request.node_run_id) &&
			sameOptional(invocation.graph_node_id, request.graph_node_id) &&
			createdEvents.length === 1
		);
		const sourceCall = invocation?.source_model_call_id
			? modelCalls.find(
					(row) => row.model_call_id === invocation.source_model_call_id,
				)
			: undefined;
		const sourceExact =
			!invocation?.source_model_call_id ||
			!!(
				sourceCall &&
				sourceCall.flow_run_id === invocation.flow_run_id &&
				sourceCall.node_run_id === invocation.node_run_id &&
				sourceCall.graph_node_id === invocation.graph_node_id
			);
		const pendingExact =
			request.status === "pending" &&
			invocation?.operation_status === "running" &&
			answeredEvents.length === 0 &&
			cancelledEvents.length === 0;
		const cancelledExact =
			request.status === "cancelled" &&
			invocation?.operation_status === "finished" &&
			(invocation.outcome === "cancelled" ||
				invocation.outcome === "interrupted") &&
			answeredEvents.length === 0 &&
			cancelledEvents.length === 1;
		const continuation = invocation
			? findInputContinuation(input.product_db, modelCalls, invocation)
			: undefined;
		const answeredResultExact =
			request.status === "answered" &&
			invocation?.operation_status === "finished" &&
			invocation.outcome === "success" &&
			invocation.result_json !== undefined &&
			answeredEvents.length === 1 &&
			cancelledEvents.length === 0;
		const continuationRecorded = continuation !== undefined && routes.some(route =>
			route.model_call_id === continuation.model_call_id && route.operation_id === continuation.operation_id &&
			route.model_call_created_event_seq === continuation.created_event_seq &&
			sameOptional(route.conversation_id, continuation.conversation_id) &&
			sameOptional(route.turn_id, continuation.turn_id) &&
			sameOptional(route.flow_run_id, continuation.flow_run_id) &&
			sameOptional(route.node_run_id, continuation.node_run_id) &&
			sameOptional(route.graph_version_id, continuation.graph_version_id) &&
			sameOptional(route.graph_node_id, continuation.graph_node_id));
		const answeredExact = answeredResultExact &&
			(!invocation?.source_model_call_id || continuationRecorded);
		const inFlight = exactOwner && sourceExact && answeredResultExact && !!sourceCall && !!invocation &&
			pendingAuthoringInputContinuation(input.product_db, sourceCall, invocation, modelCalls,
				exactAuthoringMissing, Number(answeredEvents[0]!.event_seq));
		const lifecycleExact = pendingExact || answeredExact || cancelledExact;
		const verified = exactOwner && sourceExact && lifecycleExact;
		const terminalEvent = answeredEvents[0] ?? cancelledEvents[0];
		drafts.push({
			link_id: linkId("input", request.input_request_id),
			link_kind: "input_wait_to_resume",
			applicability: inFlight ? "inapplicable" : "implied",
			source: { kind: "input_request", id: request.input_request_id },
			target: continuation
				? { kind: "model_call", id: continuation.model_call_id }
				: {
						kind: "tool_invocation",
						id: invocation?.tool_invocation_id ?? "missing",
					},
			status: inFlight ? "inapplicable" : verified ? "verified" : "failed",
			...(inFlight ? { diagnostic_code: "input_continuation_in_flight" } : {}),
			failure_code: verified || inFlight
				? null
				: !exactOwner || !sourceExact
					? "input_origin_mismatch"
					: "input_normalized_lifecycle_mismatch",
			evidence_event_seq:
				integer(terminalEvent?.event_seq) ??
				integer(createdEvents[0]?.event_seq),
		});
	}
}

function inputRequestEvents(
	db: SessionDbHandle,
	inputRequestId: string,
	eventType:
		| "input_request.created"
		| "input_request.answered"
		| "input_request.cancelled",
): Array<Record<string, unknown>> {
	return db.sqlite
		.prepare(
			`SELECT event_seq, event_type, payload_json FROM events
			 WHERE event_type=? AND subject_kind='input_request' AND subject_id=?
			 ORDER BY event_seq`,
		)
		.all(eventType, inputRequestId) as Array<Record<string, unknown>>;
}

function findInputContinuation(
	db: SessionDbHandle,
	modelCalls: readonly ModelCallRow[],
	invocation: ToolInvocationRow,
): ModelCallRow | undefined {
	const terminalEventSeq = integer(invocation.last_event_seq);
	if (
		!invocation.source_model_call_id ||
		!invocation.source_model_tool_call_id ||
		terminalEventSeq === null
	) {
		return undefined;
	}
	return modelCalls
		.filter(
			(call) =>
				call.created_event_seq > terminalEventSeq &&
				sameOptional(call.conversation_id, invocation.conversation_id) &&
				sameOptional(call.turn_id, invocation.turn_id) &&
				sameOptional(call.flow_run_id, invocation.flow_run_id) &&
				sameOptional(call.node_run_id, invocation.node_run_id),
		)
		.sort((left, right) => left.created_event_seq - right.created_event_seq)[0];
}

const RECOVERY_IDENTITY_TABLES = [
	["flow_runs", "flow_run_id"],
	["node_runs", "node_run_id"],
	["operations", "operation_id"],
	["model_calls", "model_call_id"],
	["tool_invocations", "tool_invocation_id"],
	["node_results", "node_result_id"],
	["output_node_emissions", "output_node_run_id"],
	["artifacts", "artifact_id"],
] as const;

const COMPLETED_SIDE_EFFECT_EVENT_TYPES = [
	"operation.terminal",
	"node_result.published",
	"output_node_emission.published",
] as const;

function recoveryIdentitySnapshot(
	db: SessionDbHandle,
): Readonly<Record<string, readonly string[]>> {
	return Object.freeze(
		Object.fromEntries(
			RECOVERY_IDENTITY_TABLES.map(([table, idColumn]) => [
				table,
				Object.freeze(
					(
						db.sqlite
							.prepare(
								`SELECT "${idColumn}" AS id FROM "${table}" ORDER BY "${idColumn}"`,
							)
							.all() as Array<{ id: string }>
					).map((row) => row.id),
				),
			]),
		),
	);
}

function maximumEventSeq(db: SessionDbHandle): number {
	const row = db.sqlite
		.prepare("SELECT COALESCE(MAX(event_seq), 0) AS maximum FROM events")
		.get() as { maximum: number };
	return row.maximum;
}

function completedSideEffectEvents(db: SessionDbHandle): readonly string[] {
	const placeholders = COMPLETED_SIDE_EFFECT_EVENT_TYPES.map(() => "?").join(
		", ",
	);
	return Object.freeze(
		(
			db.sqlite
				.prepare(
					`SELECT event_seq FROM events
		 WHERE event_type IN (${placeholders})
		 ORDER BY event_seq`,
				)
				.all(...COMPLETED_SIDE_EFFECT_EVENT_TYPES) as Array<{
					event_seq: number;
				}>
		).map((row) => String(row.event_seq)),
	);
}

function recoveryContinuationBaseline(
	db: SessionDbHandle,
): RecoveryContinuationBaseline {
	const recoverableFlowRunIds = (
		db.sqlite
			.prepare(
				`SELECT flow_run_id
         FROM flow_runs
         WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
         ORDER BY flow_run_id`,
			)
			.all() as Array<{ flow_run_id: string }>
	).map((row) => row.flow_run_id);
	const completedModelCalls = (
		db.sqlite
			.prepare(
				`SELECT call.model_call_id, call.turn_id, call.call_ordinal,
				        call.provider_id, call.model_id, call.response_first_item_id,
				        call.response_last_item_id, operation.outcome,
				        node.flow_run_id, node.node_run_id, node.graph_node_id,
				        flow.graph_snapshot_id
				   FROM model_calls call
				   JOIN operations operation ON operation.operation_id=call.model_call_id
				   JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				   JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				   JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
				  WHERE operation.operation_status='finished'
				  ORDER BY call.model_call_id`,
			)
			.all() as Record<string, unknown>[]
	).map((row) =>
		recoveryBehavioralFact(row, "model_call_id", {
			turn_id: row.turn_id,
			flow_run_id: row.flow_run_id,
			node_run_id: row.node_run_id,
			graph_snapshot_id: row.graph_snapshot_id,
			graph_node_id: row.graph_node_id,
			call_ordinal: row.call_ordinal,
			provider_id: row.provider_id,
			model_id: row.model_id,
			response_first_item_id: row.response_first_item_id,
			response_last_item_id: row.response_last_item_id,
			outcome: row.outcome,
		}),
	);
	const completedToolInvocations = (
		db.sqlite
			.prepare(
				`SELECT tool.tool_invocation_id, tool.tool_id,
				        tool.source_model_call_id, tool.source_tool_call_item_id,
				        tool.direct_input_json, tool.result_item_id, tool.result_json,
				        operation.outcome, node.flow_run_id, node.node_run_id,
				        node.graph_node_id, flow.graph_snapshot_id
				   FROM tool_invocations tool
				   JOIN operations operation
				     ON operation.operation_id=tool.tool_invocation_id
				   LEFT JOIN model_calls source_call
				     ON source_call.model_call_id=tool.source_model_call_id
				   LEFT JOIN turns owner_turn
				     ON owner_turn.turn_id=COALESCE(source_call.turn_id, tool.direct_turn_id)
				   LEFT JOIN node_runs node
				     ON node.node_run_id=COALESCE(owner_turn.node_run_id, tool.direct_node_run_id)
				   LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
				  WHERE operation.operation_status='finished'
				    AND node.flow_run_id IS NOT NULL
				  ORDER BY tool.tool_invocation_id`,
			)
			.all() as Record<string, unknown>[]
	).map((row) =>
		recoveryBehavioralFact(row, "tool_invocation_id", {
			flow_run_id: row.flow_run_id,
			node_run_id: row.node_run_id,
			graph_snapshot_id: row.graph_snapshot_id,
			graph_node_id: row.graph_node_id,
			source_model_call_id: row.source_model_call_id,
			source_tool_call_item_id: row.source_tool_call_item_id,
			tool_id: row.tool_id,
			direct_input_json: parseJson(text(row.direct_input_json)),
			result_item_id: row.result_item_id,
			result_json: parseJson(text(row.result_json)),
			outcome: row.outcome,
		}),
	);
	const nodeResults = (
		db.sqlite
			.prepare(
				`SELECT result.node_result_id, result.node_run_id, result.value_kind,
				        result.text_body, result.json_body, node.flow_run_id,
				        node.graph_node_id
				   FROM node_results result
				   JOIN node_runs node ON node.node_run_id=result.node_run_id
		 ORDER BY node_result_id`,
			)
			.all() as Record<string, unknown>[]
	).map((row) =>
		recoveryBehavioralFact(row, "node_result_id", {
			flow_run_id: row.flow_run_id,
			graph_node_id: row.graph_node_id,
		}),
	);
	const outputEmissions = (
		db.sqlite
			.prepare(
				`SELECT emission.output_node_run_id,
				        emission.source_node_result_id, node.flow_run_id,
				        node.graph_node_id
				   FROM output_node_emissions emission
				   JOIN node_runs node ON node.node_run_id=emission.output_node_run_id
				  ORDER BY emission.output_node_run_id`,
			)
			.all() as Record<string, unknown>[]
	).map((row) =>
		recoveryBehavioralFact(row, "output_node_run_id", {
			flow_run_id: row.flow_run_id,
			graph_node_id: row.graph_node_id,
		}),
	);
	return Object.freeze({
		recoverableFlowRunIds: Object.freeze(recoverableFlowRunIds),
		completedModelCalls: Object.freeze(completedModelCalls),
		completedToolInvocations: Object.freeze(completedToolInvocations),
		nodeResults: Object.freeze(nodeResults),
		outputEmissions: Object.freeze(outputEmissions),
	});
}

function recoveryBehavioralFact(
	row: Readonly<Record<string, unknown>>,
	identityColumn: string,
	behavioralIdentity: Readonly<Record<string, unknown>>,
): RecoveryBehavioralFact {
	const identityId = text(row[identityColumn]);
	const flowRunId = text(row.flow_run_id);
	if (!identityId || !flowRunId) {
		throw new Error(
			`Normalized recovery behavioral fact lacks ${identityColumn} or FlowRun identity.`,
		);
	}
	return Object.freeze({
		identityId,
		flowRunId: flowRunId,
		requestMatchKey: stableJson(behavioralIdentity),
	});
}

function validateRecoveryContinuation(
	input: Readonly<{
		db: SessionDbHandle;
		baseline: RecoveryContinuationBaseline;
		flowRunId: string;
	}>,
): { ok: boolean; failureCode?: string } {
	if (!input.baseline.recoverableFlowRunIds.includes(input.flowRunId)) {
		return {
			ok: false,
			failureCode: "recovery_incomplete_flow_lineage_missing",
		};
	}
	const current = recoveryContinuationBaseline(input.db);
	for (const [field, failureCode] of [
		["completedModelCalls", "recovery_completed_model_call_rerun"],
		["completedToolInvocations", "recovery_completed_tool_rerun"],
		["nodeResults", "recovery_completed_node_result_rerun"],
		["outputEmissions", "recovery_completed_output_rerun"],
	] as const) {
		const baselineFacts = input.baseline[field].filter(
			(fact) => fact.flowRunId === input.flowRunId,
		);
		const currentFacts = current[field].filter(
			(fact) => fact.flowRunId === input.flowRunId,
		);
		const baselineIdentityIds = new Set(
			baselineFacts.map((fact) => fact.identityId),
		);
		const baselineRequestMatchKeys = new Set(
			baselineFacts.map((fact) => fact.requestMatchKey),
		);
		for (const baselineFact of baselineFacts) {
			const retained = currentFacts.filter(
				(fact) => fact.identityId === baselineFact.identityId,
			);
			if (
				retained.length !== 1 ||
				retained[0]?.requestMatchKey !== baselineFact.requestMatchKey
			) {
				return {
					ok: false,
					failureCode: "recovery_completed_identity_changed",
				};
			}
		}
		if (
			currentFacts.some(
				(fact) =>
					!baselineIdentityIds.has(fact.identityId) &&
					baselineRequestMatchKeys.has(fact.requestMatchKey),
			)
		) {
			return { ok: false, failureCode };
		}
	}
	return { ok: true };
}

function validateRecoveryReopenEvidence(
	input: Readonly<{
		db: SessionDbHandle;
		evidence: readonly RecoveryReopenEvidence[] | undefined;
		flowRunId: string;
		boundaryEventSeq: number;
		afterEventSeq: number;
	}>,
): { ok: boolean; failureCode?: string } {
	const matches = (input.evidence ?? []).flatMap((candidate) => {
		const details = recoveryReopenEvidenceDetails.get(candidate);
		return details?.dbPath === input.db.session.db_path &&
			details.sessionId === input.db.session.session_id &&
			details.boundaryEventSeq > input.afterEventSeq &&
			details.boundaryEventSeq < input.boundaryEventSeq
			? [details]
			: [];
	});
	if (matches.length !== 1) {
		return { ok: false, failureCode: "recovery_reopen_evidence_missing" };
	}
	const details = matches[0]!;
	if (
		details.dbPath !== input.db.session.db_path ||
		details.sessionId !== input.db.session.session_id ||
		details.boundaryEventSeq >= input.boundaryEventSeq
	) {
		return { ok: false, failureCode: "recovery_reopen_identity_mismatch" };
	}
	return validateRecoveryReopenDetails(input.db, details, input.flowRunId);
}

function validateRecoveryReopenDetails(
	db: SessionDbHandle,
	details: RecoveryReopenEvidenceDetails,
	flowRunId: string,
): { ok: boolean; failureCode?: string } {
	const current = recoveryIdentitySnapshot(db);
	for (const [table] of RECOVERY_IDENTITY_TABLES) {
		const identitiesAtReopen = details.identitiesAtReopen[table] ?? [];
		const currentIdentities = current[table] ?? [];
		if (!identitiesAtReopen.every((id) => currentIdentities.includes(id))) {
			return { ok: false, failureCode: "recovery_pre_post_count_mismatch" };
		}
	}
	const operationsBefore = details.identitiesBeforeReopen.operations ?? [];
	const currentOperations = current.operations ?? [];
	if (!operationsBefore.every((id) => currentOperations.includes(id))) {
		return { ok: false, failureCode: "recovery_operation_identity_mismatch" };
	}
	const currentCompleted = completedSideEffectEvents(db);
	if (
		!details.completedSideEffectEventIds.every((id) =>
			currentCompleted.includes(id),
		)
	) {
		return {
			ok: false,
			failureCode: "recovery_completed_side_effect_duplicated",
		};
	}
	const continuation = validateRecoveryContinuation({
		db: db,
		baseline: details.continuationBaseline,
		flowRunId: flowRunId,
	});
	if (!continuation.ok) return continuation;
	return { ok: true };
}

function deriveRecovery(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
): void {
	deriveProcessLossFlowRestarts(input, drafts);
	deriveHostReopenContinues(input, drafts);
	derivePersistedInputReopens(input, drafts);
}

/** Current Input dependencies are owned by the tool, source call, and waiting Turn. */
function recoveryInputWaits(db: SessionDbHandle): RecoveryInputWait[] {
	const rows = db.sqlite.prepare(`
		SELECT request.input_request_id, request.status AS input_status,
		       tool.source_model_call_id, tool.source_tool_call_item_id,
		       call.turn_id, turn_row.actor_id, turn_row.conversation_id,
		       turn_row.status AS turn_status, node.node_run_id, node.graph_node_id,
		       node.attempt, node.status AS node_status, node.flow_run_id,
		       flow.graph_snapshot_id, flow.status AS flow_status,
		       operation.operation_status, operation.outcome
		FROM input_requests request
		JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		WHERE tool.tool_id='tool:user.input_request'
		ORDER BY request.input_request_id
	`).all() as Array<Record<string, unknown>>;
	return rows.map((row) => {
		const { input_status: inputStatus, turn_status: turnStatus, node_status: nodeStatus, flow_status: flowStatus,
			operation_status: operationStatus, outcome, ...identity } = row;
		return Object.freeze({
			inputRequestId: String(row.input_request_id),
			flowRunId: String(row.flow_run_id),
			turnId: String(row.turn_id),
			identity: stableJson(identity),
			pending: inputStatus === "pending" && (
				(turnStatus === "waiting_input" && nodeStatus === "waiting_input" &&
					["waiting_input", "paused"].includes(String(flowStatus))) ||
				(turnStatus === "paused" && nodeStatus === "paused" && flowStatus === "paused")
			) &&
				operationStatus === "running" && outcome === null,
		});
	});
}

function derivePersistedInputReopens(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
): void {
	const evidence = input.recovery_reopen_evidence ?? [];
	const currentWaits = recoveryInputWaits(input.product_db);
	const invocations = listToolInvocationsSync(input.product_db);
	const calls = listModelCallsSync(input.product_db);
	for (const [index, candidate] of evidence.entries()) {
		const details = recoveryReopenEvidenceDetails.get(candidate);
		if (!details || details.dbPath !== input.product_db.session.db_path ||
			details.sessionId !== input.product_db.session.session_id) continue;
		for (const wait of details.pendingInputWaits) {
			const current = currentWaits.find((row) => row.inputRequestId === wait.inputRequestId);
			const invocation = invocations.find((row) => row.tool_invocation_id === wait.inputRequestId);
			const retained = evidence.filter((value) => value === candidate).length === 1
				? validateRecoveryReopenDetails(input.product_db, details, wait.flowRunId)
				: { ok: false, failureCode: "recovery_reopen_evidence_missing" };
			const dependencyExact = current?.identity === wait.identity && drafts.some((link) =>
				link.link_kind === "input_wait_to_resume" && link.source.id === wait.inputRequestId && link.status === "verified");
			const continuation = invocation ? findInputContinuation(input.product_db, calls, invocation) : undefined;
			const answers = inputRequestEvents(input.product_db, wait.inputRequestId, "input_request.answered");
			const answerSeq = answers.length === 1 ? integer(answers[0]?.event_seq) : null;
			const commands = input.product_db.sqlite.prepare(`
				SELECT command_id FROM commands WHERE command_type='input.answer'
				  AND target_input_request_id=? AND status='applied'
			`).all(wait.inputRequestId);
			const continued = answerSeq === null ? [] : input.product_db.sqlite.prepare(`
				SELECT event_seq FROM events WHERE event_type='flow_run.continued'
				  AND subject_kind='flow_run' AND subject_id=? AND caused_by_event_seq=?
			`).all(wait.flowRunId, answerSeq) as Array<{ event_seq: number }>;
			const explicitContinues = readExplicitContinues(input.product_db, wait.flowRunId, details.boundaryEventSeq)
				.filter(control => answerSeq !== null && answerSeq < control.continued_seq &&
					continuation && control.applied_seq < continuation.created_event_seq);
			const answered = Boolean(answerSeq !== null && answerSeq > details.boundaryEventSeq &&
				commands.length === 1 && (continued.length === 1 || explicitContinues.length === 1) && continuation &&
				continuation.turn_id === wait.turnId && continuation.flow_run_id === wait.flowRunId &&
				(continued.length === 1 ? answerSeq < continued[0]!.event_seq && continued[0]!.event_seq < continuation.created_event_seq : true));
			const exact = retained.ok && dependencyExact && (current?.pending || answered);
			drafts.push({
				link_id: linkId("recovery-input", wait.inputRequestId, String(index)),
				link_kind: "recovery_no_rerun",
				applicability: "implied",
				source: { kind: "reopened_input_request", id: wait.inputRequestId },
				target: continuation ? { kind: "model_call", id: continuation.model_call_id }
					: { kind: "waiting_turn", id: wait.turnId },
				status: exact ? "verified" : "failed",
				failure_code: exact ? null : !retained.ok ? retained.failureCode ?? "recovery_reopen_evidence_missing"
					: !dependencyExact ? "recovery_input_dependency_mismatch" : "recovery_input_continuation_mismatch",
				evidence_event_seq: continuation?.created_event_seq ?? details.boundaryEventSeq,
			});
		}
	}
}

/** Pair a real Continue with the effect written inside its command transaction. */
function readExplicitContinues(db: SessionDbHandle, flowRunId: string, after: number) {
	return db.sqlite.prepare(`SELECT c.command_id, applied.event_seq AS applied_seq,
		continued.event_seq AS continued_seq FROM commands c
		JOIN events applied ON applied.subject_kind='command' AND applied.subject_id=c.command_id
		 AND applied.event_type='command.applied' AND json_extract(applied.payload_json,'$.command_type')='flow.continue'
		JOIN events continued ON continued.subject_id=c.target_flow_run_id AND continued.event_type='flow_run.continued'
		 AND continued.event_seq>? AND continued.event_seq<applied.event_seq
		WHERE c.command_type='flow.continue' AND c.status='applied' AND c.target_flow_run_id=?
		 AND NOT EXISTS(SELECT 1 FROM events other JOIN commands prior ON prior.command_id=other.subject_id
		  WHERE other.event_type='command.applied' AND prior.command_type='flow.continue'
		   AND prior.target_flow_run_id=c.target_flow_run_id
		   AND other.event_seq>continued.event_seq AND other.event_seq<applied.event_seq)
		ORDER BY applied.event_seq,continued.event_seq`).all(after, flowRunId) as Array<{
			command_id: string; applied_seq: number; continued_seq: number;
		}>;
}

function readHostReopenPauses(db: SessionDbHandle, boundary: number): HostReopenPause[] {
	const rows = db.sqlite.prepare(`SELECT pause.event_seq,pause.subject_id,pause.payload_json,
		flow.graph_snapshot_id,epoch.epoch_id,cut.event_seq AS cut_seq,cut.payload_json AS cut_json
		FROM events pause JOIN flow_runs flow ON flow.flow_run_id=pause.subject_id
		JOIN session_runtime_epochs epoch ON epoch.epoch_id=json_extract(pause.payload_json,'$.epoch_id')
		JOIN events cut ON cut.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq)
		JOIN events initiating ON initiating.event_seq=pause.caused_by_event_seq
		WHERE pause.event_type='flow_run.paused' AND pause.subject_kind='flow_run'
		 AND json_extract(pause.payload_json,'$.reason')='host_reopen'
		 AND pause.event_seq>? AND epoch.ended_event_seq IS NOT NULL
		 AND initiating.event_type='flow_run.pausing' AND initiating.subject_kind='flow_run'
		 AND initiating.subject_id=pause.subject_id AND initiating.payload_json=pause.payload_json
		 AND initiating.caused_by_event_seq=cut.event_seq AND initiating.event_seq>cut.event_seq
		ORDER BY pause.event_seq`).all(boundary) as Array<{
			event_seq: number; subject_id: string; payload_json: string;
			graph_snapshot_id: string; epoch_id: string; cut_seq: number; cut_json: string;
		}>;
	return rows.flatMap(row => {
		const payload = object(parseJson(row.payload_json));
		const cut = object(parseJson(row.cut_json));
		const members = payload?.retry_node_run_ids;
		const cutIds = cut?.node_run_ids;
		if (!Array.isArray(members) || !members.every(id => typeof id === "string") ||
			!Array.isArray(cutIds)) return [];
		const expected = cutIds.filter(id => db.sqlite.prepare(
			"SELECT 1 FROM node_runs WHERE node_run_id=? AND flow_run_id=?",
		).get(String(id), row.subject_id));
		if (stableJson(members) !== stableJson(expected)) return [];
		return [{
			flowRunId: row.subject_id, eventSeq: row.event_seq, epochId: row.epoch_id,
			cutSeq: row.cut_seq, members: members as string[], snapshotId: row.graph_snapshot_id,
		}];
	});
}

/** Same Flow, exact frozen members, one new attempt each, and no work before the command. */
function deriveHostReopenContinues(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
): void {
	const db = input.product_db;
	for (const pause of readHostReopenPauses(db, 0)) {
		const controls = readExplicitContinues(db, pause.flowRunId, pause.eventSeq);
		if (controls.length === 0) continue;
		const control = controls[0]!;
		// Retain all evidence globally, but require exactly one authentic proof for
		// this persisted pause/epoch. Duplicates for this pause still fail below.
		const matchingEvidence = (input.recovery_reopen_evidence ?? []).filter(candidate => {
			const detail = recoveryReopenEvidenceDetails.get(candidate);
			return detail?.dbPath === db.session.db_path &&
				detail.sessionId === db.session.session_id &&
				detail.hostPauses.some(captured => stableJson(captured) === stableJson(pause));
		});
		const details = matchingEvidence.length > 0
			? recoveryReopenEvidenceDetails.get(matchingEvidence[0]!) : undefined;
		const proof = validateRecoveryReopenEvidence({
			db, evidence: matchingEvidence, flowRunId: pause.flowRunId,
			boundaryEventSeq: control.applied_seq, afterEventSeq: 0,
		});
		const links = db.sqlite.prepare(`SELECT e.event_seq,
			json_extract(e.payload_json,'$.previous_node_run_id') AS previous,
			old.flow_run_id AS old_flow,old.graph_node_id AS old_node,old.attempt AS old_attempt,old.status AS old_status,
			fresh.flow_run_id AS new_flow,fresh.graph_node_id AS new_node,fresh.attempt AS new_attempt
			FROM events e JOIN node_runs fresh ON fresh.node_run_id=e.subject_id
			JOIN node_runs old ON old.node_run_id=json_extract(e.payload_json,'$.previous_node_run_id')
			WHERE e.event_type='node_run.attempt_linked' AND json_extract(e.payload_json,'$.kind')='host_reopen'
			AND e.caused_by_event_seq=? ORDER BY e.event_seq`).all(pause.eventSeq) as Array<Record<string, unknown>>;
		const membersExact = stableJson(links.map(link => link.previous)) === stableJson(pause.members) &&
			links.every(link => link.old_flow === pause.flowRunId && link.new_flow === pause.flowRunId &&
				link.old_node === link.new_node && link.old_status === "interrupted" &&
				Number(link.new_attempt) === Number(link.old_attempt) + 1 &&
				Number(link.event_seq) > pause.eventSeq && Number(link.event_seq) < control.continued_seq);
		const premature = !!details && [...listModelCallsSync(db), ...listToolInvocationsSync(db)]
			.some(work => work.flow_run_id === pause.flowRunId &&
				Number(work.created_event_seq) > details.boundaryEventSeq &&
				Number(work.created_event_seq) <= control.applied_seq);
		const flowRun = db.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?")
			.get(pause.flowRunId) as { graph_snapshot_id: string } | undefined;
		const runtimeValid = !input.resource_runtime_binding ||
			isReplayResourceRuntimeQuiescenceAttestationForBinding(
				input.resource_runtime_quiescence_attestation, input.resource_runtime_binding);
		const failure = !details ? "recovery_reopen_evidence_missing" : !proof.ok ? proof.failureCode ?? "recovery_reopen_evidence_missing" :
			!runtimeValid ? "recovery_runtime_evidence_invalid" :
			!membersExact || flowRun?.graph_snapshot_id !== pause.snapshotId ? "recovery_host_continue_lineage_mismatch" :
			premature ? "recovery_work_before_continue" : null;
		drafts.push({
			link_id: linkId("recovery-continue", control.command_id), link_kind: "recovery_no_rerun", applicability: "implied",
			source: { kind: "reopened_flow_run", id: pause.flowRunId },
			target: { kind: "continued_flow_run", id: pause.flowRunId },
			status: failure ? "failed" : "verified", failure_code: failure, evidence_event_seq: control.applied_seq,
		});
	}
}

function deriveProcessLossFlowRestarts(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
): void {
	const restarts = input.product_db.sqlite
		.prepare(`
			SELECT command.command_id, command.target_flow_run_id AS source_flow_run_id,
			       command.applied_flow_run_id AS restarted_flow_run_id,
			       source.status AS source_status,
			       source.graph_snapshot_id AS source_graph_snapshot_id,
			       restarted.status AS restarted_status,
			       restarted.graph_snapshot_id AS restarted_graph_snapshot_id
			FROM commands command
			LEFT JOIN flow_runs source ON source.flow_run_id=command.target_flow_run_id
			LEFT JOIN flow_runs restarted ON restarted.flow_run_id=command.applied_flow_run_id
			WHERE command.command_type='flow.restart' AND command.status='applied'
			ORDER BY command.terminal_at, command.command_id
		`)
		.all() as Array<{
			command_id: string;
			source_flow_run_id: string | null;
			restarted_flow_run_id: string | null;
			source_status: string | null;
			source_graph_snapshot_id: string | null;
			restarted_status: string | null;
			restarted_graph_snapshot_id: string | null;
		}>;
	let priorRestartEventSeq = 0;
	for (const restart of restarts) {
		const appliedEvents = input.product_db.sqlite
			.prepare(`
				SELECT event_seq, payload_json FROM events
				WHERE event_type='command.applied' AND subject_kind='command'
				  AND subject_id=? ORDER BY event_seq
			`)
			.all(restart.command_id) as Array<{
				event_seq: number;
				payload_json: string;
			}>;
		const applied = appliedEvents.length === 1 ? appliedEvents[0] : undefined;
		const terminalEvents = restart.source_flow_run_id
			? (input.product_db.sqlite
					.prepare(`
						SELECT event_seq, payload_json FROM events
						WHERE event_type='flow_run.terminal' AND subject_kind='flow_run'
						  AND subject_id=? ORDER BY event_seq
					`)
					.all(restart.source_flow_run_id) as Array<{
						event_seq: number;
						payload_json: string;
					}>)
			: [];
		const terminal =
			terminalEvents.length === 1 ? terminalEvents[0] : undefined;
		const appliedPayload = object(parseJson(applied?.payload_json));
		const terminalPayload = object(parseJson(terminal?.payload_json));
		const reopen =
			applied && restart.source_flow_run_id
				? validateRecoveryReopenEvidence({
						db: input.product_db,
						evidence: input.recovery_reopen_evidence,
						flowRunId: restart.source_flow_run_id,
						boundaryEventSeq: applied.event_seq,
						afterEventSeq: priorRestartEventSeq,
					})
				: { ok: false, failureCode: "recovery_restart_lineage_mismatch" };
		const runtimeEvidenceValid =
			!input.resource_runtime_binding ||
			isReplayResourceRuntimeQuiescenceAttestationForBinding(
				input.resource_runtime_quiescence_attestation,
				input.resource_runtime_binding,
			);
		const exactLineage = Boolean(
			applied &&
				terminal &&
				appliedPayload?.command_type === "flow.restart" &&
				terminalPayload?.status === "interrupted" &&
				terminal.event_seq < applied.event_seq &&
				restart.source_flow_run_id &&
				restart.restarted_flow_run_id &&
				restart.source_flow_run_id !== restart.restarted_flow_run_id &&
				restart.source_status === "interrupted" &&
				restart.source_graph_snapshot_id &&
				restart.source_graph_snapshot_id ===
					restart.restarted_graph_snapshot_id,
		);
		const exact = exactLineage && reopen.ok && runtimeEvidenceValid;
		drafts.push({
			link_id: linkId("recovery-restart", restart.command_id),
			link_kind: "recovery_no_rerun",
			applicability: "implied",
			source: {
				kind: "interrupted_flow_run",
				id: restart.source_flow_run_id ?? "missing",
			},
			target: {
				kind: "restarted_flow_run",
				id: restart.restarted_flow_run_id ?? "missing",
			},
			status: exact ? "verified" : "failed",
			failure_code: exact
				? null
				: !exactLineage
					? "recovery_restart_lineage_mismatch"
					: !reopen.ok
						? (reopen.failureCode ?? "recovery_reopen_evidence_missing")
						: "recovery_runtime_evidence_invalid",
			evidence_event_seq: applied?.event_seq ?? null,
		});
		if (applied) priorRestartEventSeq = applied.event_seq;
	}
}

function recoveryEvidenceBeforeSelection(
	db: SessionDbHandle,
	evidence: readonly RecoveryReopenEvidence[] | undefined,
	flowRunId: string,
	selectionEventSeq: number,
	afterEventSeq: number,
): { ok: boolean; failureCode?: string } {
	const details = (evidence ?? []).flatMap((candidate) => {
		const item = recoveryReopenEvidenceDetails.get(candidate);
		return item &&
			item.dbPath === db.session.db_path &&
			item.sessionId === db.session.session_id &&
			item.boundaryEventSeq > afterEventSeq &&
			item.boundaryEventSeq < selectionEventSeq
			? [item]
			: [];
	});
	if (details.length !== 1) {
		return { ok: false, failureCode: "recovery_reopen_evidence_missing" };
	}
	return validateRecoveryContinuation({
		db,
		baseline: details[0]!.continuationBaseline,
		flowRunId: flowRunId,
	});
}
function deriveOutputs(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
): void {
	for (const flowRunId of productFlowRunIds(input.product_db)) {
		const nodeRuns = listNodeRunsSync(input.product_db, flowRunId);
		const nodeResults = listNodeResultsSync(input.product_db, flowRunId);
		for (const output of listOutputNodeEmissionsSync(
			input.product_db,
			flowRunId,
		)) {
			const source = nodeResults.find(
				(row) => row.node_result_id === output.source_node_result_id,
			);
			const sourceNodeRun = source
				? nodeRuns.find((row) => row.node_run_id === source.node_run_id)
				: undefined;
			const outputNodeRun = nodeRuns.find(
				(row) => row.node_run_id === output.node_run_id,
			);
			const emissionEvents = input.product_db.sqlite
				.prepare(
					`SELECT event_seq, payload_json FROM events
					 WHERE event_type='output_node_emission.published'
					   AND subject_kind='output_node_emission' AND subject_id=?
					 ORDER BY event_seq`,
				)
				.all(output.output_emission_id) as Array<{
					event_seq: number;
					payload_json: string;
				}>;
			const emission =
				emissionEvents.length === 1 ? emissionEvents[0] : undefined;
			const payload = object(parseJson(emission?.payload_json));
			const verified = !!(
				source &&
				sourceNodeRun &&
				outputNodeRun &&
				emission &&
				payload &&
				source.flow_run_id === output.flow_run_id &&
				sourceNodeRun.flow_run_id === output.flow_run_id &&
				sourceNodeRun.result_node_result_id === source.node_result_id &&
				source.result_text === output.output_text &&
				stableJson(source.artifact_ids ?? []) ===
					stableJson(output.artifact_ids ?? []) &&
				outputNodeRun.flow_run_id === output.flow_run_id &&
				outputNodeRun.graph_node_id === output.graph_node_id &&
				outputNodeRun.status === "succeeded" &&
				payload.source_node_result_id === output.source_node_result_id
			);
			drafts.push({
				link_id: linkId("output", output.output_emission_id),
				link_kind: "output_provenance",
				applicability: "implied",
				source: { kind: "node_result", id: output.source_node_result_id },
				target: { kind: "output_emission", id: output.output_emission_id },
				status: verified ? "verified" : "failed",
				failure_code: verified ? null : "output_provenance_missing",
				evidence_event_seq: integer(emission?.event_seq),
			});
		}
	}
}

function productFlowRunIds(db: SessionDbHandle): string[] {
	return listFlowRunsSync(db).map((row) => row.flow_run_id);
}

function deriveExpectedIsolation(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
): void {
	const canaries = [...new Set(input.oracle_isolation_canaries ?? [])]
		.filter((value) => typeof value === "string" && value.length > 0)
		.slice(0, MAX_ORACLE_CANARIES + 1);
	const runtime = oracleRuntimeValues(input, canaries.length > 0);
	const leaked =
		!runtime.limitExceeded &&
		canaries.find((canary) =>
			runtime.values.some((value) => oracleValueContains(value, canary)),
		);
	const invalidCanaries =
		canaries.length > MAX_ORACLE_CANARIES ||
		(input.oracle_isolation_canaries?.length ?? 0) !==
			new Set(input.oracle_isolation_canaries ?? []).size;
	const acceptanceStructure = oracleComparatorStructure(
		input.scenario_input.scenario.acceptance,
	);
	drafts.push({
		link_id: "expected-oracle-isolation",
		link_kind: "expected_oracle_isolation",
		applicability: "implied",
		source: {
			kind: "acceptance_comparator_structure",
			id: `scenario_acceptance:${sha256(stableJson(acceptanceStructure)).slice(0, 16)}`,
		},
		target: { kind: "runtime_writers", id: "product_sqlite_and_owned_files" },
		status:
			leaked ||
			runtime.limitExceeded ||
			runtime.unsafeFilesystem ||
			runtime.schemaFailure ||
			invalidCanaries
				? "failed"
				: "verified",
		failure_code: runtime.unsafeFilesystem
			? "expected_oracle_filesystem_unsafe"
			: runtime.schemaFailure
				? "expected_oracle_schema_scan_failed"
				: invalidCanaries
					? "expected_oracle_canary_set_invalid"
					: runtime.limitExceeded
						? "expected_oracle_scan_limit"
						: leaked
							? "expected_oracle_leaked"
							: null,
		...(runtime.unsafeFilesystem
			? {
					diagnostic_code:
						runtime.unsafeFilesystemDiagnostic ?? "oracle_unknown",
				}
			: {}),
		evidence_event_seq: null,
	});
}

function oracleComparatorStructure(value: unknown): unknown {
	if (Array.isArray(value)) {
		return { kind: "array", length: value.length };
	}
	const record = object(value);
	if (record) {
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.map((key) => [key, oracleComparatorStructure(record[key])]),
		);
	}
	return { kind: value === null ? "null" : typeof value };
}

export type OracleRuntimeEntryOrigin =
	| "required_root"
	| "enumerated_child";

type OracleFilesystemErrorClass =
	| "enoent"
	| "eacces"
	| "eperm"
	| "ebusy"
	| "enotdir"
	| "eloop"
	| "eio"
	| "emfile"
	| "enfile"
	| "other";

export function oracleRuntimeEntryDisappeared(
	origin: OracleRuntimeEntryOrigin,
	error: unknown,
): boolean {
	return (
		origin === "enumerated_child" &&
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}

export type OracleRuntimeRoot = Readonly<{
	kind: "owned_workspace" | "runtime_artifacts";
	path: string;
	content_scanned_files?: readonly string[];
	trusted_internal_directory_symlinks?: readonly Readonly<{
		relative_path: string;
		target_path: string;
	}>[];
}>;

export type OracleRuntimeFilesystem = Readonly<{
	lstat(path: string): Readonly<{
		size: number;
		isSymbolicLink(): boolean;
		isDirectory(): boolean;
		isFile(): boolean;
	}>;
	readdir(path: string): readonly Readonly<{ name: string }>[];
	realpath(path: string): string;
	readFile(path: string): Readonly<{ toString(encoding: "utf8"): string }>;
}>;

type OracleRuntimeScanHooks = Readonly<{
	add(value: unknown, retain?: boolean): void;
	remainingBytes(): number;
	limitExceeded(): boolean;
	markLimitExceeded(): void;
	contentRequired?(): boolean;
}>;

const oracleRuntimeFilesystem: OracleRuntimeFilesystem = {
	lstat: (path) => lstatSync(path),
	readdir: (path) => readdirSync(path, { withFileTypes: true }),
	realpath: (path) => realpathSync(path),
	readFile: (path) => readFileSync(path),
};

export function scanOracleRuntimeRoot(
	root: OracleRuntimeRoot,
	hooks: OracleRuntimeScanHooks,
	filesystem: OracleRuntimeFilesystem = oracleRuntimeFilesystem,
): Readonly<{
	unsafeFilesystem: boolean;
	unsafeDiagnostic: string | null;
}> {
	let unsafeFilesystem = false;
	let unsafeDiagnostic: string | null = null;
	const markUnsafe = (diagnostic: string): void => {
		unsafeFilesystem = true;
		unsafeDiagnostic ??= diagnostic;
	};
	const diagnostic = (...parts: string[]): string =>
		["oracle", root.kind, ...parts].join("_");
	if (hooks.limitExceeded()) {
		return {
			unsafeFilesystem: false,
			unsafeDiagnostic: null,
		};
	}
	if (!isAbsolute(root.path)) {
		return {
			unsafeFilesystem: true,
			unsafeDiagnostic: diagnostic("root_path_invalid"),
		};
	}
	const contentScannedFiles = new Set(root.content_scanned_files ?? []);
	if (
		[...contentScannedFiles].some(
			(path) =>
				!path ||
				isAbsolute(path) ||
				path === ".." ||
				path.startsWith("../") ||
				path.includes("/../"),
		)
	) {
		return {
			unsafeFilesystem: true,
			unsafeDiagnostic: diagnostic("behavioral_file_config_invalid"),
		};
	}
	const rootPath = resolve(root.path);
	const trustedSymlinkEntries = root.trusted_internal_directory_symlinks ?? [];
	const trustedSymlinks = new Map(
		trustedSymlinkEntries.map((entry) => [
			entry.relative_path,
			entry.target_path,
		]),
	);
	if (
		trustedSymlinks.size !== trustedSymlinkEntries.length ||
		trustedSymlinkEntries.some(
			(entry) =>
				!entry.relative_path ||
				isAbsolute(entry.relative_path) ||
				entry.relative_path === ".." ||
				entry.relative_path.startsWith("../") ||
				entry.relative_path.includes("/../") ||
				!isAbsolute(entry.target_path),
		)
	) {
		return {
			unsafeFilesystem: true,
			unsafeDiagnostic: diagnostic("trusted_symlink_config_invalid"),
		};
	}
	const visitedTrustedSymlinks = new Set<string>();
	const visit = (
		path: string,
		relativePath: string,
		depth: number,
		origin: OracleRuntimeEntryOrigin,
	): void => {
		if (hooks.limitExceeded() || depth > 32) {
			hooks.markLimitExceeded();
			return;
		}
		let metadata: ReturnType<OracleRuntimeFilesystem["lstat"]>;
		try {
			metadata = filesystem.lstat(path);
		} catch (error) {
			if (!oracleRuntimeEntryDisappeared(origin, error)) {
				markUnsafe(
					diagnostic(
						origin,
						"lstat",
						oracleFilesystemErrorClass(error),
					),
				);
			}
			return;
		}
		const contentRequired = hooks.contentRequired?.() ?? true;
		if (relativePath) {
			hooks.add(`${root.kind}:${relativePath}`, contentRequired);
			if (hooks.limitExceeded()) return;
		}
		if (metadata.isSymbolicLink()) {
			const trustedTarget = trustedSymlinks.get(relativePath);
			if (!trustedTarget) {
				markUnsafe(diagnostic("untrusted_symlink"));
				return;
			}
			let actualTarget: string;
			let expectedTarget: string;
			try {
				actualTarget = filesystem.realpath(path);
			} catch (error) {
				markUnsafe(
					diagnostic(
						"trusted_symlink_realpath",
						oracleFilesystemErrorClass(error),
					),
				);
				return;
			}
			try {
				expectedTarget = filesystem.realpath(trustedTarget);
			} catch (error) {
				markUnsafe(
					diagnostic(
						"trusted_target_realpath",
						oracleFilesystemErrorClass(error),
					),
				);
				return;
			}
			if (actualTarget !== expectedTarget) {
				markUnsafe(diagnostic("trusted_target_mismatch"));
				return;
			}
			let targetMetadata: ReturnType<OracleRuntimeFilesystem["lstat"]>;
			try {
				targetMetadata = filesystem.lstat(actualTarget);
			} catch (error) {
				markUnsafe(
					diagnostic(
						"trusted_target_lstat",
						oracleFilesystemErrorClass(error),
					),
				);
				return;
			}
			if (!targetMetadata.isDirectory()) {
				markUnsafe(diagnostic("trusted_target_not_directory"));
				return;
			}
			visitedTrustedSymlinks.add(relativePath);
			visit(actualTarget, relativePath, depth + 1, "required_root");
			return;
		}
		if (metadata.isDirectory()) {
			let entries: ReturnType<OracleRuntimeFilesystem["readdir"]>;
			try {
				entries = [...filesystem.readdir(path)].sort((left, right) =>
					left.name.localeCompare(right.name),
				);
			} catch (error) {
				if (!oracleRuntimeEntryDisappeared(origin, error)) {
					markUnsafe(
						diagnostic(
							origin,
							"readdir",
							oracleFilesystemErrorClass(error),
						),
					);
				}
				return;
			}
			for (const entry of entries) {
				const childRelative = relativePath
					? `${relativePath}/${entry.name}`
					: entry.name;
				visit(
					join(path, entry.name),
					childRelative,
					depth + 1,
					"enumerated_child",
				);
			}
			return;
		}
		if (!metadata.isFile()) {
			markUnsafe(diagnostic(origin, "special_file"));
			return;
		}
		if (!contentRequired) return;
		if (contentScannedFiles.has(relativePath)) return;
		if (metadata.size > hooks.remainingBytes()) {
			hooks.markLimitExceeded();
			return;
		}
		try {
			hooks.add(filesystem.readFile(path).toString("utf8"));
		} catch (error) {
			if (!oracleRuntimeEntryDisappeared(origin, error)) {
				markUnsafe(
					diagnostic(
						origin,
						"read_file",
						oracleFilesystemErrorClass(error),
					),
				);
			}
		}
	};
	visit(rootPath, "", 0, "required_root");
	if (visitedTrustedSymlinks.size !== trustedSymlinks.size) {
		markUnsafe(diagnostic("trusted_symlink_unvisited"));
	}
	return { unsafeFilesystem, unsafeDiagnostic };
}

function oracleFilesystemErrorClass(
	error: unknown,
): OracleFilesystemErrorClass {
	const code =
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code.toLowerCase()
			: "other";
	switch (code) {
		case "enoent":
		case "eacces":
		case "eperm":
		case "ebusy":
		case "enotdir":
		case "eloop":
		case "eio":
		case "emfile":
		case "enfile":
			return code;
		default:
			return "other";
	}
}

function oracleRuntimeValues(
	input: Parameters<typeof validateReplayCausality>[0],
	scanContent: boolean,
): {
	values: string[];
	limitExceeded: boolean;
	unsafeFilesystem: boolean;
	unsafeFilesystemDiagnostic: string | null;
	schemaFailure: boolean;
} {
	const values: string[] = [];
	let valuesSeen = 0;
	let totalBytes = 0;
	let limitExceeded = false;
	let unsafeFilesystem = false;
	let unsafeFilesystemDiagnostic: string | null = null;
	let schemaFailure = false;
	const add = (value: unknown, retain = true): void => {
		if (limitExceeded || value === null || value === undefined) return;
		valuesSeen += 1;
		if (valuesSeen > ORACLE_SCAN_MAX_VALUES) {
			limitExceeded = true;
			return;
		}
		if (!retain) return;
		const serialized =
			typeof value === "string"
				? value
				: value instanceof Uint8Array
					? Buffer.from(value).toString("utf8")
					: typeof value === "number" || typeof value === "boolean"
						? String(value)
						: stableJson(value);
		const normalized = serialized.normalize("NFC");
		totalBytes += Buffer.byteLength(normalized);
		if (totalBytes > ORACLE_SCAN_MAX_BYTES) {
			limitExceeded = true;
			return;
		}
		values.push(normalized);
	};

	try {
		const tables = input.product_db.sqlite
			.prepare(
				`SELECT name FROM sqlite_master
			 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
			 ORDER BY name`,
			)
			.all() as { name: string }[];
		if (tables.length === 0) schemaFailure = true;
		for (const { name } of tables) {
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
				schemaFailure = true;
				continue;
			}
			const columns = input.product_db.sqlite
				.prepare(`PRAGMA table_info("${name}")`)
				.all() as Array<{ name: string }>;
			if (columns.length === 0) {
				schemaFailure = true;
				continue;
			}
			if (scanContent) {
				for (const row of input.product_db.sqlite
					.prepare(`SELECT * FROM "${name}"`)
					.all() as Record<string, unknown>[]) {
					for (const column of columns) add(row[column.name]);
				}
			}
		}
	} catch {
		schemaFailure = true;
	}
	if (scanContent) {
		const { acceptance: ignoredHarnessOwnedAcceptance, ...runtimeScenarioInput } =
			input.scenario_input.scenario;
		add(runtimeScenarioInput);
		for (const entry of input.scenario_input.conversation) add(entry);
		const ledgerRows = input.ledger.readRowsForExport();
		const {
			scenario_snapshot_json: ignoredHarnessOwnedScenarioSnapshot,
			...runtimeLedgerRun
		} = ledgerRows.run;
		add(runtimeLedgerRun);
		for (const row of ledgerRows.channels) add(row);
		for (const row of ledgerRows.responses) add(row);
		for (const row of ledgerRows.routes) add(row);
		for (const row of ledgerRows.causalLinks) add(row);
	}
	for (const root of input.oracle_runtime_roots ?? []) {
		const scan = scanOracleRuntimeRoot(root, {
			add,
			remainingBytes: () => ORACLE_SCAN_MAX_BYTES - totalBytes,
			limitExceeded: () => limitExceeded,
			markLimitExceeded: () => {
				limitExceeded = true;
			},
			contentRequired: () => scanContent,
		});
		if (scan.unsafeFilesystem) {
			unsafeFilesystem = true;
			unsafeFilesystemDiagnostic ??= scan.unsafeDiagnostic;
		}
	}

	return {
		values,
		limitExceeded,
		unsafeFilesystem,
		unsafeFilesystemDiagnostic,
		schemaFailure,
	};
}

function oracleValueContains(
	runtimeValue: string,
	oracleValue: string,
): boolean {
	if (runtimeValue.includes(oracleValue)) return true;
	const encoded = JSON.stringify(oracleValue).slice(1, -1);
	return encoded !== oracleValue && runtimeValue.includes(encoded);
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function deriveCleanup(
	input: Parameters<typeof validateReplayCausality>[0],
	runId: string,
	drafts: LinkDraft[],
): void {
	const report = input.resource_report;
	if (!report && (input.mode === "authoring" || input.defer_resource_cleanup)) {
		drafts.push(
			inapplicable(
				"resource_cleanup",
				"replay_run",
				runId,
				"resource_attempt",
				"not_finalized",
			),
		);
		return;
	}
	drafts.push(cleanupLink(report, runId, input.expected_attempt_id));
}

function cleanupLink(
	report: ReplayResourceFinalReport | undefined,
	runId: string,
	expectedAttemptId?: string,
	expectedOutcome: ReplayResourceFinalReport["outcome"] = "succeeded",
): CausalLink {
	const verified = isExactReplayResourceCleanupComplete({
		report,
		expected_run_id: runId,
		expected_attempt_id: expectedAttemptId,
		expected_outcome: expectedOutcome,
	});
	return deepFreeze({
		link_id: "resource-cleanup",
		link_kind: "resource_cleanup",
		applicability: "implied",
		source: { kind: "replay_run", id: runId },
		target: {
			kind: "resource_attempt",
			id: report?.identity.attempt_id ?? "missing",
		},
		status: verified ? "verified" : "failed",
		failure_code: verified ? null : "resource_cleanup_incomplete",
		evidence_event_seq: null,
	});
}

export function isExactReplayResourceCleanupComplete(
	input: Readonly<{
		report: ReplayResourceFinalReport | undefined;
		expected_run_id: string;
		expected_attempt_id?: string;
		expected_outcome?: ReplayResourceFinalReport["outcome"];
	}>,
): boolean {
	const report = input.report;
	const expectedOutcome = input.expected_outcome ?? "succeeded";
	const expectedStatus =
		expectedOutcome === "succeeded" ? "completed" : "failed";
	const grantedPortKeys = report
		? report.ledger.granted.ports.map(resourcePortKey)
		: [];
	const verifiedPortKeys = report
		? report.ledger.verified.ports.map(
				(port) => `${port.host}\u0000${port.port}`,
			)
		: [];
	const exactReleasedPorts =
		!!report &&
		new Set(grantedPortKeys).size === grantedPortKeys.length &&
		new Set(verifiedPortKeys).size === verifiedPortKeys.length &&
		grantedPortKeys.length === verifiedPortKeys.length &&
		report.ledger.verified.ports.every((port) => port.released === true) &&
		grantedPortKeys.every((key) => verifiedPortKeys.includes(key));
	return !!(
		report &&
		report.schema_version === 1 &&
		report.identity.run_id === input.expected_run_id &&
		nonblank(report.identity.attempt_id) &&
		(!input.expected_attempt_id ||
			report.identity.attempt_id === input.expected_attempt_id) &&
		report.status === expectedStatus &&
		report.outcome === expectedOutcome &&
		report.automatic_llm_retry === false &&
		report.violations_truncated === false &&
		report.violations.length === 0 &&
		report.cleanup.status === "completed" &&
		report.cleanup.errors.length === 0 &&
		report.ledger.observed.processes.every(
			(process) => process.status !== "running",
		) &&
		report.ledger.observed.protected_root_changes.length === 0 &&
		report.ledger.verified.process_scope_empty &&
		report.ledger.verified.owned_paths_removed &&
		exactReleasedPorts
	);
}

function strictLedgerRunCompleted(
	input: Parameters<typeof validateReplayCausality>[0],
	rows: ReturnType<ReplayLedger["readRowsForExport"]>,
): boolean {
	const run = rows.run;
	const scenario = input.scenario_input.scenario;
	const expectedConversation = input.scenario_input.conversation
		.map((entry) => stableJson(entry))
		.join("\n");
	return (
		run.run_id === input.ledger.runId &&
		run.scenario_id === scenario.scenario_id &&
		run.input_schema_version === 1 &&
		run.input_state === scenario.input_state &&
		run.status === "completed" &&
		nonblank(run.started_at) &&
		nonblank(run.finished_at) &&
		run.failure_code === null &&
		run.scenario_snapshot_json === stableJson(scenario) &&
		run.conversation_snapshot_jsonl === expectedConversation &&
		rows.responses.length > 0 &&
		rows.responses.length === input.scenario_input.model_responses.length &&
		rows.responses.every(
			(row) =>
				row.run_id === run.run_id &&
				row.scenario_id === run.scenario_id &&
				row.state === "completed" &&
				nonblank(row.claimed_at) &&
				nonblank(row.terminal_at) &&
				row.failure_code === null,
		) &&
		rows.routes.length === rows.responses.length &&
		rows.routes.every(
			(row) =>
				row.run_id === run.run_id &&
				row.scenario_id === run.scenario_id &&
				row.route_status === "matched" &&
				row.terminal_status === "completed" &&
				row.failure_code === null &&
				row.terminal_failure_code === null &&
				nonblank(row.terminal_at) &&
				positiveInteger(row.product_terminal_event_seq),
		)
	);
}

function resourcePortKey(port: { host: string; port: number }): string {
	return `${port.host}\u0000${port.port}`;
}

function validateDeclaredVocabulary(
	input: Parameters<typeof validateReplayCausality>[0],
	drafts: LinkDraft[],
	failures: string[],
	exactAuthoringMissing: boolean,
): void {
	if (input.mode === "authoring" && exactAuthoringMissing) return;
	const requested =
		input.scenario_input.scenario.acceptance.required_causal_links ?? [];
	for (const name of requested) {
		if (name === "resource_cleanup" && input.defer_resource_cleanup) continue;
		if (!SUPPORTED.has(name)) {
			failures.push("unsupported_required_link");
			continue;
		}
		const matches = drafts.filter((link) => link.link_kind === name);
		if (matches.length === 0) {
			drafts.push(
				failed(
					name as CausalLinkKind,
					"scenario_acceptance",
					name,
					"derived_product_fact",
					"missing",
					"declared_link_missing",
					"declared",
				),
			);
		} else if (!matches.some((link) => link.status === "verified")) {
			failures.push("declared_link_unverified");
		}
	}
}

function finalizeLinks(
	drafts: readonly LinkDraft[],
	failures: string[],
): readonly CausalLink[] {
	const normalized = drafts.map((draft) => ({
		...draft,
		link_id:
			draft.link_id ??
			linkId(
				draft.link_kind,
				draft.source.kind,
				draft.source.id,
				draft.target.kind,
				draft.target.id,
			),
	}));
	const byId = new Map<string, CausalLink>();
	for (const link of normalized) {
		const existing = byId.get(link.link_id);
		if (existing) {
			failures.push(
				stableJson(existing) === stableJson(link)
					? "duplicate_derived_link"
					: "conflicting_derived_link",
			);
			continue;
		}
		byId.set(link.link_id, deepFreeze(link));
	}
	const sorted = [...byId.values()].sort((left, right) =>
		left.link_id.localeCompare(right.link_id),
	);
	if (sorted.length > MAX_LINKS) {
		failures.push("causal_link_limit_exceeded");
		return deepFreeze(sorted.slice(0, MAX_LINKS));
	}
	return deepFreeze(sorted);
}

function exactRoute(
	routes: readonly Route[],
	response: ScenarioMappedModelResponse,
): Route | undefined {
	const matches = routes.filter(
		(route) =>
			route.channel_id === response.channel_id &&
			route.turn_ordinal === response.turn_ordinal &&
			route.call_ordinal === response.call_ordinal &&
			route.response_entry_id === response.entry_id,
	);
	return matches.length === 1 ? matches[0] : undefined;
}

function routeFromRow(value: Record<string, unknown>): Route {
	return {
		model_call_id: text(value.model_call_id) ?? "",
		operation_id: text(value.operation_id) ?? "",
		request_ref: nullableText(value.request_ref),
		model_call_created_event_seq: integer(value.model_call_created_event_seq),
		channel_id: nullableText(value.channel_id),
		channel_kind: nullableText(value.channel_kind),
		turn_ordinal: integer(value.turn_ordinal),
		call_ordinal: integer(value.call_ordinal),
		response_entry_id: nullableText(value.response_entry_id),
		route_status: text(value.route_status) ?? "invalid",
		terminal_status: text(value.terminal_status) ?? "pending",
		failure_code: nullableText(value.failure_code),
		product_terminal_event_seq: integer(value.product_terminal_event_seq),
		actor_id: nullableText(value.actor_id),
		conversation_id: nullableText(value.conversation_id),
		turn_id: nullableText(value.turn_id),
		flow_run_id: nullableText(value.flow_run_id),
		graph_version_id: nullableText(value.graph_version_id),
		node_run_id: nullableText(value.node_run_id),
		graph_node_id: nullableText(value.graph_node_id),
		spawn_input_message_id: nullableText(value.spawn_input_message_id),
		parent_channel_id: nullableText(value.parent_channel_id),
		parent_turn_ordinal: integer(value.parent_turn_ordinal),
		parent_call_ordinal: integer(value.parent_call_ordinal),
		parent_model_call_id: nullableText(value.parent_model_call_id),
		spawn_tool_invocation_id: nullableText(value.spawn_tool_invocation_id),
		spawn_model_tool_call_id: nullableText(value.spawn_model_tool_call_id),
		route_source: nullableText(value.route_source),
	};
}

function responseMatches(
	expected: ScenarioMappedModelResponse,
	persisted: unknown,
): boolean {
	const record = object(persisted);
	return (
		!!record &&
		contentJson({
			status: record.status,
			// Storage omits an empty final text, including replies that only contain commentary and tools.
			assistant_text: record.assistant_text ?? "",
			tool_calls: record.tool_calls ?? [],
			stop_reason: record.stop_reason,
		}) ===
			contentJson({
				status: expected.response.status,
				assistant_text: expected.response.assistant_text ?? "",
				tool_calls: expected.response.tool_calls ?? [],
				stop_reason: expected.response.stop_reason,
			})
	);
}

function contentJson(value: unknown): string {
	return stableJson(JSON.parse(stableJson(value)));
}

type ExactSupportedToolTerminalProof = Readonly<{
	outcome: "success" | "failure" | "denied";
	startedEventSeq: number;
	terminalEventSeq: number;
	terminalPayload: Record<string, unknown>;
	result: Record<string, unknown>;
}>;

function exactSupportedToolTerminalProof(
	db: SessionDbHandle,
	invocation: ToolInvocationRow,
): ExactSupportedToolTerminalProof | undefined {
	let cache = exactToolTerminalProofCaches.get(db);
	if (!cache) {
		cache = new Map();
		exactToolTerminalProofCaches.set(db, cache);
	}
	if (cache.has(invocation.tool_invocation_id)) {
		return cache.get(invocation.tool_invocation_id);
	}
	const proof = computeExactSupportedToolTerminalProof(db, invocation);
	cache.set(invocation.tool_invocation_id, proof);
	return proof;
}

function computeExactSupportedToolTerminalProof(
	db: SessionDbHandle,
	invocation: ToolInvocationRow,
): ExactSupportedToolTerminalProof | undefined {
	const outcome =
		invocation.outcome === "success" ||
		invocation.outcome === "failure" ||
		invocation.outcome === "denied"
			? invocation.outcome
			: undefined;
	if (
		!outcome ||
		invocation.operation_status !== "finished" ||
		!invocation.terminal_at
	) {
		return undefined;
	}
	const events = db.sqlite
		.prepare(
			`SELECT event_seq, event_type, occurred_at, operation_id,
			        caused_by_event_seq, subject_kind, subject_id, payload_json
			   FROM events
			  WHERE operation_id=?
			    AND event_type IN (
			      'operation.starting','operation.running','operation.terminal'
			    )
			  ORDER BY event_seq`,
		)
		.all(invocation.operation_id) as Array<Record<string, unknown>>;
	const started = events.filter(
		(event) => event.event_type === "operation.starting",
	);
	const running = events.filter(
		(event) => event.event_type === "operation.running",
	);
	const terminal = events.filter(
		(event) => event.event_type === "operation.terminal",
	);
	const startedEvent = started[0];
	const terminalEvent = terminal[0];
	const startedEventSeq = integer(startedEvent?.event_seq);
	const terminalEventSeq = integer(terminalEvent?.event_seq);
	const terminalPayload = object(parseJson(text(terminalEvent?.payload_json)));
	const result = exactToolResult(db, invocation.result_json, undefined);
	if (
		started.length !== 1 ||
		running.length > 1 ||
		terminal.length !== 1 ||
		!startedEvent ||
		!terminalEvent ||
		startedEventSeq === null ||
		terminalEventSeq === null ||
		startedEventSeq >= terminalEventSeq ||
		startedEvent.operation_id !== invocation.operation_id ||
		terminalEvent.operation_id !== invocation.operation_id ||
		startedEvent.subject_kind !== null ||
		startedEvent.subject_id !== null ||
		terminalEvent.subject_kind !== null ||
		terminalEvent.subject_id !== null ||
		!operationStartingWorkCountPayloadSchema.safeParse(
			parseJson(text(startedEvent.payload_json)),
		).success ||
		!terminalPayload ||
		terminalPayload.operation_status !== "finished" ||
		terminalPayload.outcome !== outcome ||
		startedEvent.occurred_at !== invocation.created_at ||
		terminalEvent.occurred_at !== invocation.terminal_at ||
		integer(invocation.created_event_seq) !== startedEventSeq ||
		integer(invocation.last_event_seq) !== terminalEventSeq ||
		!result ||
		(outcome === "success" && result.ok !== true) ||
		(outcome === "failure" && result.ok !== false)
	) {
		return undefined;
	}
	const operation = db.sqlite
		.prepare(
			`SELECT operation_kind, operation_status, outcome, created_at,
			        started_at, updated_at, terminal_at
			   FROM operations WHERE operation_id=?`,
		)
		.get(invocation.operation_id) as Record<string, unknown> | undefined;
	if (
		!operation ||
		operation.operation_kind !== "tool" ||
		operation.operation_status !== "finished" ||
		operation.outcome !== outcome ||
		operation.created_at !== startedEvent.occurred_at ||
		operation.updated_at !== terminalEvent.occurred_at ||
		operation.terminal_at !== terminalEvent.occurred_at
	) {
		return undefined;
	}
	return {
		outcome,
		startedEventSeq,
		terminalEventSeq,
		terminalPayload,
		result,
	};
}
function resetExactToolTerminalProofCaches(db: SessionDbHandle): void {
	exactToolTerminalProofCaches.delete(db);
}

function exactToolResult(
	ignoredDb: SessionDbHandle,
	inline: unknown,
	ignoredRef: string | undefined,
): Record<string, unknown> | undefined {
	const result = object(inline);
	return result &&
		typeof result.ok === "boolean" &&
		typeof result.summary === "string"
		? result
		: undefined;
}

function exactToolTerminalEvent(
	db: SessionDbHandle,
	invocation: ToolInvocationRow,
): Record<string, unknown> | undefined {
	const event = db.sqlite
		.prepare(
			`SELECT event_seq, event_type, occurred_at, operation_id,
			        caused_by_event_seq, subject_kind, subject_id, payload_json
			   FROM events
			  WHERE event_seq=? AND event_type='operation.terminal'
			    AND operation_id=?`,
		)
		.get(
			invocation.last_event_seq,
			invocation.operation_id,
		) as Record<string, unknown> | undefined;
	const payload = object(parseJson(text(event?.payload_json)));
	return event &&
		event.subject_kind === null &&
		event.subject_id === null &&
		payload?.operation_status === invocation.operation_status &&
		payload.outcome === invocation.outcome
		? event
		: undefined;
}
function toolInvocationInput(
	db: SessionDbHandle,
	invocation: ToolInvocationRow,
): JsonValue | undefined {
	if (invocation.input_json !== undefined) {
		return isJsonSafe(invocation.input_json) ? invocation.input_json : undefined;
	}
	if (!invocation.source_tool_call_item_id) return undefined;
	const item = db.sqlite
		.prepare(
			`SELECT json_body FROM conversation_items
			  WHERE item_id=? AND item_kind='tool_call'`,
		)
		.get(invocation.source_tool_call_item_id) as
		| { json_body: string | null }
		| undefined;
	const body = object(parseJson(item?.json_body));
	return isJsonSafe(body?.arguments_json) ? body.arguments_json : undefined;
}

function normalizedToolArguments(toolId: string, value: unknown): unknown {
	if (toolId !== "tool:agent.spawn") return value;
	const record = object(value);
	if (!record) return value;
	const target = object(record.target);
	return {
		...record,
		...(typeof record.prompt === "string"
			? { prompt: record.prompt.trim() }
			: {}),
		...(target
			? {
					target: {
						...target,
						...(typeof target.actor_id === "string"
							? { actor_id: target.actor_id.trim() }
							: {}),
						...(typeof target.teammate_id === "string"
							? { teammate_id: target.teammate_id.trim() }
							: {}),
					},
				}
			: {}),
	};
}

function expectedToolResultSnapshot(
	db: SessionDbHandle,
	response: ScenarioMappedModelResponse,
	toolCall: NonNullable<
		ScenarioMappedModelResponse["response"]["tool_calls"]
	>[number],
	invocation: ToolInvocationRow,
): Record<string, unknown> | undefined {
	const result = object(invocation.result_json);
	if (
		!result ||
		typeof result.ok !== "boolean" ||
		typeof result.summary !== "string"
	) {
		return undefined;
	}
	const providerMetadata = compactRecord({
		...(object(response.response.provider_metadata) ?? {}),
		...(object(toolCall.provider_metadata) ?? {}),
	});
	return compactRecord({
		toolCallId: toolCall.tool_call_id,
		toolId: toolCall.tool_id,
		ok: result.ok,
		summary: result.summary,
		modelText: result.modelText,
		structured: result.structured,
		contentRefs: result.contentRefs,
		toolArguments: toolInvocationInput(db, invocation),
		providerMetadata:
			Object.keys(providerMetadata).length > 0 ? providerMetadata : undefined,
	});
}

function compactRecord(
	value: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(value).filter(([, child]) => child !== undefined),
	);
}

function sameOptional(left: unknown, right: unknown): boolean {
	return (left ?? null) === (right ?? null);
}

function failed(
	linkKind: CausalLinkKind,
	sourceKind: string,
	sourceId: string,
	targetKind: string,
	targetId: string,
	failureCode: string,
	applicability: CausalLink["applicability"] = "implied",
): LinkDraft {
	return {
		link_kind: linkKind,
		applicability,
		source: { kind: sourceKind, id: sourceId },
		target: { kind: targetKind, id: targetId },
		status: "failed",
		failure_code: failureCode,
		evidence_event_seq: null,
	};
}

function inapplicable(
	linkKind: CausalLinkKind,
	sourceKind: string,
	sourceId: string,
	targetKind: string,
	targetId: string,
): LinkDraft {
	return {
		link_kind: linkKind,
		applicability: "inapplicable",
		source: { kind: sourceKind, id: sourceId },
		target: { kind: targetKind, id: targetId },
		status: "inapplicable",
		failure_code: null,
		evidence_event_seq: null,
	};
}

function coordinateId(response: ScenarioMappedModelResponse): string {
	return `${response.channel_id}:${response.turn_ordinal}:${response.call_ordinal}`;
}

function linkId(...parts: string[]): string {
	return parts.map((part) => part.replace(/[^A-Za-z0-9._:-]/gu, "_")).join(":");
}

function parseJson(value: string | null | undefined): unknown {
	if (typeof value !== "string") return undefined;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return undefined;
	}
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nullableText(value: unknown): string | null {
	return text(value) ?? null;
}

function integer(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value)
		? value
		: null;
}

function nonblank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function positiveInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) > 0;
}

function deepFreeze<T>(value: T): T {
	if (!value || typeof value !== "object" || Object.isFrozen(value))
		return value;
	for (const child of Object.values(value as Record<string, unknown>))
		deepFreeze(child);
	return Object.freeze(value);
}

export function validateNormalizedTerminalControlAuthority(
	input: Readonly<{
		product_db: SessionDbHandle;
		model_call_id: string;
		tool_invocation_id: string;
		model_tool_call_id: string;
		tool_id: "tool:ai_node.complete" | "tool:ai_node.fail";
	}>,
): Readonly<{ ok: boolean; evidence_event_seq: number | null }> {
	resetExactToolTerminalProofCaches(input.product_db);
	const model = listModelCallsSync(input.product_db).find(
		(row) => row.model_call_id === input.model_call_id,
	);
	const invocation = listToolInvocationsSync(input.product_db).find(
		(row) => row.tool_invocation_id === input.tool_invocation_id,
	);
	if (!model) return Object.freeze({ ok: false, evidence_event_seq: null });
	const route: Route = {
		model_call_id: model.model_call_id,
		operation_id: model.operation_id,
		request_ref: null,
		model_call_created_event_seq: model.created_event_seq,
		channel_id: null,
		channel_kind: null,
		turn_ordinal: null,
		call_ordinal: null,
		response_entry_id: null,
		route_status: "matched",
		terminal_status: model.operation_status,
		failure_code: null,
		product_terminal_event_seq: model.last_event_seq,
		actor_id: model.actor_id ?? null,
		conversation_id: model.conversation_id ?? null,
		turn_id: model.turn_id ?? null,
		flow_run_id: model.flow_run_id ?? null,
		graph_version_id: model.graph_version_id ?? null,
		node_run_id: model.node_run_id ?? null,
		graph_node_id: model.graph_node_id ?? null,
		spawn_input_message_id: null,
		parent_channel_id: null,
		parent_turn_ordinal: null,
		parent_call_ordinal: null,
		parent_model_call_id: null,
		spawn_tool_invocation_id: null,
		spawn_model_tool_call_id: null,
		route_source: null,
	};
	const result = validateTerminalControlAuthority(
		input.product_db,
		route,
		{
			tool_call_id: input.model_tool_call_id,
			tool_id: input.tool_id,
			arguments_json: invocation
				? (toolInvocationInput(input.product_db, invocation) ?? {})
				: {},
		},
		invocation,
	);
	return Object.freeze({
		ok: result.ok,
		evidence_event_seq: result.evidenceEventSeq,
	});
}
