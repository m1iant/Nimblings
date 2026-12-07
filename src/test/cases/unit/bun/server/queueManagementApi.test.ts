import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import {
	handleAppServerNodeHttpRequest,
	type AppServerNodeHttpServerInput,
} from "../../../../../server/http/server";
import { getCommandDetailRoute } from "../../../../../server/runtime/commandPages";
import {
	getQueueEditRoute,
	getQueuePageRoute,
} from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import type {
	QueueEditDTO,
	QueueManagementAction,
	QueuePageDTO,
} from "../../../../../server/conversations/queueRouteContracts";
import { timelineEventToDTO } from "../../../../../server/readModel/timelineEventDtos";
import { commandResultDTOSchema } from "../../../../../core";
import type { QueueEditContent } from "../../../../../core/contracts/queueManagement";
import {
	applyQueuedCommand,
	createActorConversation,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	ensureCaptainActorConversation,
	readAcceptedInputContentSync,
	deliverFlowRunTerminalAsCaptainInput,
	readCommandByClientIdSync,
	readCommandByIdSync,
	readTimelineEventsSync,
	markFlowRunRunning,
	startNodeRun,
	submitCommand,
	submitConversationInputCommand,
	type CommandRecord,
	type SessionDbHandle,
	type SubmitCommandResult,
} from "../../../../../storage";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import {
	cleanupStagedInputUploads,
	stageInputImageUpload,
} from "../../../../../storage/commands/inputUploadStaging";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support/builders/graphSnapshotDocument";
import {
	ORDERED_INPUT_PNG,
	stageOrderedInputFixture,
} from "../../../../support/fixtures/orderedInput.support";
import { endedFlow } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../../support/common/testTime";

const scope = "conversation:conversation_captain";
const handles: SessionDbHandle[] = [];
afterEach(() => {
	for (const db of handles.splice(0)) cleanupStagedInputUploads(db);
});
async function fixture() {
	const db = await openTempSessionDb("queue_api");
	handles.push(db);
	ensureCaptainActorConversation(db);
	return context(db);
}
function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined)
		throw new Error("Missing expected fixture value");
	return value;
}
function context(db: SessionDbHandle): AppServerContext {
	return {
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
	} as AppServerContext;
}
function accepted(result: SubmitCommandResult): CommandRecord {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error(JSON.stringify(result));
	return result.command;
}
function send(ctx: AppServerContext, id: string, text = id) {
	return accepted(
		submitCommand(ctx.db, {
			client_command_id: id,
			command_type: "captain.send_message",
			conversation_id: "conversation_captain",
			input: { text },
		}),
	);
}
function envelope(
	ctx: AppServerContext,
	id: string,
	fields: Record<string, unknown> = {},
	queueScope = scope,
): { client_command_id: string; payload: Record<string, unknown> } {
	return {
		client_command_id: id,
		payload: {
			queue_scope: queueScope,
			expected_snapshot_event_seq: readCommandQueueStateSync(ctx.db, queueScope)
				.snapshot_event_seq,
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
			},
			...fields,
		},
	};
}
async function http<T = unknown>(
	ctx: AppServerContext,
	method: string,
	path: string,
	body?: unknown,
	options: AppServerNodeHttpServerInput = {},
) {
	const text =
		typeof body === "string"
			? body
			: body === undefined
				? ""
				: JSON.stringify(body);
	const request = Object.assign(Readable.from([Buffer.from(text)]), {
		url: path,
		method,
		headers: { "content-type": "application/json" },
	}) as IncomingMessage;
	let status = 0;
	let output = "";
	const response = {
		writeHead(value: number) {
			status = value;
		},
		end(value: string) {
			output = value;
		},
	} as unknown as ServerResponse;
	await handleAppServerNodeHttpRequest(ctx, request, response, options);
	return { status, body: JSON.parse(output) as T };
}
function path(ctx: AppServerContext, suffix = "") {
	return `/sessions/${ctx.sessionId}/queue${suffix}`;
}
async function list(ctx: AppServerContext, query = `queue_scope=${scope}`) {
	const result = await http<QueuePageDTO>(ctx, "GET", `${path(ctx)}?${query}`);
	expect(result.status, JSON.stringify(result.body)).toBe(200);
	return result.body;
}
async function manage(
	ctx: AppServerContext,
	action: QueueManagementAction,
	id: string,
	fields: Record<string, unknown> = {},
	queueScope = scope,
) {
	const response = await http(
		ctx,
		"POST",
		path(ctx, `/${action}`),
		envelope(ctx, id, fields, queueScope),
	);
	expect(response.status, JSON.stringify(response.body)).toBe(200);
	return commandResultDTOSchema.parse(response.body);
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

describe("Queue management Node HTTP and read DTOs without a listener", () => {
	it("commits all six actions, preserves immutable sequence and presents typed current/as-of effects", async () => {
		const ctx = await fixture();
		const a = send(ctx, "A"),
			b = send(ctx, "B"),
			c = send(ctx, "C");
		const initial = await list(ctx);
		const moved = await manage(ctx, "move", "move", {
			target_command_id: c.command_id,
			before_command_id: a.command_id,
		});
		expect(moved.status).toBe("completed");
		expect((await list(ctx)).items.map((item) => item.command_id)).toEqual([
			c.command_id,
			a.command_id,
			b.command_id,
		]);
		expect(
			getCommandDetailRoute(ctx, {
				sessionId: ctx.sessionId,
				commandId: c.command_id,
			}).body,
		).toMatchObject({ queue: { sequence: c.queue_seq, position: 1 } });
		expect(
			getCommandDetailRoute(ctx, {
				sessionId: ctx.sessionId,
				commandId: c.command_id,
				snapshotEventSeq: initial.snapshot_event_seq,
			}).body,
		).toMatchObject({ queue: { sequence: c.queue_seq, position: 3 } });
		expect((await manage(ctx, "hold", "hold")).status).toBe("completed");
		const held = await list(ctx);
		expect(held).toMatchObject({ held: true, pending_count: 3 });
		expect(held).not.toHaveProperty("automatic_head_command_id");
		const edit = await manage(ctx, "edit", "edit", {
			target_command_id: a.command_id,
			input_content: { parts: [{ type: "text", text: "Revised A" }] },
		});
		if (edit.status !== "completed") throw new Error("Edit did not complete");
		const detail = getCommandDetailRoute(ctx, {
			sessionId: ctx.sessionId,
			commandId: edit.command_id,
		}).body;
		if (
			detail.status !== "ok" ||
			detail.management?.effect.event_type !== "queue.item.edited"
		)
			throw new Error("Missing typed edit detail");
		const replacement = detail.management.effect.replacement_command_id;
		expect(detail).toMatchObject({
			target: { kind: "queue_management", queue_scope: scope },
			management: {
				effect: { old_command_id: a.command_id, effective_position: 2 },
			},
		});
		expect(detail.related_refs).toContainEqual({
			kind: "command",
			session_id: ctx.sessionId,
			command_id: replacement,
		});
		expect((await list(ctx)).items.map((item) => item.command_id)).toEqual([
			c.command_id,
			replacement,
			b.command_id,
		]);
		expect(
			(
				await manage(ctx, "cancel", "cancel", {
					target_command_id: c.command_id,
				})
			).status,
		).toBe("completed");
		expect((await manage(ctx, "clear", "clear")).status).toBe("completed");
		expect(await list(ctx)).toMatchObject({
			held: true,
			pending_count: 0,
			items: [],
		});
		expect((await manage(ctx, "release", "release")).status).toBe("completed");
		expect(await list(ctx)).toMatchObject({ held: false, pending_count: 0 });
		const timeline = readTimelineEventsSync(ctx.db, { limit: 100 })
			.events.filter((event) => event.event_type.startsWith("queue."))
			.map((event) => timelineEventToDTO(ctx, event));
		expect(timeline).toHaveLength(6);
		expect(
			timeline.every(
				(item) =>
					item.title === "Queue" &&
					item.summary.length > 10 &&
					item.refs.some((ref) => ref.kind === "command"),
			),
		).toBe(true);
		expect(JSON.stringify(timeline)).not.toContain("payload_json");
	});

	it("paginates the true pending set with a scope/revision-bound cursor and bounded previews", async () => {
		const ctx = await fixture();
		send(ctx, "A", "x".repeat(40_000));
		send(ctx, "B");
		send(ctx, "C");
		const first = await list(ctx, `queue_scope=${scope}&limit=1`);
		expect(first).toMatchObject({
			pending_count: 3,
			page: { has_more: true, limit: 1 },
			items: [
				{
					effective_position: 1,
					preview_truncated: true,
					preview_parts: [{ type: "text", text: "x".repeat(2_000) }],
				},
			],
		});
		createActorConversation(ctx.db, {
			actor_kind: "ordinary",
			actor_id: "unrelated",
			parent_actor_id: "actor_captain",
			conversation_id: "unrelated_conversation",
		});
		const second = await list(
			ctx,
			`queue_scope=${scope}&limit=2&cursor=${first.page.next_cursor}`,
		);
		expect(second).toMatchObject({
			snapshot_event_seq: first.snapshot_event_seq,
			pending_count: 3,
			page: { has_more: false },
			items: [{ effective_position: 2 }, { effective_position: 3 }],
		});
		expect(
			(
				await http(
					ctx,
					"GET",
					`${path(ctx)}?queue_scope=session:flow&cursor=${first.page.next_cursor}`,
				)
			).status,
		).toBe(400);
		send(ctx, "D");
		expect(
			await http(
				ctx,
				"GET",
				`${path(ctx)}?queue_scope=${scope}&cursor=${first.page.next_cursor}`,
			),
		).toMatchObject({
			status: 409,
			body: {
				status: "stale_snapshot",
				error: { code: "queue_snapshot_stale" },
			},
		});
		for (const query of [
			`queue_scope=${scope}&limit=101`,
			`queue_scope=${scope}&limit=1.0`,
			`queue_scope=${scope}&cursor=garbage`,
			`queue_scope=${scope}&limit=1&limit=2`,
			`queue_scope=${scope}&extra=1`,
			"limit=1",
		])
			expect((await http(ctx, "GET", `${path(ctx)}?${query}`)).status).toBe(
				400,
			);
	});

	it("returns full legacy text and rejects stale or no-longer-queued edit snapshots", async () => {
		const ctx = await fixture();
		const old = send(ctx, "long", "[{actual user JSON}]\n".repeat(2_000));
		const state = await list(ctx);
		const editPath = `${path(ctx, `/items/${old.command_id}/edit`)}?queue_scope=${scope}&expected_snapshot_event_seq=${state.snapshot_event_seq}`;
		const edit = await http<QueueEditDTO>(ctx, "GET", editPath);
		expect(edit).toMatchObject({
			status: 200,
			body: {
				command_id: old.command_id,
				input_item_id: old.input_item_id,
				input_content: {
					parts: [
						{ type: "text", text: "[{actual user JSON}]\n".repeat(2_000) },
					],
				},
				images: [],
			},
		});
		applyQueuedCommand(ctx.db, old.command_id);
		expect((await http(ctx, "GET", editPath)).status).toBe(409);
		expect(
			getQueueEditRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: scope,
				commandId: old.command_id,
				expectedSnapshotEventSeq: readCommandQueueStateSync(ctx.db, scope)
					.snapshot_event_seq,
			}),
		).toMatchObject({
			http_status: 409,
			body: { error: { code: "queue_item_not_editable" } },
		});
	});

	it("retains exact image coordinates, adds staged images in order and retries after replacement promotion/reopen", async () => {
		let ctx = await fixture();
		const content = await stageOrderedInputFixture(ctx.db);
		const old = accepted(
			submitConversationInputCommand(
				ctx.db,
				{
					command_type: "captain.send_message",
					client_command_id: "images",
					conversation_id: "conversation_captain",
					input: {},
				},
				content,
			),
		);
		const source = getQueueEditRoute(ctx, {
			sessionId: ctx.sessionId,
			queueScope: scope,
			commandId: old.command_id,
			expectedSnapshotEventSeq: readCommandQueueStateSync(ctx.db, scope)
				.snapshot_event_seq,
		}).body;
		if (source.status !== "ok") throw new Error("Missing source");
		expect(source.input_content.parts.map((part) => part.type)).toEqual([
			"text",
			"retained_image",
			"text",
			"retained_image",
		]);
		expect(source.images.map((image) => image.part_ordinal)).toEqual([1, 3]);
		expect(
			source.images.every((image) =>
				image.content_url.startsWith(`/sessions/${ctx.sessionId}/artifacts/`),
			),
		).toBe(true);
		expect(JSON.stringify(source)).not.toMatch(
			/upload_token|base64|storage_path/,
		);
		const beforeInvalid = counts(ctx);
		expect(
			await manage(ctx, "edit", "bad_retained", {
				target_command_id: old.command_id,
				input_content: {
					parts: [
						{
							type: "retained_image",
							source_item_id: "other_input",
							part_ordinal: 1,
							artifact_id: required(source.images[0]).artifact_id,
						},
					],
				},
			}),
		).toMatchObject({
			status: "failed",
			error: { code: "queue_retained_image_mismatch" },
		});
		expect(counts(ctx)).toEqual(beforeInvalid);
		const uploaded = await stageInputImageUpload(
			ctx.db,
			Readable.from([ORDERED_INPUT_PNG]),
		);
		const input: QueueEditContent = {
			parts: [
				required(source.input_content.parts[3]),
				{ type: "text", text: "then new" },
				{
					type: "image",
					artifact_id: uploaded.artifact_id,
					upload_token: uploaded.upload_token,
				},
				required(source.input_content.parts[1]),
			],
		};
		const body = envelope(ctx, "edit_images", {
			target_command_id: old.command_id,
			input_content: input,
		});
		const edited = commandResultDTOSchema.parse(
			(await http(ctx, "POST", path(ctx, "/edit"), body)).body,
		);
		if (edited.status !== "completed") throw new Error("Edit failed");
		const row = required((await list(ctx)).items[0]);
		const replacement = required(readCommandByIdSync(ctx.db, row.command_id));
		expect(
			readAcceptedInputContentSync(
				ctx.db,
				required(replacement.input_item_id),
			)?.parts.map((part) =>
				part.type === "image" ? part.artifact_id : part.text,
			),
		).toEqual([
			required(source.images[1]).artifact_id,
			"then new",
			uploaded.artifact_id,
			required(source.images[0]).artifact_id,
		]);
		expect(
			readAcceptedInputContentSync(
				ctx.db,
				required(old.input_item_id),
			)?.parts.map((part) => part.type),
		).toEqual(["text", "image", "text", "image"]);
		applyQueuedCommand(ctx.db, replacement.command_id);
		handles.splice(handles.indexOf(ctx.db), 1);
		cleanupStagedInputUploads(ctx.db);
		ctx = context(await reopenTempSessionDb(ctx.db));
		handles.push(ctx.db);
		const before = counts(ctx);
		const retry = commandResultDTOSchema.parse(
			(await http(ctx, "POST", path(ctx, "/edit"), body)).body,
		);
		expect(retry).toMatchObject({
			status: "already_applied",
			current_ref: { kind: "command", command_id: edited.command_id },
		});
		expect(retry).not.toHaveProperty("command_id");
		expect(counts(ctx)).toEqual(before);
		body.payload.input_content = { parts: [...input.parts].reverse() };
		expect(
			(await http(ctx, "POST", path(ctx, "/edit"), body)).body,
		).toMatchObject({
			status: "command_conflict",
			existing_command_id: edited.command_id,
		});
	});

	it("accepts 128 text parts within the edit-only transport budget and reads back their normalized text", async () => {
		const ctx = await fixture();
		const old = send(ctx, "old");
		const text = "\u0001".repeat(256 * 1024 - 127);
		const input = {
			parts: [
				{ type: "text", text },
				...Array.from({ length: 127 }, () => ({ type: "text", text: "" })),
			],
		};
		const body = envelope(ctx, "large_edit", {
			target_command_id: old.command_id,
			input_content: input,
		});
		expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(
			1024 * 1024,
		);
		expect(
			await http(ctx, "POST", path(ctx, "/edit"), body, { maxBodyBytes: 1024 }),
		).toMatchObject({ status: 413 });
		expect(await http(ctx, "POST", path(ctx, "/hold"), body)).toMatchObject({
			status: 413,
		});
		expect(
			(await http(ctx, "POST", path(ctx, "/edit"), body)).body,
		).toMatchObject({ status: "completed" });
		const next = required((await list(ctx)).items[0]);
		const full = getQueueEditRoute(ctx, {
			sessionId: ctx.sessionId,
			commandId: next.command_id,
			queueScope: scope,
			expectedSnapshotEventSeq: readCommandQueueStateSync(ctx.db, scope)
				.snapshot_event_seq,
		}).body;
		if (full.status !== "ok") throw new Error("Missing full edit");
		// Pure-text edits share new-message storage; the 128 transport parts join with newlines.
		expect(full.input_content.parts).toEqual([{ type: "text", text: text + "\n".repeat(127) }]);
	}, testTime(30_000));

	it("rejects unknown/ambiguous request fields without writes and safely reports exact stale/target failures", async () => {
		const ctx = await fixture();
		const old = send(ctx, "old");
		const good = envelope(ctx, "bad");
		const before = counts(ctx);
		for (const body of [
			{ ...good, extra: true },
			{ ...good, payload: { ...good.payload, extra: true } },
			{
				...good,
				payload: {
					...good.payload,
					requested_by: { actor_id: "actor_captain", extra: true },
				},
			},
			{ ...good, payload: { ...good.payload, command_type: "queue.clear" } },
			{ ...good, payload: { ...good.payload, now: "2026-09-12T00:00:00Z" } },
			{
				...good,
				payload: { ...good.payload, expected_snapshot_event_seq: 0.5 },
			},
			{ ...good, client_command_id: "x".repeat(257) },
		])
			expect((await http(ctx, "POST", path(ctx, "/hold"), body)).status).toBe(
				400,
			);
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, "/move"),
					envelope(ctx, "both", {
						target_command_id: old.command_id,
						before_command_id: "a",
						after_command_id: "b",
					}),
				)
			).status,
		).toBe(400);
		expect(counts(ctx)).toEqual(before);
		const stale = envelope(ctx, "stale", { target_command_id: old.command_id });
		send(ctx, "later");
		expect(
			commandResultDTOSchema.parse(
				(await http(ctx, "POST", path(ctx, "/cancel"), stale)).body,
			),
		).toMatchObject({
			status: "failed",
			error: { code: "queue_snapshot_stale" },
		});
		expect(
			await manage(ctx, "cancel", "missing", { target_command_id: "missing" }),
		).toMatchObject({
			status: "failed",
			error: { code: "queue_item_not_queued" },
		});
		expect(
			await manage(ctx, "move", "bad_neighbor", {
				target_command_id: old.command_id,
				before_command_id: "missing",
			}),
		).toMatchObject({
			status: "failed",
			error: { code: "queue_neighbor_stale" },
		});
	});

	it("checks wrong Session before consuming JSON and requires exact read query and method", async () => {
		const ctx = await fixture();
		const before = counts(ctx);
		expect(
			await http(ctx, "POST", "/sessions/other/queue/hold", "not JSON"),
		).toMatchObject({
			status: 404,
			body: { status: "not_found", session_id: "other" },
		});
		expect(
			await http(ctx, "GET", "/sessions/other/queue?junk=1"),
		).toMatchObject({ status: 404 });
		expect(await http(ctx, "GET", path(ctx, "/hold"))).toMatchObject({
			status: 405,
		});
		expect(await http(ctx, "POST", path(ctx), {})).toMatchObject({
			status: 405,
		});
		expect(
			await http(
				ctx,
				"POST",
				path(ctx, "/hold?extra=1"),
				envelope(ctx, "query"),
			),
		).toMatchObject({ status: 400 });
		expect(
			await http(
				ctx,
				"GET",
				`${path(ctx, "/items/any/edit")}?queue_scope=${scope}`,
			),
		).toMatchObject({ status: 400 });
		expect((await list(ctx)).pending_count).toBe(0);
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: "conversation:unknown",
			}),
		).toMatchObject({ http_status: 404 });
		expect(counts(ctx)).toEqual(before);
	});

	it("authorizes Captain across scopes and Teammate or node owners only within their own scope", async () => {
		const ctx = await fixture();
		aiNode(ctx.db);
		const aiScope = "conversation:ai_conversation";
		const own = envelope(
			ctx,
			"own",
			{
				requested_by: {
					actor_id: "ai_actor",
					conversation_id: "ai_conversation",
					turn_id: "ai_turn",
				},
			},
			aiScope,
		);
		expect(
			(await http(ctx, "POST", path(ctx, "/hold"), own)).body,
		).toMatchObject({ status: "completed" });
		for (const queueScope of [scope, "session:flow", "conversation:other"]) {
			const body = envelope(
				ctx,
				`deny_${queueScope}`,
				{
					requested_by: {
						actor_id: "ai_actor",
						conversation_id: "ai_conversation",
						turn_id: "ai_turn",
					},
				},
				queueScope,
			);
			expect(
				(await http(ctx, "POST", path(ctx, "/clear"), body)).body,
			).toMatchObject({
				status: "failed",
				error: { code: "queue_management_not_authorized" },
			});
		}
		expect(
			await manage(ctx, "release", "captain_release", {}, aiScope),
		).toMatchObject({ status: "completed" });
		expect(
			await manage(ctx, "hold", "captain_graph", {}, "session:flow"),
		).toMatchObject({ status: "completed" });
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, "/hold"),
					envelope(ctx, "wrong_turn", {
						requested_by: { actor_id: "actor_captain", turn_id: "ai_turn" },
					}),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "queue_management_not_authorized" },
		});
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
					path(ctx, "/hold"),
					envelope(
						ctx,
						"child",
						{
							requested_by: {
								actor_id: "child",
								conversation_id: "child_conversation",
							},
						},
						"conversation:child_conversation",
					),
				)
			).body,
		).toMatchObject({
			status: "completed",
		});
	});

	it("marks a queued runtime notice as not editable and says why, while a person's own input stays editable", async () => {
		const ctx = await fixture();
		expect(await manage(ctx, "hold", "hold_for_notice")).toMatchObject({ status: "completed" });
		send(ctx, "own_message", "my own words");
		// A real notice: the end of a Flow queued as Captain input with its delivery record (the entries refuse a reserved id from a person).
		let second = 0;
		endedFlow({ db: ctx.db, tick: () => new Date(Date.UTC(2030, 0, 1, 0, 0, ++second)).toISOString() }, "flow_notice_a");
		const queuedNotice = deliverFlowRunTerminalAsCaptainInput(ctx.db, { flow_run_id: "flow_notice_a", render: () => "Flow ended" });
		if (queuedNotice.kind !== "queued") throw new Error(`notice not queued: ${queuedNotice.reason}`);
		const notice = required(readCommandByClientIdSync(ctx.db, queuedNotice.client_command_id));
		const queue = await list(ctx);
		const row = (id: string) => queue.items.find((item) => item.command_id === id);
		expect(row(notice.command_id)).toMatchObject({ kind: "input", can_edit: false });
		expect((row(notice.command_id) as { edit_unavailable_reason?: string }).edit_unavailable_reason).toMatch(/notice/i);
		const own = queue.items.find((item) => item.kind === "input" && item.command_id !== notice.command_id);
		expect(own).toMatchObject({ kind: "input", can_edit: true });
		expect((own as { edit_unavailable_reason?: string }).edit_unavailable_reason).toBeUndefined();
	});

	it("displays one FlowRun row, refuses editing and leaves graph execution to the existing runtime", async () => {
		const ctx = await fixture();
		aiNode(ctx.db);
		const graph = accepted(
			submitCommand(ctx.db, {
				command_type: "graph.run",
				client_command_id: "queued_graph",
				graph_id: "graph",
				graph_snapshot_id: "snapshot",
			}),
		);
		const queue = await list(ctx, "queue_scope=session:flow");
		expect(queue).toMatchObject({
			pending_count: 1,
			items: [
				{
					kind: "graph_run",
					graph_id: "graph",
					graph_snapshot_id: "snapshot",
					command_id: graph.command_id,
					can_edit: false,
				},
			],
		});
		expect(
			getQueueEditRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: "session:flow",
				commandId: graph.command_id,
				expectedSnapshotEventSeq: queue.snapshot_event_seq,
			}),
		).toMatchObject({
			http_status: 400,
			body: { error: { code: "queue_edit_unsupported" } },
		});
		expect(
			await manage(
				ctx,
				"edit",
				"edit_graph",
				{
					target_command_id: graph.command_id,
					input_content: { parts: [{ type: "text", text: "no" }] },
				},
				"session:flow",
			),
		).toMatchObject({
			status: "failed",
			error: { code: "queue_edit_unsupported" },
		});
	});

	it("acknowledges committed effects without awaiting background work, including exact retries", async () => {
		const ctx = await fixture();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const wake = vi.fn(() => gate);
		const body = envelope(ctx, "hold");
		try {
			const first = await postQueueManagementRoute(
				ctx,
				{ sessionId: ctx.sessionId, action: "hold" },
				body,
				{ wake },
			);
			expect(first.body).toMatchObject({ status: "completed" });
			expect(
				getQueuePageRoute(ctx, { sessionId: ctx.sessionId, queueScope: scope })
					.body,
			).toMatchObject({ held: true });
			expect(
				(
					await postQueueManagementRoute(
						ctx,
						{ sessionId: ctx.sessionId, action: "hold" },
						body,
						{ wake },
					)
				).body,
			).toMatchObject({ status: "already_applied" });
			expect(wake).toHaveBeenCalledTimes(2);
		} finally {
			release();
			await gate;
		}
	});

	it("takes a bounded own-data snapshot without invoking accessors and preserves literal Markdown/JSON text", async () => {
		const ctx = await fixture();
		const old = send(ctx, "old");
		let accessed = false;
		const body = envelope(ctx, "getter");
		Object.defineProperty(body.payload, "requested_by", {
			enumerable: true,
			get() {
				accessed = true;
				return { actor_id: "actor_captain" };
			},
		});
		expect(
			(
				await postQueueManagementRoute(
					ctx,
					{ sessionId: ctx.sessionId, action: "hold" },
					body,
				)
			).http_status,
		).toBe(400);
		expect(accessed).toBe(false);
		const text =
			'[Report](https://example.test)\n[1] explanation\n{placeholder}\n{"user":true}';
		expect(
			await manage(ctx, "edit", "literal", {
				target_command_id: old.command_id,
				input_content: { parts: [{ type: "text", text }] },
			}),
		).toMatchObject({ status: "completed" });
		const row = required((await list(ctx)).items[0]);
		expect(row).toMatchObject({ preview_parts: [{ type: "text", text }] });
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
