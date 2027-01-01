import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { createAINodeTurnRunner } from "../../../../../turnLoop";
import { buildCaptainModelRequest } from "../../../../../turnLoop";
import { sortedJson } from "../../../../../core";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { openAiResponsesRequestBody } from "../../../../../model/providers/openai/responsesRequestBody";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	AI_NODE_WORK_PROMPT,
	TEAMMATE_IDENTITY_PROMPT,
	NIMBLINGS_BASE_PROMPT,
	NIMBLINGS_GENERAL_PROMPT,
	NIMBLINGS_TERMS_PROMPT,
	OUTSIDE_GRAPH_NOTICES_PROMPT,
	CAPTAIN_ROLE_OVERLAY,
} from "../../../../../prompts";
import {
	type AdapterStreamInput,
	generateDurableModel,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import {
	applyQueuedCommand,
	createStorageModelCallPersistence,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createAINodeTurn,
	ensureCaptainActorConversation,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitAgentDirectMessage,
	submitCommand,
} from "../../../../../storage";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

import { buildConversationTurnRequest } from "../../../../../execution/agents/teammateConversationRequest";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	agentSpawnCall,
	at,
	teammateDefinition,
	teammateRegistryFor,
	cleanupFlowRuntimeFixtures,
	completedModelEvent,
	freshDb,
	one,
	toolCallsCompletedModelEvent,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { turnInput } from "../../../../support/harnesses/conversationsHarness";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";

/**
 * The five places a model request is built: Captain, a Teammate's direct chat, a task delegated to a Teammate
 * outside a Graph, an AINode, and a Nimbling. The first three receive the runtime notice rules.
 * The digests pin the other request content using the current product vocabulary.
 */

afterEach(cleanupFlowRuntimeFixtures);

const NOTICE_RULE_PHRASES = [
	"not a message from the user",
	"authorizes nothing by itself",
	"at least one short plain-text sentence",
	"When a reminder arrives, read its note first",
] as const;

/** Request digests with the outside-Graph notice layer excluded and the current product names. */
// Delegated and direct chat requests include agent.spawn. This fixture gives
// the AINode only framework tools, and the Nimbling's allowed tools exclude
// agent.spawn. The Captain request and agent.spawn schema tests pin the tool.
const BASELINE_DIGESTS = {
	delegated: "bb5ac7ee321e6438d0ab9beb7190269644550f8eba108f39940d323f72984c28",
	direct: "5d2ac7b86b32032d9a4a66a6e8743c00ecf7cca643ddc3ded0d885bf7c27adaa",
	node: "5ac861a3978cbc25e9c4f7e799ffc92e9babebde9a47018057f49cda0d8becaa",
	nimbling: "52b9729ac930c3dd16665204db5f30e133bdbd0b56d153e19d763ff59fee3bc7",
} as const;

function requestDigest(request: ModelRequest, without?: (item: ModelRequest["input"][number]) => boolean): string {
	const items = request.input.filter((item) => !without?.(item)).map((item) => ({
		kind: item.kind,
		role: item.role_hint,
		layer: item.layer,
		title: item.title,
		text: item.text.replace(/^Project root: .*$/gm, "Project root: <root>"),
		...(item.content ? { content: item.content } : {}),
	}));
	return createHash("sha256")
		.update(sortedJson({ model: request.model, inference: request.inference ?? null, input: items, tools: request.tools ?? [], output_contract: request.output_contract ?? null } as never), "utf8")
		.digest("hex");
}

const isNotice = (item: ModelRequest["input"][number]) => item.title === OUTSIDE_GRAPH_NOTICES_PROMPT.title;
const allText = (request: ModelRequest) => request.input.map((item) => item.text).join("\n");

class RecordingAdapter implements ModelProviderAdapter {
	readonly id = "matrix-recording";
	readonly requests: ModelRequest[] = [];
	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield { kind: "text_delta", text: "done" };
		yield completedModelEvent();
	}
}

class NodeCompleteAdapter extends RecordingAdapter {
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		yield { kind: "tool_call_completed", tool_call: { tool_call_id: "complete_matrix", tool_id: "tool:ai_node.complete", arguments_json: { text: "Done." } } };
		yield toolCallsCompletedModelEvent();
	}
}

type Matrix = Record<"captain" | "delegated" | "direct" | "node" | "nimbling" | "nodeDelegated" | "nodeAgentDirect", ModelRequest>;

async function spawnFromCaptain(input: {
	db: Awaited<ReturnType<typeof freshDb>>;
	services: ReturnType<typeof createAINodeExecutionServices>;
	clock: () => string;
	callId: string;
	parentTurnId: string;
	args: Record<string, string | Record<string, string>>;
	/** The caller when it is not Captain (a node's Teammate). */
	parentActorId?: string;
	parentConversationId?: string;
	surface?: "captain_agent_tool_call" | "ai_node_tool_call";
}): Promise<void> {
	const actorId = input.parentActorId ?? "actor_captain";
	const conversationId = input.parentConversationId ?? "conversation_captain";
	const source = new (class extends RecordingAdapter {
		override async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
			yield agentSpawnCall(input.callId, input.args);
			yield toolCallsCompletedModelEvent();
		}
	})();
	const response = await generateDurableModel({
		request: {
			model: { provider_id: source.id, model_id: "spawn-source" },
			input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: "spawn", priority: 7 }],
			tools: [{ id: "tool:agent.spawn", description: "Spawn an Agent.", input_schema: input.services.toolInvocationService.getSpec("tool:agent.spawn")?.input_schema ?? { type: "object" }, kind: "agent" }],
			provenance: { session_id: input.db.session.session_id, actor_id: actorId, conversation_id: conversationId, turn_id: input.parentTurnId },
		},
		adapter: source,
		persistence: createStorageModelCallPersistence({ db: input.db, now: input.clock }),
		execution: { model_call_id: `model_${input.callId}`, operation_id: `model_${input.callId}`, owner_actor_id: actorId },
	});
	const toolCall = response.tool_calls?.[0];
	if (!toolCall) throw new Error("The spawn call is missing.");
	await input.services.toolInvocationService.invokeModelToolCall({
		tool_call: toolCall,
		surface: input.surface ?? "captain_agent_tool_call",
		effectivePolicy: createCaptainEffectivePolicy(),
		provenance: { session_id: input.db.session.session_id, actor_id: actorId, conversation_id: conversationId, turn_id: input.parentTurnId, model_call_id: `model_${input.callId}` },
	});
}

async function startCaptainTurn(db: Awaited<ReturnType<typeof freshDb>>, key: string, base: number): Promise<string> {
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at(base) });
	submitCommand(db, { client_command_id: `client_${key}`, command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: `Parent ${key}` }, server_ids: { command_id: `command_${key}`, input_item_id: `item_${key}` }, now: at(base + 1) });
	applyQueuedCommand(db, `command_${key}`, { turn_id: `turn_${key}` }, at(base + 2));
	startTurn(db, `turn_${key}`, at(base + 3));
	return `turn_${key}`;
}

/** Builds each request through its real production path. */
async function collectMatrix(): Promise<Matrix> {
	const captainModelRequest = buildCaptainModelRequest(
		{ model: { provider_id: "fake", model_id: "captain" } },
		{ sessionId: "session_captain", projectRoot: "/project", messageText: "Hello", tools: [], requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain", turnId: "turnMatrixCaptain" } },
	);

	// A task delegated to a Teammate, then the user's chat with that Teammate.
	const teammateDb = await freshDb("matrix_teammate");
	const teammateParent = await startCaptainTurn(teammateDb, "matrix_teammate", 10);
	const teammateAdapter = new RecordingAdapter();
	const teammateClock = createDeterministicClock({ now: at(30), step_ms: 1 });
	const teammateServices = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db: teammateDb, ids: createDeterministicIdSource("matrix-teammate"), now: () => teammateClock.tick(),
		model: { provider_id: teammateAdapter.id, model_id: "host-model" }, adapter: teammateAdapter,
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "MATRIX-TEAMMATE-PROMPT")) });
	await spawnFromCaptain({ db: teammateDb, services: teammateServices, clock: () => teammateClock.tick(), callId: "call_matrix_teammate", parentTurnId: teammateParent,
		args: { prompt: "MATRIX-DELEGATED-TASK", target: { kind: "teammate", teammate_id: "reviewer" } } });
	await teammateServices.agentRuntime.drainParentDependencies(teammateParent);
	const delegated = teammateAdapter.requests[0];
	const conversationId = one<{ conversation_id: string }>(teammateDb, "SELECT child.conversation_id FROM turns child JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id").conversation_id;
	submitAgentDirectMessage({ db: teammateDb, conversationId, clientCommandId: "matrix-direct", text: "MATRIX-DIRECT-CHAT", at: teammateClock.tick() });
	await teammateServices.agentRuntime.drainReadyTurns();
	const direct = teammateAdapter.requests.find((request) => allText(request).includes("MATRIX-DIRECT-CHAT"));
	if (!delegated || !direct) throw new Error("The Teammate requests were not captured.");

	// A Nimbling launched by Captain.
	const nimblingDb = await freshDb("matrix_nimbling");
	const nimblingParent = await startCaptainTurn(nimblingDb, "matrix_nimbling", 100);
	const nimblingAdapter = new RecordingAdapter();
	const nimblingClock = createDeterministicClock({ now: at(130), step_ms: 1 });
	const nimblingServices = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db: nimblingDb, ids: createDeterministicIdSource("matrix-nimbling"), now: () => nimblingClock.tick(),
		model: { provider_id: nimblingAdapter.id, model_id: "host-model" }, adapter: nimblingAdapter });
	await spawnFromCaptain({ db: nimblingDb, services: nimblingServices, clock: () => nimblingClock.tick(), callId: "call_matrix_nimbling", parentTurnId: nimblingParent,
		args: { prompt: "MATRIX-NIMBLING-TASK", target: { kind: "new" } } });
	await nimblingServices.agentRuntime.drainParentDependencies(nimblingParent);
	const nimbling = nimblingAdapter.requests[0];
	if (!nimbling) throw new Error("The Nimbling request was not captured.");

	// A task a graph node hands to a Teammate bound to the Graph: its Turn chain holds a node Turn.
	const nodeDb = await freshDb("matrix_node_delegated");
	ensureCaptainActorConversation(nodeDb, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at(200) });
	const nodeAdapter2 = new RecordingAdapter();
	const nodeClock = createDeterministicClock({ now: at(230), step_ms: 1 });
	const nodeServices = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db: nodeDb, ids: createDeterministicIdSource("matrix-node"), now: () => nodeClock.tick(),
		model: { provider_id: nodeAdapter2.id, model_id: "host-model" }, adapter: nodeAdapter2,
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "MATRIX-REVIEWER")) });
	createGraphWithSnapshot(nodeDb, { graph_id: "graph_matrix", graph_snapshot_id: "gv_matrix",
		graph_json: graphSnapshotDocument(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } })
			.start("start").aiNode("work", { context_mode: "fresh", initial_prompt: "work" }).end("end")
			.edge("s_w", "start", "work").edge("w_e", "work", "end").build()) });
	createFlowRun(nodeDb, { flow_run_id: "flow_matrix", graph_snapshot_id: "gv_matrix", created_at: nodeClock.tick() });
	markFlowRunRunning(nodeDb, "flow_matrix", nodeClock.tick());
	const nodeRun = createNodeRun(nodeDb, { flow_run_id: "flow_matrix", graph_node_id: "work", status: "ready", created_at: nodeClock.tick() });
	startNodeRun(nodeDb, nodeRun.node_run_id, nodeClock.tick());
	const worker = createAINodeTurn(nodeDb, { node_run_id: nodeRun.node_run_id, parent_actor_id: "actor_captain",
		turn_id: "turn_matrix_node", prompt: "Work", created_at: nodeClock.tick() });
	await spawnFromCaptain({ db: nodeDb, services: nodeServices, clock: () => nodeClock.tick(), callId: "call_matrix_node", parentTurnId: "turn_matrix_node",
		parentActorId: worker.actor_id!, parentConversationId: worker.conversation_id, surface: "ai_node_tool_call",
		args: { prompt: "MATRIX-NODE-DELEGATED", target: { kind: "teammate", teammate_id: "reviewer" } } });
	await nodeServices.agentRuntime.drainParentDependencies("turn_matrix_node");
	const nodeDelegated = nodeAdapter2.requests.find((request) => allText(request).includes("MATRIX-NODE-DELEGATED"));
	if (!nodeDelegated) throw new Error("The node-delegated Teammate request was not captured.");

	// A node agent without a Teammate, chatted with outside the node: the same builder, built for an ordinary agent.
	const nodeAgentDirect = buildConversationTurnRequest({
		db: teammateDb, turn: { turn_id: teammateParent, conversation_id: "conversation_captain", actor_id: "actor_captain" },
		model: { provider_id: "fake", model_id: "matrix" }, role: { title: "Role", text: "You do the AINode task work." }, actorKind: "ordinary_agent",
		listPolicy: resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "work", now: () => at(0) }).effectivePolicy,
		callablePolicy: resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "work", now: () => at(0) }).effectivePolicy,
		toolSpecs: [], skillCandidates: [], loadedSkillFragments: [],
	}).request;

	// An AINode Turn.
	const nodeAdapter = new NodeCompleteAdapter();
	const runner = createAINodeTurnRunner({
		model: { provider_id: nodeAdapter.id, model_id: "matrix-node" },
		adapter: nodeAdapter,
		persistence: (await import("../../../../support/fakes/modelCallPersistenceMemory")).createInMemoryModelCallPersistence(),
		toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: createInMemoryToolInvocationPersistence() }),
	});
	await runner.runAINodeTurn(turnInput({}));
	const node = nodeAdapter.requests[0];
	if (!node) throw new Error("The node request was not captured.");
	return { captain: captainModelRequest, delegated, direct, node, nimbling, nodeDelegated, nodeAgentDirect };
}

let matrix: Promise<Matrix> | undefined;
const requests = () => (matrix ??= collectMatrix());

describe("outside-Graph notice layer across the five request kinds", () => {
	it("keeps only outside Teammate notices inline on the OpenAI wire", async () => {
		const all = await requests();
		const notice = `${OUTSIDE_GRAPH_NOTICES_PROMPT.title}\n\n${OUTSIDE_GRAPH_NOTICES_PROMPT.text}`;
		for (const [kind, request] of Object.entries(all)) {
			const body = openAiResponsesRequestBody({ request }, createProviderToolMappings(request.tools), {});
			const inline = kind === "direct" || kind === "delegated";
			expect((body.instructions ?? "").split(notice).length - 1, kind).toBe(kind === "captain" ? 1 : 0);
			const messages = body.input.filter(item => JSON.stringify(item).includes(JSON.stringify(notice)));
			expect(messages, kind).toEqual(inline ? [{ role: "developer", content: notice }] : []);
		}
	});

	it("dumps request digests when asked (baseline capture)", async () => {
		const dir = process.env.W_DUMP_DIR;
		if (!dir) return;
		const all = await requests();
		mkdirSync(dir, { recursive: true });
		const digests = {
			delegated: requestDigest(all.delegated, isNotice),
			direct: requestDigest(all.direct, isNotice),
			node: requestDigest(all.node),
			nimbling: requestDigest(all.nimbling),
		};
		writeFileSync(join(dir, "digests.json"), JSON.stringify(digests, null, 2));
		for (const [name, request] of Object.entries(all)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(request.input.map((item) => ({ layer: item.layer, title: item.title, role: item.role_hint, text: item.text })), null, 2));
	});

	it("puts the layer in the Captain request once, and the rules appear nowhere else in it", async () => {
		const { captain: captainRequest } = await requests();
		const layer = captainRequest.input.filter(isNotice);
		expect(layer).toHaveLength(1);
		expect(layer[0]?.text).toBe(OUTSIDE_GRAPH_NOTICES_PROMPT.text);
		expect(layer[0]?.role_hint).toBe("developer");
		for (const phrase of NOTICE_RULE_PHRASES) {
			expect(allText(captainRequest).split(phrase).length - 1, phrase).toBe(1);
			expect(CAPTAIN_ROLE_OVERLAY, phrase).not.toContain(phrase);
		}
		// Captain's overlay keeps what is Captain's own.
		expect(CAPTAIN_ROLE_OVERLAY).toContain("graph.run");
	});

	it.each(["delegated", "direct"] as const)("adds the layer to a Teammate's %s Turn before its abilities, and changes nothing else", async (kind) => {
		const request = (await requests())[kind];
		const layer = request.input.filter(isNotice);
		expect(layer).toHaveLength(1);
		expect(layer[0]?.text).toBe(OUTSIDE_GRAPH_NOTICES_PROMPT.text);
		const at = request.input.indexOf(layer[0]!);
		expect(request.input[at + 1]?.layer).toBe("policy_filtered_abilities");
		// The history of the Turn comes before the layer, so earlier requests stay a prefix of later ones.
		expect(request.input.slice(0, at).some((item) => item.layer === "owning_actor_history")).toBe(true);
		for (const phrase of NOTICE_RULE_PHRASES) expect(allText(request).split(phrase).length - 1, phrase).toBe(1);
		expect(requestDigest(request, isNotice)).toBe(BASELINE_DIGESTS[kind]);
	});

	it.each(["nodeDelegated", "nodeAgentDirect"] as const)("leaves the %s request without the layer: its chain holds a node Turn, or it is no Teammate", async (kind) => {
		const request = (await requests())[kind];
		expect(request.input.some(isNotice)).toBe(false);
		for (const phrase of NOTICE_RULE_PHRASES) expect(allText(request), phrase).not.toContain(phrase);
	});

	it.each(["node", "nimbling"] as const)("leaves the %s request word for word as it was", async (kind) => {
		const request = (await requests())[kind];
		expect(request.input.some(isNotice)).toBe(false);
		for (const phrase of NOTICE_RULE_PHRASES) expect(allText(request), phrase).not.toContain(phrase);
		expect(requestDigest(request)).toBe(BASELINE_DIGESTS[kind]);
	});

	it("keeps delegation guidance scoped to the task and leaves Graph vocabulary to Captain", () => {
		expect(NIMBLINGS_BASE_PROMPT).not.toMatch(/Graph|FlowRun|graph node/);
		expect(NIMBLINGS_TERMS_PROMPT).toContain("outside an AINode task");
		expect(NIMBLINGS_TERMS_PROMPT).toContain("even for a single task");
		expect(NIMBLINGS_TERMS_PROMPT).toContain("independence matters more than smallness");
		expect(AI_NODE_WORK_PROMPT).toContain("a Teammate does not delegate to another Teammate");
		expect(CAPTAIN_ROLE_OVERLAY).toContain('mode "background"');
	});

	it("keeps the rules out of the shared base and the Teammate identity", () => {
		const base = [NIMBLINGS_BASE_PROMPT, NIMBLINGS_GENERAL_PROMPT, NIMBLINGS_TERMS_PROMPT, AI_NODE_WORK_PROMPT, TEAMMATE_IDENTITY_PROMPT({ name: "x", definition: "y" }).text];
		for (const phrase of NOTICE_RULE_PHRASES) for (const text of base) expect(text).not.toContain(phrase);
	});

	it("states the layer as a few principles, without graph vocabulary", () => {
		expect(OUTSIDE_GRAPH_NOTICES_PROMPT.text.split("\n").length).toBeLessThanOrEqual(4);
		expect(OUTSIDE_GRAPH_NOTICES_PROMPT.text.length).toBeLessThan(900);
		expect(OUTSIDE_GRAPH_NOTICES_PROMPT.text).not.toMatch(/Graph|AINode|graph\.run/);
	});
});
