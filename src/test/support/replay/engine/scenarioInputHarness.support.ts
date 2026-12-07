import { graphSourceArgs } from "../../builders/graphSource";
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { afterAll, expect } from "vitest";
import {
	buildCaptainModelRequest,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
} from "../../../../turnLoop";
import { type ModelRequest, type ModelToolSpec } from "../../../../model";
import {
	type TeammateToolCapabilities,
	createTeammateToolHandlers,
} from "../../../../tools";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonValue } from "../../../../core";
import { resolveNodeAbilityPolicy } from "../../../../abilityPolicy";
import { TEAMMATE_HISTORY_PROMPT } from "../../../../prompts";
import { buildStaticAINodeModelRequest, FIXED_AI_NODE_CONTEXT_LAYER_ORDER, renderToolResultFollowups, type ToolResultFollowupSnapshot, type ModelInputItem } from "../../../../modelContext";
import { legacyActorHistoryItem } from "./legacyActorHistoryItem.support";
import { validateFileWriteInput, validateFileUpdateInput } from "../../../../tools/builtins/filesystemToolSupport";
import { fileWriteHandler, fileUpdateHandler } from "../../../../tools/builtins/filesystemFileTools";
import { markModelRequestForRecordingNormalization } from "../../../../modelContext/recordingNormalization";
import {
	parseScenarioInputDocuments,
	ScenarioInputError,
	type AuthoringWaitingResponse,
	redactGeneratedRuntimeIdentities,
} from "../../../tooling/replay/engine/scenarioInput";

export type JsonRecord = Record<string, unknown>;

export const temporaryRoots: string[] = [];

afterAll(() => {
	const roots = temporaryRoots.splice(0);
	if (roots.length > 0) {
		console.info(JSON.stringify({ fixture_roots: roots, runner_pid: process.pid, listeners: [] }));
		roots.forEach(path => rmSync(path, { recursive: true, force: true }));
		for (const root of roots) expect(existsSync(root)).toBe(false);
	}
});

export function baseScenario(overrides: JsonRecord = {}): JsonRecord {
	return {
		scenario_id: "example-3-parallel-audit",
		title: "Floyd-Warshall CLI",
		description: "Build and repair a complete runnable shortest-path CLI.",
		classification: "large_visual_scenario",
		input_state: "design_seed",
		workspace: { seed_files: [] },
		actors: [{ actor_key: "captain", expected_kind: "captain" }],
		graph_bindings: [],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }],
		actions: [sessionCreateAction(), captainPromptAction()],
		lifecycle_controls: [],
		resource_policy: {
			require_replay_resource_scope: true,
			external_network: "deny",
			requested_loopback_ports: 0,
			cleanup_required: true,
			protected_worktree_unchanged: true,
		},
		acceptance: {
			required_story: [
				"complete_runnable_cli",
				"meaningful_multi_turn_correction",
			],
		},
		...overrides,
	};
}

export function sessionCreateAction(): JsonRecord {
	return {
		action_id: "session-create-01",
		kind: "session.create",
		target: { control: "new_session" },
		payload: { title: "Floyd-Warshall CLI" },
		wait_for: { kind: "none" },
		timeout_ms: 30_000,
	};
}

export function captainPromptAction(
	messageEntryId = "msg-captain-user-01",
): JsonRecord {
	return {
		action_id: "captain-turn-01",
		kind: "captain.prompt.submit",
		message_entry_id: messageEntryId,
		target: { ref: { type: "session", scope: "current" } },
		payload: {},
		wait_for: {
			kind: "command.result",
			status: "completed",
		},
		timeout_ms: 30_000,
	};
}

export function captainMessage(overrides: JsonRecord = {}): JsonRecord {
	return {
		entry_id: "msg-captain-user-01",
		channel_id: "captain",
		turn_ordinal: 1,
		kind: "message",
		role: "user",
		content: "Build a real Floyd-Warshall CLI and do not invent test results.",
		...overrides,
	};
}

export function captainResponse(overrides: JsonRecord = {}): JsonRecord {
	return {
		entry_id: "resp-captain-01",
		channel_id: "captain",
		turn_ordinal: 1,
		call_ordinal: 1,
		kind: "model_response",
		role: "assistant",
		content: null,
		tool_calls: [
			{
				tool_call_id: "create-graph-01",
				tool_id: "tool:graph.create",
				arguments_json: captainEnvelopeForNodes(["implement_cli_1"]),
			},
		],
		...overrides,
	};
}

export function draftGraphForNodes(
	graphNodeIds: readonly string[],
): JsonRecord {
	const nodes = [
		{ graph_node_id: "start_1", kind: "StartNode", config: {} },
		...graphNodeIds.map((graphNodeId) => ({
			graph_node_id: graphNodeId,
			kind: "AINode",
			config: {
				initial_prompt: `Complete ${graphNodeId} through real tools.`,
				context_mode: "fresh",
			},
		})),
		{ graph_node_id: "end_1", kind: "EndNode", config: {} },
	];
	const orderedNodeIds = nodes.map((node) => node.graph_node_id);
	return {
		contract: { variables: [], teammate_refs: [] },
		nodes,
		edges: orderedNodeIds.slice(0, -1).map((from, index) => ({ edge_id: `edge_${index + 1}`, kind: "execution", from: { graph_node_id: from }, to: { graph_node_id: orderedNodeIds[index + 1] } })),
	};
}

export function captainEnvelopeForNodes(graphNodeIds: readonly string[]): JsonRecord {
	return graphSourceArgs({ name: "Synthetic Graph", execution_profile: { rerun: "safe", recovery: "restart", reason: "Synthetic offline Scenario contract." }, draft_graph: draftGraphForNodes(graphNodeIds) });
}

export function captainResponseForNodes(
	graphNodeIds: readonly string[],
	overrides: JsonRecord = {},
): JsonRecord {
	return captainResponse({
		tool_calls: [
			{
				tool_call_id: "create-graph-01",
				tool_id: "tool:graph.create",
				arguments_json: captainEnvelopeForNodes(graphNodeIds),
			},
		],
		...overrides,
	});
}

export function graphBinding(
	bindingId = "graph-primary",
	overrides: JsonRecord = {},
): JsonRecord {
	return {
		binding_id: bindingId,
		source: {
			kind: "captain_graph_create_tool_result",
			captain_channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			tool_call_id: "create-graph-01",
		},
		...overrides,
	};
}

export function realTeammateModelToolSpecs(): ModelToolSpec[] {
	const capabilities: TeammateToolCapabilities = {
		assertCaptainActor: () => ({ allowed: true }),
		list: () => ({ ok: true, summary: "Teammate list was not executed." }),
		create: () => ({ ok: true, summary: "Teammate create was not executed." }),
		update: () => ({ ok: true, summary: "Teammate update was not executed." }),
		delete: () => ({ ok: true, summary: "Teammate delete was not executed." }),
		refresh: () => ({
			ok: true,
			summary: "Teammate refresh was not executed.",
		}),
	};
	return createTeammateToolHandlers(capabilities).map((handler) => {
		const projected = { ...handler.spec } as Record<string, unknown>;
		const id = projected.tool_id as string;
		delete projected.tool_id;
		delete projected.spec_hash;
		return { id, ...projected } as ModelToolSpec;
	});
}

export function graphChannel(
	channelId = "flow-1.implement-cli",
	graphNodeId = "implement_cli_1",
	graphBindingId = "graph-primary",
): JsonRecord {
	return {
		channel_id: channelId,
		kind: "graph_ai_node",
		actor_key: "captain",
		graph_binding_id: graphBindingId,
		graph_node_id: graphNodeId,
	};
}

export function graphResponse(overrides: JsonRecord = {}): JsonRecord {
	return {
		entry_id: "resp-implement-01",
		channel_id: "flow-1.implement-cli",
		turn_ordinal: 1,
		call_ordinal: 1,
		kind: "model_response",
		role: "assistant",
		content: null,
		tool_calls: [
			{
				tool_call_id: "write-cli-01",
				tool_id: "tool:file.write",
				arguments_json: {
					path: "floyd_cli.py",
					content: "print('ready')\n",
				},
			},
		],
		...overrides,
	};
}

export function conversationMessageAction(
	actionId: string,
	messageEntryId: string,
	graphNodeId: string,
): JsonRecord {
	return {
		action_id: actionId,
		kind: "conversation.message.submit",
		message_entry_id: messageEntryId,
		target: {
			ref: {
				type: "conversation",
				scope: "for_actor",
				actor: {
					type: "actor",
					scope: "for_node",
					node: {
						type: "graph_node",
						scope: "named",
						graph_binding_id: "graph-primary",
						name: graphNodeId,
					},
				},
			},
		},
		payload: { mode: "queue" },
		wait_for: { kind: "command.result", status: "completed" },
		timeout_ms: 30_000,
	};
}

export function modelInputItem(overrides: JsonRecord = {}): JsonRecord {
	return {
		kind: "instruction",
		role_hint: "user",
		layer: "node_tasks",
		title: "Scenario request",
		text: "Build the requested artifact from the real runtime context.",
		provenance: { component: "graph" },
		priority: 5,
		...overrides,
	};
}

export function modelToolSpec(overrides: JsonRecord = {}): JsonRecord {
	return {
		id: "tool:file.write",
		description: "Write one workspace-relative file.",
		input_schema: {
			type: "object",
			required: ["path", "content"],
			properties: {
				path: { type: "string" },
				content: { type: "string" },
			},
		},
		kind: "file",
		...overrides,
	};
}

export function modelOutputContract(overrides: JsonRecord = {}): JsonRecord {
	return {
		result_text_required: true,
		input_request_tool: "tool:user.input_request",
		completion_tools: ["tool:ai_node.complete"],
		result_contract_text: "Return a truthful handoff after real tool work.",
		...overrides,
	};
}

export function actualModelRequest(overrides: JsonRecord = {}): JsonRecord {
	const request = buildCaptainModelRequest(
		{ model: { provider_id: "private-provider", model_id: "private-model" } },
		{
			sessionId: "session-dynamic",
			projectRoot: "/temporary/authoring-runtime-request",
			messageText: "Build the requested graph.",
			tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
			requestedBy: {
				actorId: "actor-dynamic",
				conversationId: "conversation-dynamic",
				turnId: "turn-dynamic",
			},
		},
	) as unknown as JsonRecord;
	return Object.keys(overrides).length === 0
		? request
		: { ...request, ...overrides };
}

export function handBuiltModelRequest(overrides: JsonRecord = {}): JsonRecord {
	return {
		model: { provider_id: "private-provider", model_id: "private-model" },
		input: [modelInputItem()],
		tools: [modelToolSpec()],
		output_contract: modelOutputContract(),
		provenance: {
			session_id: "session-dynamic",
			conversation_id: "conversation-dynamic",
			turn_id: "turn-dynamic",
		},
		...overrides,
	};
}

export function realStaticAINodeRequest(
	input: {
		graphNodeId?: string;
		ordinaryPrompt?: string;
		structured?: JsonValue;
		providerMetadata?: Record<string, JsonValue>;
		includeHistoryAndHandoff?: boolean;
		repairContext?: {
			repairAttempt: number;
			failureReason?: string;
		};
		toolSpecs?: readonly ModelToolSpec[];
		toolResult?: {
			toolCallId?: string;
			toolId?: string;
			ok?: boolean;
			summary?: string;
			modelText?: string;
			contentRefs?: readonly string[];
			omitRuntimeReferences?: boolean;
		};
		loadedSkill?: {
			contentRef: string;
			text: string;
			contentHash?: string;
		};
	} = {},
) {
	const hasStructured = Object.hasOwn(input, "structured");
	const graphNodeId = input.graphNodeId ?? "implement_cli_1";
	const ordinaryPrompt =
		input.ordinaryPrompt ??
		"Build the requested artifact from the real runtime context.";
	const generatedIds = {
		actor: `actor_${"a".repeat(32)}`,
		conversation: `conversation_${"b".repeat(32)}`,
		turn: `turn_${"c".repeat(32)}`,
		flowRun: `flow_run_${"d".repeat(32)}`,
		nodeRun: `node_run_${"e".repeat(32)}`,
		graphVersion: `graph_version_${"f".repeat(32)}`,
		message: `message_${"0".repeat(32)}`,
		toolInvocation: `tool_invocation_${"1".repeat(32)}`,
	};
	const effectivePolicy = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId,
		now: () => "2026-07-13T00:00:00.000Z",
	}).effectivePolicy;
	return {
		generatedIds,
		request: buildStaticAINodeModelRequest({
			model: {
				provider_id: "ai-node-provider-sensitive",
				model_id: "ai-node-model-sensitive",
			},
			requestProvenance: {
				session_id: `session_${"1".repeat(32)}`,
				actor_id: generatedIds.actor,
				conversation_id: generatedIds.conversation,
				turn_id: generatedIds.turn,
				flow_run_id: generatedIds.flowRun,
				node_run_id: generatedIds.nodeRun,
				graph_version_id: generatedIds.graphVersion,
				graph_node_id: graphNodeId,
			},
			recording: { request_match_key: "static-authoring-regression" },
			inference: { temperature: 0.25, max_tokens: 2_048 },
			baseInstructions: "Follow the real Nimblings runtime contract.",
			actorDefinition: {
				actorKind: "captain_agent",
				displayName: "Runtime worker",
				text: "Use only visible tools.",
			},
			sessionProjectContext: "Keep ordinary project context intact.",
			visit: { graphNodeId },
			repairContext: input.repairContext,
			nodeTasks: { title: "Node tasks", text: ordinaryPrompt },
			owningActorHistory: input.includeHistoryAndHandoff
				? [
						{
							turnId: generatedIds.turn,
							role: "assistant",
							text: "Continue from the verified owning-Actor history.",
							flowRunId: generatedIds.flowRun,
							nodeRunId: generatedIds.nodeRun,
						},
					]
				: undefined,
			toolResultFollowups: [...(hasStructured
				? [
						{
							toolCallId: input.toolResult?.omitRuntimeReferences
								? undefined
								: (input.toolResult?.toolCallId ??
									`tool_invocation_${"2".repeat(32)}`),
							toolId: input.toolResult?.toolId ?? "tool:teammate.list",
							ok: input.toolResult?.ok ?? true,
							summary:
								input.toolResult?.summary ??
								"The real Teammate lookup completed.",
							modelText:
								input.toolResult?.modelText ??
								"Use the safe Teammate result for the next response.",
							structured: input.structured,
							contentRefs: input.toolResult?.omitRuntimeReferences
								? undefined
								: (input.toolResult?.contentRefs ?? [
										`content_${"3".repeat(32)}`,
									]),
							providerMetadata: input.providerMetadata,
						},
					]
				: []), ...(input.includeHistoryAndHandoff ? [{
				resultItemId: generatedIds.message, toolInvocationId: generatedIds.toolInvocation,
				toolCallId: generatedIds.toolInvocation, toolId: "tool:agent.spawn", ok: true,
				modelText: "Use the verified child result.",
			}] : [])],
			loadedSkillFragments: input.loadedSkill
				? [
						{
							name: "frontend-review",
							content_hash:
								input.loadedSkill.contentHash ?? "safe-static-content-hash",
							skill_revision_id: input.loadedSkill.contentRef,
							text: input.loadedSkill.text,
						},
					]
				: undefined,
			abilities: {
				effectivePolicy,
				nodeKind: "AINode",
				actorKind: "captain_agent",
				toolCatalog: {
					specs: input.toolSpecs ?? realTeammateModelToolSpecs(),
				},
				skillCandidates: input.loadedSkill
					? [
							{
								name: "frontend-review",
								summary: "Review frontend work",
								content_hash:
									input.loadedSkill.contentHash ?? "safe-static-content-hash",
							},
						]
					: undefined,
			},
			output: {
				requiresStructuredUserInput: true,
				structuredResultHint: {
					type: "object",
					properties: {
						model: { type: "string" },
						provider: { type: "string" },
						token: { type: "string" },
						hash: { type: "string" },
						id: { type: "string" },
					},
				},
			},
		}).request,
	};
}

export function authoringCaller(
	actualRequest: unknown = actualModelRequest(),
	overrides: JsonRecord = {},
): JsonRecord {
	return {
		channel_id: "captain",
		channel_kind:
			overrides.channel_kind ??
			(overrides.channel_id === undefined || overrides.channel_id === "captain"
				? "captain"
				: "graph_ai_node"),
		turn_ordinal: 1,
		call_ordinal: 1,
		actual_request: actualRequest,
		...overrides,
	};
}

export function authoringScenario(overrides: JsonRecord = {}): JsonRecord {
	return baseScenario({
		input_state: "authoring",
		graph_bindings: [graphBinding()],
		channels: [
			{ channel_id: "captain", kind: "captain", actor_key: "captain" },
			graphChannel(),
		],
		...overrides,
	});
}

export function strictScenario(overrides: JsonRecord = {}): JsonRecord {
	return authoringScenario({ input_state: "strict_ready", ...overrides });
}

export function parse(scenario: JsonRecord, entries: readonly JsonRecord[]) {
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

export function inputError(run: () => unknown): ScenarioInputError {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ScenarioInputError);
		return error as ScenarioInputError;
	}
	throw new Error("Expected ScenarioInputError.");
}

export function expectDiagnostic(
	run: () => unknown,
	code: string,
	expected: Partial<{
		file: string;
		line: number;
		entry_id: string;
		channel_id: string;
	}> = {},
): ScenarioInputError {
	const error = inputError(run);
	expect(error.diagnostics).toEqual(
		expect.arrayContaining([expect.objectContaining({ code, ...expected })]),
	);
	return error;
}

export function expectRecursivelyFrozen(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	expect(Object.isFrozen(value)).toBe(true);
	for (const child of Object.values(value)) {
		expectRecursivelyFrozen(child);
	}
}

/** Compare business evidence to the request actually dispatched, allowing only
 * the authoring boundary's typed runtime-reference headers to be redacted. */
export function expectExportedToolProjection(
	request: ModelRequest,
	waiting: AuthoringWaitingResponse,
): void {
	const sources = request.input.filter((item) => item.kind === "tool_result");
	const outputs = (waiting.actual_request.input as readonly JsonRecord[])
		.filter((item) => item.kind === "tool_result");
	expect(sources).toHaveLength(1);
	expect(outputs).toHaveLength(1);
	const source = sources[0]!;
	const output = outputs[0]!;
	const sourceResult = source.tool_result!;
	const outputResult = output.tool_result as JsonRecord;
	for (const field of ["toolId", "ok", "summary", "modelText", "toolArguments"] as const) {
		expect(outputResult[field], field).toEqual(sourceResult[field]);
	}
	// The structured result keeps every value except generated runtime ids (such as
	// the call named in an omission note), which the export redacts.
	expect(outputResult.structured, "structured").toEqual(withExportedRuntimeIds(sourceResult.structured));
	let expectedText = source.text;
	if (sourceResult.toolCallId) expectedText = expectedText.replace(
		`Tool call id: ${sourceResult.toolCallId}`, "Tool call id: [REDACTED]",
	);
	if (sourceResult.contentRefs?.length) expectedText = expectedText.replace(
		`Content refs: ${sourceResult.contentRefs.join(", ")}`,
		`Content refs: ${sourceResult.contentRefs.map(() => "[REDACTED]").join(", ")}`,
	);
	// The item's Structured line follows the structured result; Model text stays as sent.
	expectedText = expectedText.split("\n").map((line) =>
		line.startsWith("Structured: ") ? redactGeneratedRuntimeIdentities(line) : line).join("\n");
	expect(output.text).toBe(expectedText);
	expect(waiting.verified_prior_runtime_facts).toContainEqual(output);
}

export function writeScenarioDirectory(
	scenarioJson: string,
	conversationJsonl: string,
): string {
	const root = mkdtempSync(join(tmpdir(), "nimblings-scenario-input-"));
	temporaryRoots.push(root);
	writeFileSync(join(root, "scenario.json"), scenarioJson);
	writeFileSync(join(root, "conversation.jsonl"), conversationJsonl);
	return root;
}

/** Real File handlers and rendering; no database, provider, listener, or Scenario. */
export async function realFileMutationFollowups(source: string) {
	const root = mkdtempSync(join(tmpdir(), "scenario-input-file-mutation-"));
	console.info(JSON.stringify({ file_mutation_test_pid: process.pid, artifact_root: root }));
	try {
		const context = {
			tool_invocation_id: "tool-file-mutation", operation_id: "operation-file-mutation",
			surface: "test" as const, provenance: {},
		};
		const write = fileWriteHandler({ defaultCwd: root });
		const writeArguments = { path: "created.mjs", content: source };
		const writeResult = await write.execute(validateFileWriteInput(writeArguments), context);
		writeFileSync(join(root, "updated.mjs"), "original\n");
		const update = fileUpdateHandler({ defaultCwd: root });
		const updateArguments = {
			path: "updated.mjs", replacements: [{ old_text: "original\n", new_text: source }],
		};
		const updateResult = await update.execute(validateFileUpdateInput(updateArguments), context);
		return [
			{ toolCallId: "write-result", toolId: "tool:file.write", ...writeResult, structured: writeResult.structured as Record<string, JsonValue>, toolArguments: writeArguments },
			{ toolCallId: "update-result", toolId: "tool:file.update", ...updateResult, structured: updateResult.structured as Record<string, JsonValue>, toolArguments: updateArguments },
		] satisfies ToolResultFollowupSnapshot[];
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

export function fileMutationRequest(followup: ToolResultFollowupSnapshot, omitItemAuthority = false) {
	const request = structuredClone(realStaticAINodeRequest().request);
	const item = renderToolResultFollowups([followup])[0]!;
	request.input = [...request.input, omitItemAuthority ? structuredClone(item) : item];
	return markModelRequestForRecordingNormalization(request, { source: "llm_context_builder" });
}

export function runtimeHistoryItems(teammateText: string, actorText: string): ModelInputItem[] {
	return [
		{ kind: "history", priority: FIXED_AI_NODE_CONTEXT_LAYER_ORDER.indexOf("owning_actor_history") + 1, role_hint: "user", layer: "owning_actor_history",
			title: TEAMMATE_HISTORY_PROMPT("").title, provenance: { component: "storage", ref: "history-teammate" },
			text: TEAMMATE_HISTORY_PROMPT(JSON.stringify([{ role: "assistant", text: teammateText }])).text,
		},
		legacyActorHistoryItem([{ turnId: "history-turn", role: "assistant", text: actorText }]),
	];
}

export function runtimeHistoryRequest(histories: readonly ModelInputItem[]) {
	const request = realStaticAINodeRequest({ ordinaryPrompt: "Current queued user message: finish verification." }).request;
	return markModelRequestForRecordingNormalization({ ...request, input: [...request.input, ...histories] }, { source: "llm_context_builder" });
}

/** A value as the authoring export shows it: generated runtime ids redacted, everything else unchanged. */
export function withExportedRuntimeIds<T>(value: T): T {
	return value === undefined ? value : JSON.parse(redactGeneratedRuntimeIdentities(JSON.stringify(value))) as T;
}
