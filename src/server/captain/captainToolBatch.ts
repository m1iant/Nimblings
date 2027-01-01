import {
	AGENT_SPAWN_MIXED_BATCH_CODE,
	AGENT_SPAWN_MIXED_BATCH_MESSAGE,
	captainGraphAction,
	type TurnToolCallScope,
	turnToolCallRequest,
	refuseTurnToolCall,
	invokeTurnToolCall,
	invokeTurnSpawnBatch,
} from "../../turnLoop";
import type {
	EffectiveAbilityPolicy,
	JsonValue,
} from "../../core";
import { asJsonObject, filePathRefusal, validateJsonSchemaLite } from "../../core";
import {
	type PolicyDecision,
	checkAINodeShellInvocationAllowed,
	checkMcpToolAllowed,
	checkSkillLoadAllowed,
} from "../../abilityPolicy";
import type { ModelToolCall } from "../../model";
import {
	AGENT_SPAWN_TOOL_ID,
	INPUT_REQUEST_MIXED_BATCH_CODE,
	INPUT_REQUEST_MIXED_BATCH_MESSAGE,
	rejectModelToolCalls,
	toolNotVisibleError,
	type ToolError,
	SHELL_EXEC_TOOL_ID,
	type ToolCancellationToken,
	type ToolInvocationExecution,
	type ToolInvocationService,
	type ToolSpec,
	USER_INPUT_REQUEST_TOOL_ID,
	webInvocationPolicyDenial,
} from "../../tools";
import {
	resolveFileToolAccessPlan,
	fileActionPolicyAllowsPath,
	fileActionPolicyDeniedPatterns,
	managedAccess,
	type ScratchDirectoryManager,
	type ToolExecutionContext,
} from "../../tools";
import type {
	CaptainFileSystemCoordinate,
	CaptainToolRequestSet,
} from "./captainToolSet";
import type {
	CaptainGraphToolExecutionScope,
	CaptainGraphToolRuntime,
} from "./captainGraphToolRegistration";

export async function invokeCaptainModelToolCall(input: {
	service: ToolInvocationService;
	toolSet: CaptainToolRequestSet;
	effectivePolicy: EffectiveAbilityPolicy;
	toolCall: ModelToolCall;
	sessionId: string;
	actorId: string;
	conversationId: string;
	turnId: string;
	modelCallId?: string;
	graphRuntime?: CaptainGraphToolRuntime;
	graphExecute?: CaptainGraphToolExecutionScope["execute"];
	fileSystem: CaptainFileSystemCoordinate;
	cancellation?: ToolCancellationToken;
}): Promise<ToolInvocationExecution> {
	const provenance = {
		session_id: input.sessionId,
		actor_id: input.actorId,
		conversation_id: input.conversationId,
		turn_id: input.turnId,
		model_call_id: input.modelCallId,
	};
	const spec = input.service.getSpec(input.toolCall.tool_id);
	if (spec && !input.toolSet.visibleToolIds.has(input.toolCall.tool_id)) {
		return refuseToolCall(input, provenance, {
			deny: toolNotVisibleError(input.toolCall.tool_id, [...input.toolSet.visibleToolIds]),
		});
	}

	const argumentDenial = spec
		? await captainArgumentPolicyDenial(
				spec,
				input.toolCall.arguments_json,
				input.effectivePolicy,
				provenance,
				input.fileSystem,
				input.service.scratchManager,
			)
		: undefined;
	if (argumentDenial) {
		return refuseToolCall(input, provenance, { deny: argumentDenial });
	}

	const invoke = async () => {
		const execution = await invokeTurnToolCall(captainToolCallScope(input, () => provenance), input.toolCall);
		if (execution.result.error?.code === "tool_terminal_persistence_failed") {
			const detail = execution.result.error.detail_json;
			if (input.toolCall.tool_id === "tool:shell.exec" && input.cancellation?.reason === "host_closing" && detail && typeof detail === "object" && !Array.isArray(detail)
				&& detail.kind === "host_closing_shell_result_pending" && detail.tool_invocation_id === execution.tool_invocation_id) {
				// The invocation service still owns this exact terminal receipt.
				// Return to the closing checkpoint without failing its live Turn.
				return execution;
			}
			throw Object.assign(new Error(execution.result.summary), {
				code: "CAPTAIN_TOOL_TERMINAL_PERSISTENCE_FAILED",
			});
		}
		return execution;
	};
	const action = captainGraphAction(input.toolCall.tool_id);
	if (!action) return invoke();
	if (!input.graphRuntime || !input.graphExecute) {
		return refuseToolCall(input, provenance, {
			invalid: {
				code: "captain_graph_runtime_unavailable",
				message: "Captain Graph tool runtime is unavailable.",
				retryable: false,
			},
		});
	}
	return input.graphRuntime.withExecutionScope(
		{
			turnId: input.turnId,
			modelCallId: input.modelCallId,
			modelToolCallId: input.toolCall.tool_call_id,
			toolId: input.toolCall.tool_id,
			execute: input.graphExecute,
		},
		invoke,
	);
}

/** Records a refused Captain tool call through the invocation service, as each refusal site did inline. */
function refuseToolCall(
	input: Parameters<typeof invokeCaptainModelToolCall>[0],
	provenance: Parameters<ToolInvocationService["execute"]>[0]["provenance"],
	refusal: { deny: ToolError } | { invalid: ToolError },
): Promise<ToolInvocationExecution> {
	return refuseTurnToolCall(captainToolCallScope(input, () => provenance), input.toolCall,
		() => refusal, { withCancellation: true });
}

export async function invokeCaptainModelToolCalls(input: {
	service: ToolInvocationService;
	toolSet: CaptainToolRequestSet;
	effectivePolicy: EffectiveAbilityPolicy;
	toolCalls: readonly ModelToolCall[];
	sessionId: string;
	actorId: string;
	conversationId: string;
	turnId: string;
	modelCallId?: string;
	fileSystem: CaptainFileSystemCoordinate;
	cancellation?: ToolCancellationToken;
	rejection?: ToolError;
	beforeNextOrdinaryToolCall(): Promise<void>;
}): Promise<readonly ToolInvocationExecution[]> {
	const atomicAgentSpawnBatch =
		input.toolCalls.length > 1 &&
		input.toolCalls.some(
			(toolCall) => toolCall.tool_id === AGENT_SPAWN_TOOL_ID,
		);
	const mixedSpawn = atomicAgentSpawnBatch && input.toolCalls.some(call => call.tool_id !== AGENT_SPAWN_TOOL_ID);
	// A questionnaire makes the Turn wait for the user, which fences any sibling call; it goes alone.
	const mixedQuestionnaire = input.toolCalls.length > 1 && input.toolCalls.some(call => call.tool_id === USER_INPUT_REQUEST_TOOL_ID);
	if (input.rejection || mixedSpawn || mixedQuestionnaire) {
		return rejectModelToolCalls({
			service: input.service,
			calls: captainBatchRequests(input),
			rejection: { invalid: input.rejection ?? (mixedSpawn ? {
				code: AGENT_SPAWN_MIXED_BATCH_CODE,
				message: AGENT_SPAWN_MIXED_BATCH_MESSAGE,
				retryable: false,
			} : {
				code: INPUT_REQUEST_MIXED_BATCH_CODE,
				message: INPUT_REQUEST_MIXED_BATCH_MESSAGE,
				retryable: false,
			}) },
			beforeNext: input.beforeNextOrdinaryToolCall,
		});
	}
	if (atomicAgentSpawnBatch) {
		await input.beforeNextOrdinaryToolCall();
		return invokeCaptainModelToolCallBatch(input);
	}
	const executions: ToolInvocationExecution[] = [];
	for (const toolCall of input.toolCalls) {
		// An ordinary Tool makes its owner wait, then wakes it as queued.
		// Resume through Captain's control boundary before admitting its sibling.
		await input.beforeNextOrdinaryToolCall();
		executions.push(await invokeCaptainModelToolCall({ ...input, toolCall }));
	}
	return executions;
}

async function invokeCaptainModelToolCallBatch(input: {
	service: ToolInvocationService;
	toolSet: CaptainToolRequestSet;
	effectivePolicy: EffectiveAbilityPolicy;
	toolCalls: readonly ModelToolCall[];
	sessionId: string;
	actorId: string;
	conversationId: string;
	turnId: string;
	modelCallId?: string;
	cancellation?: ToolCancellationToken;
	beforeNextOrdinaryToolCall?: () => Promise<void>;
}): Promise<readonly ToolInvocationExecution[]> {
	if (
		input.toolCalls.length < 2 ||
		!input.toolCalls.every((call) => call.tool_id === AGENT_SPAWN_TOOL_ID)
	) {
		throw Object.assign(
			new Error(
				"Captain atomic Agent-spawn batch requires only multiple tool:agent.spawn calls.",
			),
			{ code: "captain_agent_spawn_mixed_batch_invalid" },
		);
	}
	const invisible = input.toolCalls.find(
		(call) => !input.toolSet.visibleToolIds.has(call.tool_id),
	);
	if (invisible) {
		return rejectModelToolCalls({
			service: input.service, calls: captainBatchRequests(input),
			beforeNext: input.beforeNextOrdinaryToolCall,
			rejection: { deny: toolNotVisibleError(invisible.tool_id, [...input.toolSet.visibleToolIds], true) },
		});
	}
	return invokeTurnSpawnBatch(input, () => captainBatchRequests(input));
}

function captainBatchRequests(input: {
	toolSet: CaptainToolRequestSet;
	service: ToolInvocationService;
	toolCalls: readonly ModelToolCall[]; sessionId: string; actorId: string;
	conversationId: string; turnId: string; modelCallId?: string;
	effectivePolicy: EffectiveAbilityPolicy; cancellation?: ToolCancellationToken;
}) {
	return input.toolCalls.map(toolCall => turnToolCallRequest(captainToolCallScope(input, () => ({
		session_id: input.sessionId, actor_id: input.actorId,
		conversation_id: input.conversationId, turn_id: input.turnId, model_call_id: input.modelCallId,
	})), toolCall));
}

function captainToolCallScope(
	input: Pick<TurnToolCallScope, "service" | "effectivePolicy" | "cancellation"> & { toolSet: CaptainToolRequestSet },
	provenance: () => TurnToolCallScope["provenance"],
): TurnToolCallScope {
	return {
		service: input.service,
		surface: "captain_agent_tool_call",
		visible_tool_ids: [...input.toolSet.visibleToolIds],
		get provenance() { return provenance(); },
		get effectivePolicy() { return input.effectivePolicy; },
		get cancellation() { return input.cancellation; },
	};
}

async function captainArgumentPolicyDenial(
	spec: ToolSpec,
	argumentsJson: JsonValue,
	effectivePolicy: EffectiveAbilityPolicy,
	provenance: {
		session_id?: string;
		actor_id: string;
		conversation_id: string;
		turn_id: string;
		model_call_id?: string;
	},
	fileSystem: CaptainFileSystemCoordinate,
	scratchManager?: ScratchDirectoryManager,
): Promise<{ code: string; message: string; retryable: false } | undefined> {
	if (validateJsonSchemaLite(argumentsJson, spec.input_schema))
		return undefined;
	if (
		!argumentsJson ||
		typeof argumentsJson !== "object" ||
		Array.isArray(argumentsJson)
	) {
		return undefined;
	}
	const args = argumentsJson as Record<string, JsonValue>;
	const webDenial = webInvocationPolicyDenial({
		toolId: spec.tool_id,
		rawInput: argumentsJson,
		policy: effectivePolicy,
	});
	if (webDenial) {
		return {
			code: webDenial.code,
			message: webDenial.message,
			retryable: false,
		};
	}
	const context = {
		effectivePolicy,
		surface: "model_tool_call" as const,
		graphNodeId: "captain_agent",
		actorId: provenance.actor_id,
		conversationId: provenance.conversation_id,
		turnId: provenance.turn_id,
		modelCallId: provenance.model_call_id,
	};
	let decision: PolicyDecision | undefined;
	if (spec.tool_id === SHELL_EXEC_TOOL_ID && typeof args.command === "string") {
		const output = asJsonObject(args.output_limit);
		decision = checkAINodeShellInvocationAllowed(
			{
				command: args.command,
				cwd: stringValue(args.cwd),
				timeoutMs: numberValue(args.timeout_ms),
				maxStdoutBytes: numberValue(output?.max_stdout_bytes),
				maxStderrBytes: numberValue(output?.max_stderr_bytes),
			},
			context,
		);
	} else if (spec.kind === "file") {
		const virtualPrefix = /^@(run|scratch)(?:[\\/]|$)/;
		const rawPath = stringValue(args.path);
		const rawCwd = stringValue(args.cwd);
		if (
			(rawPath && virtualPrefix.test(rawPath)) ||
			(rawCwd && virtualPrefix.test(rawCwd))
		) {
			return undefined;
		}
		// The shared plan has no workspace targets for artifact_id reads. Project exports
		// have a write target; managed destinations are checked in their active scope.
		let accessPlan: Awaited<ReturnType<typeof resolveFileToolAccessPlan>>;
		try {
			accessPlan = await resolveFileToolAccessPlan(
				spec.tool_id,
				argumentsJson,
				fileSystem,
			);
		} catch {
			return undefined;
		}
		const managedCtx: ToolExecutionContext | undefined = scratchManager
			? {
					operation_id: `precheck:${provenance.turn_id}`,
					tool_invocation_id: `precheck:${provenance.turn_id}`,
					surface: "captain_agent_tool_call",
					provenance: {
						session_id: provenance.session_id ?? "",
						actor_id: provenance.actor_id,
						conversation_id: provenance.conversation_id,
						turn_id: provenance.turn_id,
						model_call_id: provenance.model_call_id,
					},
					scratchManager,
				}
			: undefined;
		for (const target of accessPlan?.targets ?? []) {
			if (target.action === "read" || target.action === "write") {
				const access = await managedAccess(managedCtx, target.path, target.action);
				if (access === "allowed") continue;
				if (access === "denied") {
					return {
						code:
							target.action === "read"
								? "file_read_denied"
								: "file_write_denied",
						message:
							"Unsafe managed path or read-only inbox/spill. Write to @scratch/ or @run/out/.",
						retryable: false,
					};
				}
			}
			if (
				!fileActionPolicyAllowsPath(
					effectivePolicy.files[target.action],
					target.path,
					fileSystem,
				)
			) {
				return {
					code:
						target.action === "read"
							? "file_read_denied"
							: target.action === "write"
								? "file_write_denied"
								: "file_delete_denied",
					message: filePathRefusal(context, target.action, target.path, fileActionPolicyDeniedPatterns(effectivePolicy.files[target.action], target.path, fileSystem)),
					retryable: false,
				};
			}
		}
	} else if (spec.kind === "mcp") {
		const parsed = /^mcp:([^\s.]+)\.(.+)$/.exec(spec.tool_id);
		if (parsed?.[1] && parsed[2]) {
			decision = checkMcpToolAllowed(
				parsed[1],
				parsed[2],
				argumentsJson,
				{ ...context, surface: "mcp_internal" },
			);
		}
	} else if (spec.kind === "skill_loader" && typeof args.name === "string") {
		decision = checkSkillLoadAllowed(args.name.trim(), {
			...context,
			surface: "skill_load",
		});
	}
	if (!decision || decision.allowed) return undefined;
	return {
		code: decision.reasonCode,
		message: decision.message,
		retryable: false,
	};
}

function stringValue(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function numberValue(value: JsonValue | undefined): number | undefined {
	return typeof value === "number" ? value : undefined;
}
