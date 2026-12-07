import { describe, expect, it, vi } from "vitest";

import {
	type AppServerContext,
	createContentDeltaPush,
	createHeartbeatPush,
	createInMemoryServerPushBus,
	createTargetUpdatedPush,
	openSessionLiveRoute,
	serializeServerPushSseFrame,
} from "../../../../../server";

describe("server: ServerPush live bus", () => {
	it("delivers published pushes to active subscribers", async () => {
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const heartbeat = createHeartbeatPush({
			sessionId: "session_app_server",
			serverMessageId: "server_push_1",
			sentAt: "2026-05-18T00:00:00.000Z",
			latestEventSeq: 12,
		});

		bus.publish(heartbeat);

		await expect(subscription.next()).resolves.toEqual({
			done: false,
			value: heartbeat,
		});
		subscription.close();
		expect(bus.getSubscriberCount("session_app_server")).toBe(0);
	});

	it("replays bounded history after a known server message id", async () => {
		const bus = createInMemoryServerPushBus({ historyLimit: 3 });
		for (const id of ["server_push_1", "server_push_2", "server_push_3"]) {
			bus.publish(
				createTargetUpdatedPush({
					affectedTargets: [], readModelHints: [],
					sessionId: "session_app_server",
					serverMessageId: id,
					latestEventSeq: Number(id.at(-1)),
				}),
			);
		}

		const subscription = bus.subscribe({
			sessionId: "session_app_server",
			afterServerMessageId: "server_push_1",
		});

		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: { server_message_id: "server_push_2" },
		});
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: { server_message_id: "server_push_3" },
		});
		subscription.close();
	});

	it("requires reload when the resume point is no longer buffered", async () => {
		const bus = createInMemoryServerPushBus({
			historyLimit: 1,
			now: () => "2026-05-18T00:00:00.000Z",
			serverMessageId: () => "server_push_reload_required",
		});
		bus.publish(
			createTargetUpdatedPush({
				affectedTargets: [], readModelHints: [],
				sessionId: "session_app_server",
				serverMessageId: "server_push_current",
				latestEventSeq: 2,
			}),
		);

		const subscription = bus.subscribe({
			sessionId: "session_app_server",
			afterServerMessageId: "server_push_missing",
		});

		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "server_notice",
				code: "reload_required",
				server_message_id: "server_push_reload_required",
			},
		});
		subscription.close();
	});

	it("coalesces queued target_updated pushes for slow subscribers", async () => {
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		bus.publish(
			createTargetUpdatedPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_target_1",
				sentAt: "2026-05-18T00:00:00.000Z",
				latestEventSeq: 1,
				affectedTargets: [
					{ kind: "session", session_id: "session_app_server" },
				],
				readModelHints: [
					{ kind: "session_page", session_id: "session_app_server" },
				],
			}),
		);
		bus.publish(
			createTargetUpdatedPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_target_2",
				sentAt: "2026-05-18T00:00:01.000Z",
				latestEventSeq: 3,
				affectedTargets: [
					{
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: "flow_run_1",
					},
				],
				readModelHints: [
					{
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: "flow_run_1",
					},
				],
			}),
		);

		expect(subscription.pendingCount).toBe(1);
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "target_updated",
				server_message_id: "server_push_target_2",
				latest_event_seq: 3,
				affected_targets: [
					{ kind: "session", session_id: "session_app_server" },
					{
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: "flow_run_1",
					},
				],
				read_model_hints: [
					{ kind: "session_page", session_id: "session_app_server" },
					{
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: "flow_run_1",
					},
				],
			},
		});
		subscription.close();
	});

	it("coalesces adjacent queued content_delta pushes for one stream while keeping max sequence evidence", async () => {
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_delta_1",
				streamId: "shell:process_1:stdout",
				contentKind: "shell_stdout",
				sequence: 1,
				textDelta: "ready ",
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_delta_2",
				streamId: "shell:process_1:stdout",
				contentKind: "shell_stdout",
				sequence: 4,
				textDelta: "server\n",
			}),
		);

		expect(subscription.pendingCount).toBe(1);
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "content_delta",
				server_message_id: "server_push_delta_2",
				stream_id: "shell:process_1:stdout",
				content_kind: "shell_stdout",
				sequence: 4,
				text_delta: "ready server\n",
			},
		});
		subscription.close();
	});

	it("keeps queued commentary and final messages separate and applies a late phase", async () => {
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const push = (id: string, sequence: number, textDelta: string, messageId: string, messagePhase?: "commentary" | "final_answer") =>
			createContentDeltaPush({ sessionId: "session_app_server", serverMessageId: id,
				streamId: "model:call_phase:text", contentKind: "model_text", sequence, textDelta,
				messageId, messagePhase });
		bus.publish(push("first", 0, "Checking", "msg_comment"));
		bus.publish(push("phase", 1, "", "msg_comment", "commentary"));
		bus.publish(push("second", 2, " files.", "msg_comment", "commentary"));
		bus.publish(push("final", 3, "Done.", "msg_final", "final_answer"));
		expect(subscription.pendingCount).toBe(2);
		await expect(subscription.next()).resolves.toMatchObject({ value: {
			text_delta: "Checking files.", message_id: "msg_comment", message_phase: "commentary", sequence: 2,
		} });
		await expect(subscription.next()).resolves.toMatchObject({ value: {
			text_delta: "Done.", message_id: "msg_final", message_phase: "final_answer", sequence: 3,
		} });
		subscription.close();
	});

	it("coalesces queued heartbeats so keepalives do not inflate slow-client queues", async () => {
		const bus = createInMemoryServerPushBus({ queueLimit: 2 });
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		for (const index of [1, 2, 3]) {
			bus.publish(
				createHeartbeatPush({
					sessionId: "session_app_server",
					serverMessageId: `server_push_heartbeat_${index}`,
					sentAt: `2026-05-18T00:00:0${index}.000Z`,
					latestEventSeq: index,
				}),
			);
		}

		expect(subscription.pendingCount).toBe(1);
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "heartbeat",
				server_message_id: "server_push_heartbeat_3",
				sent_at: "2026-05-18T00:00:03.000Z",
				latest_event_seq: 3,
			},
		});
		subscription.close();
	});

	it("drops over-limit queued content_delta buffers with reload behavior", async () => {
		const bus = createInMemoryServerPushBus({
			contentDeltaMaxBufferedChars: 10,
			now: () => "2026-05-18T00:00:00.000Z",
			serverMessageId: () => "server_push_delta_reload_required",
		});
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_delta_1",
				streamId: "shell:process_1:stdout",
				contentKind: "shell_stdout",
				textDelta: "12345",
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_delta_2",
				streamId: "shell:process_1:stdout",
				contentKind: "shell_stdout",
				textDelta: "678901",
			}),
		);

		expect(subscription.pendingCount).toBe(1);
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "server_notice",
				code: "reload_required",
				server_message_id: "server_push_delta_reload_required",
			},
		});
		subscription.close();
	});

	it("bounds slow subscriber queues with a client_too_slow notice", async () => {
		const bus = createInMemoryServerPushBus({
			queueLimit: 2,
			now: () => "2026-05-18T00:00:00.000Z",
			serverMessageId: () => "server_push_client_too_slow",
		});
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		for (const id of ["server_push_1", "server_push_2", "server_push_3"]) {
			bus.publish(
				createContentDeltaPush({
					sessionId: "session_app_server",
					serverMessageId: id,
					streamId: `stream_shell_stdout_${id}`,
					contentKind: "shell_stdout",
					textDelta: id,
				}),
			);
		}

		expect(subscription.pendingCount).toBe(1);
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "server_notice",
				code: "client_too_slow",
				server_message_id: "server_push_client_too_slow",
			},
		});
		subscription.close();
	});

	it("does not queue stale live pushes behind a reload-boundary notice", async () => {
		const bus = createInMemoryServerPushBus({
			contentDeltaMaxBufferedChars: 10,
			now: () => "2026-05-18T00:00:00.000Z",
			serverMessageId: () => "server_push_delta_reload_required",
		});
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_delta_1",
				streamId: "shell:process_1:stdout",
				contentKind: "shell_stdout",
				textDelta: "12345",
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_delta_2",
				streamId: "shell:process_1:stdout",
				contentKind: "shell_stdout",
				textDelta: "678901",
			}),
		);
		bus.publish(
			createHeartbeatPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_heartbeat_after_reload",
				latestEventSeq: 99,
			}),
		);
		bus.publish(
			createTargetUpdatedPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_target_after_reload",
				latestEventSeq: 100,
				affectedTargets: [
					{ kind: "session", session_id: "session_app_server" },
				],
				readModelHints: [],
			}),
		);

		expect(subscription.pendingCount).toBe(1);
		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "server_notice",
				code: "reload_required",
				server_message_id: "server_push_delta_reload_required",
			},
		});
		expect(subscription.pendingCount).toBe(0);
		subscription.close();

		const slowBus = createInMemoryServerPushBus({
			queueLimit: 1,
			now: () => "2026-05-18T00:00:01.000Z",
			serverMessageId: () => "server_push_client_too_slow",
		});
		const slowSubscription = slowBus.subscribe({
			sessionId: "session_app_server",
		});
		for (const index of [1, 2]) {
			slowBus.publish(
				createTargetUpdatedPush({
					sessionId: "session_app_server",
					serverMessageId: `server_push_slow_target_${index}`,
					latestEventSeq: index,
					affectedTargets: [
						{ kind: "session", session_id: "session_app_server" },
					],
					readModelHints: [],
				}),
			);
		}
		slowBus.publish(
			createHeartbeatPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_heartbeat_after_slow",
				latestEventSeq: 3,
			}),
		);
		slowBus.publish(
			createTargetUpdatedPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_target_after_slow",
				latestEventSeq: 4,
				affectedTargets: [
					{ kind: "session", session_id: "session_app_server" },
				],
				readModelHints: [],
			}),
		);

		expect(slowSubscription.pendingCount).toBe(1);
		await expect(slowSubscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "server_notice",
				code: "client_too_slow",
				server_message_id: "server_push_client_too_slow",
			},
		});
		expect(slowSubscription.pendingCount).toBe(0);
		slowSubscription.close();
	});

	it("opens a framework-free live route over an injected bus", async () => {
		const bus = createInMemoryServerPushBus();
		const route = openSessionLiveRoute(
			liveRouteContext("session_app_server", bus),
			{ sessionId: "session_app_server" },
		);
		expect(route).toMatchObject({
			http_status: 200,
			body: { status: "ok", session_id: "session_app_server" },
		});
		if (route.http_status !== 200) throw new Error("expected live route");

		const heartbeat = createHeartbeatPush({
			sessionId: "session_app_server",
			serverMessageId: "server_push_route_1",
			latestEventSeq: 5,
		});
		bus.publish(heartbeat);

		await expect(route.body.stream.next()).resolves.toEqual({
			done: false,
			value: heartbeat,
		});
		route.body.stream.close();
	});

	it("maps missing live bus and wrong session to route errors", () => {
		expect(
			openSessionLiveRoute(liveRouteContext("session_app_server"), {
				sessionId: "session_app_server",
			}),
		).toEqual({
			http_status: 503,
			body: {
				status: "unavailable",
				session_id: "session_app_server",
				code: "server_push_bus_unavailable",
				message: "ServerPush live delivery is not configured.",
			},
		});
		expect(
			openSessionLiveRoute(liveRouteContext("session_app_server"), {
				sessionId: "session_other",
			}),
		).toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
			},
		});
	});

	it("sends periodic live heartbeats without evicting business resume history", async () => {
		vi.useFakeTimers();
		const bus = createInMemoryServerPushBus({ historyLimit: 1 });
		const business = (id: string, latestEventSeq: number) => createTargetUpdatedPush({
			sessionId: "session_app_server", serverMessageId: id, latestEventSeq,
			affectedTargets: [], readModelHints: [],
		});
		bus.publish(business("business_1", 41));
		const route = openSessionLiveRoute(liveRouteContext("session_app_server", bus), {
			sessionId: "session_app_server", afterServerMessageId: "business_1",
		});
		if (route.http_status !== 200) throw new Error("expected live stream");
		const stream = route.body.stream;
		try {
			await vi.advanceTimersByTimeAsync(14_999);
			expect(stream.pendingCount).toBe(0);
			await vi.advanceTimersByTimeAsync(1);
			expect(stream.pendingCount).toBe(1);
			const first = await stream.next();
			expect(first.value).toMatchObject({ kind: "heartbeat", latest_event_seq: 41 });
			await vi.advanceTimersByTimeAsync(15_000);
			expect(stream.pendingCount).toBe(1);
			const second = await stream.next();
			expect(second.value).toMatchObject({ kind: "heartbeat", latest_event_seq: 41 });
			expect(second.value.server_message_id).not.toBe(first.value.server_message_id);
			const resumed = bus.subscribe({ sessionId: "session_app_server", afterServerMessageId: "business_1" });
			expect(resumed.pendingCount).toBe(0);
			bus.publish(business("business_2", 42));
			await expect(resumed.next()).resolves.toMatchObject({ value: { server_message_id: "business_2" } });
			resumed.close();
		} finally { bus.closeSession("session_app_server"); vi.useRealTimers(); }
	});
	it("stops live heartbeat timers on stream close and session close", async () => {
		vi.useFakeTimers();
		const bus = createInMemoryServerPushBus();
		try {
			const first = openSessionLiveRoute(liveRouteContext("session_app_server", bus), { sessionId: "session_app_server" });
			const second = openSessionLiveRoute(liveRouteContext("session_app_server", bus), { sessionId: "session_app_server" });
			if (first.http_status !== 200 || second.http_status !== 200) throw new Error("expected live streams");
			expect(vi.getTimerCount()).toBe(2);
			first.body.stream.close();
			expect(vi.getTimerCount()).toBe(1);
			const pending = second.body.stream.next();
			bus.closeSession("session_app_server");
			await expect(pending).resolves.toMatchObject({ done: true });
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(first.body.stream.pendingCount).toBe(0);
			expect(second.body.stream.pendingCount).toBe(0);
		} finally { bus.closeSession("session_app_server"); vi.useRealTimers(); }
	});
	it("does not retain explicitly published heartbeats as business resume points", () => {
		const bus = createInMemoryServerPushBus({ historyLimit: 1 });
		bus.publish(createTargetUpdatedPush({ sessionId: "session_app_server", serverMessageId: "business", latestEventSeq: 5, affectedTargets: [], readModelHints: [] }));
		for (let i = 0; i < 3; i++) bus.publish(createHeartbeatPush({ sessionId: "session_app_server", serverMessageId: `heartbeat_${i}`, latestEventSeq: 5 }));
		const resumed = bus.subscribe({ sessionId: "session_app_server", afterServerMessageId: "business" });
		try { expect(resumed.pendingCount).toBe(0); } finally { resumed.close(); }
	});
	it("serializes ServerPush envelopes as SSE frames without changing payloads", () => {
		const push = createHeartbeatPush({
			sessionId: "session_app_server",
			serverMessageId: "server_push_sse_1",
			sentAt: "2026-05-18T00:00:00.000Z",
			latestEventSeq: 9,
		});

		expect(serializeServerPushSseFrame(push)).toBe(
			[
				"event: heartbeat",
				`data: ${JSON.stringify(push)}`,
				"",
				"",
			].join("\n"),
		);
	});
});

function liveRouteContext(
	sessionId: string,
	serverPushBus?: AppServerContext["serverPushBus"],
): AppServerContext {
	return {
		sessionId,
		serverPushBus,
	} as AppServerContext;
}
