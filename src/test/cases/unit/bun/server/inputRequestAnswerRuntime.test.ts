import { afterEach, describe, expect, it, vi } from "vitest";
import {
	INPUT_REQUEST_ANSWER_MAX_BYTES,
	INPUT_REQUEST_ANSWER_MAX_DEPTH,
	parseInputRequestAnswerDraft,
} from "../../../../../core";

import {
	type AppServerContext,
	answerInputRequestCommand,
	postInputRequestAnswerRoute,
} from "../../../../../server";
import type { SessionDbHandle } from "../../../../../storage";
import { prepareInputRequestAnswer, submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	buildInputDraftGraph,
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("server input request answers", () => {
	it.each([false, true])("keeps an AINode questionnaire on the existing Flow path (Teammate=%s)", async (named) => {
		await withAsyncKeepWorld({
			tag: `node-question-answer-${named}`,
			teammates: [teammateDefinition("reviewer", "Review the answer.")],
			script: call => call.turnRequest === 1
				? { tools: [{ tool_call_id: "node_question", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Keep this question inside its AINode.") }] }
				: { tools: [{ tool_call_id: "node_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "Node answered." } }] },
		}, async world => {
			const graph = createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } }).start("start")
				.aiNode("ask", { context_mode: "fresh", initial_prompt: "Ask once, then complete after the answer.", ...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) })
				.end("end").edge("in", "start", "ask").edge("out", "ask", "end").build();
			const saved = await world.saveGraph(graph);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			if (!started.flowRunId) throw new Error(JSON.stringify(started));
			await world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId });
			const question = world.db.sqlite.prepare(`SELECT request.input_request_id,turn_row.turn_id,turn_row.node_run_id
				FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				WHERE request.status='pending'`).get() as { input_request_id: string; turn_id: string; node_run_id: string };
			expect(question.node_run_id).toBeTruthy();
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(question.turn_id)).toEqual({ status: "waiting_input" });
			expect(world.model.requests).toHaveLength(1);
			const drain = vi.spyOn(world.context.agentRuntime!, "drainTurn");
			try {
				const answer = { answers: { choice: { answers: ["Yes (Recommended)"] } } };
				const request = { method: "POST", path: `/sessions/${world.context.sessionId}/input-requests/${question.input_request_id}/answer`, body: JSON.stringify({
					client_command_id: world.ids.next("answer"), payload: { answer, requested_by: { actor_id: "actor_captain" } },
				}) };
				const response = await handleAppServerHttpMutationRequest(world.context, request);
				expect(response.statusCode).toBe(200);
				expect(JSON.parse(response.body)).toMatchObject({ status: "completed" });
				expect((await world.flowRun(started.flowRunId))!.flow_status).toBe("succeeded");
				expect(drain).not.toHaveBeenCalled();
				expect(world.model.requests).toHaveLength(2);
				const continued = world.model.requests[1]!;
				expect(continued.turnId).toBe(question.turn_id);
				expect(continued.request.provenance.node_run_id).toBe(question.node_run_id);
				const answers = continued.request.input.filter(item => item.tool_result?.toolCallId === "node_question");
				expect(answers).toHaveLength(1);
				expect(answers[0]!.tool_result?.structured).toMatchObject({ kind: "user.input_response", input_request_id: question.input_request_id, answer_text: JSON.stringify(answer) });
				const repeated = await handleAppServerHttpMutationRequest(world.context, request);
				expect(JSON.parse(repeated.body)).toMatchObject({ status: "already_applied" });
				expect(world.model.requests).toHaveLength(2);
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM node_runs WHERE flow_run_id=? AND graph_node_id='ask'").get(started.flowRunId)).toEqual({ n: 1 });
			} finally { drain.mockRestore(); }
		});
	});

	it("AGENT-003 W authority closure 037 rejected persisted answer authority never kicks runtime", async () => {
		const db = await openTempSessionDb();
		const kickCalls: unknown[] = [];
		const context = {
			sessionId: "session_app_server",
			db,
			flowRuntimeService: {
				async kick(input: unknown) {
					kickCalls.push(input);
					throw new Error("unreachable runtime kick");
				},
			},
			executionControlService: {
			restartFlowRun: async () => { throw new Error("unexpected Restart"); },
			interruptConversation: async () => { throw new Error("unexpected conversation interrupt"); },
				async answerInputRequest() {
					throw new Error("Persisted input answer authority is invalid.");
				},
			},
		} as unknown as AppServerContext;

		await expect(
			answerInputRequestCommand(context, {
				inputRequestId: "input_request_invalid_authority",
				answer: "staging",
				clientCommandId: "client_invalid_authority",
				requestedBy: { actorId: "actor_captain" },
			}),
		).rejects.toThrow("Persisted input answer authority is invalid.");
		expect(kickCalls).toEqual([]);
		db.close();
	});

	it("kicks runtime once after a completed input answer command", async () => {
		const db = await openTempSessionDb();
		const kickCalls: unknown[] = [];
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			flowRuntimeService: {
				async kick(input) {
					kickCalls.push(input);
					return {
						flowRunId: input.flowRunId,
						result: { kind: "idle", flowRunId: input.flowRunId },
					};
				},
			},
			executionControlService: {
				async restartFlowRun() { throw new Error("unexpected restart"); },
				async interruptConversation() { throw new Error("unexpected interrupt"); },
				async pauseFlowRun() {
					throw new Error("unused");
				},
				async resumeFlowRun() {
					throw new Error("unused");
				},
				async cancelFlowRun() {
					throw new Error("unused");
				},
				async answerInputRequest() {
					return {
						commandId: "command_input_answer",
						commandType: "input_request.answer",
						flowRunId: "flow_run_input_answer",
						inputRequestId: "input_request_1",
						status: "completed",
						targetStatus: "running",
						latestEventSeq: 12,
					};
				},
				async recoveryRestart() {
					throw new Error("unused");
				},
				async recoveryCancel() {
					throw new Error("unused");
				},
			},
		};

		await expect(
			answerInputRequestCommand(context, {
				inputRequestId: "input_request_1",
				answer: { environment: "staging", replicas: 2 },
				clientCommandId: "client_command_input_answer",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "input_request.answer",
			result_ref: {
				kind: "input_request",
				input_request_id: "input_request_1",
			},
		});
		expect(kickCalls).toEqual([
			{ flowRunId: "flow_run_input_answer", reason: "after_input_answer" },
		]);
	});

	it("returns the committed input answer when the post-commit runtime kick throws", async () => {
		const db = await openTempSessionDb();
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			flowRuntimeService: {
				async kick() {
					throw new Error("scheduler failed after durable input answer");
				},
			},
			executionControlService: {
				async answerInputRequest() {
					return {
						commandId: "command_input_answer_kick_error",
						commandType: "input_request.answer" as const,
						flowRunId: "flow_run_input_answer_kick_error",
						inputRequestId: "input_request_kick_error",
						status: "completed" as const,
						targetStatus: "running" as const,
						latestEventSeq: 30,
					};
				},
			},
		} as unknown as AppServerContext;

		await expect(
			answerInputRequestCommand(context, {
				inputRequestId: "input_request_kick_error",
				answer: "staging",
				clientCommandId: "client_input_answer_kick_error",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "input_request.answer",
			result_ref: {
				kind: "input_request",
				input_request_id: "input_request_kick_error",
			},
		});
	});

	it("accepts one exact structured JSON answer and rejects legacy or oversized payloads", async () => {
		const db = await openTempSessionDb();
		const observed: unknown[] = [];
		const context = {
			sessionId: "session_app_server",
			db,
			executionControlService: {
				async answerInputRequest(input: unknown) {
					observed.push(input);
					return {
						commandId: "command_structured_answer",
						commandType: "input_request.answer" as const,
						flowRunId: "flow_structured_answer",
						inputRequestId: "input_request_structured",
						status: "completed" as const,
						targetStatus: "running" as const,
					};
				},
			},
		} as unknown as AppServerContext;
		const answer = {
			deployment: { region: "cn-north", replicas: 3 },
			flags: [true, false, null],
		};

		await expect(
			postInputRequestAnswerRoute(
				context,
				{
					sessionId: "session_app_server",
					inputRequestId: "input_request_structured",
				},
				{
					client_command_id: "client_structured_answer",
					payload: {
						answer,
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({ http_status: 200, body: { status: "completed" } });
		expect(observed).toEqual([
			{
				inputRequestId: "input_request_structured",
				answer,
				clientCommandId: "client_structured_answer",
				requestedBy: { actorId: "actor_captain" },
			},
		]);

		const baseBody = {
			client_command_id: "client_exact_route_shape",
			payload: {
				answer,
				requested_by: { actor_id: "actor_captain" },
			},
		};
		const withExtra = <T extends object>(
			value: T,
			key: string | symbol,
			enumerable: boolean,
		): T => {
			const candidate = Object.assign(
				Object.create(Object.getPrototypeOf(value)),
				value,
			) as T;
			Object.defineProperty(candidate, key, {
				value: "unexpected",
				enumerable,
				configurable: true,
			});
			return candidate;
		};
		let accessorCalls = 0;
		const accessorBody = {
			payload: baseBody.payload,
		} as Record<string, unknown>;
		Object.defineProperty(accessorBody, "client_command_id", {
			enumerable: true,
			get() {
				accessorCalls += 1;
				return "client_accessor_route_shape";
			},
		});
		const malformedShapes = [
			withExtra(baseBody, "extra", true),
			withExtra(baseBody, "extra", false),
			withExtra(baseBody, Symbol("extra"), true),
			{
				...baseBody,
				payload: withExtra(baseBody.payload, "extra", true),
			},
			{
				...baseBody,
				payload: withExtra(baseBody.payload, "extra", false),
			},
			{
				...baseBody,
				payload: withExtra(baseBody.payload, Symbol("extra"), true),
			},
			{
				...baseBody,
				payload: {
					...baseBody.payload,
					requested_by: withExtra(
						baseBody.payload.requested_by,
						"extra",
						true,
					),
				},
			},
			{
				...baseBody,
				payload: {
					...baseBody.payload,
					requested_by: withExtra(
						baseBody.payload.requested_by,
						"extra",
						false,
					),
				},
			},
			{
				...baseBody,
				payload: {
					...baseBody.payload,
					requested_by: withExtra(
						baseBody.payload.requested_by,
						Symbol("extra"),
						true,
					),
				},
			},
			accessorBody,
			new Proxy(baseBody, {}),
		];
		for (const [index, malformed] of malformedShapes.entries()) {
			await expect(
				postInputRequestAnswerRoute(
					context,
					{
						sessionId: "session_app_server",
						inputRequestId: "input_request_structured",
					},
					malformed,
				),
				`malformed route shape ${index}`,
			).resolves.toMatchObject({ http_status: 400 });
		}
		expect(accessorCalls).toBe(0);

		for (const payload of [
			{
				answer_text: "legacy",
				requested_by: { actor_id: "actor_captain" },
			},
			{
				answer: "x".repeat(65_536),
				requested_by: { actor_id: "actor_captain" },
			},
		]) {
			await expect(
				postInputRequestAnswerRoute(
					context,
					{
						sessionId: "session_app_server",
						inputRequestId: "input_request_structured",
					},
					{
						client_command_id: "client_invalid_answer",
						payload,
					},
				),
			).resolves.toMatchObject({ http_status: 400 });
		}
		expect(observed).toHaveLength(1);
	});

	it("admits below/at and rejects above the exact encoded UTF-8 answer limit", async () => {
		const db = await openTempSessionDb();
		const observed: unknown[] = [];
		const context = {
			sessionId: "session_app_server",
			db,
			executionControlService: {
				async answerInputRequest(input: unknown) {
					observed.push(input);
					return {
						commandId: "command_answer_limit",
						commandType: "input_request.answer" as const,
						flowRunId: "flow_answer_limit",
						inputRequestId: "input_answer_limit",
						status: "completed" as const,
						targetStatus: "running" as const,
					};
				},
			},
		} as unknown as AppServerContext;
		const exactUnicode = `${"🙂".repeat(16_383)}xx`;
		// A blank answer is refused on its own rule (see the dedicated case below), so it is not a size sample.
		const accepted = [
			"x".repeat(INPUT_REQUEST_ANSWER_MAX_BYTES - 3),
			"x".repeat(INPUT_REQUEST_ANSWER_MAX_BYTES - 2),
			exactUnicode,
			"a",
		];
		for (const [index, answer] of accepted.entries()) {
			expect(new TextEncoder().encode(JSON.stringify(answer)).byteLength).toBeLessThanOrEqual(
				INPUT_REQUEST_ANSWER_MAX_BYTES,
			);
			await expect(
				postInputRequestAnswerRoute(
					context,
					{
						sessionId: context.sessionId,
						inputRequestId: "input_answer_limit",
					},
					{
						client_command_id: `client_answer_limit_${index}`,
						payload: {
							answer,
							requested_by: { actor_id: "actor_captain" },
						},
					},
				),
			).resolves.toMatchObject({ http_status: 200 });
		}
		// Blank text never reaches the Flow: the shared admission refuses it before any command is recorded.
		await expect(
			postInputRequestAnswerRoute(
				context,
				{
					sessionId: context.sessionId,
					inputRequestId: "input_answer_limit",
				},
				{
					client_command_id: "client_answer_limit_blank",
					payload: {
						answer: "   ",
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({ http_status: 400 });
		const above = "x".repeat(INPUT_REQUEST_ANSWER_MAX_BYTES - 1);
		expect(new TextEncoder().encode(JSON.stringify(above))).toHaveLength(
			INPUT_REQUEST_ANSWER_MAX_BYTES + 1,
		);
		await expect(
			postInputRequestAnswerRoute(
				context,
				{
					sessionId: context.sessionId,
					inputRequestId: "input_answer_limit",
				},
				{
					client_command_id: "client_answer_limit_above",
					payload: {
						answer: above,
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: { code: "answer_too_large" },
		});
		expect(observed).toHaveLength(accepted.length);
	});

	it("crosses answer parsing, prepared command transport, in-memory route, Flow and durable Storage at depth 256 with exact rollback and reopen", async () => {
		let db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"snapshot_input_answer_depth_vertical",
			buildInputDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-09-06T00:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("input-answer-depth-vertical"),
			now: () => clock.tick(),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "snapshot_input_answer_depth_vertical",
			clientCommandId: "client_input_answer_depth_start",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(
			(
				await services.flowRuntimeService.kick({
					flowRunId: started.flowRunId,
				})
			).result,
		).toMatchObject({ kind: "blocked", reason: "waiting_input" });
		const request = db.sqlite
			.prepare(
				`SELECT request.input_request_id FROM input_requests request
				 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
				 WHERE node.flow_run_id=?`,
			)
			.get(started.flowRunId) as { input_request_id: string };
		const context: AppServerContext = {
			sessionId: db.session.session_id,
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};

		const beforeRejected = inputAnswerDurableStructure(db);
		let accessorCalls = 0;
		const accessorPayload = {
			requested_by: { actor_id: "actor_captain" },
		} as Record<string, unknown>;
		Object.defineProperty(accessorPayload, "answer", {
			enumerable: true,
			get() {
				accessorCalls += 1;
				return "must not run";
			},
		});
		await expect(
			postInputRequestAnswerRoute(
				context,
				{
					sessionId: context.sessionId,
					inputRequestId: request.input_request_id,
				},
				{
					client_command_id: "client_input_answer_accessor",
					payload: accessorPayload,
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: { code: "invalid_answer" },
		});
		expect(accessorCalls).toBe(0);
		await expect(
			postInputRequestAnswerRoute(
				context,
				{
					sessionId: context.sessionId,
					inputRequestId: request.input_request_id,
				},
				{
					client_command_id: "client_input_answer_depth_rejected",
					payload: {
						answer: nestedArray(INPUT_REQUEST_ANSWER_MAX_DEPTH + 1),
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: { code: "answer_too_deep" },
		});
		expect(inputAnswerDurableStructure(db)).toEqual(beforeRejected);

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				expect(String(input)).toBe(
					`/sessions/${context.sessionId}/input-requests/${request.input_request_id}/answer`,
				);
				const routed = await postInputRequestAnswerRoute(
					context,
					{
						sessionId: context.sessionId,
						inputRequestId: request.input_request_id,
					},
					JSON.parse(String(init?.body)),
				);
				return new Response(JSON.stringify(routed.body), {
					status: routed.http_status,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		const answer = nestedArray(INPUT_REQUEST_ANSWER_MAX_DEPTH);
		const admission = parseInputRequestAnswerDraft("json", JSON.stringify(answer));
		expect(admission.ok).toBe(true);
		if (!admission.ok) throw new Error(admission.message);
		const prepared = prepareInputRequestAnswer({
			sessionId: context.sessionId,
			requestedBy: { actor_id: "actor_captain" },
			clientCommandId: "client_input_answer_depth_accepted",
		}, { inputRequestId: request.input_request_id, answer: admission.answer });
		await expect(submitPreparedConversationCommand(prepared)).resolves.toMatchObject({ status: "completed" });

		const durable = inputAnswerDurableStructure(db);
		const command = (
			durable.commands as Array<{
				client_command_id: string;
				answer_json: string | null;
				request_hash: string;
			}>
		).find(
			(candidate) =>
				candidate.client_command_id === "client_input_answer_depth_accepted",
		);
		expect(command).toBeDefined();
		expect(JSON.parse(command?.answer_json ?? "null")).toEqual(answer);
		const tool = (
			durable.tool_invocations as Array<{
				tool_invocation_id: string;
				result_json: string | null;
				result_item_id: string | null;
			}>
		).find(
			(candidate) =>
				candidate.tool_invocation_id === request.input_request_id,
		);
		expect(JSON.parse(tool?.result_json ?? "null")).toEqual(answer);
		expect(tool?.result_item_id).toBeNull();

		await expect(submitPreparedConversationCommand(prepared)).resolves.toMatchObject({ status: "already_applied" });
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS total FROM commands WHERE client_command_id=?",
				)
				.get("client_input_answer_depth_accepted"),
		).toEqual({ total: 1 });

		db = await reopenTempSessionDb(db);
		const reopened = db.sqlite
			.prepare(
				"SELECT answer_json, request_hash FROM commands WHERE client_command_id=?",
			)
			.get("client_input_answer_depth_accepted") as {
			answer_json: string;
			request_hash: string;
		};
		expect(JSON.parse(reopened.answer_json)).toEqual(answer);
		expect(reopened.request_hash).toBe(command?.request_hash);
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

});

function nestedArray(depth: number): unknown {
	let value: unknown = null;
	for (let index = 0; index < depth; index += 1) value = [value];
	return value;
}

function inputAnswerDurableStructure(
	db: SessionDbHandle,
): Readonly<Record<string, unknown[]>> {
	const tables = [
		"commands",
		"input_requests",
		"tool_invocations",
		"operations",
		"conversation_items",
		"turns",
		"node_runs",
		"flow_runs",
		"events",
	] as const;
	return Object.fromEntries(
		tables.map((table) => [
			table,
			db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
		]),
	);
}
