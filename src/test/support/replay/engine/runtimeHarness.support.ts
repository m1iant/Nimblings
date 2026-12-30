import { ensureWorkspaceStoragePaths } from "../../../../config";
import { testTime } from "../../common/testTime";
import { exportGraphSource } from "../../../../graph/source/export";
import type { DraftGraph } from "../../../../graph";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freeTcpPort, nodeCommand } from "../../harnesses/toolsHarness";
import { type ReplayResourceObserver } from "../../../tooling/replay/engine/replayResourceContract";
import { requireNativeReplayResourceObserver } from "../../../tooling/replay/engine/replayResourceObserver";
import {
	createReplayResourceExecutionAuthority,
	createReplayResourceRuntimeBinding,
} from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { createReplayResourceScope } from "../../../tooling/replay/engine/replayResourceScope";
import {
	type AuthoringWaitingResponse,
	parseScenarioInputDocuments,
} from "../../../tooling/replay/engine/scenarioInput";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";

export function runtimeWaiting(): AuthoringWaitingResponse {
	return Object.freeze({
		schema_version: 1,
		status: "authoring_waiting_response",
		code: "AUTHORING_WAITING_RESPONSE",
		exit_code: 20,
		message:
			"Authoring stopped at the exact next missing model response; this is not a Replay PASS.",
		scenario_id: "example-3-parallel-audit",
		coordinate: Object.freeze({
			channel_id: "gallery-curator-create",
			turn_ordinal: 1,
			call_ordinal: 2,
		}),
		channel_kind: "graph_ai_node",
		actual_request: Object.freeze({}),
		visible_tools: Object.freeze([]),
		output_contract: Object.freeze({}),
		verified_prior_runtime_facts: "none",
	});
}

export async function attemptFixture(
	suffix: string,
	scenarioId: string,
	options: Readonly<{
		observer?: ReplayResourceObserver;
		observationIntervalMs?: number;
	}> = {},
) {
	const root = mkdtempSync(
		join(tmpdir(), `nimblings-normalized-attempt-${suffix}-`),
	);
	const runId = `run-normalized-${suffix}`;
	const port = await freeTcpPort();
	const scope = await createReplayResourceScope({
		identity: { run_id: runId, attempt_id: `attempt-${suffix}` },
		owned_paths: {
			workspace: join(root, "workspace"),
			session: ensureWorkspaceStoragePaths(join(root, "workspace")).workspaceDir,
			home: join(root, "home"),
			tmpdir: join(root, "tmpdir"),
		},
		declared_ports: [{ host: "127.0.0.1", port }],
		granted_ports: [{ host: "127.0.0.1", port }],
		observer: options.observer ?? requireNativeReplayResourceObserver(),
	});
	const binding = await createReplayResourceRuntimeBinding({
		scope,
		listener: { host: "127.0.0.1", port },
		observation_interval_ms: options.observationIntervalMs ?? 0,
		host_environment: {
			PATH: process.env.PATH,
			LANG: process.env.LANG ?? "C",
		},
	});
	return {
		root,
		runId,
		port,
		scope,
		binding,
		artifacts: join(root, "artifacts"),
		authority: createReplayResourceExecutionAuthority({
			binding,
			mode: "replay",
			scenario_id: scenarioId,
		}),
	};
}

export async function settleGuard<T>(promise: Promise<T>): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_, reject) =>
			setTimeout(
				() => reject(new Error("normalized action remained hung")),
				testTime(150),
			),
		),
	]);
}

const PRIMARY_GRAPH_BINDING_ID = "graph-primary";
const BACKGROUND_PARENT_TEAMMATE_ID = "background-parent";
const PRIMARY_GRAPH_CREATE_TOOL_CALL_ID = "call-captain-graph-create-1";

export function graphBindingResolver(graphId: string) {
	return (bindingId: string): string => {
		if (bindingId !== PRIMARY_GRAPH_BINDING_ID) {
			throw new Error(`Unexpected synthetic Graph binding ${bindingId}.`);
		}
		return graphId;
	};
}

export function rejectUnexpectedGraphBinding(
	bindingId: string,
): never {
	throw new Error(
		`Design-seed action execution unexpectedly requested Graph binding ${bindingId}.`,
	);
}

function captainGraphCreateResponse(
	graph: DraftGraph,
	input: Readonly<{
		entryId: string;
		turnOrdinal: number;
		callOrdinal?: number;
		toolCallId?: string;
		name?: string;
	}>,
) {
	const source = exportGraphSource({
		name: input.name ?? "Synthetic normalized Graph",
		execution_profile: { rerun: "safe", recovery: "restart", reason: "Synthetic normalized runtime fixture." },
		draft_graph: graph,
	});
	if (!source.ok) throw new Error(`Cannot export normalized fixture: ${source.reason}`);
	return {
		entry_id: input.entryId,
		channel_id: "captain",
		turn_ordinal: input.turnOrdinal,
		call_ordinal: input.callOrdinal ?? 1,
		kind: "model_response",
		role: "assistant",
		content: null,
		tool_calls: [
			{
				tool_call_id:
					input.toolCallId ?? PRIMARY_GRAPH_CREATE_TOOL_CALL_ID,
				tool_id: "tool:graph.create",
				arguments_json: { source: source.text },
			},
		],
	};
}

function graphBindingsForResponses(
	responses: readonly Record<string, unknown>[],
) {
	const bindings: Record<string, unknown>[] = [];
	for (const response of responses) {
		if (
			response.channel_id !== "captain" ||
			!Number.isSafeInteger(response.turn_ordinal) ||
			!Number.isSafeInteger(response.call_ordinal) ||
			!Array.isArray(response.tool_calls)
		) {
			continue;
		}
		for (const call of response.tool_calls) {
			if (
				!call ||
				typeof call !== "object" ||
				(call as Record<string, unknown>).tool_id !== "tool:graph.create" ||
				typeof (call as Record<string, unknown>).tool_call_id !== "string"
			) {
				continue;
			}
			const ordinal = bindings.length + 1;
			bindings.push({
				binding_id: ordinal === 1 ? PRIMARY_GRAPH_BINDING_ID : `graph-${ordinal}`,
				source: {
					kind: "captain_graph_create_tool_result",
					captain_channel_id: "captain",
					turn_ordinal: response.turn_ordinal,
					call_ordinal: response.call_ordinal,
					tool_call_id: (call as Record<string, unknown>).tool_call_id,
				},
			});
		}
	}
	return bindings;
}

export function scenarioInput(
	state: "design_seed" | "strict_ready",
	responses: readonly Record<string, unknown>[],
	input: {
		sessionWait?: Record<string, unknown>;
		captainWait?: Record<string, unknown>;
		sessionTimeoutMs?: number;
		captainTimeoutMs?: number;
		graphActions?: boolean;
		recoveryAction?: boolean;
		queueAction?: boolean;
		inputAnswerAction?: boolean;
		acceptance?: Record<string, unknown>;
	} = {},
) {
	const message = {
		entry_id: "message-captain-1",
		channel_id: "captain",
		turn_ordinal: 1,
		kind: "message",
		role: "user",
		content:
			state === "strict_ready"
				? "Build a no-provider normalized graph."
				: "Author the first normalized response.",
	};
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "Normalized runtime fixture",
			description: "No-listener public product service fixture.",
			classification: "large_visual_scenario",
			input_state: state,
			workspace: { seed_files: [] },
			actors: [{ actor_key: "captain", expected_kind: "captain" }],
			graph_bindings: graphBindingsForResponses(responses),
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				...(input.queueAction || input.inputAnswerAction
					? [
							{
								channel_id: "flow-1.coordinator_1",
								kind: "graph_ai_node",
								actor_key: "captain",
								graph_binding_id: PRIMARY_GRAPH_BINDING_ID,
								graph_node_id: "coordinator_1",
							},
						]
					: []),
			],
			actions: [
				{
					action_id: "session-create-01",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "Normalized runtime fixture" },
					wait_for: input.sessionWait ?? { kind: "none" },
					timeout_ms: input.sessionTimeoutMs ?? 30_000,
				},
				{
					action_id: "captain-prompt-01",
					kind: "captain.prompt.submit",
					message_entry_id: "message-captain-1",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: input.captainWait ?? { kind: "none" },
					timeout_ms: input.captainTimeoutMs ?? 30_000,
				},
				...(responses.some((entry) => entry.entry_id === "message-captain-2")
					? [
							{
								action_id: "captain-prompt-02",
								kind: "captain.prompt.submit",
								message_entry_id: "message-captain-2",
								target: { ref: { type: "session", scope: "current" } },
								payload: {},
								wait_for: { kind: "none" },
								timeout_ms: 30_000,
							},
						]
					: []),
				...(input.graphActions
					? [
							{
								action_id: "graph-confirm-01",
								kind: "graph.preview.confirm",
								target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
								payload: {},
								wait_for: { kind: "none" },
								timeout_ms: 30_000,
							},
							{
								action_id: "graph-run-01",
								kind: "graph.run.start",
								target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
								payload: {},
								wait_for: input.recoveryAction && input.queueAction ? { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: PRIMARY_GRAPH_BINDING_ID }, status: "paused" } : { kind: "none" },
								timeout_ms: 30_000,
							},
						]
					: []),
				...(input.recoveryAction
					? [
							{
								action_id: input.queueAction ? "flow-continue-01" : "recovery-restart-01",
								kind: input.queueAction ? "flow.resume" : "recovery.restart",
								target: { ref: { type: "flow_run", scope: "last_started", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
								payload: {},
								wait_for: input.queueAction
									? {
											kind: "flow.status",
											flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: PRIMARY_GRAPH_BINDING_ID },
											status: "waiting_agent",
										}
									: { kind: "none" },
								timeout_ms: 30_000,
							},
						]
					: []),
				...(input.queueAction
					? [
							{
								action_id: "coordinator-queue-01",
								kind: "conversation.message.submit",
								message_entry_id: "message-coordinator-queue-1",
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
												graph_binding_id: PRIMARY_GRAPH_BINDING_ID,
												name: "coordinator_1",
											},
										},
									},
								},
								payload: { mode: "queue" },
								wait_for: { kind: "command.result", status: "completed" },
								timeout_ms: 30_000,
							},
						]
					: []),
				...(input.inputAnswerAction
					? [
							{
								action_id: "coordinator-input-answer-01",
								kind: "input.answer",
								message_entry_id: "message-coordinator-input-answer-1",
								target: {
									ref: {
										type: "pending_input",
										scope: "for_node",
										node: {
										type: "graph_node",
										scope: "named",
										graph_binding_id: PRIMARY_GRAPH_BINDING_ID,
										name: "coordinator_1",
										},
									},
								},
								payload: {},
								wait_for: { kind: "command.result", status: "completed" },
								timeout_ms: 30_000,
							},
						]
					: []),
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: input.acceptance ?? {
				required_causal_links: ["response_to_model_call", "captain_to_graph"],
			},
		}),
		[message, ...responses].map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

export function strictCaptainScenario(input: { flowNotices?: boolean } = {}) {
	const graph = createGraphFixtureBuilder()
		.start("start_1")
		.end("end_1")
		.edge("edge-start-end", "start_1", "end_1")
		.build();
	const nextGraph = createGraphFixtureBuilder()
		.start("start_1", "Start next version")
		.end("end_1", "End next version")
		.edge("edge-start-end", "start_1", "end_1")
		.build();
	const notice = (turn: number) => ({entry_id:`response-flow-notice-${turn}`,channel_id:"captain",turn_ordinal:turn,call_ordinal:1,kind:"model_response",role:"assistant",content:"The Flow completion notice was received.",tool_calls:[]});
	return scenarioInput("strict_ready", [
		captainGraphCreateResponse(nextGraph, {
			entryId: "response-captain-1",
			turnOrdinal: 1,
		}),
		...(input.flowNotices ? [notice(2),notice(3)] : []),
		{
			entry_id: "message-captain-2",
			channel_id: "captain",
			turn_ordinal: input.flowNotices ? 4 : 2,
			kind: "message",
			role: "user",
			content: "Build the next normalized GraphVersion.",
		},
		captainGraphCreateResponse(graph, {
			entryId: "response-captain-2",
			turnOrdinal: input.flowNotices ? 4 : 2,
			toolCallId: "call-captain-graph-create-2",
			name: "Second synthetic normalized Graph",
		}),
		...(input.flowNotices ? [notice(5)] : []),
	]);
}

export function designSeedScenario(
	input: {
		sessionWait?: Record<string, unknown>;
		captainWait?: Record<string, unknown>;
		sessionTimeoutMs?: number;
		captainTimeoutMs?: number;
		acceptance?: Record<string, unknown>;
	} = {},
) {
	return scenarioInput("design_seed", [], input);
}

export function firstGraphResponseMissingScenario(
	input: Readonly<{ boundRunWait?: "succeeded" | "waiting_input" }> = {},
) {
	const graph = createGraphFixtureBuilder()
		.start("start_1")
		.aiNode("missing_worker_1", {
			context_mode: "fresh",
			label: "First missing Graph response",
			initial_prompt: "Complete only after receiving the real model response.",
		})
		.end("end_1")
		.edge("edge-start-worker", "start_1", "missing_worker_1")
		.edge("edge-worker-end", "missing_worker_1", "end_1")
		.build();
	const entries = [
		{
			entry_id: "message-captain-first-graph-missing",
			channel_id: "captain",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: "Build the first-Graph-response authoring fixture.",
		},
		captainGraphCreateResponse(graph, {
			entryId: "response-captain-first-graph-missing",
			turnOrdinal: 1,
		}),
	];
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "First Graph response authoring boundary",
			description:
				"A real Graph ModelRequest remains start-only until its first response is authored.",
			classification: "large_visual_scenario",
			input_state: "authoring",
			workspace: { seed_files: [] },
			actors: [{ actor_key: "captain", expected_kind: "captain" }],
			graph_bindings: graphBindingsForResponses(entries),
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				{
					channel_id: "graph-first-missing",
					kind: "graph_ai_node",
					actor_key: "captain",
					graph_binding_id: PRIMARY_GRAPH_BINDING_ID,
					graph_node_id: "missing_worker_1",
				},
			],
			actions: [
				{
					action_id: "session-create-first-graph-missing",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "First Graph response boundary" },
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "captain-prompt-first-graph-missing",
					kind: "captain.prompt.submit",
					message_entry_id: "message-captain-first-graph-missing",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "graph-confirm-first-graph-missing",
					kind: "graph.preview.confirm",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "graph-run-first-graph-missing",
					kind: "graph.run.start",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {},
					wait_for: input.boundRunWait
						? {
								kind: "flow.status",
								flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: PRIMARY_GRAPH_BINDING_ID },
								status: input.boundRunWait,
							}
						: { kind: "none" },
					timeout_ms: 10_000,
				},
				...(input.boundRunWait
					? [
							{
								action_id: "after-first-graph-missing",
								kind: "graph.preview.wait",
								target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
								payload: {},
								wait_for: { kind: "none" },
								timeout_ms: 10_000,
							},
						]
					: []),
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: {
				required_causal_links: ["response_to_model_call", "captain_to_graph"],
			},
		}),
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

export function timeoutGraceMissingScenario() {
	const graph = createGraphFixtureBuilder()
		.start("start_1")
		.aiNode("grace_worker_1", {
			context_mode: "fresh",
			label: "Timeout grace worker",
			initial_prompt: "Remain running until the exact missing response is authored.",
		})
		.end("end_1")
		.edge("edge-start-timeout-worker", "start_1", "grace_worker_1")
		.edge("edge-timeout-worker-end", "grace_worker_1", "end_1")
		.build();
	const entries = [
		{
			entry_id: "message-captain-timeout-grace",
			channel_id: "captain",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: "Build the exact timeout-grace composition fixture.",
		},
		captainGraphCreateResponse(graph, {
			entryId: "response-captain-timeout-grace",
			turnOrdinal: 1,
		}),
		{
			entry_id: "message-captain-timeout-grace-later",
			channel_id: "captain",
			turn_ordinal: 2,
			kind: "message",
			role: "user",
			content: "This later action must never execute during timeout grace.",
		},
	];
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "Exact timeout grace composition",
			description:
				"One issued Flow wait timeout captures an already missing request.",
			classification: "large_visual_scenario",
			input_state: "authoring",
			workspace: { seed_files: [] },
			actors: [{ actor_key: "captain", expected_kind: "captain" }],
			graph_bindings: graphBindingsForResponses(entries),
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				{
					channel_id: "graph-timeout-grace",
					kind: "graph_ai_node",
					actor_key: "captain",
					graph_binding_id: PRIMARY_GRAPH_BINDING_ID,
					graph_node_id: "grace_worker_1",
				},
			],
			actions: [
				{
					action_id: "session-create-timeout-grace",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "Exact timeout grace composition" },
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "captain-prompt-timeout-grace",
					kind: "captain.prompt.submit",
					message_entry_id: "message-captain-timeout-grace",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "graph-confirm-timeout-grace",
					kind: "graph.preview.confirm",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "graph-run-timeout-grace",
					kind: "graph.run.start",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "flow-wait-timeout-grace",
					kind: "graph.preview.wait",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {},
					wait_for: {
						kind: "flow.status",
						flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: PRIMARY_GRAPH_BINDING_ID },
						status: "failed",
					},
					timeout_ms: 1_000,
				},
				{
					action_id: "later-captain-timeout-grace",
					kind: "captain.prompt.submit",
					message_entry_id: "message-captain-timeout-grace-later",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: {
				required_causal_links: ["response_to_model_call", "captain_to_graph"],
			},
		}),
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

export function backgroundToolMissingScenario(
	input: {
		laterCaptainPrompt?: boolean;
		childCompletes?: boolean;
		childFileWrites?: readonly { path: string; content: string }[];
		missingChildren?: 1 | 2;
		boundRunWait?: "succeeded" | "waiting_input";
		boundQueueWait?: "succeeded" | "waiting_input";
	} = {},
) {
	const graph = createGraphFixtureBuilder({
		contract: {
			teammate_refs: [{ teammateId: BACKGROUND_PARENT_TEAMMATE_ID }],
		},
	})
		.start("start_1")
		.aiNode("background_worker_1", {
			context_mode: "fresh",
			label: "Spawn one real background tool child",
			initial_prompt: "Spawn the visible child and wait for its real result.",
			teammate_ref: { teammateId: BACKGROUND_PARENT_TEAMMATE_ID },
		})
		.end("end_1")
		.edge("edge-start-worker", "start_1", "background_worker_1")
		.edge("edge-worker-end", "background_worker_1", "end_1")
		.build();
	const worker = graph.nodes.find(
		(node) => node.graph_node_id === "background_worker_1",
	);
	if (!worker) throw new Error("Background worker fixture node is missing.");
	worker.ability_request = {
		id: "normalized_background_spawn",
		profile: "custom",
		tools: {
			toolIds: {
				allow: [
					"tool:agent.spawn",
					"tool:shell.exec",
					...(input.childFileWrites ? ["tool:file.write"] : []),
					"tool:ai_node.complete",
				],
			},
			mutating: "allow",
		},
		files: {
			read: { deny: ["*"] },
			write: input.childFileWrites ? { allow: ["*"] } : { deny: ["*"] },
			delete: { deny: ["*"] },
		},
		shell: {
			enabled: true,
			cwd: { allow: ["*"] },
			commands: { allow: ["*"] },
			timeout_ms: { max: 5_000 },
			output: { max_bytes: 8_192 },
			pty: "deny",
		},
		web: { search: "deny", fetch: "deny" },
		agents: {
			spawn: "allow",
			agentKinds: { allow: ["nimbling"] },
			maxDepth: 1,
			maxFanout: input.missingChildren ?? 1,
			maxParallelChildren: input.missingChildren ?? 1,
		},
	};
	const entries = [
		{
			entry_id: "message-captain-background-tool",
			channel_id: "captain",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: "Build the real background tool authoring boundary fixture.",
		},
		{
			entry_id: "response-captain-background-teammate-create",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-background-parent-teammate-create",
					tool_id: "tool:teammate.create",
					arguments_json: {
						id: BACKGROUND_PARENT_TEAMMATE_ID,
						name: "Background parent",
						description:
							"Owns the Graph AINode that delegates the background child.",
						prompt:
							"Delegate the exact background task and wait for its terminal result.",
					},
				},
			],
		},
		captainGraphCreateResponse(graph, {
			entryId: "response-captain-background-tool",
			turnOrdinal: 1,
			callOrdinal: 2,
		}),
		{
			entry_id: "response-graph-background-spawn-1",
			channel_id: "graph-background-parent",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: "Spawn the real delayed foreground-tool child.",
			tool_calls: Array.from(
				{ length: input.missingChildren ?? 1 },
				(_, index) => ({
					tool_call_id: index === 0
						? "call-background-child-spawn"
						: "call-background-sibling-spawn",
					tool_id: "tool:agent.spawn",
					arguments_json: {
						prompt: input.childFileWrites
							? "Write the assigned files, then continue from their real results."
							: "Run the visible delayed Shell tool, then continue from its real result.",
						target: { kind: "new" },
						...(input.childCompletes || input.childFileWrites
							? {}
							: {
									requested_ability_policy: {
										id: "normalized_background_child_shell",
										profile: "custom",
										tools: {
											toolIds: { allow: ["tool:shell.exec"] },
											mutating: "allow",
										},
										files: {
											read: { deny: ["*"] },
											write: { deny: ["*"] },
											delete: { deny: ["*"] },
										},
										shell: {
											enabled: true,
											cwd: { allow: ["*"] },
											commands: { allow: ["*"] },
											timeout_ms: { max: 5_000 },
											output: { max_bytes: 8_192 },
											pty: "deny",
										},
										web: { search: "deny", fetch: "deny" },
										agents: {
											spawn: "deny",
											maxDepth: 0,
											maxFanout: 0,
											maxParallelChildren: 0,
										},
									},
								}),
					},
				}),
			),
		},
		{
			entry_id: "response-agent-background-tool-1",
			channel_id: "agent-background-tool-child",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: input.childFileWrites
				? "Write the two assigned files through the real File tool."
				: input.childCompletes
					? "The delegated background child completed successfully."
					: "Run the real delayed foreground tool.",
			tool_calls: input.childFileWrites
				? input.childFileWrites.map((write, index) => ({
						tool_call_id: `call-child-file-${index}`,
						tool_id: "tool:file.write",
						arguments_json: { ...write, create_dirs: true, overwrite: false },
					}))
				: input.childCompletes
				? []
				: [
						{
							tool_call_id: "call-background-shell",
							tool_id: "tool:shell.exec",
							arguments_json: {
								command: nodeCommand(
									`setTimeout(() => process.stdout.write('background tool terminal\\n'), ${input.boundQueueWait ? 1_000 : 400})`,
								),
								cwd: ".",
								mode: "foreground",
								timeout_ms: 5_000,
								output_limit: {
									max_stdout_bytes: 8_192,
									max_stderr_bytes: 8_192,
								},
							},
						},
					],
		},
		...(input.boundQueueWait ? [{
			entry_id: "message-background-queue",
			channel_id: "graph-background-parent", turn_ordinal: 2,
			kind: "message", role: "user", content: "Include the delegated tool result when it is ready.",
		}] : []),
		...(input.laterCaptainPrompt
			? [
					{
						entry_id: "message-captain-after-child-missing",
						channel_id: "captain",
						turn_ordinal: 2,
						kind: "message",
						role: "user",
						content:
							"Regenerate only after the real child missing response is durable.",
					},
				]
			: []),
	];
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "Normalized background tool authoring boundary",
			description:
				"One real background tool terminal must precede the next missing ModelCall.",
			classification: "large_visual_scenario",
			input_state: "authoring",
			workspace: { seed_files: [] },
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{
					actor_key: "background-parent",
					expected_kind: "teammate",
					teammate_id: BACKGROUND_PARENT_TEAMMATE_ID,
				},
				{ actor_key: "child", expected_kind: "nimbling" },
				...(input.missingChildren === 2
					? [{ actor_key: "sibling", expected_kind: "nimbling" }]
					: []),
			],
			graph_bindings: graphBindingsForResponses(entries),
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				{
					channel_id: "graph-background-parent",
					kind: "graph_ai_node",
					actor_key: "background-parent",
					graph_binding_id: PRIMARY_GRAPH_BINDING_ID,
					graph_node_id: "background_worker_1",
					expected_actor_kind: "teammate",
					expected_teammate_id: BACKGROUND_PARENT_TEAMMATE_ID,
				},
				{
					channel_id: "agent-background-tool-child",
					kind: "spawned_agent",
					actor_key: "child",
					parent_channel_id: "graph-background-parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "call-background-child-spawn",
				},
				...(input.missingChildren === 2
					? [{
						channel_id: "agent-background-tool-sibling",
						kind: "spawned_agent",
						actor_key: "sibling",
						parent_channel_id: "graph-background-parent",
						parent_turn_ordinal: 1,
						parent_call_ordinal: 1,
						spawn_tool_call_id: "call-background-sibling-spawn",
					}]
					: []),
			],
			actions: [
				{
					action_id: "session-create-background-tool",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "Normalized background tool boundary" },
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "captain-prompt-background-tool",
					kind: "captain.prompt.submit",
					message_entry_id: "message-captain-background-tool",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "graph-confirm-background-tool",
					kind: "graph.preview.confirm",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 10_000,
				},
				{
					action_id: "graph-run-background-tool",
					kind: "graph.run.start",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {},
					wait_for: input.laterCaptainPrompt || input.boundRunWait || input.boundQueueWait
						? {
								kind: "flow.status",
								flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: PRIMARY_GRAPH_BINDING_ID },
								status: input.boundRunWait ?? "waiting_agent",
							}
						: { kind: "none" },
					timeout_ms: 10_000,
				},
				...(input.boundQueueWait ? [{
					action_id: "background-queue-wait", kind: "conversation.message.submit",
					message_entry_id: "message-background-queue",
					target: { ref: { type: "conversation", scope: "for_actor", actor: {
						type: "actor", scope: "for_node", node: { type: "graph_node", scope: "named", graph_binding_id: PRIMARY_GRAPH_BINDING_ID, name: "background_worker_1" },
					} } },
					payload: { mode: "queue" },
					wait_for: { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: PRIMARY_GRAPH_BINDING_ID }, status: input.boundQueueWait },
					timeout_ms: 10_000,
				}, {
					action_id: "after-background-queue-wait", kind: "graph.preview.wait",
					target: { ref: { type: "preview", scope: "latest", graph_binding_id: PRIMARY_GRAPH_BINDING_ID } },
					payload: {}, wait_for: { kind: "none" }, timeout_ms: 10_000,
				}] : []),
				...(input.laterCaptainPrompt
					? [
							{
								action_id: "captain-prompt-after-child-missing",
								kind: "captain.prompt.submit",
								message_entry_id: "message-captain-after-child-missing",
								target: { ref: { type: "session", scope: "current" } },
								payload: {},
								wait_for: { kind: "none" },
								timeout_ms: 10_000,
							},
						]
					: []),
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: {
				required_causal_links: [
					"response_to_model_call",
					"captain_to_graph",
					"model_to_tool",
					"tool_result_to_next_model_request",
					"agent_spawn_to_handoff",
				],
			},
		}),
		entries
			.filter((entry) =>
				!input.missingChildren ||
				input.childFileWrites !== undefined ||
				entry.entry_id !== "response-agent-background-tool-1",
			)
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

export function graphActionScenario(
	input: { recoveryAction?: boolean; queueAction?: boolean } = {},
) {
	const graph = input.queueAction
		? createGraphFixtureBuilder()
				.start("start_1")
				.aiNode("coordinator_1", {
					initial_prompt: "Coordinate the gallery workers.",
					context_mode: "fresh",
				})
				.end("end_1")
				.edge("edge-start-coordinator", "start_1", "coordinator_1")
				.edge("edge-coordinator-end", "coordinator_1", "end_1")
				.build()
		: createGraphFixtureBuilder()
				.start("start_1")
				.end("end_1")
				.edge("edge-start-end", "start_1", "end_1")
				.build();
	const entries: Record<string, unknown>[] = [
		captainGraphCreateResponse(graph, {
			entryId: "response-captain-1",
			turnOrdinal: 1,
		}),
	];
	if (input.queueAction) {
		entries.push(
			{
				entry_id: "message-coordinator-queue-1",
				channel_id: "flow-1.coordinator_1",
				turn_ordinal: 1,
				kind: "message",
				role: "user",
				content: "Add a tiny fox sculpture beside the paintings.",
			},
			{
				entry_id: "response-coordinator-queue-1",
				channel_id: "flow-1.coordinator_1",
				turn_ordinal: 1,
				call_ordinal: 1,
				kind: "model_response",
				role: "assistant",
				content: null,
				tool_calls: [
					{
						tool_call_id: "call-coordinator-queue-complete",
						tool_id: "tool:ai_node.complete",
						arguments_json: {
							text: "Queued gallery update incorporated.",
						},
					},
				],
			},
		);
	}
	return scenarioInput("strict_ready", entries, {
		graphActions: true,
		...(input.recoveryAction ? { recoveryAction: true } : {}),
		...(input.queueAction ? { queueAction: true } : {}),
	});
}

export function inputAnswerActionScenario() {
	const graph = createGraphFixtureBuilder()
		.start("start_1")
		.aiNode("coordinator_1", {
			initial_prompt: "Request one product-owned answer.",
			context_mode: "fresh",
		})
		.end("end_1")
		.edge("edge-start-coordinator", "start_1", "coordinator_1")
		.edge("edge-coordinator-end", "coordinator_1", "end_1")
		.build();
	return scenarioInput(
		"strict_ready",
		[
			captainGraphCreateResponse(graph, {
				entryId: "response-captain-1",
				turnOrdinal: 1,
			}),
			{
				entry_id: "message-coordinator-input-answer-1",
				channel_id: "flow-1.coordinator_1",
				turn_ordinal: 1,
				kind: "message",
				role: "user",
				content: "Use the product-selected direction.",
			},
			{
				entry_id: "response-coordinator-input-answer-1",
				channel_id: "flow-1.coordinator_1",
				turn_ordinal: 1,
				call_ordinal: 1,
				kind: "model_response",
				role: "assistant",
				content: null,
				tool_calls: [
					{
						tool_call_id: "call-input-answer-complete",
						tool_id: "tool:ai_node.complete",
						arguments_json: {
							text: "Product-owned answer accepted.",
						},
					},
				],
			},
		],
		{ graphActions: true, inputAnswerAction: true },
	);
}
