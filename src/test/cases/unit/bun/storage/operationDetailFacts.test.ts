import { describe, expect, it } from "vitest";

import {
	completeAgentChildRound,
	completeModelCall,
	completeToolInvocation,
	completeTypeScriptExecution,
	createActorConversation,
	createStorageIntrospectionReadFacade,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	publishArtifact,
	readOperationDetailFacts,
	spawnAgentChild,
	markFlowRunRunning,
	startInputRequest,
	startModelCall,
	startNodeRun,
	startToolInvocation,
	startTurn,
	startTypeScriptExecution,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { failAgentChildRound } from "../../../../../storage/agents/agentSpawnFactOwner";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	completeToolInvocationInTx,
} from "../../../../../storage/operations/toolInvocationWriter";
import { failRuntimeException } from "../../../../../storage/sessions/runtimeExceptionFactOwner";
import { startManagedShell } from "../../../../../storage/operations/executionArtifactFactOwner";
import {
	materializeToolResult,
} from "../../../../../storage/operations/toolResultCodec";
import {
	prepareToolResultItemInTx,
} from "../../../../../storage/operations/toolResultItemWriter";
import {
	readNormalizedToolResultItemSync,
} from "../../../../../storage/operations/toolResultItemReader";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { readIntrospectionQuery } from "../../../../../storage/repositoryReaders/introspectionQuery";
import { normalizeIntrospectionRequest } from "../../../../../introspection/contract";
import { readLatestEventSeqSync } from "../../../../../storage/repositoryReaders/timeline";

describe("normalized current Operation aggregate", () => {
 it("reads a delegated Session Teammate whose Actor has no caller parent", async () => {
  const db=await openTempSessionDb();
  const {owner,toolInvocationId}=createStartedAgentTool(db,"shared_teammate");
  createActorConversation(db,{actor_id:"actor_shared_teammate",actor_kind:"teammate",teammate_id:"shared_teammate",conversation_id:"conversation_shared_teammate",created_at:at(23)});
  expect(spawnAgentChild(db,{agent_spawn_id:toolInvocationId,child_actor_id:"actor_shared_teammate",child_turn_id:"turn_shared_teammate",child_input_item_id:"input_shared_teammate",input:{kind:"agent.spawn_input",text:"Review"},mode:"background",created_at:at(24)})).toMatchObject({kind:"spawned"});
  startTurn(db,"turn_shared_teammate",at(25));
  await expect(readOperationDetailFacts(db,toolInvocationId)).resolves.toMatchObject({agentSpawn:{parent_actor_id:owner.actorId,parent_turn_id:owner.turnId,child_actor_id:"actor_shared_teammate",child_teammate_id:"shared_teammate",child_turn_id:"turn_shared_teammate"}});
 });
	it("keeps a spawned Agent's later direct-message tools on the Agent surface", async () => {
		const db = await openTempSessionDb();
		const child = createStartedAgentRound(db, "followup_surface");
		completeAgentChildRound(db, { agent_spawn_id: child.toolInvocationId, child_turn_id: child.childTurnId, result: { text: "done" }, result_item_id: "child_done", terminal_at: at(29) });
		db.transaction((tx) => {
			const input = appendAcceptedItemInTx(tx, { item_id: "followup_input", conversation_id: "conversation_agent_child_followup_surface", item_kind: "user_input", text_body: "Check the file again", created_at: at(30) });
			createTurnInTx(tx, { turn_id: "followup_turn", actor_id: child.childActorId, conversation_id: "conversation_agent_child_followup_surface", input_item_id: input.item_id, created_at: at(31) });
		});
		startTurn(db, "followup_turn", at(32));
		startModelCall(db, { model_call_id: "followup_model", turn_id: "followup_turn", provider_id: "fixture", model_id: "fixture", created_at: at(33) });
		const response = completeModelCall(db, { model_call_id: "followup_model", responses: [{ item_id: "followup_call", item_kind: "tool_call", json_body: { model_tool_call_id: "followup_read", tool_id: "tool:file.read", arguments_json: { path: "invoice.txt" } } }], terminal_at: at(34) });
		startToolInvocation(db, { tool_invocation_id: "followup_tool", tool_id: "tool:file.read", source: { model_call_id: "followup_model", tool_call_item_id: response.item_ids[0]! }, created_at: at(35) });
		await expect(readOperationDetailFacts(db, "followup_tool")).resolves.toMatchObject({ toolInvocation: { invocation_surface: "agent_tool_call" } });
		expect(await createStorageIntrospectionReadFacade(db).listToolInvocations!({ limit: 10, include_content: "none", include_debug_refs: false, filter: { invocation_surface: "agent_tool_call" } })).toMatchObject({ items: [{ tool_invocation_id: "followup_tool", invocation_surface: "agent_tool_call" }] });
		expect(readIntrospectionQuery(db, readLatestEventSeqSync(db), normalizeIntrospectionRequest("query", { view: "tools", filter: { invocation_surface: "agent_tool_call", tool_id: "tool:file.read" } }))).toMatchObject({ complete: true, returned: 1, items: [{ tool_invocation_id: "followup_tool" }] });
	});
	it("materializes Model ordinal and one exact contiguous response interval", async () => {
		const db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "model");
		startModelCall(db, {
			model_call_id: "model_call_first",
			turn_id: owner.turnId,
			provider_id: "fake",
			model_id: "model-a",
			created_at: at(10),
		});
		completeModelCall(db, {
			model_call_id: "model_call_first",
			responses: [{ item_kind: "assistant_output", text_body: "first" }],
			terminal_at: at(11),
		});
		startModelCall(db, {
			model_call_id: "model_call_second",
			turn_id: owner.turnId,
			provider_id: "fake",
			model_id: "model-b",
			created_at: at(12),
		});
		const completed = completeModelCall(db, {
			model_call_id: "model_call_second",
			responses: [
				{ item_kind: "assistant_output", text_body: "second" },
				{
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_exact",
						tool_id: "tool:test.echo",
						arguments_json: { text: "hello" },
					},
				},
			],
			usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
			stop_reason: "tool_call",
			terminal_at: at(13),
		});

		const facts = await readOperationDetailFacts(db, "model_call_second");
		expect(facts).toMatchObject({
			view_boundary: { kind: "current_latest" },
			operation: {
				operation_id: "model_call_second",
				operation_kind: "model",
				operation_status: "finished",
				outcome: "success",
			},
			modelCall: {
				call_ordinal: 2,
				conversation_id: owner.conversationId,
				turn_id: owner.turnId,
				response_first_item_id: completed.item_ids[0],
				response_last_item_id: completed.item_ids[1],
				response_item_count: 2,
			},
			modelResponse: {
				status: "completed",
				assistant_text: "second",
				tool_calls: [
					{
						tool_call_id: "call_exact",
						tool_id: "tool:test.echo",
						arguments_json: { text: "hello" },
					},
				],
			},
		});
		expect(facts?.modelCall?.response_last_item_ordinal).toBe(
			(facts?.modelCall?.response_first_item_ordinal ?? 0) + 1,
		);
	});

	it("uses the exact Model Tool-call Item and normalized same-Conversation result", async () => {
		const db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "model_tool");
		startModelCall(db, {
			model_call_id: "model_call_tool_owner",
			turn_id: owner.turnId,
			provider_id: "fake",
			model_id: "model-tool",
			created_at: at(20),
		});
		const response = completeModelCall(db, {
			model_call_id: "model_call_tool_owner",
			responses: [
				{
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_tool_owner",
						tool_id: "tool:test.echo",
						arguments_json: { text: "source-owned" },
					},
				},
			],
			terminal_at: at(21),
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_model_owned",
			tool_id: "tool:test.echo",
			source: {
				model_call_id: "model_call_tool_owner",
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: at(22),
		});
		db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: "tool_invocation_model_owned",
				result: {
					ok: true,
					summary: "Echoed one value.",
					structured: { echoed: "source-owned" },
				},
				created_at: at(23),
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: "tool_invocation_model_owned",
				outcome: "success",
				prepared_result_item: prepared,
				terminal_at: at(23),
			});
		});

		await expect(
			readOperationDetailFacts(db, "tool_invocation_model_owned"),
		).resolves.toMatchObject({
			toolInvocation: {
				source_kind: "model",
				source_model_call_id: "model_call_tool_owner",
				source_model_tool_call_id: "call_tool_owner",
				source_tool_call_item_id: response.item_ids[0],
				input_json: { text: "source-owned" },
				result: {
					ok: true,
					summary: "Echoed one value.",
					structured: { echoed: "source-owned" },
				},
			},
		});
	});

	it.each([
		{
			label: "text",
			answer: "exact text answer",
			answerText: "exact text answer",
		},
		{
			label: "non-string JSON",
			answer: { answer: "exact command answer", nested: { value: 7 } },
			answerText:
				'{"answer":"exact command answer","nested":{"value":7}}',
		},
	] as const)("materializes the exact command-owned model Input $label answer through one normalized ToolResult", async ({ answer, answerText }) => {
		const db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "model_input_answer");
		startModelCall(db, {
			model_call_id: "model_call_input_answer",
			turn_id: owner.turnId,
			provider_id: "fake",
			model_id: "model-input",
			created_at: at(20),
		});
		const response = completeModelCall(db, {
			model_call_id: "model_call_input_answer",
			responses: [
				{
					item_id: "item_input_answer_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_input_answer",
						tool_id: "tool:user.input_request",
						arguments_json: {
							prompt: "Choose one exact value.",
							answer_label: "Value",
						},
					},
				},
			],
			terminal_at: at(21),
		});
		startInputRequest(db, {
			tool_invocation_id: "input_request_model_answer",
			source: {
				model_call_id: "model_call_input_answer",
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: at(22),
		});
		expect(
			submitCommand(db, {
				client_command_id: "client_input_answer",
				command_type: "input.answer",
				input_request_id: "input_request_model_answer",
				answer,
				server_ids: {
					command_id: "command_input_answer",
					result_item_id: "item_input_answer_result",
				},
				now: at(23),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });

		const stored = db.sqlite
			.prepare(`
				SELECT command.answer_json, result.json_body,
				       result.conversation_id, result.producer_turn_id,
				       result.item_ordinal, source.item_ordinal AS source_ordinal
				FROM commands command
				JOIN conversation_items result ON result.item_id=?
				JOIN conversation_items source ON source.item_id=?
				WHERE command.command_id=?
			`)
			.get(
				"item_input_answer_result",
				"item_input_answer_call",
				"command_input_answer",
			) as {
			answer_json: string;
			json_body: string;
			conversation_id: string;
			producer_turn_id: string;
			item_ordinal: number;
			source_ordinal: number;
		};
		const normalized = JSON.parse(stored.json_body) as {
			payload: { answer_json: string; structured: unknown };
		};
		expect(normalized.payload.answer_json).toBe(stored.answer_json);
		expect(JSON.parse(normalized.payload.answer_json)).toEqual(answer);
		expect(stored).toMatchObject({
			conversation_id: owner.conversationId,
			producer_turn_id: owner.turnId,
		});
		expect(stored.item_ordinal).toBeGreaterThan(stored.source_ordinal);

		const facts = await readOperationDetailFacts(
			db,
			"input_request_model_answer",
		);
		expect(facts).toMatchObject({
			operation: { operation_status: "finished", outcome: "success" },
			toolInvocation: {
				tool_id: "tool:user.input_request",
				source_kind: "model",
				source_model_call_id: "model_call_input_answer",
				source_tool_call_item_id: "item_input_answer_call",
				result_item_id: "item_input_answer_result",
				result: {
					ok: true,
					summary: "User answered required input.",
					modelText: answerText,
					structured: {
						kind: "user.input_response",
						input_request_id: "input_request_model_answer",
						answer_text: answerText,
						response_message_id: "item_input_answer_result",
						request_message_id: "item_input_answer_call",
						tool_invocation_id: "input_request_model_answer",
						request_model_call_id: "model_call_input_answer",
						prompt: "Choose one exact value.",
						answer_label: "Value",
					},
				},
			},
			inputRequest: {
				input_request_id: "input_request_model_answer",
				source_kind: "model_tool_call",
				status: "answered",
				arguments_json: {
					prompt: "Choose one exact value.",
					answer_label: "Value",
				},
				question: "Choose one exact value.",
				answer_label: "Value",
				answer,
				answer_command_id: "command_input_answer",
				answer_result_kind: "conversation_item",
				answer_result_item_id: "item_input_answer_result",
			},
		});
		expect(JSON.stringify(facts?.toolInvocation?.result)).not.toContain(
			"answer_json",
		);
	});

	it.each([
		{
			outcome: "failure",
			summary: "Tool invocation failed.",
			error: {
				code: "fixture_failure",
				message: "private failure detail",
				retryable: false,
			},
		},
		{
			outcome: "denied",
			summary: "Tool invocation was denied.",
			error: {
				code: "fixture_denied",
				message: "private denial detail",
				retryable: false,
			},
		},
		{
			outcome: "invalid",
			summary: "Tool invocation was invalid.",
			error: {
				code: "fixture_invalid",
				message: "private validation detail",
				retryable: false,
			},
		},
	] as const)(
		"materializes an ordinary model-origin $outcome normalized Tool-result Item",
		async ({ outcome, summary, error }) => {
			const db = await openTempSessionDb();
			const source = createStartedModelTool(db, outcome);
			const resultItemId = `item_ordinary_${outcome}_result`;
			const completed = db.transaction((tx) => {
				const prepared = prepareToolResultItemInTx(tx, {
					tool_invocation_id: source.toolInvocationId,
					item_id: resultItemId,
					result: {
						ok: false,
						summary,
						structured: error,
						error,
					},
					created_at: at(29),
				});
				return completeToolInvocationInTx(tx, {
					tool_invocation_id: source.toolInvocationId,
					outcome,
					error,
					result_item_id: resultItemId,
					prepared_result_item: prepared,
					terminal_at: at(29),
				});
			});
			expect(completed).toEqual({ result_item_id: resultItemId });

			const facts = await readOperationDetailFacts(
				db,
				source.toolInvocationId,
			);
			expect(facts).toMatchObject({
				operation: {
					operation_status: "finished",
					outcome,
				},
				toolInvocation: {
					source_kind: "model",
					source_model_call_id: source.modelCallId,
					source_tool_call_item_id: source.sourceItemId,
					conversation_id: source.owner.conversationId,
					turn_id: source.owner.turnId,
					result_item_id: resultItemId,
				},
			});
			expect(facts?.toolInvocation?.result).toEqual({
				ok: false,
				summary,
				structured: error,
				error,
			});
			expect(facts?.toolInvocation?.result?.summary).not.toContain(error.message);
			expect(
				db.sqlite
					.prepare(`
						SELECT result.item_kind, result.conversation_id,
						       result.producer_turn_id,
						       result.item_ordinal AS result_ordinal,
						       source.item_ordinal AS source_ordinal
						FROM conversation_items result
						JOIN conversation_items source ON source.item_id=?
						WHERE result.item_id=?
					`)
					.get(source.sourceItemId, resultItemId),
			).toMatchObject({
				item_kind: "tool_result",
				conversation_id: source.owner.conversationId,
				producer_turn_id: source.owner.turnId,
				result_ordinal: expect.any(Number),
				source_ordinal: expect.any(Number),
			});
			const lineage = db.sqlite
				.prepare(`
					SELECT result.item_ordinal AS result_ordinal,
					       source.item_ordinal AS source_ordinal
					FROM conversation_items result
					JOIN conversation_items source ON source.item_id=?
					WHERE result.item_id=?
				`)
				.get(source.sourceItemId, resultItemId) as {
				result_ordinal: number;
				source_ordinal: number;
			};
			expect(lineage.result_ordinal).toBeGreaterThan(lineage.source_ordinal);
		},
	);

	it("does not synthesize a result for a fenced model-origin Tool", async () => {
		const db = await openTempSessionDb();
		const source = createStartedModelTool(db, "fenced");
		const completed = db.transaction((tx) =>
			completeToolInvocationInTx(tx, {
				tool_invocation_id: source.toolInvocationId,
				outcome: "interrupted",
				error: { code: "fixture_interrupted", retryable: false },
				result_item_id: "item_ordinary_fenced_must_not_exist",
				terminal_at: at(29),
			}),
		);
		expect(completed).toEqual({ result_item_id: undefined });

		const facts = await readOperationDetailFacts(
			db,
			source.toolInvocationId,
		);
		expect(facts).toMatchObject({
			operation: { operation_status: "finished", outcome: "interrupted" },
			toolInvocation: {
				source_kind: "model",
				result_item_id: undefined,
				result: undefined,
				result_json: undefined,
			},
		});
		expect(
			db.sqlite
				.prepare("SELECT 1 FROM conversation_items WHERE item_id=?")
				.get("item_ordinary_fenced_must_not_exist"),
		).toBeNull();
	});

	it("closes a live background Shell as interrupted when its node fails with a runtime exception", async () => {
		const started = await createStartedRuntimeExceptionTool("live_shell", "tool:shell.exec");
		started.db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: started.toolInvocationId,
				result: { ok: true, summary: "Started.", structured: { mode: "background", process_ref: "shell_live" } },
			});
			completeToolInvocationInTx(tx, { tool_invocation_id: started.toolInvocationId, outcome: "success", prepared_result_item: prepared, terminal_at: at(11) });
		});
		// Storage owner fixture only: no OS process is started.
		startManagedShell(started.db, { process_ref: "shell_live", origin_tool_invocation_id: started.toolInvocationId, command: "fixture", created_at: at(12) });
		// The process has no exit code yet, so it cannot be recorded as a failed exit; the original error must surface.
		expect(failRuntimeException(started.db, {
			flow_run_id: started.flowRunId,
			node_run_id: started.nodeRunId,
			turn_id: started.turnId,
			error: { code: "runtime_dependency_failed", message: "the model call failed" },
			terminal_at: at(13),
		})).toEqual({ kind: "failed" });
		expect(started.db.sqlite.prepare(`
			SELECT operation.operation_status, operation.outcome, shell.exit_code, shell.diagnostics_json IS NOT NULL AS has_diagnostics
			FROM shell_processes shell JOIN operations operation ON operation.operation_id=shell.process_ref WHERE shell.process_ref='shell_live'
		`).get()).toEqual({ operation_status: "finished", outcome: "interrupted", exit_code: null, has_diagnostics: 1 });
	});

	it("normalizes an ordinary runtime-exception Tool failure while leaving a pending Input fenced without a result", async () => {
		const ordinary = await createStartedRuntimeExceptionTool(
			"ordinary",
			"tool:test.echo",
		);
		expect(
			failRuntimeException(ordinary.db, {
				flow_run_id: ordinary.flowRunId,
				node_run_id: ordinary.nodeRunId,
				turn_id: ordinary.turnId,
				error: {
					code: "runtime_dependency_failed",
					message: "provider crashed after starting tools",
				},
				terminal_at: at(11),
			}),
		).toEqual({ kind: "failed" });
		const terminalTool = ordinary.db.sqlite
			.prepare(`
				SELECT tool.result_item_id, operation.outcome
				FROM tool_invocations tool
				JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				WHERE tool.tool_invocation_id=?
			`)
			.get(ordinary.toolInvocationId) as {
			result_item_id: string | null;
			outcome: string;
		};
		expect(terminalTool).toEqual({
			result_item_id: expect.any(String),
			outcome: "failure",
		});
		const ordinaryResultId = terminalTool.result_item_id;
		if (!ordinaryResultId) throw new Error("Missing runtime failure result Item.");
		expect(
			materializeToolResult(
				ordinary.db,
				readNormalizedToolResultItemSync(ordinary.db, ordinaryResultId),
			),
		).toEqual({
			ok: false,
			summary: "provider crashed after starting tools",
			modelText:
				'{"code":"runtime_dependency_failed","message":"provider crashed after starting tools"}',
			structured: {
				code: "runtime_dependency_failed",
				message: "provider crashed after starting tools",
			},
			error: {
				code: "runtime_dependency_failed",
				message: "provider crashed after starting tools",
			},
		});

		const pendingInput = await createStartedRuntimeExceptionTool(
			"pending_input",
			"tool:user.input_request",
		);
		expect(
			failRuntimeException(pendingInput.db, {
				flow_run_id: pendingInput.flowRunId,
				node_run_id: pendingInput.nodeRunId,
				turn_id: pendingInput.turnId,
				error: {
					code: "runtime_dependency_failed",
					message: "provider crashed while waiting for input",
				},
				terminal_at: at(11),
			}),
		).toEqual({ kind: "failed" });
		expect(
			pendingInput.db.sqlite
				.prepare(
					`SELECT request.status, tool.result_item_id, operation.outcome
					 FROM input_requests request
					 JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
					 JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
					 WHERE request.input_request_id=?`,
				)
				.get(pendingInput.toolInvocationId),
		).toEqual({
			status: "cancelled",
			result_item_id: null,
			outcome: "interrupted",
		});
	});

	it("materializes exact Agent success, failure, and invalid Tool-result Items", async () => {
		const successDb = await openTempSessionDb();
		const success = createStartedAgentRound(successDb, "success");
		const successHandoff = {
			kind: "agent.result",
			text: "completed child work",
			child_actor_id: success.childActorId,
			child_turn_id: success.childTurnId,
		};
		completeAgentChildRound(successDb, {
			agent_spawn_id: success.toolInvocationId,
			child_turn_id: success.childTurnId,
			result: successHandoff,
			result_item_id: "item_agent_success_result",
			terminal_at: at(29),
		});

		await expect(
			readOperationDetailFacts(successDb, success.toolInvocationId),
		).resolves.toMatchObject({
			operation: {
				operation_status: "finished",
				outcome: "success",
			},
			toolInvocation: {
				result_item_id: "item_agent_success_result",
				result: {
					ok: true,
					summary: "completed child work",
					structured: successHandoff,
				},
			},
			agentSpawn: {
				child_actor_id: success.childActorId,
				child_turn_id: success.childTurnId,
				child_turn_status: "completed",
			},
		});

		const failureDb = await openTempSessionDb();
		const failure = createStartedAgentRound(failureDb, "failure");
		const failureHandoff = {
			code: "agent_child_failed",
			message: "Child round failed.",
			retryable: false,
			detail: { reason: "fixture" },
		};
		failAgentChildRound(failureDb, {
			agent_spawn_id: failure.toolInvocationId,
			child_turn_id: failure.childTurnId,
			error: failureHandoff,
			result_item_id: "item_agent_failure_result",
			terminal_at: at(29),
		});

		await expect(
			readOperationDetailFacts(failureDb, failure.toolInvocationId),
		).resolves.toMatchObject({
			operation: {
				operation_status: "finished",
				outcome: "failure",
			},
			toolInvocation: {
				result_item_id: "item_agent_failure_result",
				result: {
					ok: false,
					summary: "Child round failed.",
					structured: failureHandoff,
				},
			},
			agentSpawn: {
				child_actor_id: failure.childActorId,
				child_turn_id: failure.childTurnId,
				child_turn_status: "failed",
			},
		});

		const invalidDb = await openTempSessionDb();
		const invalid = createStartedAgentTool(invalidDb, "invalid");
		createActorConversation(invalidDb, {
			actor_id: "actor_agent_invalid_intermediate",
			actor_kind: "ordinary",
			parent_actor_id: invalid.owner.actorId,
			conversation_id: "conversation_agent_invalid_intermediate",
			created_at: at(23),
		});
		createActorConversation(invalidDb, {
			actor_id: "actor_agent_invalid_target",
			actor_kind: "nimbling",
			parent_actor_id: "actor_agent_invalid_intermediate",
			conversation_id: "conversation_agent_invalid_target",
			created_at: at(24),
		});
		const rejected = spawnAgentChild(invalidDb, {
			agent_spawn_id: invalid.toolInvocationId,
			child_actor_id: "actor_agent_invalid_target",
			child_turn_id: "turn_agent_invalid_target",
			child_input_item_id: "item_agent_invalid_target_input",
			input: { kind: "agent.spawn_input", text: "invalid parent" },
			created_at: at(25),
		});
		expect(rejected).toMatchObject({
			kind: "invalid",
			code: "cross_parent",
			error: { code: "agent_spawn_cross_parent", retryable: false },
		});
		if (rejected.kind !== "invalid") throw new Error("Expected invalid spawn.");
		const invalidFacts = await readOperationDetailFacts(
			invalidDb,
			invalid.toolInvocationId,
		);
			expect(invalidFacts).toMatchObject({
			operation: {
				operation_status: "finished",
				outcome: "invalid",
			},
			toolInvocation: {
				result_item_id: rejected.result_item_id,
				result: {
					ok: false,
					summary:
						"The requested child Actor actor_agent_invalid_target belongs to a different parent Actor and cannot be reused here. Start your own Nimbling (omit target), or address a Session Teammate by teammate_id.",
					structured: rejected.error,
				},
			},
		});
		expect(invalidFacts?.agentSpawn).toBeUndefined();
	});

	it("materializes direct Tool Artifact ownership and exact TypeScript input/Snapshot", async () => {
		const db = await openTempSessionDb();
		const node = createRunningNode(db, "direct", "tool");
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_direct",
			tool_id: "tool:test.direct",
			direct: { node_run_id: node.nodeRunId, input: { query: "direct" } },
			created_at: at(30),
		});
		publishArtifact(db, {
			artifact_id: "artifact_direct_result",
			artifact_kind: "tool.output",
			mime: "text/plain",
			bytes: new TextEncoder().encode("direct artifact"),
			created_at: at(31),
			links: [
				{
					operation_id: "tool_invocation_direct",
					role: "output",
					ordinal: 0,
				},
			],
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_invocation_direct",
			outcome: "success",
			result: { count: 1 },
			terminal_at: at(32),
		});
		const direct = await readOperationDetailFacts(
			db,
			"tool_invocation_direct",
		);
		expect(direct?.toolInvocation).toMatchObject({
			source_kind: "direct_node",
			input_json: { query: "direct" },
			result_json: { structured: { count: 1 } },
			operation_artifact_ids: ["artifact_direct_result"],
			flow_run_id: node.flowRunId,
			node_run_id: node.nodeRunId,
			graph_snapshot_id: node.graphSnapshotId,
			graph_node_id: "tool",
			attempt: 1,
		});

		const tsDb = await openTempSessionDb();
		const tsNode = createRunningNode(tsDb, "typescript", "typescript");
		startTypeScriptExecution(tsDb, {
			typescript_execution_id: "typescript_execution_exact",
			node_run_id: tsNode.nodeRunId,
			input: { source: "return 42", variables: { x: 1 } },
			created_at: at(40),
		});
		completeTypeScriptExecution(tsDb, {
			typescript_execution_id: "typescript_execution_exact",
			outcome: "success",
			result: { value: 42 },
			diagnostics: [],
			terminal_at: at(41),
		});
		await expect(
			readOperationDetailFacts(tsDb, "typescript_execution_exact"),
		).resolves.toMatchObject({
			typeScriptExecution: {
				input_json: { source: "return 42", variables: { x: 1 } },
				result_json: { value: 42 },
				diagnostics_json: [],
				graph_snapshot_id: tsNode.graphSnapshotId,
				graph_node_id: "typescript",
				attempt: 1,
			},
		});
	});
});

function createCaptainTurn(
	db: SessionDbHandle,
	suffix: string,
): { actorId: string; conversationId: string; turnId: string } {
	const actorId = `actor_${suffix}`;
	const conversationId = `conversation_${suffix}`;
	const turnId = `turn_${suffix}`;
	createActorConversation(db, {
		actor_id: actorId,
		actor_kind: "captain",
		conversation_id: conversationId,
		created_at: at(1),
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Run the fixture.",
			created_at: at(2),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			actor_id: actorId,
			created_at: at(3),
		});
	});
	startTurn(db, turnId, at(4));
	return { actorId, conversationId, turnId };
}

async function createStartedRuntimeExceptionTool(
	suffix: string,
	toolId: "tool:test.echo" | "tool:user.input_request" | "tool:shell.exec",
): Promise<{
	db: SessionDbHandle;
	flowRunId: string;
	nodeRunId: string;
	turnId: string;
	toolInvocationId: string;
}> {
	const db = await openTempSessionDb();
	const teammateId = `runtime_exception_teammate_${suffix}`;
	const graph = createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: teammateId }] },
	})
		.start("start")
		.aiNode("ai", {
			context_mode: "fresh",
			initial_prompt: "Exercise runtime exception settlement.",
			teammate_ref: { teammateId: teammateId },
		})
		.end("end")
		.edge("edge_start_ai", "start", "ai")
		.edge("edge_ai_end", "ai", "end")
		.build();
	const flowRunId = `flow_runtime_exception_${suffix}`;
	const nodeRunId = `node_runtime_exception_${suffix}`;
	const turnId = `turn_runtime_exception_${suffix}`;
	const modelCallId = `model_runtime_exception_${suffix}`;
	const toolInvocationId = `tool_runtime_exception_${suffix}`;
	const toolCallItemId = `item_runtime_exception_call_${suffix}`;
	createGraphWithSnapshot(db, {
		graph_id: `graph_runtime_exception_${suffix}`,
		graph_snapshot_id: `snapshot_runtime_exception_${suffix}`,
		graph_json: graphSnapshotDocument(graph),
		created_at: at(1),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: `snapshot_runtime_exception_${suffix}`,
		created_at: at(2),
	});
	markFlowRunRunning(db, flowRunId, at(3));
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "ai",
		status: "ready",
		created_at: at(4),
	});
	startNodeRun(db, nodeRunId, at(5));
	const owner = createActorConversation(db, {
		actor_id: `actor_runtime_exception_${suffix}`,
		actor_kind: "teammate",
		teammate_id: teammateId,
		conversation_id: `conversation_runtime_exception_${suffix}`,
		created_at: at(5),
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_runtime_exception_input_${suffix}`,
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "Run until the injected exception.",
			created_at: at(6),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: owner.conversation_id,
			input_item_id: input.item_id,
			actor_id: owner.actor_id,
			node_run_id: nodeRunId,
			execution_teammate_id: teammateId,
			created_at: at(6),
		});
	});
	startTurn(db, turnId, at(7));
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turnId,
		provider_id: "fake",
		model_id: "runtime-exception-model",
		created_at: at(8),
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_id: toolCallItemId,
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: `call_runtime_exception_${suffix}`,
					tool_id: toolId,
					arguments_json:
						toolId === "tool:user.input_request"
							? { prompt: "Wait for user." }
							: toolId === "tool:shell.exec"
								? { command: "fixture", mode: "background" }
								: { text: "fail later" },
				},
			},
		],
		terminal_at: at(9),
	});
	const source = {
		model_call_id: modelCallId,
		tool_call_item_id: toolCallItemId,
	};
	if (toolId === "tool:user.input_request") {
		startInputRequest(db, {
			tool_invocation_id: toolInvocationId,
			source,
			created_at: at(10),
		});
	} else {
		startToolInvocation(db, {
			tool_invocation_id: toolInvocationId,
			tool_id: toolId,
			source,
			created_at: at(10),
		});
	}
	return { db, flowRunId: flowRunId, nodeRunId, turnId, toolInvocationId };
}

function createStartedAgentRound(
	db: SessionDbHandle,
	suffix: string,
): {
	toolInvocationId: string;
	childActorId: string;
	childTurnId: string;
} {
	const { owner, toolInvocationId } = createStartedAgentTool(db, suffix);
	const childActorId = `actor_agent_child_${suffix}`;
	const childTurnId = `turn_agent_child_${suffix}`;
	createActorConversation(db, {
		actor_id: childActorId,
		actor_kind: "nimbling",
		parent_actor_id: owner.actorId,
		conversation_id: `conversation_agent_child_${suffix}`,
		created_at: at(23),
	});
	expect(
		spawnAgentChild(db, {
			agent_spawn_id: toolInvocationId,
			child_actor_id: childActorId,
			child_turn_id: childTurnId,
			child_input_item_id: `item_agent_child_input_${suffix}`,
			input: { kind: "agent.spawn_input", text: `agent ${suffix}` },
			created_at: at(24),
		}),
	).toEqual({ kind: "spawned", child_turn_id: childTurnId });
	startTurn(db, childTurnId, at(25));
	return { toolInvocationId, childActorId, childTurnId };
}

function createStartedModelTool(
	db: SessionDbHandle,
	suffix: string,
): {
	owner: { actorId: string; conversationId: string; turnId: string };
	modelCallId: string;
	sourceItemId: string;
	toolInvocationId: string;
} {
	const owner = createCaptainTurn(db, `ordinary_${suffix}`);
	const modelCallId = `model_call_ordinary_${suffix}`;
	const sourceItemId = `item_ordinary_call_${suffix}`;
	const toolInvocationId = `tool_invocation_ordinary_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turnId,
		provider_id: "fake",
		model_id: "ordinary-tool-fixture",
		created_at: at(20),
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_id: sourceItemId,
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: `call_ordinary_${suffix}`,
					tool_id: "tool:test.echo",
					arguments_json: { text: `ordinary ${suffix}` },
				},
			},
		],
		terminal_at: at(21),
	});
	startToolInvocation(db, {
		tool_invocation_id: toolInvocationId,
		tool_id: "tool:test.echo",
		source: { model_call_id: modelCallId, tool_call_item_id: sourceItemId },
		created_at: at(22),
	});
	return { owner, modelCallId, sourceItemId, toolInvocationId };
}

function createStartedAgentTool(
	db: SessionDbHandle,
	suffix: string,
): {
	owner: { actorId: string; conversationId: string; turnId: string };
	toolInvocationId: string;
} {
	const owner = createCaptainTurn(db, `agent_${suffix}`);
	const modelCallId = `model_call_agent_${suffix}`;
	const toolInvocationId = `tool_invocation_agent_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turnId,
		provider_id: "fake",
		model_id: "agent-fixture",
		created_at: at(20),
	});
	const response = completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_id: `item_agent_call_${suffix}`,
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: `call_agent_${suffix}`,
					tool_id: "tool:agent.spawn",
					arguments_json: { prompt: `agent ${suffix}` },
				},
			},
		],
		terminal_at: at(21),
	});
	startToolInvocation(db, {
		tool_invocation_id: toolInvocationId,
		tool_id: "tool:agent.spawn",
		source: {
			model_call_id: modelCallId,
			tool_call_item_id: response.item_ids[0] as string,
		},
		created_at: at(22),
	});
	return { owner, toolInvocationId };
}

function createRunningNode(
	db: SessionDbHandle,
	suffix: string,
	graphNodeId: "tool" | "typescript",
): { graphSnapshotId: string; flowRunId: string; nodeRunId: string } {
	const graphSnapshotId = `snapshot_${suffix}`;
	const flowRunId = `flow_${suffix}`;
	const nodeRunId = `node_${suffix}`;
	const graph = createGraphFixtureBuilder()
		.start("start")
		.toolNode("tool", { tool_name: "tool:test.direct", input: {} })
		.typeScriptNode("typescript", { code: "return 42" })
		.end("end")
		.edge("edge_start_tool", "start", "tool")
		.edge("edge_tool_ts", "tool", "typescript")
		.edge("edge_ts_end", "typescript", "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: `graph_${suffix}`,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(graph),
		created_at: at(5),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: at(6),
	});
	markFlowRunRunning(db, flowRunId, at(7));
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: at(8),
	});
	startNodeRun(db, nodeRunId, at(9));
	return { graphSnapshotId, flowRunId: flowRunId, nodeRunId };
}

function at(second: number): string {
	return `2026-09-04T10:00:${String(second).padStart(2, "0")}.000Z`;
}
