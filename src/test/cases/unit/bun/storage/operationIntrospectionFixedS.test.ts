import { describe, expect, it } from "vitest";

import {
	readIntrospectionAgentsExactSync,
	listIntrospectionAgentSpawnsSync,
} from "../../../../../storage/repositoryReaders/introspectionHistoryListReadPlans";


import {
	AcceptedMessageCommandFactError,
	readAgentActorSync,
	readCommandDetailFactsSync,
	readCommandStateAtEventSync,
	readInputRequestStateAtEventSync,
	readOperationLifecycleAtEventSeqSync,
	readOperationStateAtEventSync,
	completeAgentChildRound,
	completeModelCall,
	completeToolInvocation,
	createActorConversation,
	readOperationDetailFacts,
	readLatestEventSeq,
	readOperationDetailSnapshot,
	spawnAgentChild,
	startInputRequest,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
	transitionActorLifecycle,
	type SessionDbHandle,
	type StorageTransaction,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../../storage/operations/operationWriter";
import {
	completeToolInvocationInTx,
} from "../../../../../storage/operations/toolInvocationWriter";
import { OperationDetailFactError } from "../../../../../storage/operations/operationDetailFactErrors";
import { prepareToolResultItemInTx } from "../../../../../storage/operations/toolResultItemWriter";
import {
	openTempSessionDb,
	reopenTempSessionDb,
} from "../../../../support/storage/tempSessionDbHooks";

describe("fixed-S Operation aggregate", () => {
	it("preserves ordinary read failures across historical state adapters and the Command wrapper", () => {
		for (const failure of [new Error("read failed"), new SyntaxError("invalid stored JSON")]) {
			const tx = {
				sqlite: { prepare() { throw failure; } },
			} as unknown as StorageTransaction;
			for (const read of [
				() => readOperationStateAtEventSync(tx, "operation", 0),
				() => readInputRequestStateAtEventSync(tx, "input", 0),
				() => readCommandStateAtEventSync(tx, "command", 0),
				() => readAgentActorSync(tx, "actor", 0),
				() => readOperationLifecycleAtEventSeqSync(tx, "operation", 0),
			]) {
				let caught: unknown;
				try { read(); } catch (error) { caught = error; }
				expect(caught).toBe(failure);
				expect(caught).not.toBeInstanceOf(OperationDetailFactError);
			}
			let caught: unknown;
			try { readCommandDetailFactsSync(tx, "command"); } catch (error) { caught = error; }
			expect(caught).toBeInstanceOf(AcceptedMessageCommandFactError);
			expect(caught).toMatchObject({
				code: "command_fact_invalid",
				message: `Command command facts are contradictory: ${failure.message}`,
			});
		}
	});

	it("binds membership and lifecycle to S and reopens structure-equal", async () => {
		let db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "fixed_direct");
		const beforeStarting = await readLatestEventSeq(db);

		startToolInvocation(db, {
			tool_invocation_id: "tool_fixed_direct",
			tool_id: "tool:test.direct",
			direct: { turn_id: owner.turnId, input: { query: "fixed" } },
			created_at: at(10),
		});
		const startingS = await readLatestEventSeq(db);
		db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "tool_fixed_direct", at(11)),
		);
		const runningS = await readLatestEventSeq(db);
		completeToolInvocation(db, {
			tool_invocation_id: "tool_fixed_direct",
			outcome: "success",
			result: { answer: 42 },
			terminal_at: at(12),
		});
		const terminalS = await readLatestEventSeq(db);

		expect(
			await readOperationDetailSnapshot(
				db,
				"tool_fixed_direct",
				beforeStarting,
			),
		).toBeNull();
		const starting = await readOperationDetailSnapshot(
			db,
			"tool_fixed_direct",
			startingS,
		);
		expect(starting).toMatchObject({
			view_boundary: { kind: "event_snapshot", event_seq: startingS },
			operation: {
				operation_status: "starting",
				created_at: at(10),
				updated_at: at(10),
			},
			toolInvocation: {
				source_kind: "direct_turn",
				input_json: { query: "fixed" },
				operation_artifact_ids: [],
			},
		});
		expect(starting?.toolInvocation?.result_json).toBeUndefined();
		expect(starting?.operation.terminal_at).toBeUndefined();

		const running = await readOperationDetailSnapshot(
			db,
			"tool_fixed_direct",
			runningS,
		);
		expect(running?.operation).toMatchObject({
			operation_status: "running",
			created_at: at(10),
			started_at: at(11),
			updated_at: at(11),
		});
		expect(running?.toolInvocation?.result_json).toBeUndefined();

		const terminal = await readOperationDetailSnapshot(
			db,
			"tool_fixed_direct",
			terminalS,
		);
		expect(terminal).toMatchObject({
			operation: {
				operation_status: "finished",
				outcome: "success",
				terminal_at: at(12),
			},
			toolInvocation: { result_json: { structured: { answer: 42 } } },
		});
		expect(await readOperationDetailFacts(db, "tool_fixed_direct")).toEqual(
			expect.objectContaining({
				view_boundary: { kind: "current_latest" },
				operation: expect.objectContaining({ operation_status: "finished" }),
			}),
		);

		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "later_item_fixed_direct",
				conversation_id: owner.conversationId,
				item_kind: "user_input",
				text_body: "later durable fact",
				created_at: at(13),
			});
		});
		expect(await readLatestEventSeq(db)).toBeGreaterThan(terminalS);
		db = await reopenTempSessionDb(db);
		expect(
			await readOperationDetailSnapshot(db, "tool_fixed_direct", startingS),
		).toEqual(starting);
		expect(
			await readOperationDetailSnapshot(db, "tool_fixed_direct", runningS),
		).toEqual(running);
		expect(
			await readOperationDetailSnapshot(db, "tool_fixed_direct", terminalS),
		).toEqual(terminal);
	});

	it("publishes Model response and normalized Tool result only at their terminal S", async () => {
		let db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "fixed_model");
		startModelCall(db, {
			model_call_id: "model_fixed_source",
			turn_id: owner.turnId,
			provider_id: "fake",
			model_id: "fixed",
			created_at: at(20),
		});
		const modelStartingS = await readLatestEventSeq(db);
		const response = completeModelCall(db, {
			model_call_id: "model_fixed_source",
			responses: [
				{ item_kind: "assistant_output", text_body: "ready" },
				{
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "fixed_call",
						tool_id: "tool:test.echo",
						arguments_json: { text: "fixed" },
					},
				},
			],
			terminal_at: at(21),
		});
		const modelTerminalS = await readLatestEventSeq(db);

		const modelBefore = await readOperationDetailSnapshot(
			db,
			"model_fixed_source",
			modelStartingS,
		);
		expect(modelBefore?.modelCall).toMatchObject({
			response_item_count: 0,
		});
		expect(modelBefore?.modelCall?.response_first_item_id).toBeUndefined();
		expect(modelBefore?.modelResponse).toBeUndefined();
		const modelAfter = await readOperationDetailSnapshot(
			db,
			"model_fixed_source",
			modelTerminalS,
		);
		expect(modelAfter).toMatchObject({
			modelCall: {
				response_first_item_id: response.item_ids[0],
				response_last_item_id: response.item_ids[1],
				response_item_count: 2,
			},
			modelResponse: {
				assistant_text: "ready",
				tool_calls: [{ tool_call_id: "fixed_call" }],
			},
		});

		startToolInvocation(db, {
			tool_invocation_id: "tool_fixed_model",
			tool_id: "tool:test.echo",
			source: {
				model_call_id: "model_fixed_source",
				tool_call_item_id: response.item_ids[1] as string,
			},
			created_at: at(22),
		});
		const toolStartingS = await readLatestEventSeq(db);
		db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: "tool_fixed_model",
				result: {
					ok: true,
					summary: "fixed result",
					structured: { echoed: "fixed" },
				},
				created_at: at(23),
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: "tool_fixed_model",
				outcome: "success",
				prepared_result_item: prepared,
				terminal_at: at(23),
			});
		});
		const toolTerminalS = await readLatestEventSeq(db);

		const toolBefore = await readOperationDetailSnapshot(
			db,
			"tool_fixed_model",
			toolStartingS,
		);
		expect(toolBefore?.toolInvocation).toMatchObject({
			source_kind: "model",
			source_model_call_id: "model_fixed_source",
			source_tool_call_item_id: response.item_ids[1],
			source_model_tool_call_id: "fixed_call",
			input_json: { text: "fixed" },
		});
		expect(toolBefore?.toolInvocation?.result).toBeUndefined();
		expect(toolBefore?.toolInvocation?.result_item_id).toBeUndefined();
		const toolAfter = await readOperationDetailSnapshot(
			db,
			"tool_fixed_model",
			toolTerminalS,
		);
		expect(toolAfter?.toolInvocation).toMatchObject({
			result: {
				ok: true,
				summary: "fixed result",
				structured: { echoed: "fixed" },
			},
		});

		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "later_item_fixed_model",
				conversation_id: owner.conversationId,
				item_kind: "user_input",
				text_body: "later durable fact",
				created_at: at(24),
			});
		});
		db = await reopenTempSessionDb(db);
		expect(
			await readOperationDetailSnapshot(
				db,
				"model_fixed_source",
				modelStartingS,
			),
		).toEqual(modelBefore);
		expect(
			await readOperationDetailSnapshot(
				db,
				"tool_fixed_model",
				toolStartingS,
			),
		).toEqual(toolBefore);
	});

	it("publishes the command-owned model Input answer only at its terminal Event and reopens exactly", async () => {
		let db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "fixed_input");
		startModelCall(db, {
			model_call_id: "model_fixed_input",
			turn_id: owner.turnId,
			provider_id: "fake",
			model_id: "fixed-input",
			created_at: at(20),
		});
		const response = completeModelCall(db, {
			model_call_id: "model_fixed_input",
			responses: [
				{
					item_id: "item_fixed_input_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_fixed_input",
						tool_id: "tool:user.input_request",
						arguments_json: {
							prompt: "Choose a fixed value.",
							answer_label: "Value",
						},
					},
				},
			],
			terminal_at: at(21),
		});
		startInputRequest(db, {
			tool_invocation_id: "input_request_fixed",
			source: {
				model_call_id: "model_fixed_input",
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: at(22),
		});
		const beforeTerminalS = await readLatestEventSeq(db);
		const before = await readOperationDetailSnapshot(
			db,
			"input_request_fixed",
			beforeTerminalS,
		);
		expect(before).toMatchObject({
			operation: { operation_status: "running" },
			toolInvocation: {
				tool_id: "tool:user.input_request",
				source_kind: "model",
				result_item_id: undefined,
				result: undefined,
			},
			inputRequest: {
				input_request_id: "input_request_fixed",
				status: "pending",
				question: "Choose a fixed value.",
			},
		});
		const answer = { answer: "fixed answer", records: [{ value: 1 }] };
		expect(
			submitCommand(db, {
				client_command_id: "client_fixed_input_answer",
				command_type: "input.answer",
				input_request_id: "input_request_fixed",
				answer,
				server_ids: {
					command_id: "command_fixed_input_answer",
					result_item_id: "item_fixed_input_result",
				},
				now: at(23),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		const terminalS = (
			db.sqlite
				.prepare(`
					SELECT event_seq FROM events
					WHERE event_type='operation.terminal' AND operation_id=?
				`)
				.get("input_request_fixed") as { event_seq: number }
		).event_seq;
		const operationTerminal = await readOperationDetailSnapshot(
			db,
			"input_request_fixed",
			terminalS,
		);
		expect(operationTerminal).toMatchObject({
			view_boundary: { kind: "event_snapshot", event_seq: terminalS },
			operation: { operation_status: "finished", outcome: "success" },
			inputRequest: { status: "pending" },
		});
		expect(operationTerminal?.toolInvocation?.result_item_id).toBeUndefined();
		expect(operationTerminal?.toolInvocation?.result).toBeUndefined();
		expect(operationTerminal?.inputRequest?.answer).toBeUndefined();
		const commandAppliedS = eventSeqFor(
			db,
			"command.applied",
			"command_fixed_input_answer",
			"subject_id",
		);
		const answered = await readOperationDetailSnapshot(
			db,
			"input_request_fixed",
			commandAppliedS,
		);
		expect(answered).toMatchObject({
			view_boundary: { kind: "event_snapshot", event_seq: commandAppliedS },
			operation: { operation_status: "finished", outcome: "success" },
			toolInvocation: {
				result_item_id: "item_fixed_input_result",
				result: {
					ok: true,
					summary: "User answered required input.",
					structured: {
						kind: "user.input_response",
						input_request_id: "input_request_fixed",
						response_message_id: "item_fixed_input_result",
						request_message_id: "item_fixed_input_call",
						tool_invocation_id: "input_request_fixed",
						request_model_call_id: "model_fixed_input",
						prompt: "Choose a fixed value.",
						answer_label: "Value",
						answer_text: '{"answer":"fixed answer","records":[{"value":1}]}',
					},
				},
			},
			inputRequest: {
				status: "answered",
				answer,
				answer_command_id: "command_fixed_input_answer",
				answer_result_kind: "conversation_item",
				answer_result_item_id: "item_fixed_input_result",
			},
		});
		expect(answered?.inputRequest).toMatchObject({
			input_request_id: "input_request_fixed",
			source_kind: "model_tool_call",
			status: "answered",
			question: "Choose a fixed value.",
			answer,
			answer_result_kind: "conversation_item",
		});
		expect(JSON.stringify(answered?.inputRequest)).not.toContain(
			"request_hash",
		);
		expect(JSON.stringify(answered?.inputRequest)).not.toContain("answer_json");

		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "later_item_fixed_input",
				conversation_id: owner.conversationId,
				item_kind: "user_input",
				text_body: "later fixed-S fact",
				created_at: at(24),
			});
		});
		db = await reopenTempSessionDb(db);
		expect(
			await readOperationDetailSnapshot(
				db,
				"input_request_fixed",
				beforeTerminalS,
			),
		).toEqual(before);
		expect(
			await readOperationDetailSnapshot(db, "input_request_fixed", terminalS),
		).toEqual(operationTerminal);
		expect(
			await readOperationDetailSnapshot(
				db,
				"input_request_fixed",
				commandAppliedS,
			),
		).toEqual(answered);
	});

	it("keeps a stopped model Input cancelled without inventing an answer across S and reopen", async () => {
		let db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "fixed_cancelled_input");
		startModelCall(db, {
			model_call_id: "model_fixed_cancelled_input",
			turn_id: owner.turnId,
			provider_id: "fake",
			model_id: "fixed-input",
			created_at: at(20),
		});
		const response = completeModelCall(db, {
			model_call_id: "model_fixed_cancelled_input",
			responses: [
				{
					item_id: "item_fixed_cancelled_input_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_fixed_cancelled_input",
						tool_id: "tool:user.input_request",
						arguments_json: { prompt: "Wait for cancellation." },
					},
				},
			],
			terminal_at: at(21),
		});
		startInputRequest(db, {
			tool_invocation_id: "input_request_fixed_cancelled",
			source: {
				model_call_id: "model_fixed_cancelled_input",
				tool_call_item_id: response.item_ids[0] as string,
			},
			created_at: at(22),
		});
		const pendingS = await readLatestEventSeq(db);
		const pending = await readOperationDetailSnapshot(
			db,
			"input_request_fixed_cancelled",
			pendingS,
		);
		expect(pending).toMatchObject({
			operation: { operation_status: "running" },
			inputRequest: {
				status: "pending",
				question: "Wait for cancellation.",
			},
		});

		expect(
			submitCommand(db, {
				client_command_id: "client_fixed_cancelled_input_stop",
				command_type: "conversation.interrupt",
				conversation_id: owner.conversationId,
				expected_turn_id: owner.turnId,
				server_ids: { command_id: "command_fixed_cancelled_input_stop" },
				now: at(23),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		const cancelledS = eventSeqFor(
			db,
			"operation.terminal",
			"input_request_fixed_cancelled",
			"operation_id",
		);
		const cancelled = await readOperationDetailSnapshot(
			db,
			"input_request_fixed_cancelled",
			cancelledS,
		);
		expect(cancelled).toMatchObject({
			operation: {
				operation_status: "finished",
				outcome: "interrupted",
				terminal_at: at(23),
			},
			toolInvocation: {
				result: undefined,
				result_item_id: undefined,
			},
			inputRequest: {
				status: "cancelled",
				cancelled_at: at(23),
			},
		});
		expect(cancelled?.inputRequest?.answer).toBeUndefined();
		expect(cancelled?.inputRequest?.answer_command_id).toBeUndefined();
		expect(
			await readOperationDetailFacts(
				db,
				"input_request_fixed_cancelled",
			),
		).toEqual(
			expect.objectContaining({
				operation: expect.objectContaining({ outcome: "interrupted" }),
				inputRequest: expect.objectContaining({ status: "cancelled" }),
			}),
		);

		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "later_item_fixed_cancelled_input",
				conversation_id: owner.conversationId,
				item_kind: "user_input",
				text_body: "later fact after cancellation",
				created_at: at(24),
			});
		});
		db = await reopenTempSessionDb(db);
		expect(
			await readOperationDetailSnapshot(
				db,
				"input_request_fixed_cancelled",
				pendingS,
			),
		).toEqual(pending);
		expect(
			await readOperationDetailSnapshot(
				db,
				"input_request_fixed_cancelled",
				cancelledS,
			),
		).toEqual(cancelled);
	});

	it("publishes an exact Agent handoff only at the terminal Event boundary", async () => {
		let db = await openTempSessionDb();
		const agent = createStartedAgentRound(db, "fixed_agent");
		const beforeTerminalS = await readLatestEventSeq(db);
		const handoff = {
			kind: "agent.result",
			text: "fixed-S agent result",
			child_actor_id: agent.childActorId,
			child_turn_id: agent.childTurnId,
		};
		completeAgentChildRound(db, {
			agent_spawn_id: agent.toolInvocationId,
			child_turn_id: agent.childTurnId,
			result: handoff,
			result_item_id: "item_fixed_agent_result",
			terminal_at: at(29),
		});
		const terminalS = await readLatestEventSeq(db);

		const before = await readOperationDetailSnapshot(
			db,
			agent.toolInvocationId,
			beforeTerminalS,
		);
		expect(before?.toolInvocation?.result).toBeUndefined();
		expect(before?.toolInvocation?.result_item_id).toBeUndefined();
		const terminal = await readOperationDetailSnapshot(
			db,
			agent.toolInvocationId,
			terminalS,
		);
		expect(terminal).toMatchObject({
			view_boundary: { kind: "event_snapshot", event_seq: terminalS },
			operation: {
				operation_status: "finished",
				outcome: "success",
			},
			toolInvocation: {
				result_item_id: "item_fixed_agent_result",
				result: {
					ok: true,
					summary: "fixed-S agent result",
					structured: handoff,
				},
			},
		});

		db = await reopenTempSessionDb(db);
		expect(
			await readOperationDetailSnapshot(
				db,
				agent.toolInvocationId,
				beforeTerminalS,
			),
		).toEqual(before);
		expect(
			await readOperationDetailSnapshot(db, agent.toolInvocationId, terminalS),
		).toEqual(terminal);
	});

	it("binds Actor and AgentSpawn membership, lifecycle, ordering, and subtype publication to Events", async () => {
		let db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "agent_history");
		const readAgents = (snapshot: number, childrenOnly = true) =>
			db.transaction((tx) =>
				readIntrospectionAgentsExactSync(tx, {
					limit: 20,
					through_event_seq: snapshot,
					...(childrenOnly
						? { filter: { parent_actor_id: owner.actorId } }
						: {}),
				}),
			);
		const readSpawns = (snapshot: number) =>
			db.transaction((tx) =>
				listIntrospectionAgentSpawnsSync(tx, {
					limit: 20,
					through_event_seq: snapshot,
					filter: { parent_actor_id: owner.actorId },
				}),
			);
		const beforeChildrenS = await readLatestEventSeq(db);
		const first = admitAgentRound(db, owner, "history_first", 10);
		expect(readAgents(beforeChildrenS, false)).toEqual([
			expect.objectContaining({
				actor_id: owner.actorId,
				child_count: 0,
			}),
		]);
		expect(readSpawns(beforeChildrenS)).toEqual([]);
		expect(readAgents(first.beforeAdmissionS)).toEqual([
			expect.objectContaining({
				actor_id: first.childActorId,
				primary_conversation_id: first.childConversationId,
				child_count: 0,
				created_event_seq: first.actorAdmissionS,
			}),
		]);
		expect(readSpawns(first.beforeAdmissionS)).toEqual([]);
		expect(
			await readOperationDetailSnapshot(
				db,
				first.toolInvocationId,
				first.beforeAdmissionS,
			),
		).not.toHaveProperty("agentSpawn");
		const capturedAgents = readAgents(first.admissionS);
		// The whole Agent row, lifecycle and updated_at included, must stay as it was at S
		// after the Actor is closed later (checked again below).
		const historicalAgentFacts = (snapshot: number) => readAgents(snapshot);
		const capturedAgentFacts = historicalAgentFacts(first.admissionS);
		const capturedSpawns = readSpawns(first.admissionS);
		expect(capturedAgents).toEqual([
			expect.objectContaining({
				actor_id: first.childActorId,
				active_turn_id: first.childTurnId,
			}),
		]);
		expect(readAgents(await readLatestEventSeq(db))).toEqual([
			expect.objectContaining({
				actor_id: first.childActorId,
				lifecycle: "active",
				updated_at: at(13),
			}),
		]);
		expect(capturedSpawns).toEqual([
			expect.objectContaining({
				agent_spawn_id: first.toolInvocationId,
				child_actor_id: first.childActorId,
				child_turn_id: first.childTurnId,
				child_turn_status: "queued",
				created_event_seq: first.admissionS,
				created_at: at(14),
			}),
		]);
		expect(
			await readOperationDetailSnapshot(
				db,
				first.toolInvocationId,
				first.admissionS,
			),
		).toMatchObject({
			agentSpawn: {
				agent_spawn_id: first.toolInvocationId,
				child_actor_id: first.childActorId,
				child_turn_id: first.childTurnId,
				child_turn_status: "queued",
				child_created_at: at(14),
			},
		});
		expect(readSpawns(first.runningS)).toEqual([
			expect.objectContaining({
				child_turn_status: "running",
				child_started_at: at(15),
			}),
		]);
		completeAgentChildRound(db, {
			agent_spawn_id: first.toolInvocationId,
			child_turn_id: first.childTurnId,
			result: {
				kind: "agent.result",
				text: "first historical handoff",
				child_actor_id: first.childActorId,
				child_turn_id: first.childTurnId,
			},
			result_item_id: "item_agent_history_first_result",
			terminal_at: at(16),
		});
		const firstTerminalS = eventSeqFor(
			db,
			"operation.terminal",
			first.toolInvocationId,
			"operation_id",
		);
		const terminal = await readOperationDetailSnapshot(
			db,
			first.toolInvocationId,
			firstTerminalS,
		);
		expect(terminal).toMatchObject({
			operation: { operation_status: "finished", outcome: "success" },
			agentSpawn: { child_turn_status: "completed", child_terminal_at: at(16) },
		});
		transitionActorLifecycle(db, {
			actor_id: first.childActorId,
			lifecycle: "closed",
			terminal_at: at(17),
		});
		startTurn(db, owner.turnId, at(18));
		const second = admitAgentRound(db, owner, "history_second", 20);
		completeAgentChildRound(db, {
			agent_spawn_id: second.toolInvocationId,
			child_turn_id: second.childTurnId,
			result: {
				kind: "agent.result",
				text: "second historical handoff",
				child_actor_id: second.childActorId,
				child_turn_id: second.childTurnId,
			},
			result_item_id: "item_agent_history_second_result",
			terminal_at: at(26),
		});
		const currentS = await readLatestEventSeq(db);
		expect(readAgents(currentS)).toEqual([
			expect.objectContaining({
				actor_id: first.childActorId,
				lifecycle: "closed",
				updated_at: at(17),
			}),
			expect.objectContaining({ actor_id: second.childActorId }),
		]);
		expect(readSpawns(currentS)).toEqual([
			expect.objectContaining({ agent_spawn_id: first.toolInvocationId }),
			expect.objectContaining({ agent_spawn_id: second.toolInvocationId }),
		]);
		for (let reopen = 0; reopen < 2; reopen++) {
			expect(historicalAgentFacts(first.admissionS)).toEqual(
				capturedAgentFacts,
			);
			expect(readSpawns(first.admissionS)).toEqual(capturedSpawns);
			expect(
				await readOperationDetailSnapshot(
					db,
					first.toolInvocationId,
					firstTerminalS,
				),
			).toEqual(terminal);
			if (reopen === 0) db = await reopenTempSessionDb(db);
		}
	});

	it("reads an Agent's lifecycle and updated_at as they were at an older S", async () => {
		const db = await openTempSessionDb();
		const owner = createCaptainTurn(db, "known_agent_history");
		const child = createActorConversation(db, {
			actor_id: "actor_known_history_child",
			actor_kind: "ordinary",
			parent_actor_id: owner.actorId,
			conversation_id: "conversation_known_history_child",
			created_at: at(20),
		});
		const snapshot = await readLatestEventSeq(db);
		transitionActorLifecycle(db, {
			actor_id: child.actor_id,
			lifecycle: "closed",
			terminal_at: at(21),
		});
		expect(
			db.transaction((tx) =>
				readIntrospectionAgentsExactSync(tx, {
					filter: { actor_id: child.actor_id },
					limit: 1,
					through_event_seq: snapshot,
				}),
			),
		).toEqual([
			expect.objectContaining({
				actor_id: child.actor_id,
				lifecycle: "active",
				updated_at: at(20),
			}),
		]);
		const latest = await readLatestEventSeq(db);
		expect(
			db.transaction((tx) =>
				readIntrospectionAgentsExactSync(tx, {
					filter: { actor_id: child.actor_id },
					limit: 1,
					through_event_seq: latest,
				}),
			),
		).toEqual([
			expect.objectContaining({
				actor_id: child.actor_id,
				lifecycle: "closed",
				updated_at: at(21),
			}),
		]);
	});

	it("intersects Agent identity and lifecycle candidates at S before limiting and retains the sentinel", async () => {
		const db = await openTempSessionDb();
		createActorConversation(db, {
			actor_id: "actor_candidate_captain", actor_kind: "captain",
			conversation_id: "conversation_candidate_captain", created_at: at(1),
		});
		let firstCreatedS = 0;
		for (const suffix of ["first", "second", "third"]) {
			createActorConversation(db, {
				actor_id: `actor_candidate_${suffix}`, actor_kind: "ordinary",
				parent_actor_id: "actor_candidate_captain",
				conversation_id: `conversation_candidate_${suffix}`, created_at: at(2),
			});
			if (suffix === "first") firstCreatedS = currentEventSeq(db);
		}
		const activeS = currentEventSeq(db);
		for (const suffix of ["first", "second", "third"]) transitionActorLifecycle(db, {
			actor_id: `actor_candidate_${suffix}`, lifecycle: "closed", terminal_at: at(3),
		});
		const closedS = currentEventSeq(db);
		transitionActorLifecycle(db, { actor_id: "actor_candidate_first", lifecycle: "archived", terminal_at: at(4) });
		createActorConversation(db, {
			actor_id: "actor_candidate_future", actor_kind: "ordinary",
			parent_actor_id: "actor_candidate_captain",
			conversation_id: "conversation_candidate_future", created_at: at(5),
		});
		const latest = currentEventSeq(db);
		const ids = (s: number, filter: Record<string, string | number>, limit = 100) =>
			db.transaction((tx) => readIntrospectionAgentsExactSync(tx, {
				through_event_seq: s, filter, limit,
			})).map((row) => row.actor_id);
		const first = "actor_candidate_first", second = "actor_candidate_second";
		expect(ids(activeS, { actor_kind: "ordinary", lifecycle: "active" }, 1)).toEqual([first, second]);
		expect(ids(activeS, { actor_kind: "ordinary", lifecycle: "active", after_event_seq: firstCreatedS }, 1)).toEqual([second, "actor_candidate_third"]);
		expect(ids(closedS, { parent_actor_id: "actor_candidate_captain", lifecycle: "closed" }, 1)).toEqual([first, second]);
		expect(ids(latest, { lifecycle: "archived" })).toEqual([first]);
		expect(ids(latest, { lifecycle: "closed" })).toEqual([second, "actor_candidate_third"]);
		expect(ids(closedS, { actor_id: first, parent_actor_id: "actor_candidate_captain", actor_kind: "ordinary", lifecycle: "closed" })).toEqual([first]);
		expect(ids(closedS, { actor_id: first, lifecycle: "archived" })).toEqual([]);
		expect(ids(closedS, { actor_id: first, parent_actor_id: second })).toEqual([]);
		expect(ids(closedS, { actor_id: first, actor_kind: "captain" })).toEqual([]);
		expect(ids(latest, { actor_id: "actor_candidate_future", lifecycle: "active" })).toEqual(["actor_candidate_future"]);
		expect(ids(closedS, { actor_id: "actor_candidate_future", lifecycle: "active" })).toEqual([]);
		expect(ids(activeS, { lifecycle: "closed" })).toEqual([]);
		expect(ids(activeS, { lifecycle: "not_a_lifecycle" })).toEqual([]);
	});

	it("rejects malformed or future S and keeps another Session absent", async () => {
		const db = await openTempSessionDb();
		const other = await openTempSessionDb();
		const owner = createCaptainTurn(db, "fixed_reject");
		startToolInvocation(db, {
			tool_invocation_id: "tool_session_local",
			tool_id: "tool:test.local",
			direct: { turn_id: owner.turnId, input: null },
			created_at: at(30),
		});
		const currentS = await readLatestEventSeq(db);

		await expect(
			readOperationDetailSnapshot(db, "tool_session_local", -1),
		).rejects.toBeInstanceOf(OperationDetailFactError);
		await expect(
			readOperationDetailSnapshot(
				db,
				"tool_session_local",
				currentS + 1,
			),
		).rejects.toMatchObject({ code: "operation_snapshot_out_of_range" });
		await expect(
			readOperationDetailSnapshot(other, "tool_session_local", 0),
		).resolves.toBeNull();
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
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Run fixed-S fixture.",
			created_at: at(2),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: input.item_id,
			actor_id: actorId,
			created_at: at(3),
		});
	});
	startTurn(db, turnId, at(4));
	return { actorId, conversationId, turnId };
}

function admitAgentRound(
	db: SessionDbHandle,
	owner: { actorId: string; conversationId: string; turnId: string },
	suffix: string,
	second: number,
): {
	toolInvocationId: string;
	childActorId: string;
	childConversationId: string;
	childTurnId: string;
	actorAdmissionS: number;
	beforeAdmissionS: number;
	admissionS: number;
	runningS: number;
} {
	const modelCallId = `model_call_${suffix}`;
	const toolInvocationId = `tool_invocation_${suffix}`;
	const childActorId = `actor_child_${suffix}`;
	const childConversationId = `conversation_child_${suffix}`;
	const childTurnId = `turn_child_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turnId,
		provider_id: "fake",
		model_id: "fixed-agent-history",
		created_at: at(second),
	});
	const response = completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_id: `item_call_${suffix}`,
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: `call_${suffix}`,
					tool_id: "tool:agent.spawn",
					arguments_json: { prompt: `Run ${suffix}.` },
				},
			},
		],
		terminal_at: at(second + 1),
	});
	startToolInvocation(db, {
		tool_invocation_id: toolInvocationId,
		tool_id: "tool:agent.spawn",
		source: {
			model_call_id: modelCallId,
			tool_call_item_id: response.item_ids[0] as string,
		},
		created_at: at(second + 2),
	});
	createActorConversation(db, {
		actor_id: childActorId,
		actor_kind: "nimbling",
		parent_actor_id: owner.actorId,
		conversation_id: childConversationId,
		created_at: at(second + 3),
	});
	const actorAdmissionS = eventSeqFor(
		db,
		"actor.created",
		childActorId,
		"subject_id",
	);
	const beforeAdmissionS = currentEventSeq(db);
	expect(
		spawnAgentChild(db, {
			agent_spawn_id: toolInvocationId,
			child_actor_id: childActorId,
			child_turn_id: childTurnId,
			child_input_item_id: `item_child_input_${suffix}`,
			input: { kind: "agent.spawn_input", text: `Run ${suffix}.` },
			created_at: at(second + 4),
		}),
	).toEqual({ kind: "spawned", child_turn_id: childTurnId });
	const admissionS = eventSeqFor(db, "turn.ready", childTurnId, "subject_id");
	startTurn(db, childTurnId, at(second + 5));
	return {
		toolInvocationId,
		childActorId,
		childConversationId,
		childTurnId,
		actorAdmissionS,
		beforeAdmissionS,
		admissionS,
		runningS: currentEventSeq(db),
	};
}

function currentEventSeq(db: SessionDbHandle): number {
	const row = db.sqlite
		.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
		.get() as { event_seq: number };
	return row.event_seq;
}

function eventSeqFor(
	db: SessionDbHandle,
	eventType: string,
	identity: string,
	identityColumn: "operation_id" | "subject_id",
): number {
	const statement =
		identityColumn === "operation_id"
			? "SELECT event_seq FROM events WHERE event_type=? AND operation_id=? ORDER BY event_seq LIMIT 1"
			: "SELECT event_seq FROM events WHERE event_type=? AND subject_id=? ORDER BY event_seq LIMIT 1";
	const row = db.sqlite.prepare(statement).get(eventType, identity) as
		| { event_seq: number }
		| undefined;
	if (!row) {
		throw new Error(`Missing ${eventType} Event for ${identity}.`);
	}
	return row.event_seq;
}

function createStartedAgentRound(
	db: SessionDbHandle,
	suffix: string,
): {
	toolInvocationId: string;
	childActorId: string;
	childTurnId: string;
} {
	const owner = createCaptainTurn(db, suffix);
	const modelCallId = `model_call_${suffix}`;
	const toolInvocationId = `tool_invocation_${suffix}`;
	const childActorId = `actor_child_${suffix}`;
	const childTurnId = `turn_child_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turnId,
		provider_id: "fake",
		model_id: "fixed-agent",
		created_at: at(20),
	});
	const response = completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_id: `item_call_${suffix}`,
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: `call_${suffix}`,
					tool_id: "tool:agent.spawn",
					arguments_json: { prompt: "Run fixed-S child." },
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
	createActorConversation(db, {
		actor_id: childActorId,
		actor_kind: "nimbling",
		parent_actor_id: owner.actorId,
		conversation_id: `conversation_child_${suffix}`,
		created_at: at(23),
	});
	expect(
		spawnAgentChild(db, {
			agent_spawn_id: toolInvocationId,
			child_actor_id: childActorId,
			child_turn_id: childTurnId,
			child_input_item_id: `item_child_input_${suffix}`,
			input: { kind: "agent.spawn_input", text: "Run fixed-S child." },
			created_at: at(24),
		}),
	).toEqual({ kind: "spawned", child_turn_id: childTurnId });
	startTurn(db, childTurnId, at(25));
	return { toolInvocationId, childActorId, childTurnId };
}

function at(second: number): string {
	return `2026-09-04T11:00:${String(second).padStart(2, "0")}.000Z`;
}
