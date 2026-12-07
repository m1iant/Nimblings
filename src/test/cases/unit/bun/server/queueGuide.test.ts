import { failRuntimeException } from "../../../../../storage";
import { afterEach, describe, expect, it } from "vitest";
import {
	getConversationPageRoute,
	getMessageDetailRoute,
	type AppServerContext,
} from "../../../../../server";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueGuideRoute } from "../../../../../server/conversations/steerCommandHandlers";
import {
	setTurnSteerSelection,
	type QueueGuideRequest,
} from "../../../../../core/contracts/turnSteer";
import type { ModelRequest } from "../../../../../modelContext";
import {
	applyQueuedCommand,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	ensureCaptainActorConversation,
	readAcceptedInputContentSync,
	readAcceptedMessageDetailFactsSync,
	readCommandByClientIdSync,
	readCommandByIdSync,
	recoverSessionStartup,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	terminalizeTurn,
	type CommandRecord,
	type SessionDbHandle,
	type SubmitCommandResult,
} from "../../../../../storage";
import { submitConversationInputCommand } from "../../../../../storage/conversations/conversationInputAdmission";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { cleanupStagedInputUploads } from "../../../../../storage/commands/inputUploadStaging";
import { appendStorageModelCallPersistenceEventInTx } from "../../../../../storage/operations/modelCallPersistence";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import {
	submitQueueGuideCommand,
	submitTurnSteerActionCommand,
	submitTurnSteerCommand,
} from "../../../../../storage/conversations/turnSteerFactOwner";
import { readTurnSteerSync } from "../../../../../storage/conversations/turnSteerState";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import { stageOrderedInputFixture } from "../../../../support/fixtures/orderedInput.support";
import {
	SteerAdapter,
	steerGate,
	steerCaptainContext,
	steerSend,
	steerText,
} from "../../../../support/fixtures/steerRuntime.support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const captainConversationId = "conversation_captain";
const captainScope = `conversation:${captainConversationId}`;
const handles: SessionDbHandle[] = [];
afterEach(() => {
	for (const db of handles.splice(0)) cleanupStagedInputUploads(db);
});
function accepted(result: SubmitCommandResult) {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error(JSON.stringify(result));
	return result.command;
}
async function fixture(started = true) {
	const db = await openTempSessionDb("queue_guide");
	handles.push(db);
	ensureCaptainActorConversation(db);
	const initial = queue(db, "original");
	const applied = applyQueuedCommand(db, initial.command_id, {
		turn_id: "turn",
	});
	if (started) startTurn(db, "turn");
	const ctx = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		supportsTurnSteer: () => true,
	} as unknown as AppServerContext;
	return { ctx, turnId: applied.applied_turn_id! };
}
function queue(db: SessionDbHandle, id: string, conversationId = captainConversationId) {
	return accepted(
		submitCommand(
			db,
			{
				command_type:
					conversationId === captainConversationId
						? "captain.send_message"
						: "ainode.send_message",
				client_command_id: id,
				conversation_id: conversationId,
				input: { text: id },
			},
			conversationId === captainConversationId
				? {}
				: {
						aiNodeAdmissionTarget: {
							flow_run_id: "flow",
							node_run_id: "node",
						},
					},
		),
	);
}
function request(
	db: SessionDbHandle,
	source: CommandRecord,
	turn = "turn",
	id = "guide",
): QueueGuideRequest {
	return {
		client_command_id: id,
		queue_scope: source.queue_scope,
		target_command_id: source.command_id,
		expected_input_item_id: source.input_item_id!,
		expected_turn_id: turn,
		expected_snapshot_event_seq: readCommandQueueStateSync(
			db,
			source.queue_scope,
		).snapshot_event_seq,
	};
}
function envelope(
	req: QueueGuideRequest,
	requestedBy = { actor_id: "actor_captain" },
) {
	const { client_command_id: clientCommandId, ...payload } = req;
	return {
		client_command_id: clientCommandId,
		payload: { ...payload, requested_by: requestedBy },
	};
}
function guide(ctx: AppServerContext, req: QueueGuideRequest) {
	return postQueueGuideRoute(ctx, { sessionId: ctx.sessionId }, envelope(req));
}
function counts(db: SessionDbHandle) {
	return [
		"commands",
		"events",
		"conversation_items",
		"turns",
		"artifacts",
		"artifact_links",
		"model_calls",
	].map(
		(table) =>
			(
				db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n,
	);
}

describe("atomic queued message Guide", () => {
	it("preserves ordered images and the original input admission while removing only the selected queue entry", async () => {
		const { ctx } = await fixture();
		const input = await stageOrderedInputFixture(ctx.db);
		const source = accepted(
			submitConversationInputCommand(
				ctx.db,
				{
					command_type: "captain.send_message",
					client_command_id: "images",
					conversation_id: captainConversationId,
					input: { text: "placeholder" },
				},
				input,
			),
		);
		const later = queue(ctx.db, "later");
		const req = request(ctx.db, source);
		const before = counts(ctx.db);
		const content = readAcceptedInputContentSync(ctx.db, source.input_item_id!);
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: captainScope,
			}).body,
		).toMatchObject({
			guide_target: { available: true, expected_turn_id: "turn" },
		});
		const result = guide(ctx, req);
		expect(result.body).toMatchObject({
			status: "accepted",
			command_type: "turn.steer",
		});
		if (result.body.status !== "accepted") throw new Error("Guide failed");
		const id = result.body.command_id;
		expect(counts(ctx.db).slice(2)).toEqual(before.slice(2));
		expect(readAcceptedInputContentSync(ctx.db, source.input_item_id!)).toEqual(
			content,
		);
		expect(readTurnSteerSync(ctx.db, id)).toMatchObject({
			status: "pending",
			source_queue_command_id: source.command_id,
			input_item_id: source.input_item_id,
			target_turn_id: "turn",
			parts: content!.parts,
		});
		expect(
			readCommandQueueStateSync(ctx.db, captainScope).ordered_command_ids,
		).toEqual([later.command_id]);
		expect(applyQueuedCommand(ctx.db, source.command_id).status).toBe(
			"cancelled",
		);
		expect(
			getMessageDetailRoute(ctx, {
				sessionId: ctx.sessionId,
				messageId: source.input_item_id!,
			}).body,
		).toMatchObject({
			command: {
				command_id: source.command_id,
				steer: { steer_command_id: id, status: "pending" },
			},
		});
		expect(
			JSON.stringify(
				(
					await getConversationPageRoute(ctx, {
						sessionId: ctx.sessionId,
						conversationId: captainConversationId,
					})
				).body,
			),
		).not.toContain(source.input_item_id!);
		const after = counts(ctx.db);
		expect(guide(ctx, req).body).toMatchObject({
			status: "accepted",
			command_id: id,
		});
		expect(
			guide(ctx, { ...req, expected_input_item_id: "changed" }).body,
		).toMatchObject({ status: "command_conflict" });
		expect(counts(ctx.db)).toEqual(after);
		ctx.db = await reopenTempSessionDb(ctx.db);
		handles.push(ctx.db);
		ctx.supportsTurnSteer = undefined;
		expect(guide(ctx, req).body).toMatchObject({
			status: "accepted",
			command_id: id,
		});
		expect(counts(ctx.db)).toEqual(after);
	});

	it("rejects stale content, snapshot, active Turn, runtime and Pause fences without changing accepted input", async () => {
		const { ctx } = await fixture(false);
		const source = queue(ctx.db, "source");
		const req = request(ctx.db, source);
		const before = counts(ctx.db);
		expect(guide(ctx, req).body).toMatchObject({
			status: "failed",
			error: { code: "steer_target_stale" },
		});
		expect(counts(ctx.db)).toEqual(before);
		startTurn(ctx.db, "turn");
		for (const altered of [
			{ ...req, expected_input_item_id: "other" },
			{ ...req, target_command_id: "other" },
			{ ...req, expected_turn_id: "other" },
			{ ...req, expected_snapshot_event_seq: 0 },
		]) {
			const current = counts(ctx.db);
			expect(guide(ctx, altered).body.status).toBe("failed");
			expect(counts(ctx.db)).toEqual(current);
		}
		ctx.supportsTurnSteer = undefined;
		expect(guide(ctx, req).body).toMatchObject({
			error: { code: "steer_runtime_unsupported" },
		});
		ctx.supportsTurnSteer = () => true;
		accepted(
			submitCommand(ctx.db, {
				command_type: "session.pause",
				client_command_id: "pause",
				expected_control_sequence: 0,
			}),
		);
		const paused = counts(ctx.db);
		expect(guide(ctx, req).body).toMatchObject({
			error: { code: "steer_session_paused" },
		});
		expect(counts(ctx.db)).toEqual(paused);
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: captainScope,
			}).body,
		).toMatchObject({
			guide_target: { available: false, reason: "session_paused" },
		});
		expect(readCommandByIdSync(ctx.db, source.command_id)?.status).toBe(
			"queued",
		);
	});

	it("rechecks promotion and terminal races and permits explicit Guide while the ordinary queue is held", async () => {
		const { ctx } = await fixture();
		const source = queue(ctx.db, "source");
		accepted(
			submitQueueManagementCommand(ctx.db, {
				command_type: "queue.hold",
				client_command_id: "hold",
				queue_scope: captainScope,
				expected_snapshot_event_seq: readCommandQueueStateSync(
					ctx.db,
					captainScope,
				).snapshot_event_seq,
			}),
		);
		const req = request(ctx.db, source);
		expect(guide(ctx, req).body.status).toBe("accepted");
		expect(readCommandQueueStateSync(ctx.db, captainScope)).toMatchObject({
			held: true,
			pending_count: 0,
		});
		const later = queue(ctx.db, "later");
		const stale = request(ctx.db, later, "turn", "later-guide");
		terminalizeTurn(ctx.db, { turn_id: "turn", status: "failed" });
		const terminal = counts(ctx.db);
		expect(guide(ctx, stale).body).toMatchObject({
			error: { code: "steer_target_stale" },
		});
		expect(counts(ctx.db)).toEqual(terminal);
		accepted(
			submitQueueManagementCommand(ctx.db, {
				command_type: "queue.release",
				client_command_id: "release",
				queue_scope: captainScope,
				expected_snapshot_event_seq: readCommandQueueStateSync(
					ctx.db,
					captainScope,
				).snapshot_event_seq,
			}),
		);
		const promoted = applyQueuedCommand(ctx.db, later.command_id, {
			turn_id: "later-turn",
		});
		startTurn(ctx.db, promoted.applied_turn_id!);
		const after = counts(ctx.db);
		expect(guide(ctx, stale).body).toMatchObject({
			error: { code: "queue_snapshot_stale" },
		});
		expect(counts(ctx.db)).toEqual(after);
	});

	it("rolls back the queue removal if Guide admission fails inside the transaction", async () => {
		const { ctx } = await fixture();
		const source = queue(ctx.db, "source");
		accepted(
			submitTurnSteerCommand(
				ctx.db,
				{
					client_command_id: "future-steer",
					conversation_id: captainConversationId,
					expected_turn_id: "turn",
					input_content: { parts: [{ type: "text", text: "already pending" }] },
					now: "2999-01-01T00:00:00.000Z",
				},
				{ modelBackedRuntime: true },
			),
		);
		const req = request(ctx.db, source);
		const before = counts(ctx.db);
		expect(
			submitQueueGuideCommand(
				ctx.db,
				{ ...req, now: source.updated_at },
				{ modelBackedRuntime: true },
			),
		).toMatchObject({ kind: "rejected", code: "steer_timestamp_stale" });
		expect(counts(ctx.db)).toEqual(before);
		expect(
			readCommandQueueStateSync(ctx.db, captainScope).ordered_command_ids,
		).toEqual([source.command_id]);
		expect(readCommandByIdSync(ctx.db, source.command_id)?.status).toBe(
			"queued",
		);
	});

	it("retains an undelivered Guide after startup interruption and never restores a duplicate queued execution", async () => {
		const { ctx } = await fixture();
		const provenance = {
			session_id: ctx.sessionId,
			conversation_id: captainConversationId,
			actor_id: "actor_captain",
			turn_id: "turn",
		};
		ctx.db.transaction((tx) =>
			appendStorageModelCallPersistenceEventInTx(tx, {
				event_type: "model.model_call.started",
				operation_id: "unfinished-model",
				model_call_id: "unfinished-model",
				provenance,
				payload: {},
				request: {
					model: { provider_id: "fixture", model_id: "fixture" },
					input: [],
					provenance,
				},
			}),
		);
		const source = queue(ctx.db, "source");
		const req = request(ctx.db, source);
		const admitted = guide(ctx, req).body;
		if (admitted.status !== "accepted") throw new Error("Guide failed");
		ctx.db = await reopenTempSessionDb(ctx.db);
		handles.push(ctx.db);
		recoverSessionStartup({ db: ctx.db });
		const after = counts(ctx.db);
		expect(guide(ctx, req).body).toMatchObject({
			status: "failed",
			command_id: admitted.command_id,
			error: { code: "steer_needs_retarget" },
		});
		expect(counts(ctx.db)).toEqual(after);
		expect(readTurnSteerSync(ctx.db, admitted.command_id)).toMatchObject({
			status: "needs_retarget",
			input_item_id: source.input_item_id,
		});
		expect(readCommandQueueStateSync(ctx.db, captainScope).pending_count).toBe(0);
	});

	it("uses the owning AINode Turn and rejects cross-Conversation, failed Turn and Graph targets", async () => {
		const { ctx } = await fixture();
		const graph = createGraphFixtureBuilder()
			.start("start")
			.aiNode("ai", { context_mode: "fresh", initial_prompt: "Run" })
			.end("end")
			.edge("in", "start", "ai")
			.edge("out", "ai", "end")
			.build();
		createGraphWithSnapshot(ctx.db, {
			graph_id: "graph",
			graph_snapshot_id: "snapshot",
			graph_json: graphSnapshotDocument(graph),
		});
		createFlowRun(ctx.db, {
			flow_run_id: "flow",
			graph_snapshot_id: "snapshot",
		});
		markFlowRunRunning(ctx.db, "flow");
		createNodeRun(ctx.db, {
			node_run_id: "node",
			flow_run_id: "flow",
			graph_node_id: "ai",
			status: "ready",
		});
		startNodeRun(ctx.db, "node");
		createAINodeTurn(ctx.db, {
			node_run_id: "node",
			prompt: "Run",
			conversation_id: "ai-conversation",
			input_item_id: "ai-initial",
			turn_id: "ai-turn",
		});
		const source = queue(ctx.db, "ai-source", "ai-conversation");
		const req = request(ctx.db, source, "ai-turn");
		expect(guide(ctx, { ...req, expected_turn_id: "turn" }).body).toMatchObject(
			{ error: { code: "steer_target_stale" } },
		);
		expect(guide(ctx, req).body.status).toBe("accepted");
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: source.queue_scope,
			}).body,
		).toMatchObject({
			guide_target: {
				available: true,
				kind: "ainode",
				expected_node_run_id: "node",
			},
		});
		const later = queue(ctx.db, "ai-later", "ai-conversation");
		const laterReq = request(ctx.db, later, "ai-turn", "later-guide");
		failRuntimeException(ctx.db, {
			flow_run_id: "flow",
			node_run_id: "node",
			turn_id: "ai-turn",
			error: { code: "retryable" },
		});
		const after = counts(ctx.db);
		expect(guide(ctx, laterReq).body.status).toBe("failed");
		expect(counts(ctx.db)).toEqual(after);
		expect(readCommandByIdSync(ctx.db, later.command_id)?.status).toBe(
			"queued",
		);
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: "session:flow",
			}).body,
		).toMatchObject({
			guide_target: { available: false, reason: "target_unavailable" },
		});
		expect(
			submitQueueGuideCommand(
				ctx.db,
				{ ...laterReq, queue_scope: "session:flow" },
				{ modelBackedRuntime: true },
			).kind,
		).toBe("rejected");
	});

	it("strictly routes the input-free Guide action and rejects unknown content, authority, method and query fields", async () => {
		const { ctx } = await fixture();
		const source = queue(ctx.db, "source");
		const req = request(ctx.db, source);
		const body = envelope(req);
		const path = `/sessions/${ctx.sessionId}/queue/guide`;
		const send = async (value: unknown, suffix = "", method = "POST") => {
			const response = await handleAppServerHttpMutationRequest(ctx, {
				method,
				path: path + suffix,
				body: JSON.stringify(value),
			});
			return {
				status: response.statusCode,
				body: JSON.parse(response.body) as unknown,
			};
		};
		const before = counts(ctx.db);
		for (const payload of [
			{
				...body.payload,
				input_content: { parts: [{ type: "text", text: "replacement" }] },
			},
			{ ...body.payload, expected_input_item_id: undefined },
			{ ...body.payload, expected_turn_id: null },
			{ ...body.payload, now: "2020" },
			{ ...body.payload, expected_node_run_id: "node" },
		])
			expect((await send({ ...body, payload })).status).toBe(400);
		expect(
			(await send(envelope(req, { actor_id: "other" }))).body,
		).toMatchObject({ error: { code: "steer_not_authorized" } });
		expect((await send(body, "?unexpected=1")).status).toBe(400);
		expect((await send(body, "", "GET")).status).toBe(405);
		expect(counts(ctx.db)).toEqual(before);
		expect((await send(body)).body).toMatchObject({ status: "accepted" });
	});

	it("preserves one image input through Guide, retarget to Queue and Guide again, including historical views", async () => {
		const { ctx } = await fixture();
		const source = accepted(
			submitConversationInputCommand(
				ctx.db,
				{
					command_type: "captain.send_message",
					client_command_id: "cycle-images",
					conversation_id: captainConversationId,
					input: { text: "placeholder" },
				},
				await stageOrderedInputFixture(ctx.db),
			),
		);
		const originalSnapshot = (
			ctx.db.sqlite.prepare("SELECT MAX(event_seq) AS n FROM events").get() as {
				n: number;
			}
		).n;
		const firstRequest = request(ctx.db, source);
		const first = accepted(
			submitQueueGuideCommand(ctx.db, firstRequest, {
				modelBackedRuntime: true,
			}),
		);
		terminalizeTurn(ctx.db, { turn_id: "turn", status: "failed" });
		expect(readTurnSteerSync(ctx.db, first.command_id)?.status).toBe(
			"needs_retarget",
		);
		const next = queue(ctx.db, "next-task");
		applyQueuedCommand(ctx.db, next.command_id, { turn_id: "next-turn" });
		startTurn(ctx.db, "next-turn");
		const carrier = accepted(
			submitTurnSteerActionCommand(ctx.db, {
				command_type: "steer.retarget_as_queue",
				client_command_id: "retarget",
				conversation_id: captainConversationId,
				steer_command_id: first.command_id,
			}),
		);
		expect(carrier.input_item_id).toBe(source.input_item_id);
		const beforeSecond = readCommandQueueStateSync(
			ctx.db,
			captainScope,
		).snapshot_event_seq;
		const beforeCounts = counts(ctx.db);
		const secondRequest = request(ctx.db, carrier, "next-turn", "guide-again");
		const second = accepted(
			submitQueueGuideCommand(ctx.db, secondRequest, {
				modelBackedRuntime: true,
			}),
		);
		const pending = readTurnSteerSync(ctx.db, second.command_id);
		if (!pending) throw new Error("Second Guide missing");
		const pendingSnapshot = (
			ctx.db.sqlite.prepare("SELECT MAX(event_seq) AS n FROM events").get() as {
				n: number;
			}
		).n;
		expect(counts(ctx.db).slice(2)).toEqual(beforeCounts.slice(2));
		expect(pending).toMatchObject({
			input_item_id: source.input_item_id,
			source_queue_command_id: carrier.command_id,
			status: "pending",
		});
		expect(readTurnSteerSync(ctx.db, first.command_id)?.status).toBe(
			"retargeted",
		);
		expect(
			readTurnSteerSync(ctx.db, second.command_id, {
				throughEventSeq: beforeSecond,
			}),
		).toBeNull();
		expect(
			readCommandQueueStateSync(ctx.db, captainScope, {
				throughEventSeq: beforeSecond,
			}).ordered_command_ids,
		).toEqual([carrier.command_id]);
		expect(readCommandQueueStateSync(ctx.db, captainScope).pending_count).toBe(0);
		const oldMessage = readAcceptedMessageDetailFactsSync(
			ctx.db,
			pending.input_item_id,
			{ kind: "event_snapshot", event_seq: originalSnapshot },
		);
		expect(oldMessage?.command).toMatchObject({
			command_id: source.command_id,
			status: "queued",
		});
		expect(oldMessage?.command.steer).toBeUndefined();
		expect(oldMessage?.body).toMatchObject({
			parts: [
				{ type: "text" },
				{ type: "image" },
				{ type: "text" },
				{ type: "image" },
			],
		});
		const model: ModelRequest = {
			model: { provider_id: "fixture", model_id: "fixture" },
			input: [
				{
					kind: "history",
					role_hint: "user",
					layer: "owning_actor_history",
					priority: 7,
					text: pending.text,
					content: pending.parts,
					provenance: { component: "messages", ref: pending.input_item_id },
				},
			],
			provenance: {
				session_id: ctx.sessionId,
				conversation_id: captainConversationId,
				actor_id: "actor_captain",
				turn_id: "next-turn",
			},
		};
		setTurnSteerSelection(model, {
			turn_id: "next-turn",
			command_ids: [second.command_id],
		});
		ctx.db.transaction((tx) =>
			appendStorageModelCallPersistenceEventInTx(tx, {
				event_type: "model.model_call.started",
				operation_id: "second-guide-model",
				model_call_id: "second-guide-model",
				provenance: model.provenance,
				payload: {},
				request: model,
			}),
		);
		expect(readTurnSteerSync(ctx.db, second.command_id)?.status).toBe(
			"applied",
		);
		expect(
			readTurnSteerSync(ctx.db, second.command_id, {
				throughEventSeq: pendingSnapshot,
			})?.status,
		).toBe("pending");
		expect(
			readAcceptedMessageDetailFactsSync(ctx.db, pending.input_item_id)?.command
				.command_id,
		).toBe(source.command_id);
		expect(
			(
				await getConversationPageRoute(ctx, {
					sessionId: ctx.sessionId,
					conversationId: captainConversationId,
				})
			).body,
		).toMatchObject({
			recent_turns: expect.arrayContaining([
				expect.objectContaining({
					turn_id: "next-turn",
					applied_inputs: [
						expect.objectContaining({
							item_id: pending.input_item_id,
							applied_after_item_ordinal: 0,
							steer: expect.objectContaining({
								steer_command_id: second.command_id,
								status: "applied",
							}),
						}),
					],
				}),
			]),
		});
		expect(guide(ctx, secondRequest).body.status).toBe("already_applied");
		expect(
			readAcceptedInputContentSync(ctx.db, pending.input_item_id)?.parts,
		).toEqual(pending.parts);
	});

	it("delivers the exact queued image input through the real Captain loop in the same Turn, once", async () => {
		const db = await openTempSessionDb("queue_guide_captain");
		handles.push(db);
		const first = steerGate(),
			second = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) await first.promise;
			if (ordinal === 2) await second.promise;
			yield* steerText("Acknowledged.");
		});
		const ctx = await steerCaptainContext(db, adapter);
		const original = steerSend(ctx, "original", "Initial task");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			const turnId = readCommandByClientIdSync(db, "original")!
				.applied_turn_id!;
			const source = accepted(
				submitConversationInputCommand(
					db,
					{
						command_type: "captain.send_message",
						client_command_id: "images",
						conversation_id: captainConversationId,
						input: { text: "placeholder" },
					},
					await stageOrderedInputFixture(db),
				),
			);
			const req = request(db, source, turnId);
			expect(guide(ctx, req).body.status).toBe("accepted");
			first.release();
			await expect.poll(() => adapter.requests.length).toBe(2);
			const guided = adapter.requests[1]!.input.filter(
				(item) => item.provenance?.ref === source.input_item_id,
			);
			expect(guided).toHaveLength(1);
			expect(guided[0]!.content?.map((part) => part.type)).toEqual([
				"text",
				"image",
				"text",
				"image",
			]);
			expect(adapter.requests[1]!.provenance.turn_id).toBe(turnId);
			expect(adapter.images[1]).toHaveLength(2);
			expect(guide(ctx, req).body.status).toBe("already_applied");
			const transcript = await getConversationPageRoute(ctx, {
				sessionId: ctx.sessionId,
				conversationId: captainConversationId,
			});
			expect(transcript.body).toMatchObject({
				recent_turns: [
					{
						turn_id: turnId,
						applied_inputs: [
							{ item_id: source.input_item_id, steer: { status: "applied" } },
						],
					},
				],
			});
			if (transcript.body.status !== "ok") throw new Error("Expected transcript");
			const currentTurn = transcript.body.recent_turns[0];
			if (!currentTurn) throw new Error("Expected current Turn");
			const appliedInput = currentTurn.applied_inputs?.[0];
			const earlierReply = currentTurn.items.find((item) => item.item_kind === "assistant_output");
			if (!earlierReply) throw new Error("Expected earlier assistant reply");
			expect(appliedInput?.item_ordinal).toBeLessThan(earlierReply.item_ordinal);
			expect(appliedInput?.applied_after_item_ordinal).toBe(earlierReply.item_ordinal);
			second.release();
			await original;
			await ctx.captainInteractionService?.waitForIdle?.();
			const completed = await getConversationPageRoute(ctx, { sessionId: ctx.sessionId, conversationId: captainConversationId });
			if (completed.body.status !== "ok") throw new Error("Expected completed transcript");
			expect(completed.body.recent_turns[0]?.applied_inputs?.[0]?.applied_after_item_ordinal).toBe(earlierReply.item_ordinal);
			expect(completed.body.recent_turns[0]?.items.at(-1)?.item_ordinal).toBeGreaterThan(earlierReply.item_ordinal);
			expect(adapter.requests).toHaveLength(2);
			expect(counts(db)[3]).toBe(1);
			expect(readCommandQueueStateSync(db, captainScope).pending_count).toBe(0);
		} finally {
			first.release();
			second.release();
			ctx.captainInteractionService?.dispose?.();
			await Promise.allSettled([original]);
			await ctx.captainInteractionService?.waitForIdle?.();
		}
	});
});
