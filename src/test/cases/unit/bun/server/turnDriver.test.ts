import { classifyTurnOwnerSync, type SessionDbHandle } from "../../../../../storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { supportsGuide } from "../../../../../server/captain/turnDriver";
import { cancelFlowRunCommand, postConversationPauseRoute, postCaptainUserMessageRoute, postSessionStopRoute } from "../../../../../server";
import { postQueueRunNowRoute, postTurnInterruptRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import { postTurnSteerRoute } from "../../../../../server/conversations/steerCommandHandlers";
import { readCommandByClientIdSync, readCommandQueueStateSync, readSessionExecutionStateSync, readTurnInterruptSummarySync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { testTime } from "../../../../support/common/testTime";
import { withRunningNimbling, sendNimbling } from "../../../../support/fixtures/server/nimblingInteraction.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepReply, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";

afterEach(() => vi.restoreAllMocks());

// REFACTOR-ASYNC-20261113 / WP11 / plan-14 A. Product entry points create
// every Turn and questionnaire; SQL below only observes their actual provenance.
describe("turn driver product-entry matrix", () => {
	// Direct-chat control alongside QUESTION-14-A's delegated cases below.
	it("sidebar Nimbling: answering its own questionnaire drives the exact Turn", async () => {
		const origin = "sidebar";
		await withRunningNimbling(`turn-driver-question-${origin}`, origin, async (world, ignoredOwner, first, release) => {
			release();
			await world.waitForAgentsIdle();
			await world.waitForCaptainIdle();
			const question = world.db.sqlite.prepare(`SELECT request.input_request_id, turn_row.status
				FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				WHERE call.turn_id=? AND request.status='pending'`).get(first.turnId!) as { input_request_id: string; status: string };
			expect(question).toMatchObject({ status: "waiting_input" });
			const facts = turnOwnerKind(world.db, { conversationId: first.request.provenance.conversation_id!, turnId: first.turnId! });
			expect(facts)
				.toMatchObject({ actorKind: "nimbling", nodeRunId: null, spawnMode: null, namedDirect: true });
			const drain = vi.spyOn(world.context.agentRuntime!, "drainTurn");
			const drainReady = vi.spyOn(world.context.agentRuntime!, "drainReadyTurns");
			const captainCalls = world.model.requests.filter(call => call.actorId === "actor_captain").length;
			const answer = { method: "POST", path: `/sessions/${world.context.sessionId}/input-requests/${question.input_request_id}/answer`,
				body: JSON.stringify({ client_command_id: "answer-child-question", payload: {
					answer: { answers: { choice: { answers: ["Yes (Recommended)"] } } }, requested_by: { actor_id: "actor_captain" },
				} }) };
			const response = await handleAppServerHttpMutationRequest(world.context, answer);
			expect(response.statusCode).toBe(200);
			expect(JSON.parse(response.body)).toMatchObject({ status: "completed" });
			await world.waitForAgentsIdle();
			expect(world.db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question.input_request_id)).toEqual({ status: "answered" });
			expect(JSON.parse((await handleAppServerHttpMutationRequest(world.context, answer)).body)).toMatchObject({ status: "already_applied" });
			await world.waitForAgentsIdle();
			expect(drain).toHaveBeenCalledExactlyOnceWith(first.turnId);
			const childCalls = world.model.requests.filter(call => call.turnId === first.turnId);
			// Retain actual dispatch and resource facts in failure diagnostics.
			const evidence = { owner: facts, turn: world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(first.turnId!),
				drainTurn: drain.mock.calls.length, drainReady: drainReady.mock.calls.length,
				extraCaptainCalls: world.model.requests.filter(call => call.actorId === "actor_captain").length - captainCalls,
				workspace: world.db.session.project_root, database: world.db.session.db_path, workerPid: process.pid };
			expect(childCalls, `an accepted answer must resume its waiting child without another user command: ${JSON.stringify(evidence)}`).toHaveLength(2);
			await waitUntil(() => (world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(first.turnId!) as { status: string }).status === "completed", "answered child completion");
		}, { script: call => call.turnRequest === 1
			? { tools: [{ tool_call_id: "child_question", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Can this delegated child continue?") }] }
			: { text: "CHILD RECEIVED ANSWER" } });
	});
});

type MatrixRow = { name: string } & (
	| { kind: "captain" | "teammate" }
	| { kind: "node"; named: boolean }
	| { kind: "nimbling"; origin: "sidebar" | "foreground" | "background" }
	| { kind: "child"; mode: "foreground" | "background"; target: "teammate" | "nimbling" }
);
const matrixRows: MatrixRow[] = [
	{ name: "Captain", kind: "captain" }, { name: "direct Teammate", kind: "teammate" },
	{ name: "node-room Teammate", kind: "node", named: true }, { name: "anonymous node Agent", kind: "node", named: false },
	...["sidebar", "foreground", "background"].map(origin => ({ name: `Nimbling ${origin}-origin direct chat`, kind: "nimbling", origin }) as MatrixRow),
	...["foreground", "background"].flatMap(mode => ["teammate", "nimbling"].map(target => ({ name: `${mode} ${target} child`, kind: "child", mode, target }) as MatrixRow)),
];
const matrixRequester = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
const matrixComplete = (): KeepReply => ({ tools: [{ tool_call_id: "matrix_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "MATRIX DONE" } }] });
const matrixSpawn = (target: "teammate" | "nimbling", mode: "foreground" | "background"): KeepReply => ({ tools: [{
	tool_call_id: "matrix_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "MATRIX CHILD", mode,
		target: target === "teammate" ? { kind: "teammate", teammate_id: "reviewer" } : { kind: "new" } },
}] });
const turnStatus = (world: AsyncKeepWorld, turnId: string) => (world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string }).status;
const ownCalls = (world: AsyncKeepWorld, turnId: string) => world.model.requests.filter(call => call.turnId === turnId);
const operationCount = (world: AsyncKeepWorld) => (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM operations").get() as { n: number }).n;
const workCount = (world: AsyncKeepWorld) => ({ models: world.model.requests.length, operations: operationCount(world) });
const independentInterrupt = (row: MatrixRow) => row.kind !== "child" || row.mode === "background";
const targetOf = (first: KeepRequest) => ({ conversationId: first.request.provenance.conversation_id!, turnId: first.turnId! });

/** Provider holds only; all owners, Turns, FlowRuns and commands use product entry points. */
async function withMatrixRow(row: MatrixRow, reply: (call: KeepRequest) => KeepReply,
	run: (world: AsyncKeepWorld, first: KeepRequest, release: () => void) => Promise<void>) {
	let spawned = false, armed = row.kind !== "nimbling" || row.origin === "sidebar";
	await withAsyncKeepWorld({ tag: `turn-driver-matrix-${row.name.replaceAll(" ", "-")}`,
		teammates: [teammateDefinition("reviewer", "MATRIX REVIEWER")], script: call => {
			const origin = row.kind === "nimbling" && row.origin !== "sidebar" ? row.origin : row.kind === "child" ? row.mode : undefined;
			if (origin && call.actorId === "actor_captain" && !spawned) { spawned = true; return matrixSpawn(row.kind === "child" ? row.target : "nimbling", origin); }
			const target = row.kind === "captain" ? call.actorId === "actor_captain" : call.actorId !== "actor_captain";
			return armed && target ? reply(call) : { text: "MATRIX PARENT DONE" };
		} }, async world => {
		let work: Promise<unknown> | undefined, flowRunId: string | undefined, completed = false;
		let conversationId = row.kind === "teammate" ? world.teammates.get("reviewer")!.conversationId : undefined;
		if (row.kind === "nimbling") {
			if (row.origin === "sidebar") {
				const created = await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/nimblings`, body: JSON.stringify({ client_command_id: "matrix-new-nimbling", payload: {} }) });
				expect(JSON.parse(created.body).status).toBe("created");
				conversationId = JSON.parse(created.body).conversation_id;
			} else {
				await world.sendCaptain("MATRIX SETUP DELEGATION"); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				conversationId = world.model.requests.find(call => call.actorId !== "actor_captain")!.request.provenance.conversation_id!;
				armed = true;
			}
		}
		const held = world.model.holdRequest(call => row.kind === "captain" ? call.actorId === "actor_captain" : Boolean(conversationId ? call.request.provenance.conversation_id === conversationId : call.actorId !== "actor_captain"));
		try {
			if (row.kind === "captain" || row.kind === "child") work = world.sendCaptain("MATRIX ORIGINAL");
			else if (row.kind === "teammate") await world.sendTeammate("reviewer", "MATRIX ORIGINAL");
			else if (row.kind === "nimbling") await sendNimbling(world, { conversationId: conversationId! }, "MATRIX ORIGINAL");
			else if (row.kind === "node") {
				const saved = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: row.named ? [{ teammateId: "reviewer" }] : [] } }).start("start")
					.aiNode("node", { context_mode: "fresh", initial_prompt: "MATRIX ORIGINAL", ...(row.named ? { teammate_ref: { teammateId: "reviewer" } } : {}) })
					.end("end").edge("in", "start", "node").edge("out", "node", "end").build());
				const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "matrix-run", requestedBy: { actorId: "actor_captain" } });
				flowRunId = started.flowRunId!; expect(flowRunId).toBeTruthy();
				work = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			}
			const first = await held.entered;
			if (row.kind === "child" && row.mode === "background") await world.waitForCaptainIdle();
			const facts = turnOwnerKind(world.db, targetOf(first))!;
			expect(facts.actorKind).toBe(row.kind === "captain" ? "captain" : row.kind === "nimbling" || row.kind === "child" && row.target === "nimbling" ? "nimbling" : row.kind === "node" && !row.named ? "ordinary" : "teammate");
			expect(Boolean(facts.nodeRunId)).toBe(row.kind === "node");
			expect(facts.namedDirect).toBe(row.kind === "captain" || row.kind === "teammate" || row.kind === "nimbling");
			await run(world, first, held.release); completed = true;
		} finally {
			held.release();
			if (flowRunId && !["succeeded", "failed", "cancelled", "interrupted"].includes((await world.flowRun(flowRunId))!.flow_status))
				await cancelFlowRunCommand(world.context, { flowRunId: flowRunId, clientCommandId: world.ids.next("matrix-cleanup"), requestedBy: { actorId: "actor_captain" } });
			if (completed) { await work; await world.waitForAgentsIdle(); await world.waitForCaptainIdle(); }
		}
	});
}

function matrixAnswer(world: AsyncKeepWorld, inputRequestId: string, answer = "Yes (Recommended)") {
	return handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/input-requests/${inputRequestId}/answer`,
		body: JSON.stringify({ client_command_id: "matrix-answer", payload: { answer: { answers: { choice: { answers: [answer] } } }, requested_by: matrixRequester } }) });
}
function pendingQuestion(world: AsyncKeepWorld, turnId: string) {
	return world.db.sqlite.prepare(`SELECT request.input_request_id FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id WHERE call.turn_id=? AND request.status='pending'`).get(turnId) as { input_request_id: string } | undefined;
}

describe("turn driver delegated answer lifecycle guards", () => {
	for (const target of ["teammate", "nimbling"] as const) for (const guard of ["paused", "closing"] as const) {
		it(`background ${target} child: answer while ${guard} stores the result without a ModelCall`, async () => {
			await withMatrixRow({ name: `${guard} ${target}`, kind: "child", mode: "background", target },
				call => call.turnRequest === 1 ? { tools: [{ tool_call_id: "guard_question", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("GUARDED QUESTION") }] } : { text: "GUARDED ANSWER RECEIVED" },
				async (world, first, release) => {
					release(); await world.waitForAgentsIdle();
					const question = pendingQuestion(world, first.turnId!)!; expect(question).toBeTruthy();
					const control = (action: "pause" | "continue") => handleAppServerHttpMutationRequest(world.context, {
						method: "POST", path: `/sessions/${world.context.sessionId}/${action}`,
						body: JSON.stringify({ client_command_id: `answer-guard-${action}`, payload: {
							expected_control_sequence: readSessionExecutionStateSync(world.db).control_sequence, requested_by: matrixRequester,
						} }),
					});
					if (guard === "paused") expect(JSON.parse((await control("pause")).body).status).toBe("completed");
					else world.context.agentRuntime!.beginHostClose!();
					try {
						const before = world.model.requests.length;
						expect(JSON.parse((await matrixAnswer(world, question.input_request_id)).body).status).toBe("completed");
						// A short negative observation window, not a scenario deadline.
						await new Promise(resolve => setTimeout(resolve, 25));
						expect(world.db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question.input_request_id)).toEqual({ status: "answered" });
						expect(world.model.requests).toHaveLength(before);
						expect(ownCalls(world, first.turnId!)).toHaveLength(1);
						expect(JSON.parse((await matrixAnswer(world, question.input_request_id)).body).status).toBe("already_applied");
						expect(world.model.requests).toHaveLength(before);
					} finally {
						if (guard === "paused") expect(JSON.parse((await control("continue")).body).status).toBe("completed");
					}
					if (guard === "paused") {
						await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
						expect(ownCalls(world, first.turnId!)).toHaveLength(2);
						expect(turnStatus(world, first.turnId!)).toBe("completed");
					}
				});
		});
	}
});

describe("turn driver completed matrix", () => {
	it("foreground dispatched Nimbling task remains controlled by its waiting parent", async () => {
		await withMatrixRow({ name: "foreground Nimbling task guard", kind: "child", mode: "foreground", target: "nimbling" },
			() => ({ text: "GUARDED TASK DONE" }), async (world, first, release) => {
				const target = targetOf(first), owner = turnOwnerKind(world.db, target)!;
				expect(owner).toMatchObject({ spawnMode: "foreground", namedDirect: false });
				expect(turnStatus(world, owner.parentTurnId!)).toBe("waiting_agent");
				await sendNimbling(world, { conversationId: target.conversationId }, "GUARD QUEUED", "guard-queued");
				const before = workCount(world), scope = `conversation:${target.conversationId}`;
				const interrupted = await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId },
					{ client_command_id: "guard-interrupt", payload: { expected_turn_id: target.turnId, requested_by: matrixRequester } });
				const replaced = postTurnInterruptRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId },
					{ client_command_id: "guard-send-now", payload: { expected_turn_id: target.turnId, message_text: "GUARD REPLACEMENT", requested_by: matrixRequester } });
				const runNow = postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, { client_command_id: "guard-run-now", payload: {
					expected_turn_id: target.turnId, queue_scope: scope, target_command_id: readCommandByClientIdSync(world.db, "guard-queued")!.command_id,
					expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq, requested_by: matrixRequester } });
				for (const response of [interrupted, replaced, runNow]) expect(response.body).toMatchObject({ status: "failed", error: { code: "interrupt_owner_unavailable" } });
				expect(workCount(world)).toEqual(before);
				expect(readCommandByClientIdSync(world.db, "guard-queued")?.status).toBe("queued");
				expect(turnStatus(world, target.turnId)).toBe("running");
				expect(turnStatus(world, owner.parentTurnId!)).toBe("waiting_agent");
				expect(first.cancellation?.aborted).toBe(false);
				release();
			});
	});

	for (const row of matrixRows) {
		it.each(["Send now", "Run now"])(`${row.name}: %s preserves its own lane and rejects unavailable targets without work`, async action => {
			await withMatrixRow(row, () => row.kind === "node" ? matrixComplete() : { text: "MATRIX RESPONSE" }, async (world, first, release) => {
				const target = targetOf(first), before = workCount(world);
				const request = { client_command_id: "matrix-replace", payload: { expected_turn_id: target.turnId,
					...(first.request.provenance.node_run_id ? { expected_node_run_id: first.request.provenance.node_run_id } : {}), message_text: "MATRIX REPLACEMENT", requested_by: matrixRequester } };
				if (action === "Run now") {
					if (row.kind === "captain") await postCaptainUserMessageRoute(world.context, { sessionId: world.context.sessionId }, { client_command_id: "matrix-queued", payload: { message_text: "MATRIX REPLACEMENT", conversation_id: target.conversationId, requested_by: matrixRequester } }, { completion: "admitted" });
					// Exercise FlowControl's real enqueue command; the Send box itself
					// deliberately routes a working node's message to Guide instead.
					else if (row.kind === "node") expect((await world.context.executionControlService!.submitAINodeUserMessage!({ nodeRunId: first.request.provenance.node_run_id!, messageText: "MATRIX REPLACEMENT", clientCommandId: "matrix-queued", requestedBy: { actorId: "actor_captain" } })).status).toBe("retry_same");
					else await sendNimbling(world, { conversationId: target.conversationId }, "MATRIX REPLACEMENT", "matrix-queued");
				}
				const owner = turnOwnerKind(world.db, target)!;
				if (row.kind === "nimbling") {
					expect(owner.spawnMode).toBeNull();
					if (row.origin !== "sidebar") expect(owner.parentTurnId).toBeTruthy();
				}
				const scope = `conversation:${target.conversationId}`;
				const runNow = { client_command_id: "matrix-replace", payload: { expected_turn_id: target.turnId,
					...(first.request.provenance.node_run_id ? { expected_node_run_id: first.request.provenance.node_run_id } : {}), queue_scope: scope,
					target_command_id: readCommandByClientIdSync(world.db, "matrix-queued")?.command_id,
					expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq, requested_by: matrixRequester } };
				if (action === "Run now") expect(runNow.payload.target_command_id).toBeTruthy();
				const replace = () => action === "Send now" ? postTurnInterruptRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId }, request)
					: postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, runNow);
				const response = replace();
				if (!independentInterrupt(row)) {
					expect(response.body.status, JSON.stringify(response)).toBe("failed");
					expect(workCount(world)).toEqual(before); expect(turnStatus(world, target.turnId)).toBe("running");
					expect(first.cancellation?.aborted).toBe(false);
					expect(turnStatus(world, owner.parentTurnId!)).toBe("waiting_agent");
					if (action === "Run now") expect(readCommandByClientIdSync(world.db, "matrix-queued")?.status).toBe("queued");
					return;
				}
				expect(response.body.status, JSON.stringify(response)).toMatch(/^(accepted|completed)$/);
				expect(turnStatus(world, target.turnId)).toBe("interrupted");
				expect(world.model.requests).toHaveLength(before.models); // Synchronous route returns before dispatch.
				await world.context.interruptExecutionService!.waitForIdle();
				const command = readCommandByClientIdSync(world.db, "matrix-replace")!;
				const summary = readTurnInterruptSummarySync(world.db, command.command_id)!;
				expect(summary.cleanup.status).toBe("prepared");
				if (row.kind === "child" && row.target === "nimbling" && row.mode === "background") {
					expect(world.db.sqlite.prepare("SELECT parent_turn_id,conversation_id,actor_id,input_item_id FROM turns WHERE turn_id=?").get(summary.replacement_turn_id))
						.toEqual({ parent_turn_id: target.turnId, conversation_id: target.conversationId, actor_id: first.actorId, input_item_id: summary.input_item_id });
				}
				if (row.kind === "nimbling") {
					expect(turnOwnerKind(world.db, target)!.parentTurnId).toBe(owner.parentTurnId);
					expect(turnOwnerKind(world.db, { ...target, turnId: summary.replacement_turn_id })!.parentTurnId).toBe(owner.parentTurnId);
				}
				if (row.kind !== "node" && row.kind !== "captain") expect(ownCalls(world, summary.replacement_turn_id)).toHaveLength(0);
				else await waitUntil(() => ownCalls(world, summary.replacement_turn_id).length === 1, "Captain/node replacement may start before the old provider returns");
				release();
				await waitUntil(() => ownCalls(world, summary.replacement_turn_id).length === 1, "matrix replacement ModelCall");
				const replacement = ownCalls(world, summary.replacement_turn_id)[0]!;
				expect(replacement.request.provenance.conversation_id).toBe(target.conversationId);
				expect(replacement.actorId).toBe(first.actorId);
				if (row.kind === "node") {
					expect(replacement.request.provenance.node_run_id).toBe(first.request.provenance.node_run_id);
					expect(replacement.request.provenance.flow_run_id).toBe(first.request.provenance.flow_run_id);
				}
				expect(replacement.request.input.filter(item => item.text === "MATRIX REPLACEMENT")).toHaveLength(1);
				expect(replace().body.status).toMatch(/^(accepted|completed|already_applied)$/);
				expect(ownCalls(world, summary.replacement_turn_id)).toHaveLength(1);
			});
		});

		it(`${row.name}: questionnaire answer resumes the owning Turn exactly once`, async () => {
			await withMatrixRow(row, call => call.turnRequest === 1
				? { tools: [{ tool_call_id: "matrix_question", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("MATRIX QUESTION") }] }
				: row.kind === "node" ? matrixComplete() : { text: "MATRIX ANSWER RECEIVED" }, async (world, first, release) => {
				const target = targetOf(first); release();
				await waitUntil(() => Boolean(pendingQuestion(world, target.turnId)), "matrix pending questionnaire");
				const question = pendingQuestion(world, target.turnId)!;
				const response = await matrixAnswer(world, question.input_request_id);
				expect(response.statusCode).toBe(200); expect(JSON.parse(response.body).status).toBe("completed");
				await world.waitForAgentsIdle();
				// Captain's live loop polls its own questionnaire and foreground dependencies.
				// Agent-idle alone is not a completion barrier for those existing owners.
				if (row.kind !== "captain" && !(row.kind === "child" && row.mode === "foreground"))
					expect(ownCalls(world, target.turnId), JSON.stringify({ owner: turnOwnerKind(world.db, target), childStatus: turnStatus(world, target.turnId) })).toHaveLength(2);
				await waitUntil(() => turnStatus(world, target.turnId) === "completed", "matrix answered Turn completes");
				expect(ownCalls(world, target.turnId)).toHaveLength(2);
				const result = ownCalls(world, target.turnId)[1]!.request.input.filter(item => item.tool_result?.toolCallId === "matrix_question");
				expect(result).toHaveLength(1); expect(result[0]!.tool_result?.structured).toMatchObject({ kind: "user.input_response", input_request_id: question.input_request_id });
				if (row.kind === "node") expect(ownCalls(world, target.turnId)[1]!.request.provenance.node_run_id).toBe(first.request.provenance.node_run_id);
				if (row.kind === "child") {
					const parentId = turnOwnerKind(world.db, target)!.parentTurnId!;
					await world.waitForCaptainIdle();
					await waitUntil(() => turnStatus(world, parentId) === "completed", "Captain caller completes");
					expect(ownCalls(world, parentId)).toHaveLength(2);
					expect(ownCalls(world, parentId)[1]!.request.input.filter(item => item.tool_result?.toolCallId === "matrix_spawn")).toHaveLength(1);
					const captainCalls = world.model.requests.filter(call => call.actorId === "actor_captain");
					expect(captainCalls).toHaveLength(row.mode === "background" ? 3 : 2);
					if (row.mode === "background") expect(captainCalls[2]!.turnId).not.toBe(parentId);
				}
				expect(JSON.parse((await matrixAnswer(world, question.input_request_id)).body).status).toBe("already_applied");
				await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(ownCalls(world, target.turnId)).toHaveLength(2);
			});
		});

		it(`${row.name}: Guide capability, exact target and authority stay separate`, async () => {
			await withMatrixRow(row, call => row.kind === "node" && call.turnRequest > 1 ? matrixComplete() : { text: "MATRIX GUIDE RESPONSE" }, async (world, first, release) => {
				const target = targetOf(first), before = workCount(world);
				expect(world.context.supportsTurnSteer?.(target)).toBe(true);
				const agent = vi.fn(() => true), node = vi.fn(() => true), captain = vi.fn(() => false), previous = vi.fn(() => true);
				expect(supportsGuide({ kind: "agent-or-node", db: world.db, target, agentSupportsGuide: agent, nodeSupportsGuide: node })).toBe(row.kind !== "captain");
				expect(agent).toHaveBeenCalledTimes(row.kind === "captain" || row.kind === "node" ? 0 : 1);
				expect(node).toHaveBeenCalledTimes(row.kind === "node" ? 1 : 0);
				expect(supportsGuide({ kind: "agent-or-node", db: world.db, target, agentSupportsGuide: () => false, nodeSupportsGuide: () => false })).toBe(false);
				expect(supportsGuide({ kind: "captain-overlay", db: world.db, target, captainSupportsGuide: captain, previous })).toBe(row.kind !== "captain");
				expect(captain).toHaveBeenCalledTimes(row.kind === "captain" ? 1 : 0);
				expect(previous).toHaveBeenCalledTimes(row.kind === "captain" ? 0 : 1);
				const wrongConversation = target.conversationId === "conversation_captain" ? world.teammates.get("reviewer")!.conversationId : "conversation_captain";
				expect(world.context.supportsTurnSteer?.({ ...target, conversationId: wrongConversation })).toBe(false);
				expect(world.context.supportsTurnSteer?.({ ...target, turnId: "matrix_missing_turn" })).toBe(false);
				const request = { client_command_id: "matrix-guide", payload: { expected_turn_id: target.turnId, message_text: "MATRIX GUIDE", requested_by: matrixRequester } };
				for (const [conversationId, body] of [[wrongConversation, request], [target.conversationId, { ...request, payload: { ...request.payload, requested_by: { actor_id: "matrix_foreign_actor" } } }]] as const) {
					expect(postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId }, body).body.status).toBe("failed");
					expect(workCount(world)).toEqual(before);
				}
				expect(postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId }, request).body.status).toBe("accepted");
				expect(postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId }, request).body.status).toBe("accepted");
				release(); await waitUntil(() => turnStatus(world, target.turnId) === "completed", "matrix guided Turn completes");
				expect(ownCalls(world, target.turnId)).toHaveLength(2);
				expect(ownCalls(world, target.turnId)[1]!.request.input.filter(item => item.text === "MATRIX GUIDE")).toHaveLength(1);
			});
		});

		it(`${row.name}: abort follows its durable fence, including a parent's fenced foreground child`, async () => {
			await withMatrixRow(row, () => row.kind === "node" ? matrixComplete() : { text: "MATRIX LATE RESPONSE" }, async (world, first, release) => {
				const target = targetOf(first), before = workCount(world);
				const originalParent = turnOwnerKind(world.db, target)!.parentTurnId;
				const response = await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId }, {
					client_command_id: "matrix-abort", payload: { expected_turn_id: target.turnId, requested_by: matrixRequester } });
				if (independentInterrupt(row)) expect(response.body.status, JSON.stringify(response)).toBe("completed");
				else {
					expect(response.body.status, JSON.stringify(response)).toBe("failed"); expect(workCount(world)).toEqual(before);
					expect(first.cancellation?.aborted).toBe(false);
					if (row.kind === "child") {
						const parent = turnOwnerKind(world.db, target)!.parentTurnId!;
						expect(turnStatus(world, parent)).toBe("waiting_agent");
						expect((await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: "conversation_captain" }, { client_command_id: "matrix-abort-parent", payload: { expected_turn_id: parent, requested_by: matrixRequester } })).body.status).toBe("completed");
					} else expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, { client_command_id: "matrix-stop", payload: { requested_by: matrixRequester } })).body.status).toBe("applied");
				}
				if (row.kind === "nimbling") expect(turnOwnerKind(world.db, target)!.parentTurnId).toBe(originalParent);
				expect(["interrupted", "cancelled"]).toContain(turnStatus(world, target.turnId));
				expect(first.cancellation?.aborted).toBe(true); release();
				await world.waitForAgentsIdle();
				expect(ownCalls(world, target.turnId)).toHaveLength(1);
			});
		});
	}
});

describe("turn driver non-Captain foreground questionnaire continuation", () => {
	for (const parentKind of ["teammate", "nimbling"] as const) for (const childKind of ["teammate", "nimbling"] as const) {
		it(`${parentKind} parent / ${childKind} child: commits the answer to its real spawn owner`, async () => {
			let parentActorId = "";
			await withAsyncKeepWorld({ tag: `matrix-parent-${parentKind}-${childKind}`,
				teammates: [teammateDefinition("parent", "MATRIX PARENT"), teammateDefinition("reviewer", "MATRIX CHILD")], script: call => {
					if (call.actorId === parentActorId) return call.turnRequest === 1 ? matrixSpawn(childKind, "foreground") : { text: "PARENT RECEIVED CHILD" };
					return call.turnRequest === 1 ? { tools: [{ tool_call_id: "matrix_question", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("NON-CAPTAIN CHILD QUESTION") }] } : { text: "CHILD ANSWER RECEIVED" };
				} }, async world => {
				let parent = world.teammates.get("parent")!;
				if (parentKind === "nimbling") {
					const created = await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/nimblings`, body: JSON.stringify({ client_command_id: "matrix-parent-nimbling", payload: {} }) });
					expect(JSON.parse(created.body).status).toBe("created");
					parent = world.db.sqlite.prepare("SELECT owner_actor_id AS actorId,conversation_id AS conversationId FROM conversations WHERE conversation_id=?").get(JSON.parse(created.body).conversation_id) as typeof parent;
				}
				parentActorId = parent.actorId;
				const held = world.model.holdRequest(call => call.actorId !== parentActorId);
				try {
					await sendNimbling(world, parent, "MATRIX PARENT DELEGATION");
					await waitUntil(() => world.model.requests.some(call => call.actorId !== parentActorId)
						|| world.model.requests.some(call => call.actorId === parentActorId && turnStatus(world, call.turnId!) === "completed"), "child dispatch or explicit parent tool refusal");
					if (!world.model.requests.some(call => call.actorId !== parentActorId)) {
						const tool = world.db.sqlite.prepare("SELECT error_json FROM tool_invocations WHERE tool_id='tool:agent.spawn'").get() as { error_json: string };
						expect(parentKind).toBe("nimbling"); expect(JSON.parse(tool.error_json)).toEqual({ code: "agent_spawn_nimbling_parent_denied", message: "A Nimbling cannot hand work to other Agents: it does its one task itself. Do this part with your own tools, or say in your result what is left for whoever started you.", retryable: false });
						expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 0 });
						expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM input_requests").get()).toEqual({ n: 0 });
						const before = workCount(world);
						expect(JSON.parse((await matrixAnswer(world, "matrix_unreachable_question")).body).status).toBe("failed");
						expect(workCount(world)).toEqual(before);
						console.info("MATRIX non-Captain foreground questionnaire: Nimbling parent agent.spawn filtered; no child or questionnaire"); return;
					}
					const child = await held.entered, parentTurnId = world.model.requests.find(call => call.actorId === parentActorId)!.turnId!;
					expect(turnOwnerKind(world.db, targetOf(child))).toMatchObject({ actorKind: childKind, nodeRunId: null, parentTurnId, spawnMode: "foreground", namedDirect: false });
					held.release(); await world.waitForAgentsIdle();
					const question = pendingQuestion(world, child.turnId!)!; expect(question).toBeTruthy();
					expect(turnStatus(world, parentTurnId)).toBe("waiting_agent");
					const answer = await matrixAnswer(world, question.input_request_id);
					expect(answer.statusCode).toBe(200); expect(JSON.parse(answer.body).status).toBe("completed");
					await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
					expect(world.db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question.input_request_id)).toEqual({ status: "answered" });
					console.info("MATRIX non-Captain foreground questionnaire", JSON.stringify({ parentKind, childKind,
						parentStatus: turnStatus(world, parentTurnId), childStatus: turnStatus(world, child.turnId!), parentCalls: ownCalls(world, parentTurnId).length, childCalls: ownCalls(world, child.turnId!).length,
						workspace: world.db.session.project_root, database: world.db.session.db_path, workerPid: process.pid }));
					expect(ownCalls(world, child.turnId!), "answered delegated child must make its second ModelCall").toHaveLength(2);
					expect(turnStatus(world, child.turnId!)).toBe("completed");
					expect(ownCalls(world, parentTurnId), "Teammate parent must consume the one spawn result and continue").toHaveLength(2);
					expect(turnStatus(world, parentTurnId)).toBe("completed");
					const result = ownCalls(world, parentTurnId)[1]!.request.input.filter(item => item.tool_result?.toolCallId === "matrix_spawn");
					expect(result).toHaveLength(1);
					expect(result[0]!.tool_result?.structured).toMatchObject({ kind: "agent.result", text: "CHILD ANSWER RECEIVED" });
					expect(JSON.parse((await matrixAnswer(world, question.input_request_id)).body).status).toBe("already_applied");
					await world.waitForAgentsIdle();
					expect(ownCalls(world, child.turnId!)).toHaveLength(2); expect(ownCalls(world, parentTurnId)).toHaveLength(2);
				} finally { held.release(); }
			});
		});
	}
});

describe("turn driver foreground answer ancestor chain", () => {
	for (const row of [
		{ name: "direct Teammate A -> B -> Teammate C", isCaptain: false, leaf: "teammate" },
		{ name: "direct Teammate A -> B -> Nimbling C", isCaptain: false, leaf: "nimbling" },
		{ name: "Captain -> Teammate A -> Teammate B polling control", isCaptain: true, leaf: "teammate" },
	] as const) {
		it(`${row.name}: answering only the leaf completes each ancestor exactly once`, async () => {
			let parentActorIds: string[] = [];
			const levelOf = (call: KeepRequest) => {
				const index = parentActorIds.indexOf(call.actorId ?? "");
				return index < 0 ? 2 : index;
			};
			const answerText = "ANSWER_FOR_LEAF_42";
			await withAsyncKeepWorld({ tag: `answer-chain-${row.isCaptain ? "captain" : row.leaf}`,
				teammates: ["a", "b", "c"].map(id => teammateDefinition(id, `CHAIN ${id}`)),
				script: call => {
					const level = levelOf(call);
					if (call.turnRequest > 1) return { text: `CHAIN_${level}_DONE` };
					if (level === 2) return { tools: [{ tool_call_id: "chain_question", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("LEAF QUESTION") }] };
					const nextTeammate = row.isCaptain ? (level === 0 ? "a" : "b") : (level === 0 ? "b" : "c");
					const target: Record<string, string> = level === 1 && row.leaf === "nimbling" ? { kind: "new" } : { kind: "teammate", teammate_id: nextTeammate };
					return { tools: [{ tool_call_id: `chain_spawn_${level}`, tool_id: "tool:agent.spawn", arguments_json: { prompt: `CHAIN LEVEL ${level + 1}`, mode: "foreground", target } }] };
				} }, async world => {
				parentActorIds = row.isCaptain ? ["actor_captain", world.teammates.get("a")!.actorId] : [world.teammates.get("a")!.actorId, world.teammates.get("b")!.actorId];
				const held = world.model.holdRequest(call => levelOf(call) === 2);
				let captainWork: ReturnType<AsyncKeepWorld["sendCaptain"]> | undefined;
				try {
					if (row.isCaptain) captainWork = world.sendCaptain("CAPTAIN CHAIN TASK");
					else expect(JSON.parse((await world.sendTeammate("a", "DIRECT CHAIN TASK")).body).status).toBe("accepted");
					const leaf = await held.entered;
					held.release();
					await world.waitForAgentsIdle();
					const turns = [0, 1, 2].map(level => world.model.requests.find(call => levelOf(call) === level)!.turnId!);
					expect(world.model.requests).toHaveLength(3);
					expect(turns.map(turn => turnStatus(world, turn))).toEqual(["waiting_agent", "waiting_agent", "waiting_input"]);
					for (const level of [1, 2]) {
						const first = ownCalls(world, turns[level]!)[0]!;
						expect(turnOwnerKind(world.db, targetOf(first))).toMatchObject({ parentTurnId: turns[level - 1], spawnMode: "foreground", actorKind: level === 2 ? row.leaf : "teammate", nodeRunId: null });
					}
					const question = pendingQuestion(world, leaf.turnId!)!;
					expect(question).toBeTruthy();
					expect(turns.slice(0, 2).map(turn => Boolean(pendingQuestion(world, turn)))).toEqual([false, false]);
					expect(JSON.parse((await matrixAnswer(world, question.input_request_id, answerText)).body).status).toBe("completed");
					await world.waitForAgentsIdle();
					expect(ownCalls(world, turns[2]!)).toHaveLength(2);
					expect(ownCalls(world, turns[1]!)).toHaveLength(2);
					expect(turnStatus(world, turns[1]!)).toBe("completed");
					await expect.poll(() => turnStatus(world, turns[0]!), { timeout: testTime(1_000), message: "outermost ancestor must continue after its child completed" }).toBe("completed");
					await captainWork; await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
					expect(turns.map(turn => ownCalls(world, turn).length)).toEqual([2, 2, 2]);
					expect(turns.map(turn => turnStatus(world, turn))).toEqual(["completed", "completed", "completed"]);
					for (const level of [0, 1, 2]) {
						const next = ownCalls(world, turns[level]!)[1]!;
						const results = next.request.input.filter(item => item.tool_result?.toolCallId === (level === 2 ? "chain_question" : `chain_spawn_${level}`));
						expect(results).toHaveLength(1);
						if (level === 2) expect(results[0]!.tool_result?.structured).toMatchObject({ kind: "user.input_response", answer_text: JSON.stringify({ answers: { choice: { answers: [answerText] } } }) });
						else expect(results[0]!.tool_result?.structured).toMatchObject({ kind: "agent.result", text: `CHAIN_${level + 1}_DONE` });
						expect(JSON.stringify(next.request).includes(answerText)).toBe(level === 2);
					}
					const before = workCount(world);
					expect(JSON.parse((await matrixAnswer(world, question.input_request_id, answerText)).body).status).toBe("already_applied");
					await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
					expect(workCount(world)).toEqual(before);
					expect(world.model.requests).toHaveLength(6);
				} finally { held.release(); }
			});
		});
	}
});

describe("turn driver Flow ancestry qualification", () => {
	it.each([false, true])("rejects independent actions and Guide for a node delegate (after refused second hop: %s)", async secondHop => {
		let reviewerId = "";
		const delegate = (teammateId: string): KeepReply => ({ tools: [{ tool_call_id: `matrix_spawn_${teammateId}`, tool_id: "tool:agent.spawn",
			arguments_json: { prompt: "NODE CHILD", mode: "foreground", target: { kind: "teammate", teammate_id: teammateId } } }] });
		await withAsyncKeepWorld({ tag: `matrix-flow-ancestor-${secondHop}`, teammates: [teammateDefinition("reviewer", "REVIEW"), teammateDefinition("leaf", "LEAF")], script: call => {
			if (call.request.provenance.node_run_id) return call.turnRequest === 1 ? delegate(secondHop ? "reviewer" : "leaf") : matrixComplete();
			if (call.actorId === reviewerId && call.turnRequest === 1) return delegate("leaf");
			return { text: "CHILD DONE" };
		} }, async world => {
			reviewerId = world.teammates.get("reviewer")!.actorId;
			const held = world.model.holdRequest(call => secondHop
				? call.actorId === reviewerId && call.turnRequest === 2
				: call.actorId === world.teammates.get("leaf")!.actorId);
			const saved = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }, { teammateId: "leaf" }] } }).start("start")
				.aiNode("node", { context_mode: "fresh", initial_prompt: "DELEGATE TO CHILD" }).end("end").edge("in", "start", "node").edge("out", "node", "end").build());
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "matrix-ancestor-run", requestedBy: { actorId: "actor_captain" } });
			const running = world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! });
			try {
				const first = await held.entered, target = targetOf(first), before = workCount(world);
				if (secondHop) expect(first.request.input.find(item => item.tool_result?.toolCallId === "matrix_spawn_leaf")?.tool_result?.ok).toBe(false);
				expect(turnOwnerKind(world.db, target)).toMatchObject({ actorKind: "teammate", nodeRunId: null, callerFlowRunId: started.flowRunId, namedDirect: false });
				expect(world.context.supportsTurnSteer?.(target)).toBe(false);
				expect(postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId }, { client_command_id: "matrix-ancestor-guide", payload: { expected_turn_id: target.turnId, message_text: "REFUSED", requested_by: matrixRequester } }).body.status).toBe("failed");
				expect(postTurnInterruptRoute(world.context, { sessionId: world.context.sessionId, conversationId: target.conversationId }, { client_command_id: "matrix-ancestor-replace", payload: { expected_turn_id: target.turnId, message_text: "REFUSED", requested_by: matrixRequester } }).body.status).toBe("failed");
				expect(workCount(world)).toEqual(before);
			} finally {
				held.release();
				await cancelFlowRunCommand(world.context, { flowRunId: started.flowRunId!, clientCommandId: "matrix-ancestor-cleanup", requestedBy: { actorId: "actor_captain" } });
				await running;
			}
		});
	});
});

// Product-created provenance is classified by the same storage reader as the driver.
function turnOwnerKind(db: SessionDbHandle, target: { conversationId: string; turnId: string }) {
	return classifyTurnOwnerSync(db, target.turnId, target.conversationId);
}
