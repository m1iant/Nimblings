import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { getConversationPageRoute } from "../../../../../server/conversations/conversationPages";
import { handleAppServerNodeHttpRequest } from "../../../../../server/http/server";
import { createInterruptExecutionService } from "../../../../../server/conversations/interruptExecution";
import { postInterruptCleanupRetryRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import { commandResultDTOSchema } from "../../../../../core";
import { createInMemoryFlowRunModelCancellationRegistry } from "../../../../../execution/flowRuns/flowRunCancellation";
import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	startTurn,
	submitCommand,
	type SubmitCommandResult,
} from "../../../../../storage";
import {
	markTurnInterruptCleanupRetryRequired,
	submitQueueRunNowCommand,
	submitTurnInterruptCommand,
} from "../../../../../storage/conversations/turnInterruptFactOwner";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { readTurnInterruptSummarySync } from "../../../../../storage/conversations/turnInterruptState";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const captainConversationId = "conversation_captain";
function accepted(result: SubmitCommandResult) {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error("Fixture admission failed");
	return result.command;
}
async function fixture(mode: "fresh" | "run_now" = "fresh") {
	const db = await openTempSessionDb("cleanup_retry");
	ensureCaptainActorConversation(db);
	const command = accepted(
		submitCommand(db, {
			command_type: "captain.send_message",
			client_command_id: "original",
			conversation_id: captainConversationId,
			input: { text: "task" },
		}),
	);
	const turnId = applyQueuedCommand(db, command.command_id).applied_turn_id;
	if (!turnId) throw new Error("Missing Turn");
	startTurn(db, turnId);
	const selected =
		mode === "run_now"
			? accepted(
					submitCommand(db, {
						command_type: "captain.send_message",
						client_command_id: "selected",
						conversation_id: captainConversationId,
						input: { text: "Selected queued task" },
					}),
				)
			: undefined;
	const interrupt = accepted(
		selected
			? submitQueueRunNowCommand(
					db,
					{
						client_command_id: "interrupt",
						queue_scope: `conversation:${captainConversationId}`,
						target_command_id: selected.command_id,
						expected_snapshot_event_seq: readCommandQueueStateSync(
							db,
							`conversation:${captainConversationId}`,
						).snapshot_event_seq,
						expected_turn_id: turnId,
					},
					{ runtimeAvailable: true },
				)
			: submitTurnInterruptCommand(
					db,
					{
						client_command_id: "interrupt",
						conversation_id: captainConversationId,
						expected_turn_id: turnId,
						input_content: { parts: [{ type: "text", text: "replacement" }] },
					},
					{ runtimeAvailable: true },
				),
	);
	const summary = readTurnInterruptSummarySync(db, interrupt.command_id);
	if (
		!summary?.cleanup.scope ||
		summary.cleanup.required_event_seq === undefined
	)
		throw new Error("Missing cleanup");
	markTurnInterruptCleanupRetryRequired(db, {
		command_id: interrupt.command_id,
		required_event_seq: summary.cleanup.required_event_seq,
		scope: summary.cleanup.scope,
		failure_codes: ["interrupt_tool_cleanup_pending"],
	});
	const ctx = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
	} as AppServerContext;
	return { ctx, commandId: interrupt.command_id, summary };
}
function install(ctx: AppServerContext, cleanup?: () => Promise<void>) {
	const service = createInterruptExecutionService(ctx, {
		aiNodeRuntimeAvailable: false,
		modelCancellationRegistry: createInMemoryFlowRunModelCancellationRegistry(),
		...(cleanup
			? {
					mcpRuntimeCleanupService: {
						cleanupMcpRuntime: async () => {
							await cleanup();
							return {
								reason: "turn_interrupted" as const,
								stoppedServerIds: [],
								failedServerIds: [],
							};
						},
					},
				}
			: {}),
	});
	ctx.interruptExecutionService = service;
	return service;
}
const requester = { requested_by: { actor_id: "actor_captain" } };
function path(ctx: AppServerContext, id: string) {
	return `/sessions/${ctx.sessionId}/commands/${id}/cleanup-retry`;
}
async function http(
	ctx: AppServerContext,
	id: string,
	body: unknown = requester,
	method = "POST",
	url = path(ctx, id),
) {
	const req = Object.assign(
		Readable.from([Buffer.from(JSON.stringify(body))]),
		{ method, url, headers: { "content-type": "application/json" } },
	) as IncomingMessage;
	let status = 0,
		data = "";
	const res = {
		writeHead(value: number) {
			status = value;
		},
		end(value: string) {
			data = value;
		},
	} as unknown as ServerResponse;
	await handleAppServerNodeHttpRequest(ctx, req, res);
	return { status, body: JSON.parse(data) };
}
function counts(ctx: AppServerContext) {
	return Object.fromEntries(
		["commands", "conversation_items", "turns", "artifacts"].map((table) => [
			table,
			(
				ctx.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n,
		]),
	);
}
describe("durable exact cleanup retry", () => {
	it.each(["fresh", "run_now"] as const)(
		"discovers %s retry after reopen and cleans the original Command without tokens, admission, target change or provider execution",
		async (mode) => {
			const { ctx, commandId, summary } = await fixture(mode);
			ctx.db = await reopenTempSessionDb(ctx.db);
			const page = await getConversationPageRoute(ctx, {
				sessionId: ctx.sessionId,
				conversationId: captainConversationId,
			});
			expect(page.body.status).toBe("ok");
			if (page.body.status !== "ok")
				throw new Error("Conversation unavailable");
			expect(
				page.body.recent_turns.find(
					(turn) => turn.turn_id === summary.replacement_turn_id,
				)?.input_item?.interrupt,
			).toMatchObject({
				interrupt_command_id: commandId,
				cleanup: { status: "retry_required" },
			});
			const before = counts(ctx);
			const service = install(ctx);
			const retry = vi.spyOn(service, "retryCleanup");
			const result = await http(ctx, commandId);
			expect(result.status).toBe(200);
			expect(commandResultDTOSchema.parse(result.body)).toMatchObject({
				status: "already_applied",
				current_ref: { kind: "command", command_id: commandId },
			});
			expect(counts(ctx)).toEqual(before);
			const after = readTurnInterruptSummarySync(ctx.db, commandId);
			expect(after).toMatchObject({
				replacement_turn_id: summary.replacement_turn_id,
				input_item_id: summary.input_item_id,
				cleanup: { status: "prepared", scope: summary.cleanup.scope },
			});
			expect(retry).toHaveBeenCalledTimes(1);
			expect((await http(ctx, commandId)).body.status).toBe("already_applied");
			expect(retry).toHaveBeenCalledTimes(1);
		},
	);
	it("coalesces duplicate requests and waits only for this exact attempt", async () => {
		const { ctx, commandId } = await fixture();
		const gate = steerGate();
		let attempts = 0;
		const service = install(ctx, async () => {
			attempts += 1;
			await gate.promise;
		});
		const first = http(ctx, commandId),
			second = http(ctx, commandId);
		await expect.poll(() => attempts).toBe(1);
		expect(await service.waitForCleanup?.("unrelated", 0)).toBe(true);
		expect(await service.waitForCleanup?.(commandId, 1)).toBe(false);
		gate.release();
		const results = await Promise.all([first, second]);
		expect(results.every((r) => r.body.status === "already_applied")).toBe(
			true,
		);
		expect(attempts).toBe(1);
	});
	it("returns accepted for an in-flight bounded retry instead of the previous retry-required result", async () => {
		const { ctx, commandId } = await fixture();
		const gate = steerGate();
		const service = install(ctx, async () => gate.promise);
		try {
			const result = await http(ctx, commandId);
			expect(result.body).toMatchObject({
				status: "accepted",
				command_id: commandId,
			});
			expect(
				readTurnInterruptSummarySync(ctx.db, commandId)?.cleanup.status,
			).toBe("retry_required");
		} finally {
			gate.release();
			await service.waitForIdle();
		}
		expect(
			readTurnInterruptSummarySync(ctx.db, commandId)?.cleanup.status,
		).toBe("prepared");
	});
	it("returns the new failure and original ref when this attempt fails, without calling global idle", async () => {
		const { ctx, commandId } = await fixture();
		const service = install(ctx, async () => {
			throw new Error("fixture failure");
		});
		const globalWait = vi.spyOn(service, "waitForIdle");
		const result = await http(ctx, commandId);
		expect(result.body).toMatchObject({
			status: "failed",
			command_id: commandId,
			error: {
				code: "cleanup_retry_required",
				details: { command_ref: { kind: "command", command_id: commandId } },
			},
		});
		expect(globalWait).not.toHaveBeenCalled();
		expect(
			readTurnInterruptSummarySync(ctx.db, commandId)?.cleanup.failure_codes,
		).toContain("interrupt_mcp_cleanup_failed");
	});
	it("rejects envelope, target, scope and input fields, wrong requester/session/Command before cleanup", async () => {
		const { ctx, commandId } = await fixture();
		const service = install(ctx),
			retry = vi.spyOn(service, "retryCleanup");
		const before = counts(ctx);
		for (const body of [
			{ ...requester, client_command_id: "new" },
			{ payload: requester },
			{ ...requester, expected_turn_id: "other" },
			{ ...requester, input_content: { parts: [] } },
			{ ...requester, queue_scope: "session:flow" },
		]) {
			expect((await http(ctx, commandId, body)).status).toBe(400);
		}
		expect(
			(await http(ctx, commandId, { requested_by: { actor_id: "unknown" } }))
				.body,
		).toMatchObject({
			status: "failed",
			error: { code: "interrupt_not_authorized" },
		});
		expect((await http(ctx, "missing")).status).toBe(404);
		expect(
			(
				await http(
					ctx,
					commandId,
					requester,
					"POST",
					path(ctx, commandId).replace(ctx.sessionId, "wrong"),
				)
			).status,
		).toBe(404);
		expect(
			(
				await http(
					ctx,
					commandId,
					requester,
					"POST",
					`${path(ctx, commandId)}?turn_id=other`,
				)
			).status,
		).toBe(400);
		expect((await http(ctx, commandId, requester, "GET")).status).toBe(405);
		expect(retry).not.toHaveBeenCalled();
		expect(counts(ctx)).toEqual(before);
	});
	it("preserves admitted identity when no cleanup runtime is installed", async () => {
		const { ctx, commandId } = await fixture();
		const result = await postInterruptCleanupRetryRoute(
			ctx,
			{ sessionId: ctx.sessionId, commandId },
			requester,
		);
		expect(result.body).toMatchObject({
			status: "failed",
			command_id: commandId,
			error: {
				code: "cleanup_runtime_unavailable",
				details: { command_ref: { command_id: commandId } },
			},
		});
	});
});
