/**
 * Focused strict Scenario inputs for the request exporter. They are generated
 * on demand (`replay:requests:export -- --write-fixtures <dir>`) so other work
 * can compare requests without the formal Scenarios; nothing is stored in the
 * repository's Scenario data directory.
 *
 * Each sample has a fixed request fixture ID outside DEFAULT_SCENARIO_IDS.
 * Only request comparison opts into these IDs. Generation never touches
 * `src/test/data/scenarios`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export { TURN_LOOP_REQUEST_FIXTURES, writeTurnLoopRequestFixtures } from "./replayTurnLoopRequestSamples";

import { REPLAY_REQUEST_FIXTURE_IDS } from "./replayRequestFixtureIds";

import { exportGraphSource } from "../../../../graph/source/export";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import {
	parseScenarioInputDocuments,
	type LoadedScenarioInput,
} from "./scenarioInput";

/** The fixed ID of the Captain / AINode request fixture. */
export const REQUEST_EXPORT_FIXTURE_SCENARIO_ID = "request-captain-ainode" as const;

const GRAPH_BINDING_ID = "graph-primary";
const WORKER_NODE_ID = "worker_1";
const WORKER_CHANNEL_ID = "flow-1.worker_1";

export type ReplayRequestFixtureDocuments = Readonly<{
	scenario_json: string;
	conversation_jsonl: string;
}>;

/**
 * Captain creates Start -> AINode -> End, the user confirms and runs it, the
 * AINode completes at once, and Captain answers the Flow-finished notice turn.
 * No shell, file, clock or process output reaches a request.
 */
export function requestExportCaptainAINodeDocuments(): ReplayRequestFixtureDocuments {
	const graph = createGraphFixtureBuilder()
		.start("start_1")
		.aiNode(WORKER_NODE_ID, {
			label: "Write the greeting",
			initial_prompt: "Reply with one short greeting and complete.",
			context_mode: "fresh",
		})
		.end("end_1")
		.edge("edge-start-worker", "start_1", WORKER_NODE_ID)
		.edge("edge-worker-end", WORKER_NODE_ID, "end_1")
		.build();
	const source = exportGraphSource({
		name: "Request export fixture",
		execution_profile: {
			rerun: "safe",
			recovery: "restart",
			reason: "Focused request-export fixture.",
		},
		draft_graph: graph,
	});
	if (!source.ok) {
		throw new Error(`Cannot export the request fixture Graph: ${source.reason}`);
	}
	const flowRunStatus = (status: string) => ({
		kind: "flow.status",
		flow_run: {
			type: "flow_run",
			scope: "last_started",
			graph_binding_id: GRAPH_BINDING_ID,
		},
		status,
	});
	const scenario = {
		scenario_id: REQUEST_EXPORT_FIXTURE_SCENARIO_ID,
		title: "Request export fixture",
		description: "Captain builds and runs one AINode Graph; used only to export model requests.",
		classification: "large_visual_scenario",
		input_state: "strict_ready",
		workspace: { seed_files: [] },
		actors: [{ actor_key: "captain", expected_kind: "captain" }],
		graph_bindings: [
			{
				binding_id: GRAPH_BINDING_ID,
				source: {
					kind: "captain_graph_create_tool_result",
					captain_channel_id: "captain",
					turn_ordinal: 1,
					call_ordinal: 1,
					tool_call_id: "call-captain-graph-create-1",
				},
			},
		],
		channels: [
			{ channel_id: "captain", kind: "captain", actor_key: "captain" },
			{
				channel_id: WORKER_CHANNEL_ID,
				kind: "graph_ai_node",
				actor_key: "captain",
				graph_binding_id: GRAPH_BINDING_ID,
				graph_node_id: WORKER_NODE_ID,
			},
		],
		actions: [
			{
				action_id: "session-create-01",
				kind: "session.create",
				target: { control: "new_session" },
				payload: { title: "Request export fixture" },
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			{
				action_id: "captain-prompt-01",
				kind: "captain.prompt.submit",
				message_entry_id: "message-captain-1",
				target: { ref: { type: "session", scope: "current" } },
				payload: {},
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			{
				action_id: "graph-confirm-01",
				kind: "graph.preview.confirm",
				target: {
					ref: { type: "preview", scope: "latest", graph_binding_id: GRAPH_BINDING_ID },
				},
				payload: {},
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			{
				action_id: "graph-run-01",
				kind: "graph.run.start",
				target: {
					ref: { type: "preview", scope: "latest", graph_binding_id: GRAPH_BINDING_ID },
				},
				payload: {},
				wait_for: flowRunStatus("succeeded"),
				timeout_ms: 30_000,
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
	};
	const conversation: Record<string, unknown>[] = [
		{
			entry_id: "message-captain-1",
			channel_id: "captain",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: "Build a one-step Graph whose AINode writes a short greeting.",
		},
		{
			entry_id: "response-captain-1",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-captain-graph-create-1",
					tool_id: "tool:graph.create",
					arguments_json: { source: source.text },
				},
			],
		},
		{
			entry_id: "response-captain-1-ready",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 2,
			kind: "model_response",
			role: "assistant",
			content: "The Graph is ready to run.",
			tool_calls: [],
		},
		{
			entry_id: "response-worker-1",
			channel_id: WORKER_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-worker-complete-1",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "Hello from the request export fixture." },
				},
			],
		},
		{
			entry_id: "response-captain-2-flow-finished",
			channel_id: "captain",
			turn_ordinal: 2,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: "The Graph finished.",
			tool_calls: [],
		},
	];
	return Object.freeze({
		scenario_json: `${JSON.stringify(scenario, null, 2)}\n`,
		conversation_jsonl: `${conversation.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	});
}

export function requestExportCaptainAINodeScenario(): LoadedScenarioInput {
	const documents = requestExportCaptainAINodeDocuments();
	return parseScenarioInputDocuments(
		documents.scenario_json,
		documents.conversation_jsonl,
		"request-comparison",
	);
}

const TEAMMATE_SCENARIO_ID = "request-teammate" as const;
const TEAMMATE_ID = "sample-writer";
const TEAMMATE_ACTOR_KEY = "sample-writer-actor";
const TEAMMATE_GRAPH_BINDING_ID = "graph-teammate";
const DELEGATE_NODE_ID = "delegate_1";
const REVIEW_NODE_ID = "review_1";
const GATHER_NODE_ID = "gather_1";
const DELEGATE_CHANNEL_ID = "graph-delegate";
const SPAWNED_WRITER_CHANNEL_ID = "agent-writer";
const GATHER_CHANNEL_ID = "graph-gather";
const REVIEW_CHANNEL_ID = "graph-review";
/**
 * gather_1 writes TEAMMATE_NOTE_CALLS x 2 notes of 48,000 bytes into the Workspace. The replay model has a
 * 272,000-token window (runtime.ts modelLimits), so a Teammate's next node visit compacts first
 * once its context reaches 30 % of it, 81,600 estimated tokens (model-limits.ts modelVisitCompactionThreshold);
 * eight notes put about 99,000 there. Measured on the real run: review_1 call 1 is the compaction.
 */
const TEAMMATE_NOTE_CALLS = 4;
const TEAMMATE_NOTE_BYTES = 48_000;

function sampleFlowStatus(graphBindingId: string, status: string) {
	return {
		kind: "flow.status",
		flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
		status,
	};
}

function sampleDocuments(
	scenario: Record<string, unknown>,
	conversation: readonly Record<string, unknown>[],
): ReplayRequestFixtureDocuments {
	return Object.freeze({
		scenario_json: `${JSON.stringify(scenario, null, 2)}\n`,
		conversation_jsonl: `${conversation.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	});
}

const SAMPLE_RESOURCE_POLICY = {
	require_replay_resource_scope: true,
	external_network: "deny",
	requested_loopback_ports: 0,
	cleanup_required: true,
	protected_worktree_unchanged: true,
} as const;

/**
 * Captain creates a named Teammate, then builds Start -> delegate_1 -> gather_1 -> review_1 -> End.
 * delegate_1 (Captain's own AINode) hands one task to the Teammate in the foreground; gather_1 is
 * bound to the Teammate and writes eight large notes with tool:file.write; review_1 is bound to
 * it too, so its visit starts with a context compaction (call 1) and its next request (call 2)
 * keeps gather_1's node result; Captain answers the Flow-finished notice.
 */
export function requestExportTeammateDocuments(): ReplayRequestFixtureDocuments {
	const graph = createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: TEAMMATE_ID }] },
	})
		.start("start_1")
		.aiNode(DELEGATE_NODE_ID, {
			label: "Delegate the note",
			initial_prompt: `Ask the ${TEAMMATE_ID} Teammate for one short note, then complete with it.`,
			context_mode: "fresh",
		})
		.aiNode(GATHER_NODE_ID, {
			label: "Write the notes",
			initial_prompt: "Write the notes you are asked for with file.write, two at a time, then complete.",
			context_mode: "fresh",
			teammate_ref: { teammateId: TEAMMATE_ID },
		})
		.aiNode(REVIEW_NODE_ID, {
			label: "Review the note",
			initial_prompt: "Confirm the note in one sentence and complete.",
			context_mode: "fresh",
			teammate_ref: { teammateId: TEAMMATE_ID },
		})
		.end("end_1")
		.edge("edge-start-delegate", "start_1", DELEGATE_NODE_ID)
		.edge("edge-delegate-gather", DELEGATE_NODE_ID, GATHER_NODE_ID)
		.edge("edge-gather-review", GATHER_NODE_ID, REVIEW_NODE_ID)
		.edge("edge-review-end", REVIEW_NODE_ID, "end_1")
		.build();
	const source = exportGraphSource({
		name: "Teammate request sample",
		execution_profile: {
			rerun: "safe",
			recovery: "restart",
			reason: "Focused request-export sample.",
		},
		draft_graph: graph,
	});
	if (!source.ok) {
		throw new Error(`Cannot export the Teammate sample Graph: ${source.reason}`);
	}
	const scenario = {
		scenario_id: TEAMMATE_SCENARIO_ID,
		title: "Request export sample: named Teammate",
		description: "Focused request-export sample, not the formal Scenario of this ID: a node hands work to a named Teammate and a second node is bound to it.",
		classification: "large_visual_scenario",
		input_state: "strict_ready",
		workspace: { seed_files: [] },
		actors: [
			{ actor_key: "captain", expected_kind: "captain" },
			{ actor_key: TEAMMATE_ACTOR_KEY, expected_kind: "teammate", teammate_id: TEAMMATE_ID },
		],
		graph_bindings: [
			{
				binding_id: TEAMMATE_GRAPH_BINDING_ID,
				source: {
					kind: "captain_graph_create_tool_result",
					captain_channel_id: "captain",
					turn_ordinal: 1,
					call_ordinal: 2,
					tool_call_id: "call-captain-graph-create-1",
				},
			},
		],
		channels: [
			{ channel_id: "captain", kind: "captain", actor_key: "captain" },
			{
				channel_id: DELEGATE_CHANNEL_ID,
				kind: "graph_ai_node",
				actor_key: "captain",
				graph_binding_id: TEAMMATE_GRAPH_BINDING_ID,
				graph_node_id: DELEGATE_NODE_ID,
			},
			{
				channel_id: SPAWNED_WRITER_CHANNEL_ID,
				kind: "spawned_agent",
				actor_key: TEAMMATE_ACTOR_KEY,
				parent_channel_id: DELEGATE_CHANNEL_ID,
				parent_turn_ordinal: 1,
				parent_call_ordinal: 1,
				spawn_tool_call_id: "call-delegate-spawn-1",
				expected_actor_kind: "teammate",
				expected_teammate_id: TEAMMATE_ID,
			},
			{
				channel_id: GATHER_CHANNEL_ID,
				kind: "graph_ai_node",
				actor_key: TEAMMATE_ACTOR_KEY,
				graph_binding_id: TEAMMATE_GRAPH_BINDING_ID,
				graph_node_id: GATHER_NODE_ID,
				expected_actor_kind: "teammate",
				expected_teammate_id: TEAMMATE_ID,
			},
			{
				channel_id: REVIEW_CHANNEL_ID,
				kind: "graph_ai_node",
				actor_key: TEAMMATE_ACTOR_KEY,
				graph_binding_id: TEAMMATE_GRAPH_BINDING_ID,
				graph_node_id: REVIEW_NODE_ID,
				expected_actor_kind: "teammate",
				expected_teammate_id: TEAMMATE_ID,
			},
		],
		actions: [
			{
				action_id: "session-create-01",
				kind: "session.create",
				target: { control: "new_session" },
				payload: { title: "Teammate request sample" },
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			{
				action_id: "captain-prompt-01",
				kind: "captain.prompt.submit",
				message_entry_id: "message-captain-1",
				target: { ref: { type: "session", scope: "current" } },
				payload: {},
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			{
				action_id: "graph-confirm-01",
				kind: "graph.preview.confirm",
				target: {
					ref: { type: "preview", scope: "latest", graph_binding_id: TEAMMATE_GRAPH_BINDING_ID },
				},
				payload: {},
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			{
				action_id: "graph-run-01",
				kind: "graph.run.start",
				target: {
					ref: { type: "preview", scope: "latest", graph_binding_id: TEAMMATE_GRAPH_BINDING_ID },
				},
				payload: {},
				wait_for: sampleFlowStatus(TEAMMATE_GRAPH_BINDING_ID, "succeeded"),
				timeout_ms: 60_000,
			},
		],
		lifecycle_controls: [],
		resource_policy: SAMPLE_RESOURCE_POLICY,
		acceptance: {
			required_causal_links: ["response_to_model_call", "captain_to_graph"],
		},
	};
	const conversation: Record<string, unknown>[] = [
		{
			entry_id: "message-captain-1",
			channel_id: "captain",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: `Create a Teammate named ${TEAMMATE_ID} that writes short notes, then build a Graph where one step asks it for a note and the next step is done by it.`,
		},
		{
			entry_id: "response-captain-1-character",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-captain-teammate-create-1",
					tool_id: "tool:teammate.create",
					arguments_json: {
						id: TEAMMATE_ID,
						name: "Sample Writer",
						description: "Writes one short note when asked.",
						prompt: "You write one short note for the task you are given.",
					},
				},
			],
		},
		{
			entry_id: "response-captain-1-graph",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 2,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-captain-graph-create-1",
					tool_id: "tool:graph.create",
					arguments_json: { source: source.text },
				},
			],
		},
		{
			entry_id: "response-captain-1-ready",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 3,
			kind: "model_response",
			role: "assistant",
			content: "The Teammate and the Graph are ready to run.",
			tool_calls: [],
		},
		{
			entry_id: "response-delegate-1-spawn",
			channel_id: DELEGATE_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-delegate-spawn-1",
					tool_id: "tool:agent.spawn",
					arguments_json: {
						prompt: "Write one short note saying the sample ran.",
						target: { kind: "teammate", teammate_id: TEAMMATE_ID },
					},
				},
			],
		},
		{
			entry_id: "response-writer-1",
			channel_id: SPAWNED_WRITER_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: "Note: the sample ran.",
			tool_calls: [],
		},
		{
			entry_id: "response-delegate-1-complete",
			channel_id: DELEGATE_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: 2,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-delegate-complete-1",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "Note: the sample ran." },
				},
			],
		},
		...Array.from({ length: TEAMMATE_NOTE_CALLS }, (_, offset) => ({
			entry_id: `response-gather-1-write-${offset + 1}`,
			channel_id: GATHER_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: offset + 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [offset * 2 + 1, offset * 2 + 2].map((index) => ({
				tool_call_id: `call-gather-write-${index}`,
				tool_id: "tool:file.write",
				arguments_json: { path: `note-${index}.txt`, content: sampleNoteText(index, TEAMMATE_NOTE_BYTES) },
			})),
		})),
		{
			entry_id: "response-gather-1-complete",
			channel_id: GATHER_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: TEAMMATE_NOTE_CALLS + 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-gather-complete-1",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: `The ${TEAMMATE_NOTE_CALLS * 2} notes are written.` },
				},
			],
		},
		{
			entry_id: "response-review-1-compaction",
			channel_id: REVIEW_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: 1,
			request_purpose: "context_compaction",
			kind: "model_response",
			role: "assistant",
			content: `Work so far: as ${TEAMMATE_ID} I wrote one short note for delegate_1, then note-1.txt to note-${TEAMMATE_NOTE_CALLS * 2}.txt for gather_1, every write succeeded. Next: confirm the note for review_1.`,
			tool_calls: [],
		},
		{
			entry_id: "response-review-1-complete",
			channel_id: REVIEW_CHANNEL_ID,
			turn_ordinal: 1,
			call_ordinal: 2,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [
				{
					tool_call_id: "call-review-complete-1",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "The note is confirmed." },
				},
			],
		},
		{
			entry_id: "response-captain-2-flow-finished",
			channel_id: "captain",
			turn_ordinal: 2,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: "The Graph finished.",
			tool_calls: [],
		},
	];
	return sampleDocuments(scenario, conversation);
}

const COMPACTION_SCENARIO_ID = "request-compaction" as const;
/**
 * The replay model has a 272,000-token window (runtime.ts modelLimits), so Captain compacts at the
 * start of a Turn once the request would reach 90 % of it capped 5 % below the input budget: 190,400
 * estimated tokens (model-limits.ts modelCompactionThreshold; about 4 UTF-8 bytes per token). Each user
 * message is 60,000 bytes (the Scenario input allows 64 KiB per text), so the history grows by about
 * 15,000 tokens a Turn; measured on the real run, Turn COMPACTION_TURN is the first that compacts.
 */
const COMPACTION_TURN = 10;
const COMPACTION_MESSAGE_BYTES = 60_000;

/** Deterministic plain-ASCII text of exactly `bytes` bytes. */
function sampleNoteText(index: number, bytes: number): string {
	const lines: string[] = [];
	let length = 0;
	for (let line = 1; length < bytes; line += 1) {
		const text = `Note ${index}, line ${line}: the sample records one more steady fact for later.\n`;
		lines.push(text);
		length += text.length;
	}
	return lines.join("").slice(0, bytes);
}

/**
 * Captain only: the user sends one long note per Turn and Captain acknowledges it. Turn COMPACTION_TURN's
 * first call is the compaction request and its second call the ordinary request after it. No tool
 * runs, so no Workspace path, clock or process output reaches a request.
 */
export function requestExportCompactionDocuments(): ReplayRequestFixtureDocuments {
	const turns = Array.from({ length: COMPACTION_TURN }, (_, offset) => offset + 1);
	const scenario = {
		scenario_id: COMPACTION_SCENARIO_ID,
		title: "Request export sample: context compaction",
		description: "Focused request-export sample, not the formal Scenario of this ID: Captain's history grows past the compaction threshold and compacts.",
		classification: "large_visual_scenario",
		input_state: "strict_ready",
		workspace: { seed_files: [] },
		actors: [{ actor_key: "captain", expected_kind: "captain" }],
		graph_bindings: [],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }],
		actions: [
			{
				action_id: "session-create-01",
				kind: "session.create",
				target: { control: "new_session" },
				payload: { title: "Compaction request sample" },
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			...turns.map((turn) => ({
				action_id: `captain-prompt-${String(turn).padStart(2, "0")}`,
				kind: "captain.prompt.submit",
				message_entry_id: `message-captain-${turn}`,
				target: { ref: { type: "session", scope: "current" } },
				payload: {},
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			})),
		],
		lifecycle_controls: [],
		resource_policy: SAMPLE_RESOURCE_POLICY,
		acceptance: {
			required_causal_links: ["response_to_model_call"],
		},
	};
	const conversation: Record<string, unknown>[] = turns.flatMap((turn) => [
		{
			entry_id: `message-captain-${turn}`,
			channel_id: "captain",
			turn_ordinal: turn,
			kind: "message",
			role: "user",
			content: `Keep note ${turn} below; just say you kept it.\n${sampleNoteText(turn, COMPACTION_MESSAGE_BYTES)}`,
		},
		...(turn === COMPACTION_TURN
			? [{
				entry_id: `response-captain-${turn}-compaction`,
				channel_id: "captain",
				turn_ordinal: turn,
				call_ordinal: 1,
				request_purpose: "context_compaction",
				kind: "model_response",
				role: "assistant",
				content: `Work so far: the user sent notes 1 to ${turn - 1}, each a long list of steady facts, and I said I kept each one. Next: say I kept note ${turn}.`,
				tool_calls: [],
			}]
			: []),
		{
			entry_id: `response-captain-${turn}`,
			channel_id: "captain",
			turn_ordinal: turn,
			call_ordinal: turn === COMPACTION_TURN ? 2 : 1,
			kind: "model_response",
			role: "assistant",
			content: `I kept note ${turn}.`,
			tool_calls: [],
		},
	]);
	return sampleDocuments(scenario, conversation);
}

const INPUT_ANSWER_SCENARIO_ID = "request-input-answer" as const;
const QUEUED_GUIDANCE_SCENARIO_ID = "request-queued-guidance" as const;

/**
 * Separate samples avoid a shell/file barrier: one answers two serial nodes'
 * questionnaires, directly for the first and after reopening the host for the second;
 * the other queues guidance to a waiting node, then runs the same Graph again.
 * Both waits are publicly reported as Flow waiting_input. The queue sample does
 * not cover a message arriving while a tool is still running in the first Turn.
 */
function requestExportInteractionDocuments(kind: "answer" | "queue"): ReplayRequestFixtureDocuments {
	const answer = kind === "answer";
	const builder = createGraphFixtureBuilder().start("start_1");
	if (answer) builder.aiNode("approve_1", {
		label: "Ask for direct approval",
		initial_prompt: "Ask the user whether to proceed using user.input_request. After the actual answer, complete with a short result.",
		context_mode: "fresh",
	});
	builder
		.aiNode(WORKER_NODE_ID, {
			label: answer ? "Ask for approval" : "Apply queued guidance",
			initial_prompt: answer
				? "Ask the user whether to proceed using user.input_request. After the actual answer, complete with a short result."
				: "When guidance is needed, end your Turn in plain text asking for it, without a completion tool. Apply any queued guidance in your next Turn and complete with a short result. If no guidance is needed, complete with a short result.",
			context_mode: "fresh",
		})
		.end("end_1")
		.edge("edge-start-worker", "start_1", answer ? "approve_1" : WORKER_NODE_ID)
		.edge("edge-worker-end", WORKER_NODE_ID, "end_1");
	if (answer) builder.edge("edge-approve-worker", "approve_1", WORKER_NODE_ID);
	const graph = builder.build();
	const source = exportGraphSource({
		name: `${answer ? "Questionnaire" : "Queued guidance"} request sample`,
		execution_profile: { rerun: "safe", recovery: "restart", reason: "No file, shell, network or clock output." },
		draft_graph: graph,
	});
	if (!source.ok) throw new Error(`Cannot export the ${kind} sample Graph: ${source.reason}`);
	const messageEntryId = answer ? "message-worker-answer" : "message-worker-queue";
	const node = { type: "graph_node", scope: "named", graph_binding_id: GRAPH_BINDING_ID, name: WORKER_NODE_ID };
	const scenario = {
		scenario_id: answer ? INPUT_ANSWER_SCENARIO_ID : QUEUED_GUIDANCE_SCENARIO_ID,
		title: `Request export sample: ${kind}`,
		description: answer
			? "Focused sample, not the formal Scenario: two serial nodes each ask a questionnaire; the first is answered directly, the second after the product host closes and reopens on the same database (in process)."
			: "Focused sample, not the formal Scenario: a node consumes queued guidance in its second Turn, then runs in a new conversation in a second independent FlowRun of the same Graph.",
		classification: "large_visual_scenario",
		input_state: "strict_ready",
		workspace: { seed_files: [] },
		actors: [{ actor_key: "captain", expected_kind: "captain" }],
		graph_bindings: [{
			binding_id: GRAPH_BINDING_ID,
			source: { kind: "captain_graph_create_tool_result", captain_channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "call-captain-graph-create-1" },
		}],
		channels: [
			{ channel_id: "captain", kind: "captain", actor_key: "captain" },
			...(answer ? [{ channel_id: "flow-1.approve_1", kind: "graph_ai_node", actor_key: "captain", graph_binding_id: GRAPH_BINDING_ID, graph_node_id: "approve_1" }] : []),
			{ channel_id: WORKER_CHANNEL_ID, kind: "graph_ai_node", actor_key: "captain", graph_binding_id: GRAPH_BINDING_ID, graph_node_id: WORKER_NODE_ID },
		],
		actions: [
			{ action_id: "session-create-01", kind: "session.create", target: { control: "new_session" }, payload: { title: "Request export fixture" }, wait_for: { kind: "none" }, timeout_ms: 30_000 },
			{ action_id: "captain-prompt-01", kind: "captain.prompt.submit", message_entry_id: "message-captain-1", target: { ref: { type: "session", scope: "current" } }, payload: {}, wait_for: { kind: "none" }, timeout_ms: 30_000 },
			{ action_id: "graph-confirm-01", kind: "graph.preview.confirm", target: { ref: { type: "preview", scope: "latest", graph_binding_id: GRAPH_BINDING_ID } }, payload: {}, wait_for: { kind: "none" }, timeout_ms: 30_000 },
			{ action_id: "graph-run-01", kind: "graph.run.start", target: { ref: { type: "preview", scope: "latest", graph_binding_id: GRAPH_BINDING_ID } }, payload: {}, wait_for: sampleFlowStatus(GRAPH_BINDING_ID, "waiting_input"), timeout_ms: answer ? 60_000 : 30_000 },
			...(answer ? [{
				action_id: "approve-answer-01", kind: "input.answer", message_entry_id: "message-approve-answer",
				target: { ref: { type: "pending_input", scope: "for_node", node: { ...node, name: "approve_1" } } },
				payload: {}, wait_for: sampleFlowStatus(GRAPH_BINDING_ID, "waiting_input"), timeout_ms: 60_000,
			}] : []),
			...(answer ? [{
				action_id: "continue-questionnaire-01", kind: "flow.resume",
				target: { ref: { type: "flow_run", scope: "last_started", graph_binding_id: GRAPH_BINDING_ID } },
				payload: {}, wait_for: sampleFlowStatus(GRAPH_BINDING_ID, "waiting_input"), timeout_ms: 30_000,
			}] : []),
			{
				action_id: answer ? "worker-answer-01" : "worker-queue-01",
				kind: answer ? "input.answer" : "conversation.message.submit",
				message_entry_id: messageEntryId,
				target: { ref: answer ? { type: "pending_input", scope: "for_node", node } : { type: "conversation", scope: "for_actor", actor: { type: "actor", scope: "for_node", node } } },
				payload: answer ? {} : { mode: "queue" },
				wait_for: sampleFlowStatus(GRAPH_BINDING_ID, "succeeded"),
				timeout_ms: 30_000,
			},
			...(!answer ? [{
				action_id: "graph-run-02", kind: "graph.run.start",
				target: { ref: { type: "graph_version", scope: "current", graph_binding_id: GRAPH_BINDING_ID } },
				payload: {}, wait_for: sampleFlowStatus(GRAPH_BINDING_ID, "succeeded"), timeout_ms: 30_000,
			}] : []),
		],
		lifecycle_controls: answer ? [{
			control_id: "restart-pending-questionnaire",
			kind: "server.restart",
			after_action_id: "approve-answer-01",
			timeout_ms: 30_000,
			wait_for: sampleFlowStatus(GRAPH_BINDING_ID, "paused"),
		}] : [],
		resource_policy: SAMPLE_RESOURCE_POLICY,
		acceptance: { required_causal_links: answer
			? ["response_to_model_call", "captain_to_graph", "input_wait_to_resume", "recovery_no_rerun"]
			: ["response_to_model_call", "captain_to_graph"] },
	};
	const message = {
		entry_id: messageEntryId, channel_id: WORKER_CHANNEL_ID,
		turn_ordinal: answer ? 1 : 2, kind: "message", role: "user",
		content: answer ? "Proceed with the approved work." : "Include the queued guidance in the final result.",
	};
	const conversation: Record<string, unknown>[] = [
		{
			entry_id: "message-captain-1", channel_id: "captain", turn_ordinal: 1, kind: "message", role: "user",
			content: answer ? "Build two serial AINodes. Each asks for approval and completes after the actual answer; the first is answered directly and the second after the product host is reopened on the same database." : "Build a one-step Graph that asks for guidance in plain text, then applies my next queued message and completes.",
		},
		{
			entry_id: "response-captain-1", channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, kind: "model_response", role: "assistant", content: null,
			tool_calls: [{ tool_call_id: "call-captain-graph-create-1", tool_id: "tool:graph.create", arguments_json: { source: source.text } }],
		},
		{ entry_id: "response-captain-1-ready", channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, kind: "model_response", role: "assistant", content: "The Graph is ready to run.", tool_calls: [] },
		// An answer belongs to the questionnaire's Turn and precedes all its responses.
		...(answer ? [{ entry_id: "message-approve-answer", channel_id: "flow-1.approve_1", turn_ordinal: 1, kind: "message", role: "user", content: "Proceed with the directly approved work." }] : []),
		...(answer ? [{
			entry_id: "response-approve-question", channel_id: "flow-1.approve_1", turn_ordinal: 1, call_ordinal: 1, kind: "model_response", role: "assistant", content: null,
			tool_calls: [{ tool_call_id: "call-approve-question", tool_id: "tool:user.input_request", arguments_json: { questions: [{
				id: "approval", header: "Approval", question: "May the first node proceed?",
				options: [{ label: "Proceed (Recommended)", description: "Approve the work." }, { label: "Hold", description: "Keep the work on hold." }],
			}] } }],
		}] : []),
		...(answer ? [{
			entry_id: "response-approve-complete", channel_id: "flow-1.approve_1", turn_ordinal: 1, call_ordinal: 2, kind: "model_response", role: "assistant", content: null,
			tool_calls: [{ tool_call_id: "call-approve-complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "The user directly approved the first node's work." } }],
		}] : []),
		...(answer ? [message] : []),
		{
			entry_id: "response-worker-question", channel_id: WORKER_CHANNEL_ID, turn_ordinal: 1, call_ordinal: 1, kind: "model_response", role: "assistant",
			content: answer ? null : "Please send the guidance for the final result.",
			tool_calls: answer ? [{
				tool_call_id: "call-worker-question", tool_id: "tool:user.input_request",
				arguments_json: { questions: [{ id: "approval", header: "Approval", question: "May the worker proceed?", options: [{ label: "Proceed", description: "Approve the work." }, { label: "Hold", description: "Keep the work on hold." }] }] },
			}] : [],
		},
		// Queued guidance is the next Turn's input, after the first Turn's response.
		...(answer ? [] : [message]),
		{
			entry_id: "response-worker-complete", channel_id: WORKER_CHANNEL_ID, turn_ordinal: answer ? 1 : 2, call_ordinal: answer ? 2 : 1, kind: "model_response", role: "assistant", content: null,
			tool_calls: [{ tool_call_id: "call-worker-complete", tool_id: "tool:ai_node.complete", arguments_json: { text: answer ? "The user approved the work." : "The result includes the queued guidance." } }],
		},
		// The reopened host holds this notice until a real Captain user opening.
		...(!answer ? [{ entry_id: "response-captain-2-flow-finished", channel_id: "captain", turn_ordinal: 2, call_ordinal: 1, kind: "model_response", role: "assistant", content: "The Graph finished.", tool_calls: [] }] : []),
		...(!answer ? [{
			entry_id: "response-worker-second-run", channel_id: WORKER_CHANNEL_ID, turn_ordinal: 3, call_ordinal: 1, kind: "model_response", role: "assistant", content: null,
			tool_calls: [{ tool_call_id: "call-worker-second-run", tool_id: "tool:ai_node.complete", arguments_json: { text: "This independent run is complete; no additional guidance is needed." } }],
		}] : []),
		...(!answer ? [{ entry_id: "response-captain-3-flow-finished", channel_id: "captain", turn_ordinal: 3, call_ordinal: 1, kind: "model_response", role: "assistant", content: "The second independent Run finished.", tool_calls: [] }] : []),
	];
	return sampleDocuments(scenario, conversation);
}

/** Answers two serial questionnaires: directly, then after an in-process host reopen. */
export function requestExportInputAnswerDocuments(): ReplayRequestFixtureDocuments {
	return requestExportInteractionDocuments("answer");
}

export function requestExportQueuedGuidanceDocuments(): ReplayRequestFixtureDocuments {
	return requestExportInteractionDocuments("queue");
}

/** One focused sample: its fixed request fixture ID and the request kinds it is there to cover. */
export type ReplayRequestFixture = Readonly<{
	scenario_id: (typeof REPLAY_REQUEST_FIXTURE_IDS)[number];
	sample: string;
	covers: string;
	documents: () => ReplayRequestFixtureDocuments;
}>;

/** Every focused sample `--write-fixtures` writes; each uses a distinct fixed request fixture ID. */
export const REPLAY_REQUEST_FIXTURES: readonly ReplayRequestFixture[] = Object.freeze([
	Object.freeze({
		scenario_id: REQUEST_EXPORT_FIXTURE_SCENARIO_ID,
		sample: "captain-ainode",
		covers: "Captain, Captain Graph authoring, a node AINode, the Flow-finished notice to Captain",
		documents: requestExportCaptainAINodeDocuments,
	}),
	Object.freeze({
		scenario_id: TEAMMATE_SCENARIO_ID,
		sample: "teammate",
		covers: "a named Teammate: spawned in the foreground by a node; bound to a node that writes files (workspace path slots); a second bound visit that compacts first and keeps the earlier node result",
		documents: requestExportTeammateDocuments,
	}),
	Object.freeze({
		scenario_id: COMPACTION_SCENARIO_ID,
		sample: "compaction",
		covers: "Captain context compaction at the start of a Turn, and the ordinary request after it",
		documents: requestExportCompactionDocuments,
	}),
	Object.freeze({
		scenario_id: INPUT_ANSWER_SCENARIO_ID,
		sample: "input-answer",
		covers: "two serial nodes' questionnaire answers: directly for the first, after the product host closes and reopens on the same database (in process) for the second",
		documents: requestExportInputAnswerDocuments,
	}),
	Object.freeze({
		scenario_id: QUEUED_GUIDANCE_SCENARIO_ID,
		sample: "queued-guidance",
		covers: "queued user guidance in a node's second Turn, and the same channel's numbered conversation and Actor in a second independent FlowRun",
		documents: requestExportQueuedGuidanceDocuments,
	}),
]);

/** Writes every sample as a normal two-file Scenario input under `<root>/<scenario id>/`. */
export function writeReplayRequestFixtures(root: string): readonly string[] {
	for (const fixture of REPLAY_REQUEST_FIXTURES) {
		const documents = fixture.documents();
		parseScenarioInputDocuments(documents.scenario_json, documents.conversation_jsonl, "request-comparison");
		const directory = join(root, fixture.scenario_id);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "scenario.json"), documents.scenario_json, "utf8");
		writeFileSync(join(directory, "conversation.jsonl"), documents.conversation_jsonl, "utf8");
	}
	return Object.freeze(REPLAY_REQUEST_FIXTURES.map((fixture) => fixture.scenario_id));
}
