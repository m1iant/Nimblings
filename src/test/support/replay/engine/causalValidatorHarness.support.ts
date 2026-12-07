import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertJsonSafe, type JsonValue } from "../../../../core";
import { markModelRequestForRecordingNormalization } from "../../../../modelContext/recordingNormalization";
import {
	type AdapterStreamInput,
	type ModelCallPersistenceEvent,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelResponse,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../model";
import {
	completeAINodeTurn,
	createStorageModelCallPersistence,
	recoverSessionStartup,
	resumeAINodeTurnExecution,
	startTurn,
} from "../../../../storage";
import {
	materializeToolResult,
} from "../../../../storage/operations/toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "../../../../storage/operations/toolResultItemReader";
import { type ToolHandler, type ToolInvocationExecution } from "../../../../tools";
import {
	ORACLE_SCAN_MAX_BYTES,
	type OracleRuntimeFilesystem,
	captureRecoveryReopenEvidence,
} from "../../../tooling/replay/engine/causalValidator";
import {
	productionChildSequence,
	type ProductionPersistedModelCall,
	type ProductionResolverFixture,
	type ProductionResolverFixtureOptions,
	productionSpawnIds,
	productionSpawnResponseText,
	type ProductionTerminalSourceFixture,
	withProductionResolverFixture,
} from "./modelCallChannelResolverProductionFixture";
import {
	initializeReplayLedger,
	type ReplayLedger,
} from "../../../tooling/replay/engine/replayLedger";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { type ToolResultFollowupSnapshot } from "../../../../modelContext";
import { AI_NODE_COMPLETE_TOOL_SPEC } from "../../../../tools/builtins/frameworkTools";
import {
	createRuntimeToolInvocationService,
	resumeFlowRun,
} from "../../../../execution";
import { type ReplayResourceFinalReport } from "../../../tooling/replay/engine/replayResourceContract";

export function oracleFilesystemFixture(
	overrides: Partial<OracleRuntimeFilesystem>,
): OracleRuntimeFilesystem {
	return {
		lstat(path) {
			throw new Error(`unexpected lstat: ${path}`);
		},
		readdir(path) {
			throw new Error(`unexpected readdir: ${path}`);
		},
		realpath(path) {
			throw new Error(`unexpected realpath: ${path}`);
		},
		readFile(path) {
			throw new Error(`unexpected readFile: ${path}`);
		},
		...overrides,
	};
}

export function oracleDirectoryMetadata() {
	return {
		size: 0,
		isSymbolicLink: () => false,
		isDirectory: () => true,
		isFile: () => false,
	};
}

export function oracleSymlinkMetadata() {
	return {
		size: 0,
		isSymbolicLink: () => true,
		isDirectory: () => false,
		isFile: () => false,
	};
}

export function oracleFileMetadata(size = 1) {
	return {
		size,
		isSymbolicLink: () => false,
		isDirectory: () => false,
		isFile: () => true,
	};
}

export function oracleScanHooks() {
	let limitExceeded = false;
	return {
		add() {},
		remainingBytes: () => ORACLE_SCAN_MAX_BYTES,
		limitExceeded: () => limitExceeded,
		markLimitExceeded: () => {
			limitExceeded = true;
		},
	};
}

export async function withFixture(
	run: (
		fixture: ProductionResolverFixture,
		ledger: ReplayLedger,
		scenario: ProductionResolverFixture["scenarioInput"],
		trackLedger: (ledger: ReplayLedger) => ReplayLedger,
	) => Promise<void>,
	options: ProductionResolverFixtureOptions = {},
): Promise<void> {
	await withProductionResolverFixture(
		async (fixture) => {
			const root = mkdtempSync(join(tmpdir(), "nimblings-causal-validator-360-"));
			const ledger = initializeReplayLedger({
				artifact_path: join(root, "replay-ledger.sqlite"),
				run_id: "run_causal_validator",
				scenario_input: fixture.scenarioInput,
			});
			const ledgers = [ledger];
			try {
				await run(fixture, ledger, fixture.scenarioInput, (next) => {
					ledgers.push(next);
					return next;
				});
			} finally {
				for (const current of ledgers.reverse()) current.close();
				rmSync(root, { recursive: true, force: true });
			}
		},
		options,
	);
}

export async function claimAlreadyCompletedCall(
	ledger: ReplayLedger,
	scenario: ProductionResolverFixture["scenarioInput"],
	fixture: ProductionResolverFixture,
	call: ProductionPersistedModelCall,
): Promise<void> {
	try {
		await ledger.claimResponse({
			scenario_input: scenario,
			request: call.request,
			call_context: call.callContext,
			product_db: fixture.db,
		});
	} catch (error) {
		throw new Error(
			`Failed focused claim for ${call.callContext.model_call_id}: ${String(error)}`,
			{ cause: error },
		);
	}
	ledger.finalizeModelCall({
		model_call_id: call.callContext.model_call_id,
		operation_id: call.callContext.operation_id,
		product_db: fixture.db,
	});
}

export function identityToolHandler(): ToolHandler {
	return {
		spec: {
			tool_id: "tool:test.identity",
			display_name: "Causal identity",
			description: "Returns one exact focused-test identity.",
			input_schema: { type: "object" },
			kind: "builtin",
			mutating: false,
			spec_hash: "causal_identity_v1",
		},
		execute() {
			return { ok: true, summary: "causal identity executed" };
		},
	};
}

export function failedIdentityToolHandler(): ToolHandler {
	return {
		...identityToolHandler(),
		execute() {
			return {
				ok: false,
				summary: "expected focused business failure",
				structured: { kind: "focused_failure" },
			};
		},
	};
}

export async function persistTerminal(
	fixture: ProductionResolverFixture,
	call: ProductionPersistedModelCall,
	response: Readonly<ModelResponse>,
): Promise<void> {
	const persistence = createStorageModelCallPersistence({ db: fixture.db });
	const event: ModelCallPersistenceEvent = {
		event_type: "model.model_call.completed",
		operation_id: call.callContext.operation_id,
		model_call_id: call.callContext.model_call_id,
		provenance: call.request.provenance,
		response,
		payload: {
			model_call_id: call.callContext.model_call_id,
			operation_id: call.callContext.operation_id,
			...(response.usage ? { usage: response.usage } : {}),
			...(response.stop_reason ? { stop_reason: response.stop_reason } : {}),
			outcome: "success",
			operation_status: "finished",
		},
	};
	await persistence.appendEvent(event);
}

export function withIdentityToolResponse(
	base: ProductionResolverFixture["scenarioInput"],
	includeFollowup = false,
): ProductionResolverFixture["scenarioInput"] {
	const scenario = {
		...structuredClone(base.scenario),
		channels: base.scenario.channels.filter(
			(channel) =>
				channel.channel_id === "captain" || channel.channel_id === "spawn-parent",
		),
		actors: base.scenario.actors.filter(
			(actor) => actor.actor_key === "captain" || actor.actor_key === "host",
		),
	};
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		[
			...base.conversation.filter(
				(entry) =>
					entry.kind !== "model_response" || entry.channel_id === "captain",
			),
			{
				entry_id: "response-causal-prior",
				channel_id: "spawn-parent",
				turn_ordinal: 1,
				call_ordinal: 1,
				kind: "model_response",
				role: "assistant",
				content:
					"Prior product call retained only to preserve channel coordinates.",
				tool_calls: [],
			},
			{
				entry_id: "response-causal-identity",
				channel_id: "spawn-parent",
				turn_ordinal: 1,
				call_ordinal: 2,
				kind: "model_response",
				role: "assistant",
				content: null,
				tool_calls: [
					{
						tool_call_id: "call-causal-identity",
						tool_id: "tool:test.identity",
						arguments_json: { value: "causal", label: "ordered" },
					},
				],
			},
			...(includeFollowup
				? [
						{
							entry_id: "response-causal-followup",
							channel_id: "spawn-parent",
							turn_ordinal: 1,
							call_ordinal: 3,
							kind: "model_response",
							role: "assistant",
							content: "The exact tool result was consumed.",
							tool_calls: [],
						},
					]
				: []),
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

export async function persistToolStartingCall(
	fixture: ProductionResolverFixture,
): Promise<ProductionPersistedModelCall> {
	await fixture.resumeParentAfterInitialChildren();
	const request: ModelRequest = structuredClone(fixture.parentCall.request);
	request.tools = [
		{
			id: "tool:test.identity",
			description: "Return one exact identity value.",
			kind: "framework",
			input_schema: {
				type: "object",
				required: ["value", "label"],
				additionalProperties: false,
				properties: {
					value: { type: "string" },
					label: { type: "string" },
				},
			},
		},
	];
	request.output_contract = {
		result_text_required: true,
		input_request_tool: "tool:user.input_request",
		completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"],
		result_contract_text: "Use the visible identity tool.",
	};
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});
	const persistence = createStorageModelCallPersistence({ db: fixture.db });
	const ids = await persistence.allocateIds({
		requested_model_call_id: "model_call_causal_identity",
		requested_operation_id: "model_call_causal_identity",
		request,
	});
	await persistence.appendEvent({
		event_type: "model.model_call.started",
		operation_id: ids.operation_id,
		model_call_id: ids.model_call_id,
		provenance: request.provenance,
		request,
		payload: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
			provider_id: request.model.provider_id,
			model_id: request.model.model_id,
			provenance: request.provenance,
		},
	});
	return {
		request,
		callContext: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
		},
	};
}

export async function reopenAndResumeRecoveryFixture(
	fixture: ProductionResolverFixture,
	suffix: string,
): Promise<Awaited<ReturnType<typeof captureRecoveryReopenEvidence>>> {
	const graph = requireGraphProvenance(fixture);
	const boundary = await captureRecoveryReopenEvidence({
		product_db: fixture.db,
		async reopen() {
			const reopened = await fixture.reopenDb();
			recoverSessionStartup({
				db: reopened,
				now: () => "2026-07-17T05:51:00.000Z",
			});
			return reopened;
		},
	});
	await resumeFlowRun(
		{
			db: boundary.product_db,
			now: () => "2026-07-17T05:52:00.000Z",
			ids: { next: (prefix) => `${prefix}_${suffix}_resume` },
		},
		{
			flowRunId: graph.flowRunId,
			clientCommandId: `client_${suffix}_resume`,
			requestedBy: { actorId: "actor_captain" },
		},
	);
	return boundary;
}

export function updateTool(
	fixture: ProductionResolverFixture,
	invocationId: string,
	column: string,
	value: string | null,
): void {
	const allowed = new Set([
		"input_json",
		"tool_invocation_id",
		"tool_id",
		"result_json",
		"result_ref",
		"model_call_id",
		"flow_run_id",
		"node_run_id",
		"actor_id",
		"turn_id",
	]);
	if (!allowed.has(column))
		throw new Error(`Unsafe focused mutation column ${column}.`);
	fixture.db.sqlite
		.prepare(
			`UPDATE tool_invocations SET ${column} = ? WHERE tool_invocation_id = ?`,
		)
		.run(value, invocationId);
}



export function requestToolResultForTest(
	request: ModelRequest,
): Record<string, unknown> {
	for (const item of request.input as readonly unknown[]) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const candidate = (item as { tool_result?: unknown }).tool_result;
		if (
			candidate &&
			typeof candidate === "object" &&
			!Array.isArray(candidate)
		) {
			return candidate as Record<string, unknown>;
		}
	}
	throw new Error("Focused ModelRequest lacks its ToolResult item.");
}

export function requireGraphProvenance(fixture: ProductionResolverFixture): {
	actorId: string;
	conversationId: string;
	turnId: string;
	flowRunId: string;
	nodeRunId: string;
	graphVersionId: string;
	graphNodeId: string;
} {
	const provenance = fixture.parentCall.request.provenance;
	const values = {
		actorId: provenance.actor_id,
		conversationId: provenance.conversation_id,
		turnId: provenance.turn_id,
		flowRunId: provenance.flow_run_id,
		nodeRunId: provenance.node_run_id,
		graphVersionId: provenance.graph_version_id,
		graphNodeId: provenance.graph_node_id,
	};
	if (
		Object.values(values).some((value) => typeof value !== "string" || !value)
	) {
		throw new Error("Production fixture lacks exact Graph provenance.");
	}
	return values as Record<keyof typeof values, string>;
}

export function modelToolCounts(db: ProductionResolverFixture["db"]): {
	model_calls: number;
	tool_invocations: number;
} {
	const count = (table: "model_calls" | "tool_invocations") =>
		(
			db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
				count: number;
			}
		).count;
	return {
		model_calls: count("model_calls"),
		tool_invocations: count("tool_invocations"),
	};
}

export async function persistStartingCall(
	fixture: ProductionResolverFixture,
	request: ModelRequest,
	idsInput: { modelCallId: string },
): Promise<ProductionPersistedModelCall> {
	if (
		request.provenance.turn_id === fixture.parentCall.request.provenance.turn_id
	) {
		await fixture.resumeParentAfterInitialChildren();
	} else if (request.provenance.turn_id) {
		const turn = fixture.db.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(request.provenance.turn_id) as { status: string } | undefined;
		if (turn?.status === "queued") {
			startTurn(
				fixture.db,
				request.provenance.turn_id,
				"2026-07-17T05:20:01.000Z",
			);
		}
	}
	const persistence = createStorageModelCallPersistence({ db: fixture.db });
	const ids = await persistence.allocateIds({
		requested_model_call_id: idsInput.modelCallId,
		requested_operation_id: idsInput.modelCallId,
		request,
	});
	await persistence.appendEvent({
		event_type: "model.model_call.started",
		operation_id: ids.operation_id,
		model_call_id: ids.model_call_id,
		provenance: request.provenance,
		request,
		payload: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
			provider_id: request.model.provider_id,
			model_id: request.model.model_id,
			provenance: request.provenance,
		},
	});
	return {
		request,
		callContext: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
		},
	};
}

export async function persistToolFollowupCall(
	fixture: ProductionResolverFixture,
	starting: ProductionPersistedModelCall,
	toolCall: ModelToolCall,
	execution: ToolInvocationExecution,
	idsInput: {
		modelCallId: string;
	} = {
		modelCallId: "model_call_causal_followup",
	},
): Promise<ProductionPersistedModelCall> {
	const request: ModelRequest = structuredClone(starting.request);
	const persistedInvocation = fixture.db.sqlite
		.prepare(
			"SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id = ?",
		)
		.get(execution.tool_invocation_id) as
		| { result_item_id: string | null }
		| undefined;
	if (typeof persistedInvocation?.result_item_id !== "string") {
		throw new Error("Tool followup fixture lacks its normalized result Item.");
	}
	const persistedResult = materializeToolResult(
		fixture.db,
		readNormalizedToolResultItemSync(
			fixture.db,
			persistedInvocation.result_item_id,
		),
	);
	const toolResult: ToolResultFollowupSnapshot = {
		toolCallId: toolCall.tool_call_id,
		toolId: toolCall.tool_id,
		ok: persistedResult.ok,
		...(persistedResult.summary !== undefined
			? { summary: persistedResult.summary }
			: {}),
		...(persistedResult.modelText !== undefined
			? { modelText: persistedResult.modelText }
			: {}),
		...(persistedResult.structured !== undefined
			? { structured: assertJsonSafe(persistedResult.structured) }
			: {}),
		...(persistedResult.contentRefs !== undefined
			? { contentRefs: persistedResult.contentRefs as string[] }
			: {}),
		toolArguments: assertJsonSafe(
			JSON.parse(JSON.stringify(toolCall.arguments_json)),
		),
	};
	const {
		tool_id: terminalToolId,
		spec_hash: ignoredTerminalSpecHash,
		...terminalModelSpec
	} = AI_NODE_COMPLETE_TOOL_SPEC;
	request.tools = [
		...(request.tools ?? []),
		...((request.tools ?? []).some((tool) => tool.id === terminalToolId)
			? []
			: [{ id: terminalToolId, ...terminalModelSpec }]),
	];
	request.output_contract = {
		result_text_required: true,
		input_request_tool: "tool:user.input_request",
		completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"],
		result_contract_text:
			"Use the completion control after consuming the exact tool result.",
	};
	request.input = [
		...request.input,
		{
			kind: "tool_result",
			role_hint: "tool",
			layer: "owning_actor_history",
			priority: 7,
			text: renderToolResultTextForTest(toolResult),
			tool_result: toolResult,
		},
	];
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});
	return persistStartingCall(fixture, request, idsInput);
}

export function renderToolResultTextForTest(
	toolResult: ToolResultFollowupSnapshot,
): string {
	const lines = [`Tool: ${String(toolResult.toolId)}`];
	if (toolResult.toolCallId) {
		lines.push(`Tool call id: ${String(toolResult.toolCallId)}`);
	}
	lines.push(`ok: ${toolResult.ok ? "true" : "false"}`);
	if (toolResult.summary) {
		lines.push(`Summary: ${String(toolResult.summary)}`);
	}
	if (toolResult.structured) {
		lines.push(`Structured: ${JSON.stringify(toolResult.structured)}`);
	}
	if (
		Array.isArray(toolResult.contentRefs) &&
		toolResult.contentRefs.length > 0
	) {
		lines.push(`Content refs: ${toolResult.contentRefs.join(", ")}`);
	}
	if (toolResult.modelText) {
		lines.push(`Model text:\n${String(toolResult.modelText)}`);
	}
	return lines.join("\n");
}

export async function withExactToolChain(
	run: (input: {
		fixture: ProductionResolverFixture;
		ledger: ReplayLedger;
		scenario: ProductionResolverFixture["scenarioInput"];
		starting: ProductionPersistedModelCall;
		followup: ProductionPersistedModelCall;
		toolCall: ModelToolCall;
		execution: ToolInvocationExecution;
	}) => Promise<void>,
	handler: ToolHandler = identityToolHandler(),
): Promise<void> {
	await withFixture(async (fixture, originalLedger, base, trackLedger) => {
		const starting = await persistToolStartingCall(fixture);
		const scenario = withIdentityToolResponse(base, true);
		originalLedger.close();
		const ledger = trackLedger(
			initializeReplayLedger({
				artifact_path: join(
					dirname(originalLedger.artifactPath),
					"exact-tool-ledger.sqlite",
				),
				run_id: "run_causal_validator_exact_tool",
				scenario_input: scenario,
			}),
		);
		const claimed = await ledger.claimResponse({
			scenario_input: scenario,
			request: starting.request,
			call_context: starting.callContext,
			product_db: fixture.db,
		});
		await persistTerminal(fixture, starting, claimed.response);
		const tools = createRuntimeToolInvocationService({
			db: fixture.db,
			extraHandlers: [handler],
		});
		const toolCall = claimed.response.tool_calls?.[0];
		if (!toolCall) throw new Error("Exact tool fixture lacks its tool call.");
		const execution = await tools.invokeModelToolCall({
			tool_call: {
				tool_call_id: toolCall.tool_call_id,
				tool_id: toolCall.tool_id,
				arguments_json: structuredClone(toolCall.arguments_json),
			},
			surface: "ai_node_tool_call",
			provenance: {
				...starting.request.provenance,
				model_call_id: starting.callContext.model_call_id,
			},
			tool_invocation_id: "tool_invocation_causal_exact",
			operation_id: "tool_invocation_causal_exact",
		});
		const followup = await persistToolFollowupCall(
			fixture,
			starting,
			toolCall,
			execution,
		);
		const followupClaim = await ledger.claimResponse({
			scenario_input: scenario,
			request: followup.request,
			call_context: followup.callContext,
			product_db: fixture.db,
		});
		await persistTerminal(fixture, followup, followupClaim.response);
		ledger.finalizeModelCall({
			model_call_id: starting.callContext.model_call_id,
			operation_id: starting.callContext.operation_id,
			product_db: fixture.db,
		});
		ledger.finalizeModelCall({
			model_call_id: followup.callContext.model_call_id,
			operation_id: followup.callContext.operation_id,
			product_db: fixture.db,
		});
		await run({
			fixture,
			ledger,
			scenario,
			starting,
			followup,
			toolCall,
			execution,
		});
	});
}

export async function persistTerminalOwnerFacts(
	fixture: ProductionResolverFixture,
	ignoredStarting: ProductionPersistedModelCall,
	toolCall: ModelToolCall,
	ignoredExecution: ToolInvocationExecution,
): Promise<void> {
	const graph = requireGraphProvenance(fixture);
	const argumentsJson = toolCall.arguments_json;
	const handoffText =
		argumentsJson && typeof argumentsJson === "object" && !Array.isArray(argumentsJson)
			? argumentsJson.text
			: undefined;
	if (typeof handoffText !== "string" || handoffText.length === 0) {
		throw new Error("Terminal AINode call lacks its handoff text.");
	}
	resumeAINodeTurnExecution(fixture.db, {
		turn_id: graph.turnId,
		node_run_id: graph.nodeRunId,
		resumed_at: "2026-07-17T05:20:00.500Z",
	});
	completeAINodeTurn(fixture.db, {
		turn_id: graph.turnId,
		node_run_id: graph.nodeRunId,
		result: { text: handoffText, ...(argumentsJson && typeof argumentsJson === "object" && !Array.isArray(argumentsJson) && argumentsJson.data !== undefined ? { data: argumentsJson.data } : {}) },
		node_result_id: "node_result_terminal_causal",
		terminal_at: "2026-07-17T05:20:01.000Z",
	});
}

export async function withTerminalToolChain(
	run: (input: {
		fixture: ProductionResolverFixture;
		ledger: ReplayLedger;
		scenario: ProductionResolverFixture["scenarioInput"];
		starting: ProductionPersistedModelCall;
		toolCall: ModelToolCall;
		execution: ToolInvocationExecution;
	}) => Promise<void>,
	control: Readonly<{
		toolId: "tool:ai_node.complete" | "tool:ai_node.fail";
		argumentsJson: Record<string, JsonValue>;
	}> = {
		toolId: "tool:ai_node.complete",
		argumentsJson: { text: "Terminal causal handoff." },
	},
): Promise<void> {
	await withFixture(async (fixture, originalLedger, base, trackLedger) => {
		const request: ModelRequest = structuredClone(fixture.parentCall.request);
		request.tools = [
			{
				id: control.toolId,
				description: "Terminate the owning AINode.",
				kind: "framework",
				input_schema: { type: "object" },
			},
		];
		request.output_contract = {
			result_text_required: true,
			input_request_tool: "tool:user.input_request",
			completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"],
			result_contract_text: "Complete with exact handoff text.",
		};
		markModelRequestForRecordingNormalization(request, {
			source: "llm_context_builder",
		});
		const starting = await persistStartingCall(fixture, request, {
			modelCallId: "model_call_causal_terminal_control",
		});
		const scenario = withTerminalToolResponse(base, control);
		originalLedger.close();
		const ledger = trackLedger(
			initializeReplayLedger({
				artifact_path: join(
					dirname(originalLedger.artifactPath),
					"terminal-tool-ledger.sqlite",
				),
				run_id: "run_causal_validator_terminal_tool",
				scenario_input: scenario,
			}),
		);
		const claimed = await ledger.claimResponse({
			scenario_input: scenario,
			request: starting.request,
			call_context: starting.callContext,
			product_db: fixture.db,
		});
		await persistTerminal(fixture, starting, claimed.response);
		const toolCall = claimed.response.tool_calls?.[0];
		if (!toolCall)
			throw new Error("Terminal control fixture lacks its tool call.");
		const tools = createRuntimeToolInvocationService({
			db: fixture.db,
		});
		const execution = await tools.invokeModelToolCall({
			tool_call: {
				tool_call_id: toolCall.tool_call_id,
				tool_id: toolCall.tool_id,
				arguments_json: structuredClone(toolCall.arguments_json),
			},
			surface: "ai_node_tool_call",
			provenance: {
				...starting.request.provenance,
				model_call_id: starting.callContext.model_call_id,
			},
			tool_invocation_id: "tool_invocation_causal_terminal_control",
			operation_id: "tool_invocation_causal_terminal_control",
		});
		ledger.finalizeModelCall({
			model_call_id: starting.callContext.model_call_id,
			operation_id: starting.callContext.operation_id,
			product_db: fixture.db,
		});
		await run({ fixture, ledger, scenario, starting, toolCall, execution });
	});
}

export function withTerminalToolResponse(
	base: ProductionResolverFixture["scenarioInput"],
	control: Readonly<{
		toolId: "tool:ai_node.complete" | "tool:ai_node.fail";
		argumentsJson: Record<string, JsonValue>;
	}>,
): ProductionResolverFixture["scenarioInput"] {
	const scenario = {
		...structuredClone(base.scenario),
		channels: base.scenario.channels.filter(
			(channel) =>
				channel.channel_id === "captain" || channel.channel_id === "spawn-parent",
		),
		actors: base.scenario.actors.filter(
			(actor) => actor.actor_key === "captain" || actor.actor_key === "host",
		),
	};
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		[
			...base.conversation.filter(
				(entry) =>
					entry.kind !== "model_response" || entry.channel_id === "captain",
			),
			{
				entry_id: "response-terminal-prior",
				channel_id: "spawn-parent",
				turn_ordinal: 1,
				call_ordinal: 1,
				kind: "model_response",
				role: "assistant",
				content:
					"Prior product call retained only to preserve channel coordinates.",
				tool_calls: [],
			},
			{
				entry_id: "response-terminal-control",
				channel_id: "spawn-parent",
				turn_ordinal: 1,
				call_ordinal: 2,
				kind: "model_response",
				role: "assistant",
				content: null,
				tool_calls: [
					{
						tool_call_id: "call-causal-terminal-control",
						tool_id: control.toolId,
						arguments_json: control.argumentsJson,
					},
				],
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

export class CausalSequencedCompletionAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private index = 0;

	constructor(private readonly handoffTexts: readonly string[]) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.index += 1;
		const handoffText =
			this.handoffTexts[this.index - 1] ?? this.handoffTexts.at(-1) ?? "draft";
		const toolCall: ModelToolCall = {
			tool_call_id: `call_causal_complete_${this.index}`,
			tool_id: "tool:ai_node.complete",
			arguments_json: { text: handoffText },
		};
		yield { kind: "tool_call_completed", tool_call: toolCall };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				tool_calls: [toolCall],
				stop_reason: "tool_calls",
			},
		};
	}
}

export function terminalSourceCausalScenario(
	base: ProductionTerminalSourceFixture["scenarioInput"],
): ProductionTerminalSourceFixture["scenarioInput"] {
	return Object.freeze({
		...base,
		conversation: Object.freeze(
			base.conversation.filter(
				(entry) => entry.entry_id !== "response-terminal-authority-captain-368",
			),
		),
		model_responses: Object.freeze(
			base.model_responses.filter(
				(entry) => entry.entry_id !== "response-terminal-authority-captain-368",
			),
		),
	});
}

export function scenarioWithAgentCausalResponses(
	base: ProductionResolverFixture["scenarioInput"],
): ProductionResolverFixture["scenarioInput"] {
	const channels = [
		["child-a", productionSpawnIds.childA],
		["child-b", productionSpawnIds.childB],
		["existing-agent", productionSpawnIds.existing],
		["existing-agent-reuse", productionSpawnIds.existingReuse],
		["reviewer-origin", productionSpawnIds.reviewerOrigin],
		["reviewer-reuse", productionSpawnIds.reviewerReuse],
	] as const;
	const extra: Record<string, unknown>[] = channels.map(
		([channelId, identity]) =>
			channelId === "child-a"
				? {
						entry_id: "response-child-a-1",
						channel_id: channelId,
						turn_ordinal: 1,
						call_ordinal: 1,
						kind: "model_response",
						role: "assistant",
						content: null,
						tool_calls: [
							{
								tool_call_id: productionChildSequence.toolCallId,
								tool_id: productionChildSequence.toolId,
								arguments_json: productionChildSequence.arguments,
							},
						],
					}
				: {
						entry_id: `response-${channelId}-1`,
						channel_id: channelId,
						turn_ordinal: 1,
						call_ordinal: 1,
						kind: "model_response",
						role: "assistant",
						content: productionSpawnResponseText(identity.toolCallId),
						tool_calls: [],
					},
	);
	extra.push({
		entry_id: "response-child-a-2",
		channel_id: "child-a",
		turn_ordinal: 1,
		call_ordinal: 2,
		kind: "model_response",
		role: "assistant",
		content: null,
		tool_calls: [
			{
				tool_call_id: productionChildSequence.terminalToolCallId,
				tool_id: productionChildSequence.terminalToolId,
				arguments_json: productionChildSequence.terminalArguments,
			},
		],
	});
	if (
		!base.conversation.some(
			(entry) => entry.entry_id === "response-spawn-parent-3",
		)
	) {
		extra.push({
			entry_id: "response-spawn-parent-3",
			channel_id: "spawn-parent",
			turn_ordinal: 1,
			call_ordinal: 3,
			kind: "model_response",
			role: "assistant",
			content: "Parent consumed the exact accepted child handoffs.",
			tool_calls: [],
		});
	}
	return parseScenarioInputDocuments(
		JSON.stringify(structuredClone(base.scenario)),
		[...base.conversation, ...extra]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

export function scenarioWithAgentFailedRepairResponses(
	base: ProductionResolverFixture["scenarioInput"],
): ProductionResolverFixture["scenarioInput"] {
	const full = scenarioWithAgentCausalResponses(base);
	const conversation = full.conversation.flatMap((entry) => {
		if (entry.entry_id !== "response-child-a-2") return [entry];
		if (entry.kind !== "model_response") {
			throw new Error("Child terminal response has the wrong entry kind.");
		}
		return [
			{
				entry_id: "response-child-a-repair",
				channel_id: "child-a",
				turn_ordinal: 1,
				call_ordinal: 2,
				kind: "model_response" as const,
				role: "assistant" as const,
				content: null,
				tool_calls: [
					{
						tool_call_id: "child-a-repair-tool-call",
						tool_id: "tool:test.identity",
						arguments_json: { value: "child-a-repair" },
					},
				],
			},
			{
				...entry,
				call_ordinal: 3,
			},
		];
	});
	return parseScenarioInputDocuments(
		JSON.stringify(structuredClone(full.scenario)),
		conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

export function scenarioWithPartialAgentCausalResponse(
	base: ProductionResolverFixture["scenarioInput"],
): ProductionResolverFixture["scenarioInput"] {
	const full = scenarioWithAgentCausalResponses(base);
	const retainedEntryIds = new Set([
		...base.conversation.map((entry) => entry.entry_id),
		"response-child-a-1",
		"response-child-b-1",
		"response-existing-agent-1",
		"response-existing-agent-reuse-1",
	]);
	return parseScenarioInputDocuments(
		JSON.stringify(structuredClone(full.scenario)),
		[
			...full.conversation.filter((entry) =>
				retainedEntryIds.has(entry.entry_id),
			),
			{
				entry_id: "response-existing-agent-2-partial",
				channel_id: "existing-agent",
				turn_ordinal: 1,
				call_ordinal: 2,
				kind: "model_response",
				role: "assistant",
				content: productionSpawnResponseText(
					productionSpawnIds.existing.toolCallId,
				),
				tool_calls: [],
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

export function scenarioWithCompletedAndMissingSibling(
	base: ProductionResolverFixture["scenarioInput"],
): ProductionResolverFixture["scenarioInput"] {
	const full = scenarioWithAgentCausalResponses(base);
	const retainedEntryIds = new Set([
		...base.conversation.map((entry) => entry.entry_id),
		"response-child-b-1",
		"response-existing-agent-1",
	]);
	return parseScenarioInputDocuments(
		JSON.stringify(structuredClone(full.scenario)),
		full.conversation
			.filter((entry) => retainedEntryIds.has(entry.entry_id))
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

export function scenarioWithReferencedActorMissingResponse(
	base: ProductionResolverFixture["scenarioInput"],
): ProductionResolverFixture["scenarioInput"] {
	const full = scenarioWithAgentCausalResponses(base);
	const retainedEntryIds = new Set([
		...base.conversation.map((entry) => entry.entry_id),
		"response-existing-agent-1",
	]);
	return parseScenarioInputDocuments(
		JSON.stringify(structuredClone(full.scenario)),
		full.conversation
			.filter((entry) => retainedEntryIds.has(entry.entry_id))
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

export async function persistRejectedSpawnStartingCall(
	fixture: ProductionResolverFixture,
): Promise<ProductionPersistedModelCall> {
	const request: ModelRequest = structuredClone(fixture.parentCall.request);
	const spawnTool = request.tools?.find(
		(tool) => tool.id === "tool:agent.spawn",
	);
	if (!spawnTool) {
		throw new Error("Production fixture lacks its agent Spawn tool.");
	}
	request.tools = [spawnTool];
	request.output_contract = {
		result_text_required: true,
		input_request_tool: "tool:user.input_request",
		completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"],
		result_contract_text:
			"Attempt the visible Spawn tool and consume its exact result.",
	};
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});
	return persistStartingCall(fixture, request, {
		modelCallId: "model_call_causal_rejected_spawn",
	});
}

export function withRejectedSpawnResponse(
	base: ProductionResolverFixture["scenarioInput"],
): ProductionResolverFixture["scenarioInput"] {
	const scenario = {
		...structuredClone(base.scenario),
		channels: [
			...base.scenario.channels.filter(
				(channel) =>
					channel.channel_id === "captain" ||
					channel.channel_id === "spawn-parent",
			),
			{
				channel_id: "rejected-spawn-child",
				kind: "spawned_agent" as const,
				actor_key: "rejected-child",
				parent_channel_id: "spawn-parent",
				parent_turn_ordinal: 1,
				parent_call_ordinal: 2,
				spawn_tool_call_id: "call-causal-rejected-spawn",
				expected_actor_kind: "ordinary" as const,
			},
		],
		actors: [
			...base.scenario.actors.filter(
				(actor) => actor.actor_key === "captain" || actor.actor_key === "host",
			),
			{ actor_key: "rejected-child", expected_kind: "ordinary" as const },
		],
	};
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		[
			...base.conversation.filter(
				(entry) =>
					entry.kind !== "model_response" || entry.channel_id === "captain",
			),
			{
				entry_id: "response-causal-rejected-spawn-prior",
				channel_id: "spawn-parent",
				turn_ordinal: 1,
				call_ordinal: 1,
				kind: "model_response",
				role: "assistant",
				content:
					"Prior product call retained only to preserve channel coordinates.",
				tool_calls: [],
			},
			{
				entry_id: "response-causal-rejected-spawn",
				channel_id: "spawn-parent",
				turn_ordinal: 1,
				call_ordinal: 2,
				kind: "model_response",
				role: "assistant",
				content: null,
				tool_calls: [
					{
						tool_call_id: "call-causal-rejected-spawn",
						tool_id: "tool:agent.spawn",
						arguments_json: {
							prompt: "Prove the supported writer rejection without a child.",
							target: { kind: "new" },
						},
					},
				],
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}


export function scenarioWithAcceptance(
	base: ProductionResolverFixture["scenarioInput"],
	acceptance: Record<string, unknown>,
): ProductionResolverFixture["scenarioInput"] {
	return parseScenarioInputDocuments(
		JSON.stringify({ ...structuredClone(base.scenario), acceptance }),
		base.conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

export type MutableResourceReport = ReplayResourceFinalReport & {
	violations_truncated: boolean;
	ledger: ReplayResourceFinalReport["ledger"] & {
		granted: ReplayResourceFinalReport["ledger"]["granted"] & {
			ports: Array<{ host: string; port: number }>;
		};
		observed: ReplayResourceFinalReport["ledger"]["observed"] & {
			workspace_changes: Array<{ path: string; change: "modified" }>;
			protected_root_changes: Array<{
				root_id: string;
				path: string;
				change: "modified";
			}>;
		};
		verified: ReplayResourceFinalReport["ledger"]["verified"] & {
			ports: Array<{ host: string; port: number; released: boolean }>;
		};
	};
};

export function mutableResourceReport(
	runId: string,
	attemptId: string,
): MutableResourceReport {
	const capabilities = Object.fromEntries(
		[
			"structured_file_mutation_boundary",
			"process_spawn_registration",
			"process_descendants",
			"open_files",
			"sockets",
			"port_release_verification",
			"workspace_manifest",
			"protected_root_manifest",
			"syscall_history",
			"network_pre_packet_denial",
			"hostile_code_confinement",
		].map((name) => [name, "snapshot"]),
	) as ReplayResourceFinalReport["capability_report"]["capabilities"];
	const owned = {
		workspace: "/owned/workspace",
		session: "/owned/session",
		home: "/owned/home",
		tmpdir: "/owned/tmp",
	};
	return {
		schema_version: 1,
		identity: { run_id: runId, attempt_id: attemptId },
		capability_report: {
			schema_version: 1,
			adapter: "darwin_lsof_snapshot",
			capabilities,
		},
		ledger: {
			declared: {
				owned_paths: owned,
				ports: [],
				protected_root_ids: [],
				shell_cwd_root_ids: ["workspace"],
			},
			granted: {
				owned_paths: owned,
				ports: [],
				shell_cwd_root_ids: ["workspace"],
			},
			observed: {
				processes: [],
				files: [],
				sockets: [],
				workspace_changes: [],
				protected_root_changes: [],
			},
			verified: {
				process_scope_empty: true,
				owned_paths_removed: true,
				ports: [],
			},
		},
		violations: [],
		violations_truncated: false,
		status: "completed",
		outcome: "succeeded",
		automatic_llm_retry: false,
		cleanup: { status: "completed", errors: [] },
	} as unknown as MutableResourceReport;
}

export function verifiedCausalReport(runId: string) {
	return {
		schema_version: 1 as const,
		evidence_source: "derived_product_facts" as const,
		run_id: runId,
		scenario_id: "scenario-cleanup-363",
		mode: "strict" as const,
		ok: true,
		result: "verified" as const,
		links: [
			{
				link_id: "response-cleanup-363",
				link_kind: "response_to_model_call" as const,
				applicability: "implied" as const,
				source: { kind: "normalized_response", id: "response-cleanup-363" },
				target: { kind: "model_call", id: "model-call-cleanup-363" },
				status: "verified" as const,
				failure_code: null,
				evidence_event_seq: 1,
			},
		],
		failures: [],
	};
}
