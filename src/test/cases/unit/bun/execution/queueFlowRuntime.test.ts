import { assertStableRunOutput } from "../../../../../execution/flowRuns/nodes/nodeArtifactView";
import * as storage from "../../../../../storage";
import { terminalizeTurnInTx } from "../../../../../storage/conversations/turnWriter";
import {
	createScratchDirectoryManager,
	createForegroundRealShellToolHandlers,
	nodeRunScratchScopeKey,
} from "../../../../../tools";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import { ensureCaptainSessionFacts, type AppServerContext } from "../../../../../server";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { resumeQueuedFlowRun } from "../../../../../server/sessions/sessionExecutionCommands";
import { createGraphWithSnapshot } from "../../../../../storage/graphs/graphSnapshotWriter";
import { reconcileCompletedAINodeQueues } from "../../../../../storage/flowRuns/aiNodeTurnWriter";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { readSessionExecutionStateSync, submitCommand, type SessionDbHandle } from "../../../../../storage";
import type { QueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import { type ModelRequest, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

class CompletionAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	private releaseGate!: () => void;
	private readonly gate = new Promise<void>((resolve) => { this.releaseGate = resolve; });
	constructor(private readonly holdFirst = true) { super(); }
	release() { this.releaseGate(); }
	override async *stream(input: Parameters<FakeProviderAdapter["stream"]>[0]): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const ordinal = this.requests.length;
		if (ordinal === 1 && this.holdFirst) await this.gate;
		if (!input.request.provenance.node_run_id) {
			yield { kind: "text_delta", text: `chat-${ordinal}` };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		yield { kind: "tool_call_completed" as const, tool_call: { tool_call_id: `complete-${ordinal}`,
			tool_id: "tool:ai_node.complete", arguments_json: { text: `complete-${ordinal}` } } };
		yield { kind: "completed" as const, response: { status: "completed" as const, stop_reason: "tool_calls" } };
	}
}
function services(db: SessionDbHandle, adapter: CompletionAdapter, suffix = "first") {
	return createAINodeExecutionServices({ db, ids: createDeterministicIdSource(`queue-${suffix}`),
		model: { provider_id: "fake", model_id: "deterministic" }, adapter });
}
async function graph(db: SessionDbHandle, withAi = true) {
	await ensureCaptainSessionFacts(db, undefined, undefined);
	const builder = createGraphFixtureBuilder().start("start");
	if (withAi) builder.aiNode("ai", { context_mode: "fresh", initial_prompt: "Complete the task.", output_guard: {
		expression: { kind: "check", checker: { kind: "regex", input: { kind: "control_handoff" }, pattern: "^complete-" } },
	} }).edge("to_ai", "start", "ai");
	builder.end("end").edge("to_end", withAi ? "ai" : "start", "end");
	const draft = builder.build();
	const ai = draft.nodes.find((node) => node.graph_node_id === "ai");
	if (ai) ai.ability_request = { id: "queue-completion", profile: "custom", tools: { toolIds: { allow: ["tool:ai_node.complete"] } } };
	createGraphWithSnapshot(db, { graph_id: "graph_queue", graph_snapshot_id: "snapshot_queue", graph_json: graphSnapshotDocument(draft) });
}
function context(db: SessionDbHandle, runtime: ReturnType<typeof services>): AppServerContext {
	return { db, sessionId: db.session.session_id, flowRunService: runtime.flowRunService, flowRuntimeService: runtime.flowRuntimeService };
}
function manage(db: SessionDbHandle, queueScope: string, action: Omit<QueueManagementRequest, "queue_scope" | "expected_snapshot_event_seq"> & Record<string, unknown>) {
	const result = submitQueueManagementCommand(db, { ...action, queue_scope: queueScope,
		expected_snapshot_event_seq: readCommandQueueStateSync(db, queueScope).snapshot_event_seq } as QueueManagementRequest);
	expect(result, JSON.stringify(result)).toMatchObject({ kind: "accepted" });
	return result;
}
function aiOwner(db: SessionDbHandle) {
	return db.sqlite.prepare("SELECT turn_id,conversation_id,node_run_id FROM turns WHERE node_run_id IS NOT NULL ORDER BY turn_ordinal DESC LIMIT 1").get() as { turn_id: string; conversation_id: string; node_run_id: string };
}
function counts(db: SessionDbHandle) {
	return Object.fromEntries(["model_calls", "tool_invocations", "guard_checks"].map((table) => [table,
		(db.sqlite.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }).total]));
}

describe("Queue management in the normalized Flow runtime", () => {
	const owned: Array<{ adapter: CompletionAdapter; run: Promise<unknown> }> = [];
	afterEach(async () => {
		const current = owned.splice(0);
		for (const entry of current) entry.adapter.release();
		await Promise.allSettled(current.map((entry) => entry.run));
	});
	it.each(["cancel", "clear", "reopen"] as const)("publishes the node result while direct chat is held, then %s leaves it unchanged", async (action) => {
		let db = await openTempSessionDb(`queue-flow-${action}`);
		await graph(db);
		const adapter = new CompletionAdapter();
		let runtime = services(db, adapter);
		const started = await runtime.flowRunService.startGraphVersionRun({ graphId: "graph_queue", graphVersionId: "snapshot_queue", clientCommandId: "run", requestedBy: { actorId: "actor_captain" } });
		const run = runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		owned.push({ adapter, run });
		await expect.poll(() => adapter.requests.length).toBe(1);
		const owner = aiOwner(db);
		const queueScope = `conversation:${owner.conversation_id}`;
		const pending = submitCommand(db, { command_type: "ainode.send_message", conversation_id: owner.conversation_id, input: { text: "More guidance" }, client_command_id: "guidance" });
		if (pending.kind !== "accepted") throw new Error(JSON.stringify(pending));
		manage(db, queueScope, { command_type: "queue.hold", client_command_id: "hold" });
		adapter.release();
		await run;
		expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(owner.turn_id)).toEqual({ status: "completed" });
		expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").get(owner.node_run_id)).toEqual({ json_body: '{"text":"complete-1"}' });
		const before = counts(db);
		manage(db, queueScope, action === "clear"
			? { command_type: "queue.clear", client_command_id: "remove" }
			: { command_type: "queue.item.cancel", client_command_id: "remove", target_command_id: pending.command.command_id });
		if (action === "reopen") {
			db = await reopenTempSessionDb(db);
			runtime = services(db, new CompletionAdapter(false), "reopened");
			await runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		} else await wakeSessionQueueRuntime(context(db, runtime), queueScope);
		expect(counts(db)).toEqual(before);
		expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").get(owner.node_run_id)).toEqual({ json_body: '{"text":"complete-1"}' });
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "succeeded" });
		expect(reconcileCompletedAINodeQueues(db, started.flowRunId)).toBe(0);
	});

	it("releases direct chat after Flow completion without replacing the published NodeResult", async () => {
		const db = await openTempSessionDb("queue-flow-release"); await graph(db);
		const adapter = new CompletionAdapter(); const runtime = services(db, adapter);
		const start = await runtime.flowRunService.startGraphVersionRun({ graphId: "graph_queue", graphVersionId: "snapshot_queue", clientCommandId: "run", requestedBy: { actorId: "actor_captain" } });
		const running = runtime.flowRuntimeService.kick({ flowRunId: start.flowRunId });
		owned.push({ adapter, run: running });
		await expect.poll(() => adapter.requests.length).toBe(1);
		const owner = aiOwner(db); const queueScope = `conversation:${owner.conversation_id}`;
		manage(db, queueScope, { command_type: "queue.hold", client_command_id: "hold" });
		const sent = submitCommand(db, { command_type: "ainode.send_message", conversation_id: owner.conversation_id, client_command_id: "direct", input: { text: "A new direct question" } });
		expect(sent.kind).toBe("accepted");
		adapter.release(); await running;
		expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").get(owner.node_run_id)).toEqual({ json_body: '{"text":"complete-1"}' });
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(start.flowRunId)).toEqual({ status: "succeeded" });
		expect(adapter.requests).toHaveLength(1);
		manage(db, queueScope, { command_type: "queue.release", client_command_id: "release" });
		await runtime.agentRuntime.drainReadyTurns();
		await runtime.agentRuntime.waitForIdle();
		expect(adapter.requests).toHaveLength(2);
		expect(adapter.requests[1]?.provenance.node_run_id).toBeUndefined();
		expect(JSON.stringify(adapter.requests[1]?.input)).toContain("A new direct question");
		expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").all(owner.node_run_id)).toEqual([{ json_body: '{"text":"complete-1"}' }]);
		expect(reconcileCompletedAINodeQueues(db, start.flowRunId)).toBe(0);
		await runtime.agentRuntime.stop();
	});

	it("holds a Graph before any Flow exists, respects Session Continue, then releases one Run", async () => {
		const db = await openTempSessionDb("queue-held-graph"); await graph(db, false);
		const runtime = services(db, new CompletionAdapter(false)); const ctx = context(db, runtime);
		manage(db, "session:flow", { command_type: "queue.hold", client_command_id: "hold" });
		const input = { graphId: "graph_queue", graphVersionId: "snapshot_queue", clientCommandId: "run", requestedBy: { actorId: "actor_captain" } };
		const pending = await runtime.flowRunService.startGraphVersionRun(input);
		expect(pending).toMatchObject({ status: "retry_same", flowRunId: "" });
		submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0 });
		submitCommand(db, { command_type: "session.continue", client_command_id: "continue", expected_control_sequence: readSessionExecutionStateSync(db).control_sequence });
		await resumeQueuedFlowRun(ctx);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM flow_runs").get()).toEqual({ total: 0 });
		manage(db, "session:flow", { command_type: "queue.item.cancel", client_command_id: "cancel", target_command_id: pending.commandId });
		expect(await runtime.flowRunService.startGraphVersionRun(input)).toMatchObject({ status: "rejected" });
		await runtime.flowRunService.startGraphVersionRun({ ...input, clientCommandId: "run-new" });
		manage(db, "session:flow", { command_type: "queue.release", client_command_id: "release" });
		await wakeSessionQueueRuntime(ctx, "session:flow");
		expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
		await wakeSessionQueueRuntime(ctx, "session:flow");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS total FROM flow_runs").get()).toEqual({ total: 1 });
	});
});

it("seals deferred AINode output and restores predecessor files when the completed queue is reconciled", async () => {
	const db = await openTempSessionDb("queue-artifact");
	await ensureCaptainSessionFacts(db, undefined, undefined);
	const scratchManager = createScratchDirectoryManager();
	const draft = createGraphFixtureBuilder()
		.start("start")
		.shellNode("source", {
			command: 'printf upstream > "$NIMBLINGS_RUN_DIR/out/source.txt"',
		})
		.aiNode("ai", {
			context_mode: "fresh",
			initial_prompt: "Complete the task.",
		})
		.end("end")
		.edge("first", "start", "source")
		.typeScriptNode("text", { code: 'return "ready";' })
		.edge("second", "source", "text")
		.edge("third", "text", "ai")
		.edge("last", "ai", "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: "graph_queue",
		graph_snapshot_id: "snapshot_queue",
		graph_json: graphSnapshotDocument(draft),
	});
	const adapter = new CompletionAdapter(false);
	const runtime = createAINodeExecutionServices({
		db,
		scratchManager,
		ids: createDeterministicIdSource("queue-artifact"),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter,
		extraHandlers: createForegroundRealShellToolHandlers({ scratchManager }),
	});
	let root = "";
	// Leave exactly the durable Turn facts that the queue recovery path consumes.
	const complete = vi
		.spyOn(storage, "completeAINodeTurn")
		.mockImplementationOnce((handle, input) => {
			const scope = scratchManager.lookupScope(
				nodeRunScratchScopeKey(input.node_run_id),
			);
			if (!scope?.runDir) throw new Error("missing run view");
			root = scope.rootDir;
			expect(readFileSync(join(scope.runDir, "in/source.txt"), "utf8")).toBe(
				"upstream",
			);
			writeFileSync(join(scope.runDir, "out/answer.txt"), "answer");
			handle.transaction((tx) =>
				terminalizeTurnInTx(tx, {
					turn_id: input.turn_id,
					status: "completed",
					terminal_at: input.terminal_at,
				}),
			);
			return {};
		});
	try {
		const started = await runtime.flowRunService.startGraphVersionRun({
			graphId: "graph_queue",
			graphVersionId: "snapshot_queue",
			clientCommandId: "queue_files",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await runtime.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		expect(complete).toHaveBeenCalledOnce();
		expect(drained.terminalStatus).toBe("succeeded");
		expect(
			db.sqlite
				.prepare(
					"SELECT a.artifact_kind FROM node_runs n JOIN node_results r USING(node_run_id) JOIN artifact_links l USING(node_result_id) JOIN artifacts a USING(artifact_id) WHERE n.graph_node_id='ai' ORDER BY a.artifact_kind",
				)
				.all(),
		).toEqual([
			{ artifact_kind: "run.output/answer.txt" },
			{ artifact_kind: "run.output/source.txt" },
		]);
		expect(root).not.toBe("");
		expect(existsSync(root)).toBe(false);
	} finally {
		complete.mockRestore();
		scratchManager.disposeAll();
		await runtime.agentRuntime.stop();
	}
});

it("rematerializes an InputNode's unchanged inbox and seals its pending outputs on answer", async () => {
	const db = await openTempSessionDb("input-artifact");
	await ensureCaptainSessionFacts(db, undefined, undefined);
	const scratchManager = createScratchDirectoryManager();
	const draft = createGraphFixtureBuilder()
		.start("start")
		.shellNode("source", {
			command:
				'mkdir "$NIMBLINGS_RUN_DIR/out/sub" && printf upstream > "$NIMBLINGS_RUN_DIR/out/sub/source.txt"',
		})
		.inputNode("ask", { prompt: "Confirm" })
		.shellNode("check", {
			command:
				'cd "$NIMBLINGS_RUN_DIR/in" && test "$(cat sub/source.txt)" = upstream && test "$(cat answer.txt)" = answer',
		})
		.end("end")
		.edge("first", "start", "source")
		.edge("second", "source", "ask")
		.edge("third", "ask", "check")
		.edge("last", "check", "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: "graph_queue",
		graph_snapshot_id: "snapshot_queue",
		graph_json: graphSnapshotDocument(draft),
	});
	const runtime = createAINodeExecutionServices({
		db,
		scratchManager,
		ids: createDeterministicIdSource("input-artifact"),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new CompletionAdapter(false),
		extraHandlers: createForegroundRealShellToolHandlers({ scratchManager }),
	});
	try {
		const { flowRunId } = await runtime.flowRunService.startGraphVersionRun({
			graphId: "graph_queue",
			graphVersionId: "snapshot_queue",
			clientCommandId: "input_files",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(
			(await runtime.flowRuntimeService.kick({ flowRunId })).result,
		).toMatchObject({ kind: "blocked", reason: "waiting_input" });
		const row = db.sqlite
			.prepare(
				"SELECT input_request_id,direct_node_run_id FROM input_requests JOIN tool_invocations ON input_request_id=tool_invocation_id",
			)
			.get() as { input_request_id: string; direct_node_run_id: string };
		const scope = scratchManager.lookupScope(
			nodeRunScratchScopeKey(row.direct_node_run_id),
		);
		if (!scope?.runDir) throw new Error("missing run view");
		expect(readFileSync(join(scope.runDir, "in/sub/source.txt"), "utf8")).toBe(
			"upstream",
		);
		writeFileSync(join(scope.runDir, "out/answer.txt"), "answer");
		await runtime.executionControlService.answerInputRequest({
			inputRequestId: row.input_request_id,
			answer: "yes",
			clientCommandId: "answer_files",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(
			(await runtime.flowRuntimeService.kick({ flowRunId })).result,
		).toMatchObject({ kind: "terminal", status: "succeeded" });
		expect(existsSync(scope.rootDir)).toBe(false);
	} finally {
		scratchManager.disposeAll();
		await runtime.agentRuntime.stop();
	}
});

it.each(["size", "mtimeMs", "ctimeMs"] as const)("refuses a changed run output %s even when the other fields match", (field) => {
	const before = { size: 10, mtimeMs: 20, ctimeMs: 30 };
	expect(() => assertStableRunOutput(before, { ...before, [field]: before[field] + 1 })).toThrow("Run output changed");
});
