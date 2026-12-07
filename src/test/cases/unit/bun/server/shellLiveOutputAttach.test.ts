import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createContentDeltaPush,
	createHeartbeatPush,
	createInMemoryServerPushBus,
	createTargetUpdatedPush,
	openShellLiveOutputRoute,
} from "../../../../../server";
import {
	appendManagedAsyncShellProcessRow,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: shell live-output attach route", () => {
	it("returns an active snapshot and filters the session stream to the shell operation", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus({
			now: () => "2026-05-18T02:00:00.000Z",
		});
		const operationId = "operation_shell_live_attach";
		const processRef = "process_shell_live_attach";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_attach",
			operationId,
			processRef,
		});
		const context = shellAttachContext({
			db,
			operationId,
			processRef,
			serverPushBus: bus,
		});

		const response = await openShellLiveOutputRoute(context, {
			sessionId: "session_app_server",
			operationId,
		});

		expect(response.http_status).toBe(200);
		if (response.body.status !== "ok") {
			throw new Error(`Unexpected attach status ${response.body.status}`);
		}
		expect(response.body.snapshot).toMatchObject({
			status: "ok",
			operation_id: operationId,
			process_ref: processRef,
			stream_id: "shell:process_shell_live_attach:output",
		});

		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_unrelated_delta",
				streamId: "shell:process_other:output",
				contentKind: "shell_stdout",
				textDelta: "ignore\n",
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_wrong_kind",
				streamId: response.body.snapshot.stream_id,
				contentKind: "model_text",
				textDelta: "ignore model text on shell stream\n",
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_shell_stdout",
				streamId: response.body.snapshot.stream_id,
				contentKind: "shell_stdout",
				textDelta: "request GET /\n",
			}),
		);
		await expect(nextServerPush(response.body.stream)).resolves.toMatchObject({
			kind: "content_delta",
			server_message_id: "server_push_shell_stdout",
			stream_id: "shell:process_shell_live_attach:output",
			text_delta: "request GET /\n",
		});

		bus.publish(
			createTargetUpdatedPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_shell_target",
				latestEventSeq: 3,
				affectedTargets: [
					{
						kind: "operation",
						session_id: "session_app_server",
						operation_id: operationId,
					},
				],
				readModelHints: [],
			}),
		);
		await expect(nextServerPush(response.body.stream)).resolves.toMatchObject({
			kind: "target_updated",
			server_message_id: "server_push_shell_target",
		});

		bus.publish(
			createHeartbeatPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_heartbeat",
				latestEventSeq: 3,
			}),
		);
		await expect(nextServerPush(response.body.stream)).resolves.toMatchObject({
			kind: "heartbeat",
			server_message_id: "server_push_heartbeat",
		});
		response.body.stream.close();
	});

	it("subscribes before snapshot reads so matching shell deltas from the attach window are queued", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus();
		const operationId = "operation_shell_live_attach_race";
		const processRef = "process_shell_live_attach_race";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_attach_race",
			operationId,
			processRef,
		});

		const response = await openShellLiveOutputRoute(
			shellAttachContext({
				db,
				operationId,
				processRef,
				serverPushBus: bus,
				onSnapshot() {
					bus.publish(
						createContentDeltaPush({
							sessionId: "session_app_server",
							serverMessageId: "server_push_attach_window",
							streamId: "shell:process_shell_live_attach_race:output",
							contentKind: "shell_stdout",
							textDelta: "delta during snapshot\n",
						}),
					);
				},
			}),
			{ sessionId: "session_app_server", operationId },
		);

		expect(response.http_status).toBe(200);
		if (response.body.status !== "ok") {
			throw new Error(`Unexpected attach status ${response.body.status}`);
		}
		await expect(nextServerPush(response.body.stream)).resolves.toMatchObject({
			kind: "content_delta",
			server_message_id: "server_push_attach_window",
			text_delta: "delta during snapshot\n",
		});
		response.body.stream.close();
	});

	it("filters attach-window deltas before shell attach backpressure accounting", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus({
			contentDeltaMaxBufferedChars: 8,
			serverMessageId: () => "server_push_unrelated_reload",
		});
		const operationId = "operation_shell_live_attach_filtered_backpressure";
		const processRef = "process_shell_live_attach_filtered_backpressure";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_attach_filtered_backpressure",
			operationId,
			processRef,
		});

		const response = await openShellLiveOutputRoute(
			shellAttachContext({
				db,
				operationId,
				processRef,
				serverPushBus: bus,
				onSnapshot() {
					bus.publish(
						createContentDeltaPush({
							sessionId: "session_app_server",
							serverMessageId: "server_push_unrelated_model_delta",
							streamId: "model:turn_other",
							contentKind: "model_text",
							textDelta: "large unrelated model output",
						}),
					);
					bus.publish(
						createContentDeltaPush({
							sessionId: "session_app_server",
							serverMessageId: "server_push_unrelated_shell_delta",
							streamId: "shell:process_other:output",
							contentKind: "shell_stdout",
							textDelta: "large unrelated shell output",
						}),
					);
					bus.publish(
						createContentDeltaPush({
							sessionId: "session_app_server",
							serverMessageId: "server_push_matching_shell_delta",
							streamId:
								"shell:process_shell_live_attach_filtered_backpressure:output",
							contentKind: "shell_stdout",
							textDelta: "ok\n",
						}),
					);
				},
			}),
			{ sessionId: "session_app_server", operationId },
		);

		expect(response.http_status).toBe(200);
		if (response.body.status !== "ok") {
			throw new Error(`Unexpected attach status ${response.body.status}`);
		}
		await expect(nextServerPush(response.body.stream)).resolves.toMatchObject({
			kind: "content_delta",
			server_message_id: "server_push_matching_shell_delta",
			stream_id: response.body.snapshot.stream_id,
			text_delta: "ok\n",
		});
		response.body.stream.close();
	});

	it("forwards reload_required when shell content_delta backpressure drops buffered output", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus({
			contentDeltaMaxBufferedChars: 12,
			now: () => "2026-05-18T02:10:00.000Z",
			serverMessageId: () => "server_push_shell_delta_reload",
		});
		const operationId = "operation_shell_live_attach_backpressure";
		const processRef = "process_shell_live_attach_backpressure";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_attach_backpressure",
			operationId,
			processRef,
		});

		const response = await openShellLiveOutputRoute(
			shellAttachContext({
				db,
				operationId,
				processRef,
				serverPushBus: bus,
			}),
			{ sessionId: "session_app_server", operationId },
		);

		expect(response.http_status).toBe(200);
		if (response.body.status !== "ok") {
			throw new Error(`Unexpected attach status ${response.body.status}`);
		}
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_shell_delta_1",
				streamId: response.body.snapshot.stream_id,
				contentKind: "shell_stdout",
				textDelta: "server ",
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_shell_delta_2",
				streamId: response.body.snapshot.stream_id,
				contentKind: "shell_stdout",
				textDelta: "output tail",
			}),
		);

		await expect(nextServerPush(response.body.stream)).resolves.toMatchObject({
			kind: "server_notice",
			code: "reload_required",
			server_message_id: "server_push_shell_delta_reload",
		});
		response.body.stream.close();
	});

	it("returns unavailable when active shell attach has no ServerPush bus", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_live_attach_no_bus";
		const processRef = "process_shell_live_attach_no_bus";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "live_attach_no_bus",
			operationId,
			processRef,
		});

		await expect(
			openShellLiveOutputRoute(
				shellAttachContext({ db, operationId, processRef }),
				{
					sessionId: "session_app_server",
					operationId,
				},
			),
		).resolves.toMatchObject({
			http_status: 503,
			body: {
				status: "unavailable",
				process_ref: processRef,
				error: { code: "server_push_bus_unavailable" },
			},
		});
	});
});

function shellAttachContext(input: {
	db: Awaited<ReturnType<typeof openTempSessionDb>>;
	operationId: string;
	processRef: string;
	serverPushBus?: AppServerContext["serverPushBus"];
	onSnapshot?: () => void;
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
				input.onSnapshot?.();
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

async function nextServerPush(subscription: {
	next(): Promise<IteratorResult<unknown>>;
}): Promise<unknown> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			subscription.next().then((result) => {
				if (result.done) throw new Error("ServerPush subscription closed.");
				return result.value;
			}),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error("Timed out waiting for ServerPush.")),
					2000,
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}
