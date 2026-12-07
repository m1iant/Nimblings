import { failRuntimeException } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	answerInputRequestCommand,
	restartFlowRunCommand,
	resumeFlowRunCommand,
} from "../../../../../server";
import { createFlowRunAINodeInteractionService } from "../../../../../server/conversations/aiNodeInteractions";
import type {
	KickFlowRunRuntimeInput,
	KickFlowRunRuntimeResult,
} from "../../../../../execution";
import {
	createActorConversation,
	createFlowRun,
	createNodeRun,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { buildLinearDraftGraph, createDeterministicIdSource } from "../../../../support";
import {
	buildInputDraftGraph,
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("normalized durable control wake", () => {
	it("returns queued Continue and replacement Restart coordinates without awaiting runtime", async () => {
		const db = await openTempSessionDb();
		const graphSnapshotId = "graph_snapshot_control_resume";
		await persistCompiledGraph(db, graphSnapshotId, buildLinearDraftGraph());
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("control-resume"),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: graphSnapshotId,
			clientCommandId: "client_control_resume_start",
			requestedBy: { actorId: "actor_captain" },
		});
		await services.executionControlService.pauseFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "client_control_pause",
			requestedBy: { actorId: "actor_captain" },
		});
		const resumeRuntime = wakeContext(db, services);

		const resumed = await withResolutionTimeout(
			resumeFlowRunCommand(resumeRuntime.context, {
				flowRunId: started.flowRunId,
				clientCommandId: "client_control_resume",
				requestedBy: { actorId: "actor_captain" },
			}),
		);
		expect(resumed).toMatchObject({
			status: "completed",
			result_ref: { kind: "flow_run", flow_run_id: started.flowRunId },
			read_model_hint: {
				kind: "flow_run_page",
				flow_run_id: started.flowRunId,
			},
		});
		expect(readFlowRunStatus(db, started.flowRunId)).toBe("queued");
		expect(resumeRuntime.wakes).toEqual([started.flowRunId]);
		expect(resumeRuntime.kicks).toEqual([]);

		const recovery = await createFailedFlow("control_restart");
		const restartRuntime = wakeContext(recovery.db, recovery.services);
		const restarted = await withResolutionTimeout(
			restartFlowRunCommand(restartRuntime.context, {
				flowRunId: recovery.flowRunId,
				clientCommandId: "client_control_restart",
				requestedBy: { actorId: "actor_captain" },
			}),
		);
		if (
			restarted.status !== "completed" ||
			restarted.result_ref?.kind !== "flow_run"
		) {
			throw new Error("Expected completed Restart FlowRun result.");
		}
		const replacementId = restarted.result_ref.flow_run_id;
		expect(replacementId).not.toBe(recovery.flowRunId);
		expect(readFlowRunStatus(recovery.db, replacementId)).toBe("queued");
		expect(restartRuntime.wakes).toEqual([replacementId]);
		expect(restartRuntime.kicks).toEqual([]);
	});

	it("answers a production InputRequest and wakes its exact Flow", async () => {
		const db = await openTempSessionDb();
		const graphSnapshotId = "graph_snapshot_control_input";
		await persistCompiledGraph(db, graphSnapshotId, buildInputDraftGraph());
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("control-input"),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: graphSnapshotId,
			clientCommandId: "client_control_input_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const waiting = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(waiting.result).toMatchObject({
			kind: "blocked",
			reason: "waiting_input",
		});
		const inputRequestId = readPendingInputRequestId(db, started.flowRunId);
		const runtime = wakeContext(db, services);

		const answered = await withResolutionTimeout(
			answerInputRequestCommand(runtime.context, {
				inputRequestId,
				answer: "Use the exact durable Input answer.",
				clientCommandId: "client_control_input_answer",
				requestedBy: { actorId: "actor_captain" },
			}),
		);

		expect(answered).toMatchObject({
			status: "completed",
			result_ref: { kind: "input_request", input_request_id: inputRequestId },
			read_model_hint: {
				kind: "flow_run_page",
				flow_run_id: started.flowRunId,
			},
		});
		expect(runtime.wakes).toEqual([started.flowRunId]);
		expect(runtime.kicks).toEqual([]);
		expect(
			(
				await withResolutionTimeout(
					services.flowRuntimeService.kick({
						flowRunId: started.flowRunId,
					}),
				)
			).result,
		).toMatchObject({ kind: "terminal", status: "succeeded" });
		expect(readFlowRunStatus(db, started.flowRunId)).toBe("succeeded");
	});

	it("returns and wakes exact Flow metadata for AINode message and Continue", async () => {
		const active = await createRunningAINodeFlow("control_ai_node");
		const runtime = wakeContext(active.db, active.services);
		const interaction = createFlowRunAINodeInteractionService(runtime.context);
		// The node Turn is working, so the message would be a Guide; this runtime cannot
		// Guide a Turn, so routing falls back to the queued AINode message.

		const message = await withResolutionTimeout(
			Promise.resolve(
				interaction.submitMessage({
					sessionId: active.db.session.session_id,
					commandId: "command_control_ai_message",
					clientCommandId: "client_control_ai_message",
					nodeRunId: active.nodeRunId,
					messageText: "Check the exact Flow target.",
					requestedBy: { actorId: "actor_captain" },
				}),
			),
		);
		const continued = await withResolutionTimeout(
			Promise.resolve(
				interaction.continueAfterTurn({
					sessionId: active.db.session.session_id,
					commandId: "command_control_ai_continue",
					clientCommandId: "client_control_ai_continue",
					nodeRunId: active.nodeRunId,
					handoffText: "Continue on the exact Flow.",
					requestedBy: { actorId: "actor_captain" },
				}),
			),
		);

		expect(message).toMatchObject({
			status: "accepted",
			command_type: "ai_node.message",
			target_ref: {
				kind: "message",
				conversation_id: `conversation_control_ai_node`,
			},
		});
		expect(continued).toMatchObject({
			status: "accepted",
			command_type: "ai_node.continue",
		});
		expect(continued).toMatchObject({
			target_ref: undefined,
			read_model_hint: undefined,
		});
		expect(runtime.wakes).toEqual([active.flowRunId, active.flowRunId]);
		expect(runtime.kicks).toEqual([]);
	});
});

function wakeContext(
	db: AppServerContext["db"],
	services: Pick<
		ReturnType<typeof createCurrentTestFlowServices>,
		"flowRunService" | "executionControlService"
	>,
): {
	context: AppServerContext;
	wakes: string[];
	kicks: KickFlowRunRuntimeInput[];
} {
	const wakes: string[] = [];
	const kicks: KickFlowRunRuntimeInput[] = [];
	const context = {
		sessionId: db.session.session_id,
		db,
		flowRunService: services.flowRunService,
		executionControlService: services.executionControlService,
		flowRuntimeService: {
			async kick(input: KickFlowRunRuntimeInput): Promise<KickFlowRunRuntimeResult> {
				kicks.push(input);
				return new Promise<KickFlowRunRuntimeResult>(() => {});
			},
		},
		wakeFlowRuntime(flowRunId: string) {
			wakes.push(flowRunId);
		},
	} as AppServerContext;
	return { context, wakes, kicks };
}

async function createFailedFlow(name: string) {
	const db = await openTempSessionDb();
	const graphSnapshotId = `graph_snapshot_${name}`;
	await persistCompiledGraph(db, graphSnapshotId, buildLinearDraftGraph());
	const flowRunId = `flow_${name}`;
	const nodeRunId = `node_${name}`;
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
	});
	markFlowRunRunning(db, flowRunId);
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "ai_complete",
		status: "ready",
	});
	startNodeRun(db, nodeRunId);
	const owner = createActorConversation(db, {
		actor_id: `actor_${name}`,
		actor_kind: "teammate",
		teammate_id: `teammate:${name}`,
		conversation_id: `conversation_${name}`,
	});
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${name}`,
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "Recover this normalized AINode.",
		});
		return createTurnInTx(tx, {
			turn_id: `turn_${name}`,
			conversation_id: owner.conversation_id,
			input_item_id: item.item_id,
			actor_id: owner.actor_id,
			node_run_id: nodeRunId,
			execution_teammate_id: `teammate:${name}`,
		});
	});
	startTurn(db, turn.turn_id);
	failRuntimeException(db, {
		flow_run_id: flowRunId,
		turn_id: turn.turn_id,
		node_run_id: nodeRunId,
		error: { code: "normalized_control_test_failure" },
	});
	const services = createCurrentTestFlowServices({
		db,
		ids: createDeterministicIdSource(name),
	});
	return { db, services, flowRunId: flowRunId, nodeRunId };
}

async function createRunningAINodeFlow(name: string) {
	const db = await openTempSessionDb();
	const graphSnapshotId = `graph_snapshot_${name}`;
	await persistCompiledGraph(db, graphSnapshotId, buildLinearDraftGraph());
	const flowRunId = `flow_${name}`;
	const nodeRunId = `node_${name}`;
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
	});
	markFlowRunRunning(db, flowRunId);
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "ai_complete",
		status: "ready",
	});
	startNodeRun(db, nodeRunId);
	const owner = createActorConversation(db, {
		actor_id: `actor_${name}`,
		actor_kind: "teammate",
		teammate_id: `teammate:${name}`,
		conversation_id: `conversation_${name}`,
	});
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${name}`,
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "Run this normalized AINode.",
		});
		return createTurnInTx(tx, {
			turn_id: `turn_${name}`,
			conversation_id: owner.conversation_id,
			input_item_id: item.item_id,
			actor_id: owner.actor_id,
			node_run_id: nodeRunId,
			execution_teammate_id: `teammate:${name}`,
		});
	});
	startTurn(db, turn.turn_id);
	const services = createCurrentTestFlowServices({
		db,
		ids: createDeterministicIdSource(name),
	});
	return { db, services, flowRunId: flowRunId, nodeRunId };
}

function readFlowRunStatus(db: AppServerContext["db"], flowRunId: string): string {
	const row = db.sqlite
		.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as { status: string } | undefined;
	if (!row) throw new Error(`FlowRun not found: ${flowRunId}`);
	return row.status;
}

function readPendingInputRequestId(
	db: AppServerContext["db"],
	flowRunId: string,
): string {
	const row = db.sqlite
		.prepare(`
			SELECT request.input_request_id FROM input_requests request
			JOIN tool_invocations tool
			  ON tool.tool_invocation_id=request.input_request_id
			JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			WHERE node.flow_run_id=? AND request.status='pending'
		`)
		.get(flowRunId) as { input_request_id: string } | undefined;
	if (!row) throw new Error(`Pending InputRequest not found: ${flowRunId}`);
	return row.input_request_id;
}

async function withResolutionTimeout<T>(promise: Promise<T>): Promise<T> {
	return Promise.race([
		promise,
		Bun.sleep(500).then(() => {
			throw new Error("Durable control handler awaited runtime work.");
		}),
	]);
}
