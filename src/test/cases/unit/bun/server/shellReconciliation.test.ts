import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	observeManagedShellProcessLostProcesses,
} from "../../../../../server";
import {
	appendManagedAsyncShellProcessRow,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: managed shell reconciliation", () => {
	it("reconciles active shell process rows missing from the supervisor as lost", async () => {
		const db = await openTempSessionDb();
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "lost_missing",
			operationId: "operation_lost_missing",
			processRef: "process_lost_missing",
			additionalNodeSuffixes: ["lost_present"],
		});
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "lost_present",
			operationId: "operation_lost_present",
			processRef: "process_lost_present",
			ownerSuffix: "lost_missing",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			shellProcessNaturalExitSource: {
				snapshot(processRef) {
					if (processRef === "process_lost_present") {
						return {
							process_ref: processRef,
							command: "java SimpleHttpServer",
							status: "running",
							exit_code: null,
							signal: null,
							stdout: { text: "", bytes: 0, truncated: false },
							stderr: { text: "", bytes: 0, truncated: false },
							duration_ms: 5,
						};
					}
					return undefined;
				},
				listExitedProcesses() {
					return [];
				},
				forgetExitedProcess() {
					throw new Error("unused");
				},
			},
			shellProcessCleanupService: {
				async cleanupManagedProcesses() {
					throw new Error("unused");
				},
				async observeNaturalExitedProcesses() {
					return {
						reason: "natural_exit",
						observations: [],
						skipped: [],
					};
				},
				async observeLostManagedProcesses(input) {
					expect(input.processRefs).toEqual(["process_lost_missing"]);
					return {
						reason: "lost_reconciliation",
						observations: [
							{
								processRef: "process_lost_missing",
								operationId: "operation_lost_missing",
								flowRunId: "flow_run_lost_missing",
								status: "lost",
								latestEventSeq: 44,
							},
						],
						skipped: [],
						latestEventSeq: 44,
					};
				},
			},
		};

		await expect(
			observeManagedShellProcessLostProcesses(context),
		).resolves.toEqual({
			status: "completed",
			session_id: "session_app_server",
			reason: "lost_reconciliation",
			observed_process_refs: ["process_lost_missing"],
			skipped_process_refs: [],
			checked_process_refs: ["process_lost_missing", "process_lost_present"],
			missing_process_refs: ["process_lost_missing"],
			latest_event_seq: 44,
			read_model_hints: [
				{ kind: "session_processes", session_id: "session_app_server" },
				{
					kind: "flow_run_page",
					session_id: "session_app_server",
					flow_run_id: "flow_run_lost_missing",
				},
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "operation_lost_missing",
				},
			],
		});
	});

});
