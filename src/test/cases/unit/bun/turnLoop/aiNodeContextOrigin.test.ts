import { describe, expect, it } from "vitest";

import {
	assertNoGraphAuthorityInSelectedContext,
	readForkCaptainContextForGraphSnapshot,
} from "../../../../../turnLoop/aiNodeContextOrigin";
import {
	applyQueuedCommand,
	completeModelCall,
	ensureCaptainActorConversation,
	createGraphWithSnapshot,
	startModelCall,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createGraphFixtureBuilder, graphPayloadFixture, graphSnapshotDocument } from "../../../../support";

describe("AINode context origins", () => {
	it("selects Captain history at the immutable Graph authoring event, before the Captain Turn completes", async () => {
		let db = await openTempSessionDb();
		await openCaptainConversation(db);
		await startCaptainTurn(db, "turn_captain_fork", "2026-08-13T01:00:01.000Z", "Use the already found project facts.");
		db.transaction(tx => appendAcceptedItemInTx(tx, {
			item_id: "item_graph_draft_text", item_kind: "assistant_output",
			conversation_id: "conversation_captain", producer_turn_id: "turn_captain_fork",
			text_body: '{"draft_graph":{"name":"Do not inherit this Graph"}}',
			created_at: "2026-08-13T01:00:01.500Z",
		}));
		const draft = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fork_captain", initial_prompt: "Do only this node's task." }).end("end")
			.edge("edge_start_ai", "start", "ai").edge("edge_ai_end", "ai", "end").build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_fork", graph_snapshot_id: "snapshot_fork",
			graph_json: {
				...graphSnapshotDocument(graphPayloadFixture(draft)),
				authoring: { draft_graph: draft, requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "turn_captain_fork", tool_invocation_id: "tool_fork" }, created_by_actor_id: "actor_captain" },
			},
		});
		terminalizeTurn(db, { turn_id: "turn_captain_fork", status: "completed", terminal_at: "2026-08-13T01:00:03.000Z" });
		expect(readForkCaptainContextForGraphSnapshot(db, "snapshot_fork")).toContain("Use the already found project facts.");
		expect(readForkCaptainContextForGraphSnapshot(db, "snapshot_fork")).not.toContain("Do not inherit this Graph");
		db = await reopenTempSessionDb(db);
		expect(readForkCaptainContextForGraphSnapshot(db, "snapshot_fork")).toContain("Use the already found project facts.");
	});
	it("leaves out a Captain message that no model call answered, like every other history read", async () => {
		const db = await openTempSessionDb();
		await openCaptainConversation(db);
		await startCaptainTurn(db, "turn_captain_refused", "2026-08-13T01:00:01.000Z", "REFUSED_IMAGE_MESSAGE");
		terminalizeTurn(db, { turn_id: "turn_captain_refused", status: "failed", terminal_at: "2026-08-13T01:00:02.000Z" });
		await startCaptainTurn(db, "turn_captain_answered", "2026-08-13T01:00:03.000Z", "ANSWERED_MESSAGE");
		startModelCall(db, { model_call_id: "model_captain_answered", turn_id: "turn_captain_answered", provider_id: "fixture", model_id: "fixture" });
		completeModelCall(db, { model_call_id: "model_captain_answered", responses: [{ item_kind: "assistant_output", text_body: "ANSWER_TEXT" }], stop_reason: "stop" });
		terminalizeTurn(db, { turn_id: "turn_captain_answered", status: "completed", terminal_at: "2026-08-13T01:00:04.000Z" });
		await startCaptainTurn(db, "turn_captain_build", "2026-08-13T01:00:05.000Z", "BUILD_THE_GRAPH");
		const draft = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fork_captain", initial_prompt: "Use the facts." }).end("end")
			.edge("edge_start_ai", "start", "ai").edge("edge_ai_end", "ai", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph_refused", graph_snapshot_id: "snapshot_refused",
			graph_json: { ...graphSnapshotDocument(graphPayloadFixture(draft)), authoring: { draft_graph: draft,
				requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "turn_captain_build", tool_invocation_id: "tool_refused" },
				created_by_actor_id: "actor_captain" } } });
		const selected = readForkCaptainContextForGraphSnapshot(db, "snapshot_refused");
		expect(selected).toContain("ANSWERED_MESSAGE");
		expect(selected).toContain("ANSWER_TEXT");
		expect(selected).toContain("BUILD_THE_GRAPH");
		expect(selected).not.toContain("REFUSED_IMAGE_MESSAGE");
	});
	it("bounds a long inherited Captain history while retaining the initial request and newest facts", async () => {
		const db = await openTempSessionDb();
		await openCaptainConversation(db);
		await startCaptainTurn(db, "turn_captain_long", "2026-08-13T01:00:01.000Z", "Build using the facts gathered so far.");
		for (let index = 0; index < 8; index += 1) {
			db.transaction(tx => appendAcceptedItemInTx(tx, {
				item_id: `item_captain_long_${index}`, item_kind: "assistant_output",
				conversation_id: "conversation_captain", producer_turn_id: "turn_captain_long",
				text_body: `Fact ${index}: ${"x".repeat(19_000)}`,
				created_at: `2026-08-13T01:00:${String(index + 2).padStart(2, "0")}.000Z`,
			}));
		}
		const draft = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fork_captain", initial_prompt: "Use the gathered facts." }).end("end")
			.edge("edge_start_ai", "start", "ai").edge("edge_ai_end", "ai", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph_long", graph_snapshot_id: "snapshot_long",
			graph_json: { ...graphSnapshotDocument(graphPayloadFixture(draft)), authoring: { draft_graph: draft,
				requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "turn_captain_long", tool_invocation_id: "tool_long" },
				created_by_actor_id: "actor_captain" } } });
		const selected = readForkCaptainContextForGraphSnapshot(db, "snapshot_long");
		expect(Buffer.byteLength(selected, "utf8")).toBeLessThanOrEqual(64_000);
		expect(selected).toContain("Build using the facts gathered so far.");
		expect(selected).toContain("Fact 7:");
		expect(selected).toMatch(/Captain history items omitted from this request/);
	});
	it("refuses selected Captain context that carries Graph authoring authority", () => {
		expect(() =>
			assertNoGraphAuthorityInSelectedContext(
				'{"schema_version":1,"items":[{"tool_id":"tool:graph.create"}]}',
			),
		).toThrow(/Graph authoring authority/);
	});
});

type TestDb = Awaited<ReturnType<typeof openTempSessionDb>>;

async function openCaptainConversation(db: TestDb): Promise<void> {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
		title: "Captain",
		created_at: "2026-08-13T01:00:00.000Z",
	});
}

async function startCaptainTurn(
	db: TestDb,
	turnId: string,
	occurredAt: string,
	text = "Captain input",
): Promise<void> {
	const commandId = `command_${turnId}`;
	const accepted = submitCommand(db, {
		client_command_id: `client_${turnId}`,
		command_type: "captain.send_message",
		conversation_id: "conversation_captain",
		input: { text },
		server_ids: {
			command_id: commandId,
			input_item_id: `item_${turnId}`,
		},
		now: occurredAt,
	});
	expect(accepted).toMatchObject({ kind: "accepted" });
	applyQueuedCommand(db, commandId, { turn_id: turnId }, occurredAt);
	startTurn(db, turnId, occurredAt);
}
