import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AppServerContext,
	getCommandDetailRoute,
	getConversationPageRoute,
	getMessageDetailRoute,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import {
	type AppServerNodeHttpServerInput,
	handleAppServerNodeHttpRequest,
} from "../../../../../server/http/server";
import {
	getQueueEditRoute,
	getQueuePageRoute,
} from "../../../../../server/conversations/queuePages";
import {
	postTurnSteerActionRoute,
	postTurnSteerRoute,
} from "../../../../../server/conversations/steerCommandHandlers";
import type { TurnSteersDTO } from "../../../../../server/conversations/steerRouteContracts";
import { timelineEventToDTO } from "../../../../../server/readModel/timelineEventDtos";
import { commandResultDTOSchema } from "../../../../../core";
import type { TransportConversationInput } from "../../../../../core/contracts/conversationInput";
import {
	applyQueuedCommand,
	createActorConversation,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	ensureCaptainActorConversation,
	readCommandByClientIdSync,
	readTimelineEventsSync,
	type SessionDbHandle,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { cleanupStagedInputUploads } from "../../../../../storage/commands/inputUploadStaging";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support/builders/graphSnapshotDocument";
import {
	ORDERED_INPUT_PNG,
	stageOrderedInputFixture,
} from "../../../../support/fixtures/orderedInput.support";
import {
	SteerAdapter,
	steerCaptainContext,
	steerText,
} from "../../../../support/fixtures/steerRuntime.support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const handles: SessionDbHandle[] = [];
afterEach(() => {
	for (const db of handles.splice(0)) cleanupStagedInputUploads(db);
});
const captainConversationId = "conversation_captain";
async function fixture() {
	const db = await openTempSessionDb("steer_api");
	handles.push(db);
	ensureCaptainActorConversation(db);
	const result = submitCommand(db, {
		command_type: "captain.send_message",
		client_command_id: "original",
		conversation_id: captainConversationId,
		input: { text: "Original task" },
	});
	if (result.kind !== "accepted") throw new Error("Captain admission failed");
	const applied = applyQueuedCommand(db, result.command.command_id);
	if (!applied.applied_turn_id) throw new Error("No Turn");
	startTurn(db, applied.applied_turn_id);
	// Explicit API-boundary capability fixture. Actual factory/runtime is tested separately below.
	const ctx = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		supportsTurnSteer: () => true,
	} as unknown as AppServerContext;
	return { ctx, turnId: applied.applied_turn_id };
}
function envelope(
	id: string,
	turnId: string,
	input: string | TransportConversationInput = "Steer this task",
	requester: Record<string, string> = { actor_id: "actor_captain" },
) {
	return {
		client_command_id: id,
		payload: {
			expected_turn_id: turnId,
			...(typeof input === "string"
				? { message_text: input }
				: { input_content: input }),
			requested_by: requester,
		},
	};
}
function path(ctx: AppServerContext, suffix = "steer", conversation = captainConversationId) {
	return `/sessions/${ctx.sessionId}/conversations/${conversation}/${suffix}`;
}
async function http<T = Record<string, unknown>>(
	ctx: AppServerContext,
	method: string,
	url: string,
	body?: unknown,
	input: AppServerNodeHttpServerInput = {},
) {
	const request = Object.assign(
		Readable.from(
			body === undefined
				? []
				: [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))],
		),
		{ method, url, headers: { "content-type": "application/json" } },
	) as IncomingMessage;
	let status = 0,
		output = "";
	const response = {
		writeHead(v: number) {
			status = v;
		},
		end(v: string) {
			output = v;
		},
	} as unknown as ServerResponse;
	await handleAppServerNodeHttpRequest(ctx, request, response, input);
	return { status, body: JSON.parse(output) as T };
}
async function admit(
	ctx: AppServerContext,
	id: string,
	turnId: string,
	input: string | TransportConversationInput = "Steer this task",
) {
	const response = await http(
		ctx,
		"POST",
		path(ctx),
		envelope(id, turnId, input),
	);
	expect(response.status).toBe(200);
	const body = commandResultDTOSchema.parse(response.body);
	if (body.status !== "accepted") throw new Error(JSON.stringify(body));
	return body.command_id;
}
async function list(ctx: AppServerContext, query = "", conversation = captainConversationId) {
	const value = await http<TurnSteersDTO>(
		ctx,
		"GET",
		path(ctx, `steers${query ? `?${query}` : ""}`, conversation),
	);
	expect(value.status).toBe(200);
	return value.body;
}
function counts(ctx: AppServerContext) {
	return [
		"commands",
		"events",
		"conversation_items",
		"artifacts",
		"artifact_links",
		"turns",
	].map((table) =>
		ctx.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(),
	);
}
function action(id: string) {
	return {
		client_command_id: id,
		payload: { requested_by: { actor_id: "actor_captain" } },
	};
}

describe("Steer actual Node HTTP and typed reads without a listener", () => {
	it("admits ordered images once, exposes exact pending facts and preserves retry after reopen without capability", async () => {
		const { ctx, turnId } = await fixture();
		const input = await stageOrderedInputFixture(ctx.db);
		const id = await admit(ctx, "images", turnId, input);
		const before = counts(ctx);
		const page = await list(ctx);
		expect(page.items).toHaveLength(1);
		const row = page.items[0];
		expect(row).toMatchObject({
			steer_command_id: id,
			target_turn_id: turnId,
			status: "pending",
			client_command_id: "images",
		});
		expect(row.parts.map((part) => part.type)).toEqual([
			"text",
			"image",
			"text",
			"image",
		]);
		expect(row.images.map((image) => image.part_ordinal)).toEqual([1, 3]);
		const raw = JSON.stringify(page);
		expect(raw).not.toContain("upload_token");
		expect(raw).not.toContain(ORDERED_INPUT_PNG.toString("base64"));
		expect(row).not.toHaveProperty("application");
		const message = getMessageDetailRoute(ctx, {
			sessionId: ctx.sessionId,
			messageId: row.input_item_id,
		});
		expect(message.body).toMatchObject({
			command: {
				command_id: id,
				command_type: "turn.steer",
				steer: { status: "pending" },
			},
			body: {
				kind: "text",
				parts: [
					{ type: "text" },
					{ type: "image" },
					{ type: "text" },
					{ type: "image" },
				],
			},
		});
		const transcript = await getConversationPageRoute(ctx, {
			sessionId: ctx.sessionId,
			conversationId: captainConversationId,
		});
		expect(JSON.stringify(transcript.body)).not.toContain(row.input_item_id);
		expect(
			(await http(ctx, "POST", path(ctx), envelope("images", turnId, input)))
				.body,
		).toMatchObject({ status: "accepted", command_id: id });
		expect(counts(ctx)).toEqual(before);
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx),
					envelope("images", turnId, "Changed"),
				)
			).body,
		).toMatchObject({ status: "command_conflict", existing_command_id: id });
		expect(counts(ctx)).toEqual(before);
		ctx.db = await reopenTempSessionDb(ctx.db);
		handles.push(ctx.db);
		ctx.supportsTurnSteer = undefined;
		expect(
			(await http(ctx, "POST", path(ctx), envelope("images", turnId, input)))
				.body,
		).toMatchObject({ status: "accepted", command_id: id });
		expect(counts(ctx)).toEqual(before);
	});
	it("rejects unsupported, wrong exact target, paused and unauthorized admissions before any content consumption", async () => {
		const { ctx, turnId } = await fixture();
		const input = await stageOrderedInputFixture(ctx.db);
		const before = counts(ctx);
		ctx.supportsTurnSteer = undefined;
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx),
					envelope("safe-token", turnId, input),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "steer_runtime_unsupported" },
		});
		expect(counts(ctx)).toEqual(before);
		ctx.supportsTurnSteer = () => true;
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx),
					envelope("safe-token", "other_turn", input),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "steer_target_stale" },
		});
		expect(counts(ctx)).toEqual(before);
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx),
					envelope("safe-token", turnId, input, { actor_id: "missing" }),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "steer_not_authorized" },
		});
		expect(counts(ctx)).toEqual(before);
		expect(await admit(ctx, "safe-token", turnId, input)).toBeTruthy();
		submitCommand(ctx.db, {
			command_type: "session.pause",
			client_command_id: "pause",
			expected_control_sequence: 0,
		});
		const paused = counts(ctx);
		expect(
			(await http(ctx, "POST", path(ctx), envelope("pause-steer", turnId)))
				.body,
		).toMatchObject({
			status: "failed",
			error: { code: "steer_session_paused" },
		});
		expect(counts(ctx)).toEqual(paused);
	});
	it("strictly validates envelope, selectors, requesters and queries, with only content admission receiving the larger body budget", async () => {
		const { ctx, turnId } = await fixture();
		const valid = envelope("strict", turnId);
		const before = counts(ctx);
		for (const body of [
			{ ...valid, extra: true },
			{ ...valid, payload: { ...valid.payload, model: "override" } },
			{
				...valid,
				payload: {
					...valid.payload,
					input_content: { parts: [{ type: "text", text: "duplicate" }] },
				},
			},
			{ ...valid, payload: { ...valid.payload, expected_turn_id: undefined } },
			{
				...valid,
				payload: {
					...valid.payload,
					requested_by: { actor_id: "actor_captain", extra: true },
				},
			},
		])
			expect((await http(ctx, "POST", path(ctx), body)).status).toBe(400);
		const malformed = {
			client_command_id: "getter",
			payload: { ...valid.payload },
		};
		Object.defineProperty(malformed.payload, "message_text", {
			enumerable: true,
			get() {
				throw new Error("must not execute");
			},
		});
		expect(
			postTurnSteerRoute(
				ctx,
				{ sessionId: ctx.sessionId, conversationId: captainConversationId },
				malformed,
			).http_status,
		).toBe(400);
		for (const query of [
			"turn_id=a&turn_id=b",
			"limit=01",
			"snapshot_event_seq=-1",
			"unknown=1",
			"limit=101",
			"cursor=x",
		]) {
			expect(
				(await http(ctx, "GET", path(ctx, `steers?${query}`))).status,
			).toBe(400);
		}
		expect(
			(await http(ctx, "POST", `${path(ctx)}?turn_id=other`, valid)).status,
		).toBe(400);
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx).replace(ctx.sessionId, "foreign"),
					"bad-json",
				)
			).status,
		).toBe(404);
		expect((await http(ctx, "DELETE", path(ctx), valid)).status).toBe(405);
		const padded = JSON.stringify(valid) + " ".repeat(1100 * 1024);
		expect((await http(ctx, "POST", path(ctx), padded)).status).toBe(200);
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, "steers/command_1/cancel"),
					JSON.stringify(action("a")) + " ".repeat(1100 * 1024),
				)
			).status,
		).toBe(413);
		expect(
			(await http(ctx, "POST", path(ctx), padded, { maxBodyBytes: 1024 }))
				.status,
		).toBe(413);
		expect(counts(ctx)[5]).toEqual(before[5]);
	});
	it("keeps snapshot pages stable across cancellation and later admission, with exact cancel retry and no wake", async () => {
		const { ctx, turnId } = await fixture();
		const first = await admit(ctx, "one", turnId);
		await admit(ctx, "two", turnId);
		const page = await list(ctx, "limit=1");
		expect(page.page.has_more).toBe(true);
		const pending = counts(ctx);
		const wake = vi.fn();
		const params = {
			sessionId: ctx.sessionId,
			conversationId: captainConversationId,
			commandId: first,
			action: "cancel" as const,
		};
		expect(
			postTurnSteerActionRoute(ctx, params, action("cancel"), { wake }).body,
		).toMatchObject({ status: "completed" });
		const afterCancel = counts(ctx);
		expect(
			postTurnSteerActionRoute(ctx, params, action("cancel"), { wake }).body,
		).toMatchObject({ status: "already_applied" });
		expect(counts(ctx)).toEqual(afterCancel);
		expect(wake).not.toHaveBeenCalled();
		expect(
			(await http(ctx, "POST", path(ctx), envelope("one", turnId))).body,
		).toMatchObject({
			status: "failed",
			command_id: first,
			error: { code: "steer_cancelled" },
		});
		await admit(ctx, "three", turnId);
		const next = await list(ctx, `limit=1&cursor=${page.page.next_cursor}`);
		expect(next.total_count).toBe(2);
		expect(next.items[0].client_command_id).toBe("two");
		expect(next.page.has_more).toBe(false);
		const old = await list(
			ctx,
			`snapshot_event_seq=${page.snapshot_event_seq}`,
		);
		expect(old.items[0].status).toBe("pending");
		expect((await list(ctx)).items[0].status).toBe("cancelled");
		expect((await list(ctx)).visible_count).toBe(2);
		expect(old.visible_count).toBe(2);
		expect(counts(ctx)[5]).toEqual(pending[5]);
		expect(
			(
				await http(
					ctx,
					"GET",
					path(ctx, `steers?turn_id=${turnId}&cursor=${page.page.next_cursor}`),
				)
			).status,
		).toBe(400);
	});
	it("marks undelivered terminal Steer for retarget and keeps original message identity through Queue promotion", async () => {
		const { ctx, turnId } = await fixture();
		const originalInput = await stageOrderedInputFixture(ctx.db);
		const id = await admit(ctx, "source", turnId, originalInput);
		const pending = await list(ctx);
		const item = pending.items[0].input_item_id;
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, `steers/${id}/retarget`),
					action("early"),
				)
			).body,
		).toMatchObject({ status: "failed", error: { code: "steer_state_stale" } });
		terminalizeTurn(ctx.db, { turn_id: turnId, status: "failed" });
		expect((await list(ctx)).items[0].status).toBe("needs_retarget");
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx),
					envelope("source", turnId, originalInput),
				)
			).body,
		).toMatchObject({
			status: "failed",
			command_id: id,
			error: { code: "steer_needs_retarget" },
		});
		const before = counts(ctx);
		const wake = vi.fn(async () => new Promise<void>(() => {}));
		const params = {
			sessionId: ctx.sessionId,
			conversationId: captainConversationId,
			commandId: id,
			action: "retarget" as const,
		};
		const result = postTurnSteerActionRoute(ctx, params, action("retarget"), {
			wake,
		});
		expect(result.body).toMatchObject({
			status: "accepted",
			command_type: "steer.retarget_as_queue",
		});
		await Promise.resolve();
		expect(wake).toHaveBeenCalledTimes(1);
		if (result.body.status !== "accepted") throw new Error("retarget failed");
		const carrier = result.body.command_id;
		expect(counts(ctx).slice(2)).toEqual(before.slice(2));
		expect(
			postTurnSteerActionRoute(ctx, params, action("retarget"), { wake }).body,
		).toMatchObject({ status: "accepted", command_id: carrier });
		await Promise.resolve();
		expect(wake).toHaveBeenCalledTimes(2);
		const timeline = readTimelineEventsSync(ctx.db, { limit: 100 })
			.events.filter((event) => event.event_type === "steer.retargeted")
			.map((event) => timelineEventToDTO(ctx, event));
		expect(timeline).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					title: "Steer",
					summary: "Undelivered Steer was sent to the Queue.",
				}),
			]),
		);
		expect((await list(ctx)).items[0]).toMatchObject({
			status: "retargeted",
			retarget_command_id: carrier,
		});
		const queue = getQueuePageRoute(ctx, {
			sessionId: ctx.sessionId,
			queueScope: `conversation:${captainConversationId}`,
		});
		expect(queue.body).toMatchObject({
			items: [
				{
					command_id: carrier,
					command_type: "steer.retarget_as_queue",
					origin_steer_command_id: id,
					input_item_id: item,
				},
			],
		});
		const state = readCommandQueueStateSync(ctx.db, `conversation:${captainConversationId}`);
		expect(
			getQueueEditRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: `conversation:${captainConversationId}`,
				commandId: carrier,
				expectedSnapshotEventSeq: state.snapshot_event_seq,
			}).body,
		).toMatchObject({ input_item_id: item });
		const applied = applyQueuedCommand(ctx.db, carrier);
		expect(applied.status).toBe("applied");
		expect(applied.applied_turn_id).not.toBe(turnId);
		expect(
			getCommandDetailRoute(ctx, {
				sessionId: ctx.sessionId,
				commandId: carrier,
			}).body,
		).toMatchObject({
			command_type: "steer.retarget_as_queue",
			target: { kind: "turn_steer", turn_id: turnId },
			effect: { kind: "turn", turn_id: applied.applied_turn_id },
			steer: { steer_command_id: id },
		});
		expect(
			getMessageDetailRoute(ctx, { sessionId: ctx.sessionId, messageId: item })
				.body,
		).toMatchObject({
			command: {
				command_id: id,
				command_type: "turn.steer",
				steer: { retarget_command_id: carrier },
			},
		});
		expect(
			postTurnSteerActionRoute(ctx, params, action("retarget"), { wake }).body,
		).toMatchObject({ status: "already_applied" });
	});
	it("restricts Teammate requesters to their own Conversation, including spawned Teammates, and independently checks the target", async () => {
		const { ctx, turnId } = await fixture();
		aiNode(ctx.db);
		startTurn(ctx.db, "ai_turn");
		const own = {
			actor_id: "ai_actor",
			conversation_id: "ai_conversation",
			turn_id: "ai_turn",
		};
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, "steer", "ai_conversation"),
					envelope("own", "ai_turn", "Own guidance", own),
				)
			).body,
		).toMatchObject({ status: "accepted" });
		expect(
			(await http(ctx, "POST", path(ctx), envelope("cross", turnId, "No", own)))
				.body,
		).toMatchObject({
			status: "failed",
			error: { code: "steer_not_authorized" },
		});
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, "steer", "ai_conversation"),
					envelope("captain-ai", "ai_turn"),
				)
			).body,
		).toMatchObject({ status: "accepted" });
		createActorConversation(ctx.db, {
			actor_kind: "teammate",
			actor_id: "child",
			parent_actor_id: "actor_captain",
			teammate_id: "assistant",
			conversation_id: "child_conversation",
		});
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, "steer", "child_conversation"),
						envelope("child", "missing", "No missing target", {
						actor_id: "child",
						conversation_id: "child_conversation",
					}),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "steer_target_stale" },
		});
	});
});

function aiNode(db: SessionDbHandle) {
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
	return createAINodeTurn(db, {
		node_run_id: "node",
		prompt: "Run",
		teammate_id: "reviewer",
		actor_id: "ai_actor",
		conversation_id: "ai_conversation",
		input_item_id: "ai_initial",
		turn_id: "ai_turn",
	});
}

it("uses the actual model-backed Captain factory and shows delivery at Model start, separately from outcome", async () => {
	const db = await openTempSessionDb("steer_actual_captain");
	handles.push(db);
	const first = gate(),
		second = gate();
	const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
		if (ordinal === 1) await first.promise;
		else if (ordinal === 2) await second.promise;
		yield* steerText("Acknowledged.");
	});
	const ctx = await steerCaptainContext(db, adapter);
	const original = postCaptainUserMessageRoute(
		ctx,
		{ sessionId: ctx.sessionId },
		{
			client_command_id: "actual-original",
			payload: {
				message_text: "Initial question",
				conversation_id: captainConversationId,
				requested_by: { actor_id: "actor_captain", conversation_id: captainConversationId },
			},
		},
	);
	try {
		await expect.poll(() => adapter.requests.length).toBe(1);
		const command = readCommandByClientIdSync(db, "actual-original");
		if (!command?.applied_turn_id) throw new Error("Missing active Captain Turn");
		const turnId = command.applied_turn_id;
		expect(ctx.supportsTurnSteer?.({ conversationId: captainConversationId, turnId })).toBe(
			true,
		);
		const content = await stageOrderedInputFixture(db);
		const id = await admit(ctx, "actual-steer", turnId, content);
		const accepted = await list(ctx);
		expect(accepted.items[0].status).toBe("pending");
		expect(adapter.requests).toHaveLength(1);
		first.release();
		await expect.poll(() => adapter.requests.length).toBe(2);
		const started = await list(ctx);
		expect(started.items[0]).toMatchObject({
			status: "applied",
			application: { model_operation_status: "running" },
		});
		expect(started.items[0].application).not.toHaveProperty("model_outcome");
		const modelParts = adapter.requests[1].input.flatMap(
			(item) => item.content ?? [],
		);
		expect(modelParts.map((part) => part.type)).toEqual([
			"text",
			"image",
			"text",
			"image",
		]);
		expect(
			(await list(ctx, `snapshot_event_seq=${accepted.snapshot_event_seq}`))
				.items[0].status,
		).toBe("pending");
		const commandDetail = getCommandDetailRoute(ctx, {
			sessionId: ctx.sessionId,
			commandId: id,
		}).body;
		expect(commandDetail).toMatchObject({
			command_status: "applied",
			steer: {
				status: "applied",
				application: { model_operation_status: "running" },
			},
		});
		expect(
			(
				await getConversationPageRoute(ctx, {
					sessionId: ctx.sessionId,
					conversationId: captainConversationId,
				})
			).body,
		).toMatchObject({
			recent_turns: [
				{
					turn_id: turnId,
					applied_inputs: [
						{
							item_id: started.items[0].input_item_id,
							steer: { status: "applied" },
						},
					],
				},
			],
		});
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx),
					envelope("actual-steer", turnId, content),
				)
			).body,
		).toMatchObject({ status: "already_applied" });
		second.release();
		await original;
		await ctx.captainInteractionService?.waitForIdle?.();
		expect((await list(ctx)).items[0]).toMatchObject({
			status: "applied",
			application: {
				model_operation_status: "finished",
				model_outcome: "success",
			},
		});
		expect(
			(await list(ctx, `snapshot_event_seq=${started.snapshot_event_seq}`))
				.items[0].application,
		).not.toHaveProperty("model_outcome");
		expect(
			(
				db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns").get() as {
					n: number;
				}
			).n,
		).toBe(1);
	} finally {
		first.release();
		second.release();
		ctx.captainInteractionService?.dispose?.();
		await Promise.allSettled([original]);
		await ctx.captainInteractionService?.waitForIdle?.();
	}
});
function gate() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}
