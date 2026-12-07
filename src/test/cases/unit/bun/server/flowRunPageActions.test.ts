import { failRuntimeException } from "../../../../../storage";
import { readFlowRunPageWithSummaryParity as readFlowRunPage } from "../../../../support/fixtures/server/flowSummaryParity";
import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { readElementPage } from "../../../../../server";
import {
	createAINodeTurn,
	readSessionExecutionStateSync,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import {
	continueFlowRunFromPauseInTx,
	pauseFlowRunAtSafeBoundaryInTx,
} from "../../../../../storage/sessions/executionDependencyFactOwner";
import {
	buildPromptAINodeDraftGraph,
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server FlowRun page actions", () => {
	it("exposes Pause and Continue then terminal failure without same-Run recovery", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_flow_run_actions";
		const flowRunId = "flow_run_actions";
		const nodeRunId = "node_run_flow_run_actions";
		await createRunningGraphNodeFixture(db, {
			graphVersionId,
			flowRunId: flowRunId,
			nodeRunId,
			graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Check FlowRun actions."),
			createdAt: "2026-05-20T10:00:00.000Z",
		});
		const turn = createAINodeTurn(db, {
			node_run_id: nodeRunId,
			prompt: "Check FlowRun actions.",
			conversation_id: "conversation_flow_run_actions",
			input_item_id: "item_flow_run_actions_prompt",
			turn_id: "turn_flow_run_actions",
			created_at: "2026-05-20T10:00:00.100Z",
		});
		const context = {
			sessionId: "session_app_server",
			db,
		} as AppServerContext;

		const running = await readFlowRunPage(context, flowRunId);
		expect(running?.recovery).toBeUndefined();
		expect(running).toMatchObject({
			status: "ok",
			flow_status: "running",
			actions: [
				{
					action_id: "flow_run.pause",
					label: "Pause",
					kind: "command",
					target_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
				{
					action_id: "flow_run.cancel",
					label: "Stop",
					kind: "command",
					target_ref: {
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: flowRunId,
					},
				},
			],
		});
		const elementPage = await readElementPage(context, `flow-run:${flowRunId}`);
		expect(elementPage).toMatchObject({
			status: "ok",
			page_kind: "flow_run",
			actions: [
				{ action_id: "flow_run.pause" },
				{ action_id: "flow_run.cancel" },
			],
		});

		db.transaction((tx) => {
			expect(
				pauseFlowRunAtSafeBoundaryInTx(
					tx,
					flowRunId,
					"2026-05-20T10:00:01.000Z",
				),
			).toEqual({ status: "paused" });
		});
		const paused = await readFlowRunPage(context, flowRunId);
		expect(paused?.recovery).toBeUndefined();
		expect(paused).toMatchObject({
			status: "ok",
			flow_status: "paused",
			actions: [
				{ action_id: "flow_run.resume", label: "Continue" },
				{ action_id: "flow_run.cancel", label: "Stop" },
			],
		});

		db.transaction((tx) => {
			expect(
				continueFlowRunFromPauseInTx(
					tx,
					flowRunId,
					"2026-05-20T10:00:01.500Z",
				),
			).toBe("running");
		});
		startTurn(db, turn.turn_id, "2026-05-20T10:00:01.750Z");
		failRuntimeException(db, {
			flow_run_id: flowRunId, node_run_id: nodeRunId, turn_id: turn.turn_id,
			error: { code: "model_failure", internal_note: "must not be exposed directly" },
			terminal_at: "2026-05-20T10:00:02.000Z",
		});
		const failed = await readFlowRunPage(context, flowRunId);
		expect(failed?.recovery).toBeUndefined();
		expect(failed).toMatchObject({
			status: "ok", flow_status: "failed",
			actions: [{ action_id: "flow_run.restart" }],
		});
		expect(JSON.stringify(failed)).not.toContain("internal_note");
	});

	it("exposes Restart for an interrupted Flow and explains why it is blocked", async () => {
		const db = await openTempSessionDb();
		const flowRunId = "flow_run_interrupted_restart";
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_interrupted_restart",
			flowRunId: flowRunId,
			nodeRunId: "node_run_interrupted_restart",
			graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Check interrupted restart."),
			createdAt: "2026-05-20T11:00:00.000Z",
		});
		const terminalAt = "2026-05-20T11:00:05.000Z";
		db.sqlite
			.prepare(
				"UPDATE node_runs SET status='interrupted', terminal_at=? WHERE flow_run_id=?",
			)
			.run(terminalAt, flowRunId);
		db.sqlite
			.prepare(
				"UPDATE flow_runs SET status='interrupted', terminal_at=? WHERE flow_run_id=?",
			)
			.run(terminalAt, flowRunId);
		const context = {
			sessionId: "session_app_server",
			db,
		} as AppServerContext;
		const targetRef = {
			kind: "flow_run",
			session_id: "session_app_server",
			flow_run_id: flowRunId,
		};

		const alone = await readFlowRunPage(context, flowRunId);
		expect(alone?.recovery).toBeUndefined();
		expect(alone).toMatchObject({
			status: "ok",
			flow_status: "interrupted",
			actions: [
				{
					action_id: "flow_run.restart",
					label: "Restart",
					kind: "command",
					target_ref: targetRef,
					disabled: false,
				},
			],
		});
		expect(alone?.status === "ok" ? alone.actions[0] : undefined).not.toHaveProperty(
			"blocked_reason",
		);

		// Another active Flow in the Session blocks the restart with a stated reason.
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_other_active",
			flowRunId: "flow_run_other_active",
			nodeRunId: "node_run_other_active",
			graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph("Keep the Session busy."),
			createdAt: "2026-05-20T11:01:00.000Z",
		});
		const blocked = await readFlowRunPage(context, flowRunId);
		expect(blocked).toMatchObject({
			status: "ok",
			actions: [
				{
					action_id: "flow_run.restart",
					label: "Restart",
					kind: "command",
					target_ref: targetRef,
					disabled: true,
					blocked_reason: "Another FlowRun is active",
				},
			],
		});

		// The failed Flow is terminal; the server action selects its new Restart route.
		db.sqlite
			.prepare(
				"UPDATE node_runs SET status='failed', terminal_at=?, error_json=? WHERE flow_run_id=?",
			)
			.run(
				"2026-05-20T11:01:05.000Z",
				JSON.stringify({ code: "fixture_failure", message: "Fixture failure." }),
				"flow_run_other_active",
			);
		db.sqlite
			.prepare("UPDATE flow_runs SET status='failed', terminal_at=? WHERE flow_run_id=?")
			.run("2026-05-20T11:01:05.000Z", "flow_run_other_active");
		const failed = await readFlowRunPage(context, "flow_run_other_active");
		expect(failed).toMatchObject({ status: "ok", flow_status: "failed", actions: [{ action_id: "flow_run.restart" }] });
		// With the Session idle again, the interrupted Flow's Restart is open once more.
		expect(await readFlowRunPage(context, flowRunId)).toMatchObject({
			actions: [{ action_id: "flow_run.restart", disabled: false }],
		});

		expect(submitCommand(db, {
			command_type: "session.pause",
			client_command_id: "pause_interrupted_restart",
			expected_control_sequence: readSessionExecutionStateSync(db).control_sequence,
		}).kind).toBe("accepted");
		expect(readSessionExecutionStateSync(db).status).toBe("paused");
		const sessionPaused = await readFlowRunPage(context, flowRunId);
		expect(sessionPaused?.recovery).toBeUndefined();
		expect(sessionPaused?.actions).toMatchObject([{
			action_id: "flow_run.restart",
			disabled: true,
			blocked_reason: "Continue the Session before restarting this run.",
		}]);
	});
});
