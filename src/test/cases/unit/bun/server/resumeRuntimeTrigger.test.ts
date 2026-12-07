import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	recoveryRestartCommand,
	resumeFlowRunCommand,
} from "../../../../../server";
import {
	type ExecutionControlCommandResult,
	type ExecutionControlService,
	type KickFlowRunRuntimeInput,
} from "../../../../../execution";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server resume runtime trigger", () => {
	it("wakes a completed ordinary Continue and its safe idempotent retry", async () => {
		const db = await openTempSessionDb();
		const kickCalls: KickFlowRunRuntimeInput[] = [];
		const results: ExecutionControlCommandResult[] = [
			{
				commandId: "command_resume_completed",
				commandType: "flow_run.resume",
				flowRunId: "flow_run_resume",
				status: "completed",
				targetStatus: "running",
				latestEventSeq: 12,
			},
			{
				commandId: "command_resume_retry",
				commandType: "flow_run.resume",
				flowRunId: "flow_run_resume",
				status: "already_applied",
				targetStatus: "running",
			},
		];
		const context = createResumeTriggerContext(db, {
			kickCalls,
			resumeFlowRun: async () => results.shift() ?? results[0],
		});

		await expect(
			resumeFlowRunCommand(context, {
				flowRunId: "flow_run_resume",
				clientCommandId: "client_resume",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "flow_run.resume",
			result_ref: {
				kind: "flow_run",
				flow_run_id: "flow_run_resume",
			},
		});
		await expect(
			resumeFlowRunCommand(context, {
				flowRunId: "flow_run_resume",
				clientCommandId: "client_resume",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({
			status: "already_applied",
			current_ref: {
				kind: "flow_run",
				flow_run_id: "flow_run_resume",
			},
		});
		expect(kickCalls).toEqual([
			{ flowRunId: "flow_run_resume", reason: "after_resume" },
			{ flowRunId: "flow_run_resume", reason: "after_resume" },
		]);
	});

	it("kicks the distinct replacement FlowRun returned by explicit recovery Restart", async () => {
		const db = await openTempSessionDb();
		const kickCalls: KickFlowRunRuntimeInput[] = [];
		const restartCalls: Parameters<ExecutionControlService["recoveryRestart"]>[0][] =
			[];
		const context = createResumeTriggerContext(db, {
			kickCalls,
			recoveryRestart: async (input) => {
				restartCalls.push(input);
				return {
					commandId: "command_recovery_restart",
					commandType: "recovery.restart",
					flowRunId: "flow_run_restarted",
					status: "completed",
					targetStatus: "running",
					latestEventSeq: 1,
				};
			},
		});

		await expect(
			recoveryRestartCommand(context, {
				flowRunId: "flow_run_recovery_source",
				recoveryId: "recovery_source",
				clientCommandId: "client_restart",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "recovery.restart",
			result_ref: {
				kind: "flow_run",
				flow_run_id: "flow_run_restarted",
			},
		});
		expect(restartCalls).toHaveLength(1);
		expect(kickCalls).toEqual([
			{ flowRunId: "flow_run_restarted", reason: "after_resume" },
		]);
	});
});

function createResumeTriggerContext(
	db: AppServerContext["db"],
	input: {
		kickCalls: KickFlowRunRuntimeInput[];
		resumeFlowRun?: ExecutionControlService["resumeFlowRun"];
		recoveryRestart?: ExecutionControlService["recoveryRestart"];
	},
): AppServerContext {
	const unused = async () => {
		throw new Error("unused");
	};
	return {
		sessionId: db.session.session_id,
		db,
		flowRunService: { startGraphVersionRun: unused },
		flowRuntimeService: {
			async kick(kickInput) {
				input.kickCalls.push(kickInput);
				return {
					flowRunId: kickInput.flowRunId,
					result: { kind: "idle" as const, flowRunId: kickInput.flowRunId },
				};
			},
		},
		executionControlService: {
			restartFlowRun: async () => { throw new Error("unexpected Restart"); },
			interruptConversation: async () => { throw new Error("unexpected conversation interrupt"); },
			pauseFlowRun: unused,
			resumeFlowRun: input.resumeFlowRun ?? unused,
			cancelFlowRun: unused,
			answerInputRequest: unused,
			recoveryRestart: input.recoveryRestart ?? unused,
			recoveryCancel: unused,
		},
	};
}
