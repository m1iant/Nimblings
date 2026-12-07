import { questionnaireArgs, questionnaireText } from "../../support/fixtures/questionnaire.support";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	createAppServerContextWithoutCaptain,
	ensureCaptainSessionFacts,
	postAINodeMessageRoute,
	postInputRequestAnswerRoute,
	runGraphVersionCommand,
} from "../../../server";
import type { AINodeExecutionServices } from "../../../execution";
import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelInputItem,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelStreamEvent,
	ModelToolCall,
} from "../../../model";
import {
	type SessionDbHandle,
	closeSessionDb,
	listConversationTurns,
	listModelCallsSync,
	listOperations,
	openSessionDb,
	readCommandByClientIdSync,
	readStoredEventsSync,
} from "../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../support";
import {
	readActiveOperations,
	readConversationItems,
	readFreshFlow,
	readGuardChecks,
	readModelCalls,
	readNodeResults,
	readNodeRunRows,
	readToolInvocations,
	readFreshTurns,
} from "../../support/harnesses/flowReaders";
import { persistCompiledGraph, testGraphIdForVersion } from "../../support/harnesses/flowHarness";
import type {
	ReplayResourceAttemptOutcome,
	ReplayResourceFinalReport,
	ReplayResourceOwnedPaths,
} from "../../tooling/replay/engine/replayResourceContract";
import { requireNativeReplayResourceObserver } from "../../tooling/replay/engine/replayResourceObserver";
import { REPLAY_GIT_CONTROL_OWNER } from "../../tooling/replay/engine/replayResourceGitWorktree";
import {
	createReplayResourceScope,
	type ReplayResourceScope,
} from "../../tooling/replay/engine/replayResourceScope";
import { testTime } from "../../support/common/testTime";

const SESSION_ID = "session_comp_input_001";
const GRAPH_VERSION_ID = "graph_version_comp_input_001";
const GRAPH_NODE_ID = "input_queue";
const ACTOR_ID = "actor_captain";
const CONVERSATION_ID = "conversation_captain";
const GUIDANCE_A = "[COMP-INPUT-A] Add a rollback checkpoint before finishing.";
const GUIDANCE_B = "[COMP-INPUT-B] Include the final verification owner.";
const ANSWER = "Release captain: Lin; checkpoint: canary-17.";
const INPUT_PROMPT = "Who owns the final release checkpoint?";
const INPUT_LABEL = "Owner";
const INITIAL_TEXT =
	"I drafted the release outline and will take queued guidance.";
const RESULT_A = "Guidance A and the accepted answer were applied.";
const RESULT_B = "Guidance B completed the release plan.";

const COMMANDS = {
	start: "client_command_comp_input_start",
	queueA: "client_command_comp_input_queue_a",
	queueB: "client_command_comp_input_queue_b",
	missing: "client_command_comp_input_missing_answer",
	answer: "client_command_comp_input_answer",
	late: "client_command_comp_input_late_answer",
} as const;

const TOOL_CALL_IDS = {
	input: "call_comp_input_request",
	completeA: "call_comp_input_complete_a",
} as const;

describe("COMP-INPUT-001 focused input wait, Guide and direct chat", () => {
	it("guides the working node with A, reopens its questionnaire wait, completes the node, then replies to B as direct chat", async () => {
		const fixture = createResourceFixture();
		let scope: ReplayResourceScope | undefined;
		let db: SessionDbHandle | undefined;
		let startCommand: ReturnType<typeof runGraphVersionCommand> | undefined;
		let answerRoute: Promise<unknown> | undefined;
		let releaseFirstResponse: Deferred<void> | undefined;
		let releaseResumeResponse: Deferred<void> | undefined;
		let finalReport: ReplayResourceFinalReport | undefined;
		let outcome: ReplayResourceAttemptOutcome = "failed";
		let bodyError: Error | undefined;
		let cleanupError: Error | undefined;
		const runtimes: AINodeExecutionServices[] = [];

		try {
			scope = await createReplayResourceScope({
				identity: {
					run_id: "comp-input-001",
					attempt_id: "focused-runtime",
				},
				owned_paths: fixture.owned,
				protected_roots: [
					{ root_id: "fixture_sentinel", path: fixture.protectedRoot },
				],
				git_worktree: {
					repository_root: fixture.repositoryRoot,
					excluded_paths: [],
					control: {
						owner: REPLAY_GIT_CONTROL_OWNER,
						timeout_ms: 30_000,
					},
				},
				observer: requireNativeReplayResourceObserver(),
			});

			const opened = await openSessionDb({
				session_id: SESSION_ID,
				project_root: scope.ownedPaths.workspace,
				state_dir: scope.ownedPaths.session,
			});
			db = opened.db;
			await ensureCaptainSessionFacts(db, undefined, undefined);
			await persistCompiledGraph(db, GRAPH_VERSION_ID, buildGraph());

			const clock = createDeterministicClock({
				now: "2026-07-21T00:40:00.000Z",
				step_ms: 1,
			});
			const firstRequestObserved = createDeferred<void>();
			releaseFirstResponse = createDeferred<void>();
			const initialAdapter = new RequestBoundInputQueueAdapter({
				firstRequestObserved,
				releaseFirstResponse,
			});
			const initialContext = createAppServerContextWithoutCaptain({
				sessionId: SESSION_ID,
				projectRoot: scope.ownedPaths.workspace,
				db,
				ids: createDeterministicIdSource("comp-input-initial"),
				now: () => clock.tick(),
				model: { provider_id: "fake", model_id: "input-queue" },
				adapter: initialAdapter,
				shellRuntime: "disabled",
				onRuntimeServices(services) {
					runtimes.push(services);
				},
			});

			startCommand = runGraphVersionCommand(initialContext, {
				graphId: testGraphIdForVersion(GRAPH_VERSION_ID),
				graphVersionId: GRAPH_VERSION_ID,
				clientCommandId: COMMANDS.start,
				requestedBy: {
					actorId: ACTOR_ID,
					conversationId: CONVERSATION_ID,
				},
			});
			await withDeadline(
				Promise.race([
					firstRequestObserved.promise,
					startCommand.then(async (result) => {
						throw new Error(
							`Run command ended before the first ModelRequest: ${JSON.stringify(
								{
									result,
									flowRuns: db!.sqlite
										.prepare("SELECT * FROM flow_runs ORDER BY created_at")
										.all(),
									nodeRuns: db!.sqlite
										.prepare("SELECT * FROM node_runs ORDER BY created_at")
										.all(),
								},
							)}`,
						);
					}),
				]),
				"first ModelRequest",
			);
			const flowRunId = onlyActiveFlowRunId(db);
			const requestedRuntimeWakes: string[] = [];
			initialContext.wakeFlowRuntime = (requestedFlowRunId) => {
				requestedRuntimeWakes.push(requestedFlowRunId);
			};

			const runningNode = await readAINodeRun(db, flowRunId);
			assert(runningNode.conversation_id);
			const aiConversationId = runningNode.conversation_id;
			expect(runningNode).toMatchObject({
				graph_node_id: GRAPH_NODE_ID,
				status: "running",
				attempt: 1,
				conversation_id: aiConversationId,
				turn_id: expect.any(String),
			});
			expect(initialAdapter.conversationId).toBe(aiConversationId);

			// The node is working, so a message from its page is a Guide for the
			// Turn's next model request, not a later Turn.
			const guidedA = await withDeadline(
				postAINodeMessageRoute(
					initialContext,
					{ sessionId: SESSION_ID, nodeRunId: runningNode.node_run_id },
					queueBody(COMMANDS.queueA, GUIDANCE_A, aiConversationId),
				),
				"guide A",
			);
			expect(guidedA).toMatchObject({ http_status: 200, body: { status: "accepted", command_type: "turn.steer" } });
			const guideA = readCommandByClientIdSync(db, COMMANDS.queueA);
			assert(guideA?.input_item_id);
			const messageAId = guideA.input_item_id;
			expect(guideA).toMatchObject({ command_type: "turn.steer", target_turn_id: runningNode.turn_id, status: "queued" });
			expect(requestedRuntimeWakes).toEqual([]);

			releaseFirstResponse.resolve(undefined);
			const started = await withDeadline(
				startCommand,
				"run command to input wait",
			);
			startCommand = undefined;
			expect(started).toMatchObject({
				status: "accepted",
				command_type: "graph.run",
				target_ref: {
					kind: "flow_run",
					session_id: SESSION_ID,
					flow_run_id: flowRunId,
				},
			});

			const pendingInput = onlyInputRequest(db, flowRunId);
			const initialCalls = readModelCalls(db, flowRunId);
			expect(initialCalls).toHaveLength(2);
			// The plain-text reply did not end the Turn: the pending Guide asked for
			// another model request in the same Turn, which asked the questionnaire.
			const turnT0 = initialCalls[0]?.turn_id;
			assert(turnT0 && initialCalls[1]?.turn_id === turnT0);
			const turnTA = turnT0;
			expect(readFreshTurn(db, turnT0)).toMatchObject({
				status: "waiting_input",
			});
			expect(readFreshFlow(db, flowRunId)).toMatchObject({
				status: "waiting_input",
			});
			expect(await readAINodeRun(db, flowRunId)).toMatchObject({
				status: "waiting_input",
				turn_id: turnTA,
			});
			await assertGuideCheckpoint(db, aiConversationId, messageAId, turnTA);

			const inputIdentity = inputIdentityFromRuntime(db, pendingInput);
			const initialServices = runtimes[0];
			assert(initialServices);
			await withDeadline(initialServices.agentRuntime.waitForIdle(), "initial Agent runtime idle");
			expect(await initialServices.agentRuntime.stop()).toMatchObject({ status: "stopped" });
			runtimes.pop();
			await closeSessionDb(db);
			db = undefined;

			const reopened = await openSessionDb({
				session_id: SESSION_ID,
				project_root: scope.ownedPaths.workspace,
				state_dir: scope.ownedPaths.session,
			});
			db = reopened.db;
			const resumeRequestObserved = createDeferred<void>();
			releaseResumeResponse = createDeferred<void>();
			const reopenedAdapter = new RequestBoundInputQueueAdapter({
				expectedInput: inputIdentity,
				expectedConversationId: aiConversationId,
				resumeRequestObserved,
				releaseResumeResponse,
			});
			let reopenedServices: AINodeExecutionServices | undefined;
			const reopenedContext = createAppServerContextWithoutCaptain({
				sessionId: SESSION_ID,
				projectRoot: scope.ownedPaths.workspace,
				db,
				ids: createDeterministicIdSource("comp-input-reopened"),
				now: () => clock.tick(),
				model: { provider_id: "fake", model_id: "input-queue" },
				adapter: reopenedAdapter,
				shellRuntime: "disabled",
				onRuntimeServices(services) {
					reopenedServices = services;
					runtimes.push(services);
				},
			});

			expect(readFreshTurn(db, turnTA)).toMatchObject({
				status: "waiting_input",
			});
			expect(await readAINodeRun(db, flowRunId)).toMatchObject({
				status: "waiting_input",
				turn_id: turnTA,
			});
			expect(readFreshFlow(db, flowRunId)).toMatchObject({
				status: "waiting_input",
			});
			await assertGuideCheckpoint(db, aiConversationId, messageAId, turnTA);
			const modelCallsBeforeMissing = readModelCalls(db, flowRunId);
			const missingAnswer = await postInputRequestAnswerRoute(
				reopenedContext,
				{
					sessionId: SESSION_ID,
					inputRequestId: "input_request_comp_input_missing",
				},
				answerBody(COMMANDS.missing, "ignored", aiConversationId),
			);
			expect(missingAnswer).toMatchObject({
				http_status: 200,
				body: {
					status: "failed",
					command_type: "input_request.answer",
					error: { code: "input_request_stale" },
				},
			});
			expect(readModelCalls(db, flowRunId)).toHaveLength(
				modelCallsBeforeMissing.length,
			);

			answerRoute = postInputRequestAnswerRoute(
				reopenedContext,
				{
					sessionId: SESSION_ID,
					inputRequestId: pendingInput.input_request_id,
				},
				answerBody(COMMANDS.answer, ANSWER, aiConversationId),
			);
			await withDeadline(
				Promise.race([
					resumeRequestObserved.promise,
					answerRoute.then(async (result) => {
						throw new Error(
							`Answer route ended before the resumed ModelRequest: ${JSON.stringify(
								{
									result,
									flow: readFreshFlow(db!, flowRunId),
									nodeRuns: readNodeRunRows(db!, flowRunId),
									dependencyEvents: db!.sqlite
										.prepare(`
										SELECT event_seq, event_type, subject_kind, subject_id,
										       payload_json
										FROM events
										WHERE subject_id IN (?, ?, ?)
										ORDER BY event_seq
									`)
										.all(flowRunId, runningNode.node_run_id, turnTA),
									modelCalls: readModelCalls(db!, flowRunId),
									toolInvocations: readToolInvocations(db!, flowRunId),
									inputRequests: db!.sqlite
										.prepare(
											"SELECT * FROM input_requests ORDER BY input_request_id",
										)
										.all(),
									adapterPhases: reopenedAdapter.requests.map(
										(row) => row.phase,
									),
									inputRequest: readInputRequest(
										db!,
										pendingInput.input_request_id,
									),
								},
							)}`,
						);
					}),
				]),
				"resumed ModelRequest",
			);
			expect(readFreshTurn(db, turnTA)).toMatchObject({
				status: "running",
			});
			expect(readFreshFlow(db, flowRunId)).toMatchObject({
				status: "running",
			});
			const duringResumeTurns = readFreshTurns(db, flowRunId);
			expect(duringResumeTurns).toHaveLength(1);
			expect(
				readModelCalls(db, flowRunId).map((row) => row.turn_id),
			).toEqual([turnT0, turnT0, turnT0]);

			releaseResumeResponse.resolve(undefined);
			const acceptedAnswer = await withDeadline(
				answerRoute,
				"answer route runtime kick",
			);
			answerRoute = undefined;
			expect(acceptedAnswer).toMatchObject({
				http_status: 200,
				body: {
					status: "completed",
					command_type: "input_request.answer",
					result_ref: {
						kind: "input_request",
						input_request_id: pendingInput.input_request_id,
					},
				},
			});
			assert(reopenedServices, "Reopened AppServer runtime services are required");
			const finalDrain = await withDeadline(
				reopenedServices.drainSchedulerUntilIdle({ flowRunId: flowRunId }),
				"node completion drain",
			);
			expect(finalDrain).toMatchObject({ terminalStatus: "succeeded" });
			// Out of any room once the node finished, B is direct chat with the agent.
			const queuedB = await withDeadline(
				postAINodeMessageRoute(
					reopenedContext,
					{ sessionId: SESSION_ID, nodeRunId: runningNode.node_run_id },
					queueBody(COMMANDS.queueB, GUIDANCE_B, aiConversationId),
				),
				"direct chat B",
			);
			const messageBId = commandMessageId(queuedB);
			await withDeadline(reopenedServices.agentRuntime.drainReadyTurns(), "B dispatch");
			await withDeadline(reopenedServices.agentRuntime.waitForIdle(), "B direct chat");
			const turnsAfterA = await listConversationTurns(db, { conversation_id: aiConversationId });
			expect(turnsAfterA).toHaveLength(2);
			const turnTB = turnsAfterA.find(
				(turn) => turn.turn_id !== turnT0,
			)?.turn_id;
			assert(turnTB);
			expect(readFreshTurn(db, turnTA)).toMatchObject({
				status: "completed",
			});
			expect(readFreshTurn(db, turnTB)).toMatchObject({
				status: "completed",
				parent_turn_id: null,
				node_run_id: null,
			});

			const terminalEventsBeforeRetries = readStoredEventsSync(db);
			const terminalModelsBeforeRetries = await listModelCallsSync(db, { conversation_id: aiConversationId });
			const terminalToolsBeforeRetries = readToolInvocations(
				db,
				flowRunId,
			);
			const terminalItemsBeforeRetries = readConversationItems(
				db,
				flowRunId,
			);

			const idempotent = await postInputRequestAnswerRoute(
				reopenedContext,
				{
					sessionId: SESSION_ID,
					inputRequestId: pendingInput.input_request_id,
				},
				answerBody(COMMANDS.answer, ANSWER, aiConversationId),
			);
			expect(idempotent.body).toMatchObject({ status: "already_applied" });
			const conflict = await postInputRequestAnswerRoute(
				reopenedContext,
				{
					sessionId: SESSION_ID,
					inputRequestId: pendingInput.input_request_id,
				},
				answerBody(COMMANDS.answer, "different answer", aiConversationId),
			);
			expect(conflict.body).toMatchObject({
				status: "command_conflict",
				reason: "request_hash_mismatch",
			});
			const late = await postInputRequestAnswerRoute(
				reopenedContext,
				{
					sessionId: SESSION_ID,
					inputRequestId: pendingInput.input_request_id,
				},
				answerBody(COMMANDS.late, "late replacement", aiConversationId),
			);
			expect(late.body).toMatchObject({
				status: "failed",
				error: { code: "input_request_stale" },
			});
			expect(readStoredEventsSync(db)).toEqual(terminalEventsBeforeRetries);
			expect(await listModelCallsSync(db, { conversation_id: aiConversationId })).toEqual(
				terminalModelsBeforeRetries,
			);
			expect(readToolInvocations(db, flowRunId)).toEqual(
				terminalToolsBeforeRetries,
			);
			expect(readConversationItems(db, flowRunId)).toEqual(
				terminalItemsBeforeRetries,
			);

			await assertTerminalRuntime({
				db,
				context: reopenedContext,
				flowRunId: flowRunId,
				turnT0,
				turnTA,
				turnTB,
				messageAId,
				messageBId,
				inputRequest: pendingInput,
				inputIdentity,
				initialAdapter,
				reopenedAdapter,
			});
			outcome = "succeeded";
		} catch (error) {
			bodyError = error instanceof Error ? error : new Error(String(error));
		} finally {
			try {
				releaseFirstResponse?.resolve(undefined);
				releaseResumeResponse?.resolve(undefined);
				if (startCommand) {
					await withDeadline(
						startCommand.catch(() => undefined),
						"run command cleanup",
					);
				}
				if (answerRoute) {
					await withDeadline(
						answerRoute.catch(() => undefined),
						"answer route cleanup",
					);
				}
				if (db) {
					for (const runtime of runtimes) {
						await withDeadline(runtime.agentRuntime.waitForIdle(), "Agent runtime cleanup");
						expect(await runtime.agentRuntime.stop()).toMatchObject({ status: "stopped" });
					}
					await closeSessionDb(db);
					db = undefined;
				}
				if (scope) {
					finalReport = await scope.finalize(outcome);
					assertCleanup(finalReport, fixture);
				}
			} catch (error) {
				cleanupError =
					error instanceof Error ? error : new Error(String(error));
			} finally {
				if (existsSync(fixture.parentRoot)) {
					rmSync(fixture.parentRoot, { recursive: true, force: true });
				}
			}
		}

		const errors = [bodyError, cleanupError].filter(
			(error): error is Error => error !== undefined,
		);
		if (errors.length > 0) {
			throw new AggregateError(
				errors,
				"COMP-INPUT-001 runtime or cleanup failed",
			);
		}
		expect(finalReport).toMatchObject({
			status: "completed",
			outcome: "succeeded",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				observed: { processes: [], sockets: [] },
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [],
				},
			},
			violations: [],
		});
	}, testTime(60_000));
});

type RuntimeInputIdentity = {
	inputRequestId: string;
	requestMessageId: string;
	responseMessageId?: string;
	toolInvocationId: string;
	requestModelCallId: string;
	requestTurnId: string;
};

type AdapterOptions = {
	firstRequestObserved?: Deferred<void>;
	releaseFirstResponse?: Deferred<void>;
	resumeRequestObserved?: Deferred<void>;
	releaseResumeResponse?: Deferred<void>;
	expectedInput?: RuntimeInputIdentity;
	expectedConversationId?: string;
};

class RequestBoundInputQueueAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: Array<{ phase: RequestPhase; request: ModelRequest }> = [];
	conversationId?: string;
	private readonly seenModelCallIds = new Set<string>();
	private readonly seenPhases = new Set<RequestPhase>();

	constructor(private readonly options: AdapterOptions) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const facts = requestFacts(input.request);
		const phase = selectPhase(facts);
		this.assertCommonRequest(input, phase);
		if (this.seenPhases.has(phase)) {
			throw new Error(`Duplicate input-queue request phase: ${phase}`);
		}
		this.seenPhases.add(phase);
		this.requests.push({ phase, request: input.request });

		if (phase === "initial") {
			assert(this.options.firstRequestObserved);
			assert(this.options.releaseFirstResponse);
			this.options.firstRequestObserved.resolve(undefined);
			await this.options.releaseFirstResponse.promise;
			yield { kind: "text_delta", text: INITIAL_TEXT };
			yield {
				kind: "completed",
				response: {
					status: "completed",
					assistant_text: INITIAL_TEXT,
					stop_reason: "stop",
				},
			};
			return;
		}

		if (phase === "request_input") {
			const call: ModelToolCall = {
				tool_call_id: TOOL_CALL_IDS.input,
				tool_id: "tool:user.input_request",
				arguments_json: questionnaireArgs(INPUT_PROMPT, INPUT_LABEL),
			};
			yield { kind: "tool_call_completed", tool_call: call };
			yield {
				kind: "completed",
				response: {
					status: "completed",
					tool_calls: [call],
					stop_reason: "tool_calls",
				},
			};
			return;
		}

		if (phase === "resume_a") {
			this.assertExactInputResponse(input.request, facts);
			assert(this.options.resumeRequestObserved);
			assert(this.options.releaseResumeResponse);
			this.options.resumeRequestObserved.resolve(undefined);
			await this.options.releaseResumeResponse.promise;
			const call = completeCall(TOOL_CALL_IDS.completeA, RESULT_A);
			yield { kind: "tool_call_completed", tool_call: call };
			yield {
				kind: "completed",
				response: {
					status: "completed",
					tool_calls: [call],
					stop_reason: "tool_calls",
				},
			};
			return;
		}

		assert.equal(phase, "reply_b");
		// The node's questionnaire result stays in the conversation the chat continues.
		assert.equal(facts.inputResponses.length, 1);
		assert(facts.hasPersistedAnswer);
		yield { kind: "text_delta", text: RESULT_B };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				assistant_text: RESULT_B,
				stop_reason: "stop",
			},
		};
	}

	private assertCommonRequest(input: AdapterStreamInput, phase: RequestPhase): void {
		assert(input.call_context, "Model call context is required");
		assert(!this.seenModelCallIds.has(input.call_context.model_call_id));
		this.seenModelCallIds.add(input.call_context.model_call_id);
		assert.deepEqual(input.request.model, {
			provider_id: "fake",
			model_id: "input-queue",
		});
		assert.equal(input.request.provenance.session_id, SESSION_ID);
		assert(input.request.provenance.actor_id);
		const conversationId = input.request.provenance.conversation_id;
		assert(conversationId);
		this.conversationId ??= conversationId;
		assert.equal(conversationId, this.conversationId);
		if (this.options.expectedConversationId) {
			assert.equal(conversationId, this.options.expectedConversationId);
		}
		assert(input.request.provenance.turn_id);
		const visibleTools = new Set(input.request.tools?.map((tool) => tool.id));
		if (phase === "reply_b") {
			assert.equal(input.request.provenance.graph_version_id, undefined);
			assert.equal(input.request.provenance.graph_node_id, undefined);
			assert.equal(input.request.provenance.flow_run_id, undefined);
			assert.equal(input.request.provenance.node_run_id, undefined);
			// Direct chat lists the node tools too (one tool list for the whole conversation); calling them here is refused.
			assert(visibleTools.has("tool:ai_node.complete"));
			assert(visibleTools.has("tool:flow.variables.list"));
			assert(visibleTools.has("tool:flow.variables.get"));
			return;
		}
		assert.equal(input.request.provenance.graph_version_id, GRAPH_VERSION_ID);
		assert.equal(input.request.provenance.graph_node_id, GRAPH_NODE_ID);
		assert(input.request.provenance.flow_run_id);
		assert(input.request.provenance.node_run_id);
		assert(visibleTools.has("tool:user.input_request"));
		assert(visibleTools.has("tool:ai_node.complete"));
		// Every named caller lists the same coordination tools (shell.stop, agent.stop, sleep, reminders); a call that does not fit a node is
		// refused when made. What a node still must not see is a way to run a command or touch files.
		for (const forbiddenPrefix of ["tool:shell.exec", "tool:file."]) {
			assert(
				![...visibleTools].some((toolId) => toolId.startsWith(forbiddenPrefix)),
				`Unexpected visible tool prefix ${forbiddenPrefix}`,
			);
		}
	}

	private assertExactInputResponse(
		request: ModelRequest,
		facts: RequestFacts,
	): void {
		const expected = this.options.expectedInput;
		assert(
			expected,
			"Reopened adapter requires actual persisted input identity",
		);
		assert.equal(request.provenance.turn_id, expected.requestTurnId);
		assert.equal(facts.inputResponses.length, 1);
		const item = facts.inputResponses[0];
		assert(item?.tool_result);
		assert.equal(item.tool_result.toolCallId, TOOL_CALL_IDS.input);
		assert.equal(item.tool_result.toolId, "tool:user.input_request");
		assert.equal(item.tool_result.ok, true);
		assert.equal(item.tool_result.modelText, ANSWER);
		const structured = record(item.tool_result.structured);
		assert.equal(typeof structured.response_message_id, "string");
		expected.responseMessageId = string(structured.response_message_id);
		assert.deepEqual(structured, {
			kind: "user.input_response",
			input_request_id: expected.inputRequestId,
			answer_text: ANSWER,
			response_message_id: expected.responseMessageId,
			request_message_id: expected.requestMessageId,
			tool_invocation_id: expected.toolInvocationId,
			prompt: questionnaireText(INPUT_PROMPT, INPUT_LABEL),
			request_model_call_id: expected.requestModelCallId,
			questions: questionnaireArgs(INPUT_PROMPT, INPUT_LABEL).questions,
		});
		assert(item.text.includes(`Tool call id: ${TOOL_CALL_IDS.input}`));
		assert(item.text.includes(expected.inputRequestId));
	}
}

type RequestPhase = "initial" | "request_input" | "resume_a" | "reply_b";

type RequestFacts = {
	history: string;
	hasA: boolean;
	hasB: boolean;
	hasPersistedAnswer: boolean;
	inputResponses: ModelInputItem[];
	/** A Turn outside the node: the user's direct chat. */
	direct: boolean;
};

function requestFacts(request: ModelRequest): RequestFacts {
	const historyItems = request.input.filter(
		(item) => item.layer === "owning_actor_history" && item.kind === "history",
	);
	assert(historyItems.length > 0);
	const history = historyItems.map((item) => item.text).join("\n");
	const inputResponses = request.input.filter(
		(item) =>
			recordOrUndefined(item.tool_result?.structured)?.kind ===
			"user.input_response",
	);
	const hasA = history.includes(GUIDANCE_A);
	const hasB = history.includes(GUIDANCE_B);
	assert.equal(occurrences(history, GUIDANCE_A), hasA ? 1 : 0);
	assert.equal(occurrences(history, GUIDANCE_B), hasB ? 1 : 0);
	if (hasB) {
		assert(hasA);
		assert(history.indexOf(GUIDANCE_A) < history.indexOf(GUIDANCE_B));
	}
	const direct = !request.provenance.node_run_id;
	return {
		history,
		hasA,
		hasB,
		// Direct chat renders the conversation like the node did: the answer is the node's questionnaire result.
		hasPersistedAnswer: history.includes(ANSWER) || (direct && inputResponses.some((item) => item.tool_result?.modelText === ANSWER)),
		inputResponses,
		direct,
	};
}

function selectPhase(facts: RequestFacts): RequestPhase {
	if (!facts.hasA && !facts.hasB && facts.inputResponses.length === 0) {
		assert.equal(facts.hasPersistedAnswer, false);
		return "initial";
	}
	if (
		facts.hasA &&
		!facts.hasB &&
		!facts.hasPersistedAnswer &&
		facts.inputResponses.length === 0
	) {
		return "request_input";
	}
	if (
		facts.hasA &&
		!facts.hasB &&
		!facts.hasPersistedAnswer &&
		facts.inputResponses.length === 1
	) {
		return "resume_a";
	}
	if (
		facts.direct &&
		facts.hasA &&
		facts.hasB &&
		facts.hasPersistedAnswer &&
		facts.inputResponses.length === 1
	) {
		return "reply_b";
	}
	throw new Error(
		`Unexpected input-queue request facts: ${JSON.stringify(facts)}`,
	);
}

function completeCall(toolCallId: string, handoffText: string): ModelToolCall {
	return {
		tool_call_id: toolCallId,
		tool_id: "tool:ai_node.complete",
		arguments_json: { text: handoffText },
	};
}

type FreshInputRequest = {
	input_request_id: string;
	status: string;
	tool_invocation_id: string;
	request_model_call_id: string;
	request_turn_id: string;
	request_item_id: string;
	response_item_id: string | null;
};

async function assertTerminalRuntime(input: {
	db: SessionDbHandle;
	context: ReturnType<typeof createAppServerContextWithoutCaptain>;
	flowRunId: string;
	turnT0: string;
	turnTA: string;
	turnTB: string;
	messageAId: string;
	messageBId: string;
	inputRequest: FreshInputRequest;
	inputIdentity: RuntimeInputIdentity;
	initialAdapter: RequestBoundInputQueueAdapter;
	reopenedAdapter: RequestBoundInputQueueAdapter;
}): Promise<void> {
	const {
		db,
		flowRunId: flowRunId,
		turnT0,
		turnTA,
		turnTB,
		messageAId,
		messageBId,
		inputRequest,
		inputIdentity,
		initialAdapter,
		reopenedAdapter,
	} = input;
	const conversationId = reopenedAdapter.conversationId;
	assert(conversationId);
	const modelCalls = await listModelCallsSync(db, { conversation_id: conversationId });
	const invocations = readToolInvocations(db, flowRunId);
	const turns = await listConversationTurns(db, { conversation_id: conversationId });
	const nodeRuns = [await readAINodeRun(db, flowRunId)];
	const nodeResults = readNodeResults(db, flowRunId).filter(
		(row) => row.graph_node_id === GRAPH_NODE_ID,
	);
	const items = readConversationItems(db, flowRunId);
	const events = readStoredEventsSync(db);

	expect(readFreshFlow(db, flowRunId)).toMatchObject({
		status: "succeeded",
		terminal_at: expect.any(String),
	});
	expect(modelCalls).toHaveLength(4);
	expect(modelCalls.map((row) => row.turn_id)).toEqual([
		turnT0,
		turnTA,
		turnTA,
		turnTB,
	]);
	expect(modelCalls.map((row) => [row.operation_status, row.outcome])).toEqual([
		["finished", "success"],
		["finished", "success"],
		["finished", "success"],
		["finished", "success"],
	]);
	expect(invocations.map((row) => row.tool_id)).toEqual([
		"tool:user.input_request",
		"tool:ai_node.complete",
	]);
	expect(invocations.map((row) => [row.operation_status, row.outcome])).toEqual(
		[
			["finished", "success"],
			["finished", "success"],
		],
	);
	expect(turnTA).toBe(turnT0);
	expect(turns.map((row) => row.turn_id)).toEqual([turnT0, turnTB]);
	expect(turns.map((row) => row.status)).toEqual([
		"completed",
		"completed",
	]);
	expect(nodeRuns).toEqual([
		expect.objectContaining({
			attempt: 1,
			status: "succeeded",
			turn_id: turnTA,
			node_result_id: expect.any(String),
		}),
	]);
	expect(nodeResults).toEqual([
		expect.objectContaining({
			value_kind: "json",
			text_body: null,
			value: { text: RESULT_A },
		}),
	]);
	expect(readFreshTurns(db, flowRunId).map((turn) => turn.turn_id)).toEqual([turnT0]);
	expect(modelCalls[3]).toMatchObject({ turn_id: turnTB, conversation_id: conversationId });
	expect(modelCalls[3]?.node_run_id).toBeUndefined();
	expect(modelCalls[3]?.flow_run_id).toBeUndefined();
	expect(items.filter((item) => item.producer_turn_id === turnTB && item.item_kind === "assistant_output")).toEqual([
		expect.objectContaining({ text_body: RESULT_B }),
	]);

	const storedInput = readInputRequest(db, inputRequest.input_request_id);
	expect(storedInput).toMatchObject({
		status: "answered",
		tool_invocation_id: invocations[0]?.tool_invocation_id,
		request_model_call_id: modelCalls[1]?.model_call_id,
		request_turn_id: turnTA,
		response_item_id: inputIdentity.responseMessageId,
	});
	expect(
		items.find((item) => item.item_id === inputRequest.request_item_id),
	).toMatchObject({
		item_kind: "tool_call",
		conversation_id: nodeRuns[0]?.conversation_id,
		producer_turn_id: turnTA,
	});
	expect(
		items.find((item) => item.item_id === inputIdentity.responseMessageId),
	).toMatchObject({
		item_kind: "tool_result",
		conversation_id: nodeRuns[0]?.conversation_id,
		producer_turn_id: turnTA,
	});
	expect(guideItem(db, messageAId)).toMatchObject({ item_kind: "user_input", text: GUIDANCE_A });
	expect(items.find((item) => item.item_id === messageBId)).toMatchObject({
		item_kind: "user_input",
		text_body: GUIDANCE_B,
	});

	expect(initialAdapter.requests.map((row) => row.phase)).toEqual([
		"initial",
		"request_input",
	]);
	expect(reopenedAdapter.requests.map((row) => row.phase)).toEqual([
		"resume_a",
		"reply_b",
	]);
	const requestHistory = [
		...initialAdapter.requests,
		...reopenedAdapter.requests,
	].map((row) => requestFacts(row.request));
	expect(requestHistory.map((row) => [row.hasA, row.hasB])).toEqual([
		[false, false],
		[true, false],
		[true, false],
		[true, true],
	]);
	expect(requestHistory[2]?.hasPersistedAnswer).toBe(false);
	expect(requestHistory[2]?.inputResponses).toHaveLength(1);
	expect(requestHistory[3]?.hasPersistedAnswer).toBe(true);
	expect(requestHistory[3]?.inputResponses).toHaveLength(1);

	assertEventCausality(db, {
		flowRunId: flowRunId,
		turnTA,
		inputRequestId: inputRequest.input_request_id,
		inputInvocationTerminalSeq: terminalEventSeq(
			db,
			invocations[0]!.tool_invocation_id,
		),
		completionATerminalSeq: terminalEventSeq(
			db,
			invocations[1]!.tool_invocation_id,
		),
		turnTB,
		nodeResultEventSeq: eventSeqForSubject(
			db,
			"node_result.published",
			nodeResults[0]!.node_result_id,
		),
	});
	await assertCommands(
		db,
		flowRunId,
		turnT0,
		inputRequest.input_request_id,
	);

	expect(readActiveOperations(db, flowRunId)).toEqual([]);
	expect((await listOperations(db)).items.filter((row) => row.outcome === undefined)).toEqual([]);
	expect(readGuardChecks(db, flowRunId)).toEqual([]);
	expect(countRows(db, "agent_spawns")).toBe(0);
	expect(countRows(db, "shell_processes")).toBe(0);
	expect(countRows(db, "typescript_executions")).toBe(0);
	expect(countRows(db, "guard_checks")).toBe(0);
	expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
		integrity_check: "ok",
	});
}

function assertEventCausality(
	db: SessionDbHandle,
	input: {
		flowRunId: string;
		turnTA: string;
		inputRequestId: string;
		inputInvocationTerminalSeq: number;
		completionATerminalSeq: number;
		turnTB: string;
		nodeResultEventSeq: number;
	},
): void {
	const inputCreated = eventSeqForSubject(
		db,
		"input_request.created",
		input.inputRequestId,
	);
	const answered = eventSeqForSubject(
		db,
		"input_request.answered",
		input.inputRequestId,
	);
	const turnWaiting = boundedEventSeqForSubject(
		db,
		"turn.waiting",
		input.turnTA,
		{ before: answered },
	);
	const turnReady = boundedEventSeqForSubject(db, "turn.ready", input.turnTA, {
		after: answered,
	});
	const flowRunSucceeded = eventSeqForSubject(
		db,
		"flow_run.terminal",
		input.flowRunId,
	);
	const ordered = [
		inputCreated,
		turnWaiting,
		input.inputInvocationTerminalSeq,
		answered,
		turnReady,
		input.completionATerminalSeq,
		input.nodeResultEventSeq,
		flowRunSucceeded,
	];
	expect(ordered).toEqual(ordered.toSorted((left, right) => left - right));
	const chatReady = eventSeqForSubject(db, "turn.ready", input.turnTB);
	const chatTerminal = eventSeqForSubject(db, "turn.terminal", input.turnTB);
	expect(chatReady).toBeGreaterThan(input.nodeResultEventSeq);
	expect(chatTerminal).toBeGreaterThan(chatReady);
}

async function assertCommands(
	db: SessionDbHandle,
	flowRunId: string,
	guidedTurnId: string,
	inputRequestId: string,
): Promise<void> {
	const start = readCommandByClientIdSync(db, COMMANDS.start);
	expect(start).toMatchObject({
		client_command_id: COMMANDS.start,
		command_type: "graph.run",
		target_graph_snapshot_id: GRAPH_VERSION_ID,
		applied_flow_run_id: flowRunId,
		status: "applied",
	});
	// A was a Guide delivered to the working node Turn; B, sent after the node
	// finished, became a direct chat Turn bound to no node.
	expect(readCommandByClientIdSync(db, COMMANDS.queueA)).toMatchObject({
		client_command_id: COMMANDS.queueA,
		command_type: "turn.steer",
		target_turn_id: guidedTurnId,
		status: "applied",
	});
	const commandB = readCommandByClientIdSync(db, COMMANDS.queueB);
	assert(commandB?.input_item_id);
	assert(commandB.applied_turn_id);
	expect(commandB).toMatchObject({
		client_command_id: COMMANDS.queueB,
		command_type: "ainode.send_message",
		status: "applied",
	});
	expect(readFreshTurn(db, commandB.applied_turn_id)).toMatchObject({ node_run_id: null });
	const answer = readCommandByClientIdSync(db, COMMANDS.answer);
	expect(answer).toMatchObject({
		client_command_id: COMMANDS.answer,
		command_type: "input.answer",
		target_input_request_id: inputRequestId,
		status: "applied",
	});
	expect(readCommandByClientIdSync(db, COMMANDS.missing)).toBeNull();
	expect(readCommandByClientIdSync(db, COMMANDS.late)).toBeNull();
	expect(
		(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands").get() as {
				count: number;
			}
		).count,
	).toBe(4);
	const flowRuns = db.sqlite
		.prepare(
			"SELECT flow_run_id FROM flow_runs ORDER BY created_at, flow_run_id",
		)
		.all() as Array<{ flow_run_id: string }>;
	expect(flowRuns).toEqual([{ flow_run_id: flowRunId }]);
}

/** A Guide for the working node Turn: queued for its next model request, never a Turn of its own. */
async function assertGuideCheckpoint(
	db: SessionDbHandle,
	conversationId: string,
	messageAId: string,
	turnId: string,
): Promise<void> {
	expect(
		db.sqlite
			.prepare("SELECT command_type, status, target_turn_id FROM commands WHERE input_item_id=?")
			.get(messageAId),
	).toEqual({ command_type: "turn.steer", status: "applied", target_turn_id: turnId });
	expect(
		db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE input_item_id=?").get(messageAId),
	).toEqual({ count: 0 });
	expect(guideItem(db, messageAId)).toEqual({
		item_id: messageAId,
		conversation_id: conversationId,
		item_kind: "user_input",
		text: GUIDANCE_A,
	});
}

/** A Guide keeps its ordered input content in json_body. */
function guideItem(db: SessionDbHandle, itemId: string) {
	const row = db.sqlite
		.prepare("SELECT item_id, conversation_id, item_kind, json_body FROM conversation_items WHERE item_id=?")
		.get(itemId) as { item_id: string; conversation_id: string; item_kind: string; json_body: string };
	const parts = (JSON.parse(row.json_body) as { parts: Array<{ type: string; text?: string }> }).parts;
	return {
		item_id: row.item_id,
		conversation_id: row.conversation_id,
		item_kind: row.item_kind,
		text: parts.filter((part) => part.type === "text").map((part) => part.text).join(""),
	};
}

function inputIdentityFromRuntime(
	db: SessionDbHandle,
	inputRequest: FreshInputRequest,
): RuntimeInputIdentity {
	return {
		inputRequestId: inputRequest.input_request_id,
		requestMessageId: inputRequest.request_item_id,
		toolInvocationId: inputRequest.tool_invocation_id,
		requestModelCallId: inputRequest.request_model_call_id,
		requestTurnId: inputRequest.request_turn_id,
	};
}

function onlyInputRequest(
	db: SessionDbHandle,
	flowRunId: string,
): FreshInputRequest {
	const rows = db.sqlite
		.prepare(`
			SELECT request.input_request_id
			FROM input_requests request
			JOIN tool_invocations tool
			  ON tool.tool_invocation_id=request.input_request_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			WHERE node.flow_run_id=?
		`)
		.all(flowRunId) as Array<{ input_request_id: string }>;
	assert.equal(rows.length, 1);
	return readInputRequest(db, rows[0]!.input_request_id);
}

function buildGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode(GRAPH_NODE_ID, {
			label: "Input and durable queue",
			initial_prompt:
				"Draft a release plan, accept queued guidance, and request missing ownership.",
			context_mode: "fresh",
		})
		.end("end")
		.edge("e_start_input", "start", GRAPH_NODE_ID)
		.edge("e_input_end", GRAPH_NODE_ID, "end")
		.build();
}

function queueBody(
	clientCommandId: string,
	messageText: string,
	conversationId: string,
) {
	return {
		client_command_id: clientCommandId,
		payload: {
			message_text: messageText,
			requested_by: {
				actor_id: ACTOR_ID,
				conversation_id: conversationId,
				turn_id: `${clientCommandId}_requester`,
			},
		},
	};
}

function answerBody(
	clientCommandId: string,
	answerText: string,
	conversationId: string,
) {
	return {
		client_command_id: clientCommandId,
		payload: {
			answer: answerText,
			requested_by: {
				actor_id: ACTOR_ID,
				conversation_id: conversationId,
				turn_id: `${clientCommandId}_requester`,
			},
		},
	};
}

function commandFlowRunId(value: unknown): string {
	const target = record(record(value).target_ref);
	assert.equal(target.kind, "flow_run");
	return string(target.flow_run_id);
}

function onlyActiveFlowRunId(db: SessionDbHandle): string {
	const rows = db.sqlite
		.prepare(
			"SELECT flow_run_id FROM flow_runs WHERE terminal_at IS NULL ORDER BY created_at",
		)
		.all() as Array<{ flow_run_id: string }>;
	assert.equal(rows.length, 1);
	return rows[0]!.flow_run_id;
}

function commandMessageId(value: unknown): string {
	const response = record(value);
	assert.equal(response.http_status, 200, JSON.stringify(response));
	const body = record(response.body);
	assert.equal(body.status, "accepted");
	const targetRef = record(body.target_ref);
	assert.equal(targetRef.kind, "message");
	return string(targetRef.message_id);
}

async function readAINodeRun(db: SessionDbHandle, flowRunId: string) {
	const row = db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, node.attempt, node.status,
			       node.error_json, node.ready_event_seq, node.created_at,
			       node.started_at, node.terminal_at,
			       result.node_result_id, result.value_kind, result.text_body,
			       result.json_body,
			       turn_row.turn_id, turn_row.conversation_id,
			       turn_row.parent_turn_id, turn_row.status AS turn_status
			FROM node_runs node
			LEFT JOIN node_results result ON result.node_run_id=node.node_run_id
			LEFT JOIN turns turn_row ON turn_row.turn_id=(
			  SELECT latest.turn_id FROM turns latest
			  WHERE latest.node_run_id=node.node_run_id
			  ORDER BY latest.turn_ordinal DESC LIMIT 1
			)
			WHERE node.flow_run_id=? AND node.graph_node_id=?
			ORDER BY node.attempt DESC LIMIT 1
		`)
		.get(flowRunId, GRAPH_NODE_ID) as
		| ReturnType<typeof readNodeRunRows>[number]
		| undefined;
	assert(row);
	return row;
}

function readFreshTurn(db: SessionDbHandle, turnId: string) {
	return db.sqlite
		.prepare(`
			SELECT turn_id, conversation_id, input_item_id, actor_id, node_run_id,
			       parent_turn_id, retry_of_turn_id, execution_teammate_id,
			       ready_event_seq, status, turn_ordinal, created_at, started_at,
			       terminal_at
			FROM turns WHERE turn_id=?
		`)
		.get(turnId);
}

function readInputRequest(
	db: SessionDbHandle,
	inputRequestId: string,
): FreshInputRequest {
	const row = db.sqlite
		.prepare(`
			SELECT request.input_request_id, request.status,
			       tool.tool_invocation_id,
			       call.model_call_id AS request_model_call_id,
			       call.turn_id AS request_turn_id,
			       tool.source_tool_call_item_id AS request_item_id,
			       tool.result_item_id AS response_item_id
			FROM input_requests request
			JOIN tool_invocations tool
			  ON tool.tool_invocation_id=request.input_request_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			WHERE request.input_request_id=?
		`)
		.get(inputRequestId) as FreshInputRequest | undefined;
	assert(row);
	return row;
}

function terminalEventSeq(db: SessionDbHandle, operationId: string): number {
	const matches = db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type='operation.terminal' AND operation_id=?
		`)
		.all(operationId) as Array<{ event_seq: number }>;
	assert.equal(matches.length, 1, `operation ${operationId} terminal event`);
	return matches[0]!.event_seq;
}

function eventSeqForSubject(
	db: SessionDbHandle,
	eventType: string,
	subjectId: string,
): number {
	const matches = db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type=? AND subject_id=?
		`)
		.all(eventType, subjectId) as Array<{ event_seq: number }>;
	assert.equal(matches.length, 1, `${eventType}:${subjectId}`);
	return matches[0]!.event_seq;
}

function boundedEventSeqForSubject(
	db: SessionDbHandle,
	eventType: string,
	subjectId: string,
	bound: { before: number } | { after: number },
): number {
	const before = "before" in bound;
	const matches = db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type=? AND subject_id=? AND event_seq ${before ? "<" : ">"} ?
			ORDER BY event_seq ${before ? "DESC" : "ASC"} LIMIT 1
		`)
		.all(eventType, subjectId, before ? bound.before : bound.after) as Array<{
		event_seq: number;
	}>;
	assert.equal(matches.length, 1, `${eventType}:${subjectId}`);
	return matches[0]!.event_seq;
}

function countRows(
	db: SessionDbHandle,
	table:
		| "agent_spawns"
		| "shell_processes"
		| "typescript_executions"
		| "guard_checks",
): number {
	const row = db.sqlite
		.prepare(`SELECT COUNT(*) AS total FROM ${table}`)
		.get() as { total: number } | undefined;
	assert(row);
	return row.total;
}

function payload(event: { payload: unknown }): Record<string, unknown> {
	return record(event.payload);
}

function record(value: unknown): Record<string, unknown> {
	assert(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function recordOrUndefined(
	value: unknown,
): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function string(value: unknown): string {
	assert.equal(typeof value, "string");
	return value as string;
}

function occurrences(text: string, marker: string): number {
	return text.split(marker).length - 1;
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
	let resolveValue: (value: T) => void = () => {};
	let rejectValue: (error: unknown) => void = () => {};
	const promise = new Promise<T>((resolve, reject) => {
		resolveValue = resolve;
		rejectValue = reject;
	});
	return { promise, resolve: resolveValue, reject: rejectValue };
}

async function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`Timed out waiting for ${label}`)),
					5_000,
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function createResourceFixture(): {
	parentRoot: string;
	repositoryRoot: string;
	protectedRoot: string;
	sentinelPath: string;
	owned: ReplayResourceOwnedPaths;
} {
	const parentRoot = mkdtempSync(join(tmpdir(), "nimblings-comp-input-001-"));
	const protectedRoot = join(parentRoot, "protected");
	mkdirSync(protectedRoot);
	const sentinelPath = join(protectedRoot, "sentinel.txt");
	writeFileSync(sentinelPath, "COMP-INPUT-001 protected sentinel\n", "utf8");
	return {
		parentRoot,
		repositoryRoot: findRepositoryRoot(import.meta.dirname),
		protectedRoot,
		sentinelPath,
		owned: {
			workspace: join(parentRoot, "workspace"),
			session: join(parentRoot, "session"),
			home: join(parentRoot, "home"),
			tmpdir: join(parentRoot, "tmp"),
		},
	};
}

function findRepositoryRoot(start: string): string {
	let current = start;
	while (current !== dirname(current)) {
		if (existsSync(join(current, ".git"))) return current;
		current = dirname(current);
	}
	throw new Error("Could not locate Nimblings repository root");
}

function assertCleanup(
	report: ReplayResourceFinalReport,
	fixture: ReturnType<typeof createResourceFixture>,
): void {
	assert.equal(report.cleanup.status, "completed");
	assert.deepEqual(report.cleanup.errors, []);
	assert.equal(report.ledger.verified.process_scope_empty, true);
	assert.equal(report.ledger.verified.owned_paths_removed, true);
	assert.deepEqual(report.ledger.verified.ports, []);
	assert.deepEqual(report.ledger.observed.processes, []);
	assert.deepEqual(report.ledger.observed.sockets, []);
	assert.deepEqual(report.ledger.observed.protected_root_changes, []);
	assert.deepEqual(report.violations, []);
	assert.equal(
		readFileSync(fixture.sentinelPath, "utf8"),
		"COMP-INPUT-001 protected sentinel\n",
	);
	for (const path of Object.values(fixture.owned)) {
		assert.equal(existsSync(path), false);
	}
}
