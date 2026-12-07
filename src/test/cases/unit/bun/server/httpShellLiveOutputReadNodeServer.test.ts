import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	appendManagedAsyncShellProcessRow,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP Shell live-output read route", () => {
	it("serves active shell snapshots through the real listener without raw shell row fields", async () => {
		const db = await openTempSessionDb();
		const operationId = "operation_shell_http_output";
		const processRef = "process_shell_http_output";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "shell_http_output",
			operationId,
			processRef,
		});
		let snapshotCalls = 0;
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessSnapshotSource: {
				snapshot(requestedProcessRef) {
					snapshotCalls += 1;
					expect(requestedProcessRef).toBe(processRef);
					return {
						process_ref: processRef,
						command: "java SimpleHttpServer",
						cwd: db.session.project_root,
						status: "running",
						exit_code: null,
						signal: null,
						stdout: {
							text: "server booted\nGET /health 200\n",
							bytes: 29,
							truncated: false,
						},
						stderr: { text: "", bytes: 0, truncated: false },
						duration_ms: 19,
					};
				},
			},
		} satisfies AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/operations/${operationId}/shell-output`,
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					operation_id: operationId,
				},
			});
			expectShellLiveOutputReadRedacted(JSON.stringify(wrongSession.body), db);
			expect(snapshotCalls).toBe(0);

			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/operation_shell_missing/shell-output`,
			);
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					operation_id: "operation_shell_missing",
				},
			});
			expectShellLiveOutputReadRedacted(JSON.stringify(missing.body), db);
			expect(snapshotCalls).toBe(0);

			const snapshot = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/${operationId}/shell-output`,
			);
			expect(snapshotCalls).toBe(1);
			expect(snapshot).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					session_id: "session_app_server",
					operation_id: operationId,
					process_ref: processRef,
					runtime_snapshot_status: "running",
					command: "java SimpleHttpServer",
					cwd_summary: {
						value_kind: "absolute",
						is_absolute: true,
						inside_project: true,
						relative_path: ".",
					},
					stdout: {
						text: "server booted\nGET /health 200\n",
						bytes: 29,
						truncated: false,
					},
					stderr: { text: "", bytes: 0, truncated: false },
					stream_id: "shell:process_shell_http_output:output",
					read_model_hints: [
						{
							kind: "operation_detail",
							session_id: "session_app_server",
							operation_id: operationId,
						},
					],
				},
			});

			expectShellLiveOutputReadRedacted(JSON.stringify(snapshot.body), db);
		} finally {
			await listener.close();
		}
	});
});

function expectShellLiveOutputReadRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		db.session.project_root,
		db.session.db_path,
		"input_json",
		"result_json",
		"readiness_json",
		"async_lifecycle_json",
		"graph_version_shell_http_output",
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}
