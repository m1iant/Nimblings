import { describe, expect, it } from "vitest";

import { readIntrospectionQuery } from "../../../../../storage/repositoryReaders/introspectionQuery";
import { modelCallRequestEventSeq } from "../../../../../storage/repositoryReaders/introspectionReadFacade";
import {
	readIntrospectionConversationsExactSync,
	readIntrospectionConversationTurnsExactSync,
} from "../../../../../storage/repositoryReaders/introspectionHistoryListReadPlans";

import {
	type JsonObject,
	type JsonValue,
	USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
} from "../../../../../core";
import {
	readConversationSync,
	readConversationTranscriptPageSync,
	readConversationTurnTranscriptSync,
	readOperationDetailSnapshot,
	applyQueuedCommand,
	closeConversation,
	completeModelCall,
	completeTurnWithAssistantOutput,
	createActorConversation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageIntrospectionReadFacade,
	ensureCaptainActorConversation,
	startModelCall,
	markFlowRunRunning,
	startNodeRun,
	startToolInvocation,
	startTurn,
	terminalizeTurn,
	submitCommand,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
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
import { prepareToolResultItemInTx } from "../../../../../storage/operations/toolResultItemWriter";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";
import {
	openTempSessionDb,
	reopenTempSessionDb,
} from "../../../../support/storage/tempSessionDbHooks";
import {
	expectPublicFailureTextAsRecorded,
	publicFailureTextAdversary,
} from "../../../../support/fixtures/publicFailureTextFixture.support";

describe("Fresh Conversation Introspection policy", () => {
	it("preserves recorded Model failure facts and bounded summaries across S and reopen", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_introspection_failure_text",
			conversation_id: "conversation_introspection_failure_text",
			title: "Failure text privacy",
			created_at: at(1),
		});
		const accepted = submitCommand(db, {
			client_command_id: "client_introspection_failure_text",
			command_type: "captain.send_message",
			conversation_id: "conversation_introspection_failure_text",
			input: { text: "Exercise the persisted failure boundary." },
			server_ids: {
				command_id: "command_introspection_failure_text",
				input_item_id: "item_introspection_failure_text",
			},
			now: at(2),
		});
		expect(accepted.kind).toBe("accepted");
		applyQueuedCommand(
			db,
			"command_introspection_failure_text",
			{ turn_id: "turn_introspection_failure_text" },
			at(3),
		);
		startTurn(db, "turn_introspection_failure_text", at(4));
		startModelCall(db, {
			model_call_id: "model_introspection_failure_text",
			turn_id: "turn_introspection_failure_text",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(5),
		});
		const adversary = publicFailureTextAdversary({
			prefix: "INTROSPECTION_FAILURE",
			projectRoot: db.session.project_root,
			dbPath: db.session.db_path,
		});
		completeModelCall(db, {
			model_call_id: "model_introspection_failure_text",
			outcome: "interrupted",
			stop_reason: adversary.text,
			error: {
				code: "provider_interrupted",
				message: adversary.text,
				retryable: false,
				provider_status: 499,
			},
			terminal_at: at(6),
		});
		const snapshotEventSeq = currentEventSeq(db);

		const fixed = await readOperationDetailSnapshot(
			db,
			"model_introspection_failure_text",
			snapshotEventSeq,
		);
		expect(fixed).toMatchObject({
			operation: { operation_status: "finished", outcome: "interrupted" },
			modelCall: {
				operation_status: "finished",
				outcome: "interrupted",
				stop_reason: expect.stringContaining(adversary.safeMarker),
			},
			modelResponse: { status: "interrupted" },
		});
		expectPublicFailureTextAsRecorded(JSON.stringify(fixed), adversary);
		const readBounded = async (snapshot = currentEventSeq(db)) => {
			const page = await createStorageIntrospectionReadFacade(db, {
				snapshotEventSeq: snapshot,
			}).listModelCalls!({
				filter: { model_call_id: "model_introspection_failure_text" },
				limit: 20,
				include_content: "none",
				include_debug_refs: false,
			});
			return Array.isArray(page)
				? page
				: (page as { items: readonly JsonValue[] }).items;
		};
		const bounded = await readBounded(snapshotEventSeq);
		expect(bounded).toHaveLength(1);
		const model = bounded[0] as JsonObject;
		expect(model).toMatchObject({
			operation_status: "finished",
			outcome: "interrupted",
			stop_reason: expect.stringContaining(adversary.safeMarker),
			stop_reason_omitted: true,
			stop_reason_omitted_chars: expect.any(Number),
		});
		expect((model.stop_reason as string).length).toBeLessThanOrEqual(
			USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
		);
		expect(model.stop_reason_omitted_chars).toBeGreaterThan(0);
		expectPublicFailureTextAsRecorded(JSON.stringify(bounded), adversary);
		const readSummary = () =>
			db.transaction((tx) =>
				readIntrospectionQuery(tx, snapshotEventSeq, {
					view: "models",
					model_call_id: "model_introspection_failure_text",
				}),
			);
		const summary = readSummary();
		expect(summary).toMatchObject({
			items: [
				expect.objectContaining({
					model_call_id: "model_introspection_failure_text",
					operation_status: "finished",
					outcome: "interrupted",
					error: expect.objectContaining({ available: true, complete: false }),
				}),
			],
		});
		expect(JSON.stringify(summary)).not.toContain(
			adversary.privateValues.at(-1),
		);
		createActorConversation(db, {
			actor_id: "actor_introspection_failure_text_later",
			actor_kind: "ordinary",
			parent_actor_id: "actor_introspection_failure_text",
			conversation_id: "conversation_introspection_failure_text_later",
			title: "Later write",
			created_at: at(20),
		});
		for (let reopen = 0; reopen < 2; reopen++) {
			expect(
				await readOperationDetailSnapshot(
					db,
					"model_introspection_failure_text",
					snapshotEventSeq,
				),
			).toEqual(fixed);
			expect(await readBounded()).toEqual(
				bounded.map((row) => ({
					...(row as JsonObject),
					view_boundary: {
						kind: "event_snapshot",
						event_seq: currentEventSeq(db),
					},
				})),
			);
			expect(await readBounded(snapshotEventSeq)).toEqual(bounded);
			expect(readSummary()).toEqual(summary);
			if (reopen === 0) db = await reopenTempSessionDb(db);
		}
	});

	it("bounds behavioral Conversation lists to 60 and retains an exact extra row at S", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_truncation_captain",
			conversation_id: "conversation_truncation_one",
			created_at: at(1),
		});
		for (let ordinal = 2; ordinal <= 62; ordinal++)
			createActorConversation(db, {
				actor_id: `actor_truncation_${ordinal}`,
				actor_kind: "ordinary",
				parent_actor_id: "actor_truncation_captain",
				conversation_id: `conversation_truncation_${ordinal}`,
				created_at: at(2),
			});
		const snapshot = currentEventSeq(db);
		const exact = db.transaction((tx) =>
			readIntrospectionConversationsExactSync(tx, {
				limit: 2,
				through_event_seq: snapshot,
			}),
		);
		expect(exact).toHaveLength(3); // Two visible candidates plus the actual continuation sentinel.
		const request = { view: "conversations" } as const;
		const bounded = db.transaction((tx) =>
			readIntrospectionQuery(tx, snapshot, request),
		);
		expect(bounded).toMatchObject({
			returned: 60,
			complete: false,
			scan_complete: false,
			items: expect.any(Array),
		});
		expect((bounded as JsonObject).items).toHaveLength(60);
		const filtered = db.transaction((tx) =>
			readIntrospectionQuery(tx, snapshot, {
				view: "conversations",
				filter: { conversation_id: "conversation_truncation_one" },
			}),
		);
		expect(filtered).toMatchObject({
			returned: 1,
			complete: true,
			scan_complete: true,
			items: [
				expect.objectContaining({
					conversation_id: "conversation_truncation_one",
				}),
			],
		});
		createActorConversation(db, {
			actor_id: "actor_truncation_later",
			actor_kind: "ordinary",
			parent_actor_id: "actor_truncation_captain",
			conversation_id: "conversation_truncation_later",
			created_at: at(3),
		});
		expect(
			db.transaction((tx) =>
				readIntrospectionConversationsExactSync(tx, {
					limit: 2,
					through_event_seq: snapshot,
				}),
			),
		).toEqual(exact);
		expect(
			db.transaction((tx) =>
				readIntrospectionConversationsExactSync(tx, {
					limit: 100,
					through_event_seq: snapshot,
				}),
			),
		).toHaveLength(62);
		expect(
			db.transaction((tx) => readIntrospectionQuery(tx, snapshot, request)),
		).toEqual(bounded);
	});

	it("filters mixed Fresh Conversations by the normalized lifecycle once", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_introspection_open",
			conversation_id: "conversation_introspection_open",
			title: "Open",
			created_at: at(1),
		});
		createActorConversation(db, {
			actor_id: "actor_introspection_closed",
			actor_kind: "ordinary",
			parent_actor_id: "actor_introspection_open",
			conversation_id: "conversation_introspection_closed",
			title: "Closed",
			created_at: at(2),
		});
		const snapshot = currentEventSeq(db);
		closeConversation(db, "conversation_introspection_closed", at(3));

		const readAt = (lifecycle: "open" | "closed", boundary: number) =>
			db.transaction((tx) =>
				readIntrospectionConversationsExactSync(tx, {
					filter: { lifecycle },
					limit: 20,
					through_event_seq: boundary,
				}),
			);
		expect(readAt("open", snapshot)).toHaveLength(2);
		expect(readAt("closed", snapshot)).toEqual([]);
		for (const lifecycle of ["open", "closed"] as const) {
			const rows = readAt(lifecycle, currentEventSeq(db));
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				conversation_id: `conversation_introspection_${lifecycle}`,
			});
			if (lifecycle === "closed")
				expect(rows[0]).toMatchObject({ closed_at: at(3) });
			else expect(rows[0]).not.toHaveProperty("closed_at");
		}
	});

	it("intersects Conversation candidate filters at S before limiting and retains the sentinel", async () => {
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
		const openS = currentEventSeq(db);
		closeConversation(db, "conversation_candidate_first", at(3));
		closeConversation(db, "conversation_candidate_second", at(4));
		closeConversation(db, "conversation_candidate_third", at(4));
		const closedS = currentEventSeq(db);
		createActorConversation(db, {
			actor_id: "actor_candidate_future", actor_kind: "ordinary",
			parent_actor_id: "actor_candidate_captain",
			conversation_id: "conversation_candidate_future", created_at: at(5),
		});
		const latest = currentEventSeq(db);
		const ids = (s: number, filter: Record<string, string | number>, limit = 100) =>
			db.transaction((tx) => readIntrospectionConversationsExactSync(tx, {
				through_event_seq: s, filter, limit,
			})).map((row) => row.conversation_id);
		const first = "conversation_candidate_first", second = "conversation_candidate_second";
		expect(ids(openS, { lifecycle: "open" })).toEqual(["conversation_candidate_captain", first, second, "conversation_candidate_third"]);
		expect(ids(closedS, { lifecycle: "closed" }, 1)).toEqual([first, second]);
		expect(ids(closedS, { lifecycle: "closed", after_event_seq: firstCreatedS }, 1)).toEqual([second, "conversation_candidate_third"]);
		expect(ids(openS, { lifecycle: "closed" })).toEqual([]);
		expect(ids(closedS, { conversation_id: first, lifecycle: "open" })).toEqual([]);
		expect(ids(openS, { conversation_id: first, owner_actor_id: "actor_candidate_first", lifecycle: "open" })).toEqual([first]);
		expect(ids(openS, { conversation_id: first, owner_actor_id: "actor_candidate_second" })).toEqual([]);
		expect(ids(latest, { conversation_id: "conversation_candidate_future", owner_actor_id: "actor_candidate_future" })).toEqual(["conversation_candidate_future"]);
		expect(ids(closedS, { conversation_id: "conversation_candidate_future", owner_actor_id: "actor_candidate_future" })).toEqual([]);
	});

	it("keeps Graph Turn Flow membership fixed at S across later writes and reopen", async () => {
		let db = await openTempSessionDb();
		const actor = ensureCaptainActorConversation(db, {
			actor_id: "actor_introspection_flow_turn",
			conversation_id: "conversation_introspection_flow_turn",
			title: "Graph Turn flow filter",
			created_at: at(1),
		});
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("first", {
				context_mode: "fresh",
				initial_prompt: "First",
			})
			.aiNode("second", {
				context_mode: "fresh",
				initial_prompt: "Second",
			})
			.end("end")
			.edge("edge_start_first", "start", "first")
			.edge("edge_first_second", "first", "second")
			.edge("edge_second_end", "second", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_introspection_flow_turn",
			graph_snapshot_id: "snapshot_introspection_flow_turn",
			graph_json: graphSnapshotDocument(graph),
			created_at: at(2),
		});
		createFlowRun(db, {
			flow_run_id: "flow_introspection_flow_turn",
			graph_snapshot_id: "snapshot_introspection_flow_turn",
			created_at: at(3),
		});
		markFlowRunRunning(db, "flow_introspection_flow_turn", at(4));
		createNodeRun(db, {
			node_run_id: "node_introspection_flow_turn_first",
			flow_run_id: "flow_introspection_flow_turn",
			graph_node_id: "first",
			status: "ready",
			created_at: at(5),
		});
		startNodeRun(db, "node_introspection_flow_turn_first", at(6));
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "item_introspection_flow_turn_first",
				conversation_id: actor.conversation_id,
				item_kind: "user_input",
				text_body: "First Graph Turn",
				created_at: at(7),
			});
			createTurnInTx(tx, {
				turn_id: "turn_introspection_flow_turn_first",
				conversation_id: actor.conversation_id,
				input_item_id: "item_introspection_flow_turn_first",
				actor_id: actor.actor_id,
				node_run_id: "node_introspection_flow_turn_first",
				created_at: at(7),
			});
		});
		startTurn(db, "turn_introspection_flow_turn_first", at(8));
		terminalizeTurn(db, {
			turn_id: "turn_introspection_flow_turn_first",
			status: "completed",
			terminal_at: at(9),
		});

		const capturedEventSeq = currentEventSeq(db);
		const readTurns = (
			snapshot: number,
			flowRunId = "flow_introspection_flow_turn",
		) =>
			db.transaction((tx) =>
				readIntrospectionConversationTurnsExactSync(tx, {
					filter: { flow_run_id: flowRunId },
					limit: 1,
					through_event_seq: snapshot,
				}),
			);
		const captured = readTurns(capturedEventSeq);
		expect(captured.map((row) => row.turn_id)).toEqual([
			"turn_introspection_flow_turn_first",
		]);
		createNodeRun(db, {
			node_run_id: "node_introspection_flow_turn_second",
			flow_run_id: "flow_introspection_flow_turn",
			graph_node_id: "second",
			status: "ready",
			created_at: at(10),
		});
		startNodeRun(db, "node_introspection_flow_turn_second", at(11));
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, {
				item_id: "item_introspection_flow_turn_second",
				conversation_id: actor.conversation_id,
				item_kind: "user_input",
				text_body: "Second Graph Turn",
				created_at: at(12),
			});
			createTurnInTx(tx, {
				turn_id: "turn_introspection_flow_turn_second",
				conversation_id: actor.conversation_id,
				input_item_id: "item_introspection_flow_turn_second",
				actor_id: actor.actor_id,
				node_run_id: "node_introspection_flow_turn_second",
				created_at: at(12),
			});
		});

		const current = readTurns(currentEventSeq(db));
		expect(current.map((row) => row.turn_id)).toEqual([
			"turn_introspection_flow_turn_first",
			"turn_introspection_flow_turn_second",
		]);
		expect(readTurns(currentEventSeq(db), "another_flow")).toEqual([]);
		expect(readTurns(capturedEventSeq)).toEqual(captured);
		db = await reopenTempSessionDb(db);
		expect(readTurns(capturedEventSeq)).toEqual(captured);
	});

	it("reads Conversation facts and transcript at captured S across later Turns and reopen", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_introspection_history",
			conversation_id: "conversation_introspection_history",
			title: "Immutable history",
			created_at: at(1),
		});
		completeCaptainTurn(db, {
			suffix: "captured",
			input: "CAPTURED_INPUT_BODY",
			output: "CAPTURED_OUTPUT_BODY",
			second: 2,
		});
		const snapshot = currentEventSeq(db);
		const readAt = () =>
			db.transaction((tx) => ({
				conversation: readConversationSync(
					tx,
					"conversation_introspection_history",
					snapshot,
				),
				page: readConversationTranscriptPageSync(
					tx,
					"conversation_introspection_history",
					{ through_event_seq: snapshot, turn_limit: 20 },
				),
				turn: readConversationTurnTranscriptSync(
					tx,
					"conversation_introspection_history",
					"turn_introspection_captured",
					{ through_event_seq: snapshot },
				),
				turns: readIntrospectionConversationTurnsExactSync(tx, {
					filter: { conversation_id: "conversation_introspection_history" },
					limit: 20,
					through_event_seq: snapshot,
				}),
			}));
		const captured = readAt();
		expect(captured.turns.map((row) => row.turn_id)).toEqual([
			"turn_introspection_captured",
		]);
		expect(captured.page?.turns).toHaveLength(1);
		expect(JSON.stringify(captured.turn)).toContain("CAPTURED_OUTPUT_BODY");
		expect(JSON.stringify(captured.page)).toContain("CAPTURED_INPUT_BODY");
		completeCaptainTurn(db, {
			suffix: "future",
			input: "FUTURE_INPUT_BODY_MUST_NOT_APPEAR",
			output: "FUTURE_OUTPUT_BODY_MUST_NOT_APPEAR",
			second: 10,
		});
		expect(
			JSON.stringify(
				readConversationTranscriptPageSync(
					db,
					"conversation_introspection_history",
				),
			),
		).toContain("FUTURE_OUTPUT_BODY_MUST_NOT_APPEAR");
		for (let reopen = 0; reopen < 2; reopen++) {
			expect(readAt()).toEqual(captured);
			expect(JSON.stringify(readAt())).not.toContain(
				"turn_introspection_future",
			);
			expect(JSON.stringify(readAt())).not.toContain(
				"FUTURE_INPUT_BODY_MUST_NOT_APPEAR",
			);
			expect(JSON.stringify(readAt())).not.toContain(
				"FUTURE_OUTPUT_BODY_MUST_NOT_APPEAR",
			);
			if (reopen === 0) db = await reopenTempSessionDb(db);
		}
	});

	it("reconstructs prompt history at the selected ModelCall request Event across later writes and reopen", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_prompt_boundary",
			conversation_id: "conversation_introspection_history",
			title: "Prompt request boundary",
			created_at: at(1),
		});
		completeCaptainTurn(db, {
			suffix: "prompt_prior",
			input: "PRIOR_INPUT",
			output: "PRIOR_OUTPUT",
			second: 2,
		});

		expect(
			submitCommand(db, {
				client_command_id: "client_prompt_selected",
				command_type: "captain.send_message",
				conversation_id: "conversation_introspection_history",
				input: { text: "CURRENT_INPUT" },
				server_ids: {
					command_id: "command_prompt_selected",
					input_item_id: "item_prompt_selected_input",
				},
				now: at(10),
			}),
		).toMatchObject({ kind: "accepted" });
		applyQueuedCommand(
			db,
			"command_prompt_selected",
			{ turn_id: "turn_prompt_selected" },
			at(11),
		);
		startTurn(db, "turn_prompt_selected", at(12));
		startModelCall(db, {
			model_call_id: "model_prompt_prior_call",
			turn_id: "turn_prompt_selected",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(13),
		});
		completeModelCall(db, {
			model_call_id: "model_prompt_prior_call",
			responses: [
				{
					item_id: "item_prompt_prior_tool_call",
					item_kind: "tool_call",
					json_body: {
						model_tool_call_id: "call_prompt_prior",
						tool_id: "tool:test.echo",
						arguments_json: { value: "PRIOR_TOOL_ARGUMENT" },
					},
				},
			],
			terminal_at: at(14),
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_prompt_prior",
			tool_id: "tool:test.echo",
			source: {
				model_call_id: "model_prompt_prior_call",
				tool_call_item_id: "item_prompt_prior_tool_call",
			},
			created_at: at(15),
		});
		const priorToolResultId = db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: "tool_prompt_prior",
				result: {
					ok: true,
					summary: "Prior Tool result.",
					structured: { value: "PRIOR_TOOL_RESULT" },
				},
				created_at: at(16),
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: "tool_prompt_prior",
				outcome: "success",
				prepared_result_item: prepared,
				terminal_at: at(16),
			});
			return prepared.item_id;
		});
		startTurn(db, "turn_prompt_selected", at(17));
		startModelCall(db, {
			model_call_id: "model_prompt_selected",
			turn_id: "turn_prompt_selected",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(18),
		});
		const requestEventSeq = (
			db.sqlite
				.prepare(`
					SELECT event_seq FROM events
					WHERE event_type='operation.starting' AND operation_id=?
				`)
				.get("model_prompt_selected") as { event_seq: number }
		).event_seq;
		completeModelCall(db, {
			model_call_id: "model_prompt_selected",
			responses: [
				{
					item_id: "item_prompt_selected_response",
					item_kind: "assistant_output",
					text_body: "OWN_RESPONSE_MUST_NOT_BE_REQUEST_HISTORY",
				},
			],
			terminal_at: at(19),
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: "turn_prompt_selected",
			status: "completed",
			assistant: {
				conversation_id: "conversation_introspection_history",
				text: "OWN_RESPONSE_MUST_NOT_BE_REQUEST_HISTORY",
				model_call_id: "model_prompt_selected",
			},
			terminal_at: at(20),
		});

		const readContext = () =>
			db.transaction((tx) =>
				readIntrospectionQuery(tx, currentEventSeq(db), {
					view: "context",
					model_call_id: "model_prompt_selected",
				}),
			);
		const readHistory = () =>
			db.transaction((tx) =>
				readConversationTranscriptPageSync(
					tx,
					"conversation_introspection_history",
					{
						through_event_seq: modelCallRequestEventSeq(
							tx,
							"model_prompt_selected",
						),
						turn_limit: 20,
					},
				),
			);
		const capturedHistory = readHistory();
		completeCaptainTurn(db, {
			suffix: "prompt_later",
			input: "LATER_READY_INPUT",
			output: "LATER_OUTPUT",
			second: 30,
		});
		expect(
			submitCommand(db, {
				client_command_id: "client_prompt_queued",
				command_type: "captain.send_message",
				conversation_id: "conversation_introspection_history",
				input: { text: "LATER_QUEUED_INPUT" },
				server_ids: {
					command_id: "command_prompt_queued",
					input_item_id: "item_prompt_queued",
				},
				now: at(40),
			}),
		).toMatchObject({ kind: "accepted" });

		const current = readContext();
		expect(current).toMatchObject({
			request_boundary: { kind: "event_snapshot", event_seq: requestEventSeq },
			configuration: { historical_configuration_available: false },
			unavailable: [
				"Full historical request messages",
				"Historical system prompt",
				"Historical tool schemas and model configuration",
			],
		});
		expect(current).not.toHaveProperty("related");
		const history = readHistory();
		const serialized = JSON.stringify(history);
		for (const included of [
			"item_introspection_input_prompt_prior",
			"item_introspection_output_prompt_prior",
			"item_prompt_selected_input",
			"item_prompt_prior_tool_call",
			priorToolResultId,
		]) {
			expect(serialized).toContain(included);
		}
		for (const excluded of [
			"item_prompt_selected_response",
			"OWN_RESPONSE_MUST_NOT_BE_REQUEST_HISTORY",
			"item_introspection_input_prompt_later",
			"LATER_READY_INPUT",
			"LATER_OUTPUT",
			"item_prompt_queued",
			"LATER_QUEUED_INPUT",
		]) {
			expect(serialized).not.toContain(excluded);
		}
		const orderedIds = [
			"item_introspection_input_prompt_prior",
			"item_introspection_output_prompt_prior",
			"item_prompt_selected_input",
			"item_prompt_prior_tool_call",
			priorToolResultId,
		];
		for (let index = 1; index < orderedIds.length; index += 1) {
			expect(serialized.indexOf(orderedIds[index] as string)).toBeGreaterThan(
				serialized.indexOf(orderedIds[index - 1] as string),
			);
		}
		expect(readHistory()).toEqual(capturedHistory);
		db = await reopenTempSessionDb(db);
		expect(readHistory()).toEqual(capturedHistory);
		expect(readContext()).toEqual(current);
	});

	it("reconstructs one re-readied Tool-loop Turn and historical open filters from immutable Events", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_introspection_tool_loop",
			conversation_id: "conversation_introspection_tool_loop",
			title: "Tool loop",
			created_at: at(1),
		});
		const accepted = submitCommand(db, {
			client_command_id: "client_introspection_tool_loop",
			command_type: "captain.send_message",
			conversation_id: "conversation_introspection_tool_loop",
			input: { text: "Use one tool" },
			server_ids: {
				command_id: "command_introspection_tool_loop",
				input_item_id: "item_introspection_tool_input",
			},
			now: at(2),
		});
		expect(accepted.kind).toBe("accepted");
		applyQueuedCommand(
			db,
			"command_introspection_tool_loop",
			{ turn_id: "turn_introspection_tool_loop" },
			at(3),
		);
		startTurn(db, "turn_introspection_tool_loop", at(4));
		startModelCall(db, {
			model_call_id: "model_introspection_tool_first",
			turn_id: "turn_introspection_tool_loop",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(5),
		});
		completeModelCall(db, {
			model_call_id: "model_introspection_tool_first",
			responses: [
				{
					item_id: "item_introspection_tool_call",
					item_kind: "tool_call",
					json_body: { path: "safe.txt" },
				},
			],
			terminal_at: at(6),
		});
		const toolCallBoundary = currentEventSeq(db);

		startToolInvocation(db, {
			tool_invocation_id: "tool_introspection_tool_loop",
			tool_id: "tool:file.read",
			source: {
				model_call_id: "model_introspection_tool_first",
				tool_call_item_id: "item_introspection_tool_call",
			},
			created_at: at(7),
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "tool_introspection_tool_loop", at(8)),
		);
		completeTestModelToolInvocation(db, {
			tool_invocation_id: "tool_introspection_tool_loop",
			result_item_id: "item_introspection_tool_result",
			tool_result: {
				ok: true,
				summary: "Read safe.txt.",
				modelText: '{"ok":true}',
				structured: { ok: true },
			},
			outcome: "success",
			terminal_at: at(9),
		});
		const toolCompleteBoundary = currentEventSeq(db);

		startTurn(db, "turn_introspection_tool_loop", at(10));
		startModelCall(db, {
			model_call_id: "model_introspection_tool_second",
			turn_id: "turn_introspection_tool_loop",
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: at(11),
		});
		const secondModelRunningBoundary = currentEventSeq(db);
		completeModelCall(db, {
			model_call_id: "model_introspection_tool_second",
			responses: [
				{
					item_id: "item_introspection_tool_final",
					item_kind: "assistant_output",
					text_body: "FUTURE_FINAL_MUST_NOT_LEAK",
				},
			],
			terminal_at: at(12),
		});
		completeTurnWithAssistantOutput(db, {
			turn_id: "turn_introspection_tool_loop",
			status: "completed",
			assistant: {
				conversation_id: "conversation_introspection_tool_loop",
				text: "FUTURE_FINAL_MUST_NOT_LEAK",
				model_call_id: "model_introspection_tool_second",
			},
			terminal_at: at(13),
		});
		closeConversation(db, "conversation_introspection_tool_loop", at(14));

		const atToolCall = historicalConversation(db, toolCallBoundary);
		expect(atToolCall).toMatchObject({
			conversation: { conversation_id: "conversation_introspection_tool_loop" },
			turns: [
				{
					turn: {
						turn_id: "turn_introspection_tool_loop",
						status: "running",
					},
				},
			],
		});
		expect(atToolCall?.conversation).not.toHaveProperty("closed_at");
		expect(JSON.stringify(atToolCall)).toContain(
			"item_introspection_tool_call",
		);
		expect(JSON.stringify(atToolCall)).not.toContain(
			"item_introspection_tool_result",
		);

		const afterTool = historicalConversation(db, toolCompleteBoundary);
		expect(afterTool).toMatchObject({
			turns: [
				{
					turn: {
						turn_id: "turn_introspection_tool_loop",
						status: "queued",
					},
					produced_items: expect.arrayContaining([
						expect.objectContaining({
							item_id: "item_introspection_tool_result",
						}),
					]),
				},
			],
		});

		const secondRunning = historicalConversation(
			db,
			secondModelRunningBoundary,
		);
		expect(secondRunning).toMatchObject({
			turns: [
				{
					turn: { status: "running" },
					active_model_call_id: "model_introspection_tool_second",
				},
			],
		});
		expect(JSON.stringify(secondRunning)).not.toContain(
			"FUTURE_FINAL_MUST_NOT_LEAK",
		);

		const historicalOpen = db.transaction((tx) =>
			readIntrospectionConversationsExactSync(tx, {
				filter: { lifecycle: "open" },
				limit: 20,
				through_event_seq: toolCallBoundary,
			}),
		);
		expect(historicalOpen).toEqual([
			expect.objectContaining({
				conversation_id: "conversation_introspection_tool_loop",
			}),
		]);
		expect(
			readConversationSync(db, "conversation_introspection_tool_loop"),
		).toMatchObject({ closed_at: at(14) });

		db = await reopenTempSessionDb(db);
		expect(historicalConversation(db, toolCallBoundary)).toEqual(atToolCall);
	});
});

function completeCaptainTurn(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	input: { suffix: string; input: string; output: string; second: number },
): void {
	const accepted = submitCommand(db, {
		client_command_id: `client_introspection_${input.suffix}`,
		command_type: "captain.send_message",
		conversation_id: "conversation_introspection_history",
		input: { text: input.input },
		server_ids: {
			command_id: `command_introspection_${input.suffix}`,
			input_item_id: `item_introspection_input_${input.suffix}`,
		},
		now: at(input.second),
	});
	if (accepted.kind !== "accepted")
		throw new Error("Command was not accepted.");
	applyQueuedCommand(
		db,
		`command_introspection_${input.suffix}`,
		{ turn_id: `turn_introspection_${input.suffix}` },
		at(input.second + 1),
	);
	startTurn(db, `turn_introspection_${input.suffix}`, at(input.second + 2));
	startModelCall(db, {
		model_call_id: `model_introspection_${input.suffix}`,
		turn_id: `turn_introspection_${input.suffix}`,
		provider_id: "fixture",
		model_id: "deterministic",
		created_at: at(input.second + 3),
	});
	completeModelCall(db, {
		model_call_id: `model_introspection_${input.suffix}`,
		responses: [
			{
				item_id: `item_introspection_output_${input.suffix}`,
				item_kind: "assistant_output",
				text_body: input.output,
			},
		],
		terminal_at: at(input.second + 4),
	});
	completeTurnWithAssistantOutput(db, {
		turn_id: `turn_introspection_${input.suffix}`,
		status: "completed",
		assistant: {
			conversation_id: "conversation_introspection_history",
			text: input.output,
			model_call_id: `model_introspection_${input.suffix}`,
		},
		terminal_at: at(input.second + 5),
	});
}

function at(second: number): string {
	return `2026-09-02T03:00:${String(second).padStart(2, "0")}.000Z`;
}

function currentEventSeq(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): number {
	return (
		db.sqlite
			.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
			.get() as { event_seq: number }
	).event_seq;
}

function historicalConversation(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	snapshotEventSeq: number,
) {
	return db.transaction((tx) =>
		readConversationTranscriptPageSync(
			tx,
			"conversation_introspection_tool_loop",
			{
				through_event_seq: snapshotEventSeq,
				turn_limit: 20,
			},
		),
	);
}
