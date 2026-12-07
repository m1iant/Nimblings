import { describe, expect, it, vi } from "vitest";
import type { AppServerContext } from "../../../../../server";
import { getConversationSteersRoute } from "../../../../../server/conversations/steerPages";
import type { TurnSteersDTO } from "../../../../../server/conversations/steerRouteContracts";
import {
	applyQueuedCommand,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createActorConversation,
	readSteerTargetSync,
	ensureCaptainActorConversation,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { submitTurnSteerCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support/builders/graphSnapshotDocument";
import {
	SteerAdapter,
	steerCaptainContext,
	steerText,
} from "../../../../support/fixtures/steerRuntime.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";

async function fixture(actual = false) {
	const db = await openTempSessionDb("steer_web_target");
	ensureCaptainActorConversation(db);
	const result = submitCommand(db, {
		command_type: "captain.send_message",
		client_command_id: "initial",
		conversation_id: "conversation_captain",
		input: { text: "task" },
	});
	if (result.kind !== "accepted") throw new Error("admission failed");
	const applied = applyQueuedCommand(db, result.command.command_id);
	if (!applied.applied_turn_id) throw new Error("turn missing");
	startTurn(db, applied.applied_turn_id);
	const ctx = actual
		? await steerCaptainContext(
				db,
				new SteerAdapter(async function* () {
					yield* steerText("unused");
				}),
			)
		: ({
				db,
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				supportsTurnSteer: () => true,
			} as unknown as AppServerContext);
	return { db, ctx, turnId: applied.applied_turn_id };
}
function page(
	ctx: AppServerContext,
	extra: {
		cursor?: string;
		snapshotEventSeq?: number;
		turnId?: string;
		conversationId?: string;
		limit?: number;
	} = {},
): TurnSteersDTO {
	const response = getConversationSteersRoute(ctx, {
		sessionId: ctx.sessionId,
		conversationId: "conversation_captain",
		...extra,
	});
	expect(response.http_status).toBe(200);
	if (response.body.status !== "ok") throw new Error("read failed");
	return response.body;
}
describe("current Steer execution target read", () => {
	it.each(["captain", "ordinary"] as const)("keeps a %s non-node child outside Guide admission", async kind => {
		const { db, turnId } = await fixture();
		terminalizeTurn(db, { turn_id: turnId, status: "completed" });
		const owner = kind === "captain" ? { actor_id: "actor_captain", conversation_id: "conversation_captain" }
			: createActorConversation(db, { actor_kind: "ordinary", actor_id: "ordinary", conversation_id: "ordinary_conversation", parent_actor_id: "actor_captain" });
		db.transaction(tx => {
			const item = appendAcceptedItemInTx(tx, { conversation_id: owner.conversation_id, item_kind: "user_input", text_body: "CHILD INPUT" });
			createTurnInTx(tx, { turn_id: "child_turn", ...owner, input_item_id: item.item_id, parent_turn_id: turnId });
		});
		startTurn(db, "child_turn");
		expect(readSteerTargetSync(db, owner.conversation_id, "child_turn")).toBeNull();
	});
	it("keeps the started T1 selectable when a later real Turn T2 is queued but unstarted", async () => {
		const { ctx, db, turnId } = await fixture();
		db.transaction(tx => {
			const item = appendAcceptedItemInTx(tx, { conversation_id: "conversation_captain", item_kind: "user_input", text_body: "LATER QUEUED TURN" });
			createTurnInTx(tx, { turn_id: "queued_t2", conversation_id: "conversation_captain", actor_id: "actor_captain", input_item_id: item.item_id });
		});
		expect(page(ctx).execution_target).toMatchObject({ available: true, expected_turn_id: turnId });
		expect(page(ctx, { turnId: "queued_t2" }).execution_target).toEqual({ available: false, reason: "historical_view" });
		terminalizeTurn(db, { turn_id: turnId, status: "completed" });
		expect(page(ctx).execution_target?.available).toBe(false);
	});
	it("uses the actual model-backed capability on the exact latest Captain Turn", async () => {
		const { ctx, turnId } = await fixture(true);
		expect(page(ctx).execution_target).toEqual({
			available: true,
			kind: "captain",
			conversation_id: "conversation_captain",
			expected_turn_id: turnId,
		});
		const unsupported = { ...ctx, supportsTurnSteer: () => false };
		expect(page(unsupported).execution_target).toEqual({
			available: false,
			reason: "runtime_unsupported",
		});
	});
	it("omits current capability from explicit snapshots and cursor pages without consulting runtime", async () => {
		const { ctx, turnId, db } = await fixture();
		for (const id of ["guide1", "guide2"])
			submitTurnSteerCommand(
				db,
				{
					client_command_id: id,
					conversation_id: "conversation_captain",
					expected_turn_id: turnId,
					input_content: { parts: [{ type: "text", text: id }] },
				},
				{ modelBackedRuntime: true },
			);
		const initial = page(ctx, { limit: 1 });
		expect(initial.page.next_cursor).toBeTruthy();
		expect(initial.items[0]?.capabilities).toBeDefined();
		const capability = vi.fn(() => true);
		const interruptCapability = vi.fn(() => true);
		const historical: AppServerContext = {
			...ctx,
			supportsTurnSteer: capability,
			interruptExecutionService: {
				supports: interruptCapability,
				submit: vi.fn(),
				retryCleanup: vi.fn(),
				waitForIdle: async () => {},
			},
		};
		for (const result of [
			page(historical, { snapshotEventSeq: initial.snapshot_event_seq }),
			page(historical, { limit: 1, cursor: initial.page.next_cursor }),
		]) {
			expect(result.execution_target).toEqual({
				available: false,
				reason: "historical_view",
			});
			expect(result.items.length).toBeGreaterThan(0);
			for (const item of result.items)
				expect(item).not.toHaveProperty("capabilities");
		}
		expect(capability).not.toHaveBeenCalled();
		expect(interruptCapability).not.toHaveBeenCalled();
	});
	it("honors Session pause and rejects terminal/older Turns through the shared selector", async () => {
		const { ctx, db, turnId } = await fixture();
		submitCommand(db, {
			command_type: "session.pause",
			client_command_id: "pause",
			expected_control_sequence: 0,
		});
		expect(page(ctx).execution_target).toEqual({
			available: false,
			reason: "session_paused",
		});
		terminalizeTurn(db, { turn_id: turnId, status: "completed" });
		const seq = db.sqlite
			.prepare("SELECT queue_seq FROM commands WHERE client_command_id='pause'")
			.get() as { queue_seq: number };
		submitCommand(db, {
			command_type: "session.continue",
			client_command_id: "continue",
			expected_control_sequence: seq.queue_seq,
		});
		expect(page(ctx).execution_target).toEqual({
			available: false,
			reason: "target_unavailable",
		});
		const next = submitCommand(db, {
			command_type: "captain.send_message",
			client_command_id: "next",
			conversation_id: "conversation_captain",
			input: { text: "new task" },
		});
		if (next.kind !== "accepted") throw new Error("admission failed");
		const applied = applyQueuedCommand(db, next.command.command_id);
		if (!applied.applied_turn_id) throw new Error("turn missing");
		startTurn(db, applied.applied_turn_id);
		expect(page(ctx, { turnId }).execution_target).toEqual({
			available: false,
			reason: "historical_view",
		});
		expect(page(ctx).execution_target).toMatchObject({
			available: true,
			expected_turn_id: applied.applied_turn_id,
		});
	});
	it("reports the exact bound AINode and keeps a non-model runtime unavailable", async () => {
		const { ctx, db, turnId } = await fixture();
		terminalizeTurn(db, { turn_id: turnId, status: "completed" });
		createGraphWithSnapshot(db, {
			graph_id: "graph",
			graph_snapshot_id: "snapshot",
			graph_json: graphSnapshotDocument(
				graphPayloadFixture({
					contract: {
						variables: [],
						teammate_refs: [{ teammateId: "reviewer" }],
					},
					nodes: [
						{ graph_node_id: "start", kind: "StartNode", config: {} },
						{
							graph_node_id: "agent",
							kind: "AINode",

							config: { initial_prompt: "Run", context_mode: "fresh" },
							teammate_ref: { teammateId: "reviewer" },
						},
						{ graph_node_id: "end", kind: "EndNode", config: {} },
					],
					edges: [
						{ edge_id: "a", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "agent" } },
						{ edge_id: "b", kind: "execution", from: { graph_node_id: "agent" }, to: { graph_node_id: "end" } },
					],
				}),
			),
		});
		createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot" });
		markFlowRunRunning(db, "flow");
		createNodeRun(db, {
			node_run_id: "node",
			flow_run_id: "flow",
			graph_node_id: "agent",
			status: "ready",
		});
		startNodeRun(db, "node");
		createAINodeTurn(db, {
			node_run_id: "node",
			prompt: "Run",
			teammate_id: "reviewer",
			actor_id: "ai_actor",
			conversation_id: "ai_conversation",
			input_item_id: "ai_initial",
			turn_id: "ai_turn",
		});
		startTurn(db, "ai_turn");
		const callback = vi.fn(
			({
				conversationId,
				turnId: turn,
			}: {
				conversationId: string;
				turnId: string;
			}) => conversationId === "ai_conversation" && turn === "ai_turn",
		);
		const target = page(
			{ ...ctx, supportsTurnSteer: callback },
			{ conversationId: "ai_conversation" },
		).execution_target;
		expect(target).toEqual({
			available: true,
			kind: "ainode",
			conversation_id: "ai_conversation",
			expected_turn_id: "ai_turn",
			expected_node_run_id: "node",
		});
		expect(callback).toHaveBeenCalledWith({
			conversationId: "ai_conversation",
			turnId: "ai_turn",
		});
		expect(
			page(
				{ ...ctx, supportsTurnSteer: undefined },
				{ conversationId: "ai_conversation" },
			).execution_target,
		).toEqual({ available: false, reason: "runtime_unsupported" });
	});
});
