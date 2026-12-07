import { describe, expect, it } from "vitest";

import type { JsonObject } from "../../../../../core";
import {
	applyQueuedCommand,
	cancelQueuedCommand,
	createAINodeTurn,
	completeAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	ensureCaptainActorConversation,
	createNodeRun,
	readCommandByClientIdSync,
	readConversationTranscriptPage,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
	} from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

type AINodeTarget = { flow_run_id: string; node_run_id: string };

describe("storage public API: AINode Conversation queue", () => {
	it("accepts direct-chat input for an anonymous AINode owner across database restart", async () => {
		let { db, conversationId, target } = await completedAINodeBoundary(true);
		const command = submitAINodeMessage(db, target, 1, "Independent direct chat.");
		expect(applyQueuedCommand(db, command.command_id, { turn_id: "turn_ordinary_followup" }, at(20)))
			.toMatchObject({ status: "applied", applied_turn_id: "turn_ordinary_followup" });
		db = await reopenTempSessionDb(db);
		const page = await readConversationTranscriptPage(db, conversationId, { queue_limit: 10 });
		expect(page?.turns.map(turn => turn.input_item?.text_body)).toContain("Independent direct chat.");
		expect(db.sqlite.prepare("SELECT actor_id,node_run_id FROM turns WHERE turn_id='turn_ordinary_followup'").get()).toEqual({ actor_id: "actor_queue_ai", node_run_id: null });
		expect(db.sqlite.prepare("SELECT actor_kind, parent_actor_id FROM actors WHERE actor_id='actor_queue_ai'").get())
			.toEqual({ actor_kind: "ordinary", parent_actor_id: "actor_queue_captain" });
	});
	it("uses normalized AINode Commands and Conversation transcript across apply, cancel, and physical reopen", async () => {
		let { db, conversationId, target } = await completedAINodeBoundary();
		const first = submitAINodeMessage(db, target, 1, "First follow-up.");
		const second = submitAINodeMessage(db, target, 2, "Second follow-up.");

		let page = await readConversationTranscriptPage(db, conversationId, {
			queue_limit: 10,
		});
		expect(
			page?.queued_inputs.map((row) => ({
				command_id: row.command_id,
				queue_position: row.queue_position,
				text_body: row.item.text_body,
			})),
		).toEqual([
			{
				command_id: first.command_id,
				queue_position: 1,
				text_body: "First follow-up.",
			},
			{
				command_id: second.command_id,
				queue_position: 2,
				text_body: "Second follow-up.",
			},
		]);

		const applied = applyQueuedCommand(
			db,
			first.command_id,
			{ turn_id: "turn_queue_first" },
			at(20),
		);
		expect(applied).toMatchObject({
			status: "applied",
			applied_turn_id: "turn_queue_first",
		});
		page = await readConversationTranscriptPage(db, conversationId, {
			queue_limit: 10,
		});
		expect(page?.queued_inputs).toMatchObject([
			{
				command_id: second.command_id,
				queue_position: 1,
				item: { text_body: "Second follow-up." },
			},
		]);
		expect(page?.turns.map((row) => row.input_item?.item_id)).toContain(
			first.input_item_id,
		);

		startTurn(db, "turn_queue_first", at(21));
		terminalizeTurn(db, {
			turn_id: "turn_queue_first",
			status: "completed",
			terminal_at: at(22),
		});
		expect(cancelQueuedCommand(db, second.command_id, at(23))).toMatchObject({
			status: "cancelled",
			applied_turn_id: null,
		});
		expect(readCommandByClientIdSync(db, "client_queue_001")).toMatchObject({
			status: "applied",
			applied_turn_id: "turn_queue_first",
		});
		expect(readCommandByClientIdSync(db, "client_queue_002")).toMatchObject({
			status: "cancelled",
			applied_turn_id: null,
		});

		db = await reopenTempSessionDb(db);
		page = await readConversationTranscriptPage(db, conversationId, {
			queue_limit: 10,
		});
		expect(page?.queued_inputs).toEqual([]);
		expect(page?.turns.map((row) => row.input_item?.item_id)).toEqual(
			expect.arrayContaining(["item_queue_initial", first.input_item_id]),
		);
		expect(
			page?.turns.flatMap((row) =>
				row.input_item?.text_body ? [row.input_item.text_body] : [],
			),
		).not.toContain("Second follow-up.");
		expect(
			db.sqlite
				.prepare(
					"SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('messages','ai_node_user_message_queue_items')",
				)
				.all(),
		).toEqual([]);
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM events WHERE event_type LIKE 'messages.%'",
				)
				.get(),
		).toEqual({ count: 0 });
		expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("keeps 101 normalized AINode Commands durably ranked behind a bounded queue window", async () => {
		const { db, conversationId, target } = await completedAINodeBoundary();
		for (let index = 0; index < 101; index += 1) {
			submitAINodeMessage(
				db,
				target,
				index,
				`Queued follow-up ${String(index).padStart(3, "0")}.`,
			);
		}

		const page = await readConversationTranscriptPage(db, conversationId, {
			queue_limit: 100,
		});
		expect(page?.queued_inputs).toHaveLength(100);
		expect(page?.has_more_queued_inputs).toBe(true);
		expect(page?.queued_inputs.map((row) => row.command_id)).toEqual(
			Array.from(
				{ length: 100 },
				(_, index) => `command_queue_${String(index).padStart(3, "0")}`,
			),
		);
		expect(page?.queued_inputs.map((row) => row.queue_position)).toEqual(
			Array.from({ length: 100 }, (_, index) => index + 1),
		);

		const seven = await readConversationTranscriptPage(db, conversationId, {
			queue_limit: 7,
		});
		expect(seven?.queued_inputs.map((row) => row.command_id)).toEqual(
			Array.from(
				{ length: 7 },
				(_, index) => `command_queue_${String(index).padStart(3, "0")}`,
			),
		);
		expect(seven?.queued_inputs.map((row) => row.queue_position)).toEqual([
			1, 2, 3, 4, 5, 6, 7,
		]);
		expect(seven?.has_more_queued_inputs).toBe(true);

		const exactOffWindow = readCommandByClientIdSync(db, "client_queue_100");
		expect(exactOffWindow).toMatchObject({
			command_id: "command_queue_100",
			queue_seq: 101,
			status: "queued",
			input_item_id: "item_queue_100",
		});
		expect(
			page?.queued_inputs.some(
				(row) => row.command_id === exactOffWindow?.command_id,
			),
		).toBe(false);
	});
});

async function completedAINodeBoundary(ordinaryActor = false): Promise<{
	db: SessionDbHandle;
	conversationId: string;
	target: AINodeTarget;
}> {
	const db = await openTempSessionDb();
	if (ordinaryActor) ensureCaptainActorConversation(db, {
		actor_id: "actor_queue_captain", conversation_id: "conversation_queue_captain", title: "Captain", created_at: at(0),
	});
	createGraphWithSnapshot(db, {
		graph_id: "graph_queue",
		graph_snapshot_id: "snapshot_queue",
		graph_json: graphSnapshotDocument(graphPayloadFixture(aiNodeGraph())),
		created_at: at(1),
	});
	createFlowRun(db, {
		flow_run_id: "flow_queue",
		graph_snapshot_id: "snapshot_queue",
		created_at: at(2),
	});
	markFlowRunRunning(db, "flow_queue", at(3));
	createNodeRun(db, {
		node_run_id: "node_queue",
		flow_run_id: "flow_queue",
		graph_node_id: "ai_queue",
		status: "ready",
		created_at: at(4),
	});
	startNodeRun(db, "node_queue", at(5));
	const initial = createAINodeTurn(db, {
		node_run_id: "node_queue",
		prompt: "Initial AINode prompt.",
		...(ordinaryActor ? { actor_id: "actor_queue_ai", parent_actor_id: "actor_queue_captain" } : {}),
		conversation_id: "conversation_queue",
		input_item_id: "item_queue_initial",
		turn_id: "turn_queue_initial",
		created_at: at(6),
	});
	if (ordinaryActor) {
		completeAINodeTurn(db, { node_run_id: "node_queue", turn_id: initial.turn_id, result: { text: "Original node result." }, terminal_at: at(7) });
	} else {
		terminalizeTurn(db, { turn_id: initial.turn_id, status: "completed", terminal_at: at(7) });
	}
	return {
		db,
		conversationId: initial.conversation_id,
		target: { flow_run_id: "flow_queue", node_run_id: "node_queue" },
	};
}

function submitAINodeMessage(
	db: SessionDbHandle,
	target: AINodeTarget,
	ordinal: number,
	text: string,
) {
	const suffix = String(ordinal).padStart(3, "0");
	const result = submitCommand(
		db,
		{
			client_command_id: `client_queue_${suffix}`,
			command_type: "ainode.send_message",
			conversation_id: "conversation_queue",
			input: { text },
			server_ids: {
				command_id: `command_queue_${suffix}`,
				input_item_id: `item_queue_${suffix}`,
			},
			now: at(10 + ordinal),
		},
		{ aiNodeAdmissionTarget: target },
	);
	if (result.kind !== "accepted") {
		throw new Error(`AINode Command admission failed: ${result.kind}.`);
	}
	return result.command;
}

function aiNodeGraph(): JsonObject {
	return {
		nodes: [
			{ graph_node_id: "start", kind: "StartNode", config: {} },
			{
				graph_node_id: "ai_queue",
				kind: "AINode",

				config: { initial_prompt: "Queue input.", context_mode: "fresh" },
			},
			{ graph_node_id: "end", kind: "EndNode", config: {} },
		],
		edges: [
			{ edge_id: "edge_start_ai", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "ai_queue" } },
			{ edge_id: "edge_ai_end", kind: "execution", from: { graph_node_id: "ai_queue" }, to: { graph_node_id: "end" } },
		],
		contract: { variables: [], teammate_refs: [] },
	};
}

function at(second: number): string {
	return new Date(Date.UTC(2026, 8, 2, 1, 0, second)).toISOString();
}
