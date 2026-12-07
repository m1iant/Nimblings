import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { postQueueRunNowRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import * as nodeExecution from "../../../../../execution/flowRuns/nodes/aiNodeExecution";
import { readCommandQueueStateSync, readTurnInterruptSummarySync, submitCommand } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { waitUntil } from "../../../../support/common/wait";
import { keepPidAlive, withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

// waitUntil owns and scales this timeout once.
const until = (read: () => boolean | Promise<boolean>, why: string) => waitUntil(read, why, { timeoutMs: 5000, intervalMs: 10 });
const task = "NEW USER DIRECTION";
const complete = { tools: [{ tool_call_id: "done", tool_id: "tool:ai_node.complete", arguments_json: { text: "DONE" } }] };
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
function deferred() {
	let release!: () => void;
	const promise = new Promise<void>(resolve => { release = resolve; });
	return { promise, release };
}
function graph(parallel: boolean) {
	const builder = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }, ...(parallel ? [{ teammateId: "other" }] : [])] } })
		.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "ORIGINAL TASK FRAME", teammate_ref: { teammateId: "reviewer" } });
	if (!parallel) return builder.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
	return builder.typeScriptNode("fork", { code: "return JSON.stringify({ a: 'go', b: 'go' });" })
		.aiNode("sibling", { context_mode: "fresh", initial_prompt: "OTHER BRANCH", teammate_ref: { teammateId: "other" } })
		.typeScriptNode("join", { code: "return 'joined';" }).end("end")
		.edge("s", "start", "fork").edge("a", "fork", "worker").edge("b", "fork", "sibling")
		.edge("aj", "worker", "join", { input_name: "a" }).edge("bj", "sibling", "join", { input_name: "b" }).edge("e", "join", "end").build();
}
async function start(world: AsyncKeepWorld, parallel = false) {
	const saved = await world.saveGraph(graph(parallel));
	const run = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	if (!run.flowRunId) throw new Error(JSON.stringify(run));
	const flowRunId = run.flowRunId;
	return { flowRunId: flowRunId, running: world.context.flowRuntimeService!.kick({ flowRunId: flowRunId }) };
}
async function stop(world: AsyncKeepWorld, run: Awaited<ReturnType<typeof start>>) {
	const state = (await world.flowRun(run.flowRunId))?.flow_status;
	if (state && !["succeeded", "failed", "cancelled", "interrupted"].includes(state)) await cancelFlowRunCommand(world.context, {
		flowRunId: run.flowRunId, clientCommandId: world.ids.next("cleanup"), requestedBy: { actorId: "actor_captain" },
	});
	await run.running;
}

describe("node Run now waits for physical cleanup without spinning", () => {
	for (const mode of ["alone", "parallel", "retry", "active-kick"] as const) {
		it(`${mode}: parks the replacement, wakes an active kick after prepared, and reaches the real adapter`, async () => {
			let commandId: string | undefined;
			let prematureExecutions = 0;
			const execute = nodeExecution.executeAINode;
			// Test-side step insurance: old code must fail instead of starving every
			// timeout in this worker. Only an actual repeated blocked execution trips it.
			const insurance = vi.spyOn(nodeExecution, "executeAINode").mockImplementation(async (input, node) => {
				if (commandId && node.graph_node_id === "worker") {
					const cleanup = readTurnInterruptSummarySync(input.db, commandId)?.cleanup.status;
					if (cleanup && !["prepared", "not_required"].includes(cleanup)) {
						if (++prematureExecutions > 30) {
							await tick();
							throw new Error("Run now repeatedly dispatched a cleanup-blocked replacement (test step insurance)");
						}
					}
				}
				return execute(input, node);
			});
			try {
				await withAsyncKeepWorld({ tag: `node-run-now-${mode}`, shell: "foreground",
					teammates: [teammateDefinition("reviewer", "Reviewer"), teammateDefinition("other", "Other")],
					script: call => call.request.provenance?.graph_node_id === "worker" && !JSON.stringify(call.request.input).includes(task)
						? { tools: [{ tool_call_id: "working", tool_id: "tool:shell.exec", arguments_json: { command: "echo $$ > run-now.pid.tmp && mv run-now.pid.tmp run-now.pid; while :; do sleep 0.02; done" } }] }
						: complete,
				}, async world => {
					const cleanupGate = deferred(), cleanupEntered = deferred();
					const service = world.context.toolInvocationService!;
					const settle = service.waitForInvocationsToSettle!.bind(service);
					let failCleanup = mode === "retry";
					service.waitForInvocationsToSettle = async input => {
						cleanupEntered.release();
						await cleanupGate.promise;
						if (failCleanup) throw new Error("test-owned cleanup failure");
						return settle(input);
					};
					const sibling = world.model.holdRequest(call => call.request.provenance?.graph_node_id === "sibling");
					const replacement = world.model.holdRequest(call => call.request.provenance?.graph_node_id === "worker" && JSON.stringify(call.request.input).includes(task));
					const parallel = mode === "parallel" || mode === "active-kick";
					const run = await start(world, parallel);
					let kickSettled = false;
					void run.running.then(() => { kickSettled = true; });
					try {
						const pidFile = join(world.db.session.project_root, "run-now.pid");
						await until(() => existsSync(pidFile), "the real foreground shell starts");
						const pid = Number(readFileSync(pidFile, "utf8"));
						expect(keepPidAlive(pid)).toBe(true);
						if (parallel) await sibling.entered;
						const old = world.model.requests.find(call => call.request.provenance?.graph_node_id === "worker")!;
						const conversationId = old.request.provenance!.conversation_id!, nodeRunId = old.request.provenance!.node_run_id!;
						const scope = `conversation:${conversationId}`;
						const queued = submitCommand(world.db, { command_type: "ainode.send_message", client_command_id: "followup", conversation_id: conversationId, input: { text: task }, now: world.now() });
						if (queued.kind !== "accepted") throw new Error(JSON.stringify(queued));
						// There is already a kick owning this Flow when cleanup later dispatches.
						const activeKick = world.context.flowRuntimeService!.kick({ flowRunId: run.flowRunId });
						const response = postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, {
							client_command_id: "run-now", payload: { queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
								target_command_id: queued.command.command_id, expected_turn_id: old.turnId!, expected_node_run_id: nodeRunId, requested_by: { actor_id: "actor_captain" } },
						});
						const body = response.body as { command_id: string };
						commandId = body.command_id;
						expect(response.http_status).toBe(200);
						await cleanupEntered.promise;
						await tick();
						expect(prematureExecutions, "cleanup-blocked nodes must stay out of the startable frontier").toBe(0);
						expect(readTurnInterruptSummarySync(world.db, commandId)?.cleanup.status).toBe("pending");
						expect((await world.flowRun(run.flowRunId))?.flow_status).toBe("running");
						expect(world.model.requests.some(call => call.turnId !== old.turnId && call.request.provenance?.graph_node_id === "worker")).toBe(false);
						if (mode === "parallel") {
							sibling.release();
							await until(async () => Boolean((await world.flowRun(run.flowRunId))?.node_results.some(node => node.graph_node_id === "sibling")), "the sibling progresses during pending cleanup");
							expect((await world.flowRun(run.flowRunId))?.flow_status).toBe("running");
						}
						if (mode === "active-kick") expect(kickSettled).toBe(false);
						cleanupGate.release();
						if (mode === "retry") {
							await until(() => readTurnInterruptSummarySync(world.db, commandId!)?.cleanup.status === "retry_required", "cleanup failure stays retryable");
							await tick();
							expect(prematureExecutions).toBe(0);
							expect((await world.flowRun(run.flowRunId))?.flow_status).toBe("running");
							expect(world.model.requests.filter(call => call.request.provenance?.graph_node_id === "worker")).toHaveLength(1);
							failCleanup = false;
							world.context.interruptExecutionService!.retryCleanup(commandId);
						}
						await until(() => world.model.requests.some(call => call.turnId !== old.turnId && call.request.provenance?.graph_node_id === "worker"), "prepared cleanup dispatches a real replacement request");
						const next = await replacement.entered;
						expect(readTurnInterruptSummarySync(world.db, commandId)?.cleanup.status).toBe("prepared");
						await until(() => !keepPidAlive(pid), "the captured foreground shell physically exits");
						expect(next.request.provenance).toMatchObject({ node_run_id: nodeRunId, conversation_id: conversationId });
						expect(JSON.stringify(next.request.input)).toContain(task);
						if (mode === "active-kick") expect(kickSettled).toBe(false);
						sibling.release();
						replacement.release();
						await activeKick;
						await until(async () => (await world.flowRun(run.flowRunId))?.flow_status === "succeeded", "the replacement completes the original Flow");
					} finally {
						cleanupGate.release(); sibling.release(); replacement.release();
						await stop(world, run);
					}
				});
			} finally { insurance.mockRestore(); }
		});
	}

	it("an execution returning without durable progress yields to timers before being retried", async () => {
		let emptyReturns = 0, timerFired = false, timerSeenOnRetry = false;
		const execute = nodeExecution.executeAINode;
		const stub = vi.spyOn(nodeExecution, "executeAINode").mockImplementation(async (input, node) => {
			if (node.graph_node_id === "worker" && emptyReturns++ === 0) {
				setTimeout(() => { timerFired = true; }, 0);
				return;
			}
			timerSeenOnRetry = timerFired;
			return execute(input, node);
		});
		try {
			await withAsyncKeepWorld({ tag: "empty-node-yield", teammates: [teammateDefinition("reviewer", "Reviewer")], script: () => complete }, async world => {
				const run = await start(world);
				try {
					await run.running;
					expect((await world.flowRun(run.flowRunId))?.flow_status).toBe("succeeded");
					expect(timerSeenOnRetry).toBe(true);
				} finally { await stop(world, run); }
			});
		} finally { stub.mockRestore(); }
	});
});
