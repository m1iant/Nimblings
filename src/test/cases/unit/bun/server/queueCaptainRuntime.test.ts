import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { ensureCaptainSessionFacts, postCaptainUserMessageRoute, type AppServerContext } from "../../../../../server";
import { createStorageCaptainInteractionService } from "../../../../support/fakes/captainInteractionServiceStorage";
import { createCaptainMessageQueue } from "../../../../../server/captain/captainMessageQueue";
import { admitCaptainUserMessageCommand } from "../../../../../server/captain/captainQueueAuthority";
import { CaptainQueueSelectionDeferredError } from "../../../../../server/captain/captainCommandWaiters";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { submitCommand, readSessionExecutionStateSync, type SessionDbHandle } from "../../../../../storage";
import { createSessionDbHandle } from "../../../../../storage/sessions/sessionDb";
import { openSqliteDatabase } from "../../../../../storage/sqlite/connection";
import { type QueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const scope = "conversation:conversation_captain";
const params = (ctx: AppServerContext) => ({ sessionId: ctx.sessionId });
function body(id: string, text = id) {
	return { client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain",
		requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } };
}
function gate() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => { release = resolve; });
	return { promise, release };
}
async function context(db: SessionDbHandle, onMessage?: (id: string) => Promise<void> | void): Promise<AppServerContext> {
	await ensureCaptainSessionFacts(db, undefined, undefined);
	return { db, sessionId: db.session.session_id,
		flowRunService: { startGraphVersionRun() { throw new Error("Unexpected Flow in Captain test"); } },
		captainInteractionService: createStorageCaptainInteractionService({ db, async onUserMessagePersisted(result) {
			const command = db.sqlite.prepare("SELECT client_command_id FROM commands WHERE applied_turn_id=?").get(result.turnId) as { client_command_id: string };
			await onMessage?.(command.client_command_id);
		} }),
	};
}
function command(db: SessionDbHandle, clientId: string) {
	const row = db.sqlite.prepare("SELECT command_id,status,input_item_id,applied_turn_id FROM commands WHERE client_command_id=?").get(clientId) as { command_id: string; status: string; input_item_id: string; applied_turn_id: string | null } | undefined;
	if (!row) throw new Error(`Missing command ${clientId}`);
	return row;
}
function manage(db: SessionDbHandle, action: Omit<QueueManagementRequest, "queue_scope" | "expected_snapshot_event_seq"> & Record<string, unknown>) {
	const result = submitQueueManagementCommand(db, { ...action, queue_scope: scope,
		expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq } as QueueManagementRequest);
	expect(result.kind).toBe("accepted");
	return result;
}

describe("Captain Queue management execution", () => {
	it("settles cancelled/replaced submissions while A remains active and Session is paused", async () => {
		const db = await openTempSessionDb("captain-manage-cancel");
		const aGate = gate();
		const aEntered = gate();
		const observed: string[] = [];
		const ctx = await context(db, async (id) => { observed.push(id); if (id === "A") { aEntered.release(); await aGate.promise; } });
		const a = postCaptainUserMessageRoute(ctx, params(ctx), body("A"));
		await aEntered.promise;
		const b = postCaptainUserMessageRoute(ctx, params(ctx), body("B"));
		const c = postCaptainUserMessageRoute(ctx, params(ctx), body("C"));
		try {
			const bId = command(db, "B").command_id;
			const cId = command(db, "C").command_id;
			manage(db, { command_type: "queue.item.move", client_command_id: "move", target_command_id: cId, before_command_id: bId });
			expect(readCommandQueueStateSync(db, scope).ordered_command_ids).toEqual([cId, bId]);
			expect(submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0 }).kind).toBe("accepted");
			manage(db, { command_type: "queue.item.cancel", client_command_id: "cancel-c", target_command_id: cId });
			await expect(c).resolves.toMatchObject({ body: { status: "failed", command_id: cId, error: { code: "queue_item_cancelled" } } });
			manage(db, { command_type: "queue.item.edit", client_command_id: "edit-b", target_command_id: bId, input_content: { parts: [{ type: "text", text: "B revised" }] } });
			await expect(b).resolves.toMatchObject({ body: { status: "failed", command_id: bId, error: { code: "queue_item_cancelled" } } });
			expect(observed).toEqual(["A"]);
			expect(command(db, "A").status).toBe("applied");
			expect(readCommandQueueStateSync(db, scope).pending_count).toBe(1);
			await expect(postCaptainUserMessageRoute(ctx, params(ctx), body("B"))).resolves.toMatchObject({ body: { status: "failed", error: { code: "queue_item_cancelled" } } });
			manage(db, { command_type: "queue.clear", client_command_id: "clear" });
		} finally {
			aGate.release();
			await a;
			await ctx.captainInteractionService?.waitForIdle?.();
			ctx.captainInteractionService?.dispose?.();
		}
	});

	it("returns A's own result before a later B finishes", async () => {
		const db = await openTempSessionDb("captain-own-settlement");
		const aGate = gate(); const entered = gate(); const bGate = gate(); const bEntered = gate();
		const ctx = await context(db, async (id) => { if (id === "A") { entered.release(); await aGate.promise; } else { bEntered.release(); await bGate.promise; } });
		const a = postCaptainUserMessageRoute(ctx, params(ctx), body("A"));
		await entered.promise;
		const b = postCaptainUserMessageRoute(ctx, params(ctx), body("B"));
		try {
			aGate.release();
			await bEntered.promise;
			await expect(a).resolves.toMatchObject({ body: { status: "completed", command_id: command(db, "A").command_id } });
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(command(db, "B").applied_turn_id)).toEqual({ status: "running" });
		} finally { bGate.release(); await b; await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("public HTTP responds with durable admission before execution completes, including retry", async () => {
		const db = await openTempSessionDb("captain-http-admission");
		const held = gate(); const entered = gate();
		const ctx = await context(db, async () => { entered.release(); await held.promise; });
		const request = { method: "POST", path: `/sessions/${ctx.sessionId}/captain-turns`, body: JSON.stringify(body("http")) };
		try {
			const response = await handleAppServerHttpMutationRequest(ctx, request);
			expect(response.statusCode).toBe(200);
			expect(JSON.parse(response.body)).toMatchObject({ status: "accepted", command_id: command(db, "http").command_id });
			await entered.promise;
			const retry = await handleAppServerHttpMutationRequest(ctx, request);
			expect(JSON.parse(retry.body)).toMatchObject({ status: "accepted", command_id: command(db, "http").command_id });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns").get()).toEqual({ count: 1 });
		} finally { held.release(); await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it.each(["hold", "move", "cancel"] as const)("revalidates %s after selection without a fake Turn", async (action) => {
		const db = await openTempSessionDb(`captain-selection-${action}`);
		const ctx = await context(db);
		const authority = { db, sessionId: ctx.sessionId, projectRoot: db.session.project_root };
		for (const id of ["A", "B"]) admitCaptainUserMessageCommand(authority, { clientCommandId: id, messageText: id,
			conversationId: "conversation_captain", requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" } });
		const queue = createCaptainMessageQueue({ db, projectRoot: db.session.project_root });
		let selected = false;
		const drained = await queue.drainOwned("conversation_captain", async (work) => {
			if (!selected) {
				selected = true;
				if (action === "hold") manage(db, { command_type: "queue.hold", client_command_id: "hold" });
				if (action === "move") manage(db, { command_type: "queue.item.move", client_command_id: "move", target_command_id: command(db, "B").command_id, before_command_id: work.input.commandId });
				if (action === "cancel") manage(db, { command_type: "queue.item.cancel", client_command_id: "cancel", target_command_id: work.input.commandId });
				if (!await queue.start(work.input, work.persisted)) throw new CaptainQueueSelectionDeferredError();
				throw new Error("Stale selection unexpectedly started");
			}
			// Stop this observation at the next valid selection, without executing it.
			manage(db, { command_type: "queue.hold", client_command_id: "hold-rest" });
			if (!await queue.start(work.input, work.persisted)) throw new CaptainQueueSelectionDeferredError();
		});
		expect(drained.blocked).toBeUndefined();
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns").get()).toEqual({ count: 0 });
		expect(queue.readState("conversation_captain")).toMatchObject({ held: true });
		ctx.captainInteractionService?.dispose?.();
	});

	it("observes cancellation from another connection and releases paused waiters on shutdown", async () => {
		const db = await openTempSessionDb("captain-cross-connection");
		const ctx = await context(db);
		manage(db, { command_type: "queue.hold", client_command_id: "hold" });
		const b = postCaptainUserMessageRoute(ctx, params(ctx), body("B"));
		// A second test-owned storage connection performs supported management
		// writes; its notification cannot reach the original connection's waiter.
		const second = createSessionDbHandle(openSqliteDatabase(db.session.db_path), db.session);
		try {
			manage(second, { command_type: "queue.item.cancel", client_command_id: "external-cancel", target_command_id: command(db, "B").command_id });
			await expect(b).resolves.toMatchObject({ body: { status: "failed", error: { code: "queue_item_cancelled" } } });
		} finally { second.close(); }
		const pause = submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: readSessionExecutionStateSync(db).control_sequence });
		expect(pause.kind).toBe("accepted");
		const c = postCaptainUserMessageRoute(ctx, params(ctx), body("C"));
		ctx.captainInteractionService?.dispose?.(new Error("Test runtime closing"));
		await expect(c).resolves.toMatchObject({ body: { status: "failed", error: { message: "Test runtime closing" } } });
		await ctx.captainInteractionService?.waitForIdle?.();
		expect(command(db, "C").status).toBe("queued");
	});
});
