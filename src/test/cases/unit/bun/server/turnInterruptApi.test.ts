import { failRuntimeException, completeTurnWithAssistantOutput } from "../../../../../storage";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { getCommandDetailRoute } from "../../../../../server/runtime/commandPages";
import { getConversationPageRoute } from "../../../../../server/conversations/conversationPages";
import { getMessageDetailRoute } from "../../../../../server/conversations/messagePages";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postTurnInterruptRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import {
	handleAppServerNodeHttpRequest,
	type AppServerNodeHttpServerInput,
} from "../../../../../server/http/server";
import { timelineEventToDTO } from "../../../../../server/readModel/timelineEventDtos";
import { commandResultDTOSchema } from "../../../../../core";
import type { TransportConversationInput } from "../../../../../core/contracts/conversationInput";
import type {
	QueueRunNowRequest,
	TurnInterruptRequest,
} from "../../../../../core/contracts/turnInterrupt";
import {
	applyQueuedCommand,
	createActorConversation,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	ensureCaptainActorConversation,
	readAcceptedInputContentSync,
	readCommandByIdSync,
	readTimelineEventsSync,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	submitCommand,
	submitConversationInputCommand,
	terminalizeTurn,
	type SessionDbHandle,
	type SubmitCommandResult,
} from "../../../../../storage";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import {
	submitTurnSteerActionCommand,
	submitTurnSteerCommand,
} from "../../../../../storage/conversations/turnSteerFactOwner";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { cleanupStagedInputUploads } from "../../../../../storage/commands/inputUploadStaging";
import {
	markTurnInterruptCleanupPrepared,
	markTurnInterruptCleanupProgress,
	markTurnInterruptCleanupRetryRequired,
	submitQueueRunNowCommand,
	submitTurnInterruptCommand,
} from "../../../../../storage/conversations/turnInterruptFactOwner";
import {
	readTurnInterruptSummarySync,
	turnInterruptCleanupKeys,
} from "../../../../../storage/conversations/turnInterruptState";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support/builders/graphSnapshotDocument";
import {
	ORDERED_INPUT_PNG,
	stageOrderedInputFixture,
} from "../../../../support/fixtures/orderedInput.support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const captainConversationId = "conversation_captain";
const scope = `conversation:${captainConversationId}`;
const handles: SessionDbHandle[] = [];
afterEach(() => {
	for (const db of handles.splice(0)) cleanupStagedInputUploads(db);
});

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined)
		throw new Error("Missing fixture coordinate");
	return value;
}

function accepted(result: SubmitCommandResult) {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error(JSON.stringify(result));
	return result.command;
}
function context(db: SessionDbHandle) {
	const ctx = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
	} as AppServerContext;
	// Explicit coordinator contract fixture: real writers, no external cancellation
	// or scheduler. Main's runtime suite verifies physical cleanup and execution.
	ctx.interruptExecutionService = {
		supports: vi.fn(() => true),
		submit: vi.fn((request: TurnInterruptRequest | QueueRunNowRequest) =>
			"queue_scope" in request
				? submitQueueRunNowCommand(db, request, { runtimeAvailable: true })
				: submitTurnInterruptCommand(db, request, { runtimeAvailable: true }),
		),
		retryCleanup: vi.fn(),
		waitForIdle: vi.fn(async () => {}),
	};
	return ctx;
}
async function fixture(active = true) {
	const db = await openTempSessionDb("interrupt_api");
	handles.push(db);
	ensureCaptainActorConversation(db);
	const ctx = context(db);
	if (!active) return { ctx, turnId: null };
	const original = send(ctx, "original");
	const applied = applyQueuedCommand(db, original.command_id);
	if (!applied.applied_turn_id) throw new Error("Missing original Turn");
	startTurn(db, applied.applied_turn_id);
	return { ctx, turnId: applied.applied_turn_id };
}
function send(ctx: AppServerContext, id: string) {
	return accepted(
		submitCommand(ctx.db, {
			command_type: "captain.send_message",
			client_command_id: id,
			conversation_id: captainConversationId,
			input: { text: id },
		}),
	);
}
function fresh(
	id: string,
	turnId: string | null,
	input: string | TransportConversationInput = "New task",
	extra: Record<string, unknown> = {},
) {
	return {
		client_command_id: id,
		payload: {
			expected_turn_id: turnId,
			...(typeof input === "string"
				? { message_text: input }
				: { input_content: input }),
			requested_by: { actor_id: "actor_captain" },
			...extra,
		},
	};
}
function runNow(
	ctx: AppServerContext,
	id: string,
	selectedId: string,
	turnId: string | null,
	extra: Record<string, unknown> = {},
) {
	return {
		client_command_id: id,
		payload: {
			queue_scope: scope,
			target_command_id: selectedId,
			expected_snapshot_event_seq: readCommandQueueStateSync(ctx.db, scope)
				.snapshot_event_seq,
			expected_turn_id: turnId,
			requested_by: { actor_id: "actor_captain" },
			...extra,
		},
	};
}
function path(ctx: AppServerContext, conversation = captainConversationId) {
	return `/sessions/${ctx.sessionId}/conversations/${conversation}/interrupt`;
}
function runPath(ctx: AppServerContext) {
	return `/sessions/${ctx.sessionId}/queue/run-now`;
}
async function http(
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
		writeHead(value: number) {
			status = value;
		},
		end(value: string) {
			output = value;
		},
	} as unknown as ServerResponse;
	await handleAppServerNodeHttpRequest(ctx, request, response, input);
	return { status, body: JSON.parse(output) };
}
function counts(ctx: AppServerContext) {
	return [
		"commands",
		"events",
		"conversation_items",
		"turns",
		"artifacts",
		"artifact_links",
	].map((table) =>
		ctx.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(),
	);
}
function command(
	ctx: AppServerContext,
	commandId: string,
	snapshotEventSeq?: number,
) {
	return getCommandDetailRoute(ctx, {
		sessionId: ctx.sessionId,
		commandId,
		...(snapshotEventSeq === undefined ? {} : { snapshotEventSeq }),
	}).body;
}
function summary(ctx: AppServerContext, id: string) {
	const value = readTurnInterruptSummarySync(ctx.db, id);
	if (!value) throw new Error("Missing interruption summary");
	return value;
}
function cleanupCoordinate(ctx: AppServerContext, id: string) {
	const state = summary(ctx, id);
	if (!state.cleanup.scope || state.cleanup.required_event_seq === undefined)
		throw new Error("Missing cleanup scope");
	return {
		command_id: id,
		required_event_seq: state.cleanup.required_event_seq,
		scope: state.cleanup.scope,
	};
}

describe("Interrupt actual Node HTTP and typed reads without a listener", () => {
	it("admits one ordered input and resolves the same identity after reopen without a coordinator", async () => {
		const { ctx, turnId } = await fixture();
		const input = await stageOrderedInputFixture(ctx.db),
			request = fresh("image-interrupt", turnId, input);
		const admitted = await http(ctx, "POST", path(ctx), request);
		expect(admitted.status).toBe(200);
		const result = commandResultDTOSchema.parse(admitted.body);
		if (result.status !== "accepted") throw new Error(JSON.stringify(result));
		const state = summary(ctx, result.command_id);
		expect(state).toMatchObject({
			old_turn_id: turnId,
			cleanup: { status: "pending" },
		});
		expect(state.replacement_turn_id).not.toBe(turnId);
		const detail = getMessageDetailRoute(ctx, {
			sessionId: ctx.sessionId,
			messageId: state.input_item_id,
		}).body;
		expect(detail).toMatchObject({
			body: {
				kind: "text",
				parts: [
					{ type: "text" },
					{ type: "image" },
					{ type: "text" },
					{ type: "image" },
				],
			},
			command: { command_id: result.command_id },
			interrupt: { cleanup: { status: "pending" } },
		});
		const wire = JSON.stringify(detail);
		expect(wire).not.toContain("upload_token");
		expect(wire).not.toContain(ORDERED_INPUT_PNG.toString("base64"));
		expect(wire).not.toContain('"completed_keys"');
		expect(wire).not.toContain('"operations"');
		expect(ctx.interruptExecutionService?.submit).toHaveBeenCalledTimes(1);
		expect(ctx.interruptExecutionService?.retryCleanup).not.toHaveBeenCalled();
		expect(ctx.interruptExecutionService?.waitForIdle).not.toHaveBeenCalled();
		const reopened = await reopenTempSessionDb(ctx.db);
		handles.push(reopened);
		const retryContext = context(reopened);
		delete retryContext.interruptExecutionService;
		const before = counts(retryContext);
		expect(
			(await http(retryContext, "POST", path(retryContext), request)).body,
		).toMatchObject({ status: "accepted", command_id: result.command_id });
		expect(counts(retryContext)).toEqual(before);
		expect(
			(
				await http(
					retryContext,
					"POST",
					path(retryContext),
					fresh("image-interrupt", turnId, "Changed"),
				)
			).body,
		).toMatchObject({
			status: "command_conflict",
			existing_command_id: result.command_id,
		});
		expect(counts(retryContext)).toEqual(before);
	});

	it("returns retry-required and prepared separately, with bounded current and historical cleanup details", async () => {
		const { ctx, turnId } = await fixture();
		const request = fresh("cleanup", turnId);
		const admitted = await http(ctx, "POST", path(ctx), request),
			id = admitted.body.command_id as string;
		expect(admitted.body.status).toBe("accepted");
		const coordinate = cleanupCoordinate(ctx, id);
		markTurnInterruptCleanupRetryRequired(ctx.db, {
			...coordinate,
			failure_codes: ["model_cleanup_timeout"],
		});
		const failed = commandResultDTOSchema.parse(
			(await http(ctx, "POST", path(ctx), request)).body,
		);
		expect(failed).toMatchObject({
			status: "failed",
			command_id: id,
			error: {
				code: "cleanup_retry_required",
				details: { command_ref: { kind: "command", command_id: id } },
			},
		});
		expect(command(ctx, id)).toMatchObject({
			interrupt: {
				cleanup: {
					status: "retry_required",
					failure_codes: ["model_cleanup_timeout"],
				},
			},
		});
		markTurnInterruptCleanupProgress(ctx.db, {
			...coordinate,
			completed_keys: turnInterruptCleanupKeys(coordinate.scope),
		});
		markTurnInterruptCleanupPrepared(ctx.db, coordinate);
		const before = counts(ctx);
		expect((await http(ctx, "POST", path(ctx), request)).body).toMatchObject({
			status: "already_applied",
			current_ref: { command_id: id },
		});
		expect(counts(ctx)).toEqual(before);
		expect(command(ctx, id)).toMatchObject({
			interrupt: { cleanup: { status: "prepared" } },
		});
		expect(command(ctx, id, coordinate.required_event_seq)).toMatchObject({
			interrupt: { cleanup: { status: "pending" } },
		});
		expect(JSON.stringify(command(ctx, id))).not.toContain("model_outcome");
		const timeline = readTimelineEventsSync(ctx.db, { limit: 100 })
			.events.filter((event) => event.event_type.startsWith("interrupt."))
			.map((event) => timelineEventToDTO(ctx, event));
		expect(timeline.map((event) => event.summary)).toEqual(
			expect.arrayContaining([
				"Replacement execution is waiting for interrupted work to stop.",
				"Cleanup needs retry before replacement can execute.",
				"Interrupted work finished cleanup; replacement can proceed when execution is allowed.",
			]),
		);
	});

	it("runs an exact held idle item without new image content, retaining sibling order and original admission", async () => {
		const { ctx } = await fixture(false),
			first = send(ctx, "first");
		const selected = accepted(
			submitConversationInputCommand(
				ctx.db,
				{
					command_type: "captain.send_message",
					client_command_id: "selected",
					conversation_id: captainConversationId,
					input: {},
				},
				await stageOrderedInputFixture(ctx.db),
			),
		);
		const last = send(ctx, "last");
		accepted(
			submitQueueManagementCommand(ctx.db, {
				command_type: "queue.hold",
				client_command_id: "hold",
				queue_scope: scope,
				expected_snapshot_event_seq: readCommandQueueStateSync(ctx.db, scope)
					.snapshot_event_seq,
			}),
		);
		const beforeInput = readAcceptedInputContentSync(
				ctx.db,
				required(selected.input_item_id),
			),
			before = counts(ctx);
		const request = runNow(ctx, "run-selected", selected.command_id, null);
		const response = await http(ctx, "POST", runPath(ctx), request);
		expect(commandResultDTOSchema.parse(response.body)).toMatchObject({
			status: "completed",
			command_type: "queue.item.run_now",
		});
		const state = summary(ctx, response.body.command_id);
		expect(state).toMatchObject({
			input_command_id: selected.command_id,
			selected_command_id: selected.command_id,
			input_item_id: selected.input_item_id,
			cleanup: { status: "not_required" },
		});
		expect(state).not.toHaveProperty("old_turn_id");
		expect(readCommandByIdSync(ctx.db, selected.command_id)).toMatchObject({
			status: "applied",
			applied_turn_id: state.replacement_turn_id,
		});
		expect(
			readCommandByIdSync(ctx.db, state.interrupt_command_id)?.applied_turn_id,
		).toBeNull();
		expect(
			readAcceptedInputContentSync(ctx.db, required(selected.input_item_id)),
		).toEqual(beforeInput);
		expect(counts(ctx)[2]).toEqual(before[2]);
		expect(counts(ctx).slice(4)).toEqual(before.slice(4));
		expect(readCommandQueueStateSync(ctx.db, scope)).toMatchObject({
			held: true,
			ordered_command_ids: [first.command_id, last.command_id],
		});
		expect(
			getMessageDetailRoute(ctx, {
				sessionId: ctx.sessionId,
				messageId: required(selected.input_item_id),
			}).body,
		).toMatchObject({
			command: {
				command_id: selected.command_id,
				command_type: "captain.send_message",
			},
			interrupt: { interrupt_command_id: state.interrupt_command_id },
		});
		delete ctx.interruptExecutionService;
		expect((await http(ctx, "POST", runPath(ctx), request)).body).toMatchObject(
			{ status: "already_applied" },
		);
	});

	it("runs a retarget carrier while retaining the original Steer admission and accepted images", async () => {
		const { ctx, turnId } = await fixture();
		const steer = accepted(
			submitTurnSteerCommand(
				ctx.db,
				{
					client_command_id: "original-steer",
					conversation_id: captainConversationId,
					expected_turn_id: required(turnId),
					input_content: await stageOrderedInputFixture(ctx.db),
				},
				{ modelBackedRuntime: true },
			),
		);
		terminalizeTurn(ctx.db, { turn_id: required(turnId), status: "completed" });
		const carrier = accepted(
			submitTurnSteerActionCommand(ctx.db, {
				command_type: "steer.retarget_as_queue",
				client_command_id: "carrier",
				conversation_id: captainConversationId,
				steer_command_id: steer.command_id,
			}),
		);
		const before = readAcceptedInputContentSync(
			ctx.db,
			required(steer.input_item_id),
		);
		const request = runNow(ctx, "run-carrier", carrier.command_id, null);
		const result = await http(ctx, "POST", runPath(ctx), request);
		expect(result.body.status).toBe("completed");
		const state = summary(ctx, result.body.command_id);
		expect(state).toMatchObject({
			input_command_id: carrier.command_id,
			selected_command_id: carrier.command_id,
			input_item_id: steer.input_item_id,
		});
		expect(
			getMessageDetailRoute(ctx, {
				sessionId: ctx.sessionId,
				messageId: required(steer.input_item_id),
			}).body,
		).toMatchObject({
			command: {
				command_id: steer.command_id,
				command_type: "turn.steer",
				steer: { retarget_command_id: carrier.command_id },
			},
			interrupt: { interrupt_command_id: state.interrupt_command_id },
		});
		expect(
			readAcceptedInputContentSync(ctx.db, required(steer.input_item_id)),
		).toEqual(before);
		expect((await http(ctx, "POST", runPath(ctx), request)).body.status).toBe(
			"already_applied",
		);
	});

	it("rejects unsupported, stale active/idle, paused and unauthorized work without accepting content", async () => {
		const { ctx, turnId } = await fixture(),
			input = await stageOrderedInputFixture(ctx.db);
		const service = ctx.interruptExecutionService;
		delete ctx.interruptExecutionService;
		const before = counts(ctx);
		expect(
			(await http(ctx, "POST", path(ctx), fresh("unsupported", turnId, input)))
				.body,
		).toMatchObject({
			status: "failed",
			error: { code: "interrupt_runtime_unsupported" },
		});
		ctx.interruptExecutionService = service;
		for (const body of [
			fresh("stale", "missing", input),
			fresh("wrong-captain-node", turnId, input, { expected_node_run_id: "node" }),
			fresh("unauthorized", turnId, input, {
				requested_by: { actor_id: "unknown" },
			}),
		]) {
			expect((await http(ctx, "POST", path(ctx), body)).body.status).toBe(
				"failed",
			);
		}
		expect(counts(ctx)).toEqual(before);
		const selected = send(ctx, "queued"),
			stable = counts(ctx);
		expect(
			(
				await http(
					ctx,
					"POST",
					runPath(ctx),
					runNow(ctx, "wrong-idle", selected.command_id, null),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "interrupt_target_stale" },
		});
		expect(
			(
				await http(
					ctx,
					"POST",
					runPath(ctx),
					runNow(ctx, "wrong-snapshot", selected.command_id, turnId, {
						expected_snapshot_event_seq: 0,
					}),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "interrupt_queue_stale" },
		});
		expect(counts(ctx)).toEqual(stable);
		accepted(
			submitCommand(ctx.db, {
				command_type: "session.pause",
				client_command_id: "pause",
				expected_control_sequence: 0,
			}),
		);
		const paused = counts(ctx);
		expect(
			(await http(ctx, "POST", path(ctx), fresh("paused", turnId, input))).body,
		).toMatchObject({
			status: "failed",
			error: { code: "interrupt_session_paused" },
		});
		expect(counts(ctx)).toEqual(paused);
		accepted(
			submitCommand(ctx.db, {
				command_type: "session.continue",
				client_command_id: "continue",
				expected_control_sequence: 1,
			}),
		);
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx),
					fresh("accepted-token", turnId, input),
				)
			).body.status,
		).toBe("accepted");
	});

	it("keeps strict route/query/body boundaries and uses the larger budget only for fresh input", async () => {
		const { ctx, turnId } = await fixture();
		const before = counts(ctx);
		for (const body of [
			fresh("null", null),
			{ ...fresh("extra", turnId), extra: true },
			fresh("both", turnId, "a", {
				input_content: { parts: [{ type: "text", text: "b" }] },
			}),
			fresh("config", turnId, "a", { model: "other" }),
		])
			expect((await http(ctx, "POST", path(ctx), body)).status).toBe(400);
		const selected = runNow(ctx, "run", "missing", null);
		delete (selected.payload as Partial<typeof selected.payload>)
			.expected_turn_id;
		expect((await http(ctx, "POST", runPath(ctx), selected)).status).toBe(400);
		expect(
			(
				await http(
					ctx,
					"POST",
					runPath(ctx),
					runNow(ctx, "body", "missing", null, { message_text: "not allowed" }),
				)
			).status,
		).toBe(400);
		expect(
			(await http(ctx, "POST", `${path(ctx)}?extra=1`, fresh("query", turnId)))
				.status,
		).toBe(400);
		expect((await http(ctx, "GET", path(ctx))).status).toBe(405);
		expect(
			(await http(ctx, "POST", path(ctx).replace(ctx.sessionId, "other"), "{"))
				.status,
		).toBe(404);
		let touched = false;
		const hostile = {
			get client_command_id() {
				touched = true;
				return "getter";
			},
			payload: fresh("x", turnId).payload,
		};
		expect(
			postTurnInterruptRoute(
				ctx,
				{ sessionId: ctx.sessionId, conversationId: captainConversationId },
				hostile,
			).http_status,
		).toBe(400);
		expect(touched).toBe(false);
		const responseBody = {
			status: "accepted",
			command_id: "command_probe",
			command_type: "turn.interrupt_and_run",
		};
		const facade = vi.fn(() => ({
			http_status: 200 as const,
			body: responseBody,
		}));
		const large =
			JSON.stringify(fresh("budget", turnId)) + " ".repeat(1024 * 1024);
		expect(
			(
				await http(ctx, "POST", path(ctx), large, {
					mutationFacades: { interrupt: { postTurnInterruptRoute: facade } },
				})
			).status,
		).toBe(200);
		expect(
			(await http(ctx, "POST", path(ctx), large, { maxBodyBytes: 1024 }))
				.status,
		).toBe(413);
		expect((await http(ctx, "POST", runPath(ctx), large)).status).toBe(413);
		expect(facade).toHaveBeenCalledTimes(1);
		expect(counts(ctx)).toEqual(before);
	});

	it("exposes authoritative active, idle and disabled Queue targets without inventing a FlowRun target", async () => {
		const { ctx, turnId } = await fixture();
		const read = () =>
			getQueuePageRoute(ctx, { sessionId: ctx.sessionId, queueScope: scope })
				.body;
		expect(read()).toMatchObject({
			execution_target: {
				available: true,
				kind: "captain",
				conversation_id: captainConversationId,
				expected_turn_id: turnId,
			},
		});
		terminalizeTurn(ctx.db, { turn_id: required(turnId), status: "completed" });
		expect(read()).toMatchObject({
			execution_target: { available: true, expected_turn_id: null },
		});
		const service = ctx.interruptExecutionService;
		delete ctx.interruptExecutionService;
		expect(read()).toMatchObject({
			execution_target: {
				available: false,
				reason: "interrupt_runtime_unavailable",
			},
		});
		ctx.interruptExecutionService = service;
		createAINode(ctx.db, false);
		const beforeGraph = counts(ctx);
		expect(
			(
				await http(
					ctx,
					"POST",
					runPath(ctx),
					runNow(ctx, "graph-run-now", "missing", null, {
						queue_scope: "session:flow",
					}),
				)
			).body,
		).toMatchObject({
			status: "failed",
			error: { code: "interrupt_queue_unsupported" },
		});
		expect(counts(ctx)).toEqual(beforeGraph);
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: "session:flow",
			}).body,
		).toMatchObject({
			execution_target: {
				available: false,
				reason: "graph_run_not_interruptible",
			},
		});
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: "conversation:ai_conversation",
			}).body,
		).toMatchObject({
			execution_target: {
				available: true,
				kind: "ainode",
				expected_node_run_id: "node",
				expected_turn_id: "ai_turn",
			},
		});
		failRuntimeException(ctx.db, {
			flow_run_id: "flow",
			node_run_id: "node",
			turn_id: "ai_turn",
			error: { code: "retryable" },
		});
		const recovering = counts(ctx);
		expect(
			(
				await http(
					ctx,
					"POST",
					path(ctx, "ai_conversation"),
					fresh("recover-bypass", "ai_turn", "No", {
						expected_node_run_id: "node",
					}),
				)
			).body.status,
		).toBe("failed");
		expect(counts(ctx)).toEqual(recovering);
		expect(
			getQueuePageRoute(ctx, {
				sessionId: ctx.sessionId,
				queueScope: "conversation:ai_conversation",
			}).body,
		).toMatchObject({ execution_target: { available: false } });
	});

	it.each([false, true])(
		"requires exact AINode and legal %s Teammate requester provenance",
		async (teammate) => {
			const { ctx } = await fixture(false);
			createAINode(ctx.db, teammate);
			const before = counts(ctx),
				request = fresh("ai", "ai_turn", "Replace", {
					expected_node_run_id: "node",
				});
			expect(
				(
					await http(
						ctx,
						"POST",
						path(ctx, "ai_conversation"),
						fresh("missing-node", "ai_turn"),
					)
				).body.status,
			).toBe("failed");
			expect(
				(
					await http(
						ctx,
						"POST",
						path(ctx, "ai_conversation"),
						fresh("wrong-node", "ai_turn", "Replace", {
							expected_node_run_id: "wrong",
						}),
					)
				).body.status,
			).toBe("failed");
			expect(
				(
					await http(ctx, "POST", path(ctx, "ai_conversation"), {
						...request,
						payload: {
							...request.payload,
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "ai_conversation",
								turn_id: "ai_turn",
							},
						},
					})
				).body,
			).toMatchObject({
				status: "failed",
				error: { code: "interrupt_not_authorized" },
			});
			expect(counts(ctx)).toEqual(before);
			if (teammate)
				request.payload.requested_by = {
					actor_id: "ai_actor",
					conversation_id: "ai_conversation",
					turn_id: "ai_turn",
				} as typeof request.payload.requested_by;
			const result = await http(
				ctx,
				"POST",
				path(ctx, "ai_conversation"),
				request,
			);
			expect(result.body.status).toBe("accepted");
			expect(summary(ctx, result.body.command_id)).toMatchObject({
				node_run_id: "node",
				flow_run_id: "flow",
				attempt: 1,
				old_turn_id: "ai_turn",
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
						path(ctx, "ai_conversation"),
						fresh("child", "ai_turn", "No", {
							expected_node_run_id: "node",
							requested_by: {
								actor_id: "child",
								conversation_id: "child_conversation",
							},
						}),
					)
				).body,
			).toMatchObject({
				status: "failed",
				error: { code: "interrupt_not_authorized" },
			});
			const conversation = (
				await getConversationPageRoute(ctx, {
					sessionId: ctx.sessionId,
					conversationId: "ai_conversation",
				})
			).body;
			expect(JSON.stringify(conversation)).toContain('"interrupt_command_id"');
			expect(JSON.stringify(conversation)).not.toContain('"completed_keys"');
		},
	);
});

describe("node-room Run now page admission", () => {
	for (const state of ["working", "waiting_reply"] as const) it(`${state}: the HTTP page grants the request the component actually sends`, async () => {
		const { ctx } = await fixture(false);
		createAINode(ctx.db, true);
		if (state === "waiting_reply") completeTurnWithAssistantOutput(ctx.db, {
			turn_id: "ai_turn", status: "completed", assistant: { conversation_id: "ai_conversation", text: "Your reply?" },
		});
		const queued = accepted(submitCommand(ctx.db, { command_type: "ainode.send_message", client_command_id: "node-followup",
			conversation_id: "ai_conversation", input: { text: "NEW NODE DIRECTION" } }));
		const queueScope = "conversation:ai_conversation";
		const read = await http(ctx, "GET", `/sessions/${ctx.sessionId}/queue?queue_scope=${queueScope}`);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		const page = read.body;
		expect(page.execution_target).toMatchObject({ available: true, expected_turn_id: state === "working" ? "ai_turn" : null, expected_node_run_id: "node" });
		expect(page.items.find((row: { command_id: string }) => row.command_id === queued.command_id).capabilities.actions.run_now).toEqual({ available: true });
		// ConversationQueuePanel.runNow copies these exact coordinates, including a null Turn for waiting_reply.
		const written = await http(ctx, "POST", runPath(ctx), { client_command_id: "node-page-run-now", payload: {
			queue_scope: queueScope, target_command_id: queued.command_id, expected_snapshot_event_seq: page.snapshot_event_seq,
			expected_turn_id: page.execution_target.expected_turn_id, expected_node_run_id: page.execution_target.expected_node_run_id,
			requested_by: { actor_id: "actor_captain" },
		} });
		expect(written.status, JSON.stringify(written.body)).toBe(200);
		expect(written.body.status).not.toBe("failed");
		expect(ctx.interruptExecutionService!.submit).toHaveReturnedWith(expect.objectContaining({ kind: "accepted" }));
	});
});

function createAINode(db: SessionDbHandle, teammate: boolean) {
	createGraphWithSnapshot(db, {
		graph_id: "graph",
		graph_snapshot_id: "snapshot",
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: {
					variables: [],
					teammate_refs: teammate ? [{ teammateId: "reviewer" }] : [],
				},
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "agent",
						kind: "AINode",

						config: { initial_prompt: "Run", context_mode: "fresh" },
						...(teammate
							? { teammate_ref: { teammateId: "reviewer" } }
							: {}),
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
		conversation_id: "ai_conversation",
		input_item_id: "ai_initial",
		turn_id: "ai_turn",
		...(teammate ? { teammate_id: "reviewer", actor_id: "ai_actor" } : {}),
	});
	if (teammate) startTurn(db, "ai_turn");
}
