import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { observeManagedShellProcessLostProcesses } from "../../../../../server";
import { readShellProcess } from "../../../../../storage";
import {
	appendManagedAsyncShellProcessRow,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server shell lost-process reconciliation policy", () => {
	it("observes natural exits before marking missing active processes lost", async () => {
		const db = await openTempSessionDb();
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "natural_before_lost",
			operationId: "operation_natural_before_lost",
			processRef: "process_natural_before_lost",
			additionalNodeSuffixes: ["missing_after_natural"],
		});
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "missing_after_natural",
			operationId: "operation_missing_after_natural",
			processRef: "process_missing_after_natural",
			ownerSuffix: "natural_before_lost",
		});
		const services = createCurrentTestFlowServices({
			db,
			now: () => "2026-05-23T10:20:00.000Z",
		});
		const forgottenExitedProcessRefs: string[] = [];
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			shellProcessCleanupService: services.shellProcessCleanupService,
			shellProcessNaturalExitSource: {
				listExitedProcesses() {
					return [
						{
							process_ref: "process_natural_before_lost",
							command: "java SimpleHttpServer",
							status: "exited",
							exit_code: 0,
							signal: null,
							stdout: { text: "clean exit\n", bytes: 11, truncated: false },
							stderr: { text: "", bytes: 0, truncated: false },
							duration_ms: 25,
						},
					];
				},
				snapshot(processRef) {
					if (processRef === "process_natural_before_lost") {
						throw new Error("natural exit must not be scanned as lost");
					}
					return undefined;
				},
				forgetExitedProcess(processRef) {
					forgottenExitedProcessRefs.push(processRef);
					return true;
				},
			},
		};

		await expect(
			observeManagedShellProcessLostProcesses(context),
		).resolves.toMatchObject({
			status: "completed",
			reason: "lost_reconciliation",
			observed_process_refs: [
				"process_natural_before_lost",
				"process_missing_after_natural",
			],
			skipped_process_refs: [],
			checked_process_refs: ["process_missing_after_natural"],
			missing_process_refs: ["process_missing_after_natural"],
			read_model_hints: expect.arrayContaining([
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "process_natural_before_lost",
				},
				{
					kind: "operation_detail",
					session_id: "session_app_server",
					operation_id: "process_missing_after_natural",
				},
			]),
		});
		expect(forgottenExitedProcessRefs).toEqual(["process_natural_before_lost"]);
		await expect(
			readShellProcess(db, "process_natural_before_lost"),
		).resolves.toMatchObject({
			operation: { operation_status: "finished", outcome: "success" },
			terminal: { kind: "exit", exit_code: 0, timed_out: false },
		});
		await expect(
			readShellProcess(db, "process_missing_after_natural"),
		).resolves.toMatchObject({
			operation: { operation_status: "crashed", outcome: "unknown" },
			terminal: { kind: "unknown" },
			diagnostics_json: {
				observation_kind: "lost",
				error: {
					code: "shell_process_lost",
					retryable: false,
				},
			},
		});
	});
});
