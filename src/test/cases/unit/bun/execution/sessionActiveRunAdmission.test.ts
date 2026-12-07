import { describe, expect, it } from "vitest";

import {
	buildLinearDraftGraph,
	createDeterministicIdSource,
} from "../../../../support";
import { listActiveFlowRunsSync, listFlowRuns } from "../../../../../storage";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("session FlowRun admission", () => {
	it("allows one queued FlowRun behind the active FlowRun", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_session_admission_a",
			buildLinearDraftGraph(),
		);
		await persistCompiledGraph(
			db,
			"graph_version_session_admission_b",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("session-admission"),
			modelCompletion: () => "Session admission fixture.",
		});

		const first = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_session_admission_a",
			clientCommandId: "client_session_admission_a",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(first.status).toBe("accepted");

		const queued = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_session_admission_b",
			clientCommandId: "client_session_admission_b",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(queued).toMatchObject({
			status: "retry_same",
			flowRunId: "",
		});
		expect(await listActiveFlowRunsSync(db)).toHaveLength(1);

		const repeated = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_session_admission_b",
			clientCommandId: "client_session_admission_b",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(repeated).toMatchObject({
			status: "retry_same",
			commandId: queued.commandId,
			flowRunId: "",
		});

		await expect(
			services.drainSchedulerUntilIdle({ flowRunId: first.flowRunId }),
		).resolves.toMatchObject({ terminalStatus: "succeeded" });
		expect(await listActiveFlowRunsSync(db)).toHaveLength(0);
		expect(await listFlowRuns(db)).toHaveLength(2);

		const afterTerminal = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_session_admission_b",
			clientCommandId: "client_session_admission_b_after_terminal",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(afterTerminal.status).toBe("accepted");
		expect(await listActiveFlowRunsSync(db)).toHaveLength(1);
	});

	it("admits the next GraphVersion after the active FlowRun terminates naturally", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_session_terminal_a",
			buildLinearDraftGraph(),
		);
		await persistCompiledGraph(
			db,
			"graph_version_session_terminal_b",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("session-terminal-admission"),
			modelCompletion: () => "Terminal admission fixture.",
		});

		const first = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_session_terminal_a",
			clientCommandId: "client_session_terminal_a",
			requestedBy: { actorId: "actor_captain" },
		});
		await expect(
			services.drainSchedulerUntilIdle({ flowRunId: first.flowRunId }),
		).resolves.toMatchObject({ terminalStatus: "succeeded" });
		expect(await listActiveFlowRunsSync(db)).toHaveLength(0);

		await expect(
			services.flowRunService.startGraphVersionRun({
				graphVersionId: "graph_version_session_terminal_b",
				clientCommandId: "client_session_terminal_b",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ status: "accepted" });
		expect(await listActiveFlowRunsSync(db)).toHaveLength(1);
	});

	it("queues but does not create a concurrent rerun of the same GraphVersion", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_same_active",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("same-version-active"),
			modelCompletion: () => "Same-version active fixture.",
		});

		const first = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_same_active",
			clientCommandId: "client_same_active_first",
			requestedBy: { actorId: "actor_captain" },
		});
		const queued = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_same_active",
			clientCommandId: "client_same_active_second",
			requestedBy: { actorId: "actor_captain" },
		});

		expect(first.status).toBe("accepted");
		expect(queued).toMatchObject({
			status: "retry_same",
			flowRunId: "",
		});
		expect(await listActiveFlowRunsSync(db)).toHaveLength(1);
		expect(
			(await listFlowRuns(db)).filter(
				(run) => run.graph_version_id === "graph_version_same_active",
			),
		).toHaveLength(1);
	});

	it("creates a distinct later FlowRun for the same GraphVersion and preserves history", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_same_sequential",
			buildLinearDraftGraph(),
		);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("same-version-sequential"),
			modelCompletion: () => "Same-version sequential fixture.",
		});

		const first = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_same_sequential",
			clientCommandId: "client_same_sequential_first",
			requestedBy: { actorId: "actor_captain" },
		});
		await expect(
			services.drainSchedulerUntilIdle({ flowRunId: first.flowRunId }),
		).resolves.toMatchObject({ terminalStatus: "succeeded" });
		const second = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_same_sequential",
			clientCommandId: "client_same_sequential_second",
			requestedBy: { actorId: "actor_captain" },
		});

		expect(second.status).toBe("accepted");
		expect(second.flowRunId).not.toBe(first.flowRunId);
		expect(
			(await listFlowRuns(db)).filter(
				(run) => run.graph_version_id === "graph_version_same_sequential",
			),
		).toHaveLength(2);
	});
});
