import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { continueAINodeAfterTurnCommand } from "../../../../../server/conversations/aiNodeCommandHandlers";
import { flowRunInputPresentations } from "../../../../../server/flowRuns/flowRunPresentation";
import { createProductHostFlowRunScheduler } from "../../../../../server/runtime/runtimeKick";
import { describe, expect, it } from "vitest";
import { answerInputRequestCommand, createAppServerContextWithoutCaptain, createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, interruptConversationCommand, readConversationPage, readElementTree, readFlowRunSummary, submitAINodeMessageCommand, type AppServerContext, type ElementTreeNodeDTO } from "../../../../../server";
import { createBackgroundFlowRunRuntimeDrainer, type AINodeExecutionServices } from "../../../../../execution";
import { type AdapterStreamInput, type ModelRequest, type ModelStreamEvent, type ModelToolCall } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { waitUntil } from "../../../../support/common/wait";
import { createGraphWithSnapshot, readConversationRoomSync, readFlowRunBlockedRoomsSync, readWaitingReplyNodeRunsSync, readWaitingReplyNodeRunsIncludingPausedSync, type SessionDbHandle } from "../../../../../storage";
import { createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { createInMemoryTeammateRegistry } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";

type Step = { text: string } | { call: Omit<ModelToolCall, "tool_call_id"> } | { complete: string };

/** Answers each node's model calls from a script; direct chat always gets a short reply. */
class RoomAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	private readonly counts = new Map<string, number>();
	constructor(private readonly script: Record<string, Array<Step | (() => Promise<Step>)>>) {
		super({ id: "rooms" });
	}
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const node = input.request.provenance.graph_node_id;
		if (!node) {
			yield* text("Happy to chat.");
			return;
		}
		const index = this.counts.get(node) ?? 0;
		this.counts.set(node, index + 1);
		const entry = this.script[node]?.[index] ?? { complete: `done ${node}` };
		const step = typeof entry === "function" ? await entry() : entry;
		if ("text" in step) {
			yield* text(step.text);
			return;
		}
		const call: ModelToolCall = "complete" in step
			? { tool_call_id: `${node}_${index}`, tool_id: "tool:ai_node.complete", arguments_json: { text: step.complete } }
			: { tool_call_id: `${node}_${index}`, ...step.call };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", tool_calls: [call], stop_reason: "tool_calls" } };
	}
	requestsFor(node: string): ModelRequest[] {
		return this.requests.filter((request) => request.provenance.graph_node_id === node);
	}
}

async function* text(value: string): AsyncIterable<ModelStreamEvent> {
	yield { kind: "text_delta", text: value };
	yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
}

const QUESTIONNAIRE = {
	questions: [{
		id: "plan",
		header: "Plan",
		question: "Which plan should this step follow?",
		options: [
			{ label: "Current plan (Recommended)", description: "Keep the plan already in the task." },
			{ label: "Newer plan", description: "Switch to the plan discussed later." },
		],
	}],
};

/** Two sequential nodes of one Teammate: a waiting visit must keep its room. */
function siblingGraph() {
	const reviewer = { teammate_ref: { teammateId: "reviewer" } };
	return createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } })
		.start("start")
		.aiNode("left", { label: "Left planner", context_mode: "fresh", initial_prompt: "Plan the left side.", ...reviewer })
		.aiNode("right", { label: "Right planner", context_mode: "fresh", initial_prompt: "Plan the right side.", ...reviewer })
		.typeScriptNode("join", { code: `return "joined";` })
		.end("end")
		.edge("to_left", "start", "left").edge("left_right", "left", "right")
		.edge("right_join", "right", "join", { input_name: "right" })
		.edge("join_end", "join", "end")
		.build();
}

async function prepareRun(
	name: string,
	script: ConstructorParameters<typeof RoomAdapter>[0],
	withTeammate: boolean,
	draft?: ReturnType<typeof siblingGraph>,
	createContext = createAppServerContextWithoutCaptain,
) {
	const db = await openTempSessionDb(name);
	await ensureCaptainSessionFacts(db, undefined, undefined);
	const graph = draft ?? createGraphFixtureBuilder({ contract: { teammate_refs: withTeammate ? [{ teammateId: "reviewer" }] : [] } })
		.start("start")
		.aiNode("ask", {
			label: "Deploy planner", context_mode: "fresh", initial_prompt: "Plan the deployment.",
			...(withTeammate ? { teammate_ref: { teammateId: "reviewer" } } : {}),
		})
		.end("end")
		.edge("in", "start", "ask")
		.edge("out", "ask", "end")
		.build();
	createGraphWithSnapshot(db, { graph_id: "graph_rooms", graph_snapshot_id: "snapshot_rooms", graph_json: graphSnapshotDocument(graph) });
	const adapter = new RoomAdapter(script);
	let runtime!: AINodeExecutionServices;
	const ctx = createContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(name), model: { provider_id: adapter.id, model_id: "test" }, adapter,
		teammateRegistry: createInMemoryTeammateRegistry([teammateDefinition("reviewer", "Reviewer")]).registry,
		onRuntimeServices: (services) => { runtime = services; },
	});
	const started = await runtime.flowRunService.startGraphVersionRun({
		graphId: "graph_rooms", graphVersionId: "snapshot_rooms", clientCommandId: "run_rooms", requestedBy: { actorId: "actor_captain" },
	});
	return { db, ctx, runtime, adapter, flowRunId: started.flowRunId };
}

async function startRun(...args: Parameters<typeof prepareRun>) {
	const run = await prepareRun(...args);
	return { ...run, kicked: run.runtime.flowRuntimeService.kick({ flowRunId: run.flowRunId }) };
}

const flowRunStatus = (db: SessionDbHandle, flowRunId: string) =>
	(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status;
const nodeTurn = (db: SessionDbHandle, graphNodeId: string) => db.sqlite.prepare(`
	SELECT node.node_run_id, turn_row.conversation_id, turn_row.turn_id FROM node_runs node
	JOIN turns turn_row ON turn_row.node_run_id=node.node_run_id
	WHERE node.graph_node_id=? ORDER BY turn_row.turn_ordinal LIMIT 1`).get(graphNodeId) as { node_run_id: string; conversation_id: string; turn_id: string } | undefined;
const askNode = (db: SessionDbHandle) => nodeTurn(db, "ask");
/** How many stored user inputs carry this text: a message taken twice would show up twice. */
const storedInputs = (db: SessionDbHandle, text: string) => (db.sqlite.prepare(`
	SELECT COUNT(*) AS count FROM conversation_items
	WHERE item_kind='user_input' AND instr(COALESCE(text_body,'') || COALESCE(json_body,''), ?) > 0`).get(text) as { count: number }).count;
const askResult = (db: SessionDbHandle) => db.sqlite.prepare(`
	SELECT result.json_body FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id
	WHERE node.graph_node_id='ask'`).all();
const roomKind = (db: SessionDbHandle) => {
	const node = askNode(db);
	return node ? readConversationRoomSync(db, node.conversation_id).kind : undefined;
};
async function sendFromTeammatePage(ctx: AppServerContext, conversationId: string, clientId: string, message: string) {
	const response = await handleAppServerHttpMutationRequest(ctx, {
		method: "POST", path: `/sessions/${ctx.sessionId}/conversations/${conversationId}/agent-messages`,
		body: JSON.stringify({ client_command_id: clientId, payload: { message } }),
	});
	return { statusCode: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
}
async function teammateTreeNode(ctx: AppServerContext): Promise<ElementTreeNodeDTO | undefined> {
	const tree = await readElementTree(ctx, { navigationOnly: true });
	const all = (nodes: readonly ElementTreeNodeDTO[]): ElementTreeNodeDTO[] => nodes.flatMap((node) => [node, ...all(node.children ?? [])]);
	return tree.status === "ok" ? all(tree.nodes).find((node) => node.kind === "teammate") : undefined;
}
async function finish(run: Awaited<ReturnType<typeof startRun>>) {
	await run.kicked;
	await run.ctx.interruptExecutionService?.waitForIdle();
	await run.runtime.agentRuntime.stop({ timeoutMs: 5000 });
}

describe("Messages follow the room the agent is in", () => {
	for (const interrupted of [false, true]) it(`keeps the same reply wait before Pause, in the paused preview and after Continue (Interrupt=${interrupted})`, async () => {
		const entered = steerGate(), held = steerGate();
		const run = await startRun(`rooms-paused-preview-${interrupted}`, { ask: interrupted
			? [async () => { entered.release(); await held.promise; return { text: "late ignored reply" }; }]
			: [{ text: "Which environment?" }] }, true);
		try {
			if (interrupted) {
				await entered.promise;
				const node = askNode(run.db)!;
				expect(await interruptConversationCommand(run.ctx, { conversationId: node.conversation_id, expectedTurnId: node.turn_id,
					clientCommandId: "interrupt-preview", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
				held.release(); await run.ctx.interruptExecutionService?.waitForIdle();
			} else await expect.poll(() => roomKind(run.db)).toBe("waiting_reply");
			const beforePause = readWaitingReplyNodeRunsSync(run.db, run.flowRunId);
			expect(beforePause).toEqual([{ node_run_id: askNode(run.db)!.node_run_id, graph_node_id: "ask", turn_ordinal: expect.any(Number) }]);
			await run.runtime.executionControlService.pauseFlowRun({ flowRunId: run.flowRunId, clientCommandId: "pause-preview", requestedBy: { actorId: "actor_captain" } });
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("paused");
			const before = run.db.sqlite.prepare("SELECT total_changes() n").get();
			expect(readWaitingReplyNodeRunsSync(run.db, run.flowRunId)).toEqual([]);
			const preview = readWaitingReplyNodeRunsIncludingPausedSync(run.db, run.flowRunId);
			expect(preview).toEqual(beforePause);
			expect(preview).toEqual([{ node_run_id: askNode(run.db)!.node_run_id, graph_node_id: "ask", turn_ordinal: expect.any(Number) }]);
			expect(readConversationRoomSync(run.db, askNode(run.db)!.conversation_id)).toEqual({ kind: "none" });
			expect(run.db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
			await run.runtime.executionControlService.resumeFlowRun({ flowRunId: run.flowRunId, clientCommandId: "continue-preview", requestedBy: { actorId: "actor_captain" } });
			await run.runtime.flowRuntimeService.kick({ flowRunId: run.flowRunId });
			await expect.poll(() => roomKind(run.db)).toBe("waiting_reply");
			expect(readWaitingReplyNodeRunsSync(run.db, run.flowRunId)).toEqual(preview);
			expect(readWaitingReplyNodeRunsIncludingPausedSync(run.db, run.flowRunId)).toEqual(preview);
		} finally { held.release(); await finish(run); }
	});

	it.each(["AINode reply", "Teammate reply", "Continue", "questionnaire answer", "questionnaire replacement"] as const)(
		"resumes the waiting AINode while its parallel sibling is still running (%s)", async (action) => {
		const hasQuestionnaire = action === "questionnaire answer" || action === "questionnaire replacement";
		const teammateRefs = action === "Teammate reply" ? [{ teammateId: "reviewer" }] : [];
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: teammateRefs } })
			.start("start")
			.typeScriptNode("fork", { code: 'return JSON.stringify({ask: "", busy: ""});' })
			.aiNode("ask", {
				context_mode: "fresh", initial_prompt: "Ask for confirmation.",
				...(teammateRefs[0] ? { teammate_ref: teammateRefs[0] } : {}),
			})
			.aiNode("busy", { context_mode: "fresh", initial_prompt: "Work independently." })
			.typeScriptNode("join", { code: 'return "joined";' }).end("end")
			.edge("start_fork", "start", "fork")
			.edge("fork_ask", "fork", "ask").edge("fork_busy", "fork", "busy")
			.edge("ask_join", "ask", "join", { input_name: "ask" })
			.edge("busy_join", "busy", "join", { input_name: "busy" })
			.edge("join_end", "join", "end").build();
		const held = steerGate();
		const run = await prepareRun("rooms-parallel", {
			ask: [hasQuestionnaire
				? { call: { tool_id: "tool:user.input_request", arguments_json: QUESTIONNAIRE } }
				: { text: "Continue?" }, { complete: "Continued." }],
			busy: [async () => { await held.promise; return { complete: "Done." }; }],
		}, teammateRefs.length > 0, graph, input => createProviderBackedCaptainGraphGeneratorAppServerContext({
			...input, graphGeneratorModel: input.model, liveProviderCalls: false,
		}));
		const baseFlowRuntimeService = run.ctx.flowRuntimeService;
		if (!baseFlowRuntimeService) throw new Error("Missing the FlowRun scheduler");
		const drainer = createBackgroundFlowRunRuntimeDrainer({ db: run.db, flowRuntimeService: baseFlowRuntimeService });
		run.ctx.wakeFlowRuntime = drainer.wake;
		run.ctx.flowRuntimeService = createProductHostFlowRunScheduler({ context: run.ctx, baseFlowRuntimeService, drainer });
		drainer.start();
		try {
			await waitUntil(() => roomKind(run.db) === (hasQuestionnaire ? "questionnaire" : "waiting_reply"), "the AINode to wait for input");
			await waitUntil(() => run.adapter.requestsFor("busy").length === 1, "the parallel sibling to start");
			const node = askNode(run.db);
			if (!node) throw new Error("Missing the asking AINode");
			const message = "Use the revised plan for this step.";
			const command = { nodeRunId: node.node_run_id, clientCommandId: "resume_node", requestedBy: { actorId: "actor_captain" } };
			switch (action) {
				case "AINode reply": {
					const receipt = await submitAINodeMessageCommand(run.ctx, { ...command, messageText: message });
					expect(["accepted", "completed"]).toContain(receipt.status);
					break;
				}
				case "Teammate reply":
					expect(await sendFromTeammatePage(run.ctx, node.conversation_id, command.clientCommandId, message)).toMatchObject({ statusCode: 200, body: { status: "node_reply" } });
					break;
				case "Continue":
					expect(await continueAINodeAfterTurnCommand(run.ctx, { ...command, handoffText: message })).toMatchObject({ status: "accepted" });
					break;
				case "questionnaire answer": {
					const [question] = await flowRunInputPresentations(run.ctx, run.flowRunId);
					if (!question) throw new Error("Missing the AINode questionnaire");
					expect(await answerInputRequestCommand(run.ctx, { ...command, inputRequestId: question.input_request_id, answer: message })).toMatchObject({ status: "completed" });
					break;
				}
				case "questionnaire replacement":
					expect(await submitAINodeMessageCommand(run.ctx, { ...command, messageText: message })).toMatchObject({ status: "accepted", command_type: "turn.interrupt_and_run" });
					await run.ctx.interruptExecutionService?.waitForIdle();
					expect(run.db.sqlite.prepare("SELECT status FROM input_requests").all()).toEqual([{ status: "cancelled" }]);
					break;
			}
			if (!hasQuestionnaire) expect(storedInputs(run.db, message)).toBe(1);
			await expect.poll(() => run.adapter.requestsFor("ask").length, {
				message: "the waiting AINode must start its next request before the sibling finishes",
			}).toBe(2);
			const reply = run.adapter.requestsFor("ask")[1]!;
			expect(reply.provenance.node_run_id).toBe(node.node_run_id);
			if (action === "questionnaire answer") expect(reply.provenance.turn_id).toBe(node.turn_id);
			else expect(reply.provenance.turn_id).not.toBe(node.turn_id);
			expect(JSON.stringify(reply.input)).toContain(message);
			held.release();
			await waitUntil(() => flowRunStatus(run.db, run.flowRunId) === "succeeded", "the FlowRun to succeed");
			expect(run.adapter.requestsFor("ask")).toHaveLength(2);
		} finally {
			held.release();
			await run.ctx.interruptExecutionService?.waitForIdle();
			await drainer.stop();
			await run.ctx.captainInteractionService?.waitForIdle?.();
			await run.runtime.agentRuntime.stop();
		}
	});

	it("a plain-text reply leaves the node waiting, the Flow says so, and a reply from the Teammate page continues the node", async () => {
		const run = await startRun("rooms-reply", { ask: [{ text: "Staging or production?" }, { complete: "Deploy to staging." }] }, true);
		try {
			await expect.poll(() => roomKind(run.db), { message: "the node waits for the user" }).toBe("waiting_reply");
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("waiting_input");
			const node = askNode(run.db);
			if (!node) throw new Error("Missing the asking node");
			expect(readFlowRunBlockedRoomsSync(run.db, run.flowRunId)).toEqual([
				expect.objectContaining({ kind: "waiting_reply", graph_node_id: "ask", node_run_id: node.node_run_id }),
			]);
			// The Captain page and the FlowRun list the waiting node; the Teammate shows its room.
			const blocked = {
				teammate_id: "reviewer",
				node_label: "Deploy planner", teammate_name: "Teammate reviewer", conversation_id: node.conversation_id,
				reason: "waiting_reply", preview: "Staging or production?", graph_node_id: "ask",
			};
			const captainPage = await readConversationPage(run.ctx, "conversation_captain");
			expect(captainPage?.status === "ok" ? captainPage.blocked_ai_nodes : undefined).toEqual([expect.objectContaining(blocked)]);
			expect(captainPage?.status === "ok" ? captainPage.pending_input_requests : undefined).toEqual([]);
			const summary = await readFlowRunSummary(run.ctx, run.flowRunId);
			expect(summary?.presentation.blocked_ai_nodes).toEqual([expect.objectContaining(blocked)]);
			const page = await readConversationPage(run.ctx, node.conversation_id);
			expect(page?.status === "ok" ? page.room : undefined).toMatchObject({ node_label: "Deploy planner", state: "waiting_reply", node_run_id: node.node_run_id });
			expect(await teammateTreeNode(run.ctx)).toMatchObject({ status: "waiting_input", room: { node_label: "Deploy planner", state: "waiting_reply" } });
			const reply = await sendFromTeammatePage(run.ctx, node.conversation_id, "reply_staging", "Staging, please.");
			expect(reply).toMatchObject({ statusCode: 200, body: { status: "node_reply" } });
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId), { message: "the reply continues the node" }).toBe("succeeded");
			expect(askResult(run.db)).toEqual([{ json_body: '{"text":"Deploy to staging."}' }]);
			const followUp = run.adapter.requestsFor("ask")[1];
			expect(followUp?.provenance.node_run_id).toBe(node.node_run_id);
			expect(JSON.stringify(followUp?.input)).toContain("Staging, please.");
			// Out of the room, the same page is direct chat with the Teammate.
			expect(readConversationRoomSync(run.db, node.conversation_id).kind).toBe("none");
			expect((await teammateTreeNode(run.ctx))?.room).toBeUndefined();
			const chat = await sendFromTeammatePage(run.ctx, node.conversation_id, "chat_after", "Thanks!");
			expect(chat.statusCode).toBe(200);
			expect(["accepted", "queued"]).toContain(chat.body.status);
			await expect.poll(() => run.adapter.requests.filter((request) => !request.provenance.graph_node_id).length).toBe(1);
		} finally {
			await finish(run);
		}
	});

	it("a message from the AINode page while the node works is a Guide its next request carries, even when it was about to complete", async () => {
		const entered = steerGate();
		const held = steerGate();
		const run = await startRun("rooms-guide", {
			ask: [
				async () => {
					entered.release();
					await held.promise;
					return { complete: "Plan A." };
				},
				{ complete: "Plan B, as guided." },
			],
		}, false);
		try {
			await entered.promise;
			expect(roomKind(run.db)).toBe("working");
			const node = askNode(run.db);
			if (!node) throw new Error("Missing the working node");
			const guided = await submitAINodeMessageCommand(run.ctx, {
				nodeRunId: node.node_run_id, messageText: "Use plan B.", clientCommandId: "guide_b", requestedBy: { actorId: "actor_captain" },
			});
			expect(guided).toMatchObject({ status: "accepted", command_type: "turn.steer" });
			held.release();
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("succeeded");
			// The completion that raced the Guide is not final; the next request carries the Guide.
			expect(askResult(run.db)).toEqual([{ json_body: '{"text":"Plan B, as guided."}' }]);
			const requests = run.adapter.requestsFor("ask");
			expect(requests).toHaveLength(2);
			expect(requests[1]?.provenance.turn_id).toBe(requests[0]?.provenance.turn_id);
			expect(JSON.stringify(requests[1]?.input)).toContain("Use plan B.");
		} finally {
			held.release();
			await finish(run);
		}
	});

	it("a message while the node waits on its questionnaire cancels it and continues the node, from either page", async () => {
		for (const page of ["teammate", "ainode"] as const) {
			const run = await startRun(`rooms-questionnaire-${page}`, {
				ask: [{ call: { tool_id: "tool:user.input_request", arguments_json: QUESTIONNAIRE } }, { complete: "Followed the newer plan." }],
			}, true);
			try {
				await expect.poll(() => roomKind(run.db), { message: "the questionnaire waits" }).toBe("questionnaire");
				await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("waiting_input");
				const node = askNode(run.db);
				if (!node) throw new Error("Missing the asking node");
				// The Captain page lists the waiting node, not a question card; its own page offers the questionnaire.
				const captainPage = await readConversationPage(run.ctx, "conversation_captain");
				expect(captainPage?.status === "ok" ? captainPage.blocked_ai_nodes : undefined).toEqual([expect.objectContaining({
					node_label: "Deploy planner", reason: "questionnaire", preview: expect.stringContaining("Which plan should this step follow?"),
				})]);
				expect(captainPage?.status === "ok" ? captainPage.pending_input_requests : undefined).toEqual([]);
				const agentPage = await readConversationPage(run.ctx, node.conversation_id);
				expect(agentPage?.status === "ok" ? agentPage.pending_input_requests : undefined).toEqual([expect.objectContaining({ questions: QUESTIONNAIRE.questions })]);
				expect(agentPage?.status === "ok" ? agentPage.room?.state : undefined).toBe("questionnaire");
				const message = "Skip that, use the newer plan.";
				if (page === "teammate") {
					expect(await sendFromTeammatePage(run.ctx, node.conversation_id, "send_now", message)).toMatchObject({ statusCode: 200, body: { status: "sent_now" } });
				} else {
					expect(await submitAINodeMessageCommand(run.ctx, {
						nodeRunId: node.node_run_id, messageText: message, clientCommandId: "send_now", requestedBy: { actorId: "actor_captain" },
					})).toMatchObject({ status: "accepted", command_type: "turn.interrupt_and_run" });
				}
				await run.ctx.interruptExecutionService?.waitForIdle();
				await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("succeeded");
				expect(run.db.sqlite.prepare("SELECT status FROM input_requests").all()).toEqual([{ status: "cancelled" }]);
				expect(askResult(run.db)).toEqual([{ json_body: '{"text":"Followed the newer plan."}' }]);
				const followUp = run.adapter.requestsFor("ask")[1];
				expect(followUp?.provenance.node_run_id).toBe(node.node_run_id);
				expect(JSON.stringify(followUp?.input)).toContain(message);
			} finally {
				await finish(run);
			}
		}
	});

	it("a node waiting after its plain-text reply keeps its Teammate: a sibling node of that Teammate waits, and the reply continues the first node", async () => {
		const run = await startRun("rooms-siblings", {
			left: [{ text: "Which deployment?" }, { complete: "Left: staging." }],
			right: [{ complete: "Right planned." }],
		}, true, siblingGraph());
		try {
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId), { message: "only the waiting node is left" }).toBe("waiting_input");
			const left = nodeTurn(run.db, "left");
			if (!left) throw new Error("Missing the waiting node");
			expect(run.adapter.requestsFor("right")).toHaveLength(0);
			expect(readConversationRoomSync(run.db, left.conversation_id)).toMatchObject({ kind: "waiting_reply", node_run_id: left.node_run_id });
			expect(readFlowRunBlockedRoomsSync(run.db, run.flowRunId)).toEqual([expect.objectContaining({ graph_node_id: "left" })]);
			const reply = await sendFromTeammatePage(run.ctx, left.conversation_id, "reply_left", "Deploy to staging.");
			expect(reply).toMatchObject({ statusCode: 200, body: { status: "node_reply" } });
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId), { message: "the reply finishes left, then right runs" }).toBe("succeeded");
			const followUp = run.adapter.requestsFor("left")[1];
			expect(followUp?.provenance.node_run_id).toBe(left.node_run_id);
			expect(JSON.stringify(followUp?.input)).toContain("Deploy to staging.");
			expect(run.adapter.requestsFor("right")).toHaveLength(1);
			expect(run.adapter.requests.filter((request) => !request.provenance.graph_node_id)).toHaveLength(0);
		} finally {
			await finish(run);
		}
	});

	it("a node that ends in plain text after Continue keeps its room behind the direct chat held while it was paused", async () => {
		const entered = steerGate();
		const held = steerGate();
		const run = await startRun("rooms-paused-chat", {
			ask: [
				async () => {
					entered.release();
					await held.promise;
					return { call: { tool_id: "tool:flow.variables.list", arguments_json: {} } };
				},
				{ text: "Staging or production?" },
				{ complete: "Deploy to staging." },
			],
		}, true);
		const runners: Array<Promise<unknown>> = [];
		try {
			await entered.promise;
			const node = askNode(run.db);
			if (!node) throw new Error("Missing the working node");
			await run.runtime.executionControlService.pauseFlowRun({ flowRunId: run.flowRunId,
				clientCommandId: "pause_ask", requestedBy: { actorId: "actor_captain" } });
			held.release();
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId), { message: "Flow Pause leaves the room for direct chat" }).toBe("paused");
			expect(roomKind(run.db)).toBe("none");
			const chat = await sendFromTeammatePage(run.ctx, node.conversation_id, "chat_while_paused", "Quick question while paused.");
			expect(["accepted", "queued"]).toContain(chat.body.status);
			await expect.poll(() => run.adapter.requests.filter((request) => !request.provenance.graph_node_id).length).toBe(1);
			await run.runtime.agentRuntime.waitForIdle();
			await run.runtime.executionControlService.resumeFlowRun({ flowRunId: run.flowRunId, clientCommandId: "continue_ask", requestedBy: { actorId: "actor_captain" } });
			runners.push(run.runtime.flowRuntimeService.kick({ flowRunId: run.flowRunId }));
			await expect.poll(() => roomKind(run.db), { message: "the resumed node ends in plain text and waits" }).toBe("waiting_reply");
			// The direct chat Turn is newer than the waiting node Turn; the node still holds the room.
			expect(run.db.sqlite.prepare("SELECT node_run_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal DESC LIMIT 1").get(node.conversation_id))
				.toEqual({ node_run_id: null });
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("waiting_input");
			const reply = await sendFromTeammatePage(run.ctx, node.conversation_id, "reply_after_continue", "Staging, please.");
			expect(reply).toMatchObject({ statusCode: 200, body: { status: "node_reply" } });
			await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("succeeded");
			expect(askResult(run.db)).toEqual([{ json_body: '{"text":"Deploy to staging."}' }]);
			expect(JSON.stringify(run.adapter.requestsFor("ask").at(-1)?.input)).toContain("Staging, please.");
		} finally {
			held.release();
			await Promise.allSettled(runners);
			await finish(run);
		}
	});

	it("a retried request keeps the route it first took after the room changed, and is taken once", async () => {
		// Guide while working, retried after the node completed.
		{
			const entered = steerGate();
			const held = steerGate();
			const run = await startRun("rooms-retry-guide", {
				ask: [async () => { entered.release(); await held.promise; return { complete: "Plan A." }; }, { complete: "Plan B, as guided." }],
			}, true);
			try {
				await entered.promise;
				const node = askNode(run.db);
				if (!node) throw new Error("Missing the working node");
				const first = await sendFromTeammatePage(run.ctx, node.conversation_id, "same_guide", "Use plan B.");
				expect(first).toMatchObject({ statusCode: 200, body: { status: "guided" } });
				held.release();
				await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("succeeded");
				expect(roomKind(run.db)).toBe("none");
				expect(await sendFromTeammatePage(run.ctx, node.conversation_id, "same_guide", "Use plan B."))
					.toMatchObject({ statusCode: 200, body: { status: "guided", command_id: first.body.command_id } });
				expect(await sendFromTeammatePage(run.ctx, node.conversation_id, "same_guide", "Use plan C."))
					.toMatchObject({ statusCode: 409, body: { code: "idempotency_conflict" } });
				await run.runtime.agentRuntime.waitForIdle();
				expect(run.adapter.requests.filter((request) => !request.provenance.graph_node_id)).toHaveLength(0);
				expect(storedInputs(run.db, "Use plan B.")).toBe(1);
			} finally {
				held.release();
				await finish(run);
			}
		}
		// Send now on a questionnaire, retried once the replacement Turn works and again after the node completed.
		{
			const resumed = steerGate();
			const held = steerGate();
			const run = await startRun("rooms-retry-send-now", {
				ask: [
					{ call: { tool_id: "tool:user.input_request", arguments_json: QUESTIONNAIRE } },
					async () => { resumed.release(); await held.promise; return { complete: "Followed the newer plan." }; },
				],
			}, true);
			try {
				await expect.poll(() => roomKind(run.db)).toBe("questionnaire");
				const node = askNode(run.db);
				if (!node) throw new Error("Missing the asking node");
				const first = await sendFromTeammatePage(run.ctx, node.conversation_id, "same_send_now", "Use the newer plan.");
				expect(first).toMatchObject({ statusCode: 200, body: { status: "sent_now" } });
				await resumed.promise;
				expect(roomKind(run.db)).toBe("working");
				expect(await sendFromTeammatePage(run.ctx, node.conversation_id, "same_send_now", "Use the newer plan."))
					.toMatchObject({ statusCode: 200, body: { status: "sent_now", command_id: first.body.command_id } });
				held.release();
				await run.ctx.interruptExecutionService?.waitForIdle();
				await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("succeeded");
				expect(await sendFromTeammatePage(run.ctx, node.conversation_id, "same_send_now", "Use the newer plan."))
					.toMatchObject({ statusCode: 200, body: { status: "sent_now", command_id: first.body.command_id } });
				await run.runtime.agentRuntime.waitForIdle();
				expect(run.adapter.requests.filter((request) => !request.provenance.graph_node_id)).toHaveLength(0);
				expect(storedInputs(run.db, "Use the newer plan.")).toBe(1);
			} finally {
				held.release();
				await finish(run);
			}
		}
		// A reply to a waiting node, retried after the node completed.
		{
			const run = await startRun("rooms-retry-reply", { ask: [{ text: "Staging or production?" }, { complete: "Deploy to staging." }] }, true);
			try {
				await expect.poll(() => roomKind(run.db)).toBe("waiting_reply");
				const node = askNode(run.db);
				if (!node) throw new Error("Missing the asking node");
				expect(await sendFromTeammatePage(run.ctx, node.conversation_id, "same_reply", "Staging, please."))
					.toMatchObject({ statusCode: 200, body: { status: "node_reply" } });
				await expect.poll(() => flowRunStatus(run.db, run.flowRunId)).toBe("succeeded");
				expect(await sendFromTeammatePage(run.ctx, node.conversation_id, "same_reply", "Staging, please."))
					.toMatchObject({ statusCode: 200, body: { status: "node_reply" } });
				await run.runtime.agentRuntime.waitForIdle();
				expect(run.adapter.requests.filter((request) => !request.provenance.graph_node_id)).toHaveLength(0);
				expect(run.adapter.requestsFor("ask")).toHaveLength(2);
				expect(storedInputs(run.db, "Staging, please.")).toBe(1);
			} finally {
				await finish(run);
			}
		}
	});
});
