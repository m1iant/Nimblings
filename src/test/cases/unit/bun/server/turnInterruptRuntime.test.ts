import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { requiredInterruptValue as required } from "../../../../support/fixtures/interruptRuntime.support";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { createConfiguredSkillContextFactory } from "../../../../../server/operations/skillCapability";
import { describe, expect, it } from "vitest";
import { submitCommand, readSessionExecutionStateSync, readCommandByClientIdSync } from "../../../../../storage";
import { readTurnInterruptSummarySync } from "../../../../../storage/conversations/turnInterruptState";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { admitCaptainUserMessageCommand } from "../../../../../server/captain/captainQueueAuthority";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { stageOrderedInputFixture, ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { steerGate, steerText, SteerAdapter, steerCaptainContext, steerSend } from "../../../../support/fixtures/steerRuntime.support";
import { loadSkillCaptainConfig } from "../../../../support/fixtures/server/configuredSkillContext.support";
import { postQueueRunNowRoute, postTurnInterruptRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import { sendNimbling } from "../../../../support/fixtures/server/nimblingInteraction.support";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { waitUntil } from "../../../../support/common/wait";

const conversation = "conversation_captain";
const scope = `conversation:${conversation}`;

describe("direct Agent interruption replacement execution", () => {
	for (const ownerKind of ["Teammate", "Nimbling"] as const) for (const action of ["Send now", "Run now"] as const) for (const oldEndsFirst of [true, false]) {
		it(`${ownerKind} ${action}: HTTP returns before cleanup and starts its replacement once (old drain ends first=${oldEndsFirst})`, async () => {
			const toolEntered = steerGate(), cleanupEntered = steerGate(), finishCleanup = steerGate();
			let originalTurnId: string | undefined;
			await withAsyncKeepWorld({ tag: `direct-replacement-${ownerKind}-${action}-${oldEndsFirst}`, teammates: [teammateDefinition("reviewer", "Reviewer")],
				contextOptions: { extraCapabilities: [{ capability_id: "runtime.held", display_name: "Held tool", phase: "phase2", handlers: [{
					spec: { tool_id: "tool:held", description: "Wait for real cancellation", input_schema: { type: "object" }, kind: "search" },
					async execute(ignoredInput, context) {
						toolEntered.release();
						await new Promise<void>(resolve => context.cancellation?.onAbort?.(() => resolve()));
						return { ok: false, summary: "Interrupted", error: { code: "interrupted", message: "Interrupted", retryable: false } };
					},
				}] }] },
				script: call => {
					originalTurnId ??= call.turnId;
					return call.turnId === originalTurnId ? { tools: [{ tool_call_id: "held", tool_id: "tool:held", arguments_json: {} }] } : { text: "REPLACEMENT COMPLETED" };
				},
			}, async world => {
				let owner = world.teammates.get("reviewer")!;
				if (ownerKind === "Nimbling") {
					const created = await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/nimblings`, body: JSON.stringify({ client_command_id: "new-nimbling", payload: {} }) });
					const body = JSON.parse(created.body);
					expect(body.status).toBe("created");
					owner = world.db.sqlite.prepare("SELECT owner_actor_id AS actorId,conversation_id AS conversationId FROM conversations WHERE conversation_id=?").get(body.conversation_id) as typeof owner;
				}
				const agent = world.context.agentRuntime!;
				const invocation = world.context.toolInvocationService!;
				const realWait = invocation.waitForInvocationsToSettle!.bind(invocation);
				// Delay only delivery of the real cleanup result, after the actual old lane has unwound.
				if (oldEndsFirst) invocation.waitForInvocationsToSettle = async input => {
					const result = await realWait(input);
					await world.waitForAgentsIdle();
					cleanupEntered.release();
					await finishCleanup.promise;
					return result;
				};
				const oldModel = oldEndsFirst ? undefined : world.model.holdRequest(call => call.actorId === owner.actorId);
				try {
					expect((await sendNimbling(world, owner, "OLD TASK", "old-task")).statusCode).toBe(200);
					if (oldModel) originalTurnId = (await oldModel.entered).turnId;
					else await toolEntered.promise;
					if (action === "Run now") expect((await sendNimbling(world, owner, "REPLACEMENT INPUT", "queued-replacement")).statusCode).toBe(200);
					const queueScope = `conversation:${owner.conversationId}`;
					const requestedBy = { actor_id: owner.actorId, conversation_id: owner.conversationId };
					// Both product routes must return synchronously while the old execution/cleanup is still held.
					const response = action === "Send now"
						? postTurnInterruptRoute(world.context, { sessionId: world.context.sessionId, conversationId: owner.conversationId }, { client_command_id: "replace", payload: { expected_turn_id: originalTurnId, message_text: "REPLACEMENT INPUT", requested_by: requestedBy } })
						: postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, { client_command_id: "replace", payload: { expected_turn_id: originalTurnId, queue_scope: queueScope, target_command_id: readCommandByClientIdSync(world.db, "queued-replacement")!.command_id, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, queueScope).snapshot_event_seq, requested_by: requestedBy } });
					expect(response.http_status).toBe(200);
					expect(response.body.status, JSON.stringify(response)).toBe("accepted");
					const command = readCommandByClientIdSync(world.db, "replace")!;
					const summary = () => required(readTurnInterruptSummarySync(world.db, command.command_id));
					expect(world.model.requests).toHaveLength(1);
					expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(originalTurnId)).toEqual({ status: "interrupted" });
					if (oldEndsFirst) {
						await cleanupEntered.promise;
						expect(summary().cleanup.status).not.toBe("prepared");
						finishCleanup.release();
					}
					await world.context.interruptExecutionService!.waitForIdle();
					expect(summary().cleanup.status).toBe("prepared");
					oldModel?.release();
					await waitUntil(() => world.model.requests.some(call => call.turnId === summary().replacement_turn_id), "the direct Agent replacement model request", { timeoutMs: 1000 });
					await agent.waitForIdle();
					const calls = world.model.requests.filter(call => call.turnId === summary().replacement_turn_id);
					expect(calls).toHaveLength(1);
					expect(calls[0]!.actorId).toBe(owner.actorId);
					expect(calls[0]!.request.provenance.conversation_id).toBe(owner.conversationId);
					expect(calls[0]!.request.input.filter(item => item.provenance?.ref === summary().input_item_id).map(item => item.text)).toEqual(["REPLACEMENT INPUT"]);
					expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(summary().replacement_turn_id)).toEqual({ status: "completed" });
					expect(world.model.requests).toHaveLength(2);
					world.assertSound();
				} finally {
					finishCleanup.release(); oldModel?.release();
					await world.context.interruptExecutionService!.waitForIdle();
					await agent.waitForIdle();
					invocation.waitForInvocationsToSettle = realWait;
				}
			});
		});
	}
});

describe("Captain interruption replacement execution", () => {
	it.each([false, true])(
		"starts ordered image replacement exactly once before an old model returns with configured product factory=%s",
		async (configured) => {
			const db = await openTempSessionDb("interrupt-captain-images");
			const held = steerGate();
			const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
				if (ordinal === 1) await held.promise;
				yield* steerText(
					ordinal === 1 ? "Obsolete reply" : "Replacement reply",
				);
			});
			const ctx = await steerCaptainContext(
				db,
				adapter,
				configured
					? {
							contextFactory: await createConfiguredSkillContextFactory({
								db,
								projectRoot: db.session.project_root,
								skillCaptainConfig: await loadSkillCaptainConfig(db.session.project_root),
							}),
						}
					: {},
			);
			const old = steerSend(ctx, "old", "Initial task");
			try {
				await expect.poll(() => adapter.requests.length).toBe(1);
				const oldTurn = adapter.requests[0].provenance.turn_id as string;
				const input = await stageOrderedInputFixture(db);
				const request = {
					client_command_id: "interrupt",
					conversation_id: conversation,
					expected_turn_id: oldTurn,
					input_content: input,
				};
				const result = required(ctx.interruptExecutionService).submit(request);
				expect(result.kind).toBe("accepted");
				if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
				expect(
					required(ctx.interruptExecutionService).submit(request).kind,
				).toBe("idempotent");
				await required(ctx.interruptExecutionService).waitForIdle();
				await expect.poll(() => adapter.requests.length).toBe(2);
				await required(ctx.captainInteractionService).waitForIdle?.();
				const summary = required(
					readTurnInterruptSummarySync(db, result.command.command_id),
				);
				expect(summary.cleanup.status).toBe("prepared");
				expect(adapter.requests[1].provenance.turn_id).toBe(
					summary.replacement_turn_id,
				);
				expect(
					adapter.requests[1].input
						.find((item) => item.provenance?.ref === summary.input_item_id)
						?.content?.map((part) => part.type),
				).toEqual(["text", "image", "text", "image"]);
				expect(adapter.images[1]).toEqual([
					ORDERED_INPUT_PNG.toString("base64"),
					ORDERED_INPUT_PNG.toString("base64"),
				]);
				expect(
					db.sqlite
						.prepare("SELECT status FROM turns WHERE turn_id=?")
						.get(oldTurn),
				).toEqual({ status: "interrupted" });
				held.release();
				await old;
				expect(
					db.sqlite
						.prepare("SELECT status FROM turns WHERE turn_id=?")
						.get(summary.replacement_turn_id),
				).toEqual({ status: "completed" });
				expect(
					db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns").get(),
				).toEqual({ n: 2 });
				expect(adapter.requests).toHaveLength(2);
			} finally {
				held.release();
				await old;
				await ctx.interruptExecutionService?.waitForIdle();
				await ctx.captainInteractionService?.waitForIdle?.();
				ctx.captainInteractionService?.dispose?.();
			}
		},
	);

	it("runs the selected held input ahead of siblings while preserving its Item and the remaining queue", async () => {
		const db = await openTempSessionDb("interrupt-captain-selected");
		const held = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) await held.promise;
			yield* steerText(`Reply ${ordinal}`);
		});
		const ctx = await steerCaptainContext(db, adapter);
		const old = steerSend(ctx, "A", "A");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			for (const id of ["B", "C"])
				admitCaptainUserMessageCommand(
					{
						db,
						sessionId: ctx.sessionId,
						projectRoot: db.session.project_root,
					},
					{
						clientCommandId: id,
						messageText: id,
						conversationId: conversation,
						requestedBy: { actorId: "actor_captain" },
						...(id === "C"
							? { inputContent: await stageOrderedInputFixture(db) }
							: {}),
					},
				);
			submitQueueManagementCommand(db, {
				command_type: "queue.hold",
				client_command_id: "hold",
				queue_scope: scope,
				expected_snapshot_event_seq: readCommandQueueStateSync(db, scope)
					.snapshot_event_seq,
			});
			const b = db.sqlite
				.prepare("SELECT command_id FROM commands WHERE client_command_id='B'")
				.get() as { command_id: string };
			const c = db.sqlite
				.prepare(
					"SELECT command_id,input_item_id FROM commands WHERE client_command_id='C'",
				)
				.get() as { command_id: string; input_item_id: string };
			const request = {
				client_command_id: "run-C",
				queue_scope: scope,
				target_command_id: c.command_id,
				expected_snapshot_event_seq: readCommandQueueStateSync(db, scope)
					.snapshot_event_seq,
				expected_turn_id: adapter.requests[0].provenance.turn_id as string,
			};
			const result = required(ctx.interruptExecutionService).submit(request);
			expect(result.kind).toBe("accepted");
			if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
			await required(ctx.interruptExecutionService).waitForIdle();
			await expect.poll(() => adapter.requests.length).toBe(2);
			await ctx.captainInteractionService?.waitForIdle?.();
			expect(readCommandQueueStateSync(db, scope)).toMatchObject({
				held: true,
				ordered_command_ids: [b.command_id],
			});
			expect(
				adapter.requests[1].input.find(
					(item) => item.title === "Current user message",
				)?.provenance?.ref,
			).toBe(c.input_item_id);
			expect(adapter.images[1]).toHaveLength(2);
			expect(required(ctx.interruptExecutionService).submit(request).kind).toBe(
				"idempotent",
			);
			await required(ctx.interruptExecutionService).waitForIdle();
			expect(adapter.requests).toHaveLength(2);
			submitQueueManagementCommand(db, {
				command_type: "queue.release",
				client_command_id: "release",
				queue_scope: scope,
				expected_snapshot_event_seq: readCommandQueueStateSync(db, scope)
					.snapshot_event_seq,
			});
			await wakeSessionQueueRuntime(ctx, scope);
			await ctx.captainInteractionService?.waitForIdle?.();
			expect(adapter.requests).toHaveLength(3);
			expect(
				adapter.requests[2].input.find(
					(item) => item.title === "Current user message",
				)?.text,
			).toBe("B");
		} finally {
			held.release();
			await old;
			await ctx.interruptExecutionService?.waitForIdle();
			await ctx.captainInteractionService?.waitForIdle?.();
			ctx.captainInteractionService?.dispose?.();
		}
	});

	it("finishes cleanup while Session is paused and dispatches only after Continue", async () => {
		const db = await openTempSessionDb("interrupt-captain-session-pause");
		const held = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) await held.promise;
			yield* steerText(`Reply ${ordinal}`);
		});
		const ctx = await steerCaptainContext(db, adapter);
		const old = steerSend(ctx, "A", "A");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			const result = required(ctx.interruptExecutionService).submit({
				client_command_id: "replace",
				conversation_id: conversation,
				expected_turn_id: adapter.requests[0].provenance.turn_id as string,
				input_content: { parts: [{ type: "text", text: "Replacement" }] },
			});
			expect(result.kind).toBe("accepted");
			if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
			submitCommand(db, {
				command_type: "session.pause",
				client_command_id: "pause",
				expected_control_sequence: 0,
			});
			await required(ctx.interruptExecutionService).waitForIdle();
			expect(
				readTurnInterruptSummarySync(db, result.command.command_id)?.cleanup
					.status,
			).toBe("prepared");
			expect(adapter.requests).toHaveLength(1);
			expect(
				(
					await postSessionExecutionControlRoute(
						ctx,
						{ sessionId: ctx.sessionId, action: "continue" },
						{
							client_command_id: "continue",
							payload: {
								expected_control_sequence:
									readSessionExecutionStateSync(db).control_sequence,
								requested_by: { actor_id: "actor_captain" },
							},
						},
					)
				).body.status,
			).toBe("completed");
			await expect.poll(() => adapter.requests.length).toBe(2);
			await ctx.captainInteractionService?.waitForIdle?.();
		} finally {
			held.release();
			const state = readSessionExecutionStateSync(db);
			if (state.status !== "running")
				submitCommand(db, {
					command_type: "session.continue",
					client_command_id: "cleanup-continue",
					expected_control_sequence: state.control_sequence,
				});
			await old;
			await ctx.interruptExecutionService?.waitForIdle();
			await ctx.captainInteractionService?.waitForIdle?.();
			ctx.captainInteractionService?.dispose?.();
		}
	});
	it("interrupts a spawned child and keeps the new Captain reply independent of its late result", async () => {
		const db = await openTempSessionDb("interrupt-captain-child");
		const child = steerGate();
		let captainCalls = 0;
		const adapter = new SteerAdapter(async function* (input) {
			if (input.request.provenance.conversation_id !== conversation) {
				await child.promise;
				yield* steerText("Obsolete child reply");
				return;
			}
			captainCalls += 1;
			if (captainCalls === 1) {
				yield {
					kind: "tool_call_completed",
					tool_call: {
						tool_call_id: "spawn",
						tool_id: "tool:agent.spawn",
						arguments_json: {
							prompt: "Child",
							target: { kind: "new" },
						},
					},
				};
				yield {
					kind: "completed",
					response: { status: "completed", stop_reason: "tool_calls" },
				};
				return;
			}
			yield* steerText("New Captain reply");
		});
		const ctx = await steerCaptainContext(db, adapter);
		const old = steerSend(ctx, "old", "Delegate");
		try {
			await expect.poll(() => adapter.requests.length).toBe(2);
			const oldTurn = adapter.requests[0].provenance.turn_id as string;
			const result = required(ctx.interruptExecutionService).submit({
				client_command_id: "replace",
				conversation_id: conversation,
				expected_turn_id: oldTurn,
				input_content: { parts: [{ type: "text", text: "New task" }] },
			});
			expect(result.kind).toBe("accepted");
			await required(ctx.interruptExecutionService).waitForIdle();
			await expect.poll(() => captainCalls).toBe(2);
			await ctx.captainInteractionService?.waitForIdle?.();
			expect(
				db.sqlite
					.prepare("SELECT status FROM turns WHERE parent_turn_id=?")
					.all(oldTurn),
			).toEqual([{ status: "interrupted" }]);
			child.release();
			await old;
			await ctx.agentRuntime?.stop({ timeoutMs: 5000 });
			expect(captainCalls).toBe(2);
		} finally {
			child.release();
			await old;
			await ctx.interruptExecutionService?.waitForIdle();
			await ctx.captainInteractionService?.waitForIdle?.();
			await ctx.agentRuntime?.stop({ timeoutMs: 5000 });
			ctx.captainInteractionService?.dispose?.();
		}
	});

	it.each([false, true])(
		"keeps an unfinished tool cleanup pending and preserves proof boundaries after reopen=%s",
		async (reopen) => {
			let db = await openTempSessionDb(`interrupt-captain-tool-${reopen}`);
			const held = steerGate();
			let entered = false;
			const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
				if (ordinal === 1) {
					yield {
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "held-tool",
							tool_id: "tool:held",
							arguments_json: {},
						},
					};
					yield {
						kind: "completed",
						response: { status: "completed", stop_reason: "tool_calls" },
					};
					return;
				}
				yield* steerText("Replacement");
			});
			const options = {
				extraCapabilities: [
					{
						capability_id: "runtime.held",
						display_name: "Held test tool",
						phase: "phase2" as const,
						handlers: [
							{
								spec: {
									tool_id: "tool:held",
									description: "Controlled async fixture",
									input_schema: { type: "object" },
									kind: "search" as const,
								},
								async execute() {
									entered = true;
									await held.promise;
									return { ok: true, summary: "Old result" };
								},
							},
						],
					},
				],
			};
			let ctx = await steerCaptainContext(db, adapter, options);
			const old = steerSend(ctx, "old", "Run held tool");
			try {
				await expect
					.poll(() => entered, {
						message:
							"Held tool must execute through actual Captain tool invocation",
					})
					.toBe(true);
				const request = {
					client_command_id: "replace",
					conversation_id: conversation,
					expected_turn_id: adapter.requests[0].provenance.turn_id as string,
					input_content: {
						parts: [{ type: "text" as const, text: "Replacement" }],
					},
				};
				const result = required(ctx.interruptExecutionService).submit(request);
				expect(result.kind).toBe("accepted");
				if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
				await required(ctx.interruptExecutionService).waitForIdle();
				expect(
					readTurnInterruptSummarySync(db, result.command.command_id)?.cleanup,
				).toMatchObject({
					status: "retry_required",
					failure_codes: ["interrupt_tool_cleanup_pending"],
				});
				expect(adapter.requests).toHaveLength(1);
				held.release();
				await old;
				const toolId = (
					db.sqlite
						.prepare(
							"SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:held'",
						)
						.get() as { tool_invocation_id: string }
				).tool_invocation_id;
				expect(
					await required(
						ctx.toolInvocationService,
					).waitForInvocationsToSettle?.({
						toolInvocationIds: [toolId],
						timeoutMs: 1000,
					}),
				).toEqual({ pending: [], unavailable: [] });
				if (reopen) {
					await ctx.captainInteractionService?.waitForIdle?.();
					ctx.captainInteractionService?.dispose?.();
					db = await reopenTempSessionDb(db);
					ctx = await steerCaptainContext(db, adapter, options);
				}
				expect(
					required(ctx.interruptExecutionService).submit(request).kind,
				).toBe("idempotent");
				await required(ctx.interruptExecutionService).waitForIdle();
				if (reopen) {
					expect(
						readTurnInterruptSummarySync(db, result.command.command_id)
							?.cleanup,
					).toMatchObject({
						status: "retry_required",
						failure_codes: ["interrupt_tool_owner_unavailable"],
					});
					expect(adapter.requests).toHaveLength(1);
				} else {
					await expect.poll(() => adapter.requests.length).toBe(2);
					expect(
						readTurnInterruptSummarySync(db, result.command.command_id)?.cleanup
							.status,
					).toBe("prepared");
				}
				expect(
					db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns").get(),
				).toEqual({ n: 2 });
			} finally {
				held.release();
				await old;
				await ctx.interruptExecutionService?.waitForIdle();
				await ctx.captainInteractionService?.waitForIdle?.();
				ctx.captainInteractionService?.dispose?.();
			}
		},
	);
});
