import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commandResultDTOSchema } from "../../../../../core";
import { renderToStaticMarkup } from "react-dom/server";
import { PendingSendController, type PendingSendDependencies } from "../../../../../webUI/conversations/input/pendingSendController";
import { submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { ConversationTransportError } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { prepareOrderedSend } from "../../../../../webUI/conversations/input/conversationMessageCommand";
import { readPendingSendReceipt, cancelPendingSendDelivery, preparePendingSendRunNow } from "../../../../../webUI/conversations/input/pendingSendReceiptClient";
import { prepareQueueRunNow } from "../../../../../webUI/conversations/input/conversationQueueCommands";
import { attachDraftReport, draftToConversationInput, createInputDraft } from "../../../../../webUI/conversations/input/orderedInputDraft";
import { PendingSendQueue } from "../../../../../webUI/conversations/input/pendingSendQueue";
import { acceptedConversationInput } from "../../../../../webUI/conversations/input/acceptedConversationInput";
import { currentConversationNetworkFailure } from "../../../../../webUI/conversations/input/conversationNetworkFailure";

const now = Date.parse("2026-09-23T10:00:00Z");
const ack = commandResultDTOSchema.parse({
	status: "accepted",
	command_id: "command_one",
	command_type: "captain_turn.submit",
});
const network = (retryAt?: number) =>
	new ConversationTransportError({
		operation: "command",
		kind: "network",
		code: "network_error",
		message: "Connection failed.",
		disposition: "same_command",
		retryAt,
	});
const controllers: PendingSendController[] = [];
function input(
	id = "original",
	conversationId = "conversation",
	sessionId = "session",
) {
	const draft = createInputDraft(`Input ${id}`),
		requestedBy = { actor_id: "actor_captain", conversation_id: conversationId };
	const target = { kind: "captain", conversationId } as const;
	return {
		draft,
		requestedBy,
		target,
		prepared: prepareOrderedSend(
			{ sessionId, clientCommandId: id, requestedBy },
			{
				target,
				inputContent: { parts: [{ type: "text", text: `Input ${id}` }] },
			},
		),
	};
}
function harness(overrides: Partial<PendingSendDependencies> = {}) {
	const dependencies = {
		send: vi.fn<PendingSendDependencies["send"]>(async () => ack),
		lookup: vi.fn<PendingSendDependencies["lookup"]>(async () => ({
			status: "absent" as const,
		})),
		cancel: vi.fn<PendingSendDependencies["cancel"]>(async () => ({
			status: "cancelled" as const,
		})),
		prepare: vi.fn(() => input("edited").prepared),
		settled: vi.fn(),
		...overrides,
	};
	const controller = new PendingSendController(dependencies);
	controllers.push(controller);
	return { controller, dependencies };
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
async function flush() {
	for (let n = 0; n < 12; n++) await Promise.resolve();
}
beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
});
afterEach(() => {
	for (const controller of controllers.splice(0)) controller.dispose();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("browser-owned pending sends", () => {
	it("drops only the deleted Session's retries without creating a new cancellation fence", async () => {
		const send = vi.fn<PendingSendDependencies["send"]>(async () => { throw network(); });
		const { controller, dependencies } = harness({ send });
		controller.enqueue(input("first", "captain", "a"));
		controller.enqueue(input("second", "captain", "a.b"));
		await flush();
		controller.forgetSession("a");
		await vi.advanceTimersByTimeAsync(5000);
		expect(controller.getSnapshot().map(job => job.sessionId)).toEqual(["a.b"]);
		expect(send.mock.calls.map(([command]) => command.sessionId)).toEqual(["a", "a.b", "a.b"]);
		expect(dependencies.cancel).not.toHaveBeenCalled();
	});

	it("retries indefinitely with one stable prepared object and capped delays, counting manual attempts", async () => {
		const send = vi.fn<PendingSendDependencies["send"]>(async () => {
			throw network();
		});
		const { controller } = harness({ send });
		const job = input();
		controller.enqueue(job);
		await flush();
		for (const delay of [
			5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000,
		]) {
			expect(controller.getSnapshot()[0]?.nextRetryAt).toBe(Date.now() + delay);
			await vi.advanceTimersByTimeAsync(delay);
		}
		expect(send).toHaveBeenCalledTimes(9);
		controller.runNow(job.prepared.clientCommandId);
		await flush();
		expect(send).toHaveBeenCalledTimes(10);
		expect(send.mock.calls.every((call) => call[0] === job.prepared)).toBe(
			true,
		);
		expect(controller.getSnapshot()[0]).toMatchObject({
			attemptCount: 10,
			firstFailureAt: now,
		});
	});
	it("coalesces online/manual wakes and honors Retry-After instead of the 300-second cap", async () => {
		const send = vi.fn<PendingSendDependencies["send"]>(async () => {
			throw network(now + 900000);
		});
		const { controller } = harness({ send });
		controller.enqueue(input());
		await flush();
		controller.wake();
		controller.runNow("original");
		controller.wake();
		await flush();
		expect(send).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(899999);
		expect(send).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(send).toHaveBeenCalledTimes(2);
	});
	it("preserves FIFO, explicit hold and Pause while other conversations remain independent", async () => {
		const first = deferred<typeof ack>();
		const send = vi
			.fn<PendingSendDependencies["send"]>()
			.mockImplementationOnce(() => first.promise)
			.mockResolvedValue(ack);
		const { controller } = harness({ send });
		controller.setHeld("session", "conversation:conversation", true);
		controller.enqueue(input("one"));
		controller.enqueue(input("two"));
		expect(send).not.toHaveBeenCalled();
		controller.setPaused("session", true);
		controller.runNow("one");
		await flush();
		expect(send).not.toHaveBeenCalled();
		controller.setPaused("session", false);
		await flush();
		expect(send).toHaveBeenCalledTimes(1);
		controller.enqueue(input("other", "other", "other_session"));
		await flush();
		expect(send).toHaveBeenCalledTimes(2);
		first.resolve(ack);
		await flush();
		expect(send).toHaveBeenCalledTimes(2);
		controller.setHeld("session", "conversation:conversation", false);
		await flush();
		expect(send).toHaveBeenCalledTimes(3);
		expect(send.mock.calls.map((call) => call[0].clientCommandId)).toEqual([
			"one",
			"other",
			"two",
		]);
	});
	it("reconciles an already applied command without resending or starting another task", async () => {
		const send = vi.fn<PendingSendDependencies["send"]>(async () => {
			throw network();
		});
		const { controller, dependencies } = harness({
			send,
			lookup: vi.fn<PendingSendDependencies["lookup"]>(async () => ({
				status: "accepted",
				commandId: "real",
				commandStatus: "applied",
			})),
		});
		controller.enqueue(input());
		await flush();
		await vi.advanceTimersByTimeAsync(5000);
		expect(send).toHaveBeenCalledTimes(1);
		expect(controller.getSnapshot()).toEqual([]);
		expect(dependencies.settled).toHaveBeenCalledWith(expect.anything(), {
			status: "accepted",
			commandId: "real",
			commandStatus: "applied",
		});
	});
	it("only explicit Run now resolves delivery then runs the exact normalized queued command", async () => {
		const control = prepareQueueRunNow(
			{
				sessionId: "session",
				clientCommandId: "control",
				requestedBy: {
					actor_id: "actor_captain",
					conversation_id: "conversation",
				},
			},
			{
				queue_scope: "conversation:conversation",
				target_command_id: "real",
				expected_snapshot_event_seq: 12,
				expected_turn_id: "current",
			},
		);
		const send = vi
			.fn<PendingSendDependencies["send"]>()
			.mockRejectedValueOnce(network())
			.mockRejectedValueOnce(network())
			.mockResolvedValue(ack);
		const prepareRunNow = vi.fn<
			NonNullable<PendingSendDependencies["prepareRunNow"]>
		>(async () => control);
		const { controller } = harness({
			send,
			prepareRunNow,
			lookup: vi.fn<PendingSendDependencies["lookup"]>(async () => ({
				status: "accepted",
				commandId: "real",
				commandStatus: "queued",
			})),
		});
		controller.enqueue(input());
		await flush();
		controller.runNow("original");
		await flush();
		expect(prepareRunNow).toHaveBeenCalledWith(
			expect.objectContaining({ runNowRequested: true }),
			"real",
			expect.any(AbortSignal),
		);
		expect(controller.getSnapshot()[0]?.control).toBe(control);
		controller.wake();
		await flush();
		expect(send.mock.calls.map((call) => call[0])).toEqual([
			expect.objectContaining({ clientCommandId: "original" }),
			control,
			control,
		]);
		expect(prepareRunNow).toHaveBeenCalledTimes(1);
		expect(controller.getSnapshot()).toEqual([]);
		const automatic = harness({
			send: vi
				.fn<PendingSendDependencies["send"]>()
				.mockRejectedValueOnce(network())
				.mockResolvedValue(ack),
			prepareRunNow,
		});
		automatic.controller.enqueue(input("automatic"));
		await flush();
		await vi.advanceTimersByTimeAsync(5000);
		expect(prepareRunNow).toHaveBeenCalledTimes(1);
	});
	it("Run now selects a later local row ahead of a blocked head and keeps its intent through backoff under Hold", async () => {
		const permanent = new ConversationTransportError({
			operation: "command",
			kind: "rejected",
			code: "input_invalid",
			message: "Review input.",
			disposition: "none",
		});
		const send = vi
			.fn<PendingSendDependencies["send"]>()
			.mockRejectedValueOnce(permanent)
			.mockRejectedValueOnce(network())
			.mockResolvedValue(ack);
		const { controller } = harness({ send });
		controller.enqueue(input("one"));
		await flush();
		controller.enqueue(input("two"));
		controller.setHeld("session", "conversation:conversation", true);
		controller.runNow("two");
		await flush();
		expect(send.mock.calls.map((call) => call[0].clientCommandId)).toEqual([
			"one",
			"two",
		]);
		await vi.advanceTimersByTimeAsync(5000);
		expect(send.mock.calls.map((call) => call[0].clientCommandId)).toEqual([
			"one",
			"two",
			"two",
		]);
		expect(controller.getSnapshot().map((job) => job.id)).toEqual(["one"]);
	});
	it("Run now is fulfilled when the original input already started and Cancel prevents a prepared interruption", async () => {
		const prepareRunNow = vi.fn<
			NonNullable<PendingSendDependencies["prepareRunNow"]>
		>(async () => undefined);
		const first = harness({
			prepareRunNow,
			lookup: vi.fn<PendingSendDependencies["lookup"]>(async () => ({
				status: "accepted",
				commandId: "real",
				commandStatus: "applied",
			})),
		});
		first.controller.setHeld("session", "conversation:conversation", true);
		first.controller.enqueue(input());
		first.controller.runNow("original");
		await flush();
		expect(prepareRunNow).not.toHaveBeenCalled();
		expect(first.controller.getSnapshot()).toEqual([]);
		const preparing = deferred<
			ReturnType<typeof input>["prepared"] | undefined
		>();
		const second = harness({
			prepareRunNow: () => preparing.promise,
			lookup: vi.fn<PendingSendDependencies["lookup"]>(async () => ({
				status: "accepted",
				commandId: "real",
				commandStatus: "queued",
			})),
		});
		second.controller.setHeld("session", "conversation:conversation", true);
		second.controller.enqueue(input());
		second.controller.runNow("original");
		await flush();
		second.controller.requestCancel("original");
		preparing.resolve(input("never-send").prepared);
		await flush();
		expect(second.dependencies.send).toHaveBeenCalledTimes(1);
		expect(second.dependencies.cancel).toHaveBeenCalledTimes(1);
	});
	it("Cancel racing a successful receipt lookup retains cancellation intent until its fence settles", async () => {
		const receipt = deferred<{
			status: "accepted";
			commandId: string;
			commandStatus: "applied";
		}>();
		const { controller, dependencies } = harness({
			send: vi.fn<PendingSendDependencies["send"]>(async () => {
				throw network();
			}),
			lookup: () => receipt.promise,
		});
		controller.enqueue(input());
		await flush();
		controller.wake();
		await flush();
		controller.requestCancel("original");
		receipt.resolve({
			status: "accepted",
			commandId: "real",
			commandStatus: "applied",
		});
		await flush();
		expect(dependencies.cancel).toHaveBeenCalledTimes(1);
	});
	it("keeps cancellation pending offline and never resends the original after Cancel", async () => {
		const send = vi.fn<PendingSendDependencies["send"]>(async () => {
			throw network();
		});
		const cancel = vi
			.fn()
			.mockRejectedValueOnce(network())
			.mockResolvedValue({ status: "cancelled" });
		const { controller } = harness({ send, cancel });
		controller.enqueue(input());
		await flush();
		controller.requestCancel("original");
		await flush();
		expect(controller.getSnapshot()[0]).toMatchObject({
			cancelRequested: true,
			phase: "cancelling",
		});
		controller.runNow("original");
		await flush();
		expect(controller.getSnapshot()).toEqual([]);
		expect(send).toHaveBeenCalledTimes(1);
		expect(cancel).toHaveBeenCalledTimes(2);
	});
	it("a late receipt after cancellation still goes through the fence", async () => {
		const submitted = deferred<typeof ack>();
		const { controller, dependencies } = harness({
			send: vi.fn(() => submitted.promise),
		});
		controller.enqueue(input());
		controller.requestCancel("original");
		expect(controller.getSnapshot()[0]?.cancelRequested).toBe(true);
		submitted.resolve(ack);
		await flush();
		expect(dependencies.cancel).toHaveBeenCalledTimes(1);
		expect(controller.getSnapshot()).toEqual([]);
	});
	it("editing preserves the original identity and Files until the fence, then creates a new prepared command", async () => {
		const cancelled = deferred<{ status: "cancelled" }>();
		const send = vi
			.fn<PendingSendDependencies["send"]>()
			.mockRejectedValueOnce(network())
			.mockResolvedValue(ack);
		const { controller, dependencies } = harness({
			send,
			cancel: vi.fn(() => cancelled.promise),
		});
		const original = input();
		controller.enqueue(original);
		await flush();
		const draft = createInputDraft("edited text");
		const file = new File(["picture"], "retained.png", { type: "image/png" });
		draft.parts.push({
			id: "picture",
			type: "image",
			detail: "auto",
			source: "upload",
			file,
			status: "error",
			error: "Expired upload",
		});
		controller.requestCancel("original", draft);
		await flush();
		expect(dependencies.prepare).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledTimes(1);
		expect(controller.getSnapshot()[0]).toMatchObject({
			prepared: original.prepared,
			replacement: draft,
		});
		cancelled.resolve({ status: "cancelled" });
		await flush();
		expect(dependencies.prepare).toHaveBeenCalledWith(expect.anything(), draft);
		expect(send.mock.calls[1]?.[0].clientCommandId).toBe("edited");
	});
	it("an edit racing accepted execution remains a new draft and never silently reruns that task", async () => {
		const send = vi.fn<PendingSendDependencies["send"]>(async () => {
			throw network();
		});
		const { controller, dependencies } = harness({
			send,
			cancel: vi.fn<PendingSendDependencies["cancel"]>(async () => ({
				status: "accepted",
				commandId: "real",
				commandStatus: "applied",
			})),
		});
		controller.enqueue(input());
		await flush();
		controller.requestCancel("original", createInputDraft("new wording"));
		await flush();
		expect(dependencies.prepare).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledTimes(1);
		expect(controller.getSnapshot()[0]).toMatchObject({
			phase: "blocked",
			alreadyDelivered: true,
			firstFailureAt: undefined,
		});
	});
	it("clear cancels unsent local jobs and retains attempted jobs until fenced; later edits survive", async () => {
		const send = vi.fn<PendingSendDependencies["send"]>(async () => {
				throw network();
			}),
			cancellation = deferred<{ status: "cancelled" }>();
		const { controller } = harness({
			send,
			cancel: vi.fn(() => cancellation.promise),
		});
		controller.enqueue(input("one"));
		controller.enqueue(input("two"));
		await flush();
		controller.clear("session", "conversation:conversation");
		await flush();
		expect(controller.getSnapshot().map((job) => job.id)).toEqual(["one"]);
		controller.enqueue(input("later"));
		cancellation.resolve({ status: "cancelled" });
		await flush();
		expect(controller.getSnapshot().map((job) => job.id)).toEqual(["later"]);
	});
	it("normalized queue confirmation removes the local row by exact client identity, not matching text", async () => {
		const { controller } = harness({
			send: vi.fn<PendingSendDependencies["send"]>(async () => {
				throw network();
			}),
		});
		controller.enqueue(input());
		await flush();
		controller.confirmQueued("another", "real");
		expect(controller.getSnapshot()).toHaveLength(1);
		controller.confirmQueued("original", "real");
		expect(controller.getSnapshot()).toEqual([]);
	});
 it("keeps a closed conversation's local pending content readable without mutation controls", async () => {
  const { controller } = harness({ send: vi.fn<PendingSendDependencies["send"]>(async () => { throw network(); }) });
  controller.enqueue(input("closed"));
  await flush();
  const html = renderToStaticMarkup(<PendingSendQueue sessionId="session" queueScope="conversation:conversation" jobs={controller.getSnapshot()} controller={controller} offset={0} paused={false} canManage={false} />);
  expect(html).toContain("Input closed");
  expect(html).toContain('class="managed-queue-item"');
  expect(html).not.toContain("<button");
  expect(html).not.toContain("<textarea");
 });

	it("uses ordinary row markup and chooses only the latest local/provider failure episode", async () => {
		const { controller } = harness({
			send: vi.fn<PendingSendDependencies["send"]>(async () => {
				throw network();
			}),
		});
		controller.enqueue(input());
		await flush();
		const jobs = controller.getSnapshot();
		const html = renderToStaticMarkup(
			<ol>
				<PendingSendQueue
					sessionId="session"
					queueScope="conversation:conversation"
					jobs={jobs}
					controller={controller}
					offset={2}
					paused={false}
				/>
			</ol>,
		);
		expect(html).toContain('class="managed-queue-item"');
		expect(html).toContain("Input original");
		for (const action of ["Edit", "Cancel", "Run now"])
			expect(html).toContain(action);
		expect(
			currentConversationNetworkFailure(jobs, [
				{
					turn_id: "turn",
					model_retry: {
						episode_id: "provider",
						attempts_started: 4,
						first_failed_at: new Date(now + 1000).toISOString(),
						phase: "waiting",
					},
				},
			])?.id,
		).toBe("provider");
		expect(currentConversationNetworkFailure(jobs, [])).toMatchObject({
			source: "delivery",
			attempts: 1,
		});
	});
});

describe("pending delivery wire contract", () => {
	it("retains the original File and ordered image handle while retrying exactly the frozen text/image bytes", async () => {
		const file = new File(["image bytes"], "kept.png", { type: "image/png" });
		const value = input("with_image");
		value.draft.parts = [
			{ id: "before", type: "text", text: "before" },
			{
				id: "picture",
				type: "image",
				detail: "auto",
				source: "upload",
				file,
				status: "ready",
				uploaded: {
					status: "staged",
					session_id: "session",
					artifact_id: "image",
					upload_token: "original_token",
					mime: "image/png",
					sha256: "a".repeat(64),
					size_bytes: 11,
					width: 1,
					height: 1,
					expires_at: "2099-01-01T00:00:00Z",
				},
			},
			{ id: "after", type: "text", text: "after" },
		];
		value.prepared = prepareOrderedSend(
			{
				sessionId: "session",
				clientCommandId: "with_image",
				requestedBy: value.requestedBy,
			},
			{
				target: value.target,
				inputContent: {
					parts: [
						{ type: "text", text: "before" },
						{
							type: "image",
							artifact_id: "image",
							upload_token: "original_token",
							detail: "auto",
						},
						{ type: "text", text: "after" },
					],
				},
			},
		);
		const fetcher = vi
			.fn()
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(new Response(JSON.stringify(ack)));
		vi.stubGlobal("fetch", fetcher);
		const { controller } = harness({
			send: (command, signal) =>
				submitPreparedConversationCommand(command, { signal }),
		});
		controller.enqueue(value);
		await flush();
		expect(controller.getSnapshot()[0]?.draft.parts[1]).toMatchObject({ file });
		controller.wake();
		await flush();
		expect(fetcher.mock.calls[0]?.[1].body).toBe(
			fetcher.mock.calls[1]?.[1].body,
		);
		expect(
			JSON.parse(fetcher.mock.calls[1]?.[1].body).payload.input_content.parts,
		).toEqual([
			{ type: "text", text: "before" },
			{
				type: "image",
				artifact_id: "image",
				upload_token: "original_token",
				detail: "auto",
			},
			{ type: "text", text: "after" },
		]);
	});
	it("recognizes an applied report continuation receipt whose pending target and resumed effect are distinct", async () => {
		const fetcher = vi.fn().mockResolvedValue(Response.json({ status: "found", command: {
			session_id: "session", command_id: "continued_report", command_type: "captain.send_message", command_status: "applied",
			queue: { scope: "conversation:conversation" },
			target: { kind: "conversation_send", input_item_id: "report_carrier", turn_id: "old_interrupted", captain_pending_choice: "resume_with_report" },
			effect: { kind: "turn", turn_id: "actual_resumed" },
		} }));
		vi.stubGlobal("fetch", fetcher);
		expect(await readPendingSendReceipt({ sessionId: "session", id: "original", target: input().target })).toEqual({ status: "accepted", commandId: "continued_report", commandStatus: "applied" });
		expect(fetcher.mock.calls[0]?.[0]).toBe("/sessions/session/commands/by-client/original?conversation_id=conversation");
	});

	it("retries identical bytes and reconciles/fences only the exact client/conversation identity", async () => {
		const fetcher = vi
			.fn()
			.mockRejectedValueOnce(new Error("lost receipt"))
			.mockResolvedValueOnce(new Response(JSON.stringify(ack)))
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						status: "not_found",
						client_command_id: "original",
						snapshot_event_seq: 1,
					}),
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						status: "cancelled",
						client_command_id: "original",
						conversation_id: "conversation",
						snapshot_event_seq: 2,
					}),
				),
			);
		vi.stubGlobal("fetch", fetcher);
		const value = input();
		await expect(
			submitPreparedConversationCommand(value.prepared),
		).rejects.toBeInstanceOf(ConversationTransportError);
		await submitPreparedConversationCommand(value.prepared);
		expect(fetcher.mock.calls[0]?.[1].body).toBe(
			fetcher.mock.calls[1]?.[1].body,
		);
		const job = { sessionId: "session", id: "original", target: value.target };
		expect(await readPendingSendReceipt(job)).toEqual({ status: "absent" });
		expect(await cancelPendingSendDelivery(job)).toEqual({
			status: "cancelled",
		});
		expect(fetcher.mock.calls[2]?.[0]).toBe(
			"/sessions/session/commands/by-client/original?conversation_id=conversation",
		);
		expect(fetcher.mock.calls[3]?.[1].body).toBe(
			'{"conversation_id":"conversation"}',
		);
	});
	it("preserves Retry-After from a transient HTTP error and rejects a mismatched receipt", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(
					new Response("busy", {
						status: 429,
						headers: { "retry-after": "900" },
					}),
				)
				.mockResolvedValueOnce(
					new Response(
						JSON.stringify({
							status: "cancelled",
							client_command_id: "other",
							conversation_id: "conversation",
							snapshot_event_seq: 2,
						}),
					),
				),
		);
		await expect(
			submitPreparedConversationCommand(input().prepared),
		).rejects.toMatchObject({
			failure: { retryAt: now + 900000, disposition: "same_command" },
		});
		await expect(
			readPendingSendReceipt({
				sessionId: "session",
				id: "original",
				target: input().target,
			}),
		).rejects.toMatchObject({ failure: { code: "invalid_response" } });
	});
	it("Run now prepares from fresh normalized queue state, including a selected row beyond the first page", async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						status: "ok",
						kind: "queue",
						session_id: "session",
						queue_scope: "conversation:conversation",
						snapshot_event_seq: 91,
						held: true,
						pending_count: 31,
						items: [],
						page: { limit: 30, has_more: true, next_cursor: "next" },
						execution_target: {
							available: true,
							kind: "captain",
							conversation_id: "conversation",
							expected_turn_id: "active",
						},
					}),
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						status: "found",
						command: {
							session_id: "session",
							command_id: "last",
							command_status: "queued",
							command_type: "captain.send_message",
							queue: { scope: "conversation:conversation" },
						},
					}),
				),
			)
			.mockResolvedValueOnce(new Response(JSON.stringify(ack)));
		vi.stubGlobal("fetch", fetcher);
		const { controller } = harness();
		controller.setHeld("session", "conversation:conversation", true);
		controller.enqueue(input());
		const job = controller.getSnapshot()[0];
		if (!job) throw new Error("Missing job");
		const prepared = await preparePendingSendRunNow(
			job,
			"last",
			"control",
			new AbortController().signal,
		);
		if (!prepared) throw new Error("Missing control");
		await submitPreparedConversationCommand(prepared);
		expect(JSON.parse(fetcher.mock.calls[2]?.[1].body)).toMatchObject({
			client_command_id: "control",
			payload: {
				target_command_id: "last",
				expected_snapshot_event_seq: 91,
				expected_turn_id: "active",
			},
		});
	});
});

it("admits only a report across a reopening Hold, leaving older browser inputs held", async () => {
 const {controller,dependencies}=harness(); controller.setHeld("session","conversation:conversation",true,true);
 controller.enqueue(input("old"));
 const job=input("report"); job.draft=attachDraftReport(job.draft,{report_ids:[42],title:"Reopen report",openCount:1,preview:"Preview"});
 job.prepared=prepareOrderedSend({sessionId:"session",clientCommandId:"report",requestedBy:job.requestedBy},{target:job.target,inputContent:draftToConversationInput(job.draft)});
 controller.enqueue(job); await flush(); expect(dependencies.send).toHaveBeenCalledTimes(1);expect(dependencies.send).toHaveBeenCalledWith(job.prepared,expect.any(AbortSignal));
 expect(controller.getSnapshot().map(job=>job.id)).toEqual(["old"]);
});
it.each(["manual Hold","paused Session"])("does not bypass %s for a report",async gate=>{
 const {controller,dependencies}=harness();controller.setHeld("session","conversation:conversation",true,gate==="paused Session");if(gate==="paused Session")controller.setPaused("session",true);
 const job=input("report");job.draft=attachDraftReport(job.draft,{report_ids:[42],title:"Reopen report",openCount:1,preview:"Preview"});controller.enqueue(job);await flush();expect(dependencies.send).not.toHaveBeenCalled();
});

describe("Unified agent target in PendingSendController transport and receipts", () => {
	it("prepareOrderedSend builds /agent-messages with command_result and optional guide_delegation", async () => {
		const requestedBy = { actor_id: "actor_tm", conversation_id: "conv_tm" };
		const inputContent = draftToConversationInput(createInputDraft("Steer delegated task"));
		const fetcher = vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify(commandResultDTOSchema.parse({ status: "accepted", command_id: "c_norm", command_type: "ainode.send_message" }))))
			.mockResolvedValueOnce(new Response(JSON.stringify(commandResultDTOSchema.parse({ status: "accepted", command_id: "c_del", command_type: "turn.steer" }))));
		vi.stubGlobal("fetch", fetcher);
		const normal = prepareOrderedSend(
			{ sessionId: "session_1", clientCommandId: "cmd_normal", requestedBy },
			{ target: { kind: "agent", conversationId: "conv_tm" }, inputContent },
		);
		await submitPreparedConversationCommand(normal);
		expect(fetcher.mock.calls[0]?.[0]).toBe("/sessions/session_1/conversations/conv_tm/agent-messages");
		expect(JSON.parse(fetcher.mock.calls[0]?.[1].body)).toEqual({
			client_command_id: "cmd_normal",
			payload: {
				input_content: inputContent,
				command_result: true,
				requested_by: requestedBy,
			},
		});
		const delegated = prepareOrderedSend(
			{ sessionId: "session_1", clientCommandId: "cmd_delegated", requestedBy },
			{ target: { kind: "agent", conversationId: "conv_tm", guideDelegationTurnId: "turn_delegated_1" }, inputContent },
		);
		await submitPreparedConversationCommand(delegated);
		expect(fetcher.mock.calls[1]?.[0]).toBe("/sessions/session_1/conversations/conv_tm/agent-messages");
		expect(JSON.parse(fetcher.mock.calls[1]?.[1].body)).toEqual({
			client_command_id: "cmd_delegated",
			payload: {
				input_content: inputContent,
				command_result: true,
				guide_delegation: true,
				expected_turn_id: "turn_delegated_1",
				requested_by: requestedBy,
			},
		});
	});

	it("readPendingSendReceipt and acceptedConversationInput accept both ainode.send_message and turn.steer for agent targets, and input.answer for captain", async () => {
		const target = { kind: "agent" as const, conversationId: "conv_tm", guideDelegationTurnId: "turn_delegated_1" };
		const captainTarget = { kind: "captain" as const, conversationId: "conv_captain" };
		const fetcher = vi.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({
					status: "found",
					command: {
						session_id: "session_1",
						command_id: "cmd_steer_1",
						command_type: "turn.steer",
						command_status: "applied",
						target: { conversation_id: "conv_tm" },
					},
				})),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({
					status: "found",
					command: {
						session_id: "session_1",
						command_id: "cmd_queue_1",
						command_type: "ainode.send_message",
						command_status: "queued",
						queue: { scope: "conversation:conv_tm" },
					},
				})),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({
					status: "found",
					command: {
						session_id: "session_1",
						command_id: "cmd_answer_1",
						command_type: "input.answer",
						command_status: "applied",
						queue: { scope: "input:req_42" },
						target: { kind: "input_request", input_request_id: "req_42" },
					},
				})),
			);
		vi.stubGlobal("fetch", fetcher);
		expect(await readPendingSendReceipt({ sessionId: "session_1", id: "client_steer", target })).toEqual({
			status: "accepted",
			commandId: "cmd_steer_1",
			commandStatus: "applied",
		});
		expect(await readPendingSendReceipt({ sessionId: "session_1", id: "client_queue", target })).toEqual({
			status: "accepted",
			commandId: "cmd_queue_1",
			commandStatus: "queued",
		});
		const answerReceipt = await readPendingSendReceipt({ sessionId: "session_1", id: "client_answer", target: captainTarget });
		expect(answerReceipt).toEqual({
			status: "accepted",
			commandId: "cmd_answer_1",
			commandStatus: "applied",
			commandType: "input.answer",
		});

		const draft = createInputDraft("Steer message");
		const requestedBy = { actor_id: "actor_tm", conversation_id: "conv_tm" };
		const prepared = prepareOrderedSend(
			{ sessionId: "session_1", clientCommandId: "client_steer", requestedBy },
			{ target, inputContent: draftToConversationInput(draft) },
		);
		const baseJob = {
			id: "client_steer",
			sessionId: "session_1",
			queueScope: "conversation:conv_tm",
			target,
			requestedBy,
			prepared,
			draft,
			immediatePresentation: false,
			createdAt: now,
			phase: "sending" as const,
			attemptCount: 1,
			unknown: false,
			cancelRequested: false,
			editRevision: 0,
		};
		// Captain questionnaire answers resolved via receipt lookup must not linger as normal message bubbles.
		expect(
			acceptedConversationInput(
				{ ...baseJob, target: captainTarget, queueScope: "conversation:conv_captain" },
				answerReceipt,
			),
		).toBeUndefined();
		const steerResult = commandResultDTOSchema.parse({
			status: "accepted",
			command_id: "cmd_steer_1",
			command_type: "turn.steer",
		});
		expect(acceptedConversationInput(baseJob, steerResult)).toMatchObject({
			commandId: "cmd_steer_1",
		});
		// A Run-now control ack must still be ignored when runNowRequested is true.
		expect(acceptedConversationInput({ ...baseJob, runNowRequested: true }, steerResult)).toBeUndefined();
	});
});
