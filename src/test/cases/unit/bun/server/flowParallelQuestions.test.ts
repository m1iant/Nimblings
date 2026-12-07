import { questionnaireArgs, questionnaireText } from "../../../../support/fixtures/questionnaire.support";
import { describe, expect, it } from "vitest";
import { answerInputRequestCommand, createAppServerContextWithoutCaptain, ensureCaptainSessionFacts, readFlowRunPage } from "../../../../../server";
import { resumeRecoveredCaptainAndAgentWork } from "../../../../../server/bootstrap/start";
import { flowRunInputPresentations } from "../../../../../server/flowRuns/flowRunPresentation";
import { createAINodeExecutionServices, createBackgroundFlowRunRuntimeDrainer, type AINodeExecutionServices } from "../../../../../execution";
import { type AdapterStreamInput, type ModelRequest, type ModelStreamEvent, type ModelToolCall } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createGraphWithSnapshot, prepareSessionRuntimeStartup, readCurrentRuntimeEpochSync, recoverSessionStartup, type SessionDbHandle } from "../../../../../storage";
import { createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { createInMemoryTeammateRegistry } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

/** Each asking AINode asks once, then completes; the others complete at once. */
class AskingAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	private readonly calls = new Map<string, number>();
	constructor(
		private readonly askers: ReadonlySet<string> = new Set(["left", "right"]),
		private readonly beforeAsk: () => Promise<void> = async () => undefined,
	) {
		super({ id: "parallel-questions" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const node = input.request.provenance.graph_node_id ?? "unknown";
		const turn = input.request.provenance.turn_id ?? "unknown";
		const ordinal = (this.calls.get(turn) ?? 0) + 1;
		this.calls.set(turn, ordinal);
		if (ordinal === 1 && this.askers.has(node)) await this.beforeAsk();
		const call: ModelToolCall = ordinal === 1 && this.askers.has(node)
			? { tool_call_id: `ask_${node}`, tool_id: "tool:user.input_request", arguments_json: questionnaireArgs(`Option A or B for ${node}?`) }
			: { tool_call_id: `done_${node}`, tool_id: "tool:ai_node.complete", arguments_json: { text: `decided ${node}` } };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", tool_calls: [call], stop_reason: "tool_calls" } };
	}
}

function contextFor(db: SessionDbHandle, adapter: AskingAdapter, label: string) {
	if (!readCurrentRuntimeEpochSync(db)) prepareSessionRuntimeStartup(db);
	let runtime!: AINodeExecutionServices;
	const ctx = createAppServerContextWithoutCaptain({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(label), model: { provider_id: adapter.id, model_id: "test" }, adapter,
		teammateRegistry: createInMemoryTeammateRegistry([teammateDefinition("reviewer", "Reviewer")]).registry,
		onRuntimeServices: (services) => { runtime = services; },
	});
	return { ctx, runtime: () => runtime };
}

const pendingCount = (db: SessionDbHandle) =>
	(db.sqlite.prepare("SELECT COUNT(*) AS count FROM input_requests WHERE status='pending'").get() as { count: number }).count;

describe("Questions asked by parallel AINodes", () => {
	it("lists each waiting AINode with its node and Conversation, keeps them after a restart and resumes the one answered", async () => {
		let db = await openTempSessionDb("flow-parallel-questions");
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: 'return JSON.stringify({left: "", right: ""});' })
			.edge("start_fork", "start", "fork")
			.aiNode("left", { label: "Left reviewer", context_mode: "fresh", initial_prompt: "Ask which option to use." })
			.aiNode("right", { label: "Right reviewer", context_mode: "fresh", initial_prompt: "Ask which option to use." })
			.typeScriptNode("join", { code: `return String(ctx.inputs.left?.text ?? "") + " / " + String(ctx.inputs.right?.text ?? "");` })
			.end("end")
			.edge("to_left", "fork", "left").edge("to_right", "fork", "right")
			.edge("left_join", "left", "join", { input_name: "left" })
			.edge("right_join", "right", "join", { input_name: "right" })
			.edge("join_end", "join", "end")
			.build();
		createGraphWithSnapshot(db, { graph_id: "graph_questions", graph_snapshot_id: "snapshot_questions", graph_json: graphSnapshotDocument(graph) });
		const adapter = new AskingAdapter();
		const first = contextFor(db, adapter, "questions-first");
		const started = await first.runtime().flowRunService.startGraphVersionRun({
			graphId: "graph_questions", graphVersionId: "snapshot_questions", clientCommandId: "run_questions", requestedBy: { actorId: "actor_captain" },
		});
		const running = first.runtime().flowRuntimeService.kick({ flowRunId: started.flowRunId });
		await expect.poll(() => pendingCount(db), { message: "both branches wait for an answer" }).toBe(2);
		const expectAskers = async (ctx: typeof first.ctx) => {
			const questions = (await flowRunInputPresentations(ctx, started.flowRunId)).filter((input) => input.status === "pending");
			expect(questions.map((input) => [input.asked_by.kind, input.asked_by.node_label, input.question]).sort()).toEqual([
				["ai_node", "Left reviewer", questionnaireText("Option A or B for left?")],
				["ai_node", "Right reviewer", questionnaireText("Option A or B for right?")],
			]);
			for (const input of questions) {
				const conversation = db.sqlite.prepare("SELECT turn_row.conversation_id FROM turns turn_row WHERE turn_row.node_run_id=?").get(input.node_run_id) as { conversation_id: string };
				expect(input.asked_by).toMatchObject({ conversation_id: conversation.conversation_id, flow_run_id: started.flowRunId, graph_id: "graph_questions", graph_version_id: "snapshot_questions" });
			}
			return questions;
		};
		await expectAskers(first.ctx);
		await first.runtime().agentRuntime.stop();
		await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 200))]);

		// A restart reopens the same database: both questions are still waiting.
		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db);
		const recovery = recoverSessionStartup({ db });
		const second = contextFor(db, adapter, "questions-second");
		await resumeRecoveredCaptainAndAgentWork(second.ctx, recovery);
		const questions = await expectAskers(second.ctx);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "paused" });
		expect(recovery.flowRunIds).toEqual([]);
		expect(await second.runtime().executionControlService.resumeFlowRun({ flowRunId: started.flowRunId,
			clientCommandId: "continue_questions", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
		const left = questions.find((input) => input.graph_node_id === "left");
		if (!left) throw new Error("Missing the left question");
		// Answering one question resumes that branch even though the other still waits.
		await answerInputRequestCommand(second.ctx, { inputRequestId: left.input_request_id, answer: "Use A", clientCommandId: "answer_left", requestedBy: { actorId: "actor_captain" } });
		await expect.poll(() => (db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id='left' ORDER BY attempt DESC LIMIT 1").get() as { status: string }).status, { message: "the answered branch finishes" }).toBe("succeeded");
		// The other branch keeps waiting for its own answer, and the Flow says so.
		expect(pendingCount(db)).toBe(1);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "waiting_input" });
		expect((await flowRunInputPresentations(second.ctx, started.flowRunId)).filter((input) => input.status === "pending").map((input) => input.asked_by.node_label)).toEqual(["Right reviewer"]);
		// The canvas and Progress learn from one projection which node waits for the user (the yellow glow).
		const page = await readFlowRunPage(second.ctx, started.flowRunId);
		expect(page?.graph.nodes.filter((node) => node.runtime?.needs_user_input).map((node) => node.graph_node_id)).toEqual(["right"]);
		expect(page?.presentation?.visits.filter((visit) => visit.needs_user_input).map((visit) => visit.graph_node_id)).toEqual(["right"]);
		const right = questions.find((input) => input.graph_node_id === "right");
		if (!right) throw new Error("Missing the right question");
		await answerInputRequestCommand(second.ctx, { inputRequestId: right.input_request_id, answer: "Use B", clientCommandId: "answer_right", requestedBy: { actorId: "actor_captain" } });
		await expect.poll(() => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string }).status, { message: "the Flow finishes once both answered" }).toBe("succeeded");
		expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id='join'").get()).toEqual({ status: "succeeded" });
		await second.runtime().agentRuntime.stop();
	});

	it("keeps running the other branch's next nodes while one AINode waits for its answer", async () => {
		const db = await openTempSessionDb("flow-parallel-question-branch");
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: 'return JSON.stringify({left: "", after: ""});' })
			.edge("start_fork", "start", "fork")
			.aiNode("left", { label: "Asking branch", context_mode: "fresh", initial_prompt: "Ask which option to use." })
			.aiNode("quick", { label: "Quick branch", context_mode: "fresh", initial_prompt: "Finish." })
			.aiNode("after", { label: "After quick", context_mode: "fresh", initial_prompt: "Finish." })
			.typeScriptNode("join", { code: `return "joined";` })
			.end("end")
			.edge("to_left", "fork", "left").edge("to_quick", "fork", "quick").edge("quick_after", "quick", "after")
			.edge("left_join", "left", "join", { input_name: "left" })
			.edge("after_join", "after", "join", { input_name: "after" })
			.edge("join_end", "join", "end")
			.build();
		createGraphWithSnapshot(db, { graph_id: "graph_branch", graph_snapshot_id: "snapshot_branch", graph_json: graphSnapshotDocument(graph) });
		const status = (node: string) => (db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id=? ORDER BY attempt DESC LIMIT 1").get(node) as { status: string } | undefined)?.status;
		// The question arrives only after the other branch's first node finished.
		const quickFinished = async () => {
			while (status("quick") !== "succeeded") await new Promise((resolve) => setTimeout(resolve, 5));
		};
		const { ctx, runtime } = contextFor(db, new AskingAdapter(new Set(["left"]), quickFinished), "questions-branch");
		const started = await runtime().flowRunService.startGraphVersionRun({
			graphId: "graph_branch", graphVersionId: "snapshot_branch", clientCommandId: "run_branch", requestedBy: { actorId: "actor_captain" },
		});
		await runtime().flowRuntimeService.kick({ flowRunId: started.flowRunId });
		await expect.poll(() => status("after"), { message: "the other branch's next node ran" }).toBe("succeeded");
		expect([status("left"), status("join"), pendingCount(db)]).toEqual(["waiting_input", undefined, 1]);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "waiting_input" });
		const [question] = (await flowRunInputPresentations(ctx, started.flowRunId)).filter((input) => input.status === "pending");
		if (!question) throw new Error("Missing the pending question");
		await answerInputRequestCommand(ctx, { inputRequestId: question.input_request_id, answer: "Use A", clientCommandId: "answer_branch", requestedBy: { actorId: "actor_captain" } });
		await expect.poll(() => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string }).status).toBe("succeeded");
		await runtime().agentRuntime.stop();
	});

	it("does not start a Teammate's second node while its first node waits for an answer", async () => {
		const db = await openTempSessionDb("flow-same-teammate-question");
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
			.aiNode("left", { label: "Asking review", context_mode: "fresh", initial_prompt: "Ask.", teammate_ref: { teammateId: "reviewer" } })
			.aiNode("right", { label: "Second review", context_mode: "fresh", initial_prompt: "Finish.", teammate_ref: { teammateId: "reviewer" } })
			.typeScriptNode("join", { code: `return "joined";` })
			.end("end")
			.edge("to_left", "start", "left").edge("left_right", "left", "right")
			.edge("right_join", "right", "join", { input_name: "right" })
			.edge("join_end", "join", "end")
			.build();
		createGraphWithSnapshot(db, { graph_id: "graph_same", graph_snapshot_id: "snapshot_same", graph_json: graphSnapshotDocument(graph) });
		const { ctx, runtime } = contextFor(db, new AskingAdapter(new Set(["left"])), "questions-same");
		const started = await runtime().flowRunService.startGraphVersionRun({ graphId: "graph_same", graphVersionId: "snapshot_same", clientCommandId: "run_same", requestedBy: { actorId: "actor_captain" } });
		// The Teammate answers one Turn at a time; the waiting Turn is resumed only by
		// the scheduler, so the second node is not queued behind it inside the frontier.
		expect((await runtime().flowRuntimeService.kick({ flowRunId: started.flowRunId })).result).toMatchObject({ kind: "blocked", reason: "waiting_input" });
		expect(db.sqlite.prepare("SELECT graph_node_id, status FROM node_runs WHERE graph_node_id IN ('left','right')").all()).toEqual([{ graph_node_id: "left", status: "waiting_input" }]);
		const [question] = (await flowRunInputPresentations(ctx, started.flowRunId)).filter((input) => input.status === "pending");
		if (!question) throw new Error("Missing the pending question");
		await answerInputRequestCommand(ctx, { inputRequestId: question.input_request_id, answer: "A", clientCommandId: "answer_same", requestedBy: { actorId: "actor_captain" } });
		await expect.poll(() => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string }).status).toBe("succeeded");
		expect(db.sqlite.prepare(`SELECT node.graph_node_id FROM turns turn_row JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			ORDER BY turn_row.turn_ordinal`).all()).toEqual([{ graph_node_id: "left" }, { graph_node_id: "right" }]);
		await runtime().agentRuntime.stop();
	});
});

describe("A waiting Flow after a restart", () => {
	it("stores an answer submitted while reopened and paused, then uses it once after Continue", async () => {
		let db = await openTempSessionDb("flow-question-answer-before-continue");
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("left", { context_mode: "fresh", initial_prompt: "Ask which option to use." })
			.end("end").edge("ask", "start", "left").edge("done", "left", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph_answer_paused", graph_snapshot_id: "snapshot_answer_paused", graph_json: graphSnapshotDocument(graph) });
		const adapter = new AskingAdapter(new Set(["left"]));
		const first = contextFor(db, adapter, "answer-paused-first");
		const started = await first.runtime().flowRunService.startGraphVersionRun({
			graphId: "graph_answer_paused", graphVersionId: "snapshot_answer_paused", clientCommandId: "run_answer_paused", requestedBy: { actorId: "actor_captain" },
		});
		try {
			await first.runtime().flowRuntimeService.kick({ flowRunId: started.flowRunId });
			expect(pendingCount(db)).toBe(1);
			expect(adapter.requests).toHaveLength(1);
		} finally {
			await first.runtime().agentRuntime.stop();
		}

		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db);
		const recovery = recoverSessionStartup({ db });
		const second = contextFor(db, adapter, "answer-paused-second");
		try {
			await resumeRecoveredCaptainAndAgentWork(second.ctx, recovery);
			const [question] = (await flowRunInputPresentations(second.ctx, started.flowRunId)).filter(input => input.status === "pending");
			if (!question) throw new Error("Missing the reopened question");
			const turnId = adapter.requests[0]!.provenance.turn_id!;
			const expectPaused = () => {
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "paused" });
				expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE node_run_id=?").get(question.node_run_id)).toEqual({ status: "paused" });
				expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "paused" });
				expect(adapter.requests).toHaveLength(1);
			};
			expect(recovery.flowRunIds).toEqual([]);
			expectPaused();
			const answer = { answers: { choice: { answers: ["Yes (Recommended)"] } } };
			const input = { inputRequestId: question.input_request_id, answer, clientCommandId: "answer_before_continue", requestedBy: { actorId: "actor_captain" } };
			expect(await answerInputRequestCommand(second.ctx, input)).toMatchObject({ status: "completed" });
			expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question.input_request_id)).toEqual({ status: "answered" });
			const stored = db.sqlite.prepare("SELECT answer_json FROM commands WHERE client_command_id=?").get(input.clientCommandId) as { answer_json: string };
			expect(JSON.parse(stored.answer_json)).toEqual(answer);
			expectPaused();
			// A delivery retry cannot give a paused Flow scheduling authority.
			expect(await answerInputRequestCommand(second.ctx, input)).toMatchObject({ status: "already_applied" });
			expectPaused();

			expect(await second.runtime().executionControlService.resumeFlowRun({
				flowRunId: started.flowRunId, clientCommandId: "continue_answer_paused", requestedBy: { actorId: "actor_captain" },
			})).toMatchObject({ status: "completed" });
			await second.runtime().flowRuntimeService.kick({ flowRunId: started.flowRunId });
			await second.runtime().flowRuntimeService.kick({ flowRunId: started.flowRunId });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "succeeded" });
			expect(adapter.requests).toHaveLength(2);
			expect(adapter.requests[1]!.provenance.turn_id).toBe(turnId);
			const answers = adapter.requests[1]!.input.filter(item => item.tool_result?.toolCallId === "ask_left");
			expect(answers).toHaveLength(1);
			expect(answers[0]!.tool_result?.structured).toMatchObject({ kind: "user.input_response", input_request_id: question.input_request_id, answer_text: JSON.stringify(answer) });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM commands WHERE command_type='input.answer' AND target_input_request_id=?").get(question.input_request_id)).toEqual({ total: 1 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM events WHERE event_type='input_request.answered' AND subject_id=?").get(question.input_request_id)).toEqual({ total: 1 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM events WHERE event_type='turn.continued' AND subject_id=?").get(turnId)).toEqual({ total: 1 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM node_runs WHERE flow_run_id=? AND graph_node_id='left'").get(started.flowRunId)).toEqual({ total: 1 });
		} finally {
			await second.runtime().agentRuntime.stop();
		}
	});

	it("waits for Continue, then starts another branch's next node without the question being answered", async () => {
		let db = await openTempSessionDb("flow-question-restart-branch");
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: 'return JSON.stringify({left: "", after: ""});' })
			.edge("start_fork", "start", "fork")
			.aiNode("left", { label: "Asking branch", context_mode: "fresh", initial_prompt: "Ask which option to use." })
			.aiNode("quick", { label: "Quick branch", context_mode: "fresh", initial_prompt: "Finish." })
			.aiNode("after", { label: "After quick", context_mode: "fresh", initial_prompt: "Finish." })
			.typeScriptNode("join", { code: `return "joined";` })
			.end("end")
			.edge("to_left", "fork", "left").edge("to_quick", "fork", "quick").edge("quick_after", "quick", "after")
			.edge("left_join", "left", "join", { input_name: "left" })
			.edge("after_join", "after", "join", { input_name: "after" })
			.edge("join_end", "join", "end")
			.build();
		createGraphWithSnapshot(db, { graph_id: "graph_restart", graph_snapshot_id: "snapshot_restart", graph_json: graphSnapshotDocument(graph) });
		const status = (node: string) => (db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id=? ORDER BY attempt DESC LIMIT 1").get(node) as { status: string } | undefined)?.status;
		// Branches run side by side: the quick branch finishes only once the question is pending, so
		// the crash below comes while one branch waits and the other is about to go on.
		const questionPending = async () => {
			while (pendingCount(db) !== 1) await new Promise((resolve) => setTimeout(resolve, 5));
		};
		const services = (handle: SessionDbHandle, label: string, beforeFlowRunExecutionStart?: () => Promise<void>) => {
			if (!readCurrentRuntimeEpochSync(handle)) prepareSessionRuntimeStartup(handle);
			const adapter = new (class extends AskingAdapter {
				async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
					if (input.request.provenance.graph_node_id === "quick") await questionPending();
					yield* super.stream(input);
				}
			})(new Set(["left"]));
			return createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db: handle, ids: createDeterministicIdSource(label), model: { provider_id: adapter.id, model_id: "test" }, adapter,
				...(beforeFlowRunExecutionStart ? { beforeFlowExecutionStart: beforeFlowRunExecutionStart } : {}) });
		};
		// The process stops right before the quick branch's next node is created.
		const crashed = new Promise<void>((resolve) => {
			const first = services(db, "restart-first", async () => {
				if (status("quick") === "succeeded" && pendingCount(db) === 1) {
					resolve();
					await new Promise(() => undefined);
				}
			});
			void first.flowRunService.startGraphVersionRun({ graphId: "graph_restart", graphVersionId: "snapshot_restart", clientCommandId: "run_restart", requestedBy: { actorId: "actor_captain" } })
				.then((started) => first.flowRuntimeService.kick({ flowRunId: started.flowRunId }));
		});
		await crashed;
		expect(status("after")).toBeUndefined();
		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db);
		const recovery = recoverSessionStartup({ db });
		const flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
		expect(db.sqlite.prepare("SELECT status FROM flow_runs").get()).toEqual({ status: "paused" });
		expect(recovery.flowRunIds).toEqual([]);
		const second = services(db, "restart-second");
		const drainer = createBackgroundFlowRunRuntimeDrainer({ db, flowRuntimeService: second.flowRuntimeService, pollIntervalMs: 5, progressIntervalMs: 1 });
		drainer.start();
		try {
			expect(status("after")).toBeUndefined();
			expect(await second.executionControlService.resumeFlowRun({ flowRunId: flowRunId,
				clientCommandId: "continue_independent_branch", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			drainer.wake(flowRunId);
			await expect.poll(() => status("after"), { message: "the independent branch runs after the restart" }).toBe("succeeded");
			expect([status("left"), pendingCount(db)]).toEqual(["waiting_input", 1]);
			await expect.poll(() => (db.sqlite.prepare("SELECT status FROM flow_runs").get() as { status: string }).status).toBe("waiting_input");
		} finally {
			await drainer.stop();
			await second.agentRuntime.stop();
		}
	});
});

describe("Same-Teammate frontier", () => {
    const repairGraph = () => createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
        .aiNode("p", { label: "Producer", context_mode: "fresh", initial_prompt: "Say ship or draft.", teammate_ref: { teammateId: "reviewer" } })
        .aiNode("b", { label: "Guarded", context_mode: "fresh", initial_prompt: "Use it.", input_guard: { expression: { kind: "check", checker: { kind: "enum", input: { kind: "data_input", source_node_id: "p" }, values: ["ship"] } } } })
        .aiNode("a", { label: "Same Teammate", context_mode: "fresh", initial_prompt: "Use it.", teammate_ref: { teammateId: "reviewer" } })
        .typeScriptNode("join", { code: 'return ctx.handoffText ?? "";' }).end("end")
        .edge("to_p", "start", "p").edge("p_b", "p", "b", {input_name: "p"})
        .edge("b_a", "b", "a").edge("a_join", "a", "join").edge("join_end", "join", "end").build();
	// Same-Teammate siblings are not a legal parallel Graph. These cases check serial Guard/answer order;
	// teammate-conversation-input-order.test.ts covers contention with a gated, running Teammate Turn.
	/** P answers "draft", then (its repair) optionally asks once, then "ship"; A optionally asks first; B finishes at once. */
	const repairServices = async (label: string, repairAsks: boolean, aAsks = false) => {
		const db = await openTempSessionDb(label);
		await ensureCaptainSessionFacts(db, undefined, undefined);
		createGraphWithSnapshot(db, { graph_id: "graph_repair", graph_snapshot_id: "snapshot_repair", graph_json: graphSnapshotDocument(repairGraph()) });
		const calls = new Map<string, number>();
		const adapter = new (class extends FakeProviderAdapter {
			async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
				const node = input.request.provenance.graph_node_id ?? "unknown";
				const count = (calls.get(node) ?? 0) + 1;
				calls.set(node, count);
				const call: ModelToolCall = (node === "p" && count === 2 && repairAsks) || (node === "a" && count === 1 && aAsks)
					? { tool_call_id: `ask_${node}`, tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Ship it?") }
					: { tool_call_id: `done_${node}_${count}`, tool_id: "tool:ai_node.complete", arguments_json: { text: node === "p" ? (count === 1 ? "draft" : "ship") : `${node}-done` } };
				yield { kind: "tool_call_completed", tool_call: call };
				yield { kind: "completed", response: { status: "completed", tool_calls: [call], stop_reason: "tool_calls" } };
			}
		})({ id: label });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource(label), model: { provider_id: adapter.id, model_id: "test" }, adapter,
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) });
		const started = await services.flowRunService.startGraphVersionRun({ graphId: "graph_repair", graphVersionId: "snapshot_repair", clientCommandId: `run_${label}`, requestedBy: { actorId: "actor_captain" } });
		const kick = () => Promise.race([
			services.flowRuntimeService.kick({ flowRunId: started.flowRunId }),
			new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), testTime(3000))),
		]);
		const teammateTurns = () => db.sqlite.prepare(`SELECT node.graph_node_id FROM turns turn_row JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			WHERE turn_row.execution_teammate_id='reviewer' ORDER BY turn_row.turn_ordinal`).all();
		const joined = () => db.sqlite.prepare("SELECT text_body FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id WHERE node.graph_node_id='join'").get();
		return { db, services, started, kick, teammateTurns: teammateTurns, joined };
	};

	it("repairs the upstream result before starting the next node of that Teammate", async () => {
		const { services, kick, teammateTurns: teammateTurns, joined } = await repairServices("same-teammate-repair", false);
		try {
			expect(await kick()).toMatchObject({ result: { kind: "terminal", status: "succeeded" } });
			// The compiler and scheduler preserve this order without a cross-branch dependency.
			expect(teammateTurns()).toEqual([{ graph_node_id: "p" }, { graph_node_id: "p" }, { graph_node_id: "a" }]);
			expect(joined()).toEqual({ text_body: "a-done" });
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("answers the next Teammate node after the earlier Guard repair has finished", async () => {
		const { db, services, started, kick, teammateTurns: teammateTurns, joined } = await repairServices("same-teammate-answer-first", false, true);
		try {
			// P repairs first; the later visit of the same Teammate waits for the user.
			expect(await kick()).toMatchObject({ result: { kind: "blocked", reason: "waiting_input" } });
			expect(teammateTurns()).toEqual([{ graph_node_id: "p" }, { graph_node_id: "p" }, { graph_node_id: "a" }]);
			expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id='p' ORDER BY attempt").all()).toEqual([{ status: "succeeded" }, { status: "succeeded" }]);
			const pending = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
			await services.executionControlService.answerInputRequest({ inputRequestId: pending.input_request_id, answer: "Yes", clientCommandId: "answer_first", requestedBy: { actorId: "actor_captain" } });
			expect(await kick()).toMatchObject({ result: { kind: "terminal", status: "succeeded" } });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "succeeded" });
			expect(joined()).toEqual({ text_body: "a-done" });
		} finally {
			await services.agentRuntime.stop();
		}
	});

	it("keeps the next Teammate node unadmitted while its predecessor repair waits for an answer", async () => {
		const { db, services, started, kick, teammateTurns: teammateTurns, joined } = await repairServices("same-teammate-repair-asks", true);
		try {
			expect(await kick()).toMatchObject({ result: { kind: "blocked", reason: "waiting_input" } });
			// A is not admitted until the repaired predecessor and its consumer finish.
			expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id='a'").all()).toEqual([]);
			expect(teammateTurns()).toEqual([{ graph_node_id: "p" }, { graph_node_id: "p" }]);
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "waiting_input" });
			const pending = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
			await services.executionControlService.answerInputRequest({ inputRequestId: pending.input_request_id, answer: "Yes", clientCommandId: "answer_repair", requestedBy: { actorId: "actor_captain" } });
			expect(await kick()).toMatchObject({ result: { kind: "terminal", status: "succeeded" } });
			expect(teammateTurns()).toEqual([{ graph_node_id: "p" }, { graph_node_id: "p" }, { graph_node_id: "a" }]);
			expect(joined()).toEqual({ text_body: "a-done" });
		} finally {
			await services.agentRuntime.stop();
		}
	});
});

describe("InputNode fixed question with an upstream execution result", () => {
	it("keeps the fixed question, ignores upstream text and publishes the answer", async () => {
		const db = await openTempSessionDb("flow-fixed-input-node");
		await ensureCaptainSessionFacts(db, undefined, undefined);
		// The upstream result is available at the boundary, but the question is fixed.
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("report", { code: 'return "Review points: tighten the summary.";' })
			.inputNode("ask", { prompt: "Please read the report and decide." })
			.end("end")
			.edge("start_report", "start", "report")
			.edge("report_ask", "report", "ask", { input_name: "report" })
			.edge("ask_end", "ask", "end")
			.build();
		createGraphWithSnapshot(db, { graph_id: "graph_fixed", graph_snapshot_id: "snapshot_fixed", graph_json: graphSnapshotDocument(graph) });
		const { ctx, runtime } = contextFor(db, new AskingAdapter(new Set()), "questions-fixed");
		const started = await runtime().flowRunService.startGraphVersionRun({ graphId: "graph_fixed", graphVersionId: "snapshot_fixed", clientCommandId: "run_fixed", requestedBy: { actorId: "actor_captain" } });
		await runtime().flowRuntimeService.kick({ flowRunId: started.flowRunId });
		const [question] = (await flowRunInputPresentations(ctx, started.flowRunId)).filter((input) => input.status === "pending");
		expect(question).toMatchObject({ question: "Please read the report and decide.", asked_by: { kind: "input_node", node_label: "Input" } });
		await answerInputRequestCommand(ctx, { inputRequestId: question!.input_request_id, answer: "Approve", clientCommandId: "answer_fixed", requestedBy: { actorId: "actor_captain" } });
		await expect.poll(() => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string }).status).toBe("succeeded");
		await runtime().agentRuntime.stop();
	});
});
