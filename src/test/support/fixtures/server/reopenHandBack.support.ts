import { expect } from "vitest";
import { postCaptainTurnControlRoute } from "../../../../server/runtime/commandHandlers";
import { handleAppServerHttpReadRequest } from "../../../../server/http/readRouter";
import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { recoverSessionKillAtStartup } from "../../../../server/sessions/sessionKillCleanup";
import {
	collectReopenKillResultsSync, collectReopenReminderResultsSync, collectReopenRecoveryResults,
	createNodeRun, createFlowRun, markFlowRunRunning, createSidebarNimbling, prepareSessionRuntimeStartup, readSessionReopenReportsSync,
	recordDueRemindersFiredSync, recoverSessionStartup, sampleSessionReopenReportSync,
	sealSessionReopenReport, startNodeRun, submitCommand,
} from "../../../../storage";
import { teammateDefinition } from "../execution/flowRuntimeFixtures.support";
import {
	addTeammate, addTurn, finishTurn, openIdleWorld, CAPTAIN_HANDLE,
	startAsyncShell, startUnansweredModelCall, startTool, finishTool, type IdleWorld, type TeammateHandle,
} from "../storage/teammateIdleFixture";
import { scheduleReminderInTx } from "../../../../storage/notices/reminderFactOwner";
import { queueCaptainMessage, startRunningFlow } from "../storage/sessionStopFixture";
import { AsyncKeepWorld, type KeepScript } from "./asyncKeepWorld.support";
import { createGraphFixtureBuilder } from "../../index";
import { persistCompiledGraph } from "../../harnesses/flowHarness";

export const HAND_BACK_REOPEN_AT = "2030-01-02T00:00:00.000Z";
export const HAND_BACK_PRIVATE = {
	captain: "CAPTAIN-PRIVATE-HAND-BACK", builder: "BUILDER-PRIVATE-HAND-BACK", observer: "OBSERVER-PRIVATE-HAND-BACK",
};

export function recoverHandBackReport(facts: { db: import("../../../../storage").SessionDbHandle }, at: string) {
	prepareSessionRuntimeStartup(facts.db, at);
	const sample = sampleSessionReopenReportSync(facts.db)!;
	collectReopenKillResultsSync(facts.db, sample, recoverSessionKillAtStartup(facts.db, () => at));
	const recovery = recoverSessionStartup({ db: facts.db, now: () => at, observeReopenReport: true });
	collectReopenRecoveryResults(sample, recovery.reopenReportItems);
	collectReopenReminderResultsSync(facts.db, sample, recordDueRemindersFiredSync(facts.db, at));
	return sealSessionReopenReport(facts.db, sample, at);
}

/** Real writers + the host's report/recovery order. No SQL mutation, listener, OS process or live provider. */
async function openHandBackScene(selection: "mixed" | "captain" | "builder" | "observer" | "nimbling" | "interrupt-captain" | "interrupt-builder", options: { teammateNames?: { builder: string; observer: string }; builderBackground?: boolean; boundFlow?: "builder" | "observer"; script?: KeepScript; reportReminders?: number; beforeReopen?: (facts: IdleWorld, actors: {builder: TeammateHandle; observer: TeammateHandle}) => void } = {}) {
	const facts = await openIdleWorld("2030-01-01T00:00:00.000Z");
	prepareSessionRuntimeStartup(facts.db, facts.tick());
	const builder = addTeammate(facts, "builder"), observer = addTeammate(facts, "observer");
	const reportReminders = options.reportReminders ?? 0;
	if (reportReminders > 0) {
		// These facts all predate reopening. Commit the fixture once while the
		// normal storage writers still check each reminder and its provenance.
		facts.db.transaction(tx => {
			for (let index = 0; index < reportReminders; index++) {
				const owner = addTeammate(facts, `report_reminder_${index}`);
				const turn = addTurn(facts, owner, `REPORT-REMINDER-${index} ` + "🙂".repeat(280));
				const note = `Report reminder ${index}: ` + "m".repeat(160);
				const reminder = startTool(facts, turn, `report_reminder_${index}`, "tool:captain.reminder_set", { note, delay_seconds: 60 });
				const result = scheduleReminderInTx(tx, { reminder_id: reminder, conversation_id: owner.conversationId, turn_id: turn, note, delay_seconds: 60, now: facts.tick() });
				expect(result.kind).toBe("scheduled");
				finishTool(facts, reminder);
				finishTurn(facts, turn, owner.conversationId);
			}
		});
	}
	const nimbling = selection === "nimbling" ? createSidebarNimbling(facts.db, {created_at:facts.tick()}) : undefined;
	if (nimbling) {
		const turn=addTurn(facts,{actorId:nimbling.actor_id,conversationId:nimbling.conversation_id,teammateId:""},"NIMBLING-PRIVATE-HAND-BACK");
		startUnansweredModelCall(facts,turn,"hand_back_nimbling");
	}
	let captainTurn: string | undefined, builderTurn: string | undefined;
	let observerOperation: string | undefined, queuedCommand: string | undefined;
	let interruptReminders: string[] = [];
	if (selection === "interrupt-captain" || selection === "interrupt-builder") {
		const owner = selection === "interrupt-captain" ? CAPTAIN_HANDLE : builder;
		const turn = addTurn(facts, owner, `interrupt_${selection}`);
		interruptReminders = ["old", "later"].map((suffix, index) => {
			const delay = index ? 172800 : 60;
			const reminder = startTool(facts, turn, `hand_back_${suffix}`, "tool:captain.reminder_set", { note: `HAND-BACK-INTERRUPT-${suffix}`, delay_seconds: delay });
			const result = facts.db.transaction(tx => scheduleReminderInTx(tx, { reminder_id: reminder, conversation_id: owner.conversationId,
				turn_id: turn, note: `HAND-BACK-INTERRUPT-${suffix}`, delay_seconds: delay, now: facts.tick() }));
			expect(result.kind).toBe("scheduled");
			finishTool(facts, reminder);
			return reminder;
		});
		expect(submitCommand(facts.db, { command_type: "conversation.interrupt", client_command_id: "old_direct_interrupt",
			conversation_id: owner.conversationId, expected_turn_id: turn, now: facts.tick() }).kind).toBe("accepted");
		recordDueRemindersFiredSync(facts.db, HAND_BACK_REOPEN_AT);
	}
	if (options.builderBackground) {
		const turn = addTurn(facts, builder, "BUILDER-BACKGROUND-BEFORE-RETRY");
		startAsyncShell(facts, turn, "BUILDER-BACKGROUND-BEFORE-RETRY");
		finishTurn(facts, turn, builder.conversationId);
	}
	if (selection === "mixed" || selection === "captain") {
		captainTurn = addTurn(facts, CAPTAIN_HANDLE, HAND_BACK_PRIVATE.captain);
		startUnansweredModelCall(facts, captainTurn, "hand_back_captain");
	}
	if (selection === "mixed" || selection === "builder") {
		builderTurn = addTurn(facts, builder, HAND_BACK_PRIVATE.builder);
		startUnansweredModelCall(facts, builderTurn, "hand_back_builder");
	}
	if (selection === "mixed" || selection === "observer") {
		const turn = addTurn(facts, observer, HAND_BACK_PRIVATE.observer);
		observerOperation = startAsyncShell(facts, turn, HAND_BACK_PRIVATE.observer).toolInvocationId;
		finishTurn(facts, turn, observer.conversationId);
	}
	if (selection === "mixed") {
		queuedCommand = queueCaptainMessage(facts, "hand_back_queued");
		if (options.boundFlow) {
			const teammate = teammateDefinition(options.boundFlow, options.boundFlow);
			const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: teammate.id }] } }).start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "NODE-WORK", teammate_ref: { teammateId: teammate.id } }).end("end")
				.edge("in", "start", "worker").edge("out", "worker", "end").build();
			await persistCompiledGraph(facts.db, "version_handback_bound", draft, { teammateResolver: { resolveTeammateRef: async () => ({ ok: true, ref: { teammateId: teammate.id, definitionHash: teammate.definitionHash, displayName: teammate.name } }) } });
			createFlowRun(facts.db, { flow_run_id: "flow_hand_back", graph_snapshot_id: "version_handback_bound", created_at: facts.tick() });
			markFlowRunRunning(facts.db, "flow_hand_back", facts.tick());
		} else startRunningFlow(facts, "flow_hand_back");
		createNodeRun(facts.db, { node_run_id: "node_hand_back_start", flow_run_id: "flow_hand_back", graph_node_id: "start", status: "ready" });
		startNodeRun(facts.db, "node_hand_back_start", facts.tick());
	}
	options.beforeReopen?.(facts, {builder, observer});
	const reportId = recoverHandBackReport(facts, HAND_BACK_REOPEN_AT);
	const world = await AsyncKeepWorld.open({
		tag: `reopen-hand-back-${selection}`, clock: { now: HAND_BACK_REOPEN_AT, step_ms: 1 },
		teammates: [{ ...teammateDefinition("builder", "Builder"), ...(options.teammateNames ? {name:options.teammateNames.builder} : {}) }, { ...teammateDefinition("observer", "Observer"), ...(options.teammateNames ? {name:options.teammateNames.observer} : {}) },
            ...Array.from({length: options.reportReminders ?? 0}, (_, index) => teammateDefinition(`report_reminder_${index}`, `Report reminder ${index}`))],
		script: options.script ?? (() => ({ text: "Acknowledged without repeating external work." })),
	}, facts.db);
	return { facts, world, builder, observer, nimbling, captainTurn: captainTurn, builderTurn, observerOperation, queuedCommand, reportId, interruptReminders: interruptReminders };
}
export type HandBackScene = Awaited<ReturnType<typeof openHandBackScene>>;

export async function withHandBackScene(selection: Parameters<typeof openHandBackScene>[0], run: (scene: HandBackScene) => Promise<void>, options?: Parameters<typeof openHandBackScene>[1]) {
	const scene = await openHandBackScene(selection, options);
	try { await run(scene); }
	catch (error) {
		try { await scene.world.finish(); }
		catch (cleanupError) { throw new AggregateError([error, cleanupError], "Hand-back case and finalization both failed"); }
		throw error;
	}
	await scene.world.finish();
}

export function handBackReports(scene: HandBackScene) {
	return readSessionReopenReportsSync(scene.world.db, { include_resolved: true });
}
export function previewHandBack(scene: HandBackScene, query?: Record<string, string>) {
	return handleAppServerHttpReadRequest(scene.world.context, {
		method: "GET", path: `/sessions/${scene.world.context.sessionId}/reopen-reports/hand-back-preview`, query,
	});
}
export function postHandBack(scene: HandBackScene, clientId = "hand_back", extra: Record<string, unknown> = {}) {
	return handleAppServerHttpMutationRequest(scene.world.context, {
		method: "POST", path: `/sessions/${scene.world.context.sessionId}/reopen-reports/hand-back`,
		body: JSON.stringify({ client_command_id: clientId, payload: {
			requested_by: { actor_id: CAPTAIN_HANDLE.actorId, conversation_id: CAPTAIN_HANDLE.conversationId }, ...extra,
		} }),
	});
}
export async function settleHandBack(scene: HandBackScene) {
	await scene.world.waitForCaptainIdle();
	await scene.world.waitForAgentsIdle();
}
export function handBackEvents(scene: HandBackScene) {
	return scene.world.db.sqlite.prepare(`SELECT event_seq,event_type,subject_id FROM events
		WHERE event_type IN ('turn.interrupted_retried','flow_run.continued','queue.released') ORDER BY event_seq`).all() as Array<{
		event_seq: number; event_type: string; subject_id: string;
	}>;
}
export async function resumeHandBackControl(scene: HandBackScene, owner: "captain" | "builder") {
	const handle = owner === "captain" ? CAPTAIN_HANDLE : scene.builder;
	const turnId = owner === "captain" ? scene.captainTurn! : scene.builderTurn!;
	const body = { client_command_id: `ordinary_resume_${owner}`, payload: {
		conversation_id: handle.conversationId,
		requested_by: { actor_id: handle.actorId, conversation_id: handle.conversationId },
	} };
	if (owner === "captain") {
		const response = await postCaptainTurnControlRoute(scene.world.context, { sessionId: scene.world.context.sessionId, turnId }, body, "resume");
		expect(response).toMatchObject({ http_status: 200, body: { status: "completed" } });
	} else {
		const response = await handleAppServerHttpMutationRequest(scene.world.context, {
			method: "POST", path: `/sessions/${scene.world.context.sessionId}/agent-turns/${turnId}/resume`, body: JSON.stringify(body),
		});
		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({ status: "completed" });
	}
	await settleHandBack(scene);
}
