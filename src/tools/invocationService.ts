import { GRAPH_CAPTAIN_DENIAL } from "./toolVisibility";
import { TOOL_HOST_CLOSING_BEFORE_EXECUTION_TEXT, TOOL_HOST_CLOSING_TEXT, UNAVAILABLE_TOOL_DESCRIPTION } from "../prompts";

import { didYouMean, findOmittedToolArgument, parseToolResultImages } from "../core";
import {
	effectiveAbilityPolicySchema,
	type JsonValue,
	validateJsonSchemaLite,
} from "../core";
import { assertToolInputWithinLimit } from "../core";
import { createToolCancellationBridge } from "./cancellation";
import { raceLocalReadWithCancellation } from "./executionLiveness";
import { buildToolArgumentPolicyEvidence } from "./policyEvidence";
import {
	captureSafeDataRecord,
	captureSafeJsonObjectOmittingUndefined,
	captureSafeJsonSnapshot,
	materializeCompatibleJson,
	TOOL_INVOCATION_REQUEST_IDENTITY_ERROR,
} from "./requestIdentity";
import type {
	AnyToolHandler,
	AtomicModelToolCallBatchExecutor,
	AtomicModelToolCallBatchMember,
	ExecuteToolInvocationInput,
	InvokeModelToolCallInput,
	ToolCancellationReason,
	ToolCancellationToken,
	ToolError,
	ToolExecutionContext,
	ToolInvocationExecution,
	ToolInvocationIds,
	ToolInvocationPersistence,
	ToolInvocationPersistenceEvent,
	ToolInvocationService,
	ToolOutcome,
	ToolRegistry,
	ToolRegistryReplaceBySourceInput,
	ToolRegistryUpdateResult,
	ToolResult,
	ToolTerminalPersistenceCleanup,
	ToolTerminalPersistenceCleanupDiagnostic,
	ToolTerminalPersistenceCleanupFailureCode,
	ToolTerminalPersistenceCleanupRetryResult,
	ToolTerminalPersistenceFallbackFailureCode,
} from "./types";
import { isTrustedToolInputValidationError } from "../core";
import { webInvocationPolicyDenial } from "./web/invocationPolicy";
import { AGENT_SPAWN_TOOL_ID, IMAGE_GENERATION_TOOL_ID, SHELL_EXEC_TOOL_ID } from "./toolIds";
import { IMAGE_GENERATION_CANCELLED_CODE } from "./image/contracts";

export type CreateToolInvocationServiceInput = {
	scratchManager?: ToolExecutionContext["scratchManager"];
	registry: ToolRegistry;
	persistence: ToolInvocationPersistence;
	now?: () => string;
	atomicModelToolCallBatchExecutor?: AtomicModelToolCallBatchExecutor;
};

const ErrorConstructor = Error;
const arrayIsArray = Array.isArray;
const defineProperty = Object.defineProperty;
const objectKeys = Object.keys;
const stringToLowerCase = Function.prototype.call.bind(
	String.prototype.toLowerCase,
) as (value: string) => string;

type RetainedTerminalPersistenceCleanup = {
	owner: ToolTerminalPersistenceCleanup;
	attempts: number;
	fallback_terminal_failure_code?: ToolTerminalPersistenceFallbackFailureCode;
	last_failure_code?: ToolTerminalPersistenceCleanupFailureCode;
};

export function createToolInvocationService(
	input: CreateToolInvocationServiceInput,
): ToolInvocationService {
	return new DefaultToolInvocationService(input);
}

class DefaultToolInvocationService implements ToolInvocationService {
	private readonly invocationSettlements = new Map<
		string,
		{ settled: boolean; completion: Promise<void> }
	>();
	private readonly pendingTerminalCleanups = new Map<
		string,
		RetainedTerminalPersistenceCleanup
	>();

	constructor(private readonly input: CreateToolInvocationServiceInput) {}

	get scratchManager() {
		return this.input.scratchManager;
	}

	listSpecs() {
		return this.input.registry.listSpecs();
	}

	getSpec(toolId: string) {
		return this.input.registry.getSpec(toolId);
	}

	replaceHandlersBySource(
		input: ToolRegistryReplaceBySourceInput,
	): ToolRegistryUpdateResult {
		return this.input.registry.replaceHandlersBySource(input);
	}

	async waitForInvocationsToSettle(input: {
		toolInvocationIds: readonly string[];
		timeoutMs?: number;
	}): Promise<{ pending: string[]; unavailable: string[] }> {
		const selected = [...new Set(input.toolInvocationIds)];
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const settled = Promise.all(selected.flatMap(id => this.invocationSettlements.get(id)?.completion ?? []));
			if (input.timeoutMs === undefined) await settled;
			else {
				await Promise.race([
					settled,
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, input.timeoutMs);
					}),
				]);
			}
		} finally {
			if (timer) clearTimeout(timer);
		}
		return {
			pending: selected.filter(
				(id) => this.invocationSettlements.get(id)?.settled === false,
			),
			unavailable: selected.filter((id) => !this.invocationSettlements.has(id)),
		};
	}

	private async trackInvocation<T>(
		id: string,
		run: () => Promise<T>,
	): Promise<T> {
		let resolve!: () => void;
		const state = {
			settled: false,
			completion: new Promise<void>((done) => {
				resolve = done;
			}),
		};
		this.invocationSettlements.set(id, state);
		try {
			return await run();
		} finally {
			state.settled = true;
			resolve();
		}
	}

	hasPendingTerminalPersistenceCleanups(): boolean {
		return this.pendingTerminalCleanups.size > 0;
	}

	async retryPendingTerminalPersistenceCleanups(input?: {
		toolInvocationIds: readonly string[];
	}): Promise<ToolTerminalPersistenceCleanupRetryResult> {
		const selected = input ? new Set(input.toolInvocationIds) : undefined;
		const cleaned: ToolTerminalPersistenceCleanupRetryResult["cleaned"] = [];
		for (const [key, retained] of this.pendingTerminalCleanups) {
			if (selected && !selected.has(key.split("\0")[0])) continue;
			const cleanupResult = await runTerminalCleanupTwice(retained);
			const diagnostic = terminalCleanupDiagnostic(
				retained,
				cleanupResult.cleaned ? "cleaned" : "retained",
			);
			if (cleanupResult.cleaned) {
				this.pendingTerminalCleanups.delete(key);
				cleaned.push(diagnostic);
			}
		}
		return {
			cleaned,
			pending: [...this.pendingTerminalCleanups.entries()]
				.filter(([key]) => !selected || selected.has(key.split("\0")[0]))
				.map(([, retained]) => terminalCleanupDiagnostic(retained, "retained")),
		};
	}

	async invokeModelToolCall(
		input: InvokeModelToolCallInput,
	): Promise<ToolInvocationExecution> {
		const request = captureSafeInvokeModelToolCallInput(input);
		const invalid = providerMalformedArgumentsError(request.tool_call) ?? omittedArgumentError(request.tool_call);
		return this.execute({
			tool_id: request.tool_call.tool_id,
			input: request.tool_call.arguments_json,
			surface: request.surface,
			visible_tool_ids: request.visible_tool_ids,
			provenance: request.provenance,
			effectivePolicy: request.effectivePolicy,
			refusalContext: request.refusalContext,
			cancellation: request.cancellation,
			invalid,
			model_tool_call_id: request.tool_call.tool_call_id,
			tool_invocation_id: request.tool_invocation_id,
			operation_id: request.operation_id,
		});
	}

	async invokeModelToolCallBatch(
		inputs: readonly InvokeModelToolCallInput[],
	): Promise<readonly ToolInvocationExecution[]> {
		if (inputs.length <= 1 || !inputs.some(isAgentSpawnModelCall)) {
			return Promise.all(
				inputs.map((request) => this.invokeModelToolCall(request)),
			);
		}
		if (!inputs.every(isAgentSpawnModelCall)) {
			throw atomicAgentSpawnBatchError(
				"agent_spawn_mixed_batch_invalid",
				"A model response containing multiple Tool calls cannot mix tool:agent.spawn with another Tool.",
			);
		}
		const executor = this.input.atomicModelToolCallBatchExecutor;
		if (!executor) {
			throw atomicAgentSpawnBatchError(
				"agent_spawn_atomic_batch_unavailable",
				"Atomic multiple Agent-spawn admission is unavailable.",
			);
		}

		const members: AtomicModelToolCallBatchMember[] = [];
		const validationFailures: (ToolError | undefined)[] = [];
		for (const rawInput of inputs) {
			const request = captureSafeInvokeModelToolCallInput(rawInput);
			if (request.cancellation?.aborted) {
				throw atomicAgentSpawnBatchError(
					"agent_spawn_batch_cancelled",
					"The Agent-spawn batch was cancelled before admission.",
				);
			}
			const invalid = providerMalformedArgumentsError(request.tool_call) ?? omittedArgumentError(request.tool_call);
			const handler = this.input.registry.getHandler(request.tool_call.tool_id);
			if (!handler) {
				throw atomicAgentSpawnBatchError(
					"tool_not_found",
					`No tool handler registered for ${request.tool_call.tool_id}.`,
				);
			}
			const schemaFailure = validateJsonSchemaLite(
				request.tool_call.arguments_json,
				handler.acceptedInputSchema ?? handler.spec.input_schema,
			);
			const runtimeCapabilityId = this.input.registry.getRuntimeCapabilityId(
				request.tool_call.tool_id,
			);
			const policyEvidence = captureSafeJsonSnapshot(
				buildToolArgumentPolicyEvidence({
					tool_id: request.tool_call.tool_id,
					spec: handler.spec,
					rawInput: request.tool_call.arguments_json,
					surface: request.surface,
					effectivePolicy: request.effectivePolicy,
				}),
			).value;
			const ids = await crossToolInvocationBoundary(() =>
				this.input.persistence.allocateIds({
					requested_tool_invocation_id: request.tool_invocation_id,
					requested_operation_id: request.operation_id,
					tool_id: request.tool_call.tool_id,
					request_identity: {
						tool_id: request.tool_call.tool_id,
						tool_kind: handler.spec.kind,
						runtime_capability_id: runtimeCapabilityId,
						invocation_surface: request.surface,
						model_tool_call_id: request.tool_call.tool_call_id,
						work_count_cwd: handler.workCountCwd ?? process.cwd(),
						tool_spec: handler.spec,
						input: request.tool_call.arguments_json,
						policy_evidence: policyEvidence,
						effective_policy_json: request.effectivePolicy,
						provenance: request.provenance,
					},
				}),
			);
			const context = toolExecutionContext(
				{
					tool_id: request.tool_call.tool_id,
					input: request.tool_call.arguments_json,
					surface: request.surface,
					provenance: request.provenance,
					effectivePolicy: request.effectivePolicy,
					cancellation: request.cancellation,
					model_tool_call_id: request.tool_call.tool_call_id,
				},
				ids,
				this.input.persistence,
				this.input.scratchManager,
				this.input.now,
				() => undefined,
			);
			let validationFailure: ToolError | undefined =
				invalid ??
				(schemaFailure
					? {
							code: "tool_input_schema_invalid",
							message: `Tool input did not match schema: ${schemaFailure}.`,
							retryable: false,
						}
					: undefined);
			if (!invalid) {
				try {
					await crossToolInvocationBoundary(() =>
						handler.validate?.(request.tool_call.arguments_json, context),
					);
				} catch (error) {
					// The runtime validator can name every invalid policy field even when
					// the provider's JSON Schema reported only the first mismatch.
					validationFailure = errorToToolError(error, "tool_input_invalid");
				}
			}
			validationFailures.push(validationFailure);
			const validatedSnapshot = request.tool_call.arguments_json;
			const requestIdentity = {
				tool_id: request.tool_call.tool_id,
				tool_kind: handler.spec.kind,
				runtime_capability_id: runtimeCapabilityId,
				invocation_surface: request.surface,
				model_tool_call_id: request.tool_call.tool_call_id,
				work_count_cwd: handler.workCountCwd ?? process.cwd(),
				tool_spec: handler.spec,
				input: request.tool_call.arguments_json,
				policy_evidence: policyEvidence,
				effective_policy_json: request.effectivePolicy,
				provenance: request.provenance,
			};
			members.push({
				request,
				ids,
				validated_input: validatedSnapshot,
				started_event: {
					event_type: "tools.tool_invocation.started",
					operation_id: ids.operation_id,
					tool_invocation_id: ids.tool_invocation_id,
					provenance: request.provenance,
					payload: toJsonValue(
						{
							tool_invocation_id: ids.tool_invocation_id,
							operation_id: ids.operation_id,
							tool_kind: handler.spec.kind,
							tool_id: request.tool_call.tool_id,
							runtime_capability_id: runtimeCapabilityId,
							invocation_surface: request.surface,
							model_tool_call_id: request.tool_call.tool_call_id,
							policy_evidence: policyEvidence,
							effective_policy_json: request.effectivePolicy,
							provenance: request.provenance,
						},
						"ToolInvocation started payload",
					),
					request_identity: requestIdentity,
				},
			});
		}
		if (validationFailures.some(Boolean)) {
			if (members.some((member) => member.ids.recorded_terminal_result?.ok)) {
				throw atomicAgentSpawnBatchError(
					"agent_spawn_batch_replay_conflict",
					"An invalid Agent-spawn batch cannot mix a recorded successful invocation with new validation results.",
				);
			}
			// No member reaches the Agent admission executor. Persist one invalid
			// result per requested call so every caller can give the model a real
			// call/result pair and let it correct the complete sibling batch.
			return this.recordRejectedAgentSpawnBatch(
				members,
				validationFailures.map((failure) =>
					failure
						? {
								...failure,
								message: `${failure.message} No Agents started; correct the arguments and resubmit the whole sibling batch.`,
							}
						: {
								code: "agent_spawn_batch_rejected",
								message:
									"No Agent started because a sibling tool:agent.spawn request has invalid arguments. Read its validation result, correct the arguments, and resubmit the complete sibling batch.",
								retryable: false,
							},
				),
			);
		}
		if (members.some((member) => member.ids.recorded_terminal_result)) {
			throw atomicAgentSpawnBatchError(
				"agent_spawn_batch_replay_conflict",
				"An atomic Agent-spawn batch cannot mix a recorded terminal invocation with new admissions.",
			);
		}
		let admitted: readonly ToolInvocationExecution[];
		try {
			admitted = await executor(members);
		} catch (error) {
			const admissionError = recoverableAtomicAgentSpawnAdmissionError(error);
			if (!admissionError) throw error;
			// A model-correctable admission rejection happened before commit.
			// Missing parent identity and other host invariants still fail the Turn.
			return this.recordRejectedAgentSpawnBatch(
				members,
				members.map(() => admissionError),
			);
		}
		// A background spawn's call ends at admission: record its terminal result now. A wait spawn's
		// call stays open until its child round settles it.
		const settled: ToolInvocationExecution[] = [];
		for (const [index, execution] of admitted.entries()) {
			const member = members[index];
			if (execution.result.completion || !member) {
				settled.push(execution);
				continue;
			}
			settled.push(await this.finish(member.ids, {
				tool_id: member.request.tool_call.tool_id,
				input: member.request.tool_call.arguments_json,
				surface: member.request.surface,
				provenance: member.request.provenance,
				effectivePolicy: member.request.effectivePolicy,
				model_tool_call_id: member.request.tool_call.tool_call_id,
			}, { outcome: outcomeForToolResult(execution.result), result: execution.result }));
		}
		return settled;
	}

	private async recordRejectedAgentSpawnBatch(
		members: readonly AtomicModelToolCallBatchMember[],
		failures: readonly ToolError[],
	): Promise<readonly ToolInvocationExecution[]> {
		const results: ToolInvocationExecution[] = [];
		for (const [index, member] of members.entries()) {
			const failure = failures[index];
			if (!failure)
				throw new ErrorConstructor("Missing Agent-spawn rejection result.");
			results.push(
				await this.execute({
					tool_id: member.request.tool_call.tool_id,
					input: member.request.tool_call.arguments_json,
					surface: member.request.surface,
					provenance: member.request.provenance,
					effectivePolicy: member.request.effectivePolicy,
					cancellation: member.request.cancellation,
					model_tool_call_id: member.request.tool_call.tool_call_id,
					tool_invocation_id: member.ids.tool_invocation_id,
					operation_id: member.ids.operation_id,
					invalid: failure,
				}),
			);
		}
		return results;
	}

	async execute(
		input: ExecuteToolInvocationInput,
	): Promise<ToolInvocationExecution> {
		const captured = captureSafeExecuteInput(input);
		// A node's already-refused mixed response keeps its batch reason before role or Web policy admission.
		const nodeMixedBatch = captured.surface === "ai_node_tool_call" &&
			(captured.invalid?.code === "agent_spawn_mixed_batch_invalid" || captured.invalid?.code === "ai_node_completion_mixed_batch_invalid");
		const graphAdmittedRequest =
			!nodeMixedBatch && (captured.surface === "ai_node_tool_call" || captured.surface === "agent_tool_call") &&
			captured.tool_id.startsWith("tool:graph.")
				? {
						...captured,
						deny: {
							...GRAPH_CAPTAIN_DENIAL,
						},
					}
				: captured;
		const webPolicyDenial = webInvocationPolicyDenial({
			toolId: graphAdmittedRequest.tool_id,
			rawInput: graphAdmittedRequest.input,
			policy: graphAdmittedRequest.effectivePolicy,
			graphNodeId: graphAdmittedRequest.provenance.graph_node_id,
			nodeRunId: graphAdmittedRequest.provenance.node_run_id,
			refusalContext: graphAdmittedRequest.refusalContext,
		});
		const request =
			graphAdmittedRequest.deny || nodeMixedBatch || !webPolicyDenial
				? graphAdmittedRequest
				: { ...graphAdmittedRequest, deny: webPolicyDenial };
		assertToolInputWithinLimit(request.input);
		const handler = this.input.registry.getHandler(request.tool_id);
		const runtimeCapabilityId = this.input.registry.getRuntimeCapabilityId(
			request.tool_id,
		);
		const policyEvidence = captureSafeJsonSnapshot(
			buildToolArgumentPolicyEvidence({
				tool_id: request.tool_id,
				spec: handler?.spec,
				rawInput: request.input,
				surface: request.surface,
				effectivePolicy: request.effectivePolicy,
			}),
		).value;
		// The schema is what models see. The runtime's own framework calls (an
		// InputNode's fixed question) use the handler's validation for their shape.
		const schemaFailure = handler && request.surface !== "framework"
			? validateJsonSchemaLite(request.input, handler.acceptedInputSchema ?? handler.spec.input_schema)
			: undefined;
		const ids = await crossToolInvocationBoundary(() =>
			this.input.persistence.allocateIds({
				requested_tool_invocation_id: request.tool_invocation_id,
				requested_operation_id: request.operation_id,
				tool_id: request.tool_id,
				request_identity: {
					tool_id: request.tool_id,
					tool_kind: handler?.spec.kind ?? "unknown",
					runtime_capability_id: runtimeCapabilityId,
					invocation_surface: request.surface,
					model_tool_call_id: request.model_tool_call_id,
					work_count_cwd: handler?.workCountCwd ?? process.cwd(),
					tool_spec: handler?.spec ?? unavailableToolSpec(request.tool_id),
					input: request.input,
					policy_evidence: policyEvidence,
					effective_policy_json: request.effectivePolicy,
					provenance: request.provenance,
				},
			}),
		);
		if (ids.recorded_terminal_result) {
			const recordedResult = captureToolResult(ids.recorded_terminal_result);
			return {
				tool_invocation_id: ids.tool_invocation_id,
				operation_id: ids.operation_id,
				model_tool_call_id: request.model_tool_call_id,
				result: recordedResult,
			};
		}
		return this.trackInvocation(ids.tool_invocation_id, async () => {
			const terminalPersistenceCleanups: ToolTerminalPersistenceCleanup[] = [];
			const context = toolExecutionContext(
				request,
				ids,
				this.input.persistence,
				this.input.scratchManager,
				this.input.now,
				(cleanup) => terminalPersistenceCleanups.push(cleanup),
			);
			// Decided before the start is recorded: a call refused here never runs its handler, so its start must
			// not open the wait the handler would have opened (a questionnaire's InputRequest).
			let validated: unknown;
			let refusal: { outcome: ToolOutcome; result: ToolResult } | undefined = request.cancellation?.aborted
				? { outcome: cancellationOutcome(request.cancellation.reason), result: cancelledToolResult(cancellationOutcome(request.cancellation.reason)) }
				: request.deny
					? { outcome: "denied", result: failedToolResult(request.deny) }
					: request.invalid
						? { outcome: "invalid", result: failedToolResult(request.invalid) }
						: !handler
							? { outcome: "invalid", result: failedToolResult({
									code: "tool_not_found",
									message: `No tool handler registered for ${request.tool_id}${didYouMean(request.tool_id, request.visible_tool_ids ?? [])}. Call only the tools supplied in this request, by their exact ids.`,
									retryable: false,
								}) }
							: schemaFailure
								? { outcome: "invalid", result: schemaFailureResult(handler, schemaFailure) }
								: undefined;
			if (!refusal && handler) {
				try {
					validated = handler.validate
						? await crossToolInvocationBoundary(() =>
								handler.validate?.(request.input, context),
							)
						: request.input;
				} catch (error) {
					refusal = { outcome: "invalid", result: failedToolResult(errorToToolError(error, "tool_input_invalid")) };
				}
			}
			await crossToolInvocationBoundary(() =>
				this.input.persistence.appendEvent({
					event_type: "tools.tool_invocation.started",
					...(refusal ? { refused: true as const } : {}),
					operation_id: ids.operation_id,
					tool_invocation_id: ids.tool_invocation_id,
					provenance: request.provenance,
					payload: toJsonValue(
						{
							tool_invocation_id: ids.tool_invocation_id,
							operation_id: ids.operation_id,
							tool_kind: handler?.spec.kind ?? "unknown",
							tool_id: request.tool_id,
							runtime_capability_id: runtimeCapabilityId,
							invocation_surface: request.surface,
							model_tool_call_id: request.model_tool_call_id,
							policy_evidence: policyEvidence,
							effective_policy_json: request.effectivePolicy,
							provenance: request.provenance,
						},
						"ToolInvocation started payload",
					),
					request_identity: {
						tool_id: request.tool_id,
						tool_kind: handler?.spec.kind ?? "unknown",
						runtime_capability_id: runtimeCapabilityId,
						invocation_surface: request.surface,
						model_tool_call_id: request.model_tool_call_id,
						work_count_cwd: handler?.workCountCwd ?? process.cwd(),
						tool_spec: handler?.spec ?? unavailableToolSpec(request.tool_id),
						input: request.input,
						policy_evidence: policyEvidence,
						effective_policy_json: request.effectivePolicy,
						provenance: request.provenance,
					},
				}),
			);

			if (refusal) return this.finish(ids, request, refusal);
			if (!handler) throw new Error("Tool handler disappeared after admission.");
			// A cancellation that arrived while the start was recorded still stops the call before its handler.
			if (request.cancellation?.aborted) {
				const outcome = cancellationOutcome(request.cancellation.reason);
				return this.finish(ids, request, { outcome, result: cancelledToolResult(outcome) });
			}

			try {
				const result = captureToolResult(
					await crossToolInvocationBoundary(() =>
						executeHandler(handler, validated, context),
					),
				);
				if (result.completion) {
					if (!this.input.persistence.supportsDeferredCompletion) {
						return this.finish(ids, request, {
							outcome: "failure",
							result: failedToolResult({
								code: "tool_deferred_completion_unsupported",
								message:
									"Tool requested deferred completion without normalized persistence authority.",
								retryable: false,
							}),
						});
					}
					return {
						tool_invocation_id: ids.tool_invocation_id,
						operation_id: ids.operation_id,
						model_tool_call_id: request.model_tool_call_id,
						result,
					};
				}
				return this.finish(
					ids,
					request,
					{
						outcome: outcomeForToolResult(result),
						result,
					},
					terminalPersistenceCleanups,
				);
			} catch (error) {
				const toolError = errorToToolError(error, "tool_handler_failed");
				return this.finish(
					ids,
					request,
					{
						outcome: outcomeForToolError(toolError, "failure"),
						result: failedToolResult(toolError),
					},
					terminalPersistenceCleanups,
				);
			}
		});
	}

	private async finish(
		ids: ToolInvocationIds,
		input: ExecuteToolInvocationInput,
		terminal: { outcome: ToolOutcome; result: ToolResult },
		terminalPersistenceCleanups: readonly ToolTerminalPersistenceCleanup[] = [],
	): Promise<ToolInvocationExecution> {
		terminal = withHostClosingText(input, terminal);
		const eventType = terminalEventType(terminal.outcome);
		const operationStatus =
			terminal.outcome === "interrupted" ? "crashed" : "finished";
		const event: ToolInvocationPersistenceEvent = {
			event_type: eventType,
			operation_id: ids.operation_id,
			tool_invocation_id: ids.tool_invocation_id,
			provenance: input.provenance,
			payload: toJsonValue(
				{
					tool_invocation_id: ids.tool_invocation_id,
					operation_id: ids.operation_id,
					operation_status: operationStatus,
					outcome: terminal.outcome,
					error: terminal.result.error,
				},
				"ToolInvocation terminal payload",
			),
			result: terminal.result,
			artifact_links: resultArtifactLinks(terminal.result),
		};
		try {
			await crossToolInvocationBoundary(() =>
				this.input.persistence.appendEvent(event),
			);
		} catch {
			if (input.tool_id === "tool:shell.exec" && input.cancellation?.aborted && input.cancellation.reason === "host_closing" && terminal.outcome === "failure" && terminal.result.error?.code === "shell_host_closing") {
				// Retain the observed result itself. A generic failure fence would
				// erase the command's confirmed close and make recovery ambiguous.
				const owner: ToolTerminalPersistenceCleanup = {
					resource_kind: "host_closing_shell_result",
					resource_id: ids.tool_invocation_id,
					cleanup: async () => {
						try {
							await this.input.persistence.appendEvent(event);
							return { status: "cleaned" };
						} catch { return { status: "failed", failure_code: "negative_result" }; }
					},
				};
				const key = terminalCleanupKey(ids.tool_invocation_id, owner);
				const retained: RetainedTerminalPersistenceCleanup = { owner, attempts: 0 };
				this.pendingTerminalCleanups.set(key, retained);
				if ((await runTerminalCleanupTwice(retained)).cleaned) this.pendingTerminalCleanups.delete(key);
				return {
					tool_invocation_id: ids.tool_invocation_id,
					operation_id: ids.operation_id,
					model_tool_call_id: input.model_tool_call_id,
					result: failedToolResult({ code: "tool_terminal_persistence_failed", message: "Tool invocation terminal persistence failed.", retryable: true,
						detail_json: { kind: "host_closing_shell_result_pending", tool_invocation_id: ids.tool_invocation_id } }),
				};
			}
			const fallbackEvent: ToolInvocationPersistenceEvent = {
				event_type: "tools.tool_invocation.failed",
				operation_id: ids.operation_id,
				tool_invocation_id: ids.tool_invocation_id,
				provenance: input.provenance,
				payload: toJsonValue(
					{
						tool_invocation_id: ids.tool_invocation_id,
						operation_id: ids.operation_id,
						operation_status: "finished",
						outcome: "failure",
						error: {
							code: "tool_terminal_persistence_failed",
							message: "Tool invocation terminal persistence failed.",
							retryable: true,
						},
					},
					"ToolInvocation terminal persistence fallback payload",
				),
				result: failedToolResult({
					code: "tool_terminal_persistence_failed",
					message: "Tool invocation terminal persistence failed.",
					retryable: true,
				}),
			};
			let fallbackStatus: "persisted" | "failed" = "persisted";
			let fallbackFailureCode:
				| ToolTerminalPersistenceFallbackFailureCode
				| undefined;
			try {
				if (this.input.persistence.fenceTerminalPersistenceFailure) {
					await crossToolInvocationBoundary(() =>
						this.input.persistence.fenceTerminalPersistenceFailure?.(
							fallbackEvent,
						),
					);
				} else {
					await crossToolInvocationBoundary(() =>
						this.input.persistence.appendEvent(fallbackEvent),
					);
				}
			} catch {
				fallbackStatus = "failed";
				fallbackFailureCode = "fallback_terminal_persistence_failed";
			}
			const cleanupDiagnostics: ToolTerminalPersistenceCleanupDiagnostic[] = [];
			for (const cleanup of terminalPersistenceCleanups) {
				const key = terminalCleanupKey(ids.tool_invocation_id, cleanup);
				const retained: RetainedTerminalPersistenceCleanup = {
					owner: cleanup,
					attempts: 0,
					...(fallbackFailureCode
						? { fallback_terminal_failure_code: fallbackFailureCode }
						: {}),
				};
				this.pendingTerminalCleanups.set(key, retained);
				const cleanupResult = await runTerminalCleanupTwice(retained);
				if (cleanupResult.cleaned) this.pendingTerminalCleanups.delete(key);
				cleanupDiagnostics.push(
					terminalCleanupDiagnostic(
						retained,
						cleanupResult.cleaned ? "cleaned" : "retained",
					),
				);
			}
			const failureResult = failedToolResult({
				code: "tool_terminal_persistence_failed",
				message: "Tool invocation terminal persistence failed.",
				retryable: true,
				detail_json: {
					kind: "terminal_persistence_compensation",
					fallback_terminal_status: fallbackStatus,
					...(fallbackFailureCode
						? { fallback_terminal_failure_code: fallbackFailureCode }
						: {}),
					cleanup: cleanupDiagnostics,
				},
			});
			return {
				tool_invocation_id: ids.tool_invocation_id,
				operation_id: ids.operation_id,
				model_tool_call_id: input.model_tool_call_id,
				result: failureResult,
			};
		}
		return {
			tool_invocation_id: ids.tool_invocation_id,
			operation_id: ids.operation_id,
			model_tool_call_id: input.model_tool_call_id,
			result: terminal.result,
		};
	}
}

function providerMalformedArgumentsError(
	toolCall: InvokeModelToolCallInput["tool_call"],
): ToolError | undefined {
	const metadata = toolCall.provider_metadata;
	if (metadata?.provider_arguments_malformed !== true) return undefined;
	const parseError = stringMetadata(metadata, "provider_arguments_parse_error");
	return {
		code: "provider_tool_arguments_malformed",
		message: `${parseError
			? `Provider returned malformed JSON arguments for ${toolCall.tool_id}: ${parseError}`
			: `Provider returned malformed JSON arguments for ${toolCall.tool_id}.`} Resend the call with a single JSON object as its arguments.`,
		retryable: false,
		detail_json: {
			kind: "provider_tool_arguments_malformed",
			tool_id: toolCall.tool_id,
			tool_call_id: toolCall.tool_call_id,
			parse_error: parseError ?? "unknown",
			arguments_text_preview:
				stringMetadata(metadata, "provider_arguments_text_preview") ?? "",
			arguments_text_omitted: metadata.provider_arguments_text_omitted === true,
		},
	};
}

/** A call that sends back the placeholder later requests show for a long earlier argument, instead of real content. */
function omittedArgumentError(
	toolCall: InvokeModelToolCallInput["tool_call"],
): ToolError | undefined {
	const path = findOmittedToolArgument(toolCall.arguments_json);
	if (!path) return undefined;
	return {
		code: "tool_input_history_placeholder",
		message: `Argument ${path} of ${toolCall.tool_id} is the placeholder that later requests show in place of a long argument of an earlier call, not real content. Send the actual value in full.`,
		retryable: false,
	};
}

function stringMetadata(
	metadata: Record<string, JsonValue> | undefined,
	key: string,
): string | undefined {
	const value = metadata?.[key];
	return typeof value === "string" ? value : undefined;
}

async function executeHandler(
	handler: AnyToolHandler,
	input: unknown,
	context: ToolExecutionContext,
): Promise<ToolResult> {
	// Bounded local reads return early on cancel or interrupt only; there is no deadline.
	return raceLocalReadWithCancellation(handler, input, context);
}

/**
 * What a tool's handler sees of the call's cancellation. The host-close reason is meant for the foreground shell command only (it
 * records that the host stopped it); every other handler reads it as an ordinary cancellation, so no tool turns it into a timeout or
 * puts the internal name into what the model reads. Tools added later get the same view.
 */
// Captured when the module loads, like the cancellation bridge (cancellation.ts): a handler that later changes these globals cannot
// reach into the view.
const viewWeakMapGet = Function.prototype.call.bind(WeakMap.prototype.get) as (map: WeakMap<object, ToolCancellationToken>, key: object) => ToolCancellationToken | undefined;
const viewWeakMapSet = Function.prototype.call.bind(WeakMap.prototype.set) as (map: WeakMap<object, ToolCancellationToken>, key: object, value: ToolCancellationToken) => unknown;
const viewCreate = Object.create;
const viewDefine = Object.defineProperty;
const viewFreeze = Object.freeze;
const viewApply = Reflect.apply;
const hostClosingViews = new WeakMap<object, ToolCancellationToken>();

function withoutHostClosingReason(token: ToolCancellationToken | undefined): ToolCancellationToken | undefined {
	if (!token) return token;
	// One view per token, so every stage of a call (validation, execution) sees the same object, as with the token itself; built
	// without a prototype and frozen, like the token's own bridge, so a handler cannot change or extend it.
	const existing = viewWeakMapGet(hostClosingViews, token);
	if (existing) return existing;
	const read = (reason: ToolCancellationReason): ToolCancellationReason => reason === "host_closing" ? "cancelled" : reason;
	const onAbort = token.onAbort;
	const view = viewCreate(null) as ToolCancellationToken;
	viewDefine(view, "aborted", { enumerable: true, get: () => token.aborted });
	viewDefine(view, "reason", { enumerable: true, get: () => { const reason = token.reason; return reason === undefined ? undefined : read(reason); } });
	if (onAbort) {
		viewDefine(view, "onAbort", {
			enumerable: true,
			value: (listener: (reason: ToolCancellationReason) => void) =>
				viewApply(onAbort, token, [(reason: ToolCancellationReason) => viewApply(listener, undefined, [read(reason)])]),
		});
	}
	viewFreeze(view);
	viewWeakMapSet(hostClosingViews, token, view);
	return view;
}

function toolExecutionContext(
	input: ExecuteToolInvocationInput,
	ids: ToolInvocationIds,
	persistence: ToolInvocationPersistence,
	scratchManager: ToolExecutionContext["scratchManager"],
	now?: () => string,
	registerTerminalPersistenceCleanup?: (
		cleanup: ToolTerminalPersistenceCleanup,
	) => void,
): ToolExecutionContext {
	return {
		tool_invocation_id: ids.tool_invocation_id,
		operation_id: ids.operation_id,
		surface: input.surface,
		scratchManager,
		provenance: input.provenance,
		effectivePolicy: input.effectivePolicy,
		refusalContext: input.refusalContext,
		cancellation: input.tool_id === SHELL_EXEC_TOOL_ID ? input.cancellation : withoutHostClosingReason(input.cancellation),
		now,
		writeArtifact: persistence.writeArtifact
			? (artifact) =>
					persistence.writeArtifact?.({
						...artifact,
						operation_id: ids.operation_id,
					}) ?? ""
			: undefined,
		attachments: persistence.attachments,
		readArtifact: persistence.readArtifact
			? (artifactId) => persistence.readArtifact?.(artifactId) ?? null
			: undefined,
		canDeferCompletion: persistence.supportsDeferredCompletion === true,
		registerTerminalPersistenceCleanup,
	};
}

function terminalCleanupKey(
	toolInvocationId: string,
	cleanup: ToolTerminalPersistenceCleanup,
): string {
	return `${toolInvocationId}\u0000${cleanup.resource_kind}\u0000${cleanup.resource_id}`;
}

async function runTerminalCleanupTwice(
	retained: RetainedTerminalPersistenceCleanup,
): Promise<{ cleaned: boolean }> {
	for (let attempt = 1; attempt <= 2; attempt += 1) {
		retained.attempts += 1;
		try {
			const outcome = await crossToolInvocationBoundary(retained.owner.cleanup);
			const failureCode = terminalCleanupOutcomeFailureCode(outcome);
			if (!failureCode) return { cleaned: true };
			retained.last_failure_code = failureCode;
		} catch {
			retained.last_failure_code = "terminal_cleanup_threw";
		}
	}
	return { cleaned: false };
}

function terminalCleanupOutcomeFailureCode(
	value: unknown,
): ToolTerminalPersistenceCleanupFailureCode | undefined {
	try {
		const outcome = captureSafeDataRecord(value);
		const keys = objectKeys(outcome);
		if (
			keys.length === 1 &&
			keys[0] === "status" &&
			outcome.status === "cleaned"
		) {
			return undefined;
		}
		if (keys.length === 2 && outcome.status === "failed") {
			if (outcome.failure_code === "kill_failed") {
				return "terminal_cleanup_kill_failed";
			}
			if (outcome.failure_code === "negative_result") {
				return "terminal_cleanup_negative_result";
			}
		}
	} catch {
		// A hostile or malformed return is a bounded negative result, never data.
	}
	return "terminal_cleanup_negative_result";
}

function terminalCleanupDiagnostic(
	retained: RetainedTerminalPersistenceCleanup,
	status: ToolTerminalPersistenceCleanupDiagnostic["status"],
): ToolTerminalPersistenceCleanupDiagnostic {
	return {
		resource_kind: retained.owner.resource_kind,
		resource_id: retained.owner.resource_id,
		status,
		attempts: retained.attempts,
		...(retained.fallback_terminal_failure_code
			? {
					fallback_terminal_failure_code:
						retained.fallback_terminal_failure_code,
				}
			: {}),
		...(retained.last_failure_code
			? { last_failure_code: retained.last_failure_code }
			: {}),
	};
}

function schemaFailureResult(
	handler: AnyToolHandler,
	schemaFailure: string,
): ToolResult {
	return failedToolResult({
		code: "tool_input_schema_invalid",
		message: `Tool input did not match schema: ${schemaFailure}.${handler.schemaFailureHint ? ` ${handler.schemaFailureHint}` : ""}`,
		retryable: false,
	});
}

function failedToolResult(error: ToolError): ToolResult {
	return {
		ok: false,
		summary: error.message,
		error,
	};
}

/**
 * A tool call the host stopped while shutting down reads as an ordinary cancellation to its handler (withoutHostClosingReason), so
 * its own result says "cancelled". Keep that outcome and error code, and say who stopped it in every text the result carries. Image
 * generation reports its cancellation with its own code as a failure; only that code is recognised, never other failures. The shell
 * command and the child Agent write their own host-closing sentences.
 */
function withHostClosingText(
	input: ExecuteToolInvocationInput,
	terminal: { outcome: ToolOutcome; result: ToolResult },
): { outcome: ToolOutcome; result: ToolResult } {
	const stoppedByCancellation =
		terminal.outcome === "cancelled" ||
		(input.tool_id === IMAGE_GENERATION_TOOL_ID && terminal.result.error?.code === IMAGE_GENERATION_CANCELLED_CODE);
	if (
		!stoppedByCancellation ||
		input.cancellation?.reason !== "host_closing" ||
		input.tool_id === SHELL_EXEC_TOOL_ID ||
		input.tool_id === AGENT_SPAWN_TOOL_ID ||
		!terminal.result.error
	)
		return terminal;
	const beforeExecution = terminal.result.error.message === BEFORE_EXECUTION_CANCELLED_MESSAGE;
	const message = beforeExecution ? TOOL_HOST_CLOSING_BEFORE_EXECUTION_TEXT : TOOL_HOST_CLOSING_TEXT;
	return {
		outcome: terminal.outcome,
		result: {
			...terminal.result,
			summary: message,
			...(terminal.result.modelText !== undefined ? { modelText: message } : {}),
			error: {
				...terminal.result.error,
				message,
				detail_json: {
					kind: "host_closing_tool_stopped",
					stage: beforeExecution ? "before_execution" : "started",
					...(terminal.result.error.detail_json !== undefined ? { prior_detail_json: terminal.result.error.detail_json } : {}),
				},
			},
		},
	};
}

const BEFORE_EXECUTION_CANCELLED_MESSAGE = "Tool invocation cancelled before execution.";

function cancelledToolResult(
	outcome: Extract<ToolOutcome, "cancelled" | "interrupted">,
): ToolResult {
	const message =
		outcome === "interrupted"
			? "Tool invocation interrupted before execution."
			: BEFORE_EXECUTION_CANCELLED_MESSAGE;
	return failedToolResult({
		code: outcome,
		message,
		retryable: false,
	});
}

function outcomeForToolResult(result: ToolResult): ToolOutcome {
	if (result.ok) return "success";
	return result.error
		? outcomeForToolError(result.error, "failure")
		: "failure";
}

function outcomeForToolError(
	error: ToolError,
	fallback: ToolOutcome,
): ToolOutcome {
	const code = stringToLowerCase(error.code);
	if (code === "cancelled" || code === "tool_cancelled") return "cancelled";
	if (code === "interrupted" || code === "tool_interrupted")
		return "interrupted";
	return fallback;
}

function cancellationOutcome(
	reason: "cancelled" | "interrupted" | "host_closing" | undefined,
): Extract<ToolOutcome, "cancelled" | "interrupted"> {
	return reason === "interrupted" ? "interrupted" : "cancelled";
}

function errorToToolError(error: unknown, code: string): ToolError {
	if (
		code === "tool_input_invalid" &&
		isTrustedToolInputValidationError(error)
	) {
		return {
			code: error.code,
			message: error.message,
			retryable: false,
			...(error.path ? { detail_json: { path: error.path } } : {}),
		};
	}
	// Built-in validators throw a plain {code, message, retryable} diagnostic (the
	// toolInputError helpers). That authored text is what lets the model correct its
	// call, so it crosses the boundary bounded like a trusted diagnostic. Arbitrary
	// Error throws (stack traces, internal state) stay opaque.
	const plain = code === "tool_input_invalid" ? plainInputDiagnostic(error) : undefined;
	if (plain) {
		return {
			code: "tool_input_invalid",
			message: plain.message,
			retryable: false,
			...(plain.path ? { detail_json: { path: plain.path } } : {}),
		};
	}
	return {
		code,
		message:
			code === "tool_input_invalid"
				? "Tool input validation failed."
				: "Tool execution failed.",
		retryable: false,
	};
}

const PLAIN_DIAGNOSTIC_KEYS = new Set(["code", "message", "retryable", "path", "detail_json", "structured"]);

function plainInputDiagnostic(error: unknown): { message: string; path?: string } | undefined {
	if (!error || typeof error !== "object" || error instanceof Error || Array.isArray(error)) return undefined;
	const record = error as Record<string, unknown>;
	if (record.code !== "tool_input_invalid" || typeof record.message !== "string") return undefined;
	if (!Object.keys(record).every((key) => PLAIN_DIAGNOSTIC_KEYS.has(key))) return undefined;
	const message = record.message.trim().slice(0, 800);
	if (!message) return undefined;
	const path = typeof record.path === "string" && record.path.trim().startsWith("$") ? record.path.trim().slice(0, 320) : undefined;
	return { message, ...(path ? { path } : {}) };
}

function captureSafeExecuteInput(
	input: ExecuteToolInvocationInput,
): ExecuteToolInvocationInput {
	const record = captureSafeDataRecord(input);
	assertOnlyKeys(record, [
		"tool_id",
		"input",
		"surface",
		"provenance",
		"effectivePolicy",
		"refusalContext",
		"visible_tool_ids",
		"cancellation",
		"deny",
		"invalid",
		"model_tool_call_id",
		"tool_invocation_id",
		"operation_id",
	]);
	return {
		tool_id: requiredString(record, "tool_id"),
		input: captureSafeJsonSnapshot(record.input).value,
		surface: requiredSurface(record.surface),
		provenance: captureToolExecutionProvenance(record.provenance),
		visible_tool_ids: captureVisibleToolIds(record.visible_tool_ids),
		effectivePolicy: captureEffectivePolicy(record.effectivePolicy),
		refusalContext: optionalString(record, "refusalContext"),
		cancellation: createToolCancellationBridge(record.cancellation),
		deny: captureOptionalToolError(record.deny),
		invalid: captureOptionalToolError(record.invalid),
		model_tool_call_id: optionalString(record, "model_tool_call_id"),
		tool_invocation_id: optionalString(record, "tool_invocation_id"),
		operation_id: optionalString(record, "operation_id"),
	};
}

function captureSafeInvokeModelToolCallInput(
	input: InvokeModelToolCallInput,
): InvokeModelToolCallInput {
	const record = captureSafeDataRecord(input);
	assertOnlyKeys(record, [
		"tool_call",
		"surface",
		"provenance",
		"effectivePolicy",
		"refusalContext",
		"visible_tool_ids",
		"cancellation",
		"tool_invocation_id",
		"operation_id",
	]);
	if (
		record.surface !== "ai_node_tool_call" &&
		record.surface !== "captain_agent_tool_call" &&
		record.surface !== "agent_tool_call"
	) {
		invalidRequestIdentity();
	}
	const toolCall = captureSafeDataRecord(record.tool_call);
	assertOnlyKeys(toolCall, [
		"tool_call_id",
		"tool_id",
		"arguments_json",
		"provider_metadata",
	]);
	const providerMetadata =
		toolCall.provider_metadata === undefined
			? undefined
			: captureSafeJsonObjectOmittingUndefined<Record<string, JsonValue>>(
					toolCall.provider_metadata,
				);
	if (providerMetadata) validateProviderMetadata(providerMetadata);
	return {
		tool_call: {
			tool_call_id: requiredString(toolCall, "tool_call_id"),
			tool_id: requiredString(toolCall, "tool_id"),
			arguments_json: captureSafeJsonSnapshot(toolCall.arguments_json).value,
			provider_metadata: providerMetadata,
		},
		surface: record.surface,
		provenance: captureToolExecutionProvenance(record.provenance),
		visible_tool_ids: captureVisibleToolIds(record.visible_tool_ids),
		effectivePolicy: captureEffectivePolicy(record.effectivePolicy),
		refusalContext: optionalString(record, "refusalContext"),
		cancellation: createToolCancellationBridge(record.cancellation),
		tool_invocation_id: optionalString(record, "tool_invocation_id"),
		operation_id: optionalString(record, "operation_id"),
	};
}

function captureVisibleToolIds(value: unknown): readonly string[] | undefined {
	if (value === undefined) return undefined;
	const captured = captureSafeJsonSnapshot(value).value;
	if (!Array.isArray(captured) || !captured.every(id => typeof id === "string" && id.trim().length > 0)) invalidRequestIdentity();
	return captured as string[];
}

function captureToolExecutionProvenance(
	value: unknown,
): ExecuteToolInvocationInput["provenance"] {
	const provenance =
		captureSafeJsonObjectOmittingUndefined<
			ExecuteToolInvocationInput["provenance"]
		>(value);
	assertOnlyKeys(provenance, [
		"session_id",
		"actor_id",
		"conversation_id",
		"turn_id",
		"flow_run_id",
		"node_run_id",
		"graph_version_id",
		"graph_node_id",
		"model_call_id",
	]);
	const keys = objectKeys(provenance);
	for (let index = 0; index < keys.length; index += 1) {
		const key = keys[index] as keyof typeof provenance;
		if (typeof provenance[key] !== "string") {
			invalidRequestIdentity();
		}
	}
	return provenance;
}

function captureEffectivePolicy(
	value: unknown,
): ExecuteToolInvocationInput["effectivePolicy"] {
	if (value === undefined) return undefined;
	const snapshot = captureSafeJsonObjectOmittingUndefined<object>(value);
	const parsed = effectiveAbilityPolicySchema.safeParse(snapshot);
	if (!parsed.success) invalidRequestIdentity();
	return captureSafeJsonObjectOmittingUndefined<
		NonNullable<ExecuteToolInvocationInput["effectivePolicy"]>
	>(parsed.data);
}

function captureOptionalToolError(value: unknown): ToolError | undefined {
	if (value === undefined) return undefined;
	const error =
		captureSafeJsonObjectOmittingUndefined<Record<string, unknown>>(value);
	assertOnlyKeys(error, ["code", "message", "retryable", "detail_json"]);
	if (
		typeof error.code !== "string" ||
		typeof error.message !== "string" ||
		(error.retryable !== undefined && typeof error.retryable !== "boolean")
	) {
		invalidRequestIdentity();
	}
	return error as ToolError;
}

function validateProviderMetadata(metadata: Record<string, JsonValue>): void {
	const expectations = [
		["provider_arguments_malformed", "boolean"],
		["provider_arguments_parse_error", "string"],
		["provider_arguments_text_preview", "string"],
		["provider_arguments_text_omitted", "boolean"],
	] as const;
	for (let index = 0; index < expectations.length; index += 1) {
		const expectation = expectations[index];
		if (!expectation) invalidRequestIdentity();
		const key = expectation[0];
		const expected = expectation[1];
		const value = metadata[key];
		if (value !== undefined && typeof value !== expected)
			invalidRequestIdentity();
	}
}

function requiredString(
	record: Readonly<Record<string, unknown>>,
	key: string,
): string {
	const value = record[key];
	if (typeof value !== "string") invalidRequestIdentity();
	return value;
}

function optionalString(
	record: Readonly<Record<string, unknown>>,
	key: string,
): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") invalidRequestIdentity();
	return value;
}

function requiredSurface(
	value: unknown,
): ExecuteToolInvocationInput["surface"] {
	if (
		value !== "ai_node_tool_call" &&
		value !== "captain_agent_tool_call" &&
		value !== "agent_tool_call" &&
		value !== "tool_node" &&
		value !== "shell_node" &&
		value !== "framework" &&
		value !== "test"
	) {
		invalidRequestIdentity();
	}
	return value;
}

function assertOnlyKeys(
	record: Readonly<Record<string, unknown>>,
	allowed: readonly string[],
): void {
	const keys = objectKeys(record);
	for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
		const key = keys[keyIndex] as string;
		let accepted = false;
		for (let index = 0; index < allowed.length; index += 1) {
			if (allowed[index] === key) {
				accepted = true;
				break;
			}
		}
		if (!accepted) invalidRequestIdentity();
	}
}

function invalidRequestIdentity(): never {
	throw new ErrorConstructor(TOOL_INVOCATION_REQUEST_IDENTITY_ERROR);
}

function captureToolResult(value: unknown): ToolResult {
	const result =
		captureSafeJsonObjectOmittingUndefined<Record<string, unknown>>(value);
	assertOnlyKeys(result, [
		"ok",
		"summary",
		"modelText",
		"uiText",
		"structured",
		"contentRefs",
		"images",
		"error",
		"completion",
	]);
	if (
		typeof result.ok !== "boolean" ||
		typeof result.summary !== "string" ||
		(result.modelText !== undefined && typeof result.modelText !== "string") ||
		(result.uiText !== undefined && typeof result.uiText !== "string")
	) {
		throw new ErrorConstructor("Tool result is invalid.");
	}
	if (result.contentRefs !== undefined) {
		if (!arrayIsArray(result.contentRefs)) {
			throw new ErrorConstructor("Tool result is invalid.");
		}
		for (let index = 0; index < result.contentRefs.length; index += 1) {
			if (typeof result.contentRefs[index] !== "string") {
				throw new ErrorConstructor("Tool result is invalid.");
			}
		}
	}
	if (result.error !== undefined) captureOptionalToolError(result.error);
	if (result.images !== undefined)
		parseToolResultImages(materializeCompatibleJson(result.images));
	if (
		result.completion !== undefined &&
		result.completion !== "deferred" &&
		result.completion !== "already_terminal"
	) {
		throw new ErrorConstructor("Tool result is invalid.");
	}
	return materializeCompatibleJson(result) as ToolResult;
}

function resultArtifactLinks(
	result: ToolResult,
): readonly { artifact_id: string; role: string }[] | undefined {
	if (!result.contentRefs) return undefined;
	const refs: Array<{ artifact_id: string; role: string }> = [];
	for (let index = 0; index < result.contentRefs.length; index += 1) {
		defineProperty(refs, index, {
			value: {
				artifact_id: result.contentRefs[index] as string,
				role: "tool.result.artifact",
			},
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return refs;
}

function unavailableToolSpec(toolId: string): import("./types").ToolSpec {
	return {
		tool_id: toolId,
		description: UNAVAILABLE_TOOL_DESCRIPTION,
		input_schema: {},
		kind: "builtin",
	};
}

async function crossToolInvocationBoundary<T>(
	run: () => Promise<T> | T,
): Promise<T> {
	return await run();
}

function terminalEventType(
	outcome: ToolOutcome,
):
	| "tools.tool_invocation.completed"
	| "tools.tool_invocation.failed"
	| "tools.tool_invocation.denied"
	| "tools.tool_invocation.invalid"
	| "tools.tool_invocation.cancelled"
	| "tools.tool_invocation.interrupted" {
	if (outcome === "success") return "tools.tool_invocation.completed";
	if (outcome === "denied") return "tools.tool_invocation.denied";
	if (outcome === "invalid") return "tools.tool_invocation.invalid";
	if (outcome === "cancelled") return "tools.tool_invocation.cancelled";
	if (outcome === "interrupted") return "tools.tool_invocation.interrupted";
	return "tools.tool_invocation.failed";
}

function isAgentSpawnModelCall(input: InvokeModelToolCallInput): boolean {
	return input.tool_call.tool_id === "tool:agent.spawn";
}

function atomicAgentSpawnBatchError(code: string, message: string): Error {
	return Object.assign(new ErrorConstructor(message), { code });
}

function recoverableAtomicAgentSpawnAdmissionError(
	error: unknown,
): ToolError | undefined {
	if (!(error instanceof ErrorConstructor)) return undefined;
	const admissionError = error as Error & {
		code?: unknown;
		atomic_batch_admission_rejected?: unknown;
	};
	if (
		admissionError.atomic_batch_admission_rejected !== true ||
		typeof admissionError.code !== "string" ||
		!MODEL_CORRECTABLE_AGENT_SPAWN_ADMISSION_CODES.has(admissionError.code)
	) {
		return undefined;
	}
	return {
		code: admissionError.code,
		message: `${error.message} No Agents started in this batch.`,
		retryable: false,
	};
}

const MODEL_CORRECTABLE_AGENT_SPAWN_ADMISSION_CODES = new Set([
	"background_not_allowed_in_graph",
	"background_not_allowed_for_nimbling",
	"background_not_allowed_for_ordinary_agent",
	"background_not_allowed_during_flow",
	"agent_spawn_notify_unavailable",
	"teammate_reserved_by_flow",
	"teammate_not_bound_to_graph",
	"teammate_spawn_forbidden_in_graph",
	"agent_spawn_teammate_budget",
	"agent_spawn_sibling_not_distinct",
	"agent_spawn_teammate_missing",
	"agent_spawn_target_missing",
	"agent_spawn_cross_parent",
	"agent_spawn_child_busy",
	"agent_spawn_nimbling_parent_denied",
	"agent_spawn_teammate_self",
	"agent_spawn_teammate_cycle",
	"agent_spawn_kind_denied",
	"cross_parent",
	"child_busy",
]);

function toJsonValue(value: unknown, label: string): JsonValue {
	void label;
	return captureSafeJsonObjectOmittingUndefined<object>(value) as JsonValue;
}
