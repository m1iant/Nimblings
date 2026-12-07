import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createContentDeltaPush,
	createHeartbeatPush,
	createTargetUpdatedPush,
	createInMemoryServerPushBus,
} from "../../../../../server";
import {
	JSON_RESPONSE_HEADERS,
	SESSION_LIVE_CONNECTED_SSE_FRAME,
	SESSION_LIVE_SSE_HEADERS,
	type ShellLiveOutputSseSnapshotPayload,
	getSessionLiveSseRoute,
	getShellLiveOutputSseRoute,
	serializeShellLiveOutputSnapshotSseFrame,
} from "../../../../../server/http/sse";
import {
	appendManagedAsyncShellProcessRow,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server HTTP SSE adapter", () => {
	it("returns SSE headers and serializes ServerPush messages as string frames", async () => {
		const bus = createInMemoryServerPushBus();
		const response = getSessionLiveSseRoute(
			liveRouteContext("session_app_server", bus),
			{ sessionId: "session_app_server" },
		);
		expect(response.statusCode).toBe(200);
		expect(response.headers).toEqual(SESSION_LIVE_SSE_HEADERS);
		if (response.statusCode !== 200) throw new Error("expected SSE stream");
		await expect(response.body.next()).resolves.toEqual({
			done: false,
			value: SESSION_LIVE_CONNECTED_SSE_FRAME,
		});

		const push = createHeartbeatPush({
			sessionId: "session_app_server",
			serverMessageId: "server_push_sse_1",
			sentAt: "2026-05-18T00:00:00.000Z",
			latestEventSeq: 7,
		});
		bus.publish(push);

		await expect(response.body.next()).resolves.toEqual({
			done: false,
			value: [
				"event: heartbeat",
				`data: ${JSON.stringify(push)}`,
				"",
				"",
			].join("\n"),
		});
		response.body.close();
		expect(bus.getSubscriberCount("session_app_server")).toBe(0);
	});

	it("maps Last-Event-ID to bounded live-route resume without promising exact replay", async () => {
		const bus = createInMemoryServerPushBus({ historyLimit: 3 });
		const first = createTargetUpdatedPush({
			affectedTargets: [], readModelHints: [],
			sessionId: "session_app_server",
			serverMessageId: "server_push_resume_1",
			sentAt: "2026-05-18T00:00:00.000Z",
			latestEventSeq: 1,
		});
		const second = createTargetUpdatedPush({
			affectedTargets: [], readModelHints: [],
			sessionId: "session_app_server",
			serverMessageId: "server_push_resume_2",
			sentAt: "2026-05-18T00:00:01.000Z",
			latestEventSeq: 2,
		});
		bus.publish(first);
		bus.publish(second);

		const response = getSessionLiveSseRoute(
			liveRouteContext("session_app_server", bus),
			{
				sessionId: "session_app_server",
				lastEventId: "server_push_resume_1",
			},
		);
		if (response.statusCode !== 200) throw new Error("expected SSE stream");

		await expect(response.body.next()).resolves.toEqual({
			done: false,
			value: SESSION_LIVE_CONNECTED_SSE_FRAME,
		});
		await expect(response.body.next()).resolves.toMatchObject({
			done: false,
			value: expect.stringContaining("id: server_push_resume_2"),
		});
		response.body.close();
	});

	it("returns explicit non-stream responses for wrong session and missing bus", () => {
		expectJsonResponse(
			getSessionLiveSseRoute(liveRouteContext("session_app_server"), {
				sessionId: "session_other",
			}),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
				},
			},
		);

		expectJsonResponse(
			getSessionLiveSseRoute(liveRouteContext("session_app_server"), {
				sessionId: "session_app_server",
			}),
			{
				statusCode: 503,
				body: {
					status: "unavailable",
					session_id: "session_app_server",
					code: "server_push_bus_unavailable",
					message: "ServerPush live delivery is not configured.",
				},
			},
		);
	});

	it("sends a shell snapshot frame before filtered ServerPush frames", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus();
		const operationId = "operation_shell_live_sse";
		const processRef = "process_shell_live_sse";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_sse",
			operationId,
			processRef,
		});

		const response = await getShellLiveOutputSseRoute(
			shellSseContext({
				db,
				operationId,
				processRef,
				serverPushBus: bus,
			}),
			{ sessionId: "session_app_server", operationId },
		);

		expect(response.statusCode).toBe(200);
		expect(response.headers).toEqual(SESSION_LIVE_SSE_HEADERS);
		if (typeof response.body === "string")
			throw new Error("expected SSE stream");

		const snapshotFrame = await response.body.next();
		expect(snapshotFrame.done).toBe(false);
		if (snapshotFrame.done) throw new Error("expected shell snapshot frame");
		const snapshotPayload: ShellLiveOutputSseSnapshotPayload = {
			status: "ok",
			session_id: "session_app_server",
			operation_id: operationId,
			snapshot: {
				status: "ok",
				session_id: "session_app_server",
				operation_id: operationId,
				process_ref: processRef,
				storage_operation_status: "running",
				runtime_snapshot_status: "running",
				command: "java SimpleHttpServer",
				cwd_summary: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: ".",
					display_name: db.session.project_root.split(/[\\/]+/).at(-1),
				},
				runtime_duration_ms: 13,
				stdout: {
					text: "server booted\n",
					bytes: 14,
					truncated: false,
				},
				stderr: { text: "", bytes: 0, truncated: false },
				stream_id: "shell:process_shell_live_sse:output",
				read_model_hints: [
					{
						kind: "operation_detail",
						session_id: "session_app_server",
						operation_id: operationId,
					},
				],
			},
		};
		expect(snapshotFrame.value).toBe(
			serializeShellLiveOutputSnapshotSseFrame(snapshotPayload),
		);

		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_unrelated_shell_sse",
				streamId: "shell:process_other:output",
				contentKind: "shell_stdout",
				textDelta: "ignore\n",
			}),
		);
		const push = createContentDeltaPush({
			sessionId: "session_app_server",
			serverMessageId: "server_push_shell_sse",
			streamId: "shell:process_shell_live_sse:output",
			contentKind: "shell_stdout",
			textDelta: "tail\n",
		});
		bus.publish(push);

		await expect(response.body.next()).resolves.toEqual({
			done: false,
			value: [
				"id: server_push_shell_sse",
				"event: content_delta",
				`data: ${JSON.stringify(push)}`,
				"",
				"",
			].join("\n"),
		});
		response.body.close();
		expect(bus.getSubscriberCount("session_app_server")).toBe(0);
	});

	it("returns shell live-output JSON when the operation is not streamable", async () => {
		const response = await getShellLiveOutputSseRoute(
			liveRouteContext("session_app_server"),
			{
				sessionId: "session_other",
				operationId: "operation_missing",
			},
		);

		expect(response).toMatchObject({
			statusCode: 404,
			headers: {
				...JSON_RESPONSE_HEADERS,
				"content-type": "application/json",
			},
		});
		if (typeof response.body !== "string") {
			throw new Error("Expected a non-stream JSON response.");
		}
		expect(JSON.parse(response.body)).toMatchObject({
			status: "not_found",
			session_id: "session_other",
			operation_id: "operation_missing",
		});
	});

	it("closes the underlying subscription when async iteration is returned", async () => {
		const bus = createInMemoryServerPushBus();
		const response = getSessionLiveSseRoute(
			liveRouteContext("session_app_server", bus),
			{ sessionId: "session_app_server" },
		);
		if (response.statusCode !== 200) throw new Error("expected SSE stream");
		expect(bus.getSubscriberCount("session_app_server")).toBe(1);

		await response.body.return?.();

		expect(bus.getSubscriberCount("session_app_server")).toBe(0);
	});
});

function expectJsonResponse(
	response: ReturnType<typeof getSessionLiveSseRoute>,
	expected: { statusCode: number; body: Record<string, unknown> },
): void {
	expect(response).toMatchObject({
		statusCode: expected.statusCode,
		headers: {
			...JSON_RESPONSE_HEADERS,
			"content-type": "application/json",
		},
	});
	if (response.statusCode === 200) {
		throw new Error("Expected a non-stream JSON response.");
	}
	expect(JSON.parse(response.body)).toMatchObject(expected.body);
}

function liveRouteContext(
	sessionId: string,
	serverPushBus?: AppServerContext["serverPushBus"],
): AppServerContext {
	return {
		sessionId,
		serverPushBus,
	} as AppServerContext;
}

function shellSseContext(input: {
	db: Awaited<ReturnType<typeof openTempSessionDb>>;
	operationId: string;
	processRef: string;
	serverPushBus: AppServerContext["serverPushBus"];
}): AppServerContext {
	return {
		sessionId: "session_app_server",
		db: input.db,
		serverPushBus: input.serverPushBus,
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
		shellProcessSnapshotSource: {
			snapshot(requestedProcessRef) {
				expect(requestedProcessRef).toBe(input.processRef);
				return {
					process_ref: input.processRef,
					command: "java SimpleHttpServer",
					cwd: input.db.session.project_root,
					status: "running",
					exit_code: null,
					signal: null,
					stdout: {
						text: "server booted\n",
						bytes: 14,
						truncated: false,
					},
					stderr: { text: "", bytes: 0, truncated: false },
					duration_ms: 13,
				};
			},
		},
	};
}
