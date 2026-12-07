import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	cancelQueuedCommand,
	closeConversation,
	completeModelCall,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	ensureCaptainActorConversation,
	interruptSettledTurnForRecovery,
	readAcceptedMessageDetailFactsSync,
	readCommandDetailFactsSync,
	markFlowRunRunning,
	startInputRequest,
	startModelCall,
	startNodeRun,
	submitCommand,
	submitCommandWithAcceptedUserInputArtifacts,
	terminalizeTurn,
	type CommandType,
	type SessionDbHandle,
} from "../../../../../storage";
import { interruptSettledFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support/builders/graphSnapshotDocument";
import {
	createRunningTestTurnOwner,
	publishTestArtifact,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const at = (second: number) =>
	`2026-09-05T08:00:${String(second).padStart(2, "0")}.000Z`;

describe("normalized accepted Message and Command facts", () => {
	it("resolves only an accepted user Item and never exposes admission hashes", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "message_actor",
			conversation_id: "message_conversation",
			created_at: at(1),
		});
		const accepted = submitCommand(db, {
			client_command_id: "message_client",
			command_type: "captain.send_message",
			conversation_id: "message_conversation",
			input: { json: { branch: ["left", 2, true] } },
			server_ids: {
				command_id: "message_command",
				input_item_id: "message_item",
			},
			now: at(2),
		});
		expect(accepted).toMatchObject({ kind: "accepted" });

		const message = readAcceptedMessageDetailFactsSync(db, "message_item");
		expect(message).toMatchObject({
			message_id: "message_item",
			conversation_id: "message_conversation",
			body: {
				kind: "json",
				preview: '{"branch":["left",2,true]}',
				truncated: false,
			},
			command: {
				command_id: "message_command",
				command_type: "captain.send_message",
				status: "queued",
				queue_position: 1,
				target: {
					kind: "conversation_send",
					conversation_id: "message_conversation",
					input_item_id: "message_item",
				},
			},
		});
		const serialized = JSON.stringify(message);
		expect(serialized).not.toContain("request_hash");
		expect(serialized).not.toContain("client_command_id");
		expect(serialized).not.toContain("failure_json");

		expect(
			submitCommand(db, {
				client_command_id: "message_client",
				command_type: "captain.send_message",
				conversation_id: "message_conversation",
				input: { text: "different" },
				now: at(3),
			}),
		).toMatchObject({ kind: "conflict" });
		expect(readAcceptedMessageDetailFactsSync(db, "different")).toBeNull();

		closeConversation(db, "message_conversation", at(4));
		expect(
			submitCommand(db, {
				client_command_id: "rejected_client",
				command_type: "captain.send_message",
				conversation_id: "message_conversation",
				input: { text: "rejected" },
				server_ids: {
					command_id: "rejected_command",
					input_item_id: "rejected_item",
				},
				now: at(5),
			}),
		).toMatchObject({ kind: "rejected" });
		expect(readAcceptedMessageDetailFactsSync(db, "rejected_item")).toBeNull();
		expect(readCommandDetailFactsSync(db, "rejected_command")).toBeNull();
	});

	it("does not back-project Item acceptance, the applied Turn, or later Turn state", async () => {
		let db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "fixed_actor",
			conversation_id: "fixed_conversation",
			created_at: at(1),
		});
		submitCommand(db, {
			client_command_id: "fixed_client",
			command_type: "captain.send_message",
			conversation_id: "fixed_conversation",
			input: { text: "fixed body" },
			server_ids: {
				command_id: "fixed_command",
				input_item_id: "fixed_item",
			},
			now: at(2),
		});
		const itemPublication = eventSeq(db, "conversation_item", "fixed_item", "conversation_item.published");
		const acceptedSeq = eventSeq(db, "command", "fixed_command", "command.accepted");
		expect(acceptedSeq).toBe(itemPublication + 1);
		expect(
			readAcceptedMessageDetailFactsSync(db, "fixed_item", {
				kind: "event_snapshot",
				event_seq: itemPublication,
			}),
		).toBeNull();
		const acceptedSnapshot = readAcceptedMessageDetailFactsSync(
			db,
			"fixed_item",
			{ kind: "event_snapshot", event_seq: acceptedSeq },
		);
		expect(acceptedSnapshot).toMatchObject({
			command: { status: "queued", queue_position: 1 },
		});
		expect(acceptedSnapshot).not.toHaveProperty("turn");

		applyQueuedCommand(
			db,
			"fixed_command",
			{ turn_id: "fixed_turn" },
			at(3),
		);
		const appliedSeq = eventSeq(db, "command", "fixed_command", "command.applied");
		const beforeApplied = readAcceptedMessageDetailFactsSync(db, "fixed_item", {
			kind: "event_snapshot",
			event_seq: appliedSeq - 1,
		});
		expect(beforeApplied).toMatchObject({ command: { status: "queued" } });
		expect(beforeApplied).not.toHaveProperty("turn");
		const atApplied = readAcceptedMessageDetailFactsSync(db, "fixed_item", {
			kind: "event_snapshot",
			event_seq: appliedSeq,
		});
		expect(atApplied).toMatchObject({
			command: {
				status: "applied",
				effect: { kind: "turn", turn_id: "fixed_turn" },
			},
			turn: { turn_id: "fixed_turn", status: "queued" },
		});

		db = await reopenTempSessionDb(db);
		expect(
			readAcceptedMessageDetailFactsSync(db, "fixed_item", {
				kind: "event_snapshot",
				event_seq: acceptedSeq,
			}),
		).toEqual(acceptedSnapshot);
		expect(
			readAcceptedMessageDetailFactsSync(db, "fixed_item", {
				kind: "event_snapshot",
				event_seq: appliedSeq,
			}),
		).toEqual(atApplied);
	});

	it("derives FIFO position at the selected boundary without later successors", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "fifo_actor",
			conversation_id: "fifo_conversation",
			created_at: at(1),
		});
		for (const ordinal of [1, 2, 3]) {
			submitCommand(db, {
				client_command_id: `fifo_client_${ordinal}`,
				command_type: "captain.send_message",
				conversation_id: "fifo_conversation",
				input: { text: `body ${ordinal}` },
				server_ids: {
					command_id: `fifo_command_${ordinal}`,
					input_item_id: `fifo_item_${ordinal}`,
				},
				now: at(ordinal + 1),
			});
		}
		const secondBoundary = eventSeq(
			db,
			"command",
			"fifo_command_2",
			"command.accepted",
		);
		expect(readCommandDetailFactsSync(db, "fifo_command_3")).toMatchObject({
			queue_position: 3,
		});
		expect(
			readCommandDetailFactsSync(db, "fifo_command_2", {
				kind: "event_snapshot",
				event_seq: secondBoundary,
			}),
		).toMatchObject({ queue_position: 2 });

		applyQueuedCommand(db, "fifo_command_1", { turn_id: "fifo_turn_1" }, at(5));
		expect(readCommandDetailFactsSync(db, "fifo_command_2")).toMatchObject({
			queue_position: 1,
		});
		cancelQueuedCommand(db, "fifo_command_2", at(6));
		expect(readCommandDetailFactsSync(db, "fifo_command_2")).toMatchObject({
			status: "cancelled",
			terminal_at: at(6),
		});
		expect(readCommandDetailFactsSync(db, "fifo_command_2")).not.toHaveProperty(
			"queue_position",
		);
	});

	it("supports an attachment-only accepted Message through the explicit Artifact owner", async () => {
		const db = await openTempSessionDb();
		const artifact = publishTestArtifact(db, {
			artifact_id: "message_attachment",
			artifact_kind: "document",
			mime: "text/plain",
			text: "explicit bytes",
			created_at: at(2),
		});
		const captain = db.sqlite
			.prepare(`
				SELECT conversation.conversation_id
				FROM conversations conversation
				JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
				WHERE actor.actor_kind='captain'
			`)
			.get() as { conversation_id: string };
		expect(
			submitCommandWithAcceptedUserInputArtifacts(
				db,
				{
					client_command_id: "attachment_client",
					command_type: "captain.send_message",
					conversation_id: captain.conversation_id,
					input: {},
					server_ids: {
						command_id: "attachment_command",
						input_item_id: "attachment_item",
					},
					now: at(3),
				},
				[{ artifact_id: artifact.artifact_id, role: "attachment", ordinal: 0 }],
			),
		).toMatchObject({ kind: "accepted" });
		expect(readAcceptedMessageDetailFactsSync(db, "attachment_item")).toMatchObject({
			body: { kind: "none" },
			artifacts: [
				{ artifact_id: "message_attachment", role: "attachment", ordinal: 0 },
			],
		});
	});

	it("materializes the 12 reachable send, execution-control and Restart Command shapes from production writer facts", async () => {
		const queuedDb = await openTempSessionDb();
		ensureCaptainActorConversation(queuedDb, {
			actor_id: "matrix_captain_actor",
			conversation_id: "matrix_captain_conversation",
			created_at: at(1),
		});
		submitCommand(queuedDb, {
			client_command_id: "matrix_captain_client",
			command_type: "captain.send_message",
			conversation_id: "matrix_captain_conversation",
			input: { text: "captain" },
			server_ids: {
				command_id: "matrix_captain_command",
				input_item_id: "matrix_captain_item",
			},
			now: at(2),
		});
		const ai = createAINodeBoundary(queuedDb, "matrix_ai");
		terminalizeTurn(queuedDb, {
			turn_id: ai.turnId,
			status: "completed",
			terminal_at: at(3),
		});
		submitCommand(
			queuedDb,
			{
				client_command_id: "matrix_ai_client",
				command_type: "ainode.send_message",
				conversation_id: ai.conversationId,
				input: { text: "guidance" },
				server_ids: {
					command_id: "matrix_ai_command",
					input_item_id: "matrix_ai_item",
				},
				now: at(4),
			},
			{
				aiNodeAdmissionTarget: {
					flow_run_id: ai.flowRunId,
					node_run_id: ai.nodeRunId,
				},
			},
		);
		submitCommand(queuedDb, {
			client_command_id: "matrix_graph_client",
			command_type: "graph.run",
			graph_id: ai.graphId,
			graph_snapshot_id: ai.graphSnapshotId,
			server_ids: { command_id: "matrix_graph_command" },
			now: at(5),
		});

		const inputDb = await openTempSessionDb();
		const inputOwner = createRunningTestTurnOwner(inputDb, "matrix_input");
		startInputRequest(inputDb, {
			tool_invocation_id: "matrix_input_request",
			direct: {
				turn_id: inputOwner.turn_id,
				input: { prompt: "Choose" },
			},
			created_at: at(2),
		});
		submitCommand(inputDb, {
			client_command_id: "matrix_input_client",
			command_type: "input.answer",
			input_request_id: "matrix_input_request",
			answer: { branch: "left" },
			server_ids: { command_id: "matrix_input_command" },
			now: at(3),
		});

		const turnDb = await openTempSessionDb();
		const turnOwner = createRunningTestTurnOwner(turnDb, "matrix_turn");
		for (const [commandType, suffix] of [
			["turn.pause", "pause"],
			["turn.continue", "continue"],
			["conversation.interrupt", "interrupt"],
		] as const) {
			submitCommand(turnDb, {
				client_command_id: `matrix_turn_${suffix}_client`,
				...(commandType === "conversation.interrupt" ? { command_type: commandType, expected_turn_id: turnOwner.turn_id } : { command_type: commandType, turn_id: turnOwner.turn_id }),
				conversation_id: turnOwner.conversation_id,
				server_ids: { command_id: `matrix_turn_${suffix}_command` },
				now: at(4),
			});
		}

		const retryDb = await openTempSessionDb();
		const retryOwner = createRunningTestTurnOwner(retryDb, "matrix_retry");
		startModelCall(retryDb, {
			model_call_id: "matrix_retry_model",
			turn_id: retryOwner.turn_id,
			provider_id: "test",
			model_id: "deterministic",
			created_at: at(2),
		});
		completeModelCall(retryDb, {
			model_call_id: "matrix_retry_model",
			operation_status: "crashed",
			outcome: "unknown",
			terminal_at: at(3),
		});
		interruptSettledTurnForRecovery(retryDb, {
			turn_id: retryOwner.turn_id,
			terminal_at: at(4),
		});
		submitCommand(retryDb, {
			client_command_id: "matrix_retry_client",
			command_type: "turn.retry_interrupted",
			conversation_id: retryOwner.conversation_id,
			turn_id: retryOwner.turn_id,
			server_ids: {
				command_id: "matrix_retry_command",
				turn_id: "matrix_retry_successor",
			},
			now: at(5),
		});

		const flowDb = await openTempSessionDb();
		const flowGraph = createAINodeGraph(flowDb, "matrix_flow");
		createFlowRun(flowDb, {
			flow_run_id: "matrix_control_flow",
			graph_snapshot_id: flowGraph.graphSnapshotId,
			created_at: at(1),
		});
		for (const [commandType, suffix] of [
			["flow.pause", "pause"],
			["flow.continue", "continue"],
			["flow.stop", "stop"],
		] as const) {
			submitCommand(flowDb, {
				client_command_id: `matrix_flow_${suffix}_client`,
				command_type: commandType,
				flow_run_id: "matrix_control_flow",
				server_ids: { command_id: `matrix_flow_${suffix}_command` },
				now: at(2),
			});
		}


		const restartDb = await openTempSessionDb();
		const restartGraph = createAINodeGraph(restartDb, "matrix_restart");
		createFlowRun(restartDb, {
			flow_run_id: "matrix_restart_source",
			graph_snapshot_id: restartGraph.graphSnapshotId,
			created_at: at(1),
		});
		markFlowRunRunning(restartDb, "matrix_restart_source", at(2));
		interruptSettledFlowRun(restartDb, {
			flow_run_id: "matrix_restart_source",
			terminal_at: at(3),
		});
		submitCommand(restartDb, {
			client_command_id: "matrix_restart_client",
			command_type: "flow.restart",
			flow_run_id: "matrix_restart_source",
			server_ids: {
				command_id: "matrix_restart_command",
				flow_run_id: "matrix_restart_successor",
			},
			now: at(4),
		});

		const cases: Array<{
			db: SessionDbHandle;
			commandId: string;
			commandType: CommandType;
			targetKind: string;
			effectKind?: string;
		}> = [
			{ db: queuedDb, commandId: "matrix_captain_command", commandType: "captain.send_message", targetKind: "conversation_send" },
			{ db: queuedDb, commandId: "matrix_ai_command", commandType: "ainode.send_message", targetKind: "conversation_send" },
			{ db: queuedDb, commandId: "matrix_graph_command", commandType: "graph.run", targetKind: "graph" },
			{ db: inputDb, commandId: "matrix_input_command", commandType: "input.answer", targetKind: "input_request", effectKind: "none" },
			{ db: turnDb, commandId: "matrix_turn_pause_command", commandType: "turn.pause", targetKind: "turn", effectKind: "none" },
			{ db: turnDb, commandId: "matrix_turn_continue_command", commandType: "turn.continue", targetKind: "turn", effectKind: "none" },
			{ db: turnDb, commandId: "matrix_turn_interrupt_command", commandType: "conversation.interrupt", targetKind: "turn", effectKind: "none" },
			{ db: retryDb, commandId: "matrix_retry_command", commandType: "turn.retry_interrupted", targetKind: "turn", effectKind: "turn" },
			{ db: flowDb, commandId: "matrix_flow_pause_command", commandType: "flow.pause", targetKind: "flow", effectKind: "none" },
			{ db: flowDb, commandId: "matrix_flow_continue_command", commandType: "flow.continue", targetKind: "flow", effectKind: "none" },
			{ db: flowDb, commandId: "matrix_flow_stop_command", commandType: "flow.stop", targetKind: "flow", effectKind: "none" },
			{ db: restartDb, commandId: "matrix_restart_command", commandType: "flow.restart", targetKind: "flow", effectKind: "flow_run" },
		];
		expect(cases.map((entry) => entry.commandType)).toHaveLength(12);
		for (const entry of cases) {
			const detail = readCommandDetailFactsSync(
				entry.db,
				entry.commandId,
			);
			expect(detail).toMatchObject({
				command_type: entry.commandType,
				target: { kind: entry.targetKind },
				...(entry.effectKind ? { effect: { kind: entry.effectKind } } : {}),
			});
			const serialized = JSON.stringify(detail);
			expect(serialized).not.toContain("request_hash");
			expect(serialized).not.toContain("failure_json");
		}

		const immediateSeq = eventSeq(
			inputDb,
			"command",
			"matrix_input_command",
			"command.applied",
		);
		expect(
			readCommandDetailFactsSync(inputDb, "matrix_input_command", {
				kind: "event_snapshot",
				event_seq: immediateSeq - 1,
			}),
		).toBeNull();
		expect(
			readCommandDetailFactsSync(inputDb, "matrix_input_command", {
				kind: "event_snapshot",
				event_seq: immediateSeq,
			}),
		).toMatchObject({ command_type: "input.answer", status: "applied" });
	});

	it("fails closed when a stored Command Event contradicts its immutable type", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "corrupt_actor",
			conversation_id: "corrupt_conversation",
			created_at: at(1),
		});
		submitCommand(db, {
			client_command_id: "corrupt_client",
			command_type: "captain.send_message",
			conversation_id: "corrupt_conversation",
			input: { text: "body" },
			server_ids: {
				command_id: "corrupt_command",
				input_item_id: "corrupt_item",
			},
			now: at(2),
		});
		db.sqlite
			.prepare(`
				INSERT INTO events (
				  event_type, occurred_at, subject_kind, subject_id, payload_json
				) VALUES ('command.accepted', ?, 'command', 'corrupt_command', ?)
			`)
			.run(at(3), JSON.stringify({ command_type: "graph.run" }));
		expect(() => readCommandDetailFactsSync(db, "corrupt_command")).toThrow(
			"facts are contradictory",
		);
		expect(() => readAcceptedMessageDetailFactsSync(db, "corrupt_item")).toThrow(
			"facts are contradictory",
		);
	});
});

function createAINodeBoundary(db: SessionDbHandle, suffix: string) {
	const graph = createAINodeGraph(db, suffix);
	const flowRunId = `${suffix}_flow`;
	const nodeRunId = `${suffix}_node`;
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graph.graphSnapshotId,
		created_at: at(1),
	});
	markFlowRunRunning(db, flowRunId, at(1));
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "agent",
		status: "ready",
		created_at: at(1),
	});
	startNodeRun(db, nodeRunId, at(1));
	const turn = createAINodeTurn(db, {
		node_run_id: nodeRunId,
		prompt: "Run",
		conversation_id: `${suffix}_conversation`,
		input_item_id: `${suffix}_input`,
		turn_id: `${suffix}_turn`,
		created_at: at(2),
	});
	return {
		...graph,
		flowRunId: flowRunId,
		nodeRunId,
		conversationId: turn.conversation_id,
		turnId: turn.turn_id,
	};
}

function createAINodeGraph(db: SessionDbHandle, suffix: string) {
	const graphId = `${suffix}_graph`;
	const graphSnapshotId = `${suffix}_snapshot`;
	createGraphWithSnapshot(db, {
		graph_id: graphId,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: { variables: [], teammate_refs: [] },
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "agent",
						kind: "AINode",

						config: { initial_prompt: "Run", context_mode: "fresh" },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				edges: [
					{ edge_id: "start_agent", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "agent" } },
					{ edge_id: "agent_end", kind: "execution", from: { graph_node_id: "agent" }, to: { graph_node_id: "end" } },
				],
			}),
			{ name: `Command matrix ${suffix}` },
		),
		created_at: at(1),
	});
	return { graphId, graphSnapshotId };
}

function eventSeq(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	subjectKind: string,
	subjectId: string,
	eventType: string,
): number {
	const row = db.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE subject_kind=? AND subject_id=? AND event_type=?
		`)
		.get(subjectKind, subjectId, eventType) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing ${eventType} for ${subjectId}.`);
	return row.event_seq;
}
