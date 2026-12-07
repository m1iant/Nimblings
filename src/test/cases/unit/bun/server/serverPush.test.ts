import { describe, expect, it } from "vitest";
import {
	type AppServerContext,
	createContentDeltaPush,
	createHeartbeatPush,
	createInMemoryServerPushBus,
	createServerNoticePush,
	publishConversationTargetUpdated,
	runtimeRefsFromReadModelHint,
} from "../../../../../server";
import { publishFlowRunTargetUpdated } from "../../../../../server/live";

describe("server command boundary: ServerPush DTOs", () => {
	it("deduplicates complete FlowRun invalidation hints before publishing through the live bus", async () => {
		const serverPushBus = createInMemoryServerPushBus();
		const subscription = serverPushBus.subscribe({
			sessionId: "session_app_server",
		});
		const context = {
			sessionId: "session_app_server",
			serverPushBus,
		} as AppServerContext;

		publishFlowRunTargetUpdated(context, {
			flowRunId: "flow_run_1",
			latestEventSeq: 42,
			serverMessageId: "server_push_flow_run_1_42",
			sentAt: "2026-07-05T00:00:00.000Z",
			extraReadModelHints: [
				{
					kind: "conversation_page",
					session_id: "session_app_server",
					conversation_id: "conversation_child",
				},
				{
					kind: "conversation_page",
					session_id: "session_app_server",
					conversation_id: "conversation_child",
				},
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "operation_child",
				},
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "operation_child",
				},
			],
		});

		const received = await subscription.next();
		expect(received.done).toBe(false);
		expect(received.value).toMatchObject({
			kind: "target_updated",
			latest_event_seq: 42,
			read_model_hints: [
				{ kind: "session_page", session_id: "session_app_server" },
				{ kind: "element_tree", session_id: "session_app_server" },
				{
					kind: "flow_run_page",
					session_id: "session_app_server",
					flow_run_id: "flow_run_1",
				},
				{
					kind: "flow_run_timeline",
					session_id: "session_app_server",
					flow_run_id: "flow_run_1",
				},
				{
					kind: "conversation_page",
					session_id: "session_app_server",
					conversation_id: "conversation_child",
				},
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "operation_child",
				},
			],
		});
		subscription.close();
	});

	it("publishes an immediate Conversation invalidation for externally submitted Captain input", async () => {
		const serverPushBus = createInMemoryServerPushBus();
		const subscription = serverPushBus.subscribe({
			sessionId: "session_captain_live",
		});
		const context = {
			sessionId: "session_captain_live",
			serverPushBus,
			db: {
				sqlite: {
					prepare: () => ({ get: () => ({ latest_event_seq: 7 }) }),
				},
			},
		} as unknown as AppServerContext;

		publishConversationTargetUpdated(context, {
			conversationId: "conversation_captain",
			serverMessageId: "server_push_captain_user_message_1",
		});

		const received = await subscription.next();
		expect(received.value).toMatchObject({
			kind: "target_updated",
			latest_event_seq: 7,
			affected_targets: [
				{
					kind: "conversation",
					session_id: "session_captain_live",
					conversation_id: "conversation_captain",
				},
			],
			read_model_hints: [
				{ kind: "session_page", session_id: "session_captain_live" },
				{ kind: "element_tree", session_id: "session_captain_live" },
				{
					kind: "conversation_page",
					session_id: "session_captain_live",
					conversation_id: "conversation_captain",
				},
			],
		});
		subscription.close();
	});

	it("maps Conversation read-model hints to ServerPush runtime targets", () => {
		expect(
			runtimeRefsFromReadModelHint({
				kind: "conversation_page",
				session_id: "session_app_server",
				conversation_id: "conversation_1",
			}),
		).toEqual([
			{
				kind: "conversation",
				session_id: "session_app_server",
				conversation_id: "conversation_1",
			},
		]);
		expect(
			runtimeRefsFromReadModelHint({
				kind: "conversation_turn",
				session_id: "session_app_server",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
			}),
		).toEqual([
			{
				kind: "conversation_turn",
				session_id: "session_app_server",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
			},
		]);
		expect(
			runtimeRefsFromReadModelHint({
				kind: "message",
				session_id: "session_app_server",
				conversation_id: "conversation_1",
				message_id: "message_1",
			}),
		).toEqual([
			{
				kind: "message",
				session_id: "session_app_server",
				conversation_id: "conversation_1",
				message_id: "message_1",
			},
		]);
	});

	it("maps Teammate read-model hints to ServerPush runtime targets", () => {
		expect(
			runtimeRefsFromReadModelHint({
				kind: "teammate_detail",
				session_id: "session_app_server",
				teammate_id: "developer",
			}),
		).toEqual([
			{
				kind: "teammate",
				session_id: "session_app_server",
				teammate_id: "developer",
			},
		]);
		expect(
			runtimeRefsFromReadModelHint({
				kind: "teammate_list",
				session_id: "session_app_server",
			}),
		).toEqual([
			{
				kind: "session",
				session_id: "session_app_server",
			},
		]);
	});

	it("builds ServerPush content, heartbeat, and notice envelopes", () => {
		expect(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_delta_1",
				sentAt: "2026-05-16T00:20:00.000Z",
				streamId: "shell:operation_shell_stop:stdout",
				contentKind: "shell_stdout",
				sequence: 1,
				textDelta: "ready\n",
			}),
		).toEqual({
			kind: "content_delta",
			session_id: "session_app_server",
			server_message_id: "server_push_delta_1",
			sent_at: "2026-05-16T00:20:00.000Z",
			stream_id: "shell:operation_shell_stop:stdout",
			content_kind: "shell_stdout",
			sequence: 1,
			text_delta: "ready\n",
		});
		expect(
			createHeartbeatPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_heartbeat_1",
				sentAt: "2026-05-16T00:20:01.000Z",
				latestEventSeq: 42,
			}),
		).toEqual({
			kind: "heartbeat",
			session_id: "session_app_server",
			server_message_id: "server_push_heartbeat_1",
			sent_at: "2026-05-16T00:20:01.000Z",
			latest_event_seq: 42,
		});
		expect(
			createServerNoticePush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_notice_1",
				sentAt: "2026-05-16T00:20:02.000Z",
				code: "reload_required",
				message: "Reload current read models before resuming live delivery.",
				readModelHint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			}),
		).toEqual({
			kind: "server_notice",
			session_id: "session_app_server",
			server_message_id: "server_push_notice_1",
			sent_at: "2026-05-16T00:20:02.000Z",
			code: "reload_required",
			message: "Reload current read models before resuming live delivery.",
			read_model_hint: {
				kind: "session_timeline",
				session_id: "session_app_server",
			},
		});
	});
});
