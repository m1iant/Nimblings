import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { commandResultDTOSchema, type ServerPush } from "../../../../../core";
import type { TransportConversationInput } from "../../../../../core/contracts/conversationInput";
import type {
	QueueEditDTO,
	QueuePageDTO,
} from "../../../../../server/conversations/queueRouteContracts";
import { readClient } from "../../../../../webUI/data/readClient";
import { conversationCommandInvalidations, prepareQueueManagement, prepareSessionExecutionControl, submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { conversationTransportFailure, ConversationTransportError } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { prepareOrderedSend } from "../../../../../webUI/conversations/input/conversationMessageCommand";
import { uploadConversationImage, type InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";
import { prepareQueueRunNow, prepareQueueGuide, prepareSteerAction } from "../../../../../webUI/conversations/input/conversationQueueCommands";
import { liveReadInvalidations } from "../../../../../webUI/data/liveInvalidation";
import { qk } from "../../../../../webUI/data/queryKeys";

const ctx = {
	sessionId: "session_web",
	clientCommandId: "client_stable",
	requestedBy: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
};
const content = (): TransportConversationInput => ({
	parts: [
		{ type: "text", text: 'Explain {"real":"user JSON"}' },
		{
			type: "image",
			artifact_id: "artifact_a",
			upload_token: "private_upload_token",
			detail: "high",
		},
		{ type: "text", text: "then compare" },
		{
			type: "image",
			artifact_id: "artifact_b",
			upload_token: "private_second_token",
		},
	],
});
const captainTarget = {
	kind: "captain" as const,
	conversationId: "conversation_captain",
};
const ack = commandResultDTOSchema.parse({
	status: "accepted",
	command_id: "command_created",
	command_type: "captain.send_message",
});
const response = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function queuePage(overrides: Partial<QueuePageDTO> = {}): QueuePageDTO {
	return {
		status: "ok",
		kind: "queue",
		session_id: ctx.sessionId,
		queue_scope: "conversation:conversation_captain",
		snapshot_event_seq: 10,
		held: false,
		pending_count: 0,
		items: [],
		page: { limit: 30, has_more: false },
		...overrides,
	};
}
function queueEdit(): QueueEditDTO {
	return {
		status: "ok",
		kind: "queue_edit",
		session_id: ctx.sessionId,
		queue_scope: "conversation:conversation_captain",
		snapshot_event_seq: 10,
		command_id: "command_edit",
		input_item_id: "item_original",
		queue_seq: 3,
		effective_position: 2,
		input_content: {
			parts: [
				{ type: "text", text: "Full original" },
				{
					type: "retained_image",
					source_item_id: "item_original",
					part_ordinal: 1,
					artifact_id: "artifact_a",
					detail: "high",
				},
			],
		},
		images: [
			{
				source_item_id: "item_original",
				part_ordinal: 1,
				artifact_id: "artifact_a",
				sha256: "a".repeat(64),
				mime: "image/png",
				size_bytes: 100,
				width: 10,
				height: 10,
				detail: "high",
				content_url: "/sessions/session_web/artifacts/artifact_a/content",
			},
		],
	};
}
const editParams = {
	sessionId: ctx.sessionId,
	queueScope: "conversation:conversation_captain",
	commandId: "command_edit",
	expectedSnapshotEventSeq: 10,
};
function steerPage(overrides: Record<string, unknown> = {}) {
	return {
		status: "ok",
		kind: "turn_steers",
		session_id: ctx.sessionId,
		conversation_id: "conversation_captain",
		snapshot_event_seq: 10,
		total_count: 0,
		items: [],
		page: { limit: 50, has_more: false },
		...overrides,
	};
}

describe("ordered conversation transport", () => {
	for (const expectedTurnId of ["node_turn", null]) it(`preserves Run now node coordinates with Turn ${expectedTurnId}`, async () => {
		let wire: unknown;
		vi.stubGlobal("fetch", vi.fn(async (ignoredUrl: string, init: RequestInit) => {
			wire = JSON.parse(String(init.body)); return response({ status: "accepted", command_id: "run_node", command_type: "queue.run_now" });
		}));
		const prepared = prepareQueueRunNow(ctx, { queue_scope: "conversation:conversation_ai", target_command_id: "selected",
			expected_snapshot_event_seq: 42, expected_turn_id: expectedTurnId, expected_node_run_id: "node_run" });
		await submitPreparedConversationCommand(prepared);
		expect(wire).toEqual({ client_command_id: ctx.clientCommandId, payload: { queue_scope: "conversation:conversation_ai",
			target_command_id: "selected", expected_snapshot_event_seq: 42, expected_turn_id: expectedTurnId,
			expected_node_run_id: "node_run", requested_by: ctx.requestedBy } });
	});
	it("freezes exact T-I-T-I wire and ID across ambiguous retries without exposing credentials", async () => {
		const input = { target: { ...captainTarget }, inputContent: content() };
		const context = structuredClone(ctx);
		const prepared = prepareOrderedSend(context, input);
		input.inputContent.parts.splice(0);
		input.target.conversationId = "conversation_changed";
		context.clientCommandId = "changed";
		context.requestedBy.actor_id = "actor_other";
		const fetcher = vi
			.fn()
			.mockRejectedValueOnce(new Error("private_upload_token {raw:body}"))
			.mockResolvedValue(response(ack));
		vi.stubGlobal("fetch", fetcher);
		const error = await submitPreparedConversationCommand(prepared).catch(
			(e) => e,
		);
		expect(conversationTransportFailure(error)).toMatchObject({
			kind: "network",
			disposition: "same_command",
		});
		expect(JSON.stringify(error)).not.toContain("private_upload_token");
		expect(JSON.stringify(prepared)).not.toMatch(
			/upload_token|artifact|parts|wire|private/,
		);
		expect(Object.isFrozen(prepared)).toBe(true);
		expect(await submitPreparedConversationCommand(prepared)).toEqual(ack);
		expect(fetcher.mock.calls[0][0]).toBe("/sessions/session_web/captain-turns");
		expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[1][1].body);
		const wire = JSON.parse(fetcher.mock.calls[1][1].body);
		expect(wire).toEqual({
			client_command_id: "client_stable",
			payload: {
				conversation_id: "conversation_captain",
				input_content: content(),
				requested_by: ctx.requestedBy,
			},
		});
		expect(wire.payload).not.toHaveProperty("message_text");
	});
	it("supports bounded full text while rejecting sparse/accessor input and retired modes before fetch", () => {
		const longText = "x".repeat(200 * 1024);
		expect(() =>
			prepareOrderedSend(ctx, {
				target: captainTarget,
				inputContent: { parts: [{ type: "text", text: longText }] },
			}),
		).not.toThrow();
		const getter = vi.fn(() => "not read");
		const part = Object.defineProperty({ type: "text" }, "text", {
			get: getter,
			enumerable: true,
		});
		expect(() =>
			prepareOrderedSend(ctx, {
				target: captainTarget,
				inputContent: { parts: [part] },
			} as never),
		).toThrow(ConversationTransportError);
		expect(getter).not.toHaveBeenCalled();
		const sparse = Array(2);
		sparse[1] = { type: "text", text: "hello" };
		expect(() =>
			prepareOrderedSend(ctx, {
				target: captainTarget,
				inputContent: { parts: sparse },
			}),
		).toThrow(ConversationTransportError);
		expect(() =>
			prepareOrderedSend(ctx, {
				target: captainTarget,
				inputContent: content(),
				mode: "interrupt_and_send",
			} as never),
		).toThrow(ConversationTransportError);
		expect(() =>
			prepareOrderedSend(
				{ ...ctx, requestedBy: { actor_id: "actor_captain" } },
				{ target: captainTarget, inputContent: content() },
			),
		).toThrow(ConversationTransportError);
		expect(() =>
			prepareOrderedSend(ctx, {
				target: captainTarget,
				inputContent: {
					parts: [{ type: "text", text: "x".repeat(256 * 1024 + 1) }],
				},
			}),
		).toThrow(ConversationTransportError);
	});
	it("maps AINode, Steer actions, queued Guide, Run Now and Session control to exact separate routes", async () => {
		const fetcher = vi
			.fn()
			.mockImplementation(() => Promise.resolve(response(ack)));
		vi.stubGlobal("fetch", fetcher);
		const requester = { ...ctx, requestedBy: { actor_id: "actor_captain" } };
		const cases = [
			[
				prepareOrderedSend(requester, {
					target: {
						kind: "ainode",
						conversationId: "conversation_ai",
						nodeRunId: "node_exact",
					},
					inputContent: content(),
				}),
				"/ai-nodes/node_exact/messages",
				{ input_content: content() },
			],
			[
				prepareSteerAction(requester, {
					conversationId: "conversation_ai",
					steerCommandId: "steer_original",
					action: "cancel",
				}),
				"/conversations/conversation_ai/steers/steer_original/cancel",
				{},
			],
			[
				prepareSteerAction(requester, {
					conversationId: "conversation_ai",
					steerCommandId: "steer_original",
					action: "retarget",
				}),
				"/conversations/conversation_ai/steers/steer_original/retarget",
				{},
			],
			[
				prepareQueueGuide(requester, {
					queue_scope: "conversation:conversation_ai",
					target_command_id: "command_selected",
					expected_input_item_id: "item_selected",
					expected_snapshot_event_seq: 8,
					expected_turn_id: "turn_exact",
				}),
				"/queue/guide",
				{
					queue_scope: "conversation:conversation_ai",
					target_command_id: "command_selected",
					expected_input_item_id: "item_selected",
					expected_snapshot_event_seq: 8,
					expected_turn_id: "turn_exact",
				},
			],
			[
				prepareQueueRunNow(requester, {
					queue_scope: "conversation:conversation_ai",
					target_command_id: "command_selected",
					expected_snapshot_event_seq: 8,
					expected_turn_id: null,
				}),
				"/queue/run-now",
				{
					queue_scope: "conversation:conversation_ai",
					target_command_id: "command_selected",
					expected_snapshot_event_seq: 8,
					expected_turn_id: null,
				},
			],
			[
				prepareSessionExecutionControl(requester, {
					action: "pause",
					expectedControlSequence: 0,
				}),
				"/pause",
				{ expected_control_sequence: 0 },
			],
			[
				prepareSessionExecutionControl(requester, {
					action: "continue",
					expectedControlSequence: 7,
				}),
				"/continue",
				{ expected_control_sequence: 7 },
			],
		] as const;
		for (const [prepared, path, payload] of cases) {
			await submitPreparedConversationCommand(prepared);
			const call = fetcher.mock.calls.at(-1);
			if (!call) throw new Error("Request was not sent");
			const [url, options] = call;
			expect(url).toBe(`/sessions/session_web${path}`);
			expect(JSON.parse(options.body)).toEqual({
				client_command_id: ctx.clientCommandId,
				payload: { ...payload, requested_by: requester.requestedBy },
			});
		}
		expect(() =>
			prepareQueueRunNow(requester, {
				queue_scope: "session:flow",
				target_command_id: "command_selected",
				expected_snapshot_event_seq: 8,
			} as never),
		).toThrow(ConversationTransportError);
	});
	it("preserves retained image coordinates and exact move neighbor through all Queue actions", async () => {
		const fetcher = vi
			.fn()
			.mockImplementation(() => Promise.resolve(response(ack)));
		vi.stubGlobal("fetch", fetcher);
		const base = {
			queue_scope: "conversation:conversation_captain",
			expected_snapshot_event_seq: 19,
		};
		const edited = queueEdit().input_content;
		edited.parts.push(
			{ type: "text", text: "after retained" },
			{
				type: "image",
				artifact_id: "artifact_new",
				upload_token: "new_private",
			},
		);
		const requests = [
			prepareQueueManagement(ctx, "edit", {
				...base,
				target_command_id: "command_old",
				input_content: edited,
			}),
			prepareQueueManagement(ctx, "move", {
				...base,
				target_command_id: "command_old",
				after_command_id: "neighbor",
			}),
			prepareQueueManagement(ctx, "cancel", {
				...base,
				target_command_id: "command_old",
			}),
			prepareQueueManagement(ctx, "clear", base),
			prepareQueueManagement(ctx, "hold", base),
			prepareQueueManagement(ctx, "release", base),
		];
		for (const prepared of requests)
			await submitPreparedConversationCommand(prepared);
		expect(fetcher.mock.calls.map((c) => c[0])).toEqual(
			["edit", "move", "cancel", "clear", "hold", "release"].map(
				(a) => `/sessions/session_web/queue/${a}`,
			),
		);
		expect(
			JSON.parse(fetcher.mock.calls[0][1].body).payload.input_content,
		).toEqual(edited);
		expect(JSON.parse(fetcher.mock.calls[1][1].body).payload).toEqual({
			...base,
			target_command_id: "command_old",
			after_command_id: "neighbor",
			requested_by: ctx.requestedBy,
		});
		expect(() =>
			prepareQueueManagement(ctx, "move", {
				...base,
				target_command_id: "a",
				before_command_id: "b",
				after_command_id: "c",
			} as never),
		).toThrow(ConversationTransportError);
		expect(() =>
			prepareOrderedSend(ctx, {
				target: captainTarget,
				inputContent: edited,
			} as never),
		).toThrow(ConversationTransportError);
	});
	it("uploads raw bytes with a cancellation signal and validates Session identity", async () => {
		const staged: InputImageUploadDTO = {
			status: "staged",
			session_id: ctx.sessionId,
			artifact_id: "artifact_x",
			upload_token: "private",
			mime: "image/png",
			sha256: "a".repeat(64),
			size_bytes: 3,
			width: 1,
			height: 1,
			expires_at: "2026-09-12T12:00:00.000Z",
		};
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(response(staged, 201))
			.mockResolvedValueOnce(
				response({ ...staged, session_id: "foreign" }, 201),
			);
		vi.stubGlobal("fetch", fetcher);
		const image = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
		expect(
			await uploadConversationImage({ sessionId: ctx.sessionId, image }),
		).toEqual(staged);
		expect(fetcher.mock.calls[0][1].body).toBe(image);
		expect(fetcher.mock.calls[0][1].headers).toEqual({
			"content-type": "image/png",
		});
		expect(fetcher.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
		await expect(
			uploadConversationImage({ sessionId: ctx.sessionId, image }),
		).rejects.toMatchObject({
			failure: { kind: "invalid_response", disposition: "retry_upload" },
		});
	});
	it.each([
		[
			400,
			{ code: "IMAGE_TOO_LARGE", message: '{"secret":"upload"}' },
			"IMAGE_TOO_LARGE",
			"none",
		],
		[
			409,
			{
				error: { code: "queue_snapshot_stale", message: '{"secret":"queue"}' },
			},
			"queue_snapshot_stale",
			"refresh_and_review",
		],
		[
			500,
			{ error: { code: "stored_fact_error", message: '{"secret":"db"}' } },
			"stored_fact_error",
			"same_command",
		],
	])(
		"normalizes error family at HTTP %s without echoing raw bodies",
		async (status, body, code, disposition) => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(body, status)));
			const error = await submitPreparedConversationCommand(
				prepareOrderedSend(ctx, {
					target: captainTarget,
					inputContent: content(),
				}),
			).catch((e) => e);
			expect(error.failure).toMatchObject({
				code,
				disposition,
				httpStatus: status,
			});
			expect(JSON.stringify(error)).not.toContain("secret");
		},
	);
	it("retains the original command identity for cleanup retry and conflicts", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(
					response({
						status: "failed",
						command_id: "interrupt_original",
						command_type: "queue.run_now",
						error: {
							code: "cleanup_retry_required",
							message: '{"scope":"private"}',
							details: {
								command_ref: {
									kind: "command",
									session_id: ctx.sessionId,
									command_id: "interrupt_original",
								},
							},
						},
					}),
				)
				.mockResolvedValueOnce(
					response({
						status: "command_conflict",
						existing_command_id: "command_original",
						reason: "request_hash_mismatch",
					}),
				),
		);
		const prepared = prepareQueueRunNow(ctx, {
			queue_scope: "conversation:conversation_captain",
			target_command_id: "command_selected",
			expected_snapshot_event_seq: 8,
			expected_turn_id: "turn_old",
		});
		const cleanup = await submitPreparedConversationCommand(prepared).catch(
			(e) => e,
		);
		expect(cleanup.failure).toMatchObject({
			code: "cleanup_retry_required",
			commandId: "interrupt_original",
			disposition: "same_command",
			result: { command_id: "interrupt_original", status: "failed" },
		});
		expect(cleanup.failure.result.error.details).toEqual({
			command_ref: {
				kind: "command",
				session_id: ctx.sessionId,
				command_id: "interrupt_original",
			},
		});
		expect(JSON.stringify(cleanup)).not.toContain("private");
		const conflict = await submitPreparedConversationCommand(prepared).catch(
			(e) => e,
		);
		expect(conflict.failure).toMatchObject({
			kind: "conflict",
			commandId: "command_original",
			disposition: "none",
		});
	});
	it("treats malformed acknowledgements and aborts as ambiguous same-command retries", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(new Response("internal raw {secret}"))
				.mockImplementationOnce(
					(ignoredPath: string, init: RequestInit) =>
						new Promise((ignoredResolve, reject) => {
							init.signal?.addEventListener("abort", () =>
								reject(new Error("aborted token")),
							);
						}),
				),
		);
		const prepared = prepareOrderedSend(ctx, {
			target: captainTarget,
			inputContent: content(),
		});
		await expect(
			submitPreparedConversationCommand(prepared),
		).rejects.toMatchObject({
			failure: { kind: "invalid_response", disposition: "same_command" },
		});
		const controller = new AbortController();
		const pending = submitPreparedConversationCommand(prepared, {
			signal: controller.signal,
		});
		controller.abort();
		await expect(pending).rejects.toMatchObject({
			failure: { kind: "aborted", disposition: "same_command" },
		});
	});
});

describe("paged Queue and Steer reads", () => {
 it.each([ { kind: "user" }, { kind: "reopen", epoch_id: "epoch" }, { kind: "stop", stop_action_id: "stop_action" }, { kind: "kill", stop_action_id: "kill_action" } ] as const)("accepts the full Hold fact and public capability table: $kind", async reason => {
  const actions = Object.fromEntries(["send", "guide", "retarget_as_queue", "hold", "release", "move", "edit", "clear", "run_now", "interrupt"].map(action => [action, { available: false, reason: `blocked_${action}` }])) as NonNullable<QueuePageDTO["capabilities"]>["actions"];
  const capabilities = { queue_scope: editParams.queueScope, snapshot_event_seq: 42, actions };
  const data = queuePage({ held: true, hold: { command_id: "hold_command", event_seq: 42, reason }, capabilities });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(data)));
  const actual = await readClient.queuePage({ sessionId: ctx.sessionId, queueScope: editParams.queueScope });
  expect(actual.hold).toEqual(data.hold); expect(actual.capabilities).toEqual(capabilities);
 });

	it("accepts agent Guide capability while keeping the independent Run now target unavailable", async () => {
		const guide = { available: true, kind: "agent", conversation_id: "conversation_captain", expected_turn_id: "turn_teammate" } as const;
		const data = queuePage({ guide_target: guide, execution_target: { available: false, reason: "interrupt_parent_controls_turn" } });
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(data)));
		const actual = await readClient.queuePage({ sessionId: ctx.sessionId, queueScope: editParams.queueScope });
		expect(actual.guide_target).toEqual(guide);
		expect(actual.execution_target?.available).toBe(false);
	});
	it("uses cursor and exact edit snapshot with no implicit pagination restart", async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(
				response(queuePage({ page: { limit: 2, has_more: false } })),
			)
			.mockResolvedValueOnce(response(queueEdit()))
			.mockResolvedValueOnce(
				response(
					{
						status: "stale_snapshot",
						error: { code: "queue_snapshot_stale", message: "changed" },
					},
					409,
				),
			);
		vi.stubGlobal("fetch", fetcher);
		await readClient.queuePage({
			sessionId: ctx.sessionId,
			queueScope: editParams.queueScope,
			limit: 2,
			cursor: "frozenCursor",
		});
		const edited = await readClient.queueEdit(editParams);
		expect(edited.input_content).toEqual(queueEdit().input_content);
		expect(fetcher.mock.calls[0][0]).toBe(
			"/sessions/session_web/queue?queue_scope=conversation%3Aconversation_captain&limit=2&cursor=frozenCursor",
		);
		expect(fetcher.mock.calls[1][0]).toBe(
			"/sessions/session_web/queue/items/command_edit/edit?queue_scope=conversation%3Aconversation_captain&expected_snapshot_event_seq=10",
		);
		await expect(readClient.queueEdit(editParams)).rejects.toMatchObject({
			failure: {
				kind: "stale",
				code: "queue_snapshot_stale",
				disposition: "refresh_and_review",
			},
		});
		expect(fetcher).toHaveBeenCalledTimes(3);
		expect(edited.input_content).toEqual(queueEdit().input_content);
	});
	it("rejects wrong read owners, snapshots, image links and live capability on historical data", async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(
				response(queuePage({ queue_scope: "conversation:other" })),
			)
			.mockResolvedValueOnce(
				response({ ...queueEdit(), snapshot_event_seq: 11 }),
			)
			.mockResolvedValueOnce(
				response({
					...queueEdit(),
					images: [
						{ ...queueEdit().images[0], content_url: "https://foreign/image" },
					],
				}),
			)
			.mockResolvedValueOnce(
				response(
					steerPage({
						execution_target: {
							available: true,
							kind: "captain",
							conversation_id: "conversation_captain",
							expected_turn_id: "turn_a",
						},
					}),
				),
			);
		vi.stubGlobal("fetch", fetcher);
		await expect(
			readClient.queuePage({
				sessionId: ctx.sessionId,
				queueScope: editParams.queueScope,
			}),
		).rejects.toBeInstanceOf(ConversationTransportError);
		await expect(readClient.queueEdit(editParams)).rejects.toBeInstanceOf(
			ConversationTransportError,
		);
		await expect(readClient.queueEdit(editParams)).rejects.toBeInstanceOf(
			ConversationTransportError,
		);
		await expect(
			readClient.turnSteers({
				sessionId: ctx.sessionId,
				conversationId: "conversation_captain",
				snapshotEventSeq: 10,
			}),
		).rejects.toBeInstanceOf(ConversationTransportError);
	});
	it("reads applied Steer with actual starting/finished outcomes and preserved as-of query", async () => {
		const dto = steerPage({
			turn_id: "turn_a",
			total_count: 1,
			visible_count: 1,
			execution_target: { available: false, reason: "historical_view" },
			items: [
				{
					steer_command_id: "steer_a",
					input_item_id: "item_a",
					target_turn_id: "turn_a",
					status: "applied",
					accepted_event_seq: 5,
					application: {
						event_seq: 9,
						model_call_id: "model_a",
						model_input_ordinal: 1,
						model_operation_status: "finished",
						model_outcome: "success",
					},
					client_command_id: "client_a",
					conversation_id: "conversation_captain",
					created_at: "2026-09-12",
					parts: [{ type: "text", text: "guide" }],
					images: [],
				},
			],
		});
		const fetcher = vi.fn().mockResolvedValue(response(dto));
		vi.stubGlobal("fetch", fetcher);
		expect(
			await readClient.turnSteers({
				sessionId: ctx.sessionId,
				conversationId: "conversation_captain",
				turnId: "turn_a",
				snapshotEventSeq: 10,
				cursor: "history",
			}),
		).toEqual(dto);
		expect(fetcher.mock.calls[0][0]).toBe(
			"/sessions/session_web/conversations/conversation_captain/steers?turn_id=turn_a&snapshot_event_seq=10&cursor=history",
		);
	});
});

function push(
	hints: unknown[],
): Extract<ServerPush, { kind: "target_updated" }> {
	return {
		kind: "target_updated",
		session_id: ctx.sessionId,
		server_message_id: "push",
		sent_at: "2026-09-12T00:00:00Z",
		latest_event_seq: 15,
		affected_targets: [
			{
				kind: "command",
				session_id: ctx.sessionId,
				command_id: "command_created",
			},
		],
		read_model_hints: hints,
	} as Extract<ServerPush, { kind: "target_updated" }>;
}
describe("paged query identity and live invalidation", () => {
	it("normalizes defaults and keeps page chain, scope, target and history identities separate", () => {
		const base = {
			sessionId: ctx.sessionId,
			queueScope: editParams.queueScope,
		};
		expect(qk.queuePage(base)).toEqual(qk.queuePage({ ...base, limit: 30 }));
		expect(qk.queuePage(base)).not.toEqual(
			qk.queuePage({ ...base, cursor: "next" }),
		);
		expect(qk.queueEdit(editParams)).not.toEqual(
			qk.queueEdit({ ...editParams, expectedSnapshotEventSeq: 11 }),
		);
		const steer = {
			sessionId: ctx.sessionId,
			conversationId: "conversation_captain",
		};
		expect(qk.steerPage(steer)).toEqual(qk.steerPage({ ...steer, limit: 50 }));
		expect(qk.steerPage(steer)).not.toEqual(
			qk.steerPage({ ...steer, snapshotEventSeq: 0 }),
		);
	});
	it("invalidates real paged cache entries via explicit prefixes and keeps historical coordinates intact", async () => {
		const client = new QueryClient();
		const queue = qk.queuePage({
			sessionId: ctx.sessionId,
			queueScope: editParams.queueScope,
			cursor: "next",
		});
		const steers = qk.steerPage({
			sessionId: ctx.sessionId,
			conversationId: "conversation_captain",
			snapshotEventSeq: 10,
			cursor: "next",
		});
		const foreign = qk.queuePage({
			sessionId: "foreign",
			queueScope: editParams.queueScope,
		});
		for (const key of [queue, steers, foreign])
			client.setQueryData(key, { preserved: true });
		const invalidations = liveReadInvalidations(
			push([{ kind: "session_page", session_id: ctx.sessionId }]),
			ctx.sessionId,
		);
		for (const inv of invalidations) await client.invalidateQueries(inv);
		expect(client.getQueryState(queue)?.isInvalidated).toBe(true);
		expect(client.getQueryState(steers)?.isInvalidated).toBe(true);
		expect(client.getQueryState(foreign)?.isInvalidated).toBe(false);
		expect(client.getQueryData(steers)).toEqual({ preserved: true });
		expect(steers[4].snapshotEventSeq).toBe(10);
		expect(liveReadInvalidations(push([]), ctx.sessionId)).toContainEqual({
			queryKey: ["read", ctx.sessionId],
			exact: false,
		});
		client.clear();
	});
	it("refreshes the same queue, messages and original command after acknowledgement or stale failure", () => {
		const prepared = prepareQueueManagement(ctx, "cancel", {
			queue_scope: editParams.queueScope,
			expected_snapshot_event_seq: 10,
			target_command_id: "command_old",
		});
		expect(conversationCommandInvalidations(prepared, ack)).toEqual(
			expect.arrayContaining([
				{ queryKey: ["read", ctx.sessionId, "queue"], exact: false },
				{
					queryKey: ["read", ctx.sessionId, "command", "command_old"],
					exact: false,
				},
				{
					queryKey: ["read", ctx.sessionId, "command", "command_created"],
					exact: false,
				},
				{ queryKey: ["read", ctx.sessionId, "message"], exact: false },
			]),
		);
	});
});

it.each(["abandon_and_send", "resume_with_report"] as const)("submits the exact pending boundary and structured report (%s)", async choice => {
 const fetcher = vi.fn(async () => response(ack)); vi.stubGlobal("fetch", fetcher);
 const prepared = prepareOrderedSend(ctx, { target: captainTarget, inputContent: { parts: [{ type: "text", text: "Before" }, { type: "restart_report", report_ids: [42], analysis_only: true }, { type: "text", text: "After" }] }, captainPendingTurn: { turn_id: "pending", expected_retryable_event_seq: 51, choice } });
 await submitPreparedConversationCommand(prepared);
 const body = JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
 expect(body.payload.captain_pending_turn).toEqual({ turn_id: "pending", expected_retryable_event_seq: 51, choice });
 expect(body.payload.input_content.parts).toEqual([{ type: "text", text: "Before" }, { type: "restart_report", report_ids: [42], analysis_only: true }, { type: "text", text: "After" }]);
 expect(body.payload.input_content.parts[1]).not.toHaveProperty("text");
});
