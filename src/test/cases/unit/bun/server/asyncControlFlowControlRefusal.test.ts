import { expect, it } from "vitest";

import {
	postConversationPauseRoute, postFlowRunCancelRoute, postFlowRunPauseRoute,
	postFlowRunRestartRoute, postFlowRunResumeRoute, postInputRequestAnswerRoute,
	postRecoveryCancelRoute, postRecoveryRestartRoute,
} from "../../../../../server/flowRuns/flowCommandHandlers";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { testTime } from "../../../../support/common/testTime";

const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
const body = (id: string, extra: Record<string, unknown> = {}) => ({ client_command_id: id, payload: { requested_by: requestedBy, ...extra } });

async function succeededFlow(world: AsyncKeepWorld) {
	const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end").edge("done", "start", "end").build(), "refused-control");
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "first-run", requestedBy: { actorId: "actor_captain" } });
	expect(started.status).toBe("accepted");
	await drainAppServerRuntime(world.context, started.flowRunId);
	await world.waitForCaptainIdle();
	expect(world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "succeeded" });
	return started.flowRunId;
}

async function refused(commandId: string, invoke: () => Promise<{ http_status: number; body: unknown }>, code: string) {
	const response = await invoke();
	expect(response).toMatchObject({ http_status: 200, body: { status: "failed", error: { code } } });
	expect(response.body).toMatchObject({ command_id: commandId });
}

const flowRoutes = [
	["Stop Run", postFlowRunCancelRoute],
	["Pause", postFlowRunPauseRoute],
	["Continue", postFlowRunResumeRoute],
	["Restart", postFlowRunRestartRoute],
] as const;

it.each(flowRoutes)("async control flow control refusal: %s on a succeeded Flow returns HTTP 200 failed flow_stale", async (label, route) => {
	await withAsyncKeepWorld({ tag: `refusal-${label}`, script: () => ({ text: "Read the Flow end." }) }, async (world) => {
		const flowRunId = await succeededFlow(world);
		const before = world.db.sqlite.prepare("SELECT command_id FROM commands ORDER BY command_id").all();
		await refused("refused-control", () => route(world.context, { sessionId: world.context.sessionId, flowRunId: flowRunId }, body("refused-control")), "flow_stale");
		expect(world.db.sqlite.prepare("SELECT command_id FROM commands ORDER BY command_id").all()).toEqual(before);
		expect(world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "succeeded" });
		world.assertSound();
	});
}, testTime(60_000));

const recoveryRoutes = [
	["Recovery Cancel", postRecoveryCancelRoute, "flow_stale"],
	["Recovery Restart", postRecoveryRestartRoute, "flow_stale"],
] as const;

it.each(recoveryRoutes)("async control flow control refusal: %s without an eligible recovery boundary returns a failed receipt", async (label, route, code) => {
	await withAsyncKeepWorld({ tag: `refusal-${label}`, script: () => ({ text: "Read the Flow end." }) }, async (world) => {
		const flowRunId = await succeededFlow(world);
		const node = world.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='end'").get(flowRunId) as { node_run_id: string };
		await refused("refused-recovery", () => route(world.context, { sessionId: world.context.sessionId }, body("refused-recovery", { flow_run_id: flowRunId, recovery_id: node.node_run_id })), code);
		expect(world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id='refused-recovery'").all()).toEqual([]);
		world.assertSound();
	});
}, testTime(60_000));

it("async control flow control refusal: conversation.interrupt on an idle Conversation returns a failed receipt", async () => {
	await withAsyncKeepWorld({ tag: "refusal-idle-interrupt", script: () => ({ text: "done" }) }, async (world) => {
		expect(await world.turns()).toEqual([]);
		await refused("refused-interrupt", () => postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: "conversation_captain" }, body("refused-interrupt")), "interrupt_turn_unavailable");
		expect(await world.turns()).toEqual([]);
		world.assertSound();
	});
}, testTime(60_000));

it("async control flow control refusal: answering an already answered questionnaire returns HTTP 200 failed input_request_stale", async () => {
	await withAsyncKeepWorld({ tag: "refusal-answered-questionnaire", script: (call) => call.turnRequest === 1
		? { tools: [{ tool_call_id: "questionnaire", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Proceed?") }] }
		: { text: "Answer received." },
	}, async (world) => {
		const asking = world.sendCaptain("Ask the person.");
		await waitUntil(() => Boolean(world.db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get()), "a real pending questionnaire", { timeoutMs: 15_000 });
		const request = world.db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
		const params = { sessionId: world.context.sessionId, inputRequestId: request.input_request_id };
		expect((await postInputRequestAnswerRoute(world.context, params, body("first-answer", { answer: { answers: { choice: "Yes (Recommended)" } } }))).body.status).toBe("completed");
		await asking;
		await world.waitForCaptainIdle();
		expect(world.db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(request.input_request_id)).toEqual({ status: "answered" });
		await refused("refused-answer", () => postInputRequestAnswerRoute(world.context, params, body("refused-answer", { answer: { answers: { choice: "No" } } })), "input_request_stale");
		expect(world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id='refused-answer'").all()).toEqual([]);
		world.assertSound();
	});
}, testTime(60_000));
