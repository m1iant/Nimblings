import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createInMemoryServerPushBus,
} from "../../../../../server";
import { createProductHostFlowRunScheduler } from "../../../../../server/runtime/runtimeKick";
import {
	createGraphSnapshot,
	readGraphSnapshotPayload,
	readLatestFlowRunEventSeq,
	markFlowRunRunning,
} from "../../../../../storage";
import { buildLinearDraftGraph, graphSnapshotDocument } from "../../../../support";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
	testGraphIdForVersion,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("product Flow runtime causal publication", () => {
	it("keeps an idle target silent when only an unrelated Graph Event advances", async () => {
		const fixture = await createQueuedFlow("runtime_kick_unrelated");
		const serverPushBus = createInMemoryServerPushBus();
		const subscription = serverPushBus.subscribe({
			sessionId: fixture.db.session.session_id,
		});
		const wakes: string[] = [];
		const context = {
			sessionId: fixture.db.session.session_id,
			db: fixture.db,
			serverPushBus,
		} as AppServerContext;
		const wrapped = createProductHostFlowRunScheduler({
			context,
			baseFlowRuntimeService: {
				async kick(input) {
					await appendUnrelatedGraphEvent(fixture, "unrelated");
					return {
						flowRunId: input.flowRunId,
						result: { kind: "idle" as const, flowRunId: input.flowRunId },
					};
				},
			},
			drainer: {
				wake(flowRunId) {
					if (flowRunId) wakes.push(flowRunId);
				},
			},
		});
		const exactBefore = readLatestFlowRunEventSeq(fixture.db, fixture.flowRunId);

		await wrapped.kick({ flowRunId: fixture.flowRunId });

		expect(readLatestFlowRunEventSeq(fixture.db, fixture.flowRunId)).toBe(
			exactBefore,
		);
		expect(subscription.pendingCount).toBe(0);
		expect(wakes).toEqual([fixture.flowRunId]);
		subscription.close();
	});

	it("publishes only after the exact target Flow boundary advances", async () => {
		const fixture = await createQueuedFlow("runtime_kick_exact");
		const serverPushBus = createInMemoryServerPushBus();
		const subscription = serverPushBus.subscribe({
			sessionId: fixture.db.session.session_id,
		});
		const context = {
			sessionId: fixture.db.session.session_id,
			db: fixture.db,
			serverPushBus,
		} as AppServerContext;
		const wrapped = createProductHostFlowRunScheduler({
			context,
			baseFlowRuntimeService: {
				async kick(input) {
					markFlowRunRunning(fixture.db, input.flowRunId);
					return {
						flowRunId: input.flowRunId,
						result: {
							kind: "made_progress" as const,
							flowRunId: input.flowRunId,
						},
					};
				},
			},
			drainer: { wake() {} },
		});

		await wrapped.kick({ flowRunId: fixture.flowRunId });
		const pushed = await subscription.next();
		if (pushed.done) throw new Error("Expected exact Flow target update.");
		expect(pushed.value).toMatchObject({
			kind: "target_updated",
			latest_event_seq: readLatestFlowRunEventSeq(fixture.db, fixture.flowRunId),
			affected_targets: expect.arrayContaining([
				{
					kind: "flow_run",
					session_id: fixture.db.session.session_id,
					flow_run_id: fixture.flowRunId,
				},
			]),
		});
		subscription.close();
	});
});

async function createQueuedFlow(name: string) {
	const db = await openTempSessionDb();
	const graphSnapshotId = `graph_snapshot_${name}`;
	await persistCompiledGraph(db, graphSnapshotId, buildLinearDraftGraph());
	const services = createCurrentTestFlowServices({
		db,
	});
	const started = await services.flowRunService.startGraphVersionRun({
		graphVersionId: graphSnapshotId,
		clientCommandId: `client_${name}`,
		requestedBy: { actorId: "actor_captain" },
	});
	return {
		db,
		graphSnapshotId,
		graphId: testGraphIdForVersion(graphSnapshotId),
		flowRunId: started.flowRunId,
	};
}

async function appendUnrelatedGraphEvent(
	fixture: Awaited<ReturnType<typeof createQueuedFlow>>,
	suffix: string,
): Promise<void> {
	const payload = await readGraphSnapshotPayload(
		fixture.db,
		fixture.graphSnapshotId,
	);
	if (!payload) throw new Error("Fresh GraphSnapshot payload is missing.");
	createGraphSnapshot(fixture.db, {
		graph_id: fixture.graphId,
		graph_snapshot_id: `${fixture.graphSnapshotId}_${suffix}`,
		graph_json: graphSnapshotDocument(payload),
	});
}
