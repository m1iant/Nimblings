import { describe, expect, it } from "vitest";

import {
	FlowRunStoppedError,
	createInMemoryFlowRunModelCancellationRegistry,
} from "../../../../../execution/flowRuns/flowRunCancellation";

describe("replay Flow model/tool cancellation bridge", () => {
	it("Stop aborts tokens and wakes a parked execution into terminal cancellation", async () => {
		const registry = createInMemoryFlowRunModelCancellationRegistry();
		const scope = {
			flowRunId: "flow-run-stop-parked",
			nodeRunId: "node-run-stop-parked",
			turnId: "turn-stop-parked",
		};
		const model = registry.tokenForAINodeTurn(scope);
		const tool = registry.toolTokenForAINodeTurn(scope);
		registry.requestPause({
			flowRunId: scope.flowRunId,
			pauseEventId: "event_pause_before_stop",
		});
		const parked = registry.checkpointAINodeTurn(scope);
		await Promise.resolve();

		expect(
			registry.cancelFlowRun({
				flowRunId: scope.flowRunId,
				reason: "cancelled",
			}),
		).toBe(2);
		await expect(parked).rejects.toBeInstanceOf(FlowRunStoppedError);
		expect(model).toMatchObject({ aborted: true, reason: "cancelled" });
		expect(tool).toMatchObject({ aborted: true, reason: "cancelled" });
		registry.releaseAINodeTurn(scope);
	});

	it("releases parked execution only for the exact durable Pause generation", async () => {
		const registry = createInMemoryFlowRunModelCancellationRegistry();
		const scope = {
			flowRunId: "flow-run-exact-pause",
			nodeRunId: "node-run-exact-pause",
			turnId: "turn-exact-pause",
		};
		registry.tokenForAINodeTurn(scope);
		registry.toolTokenForAINodeTurn(scope);
		registry.requestPause({
			flowRunId: scope.flowRunId,
			pauseEventId: "event_pause_current",
		});
		let resumed = false;
		const parked = registry.checkpointAINodeTurn(scope).then(() => {
			resumed = true;
		});
		await Promise.resolve();

		expect(registry.pauseQuiescent({ flowRunId: scope.flowRunId })).toBe(true);
		expect(
			registry.continueFlowRun({
				flowRunId: scope.flowRunId,
				pauseEventId: "event_pause_stale",
			}),
		).toBe(false);
		await Promise.resolve();
		expect(resumed).toBe(false);
		expect(
			registry.continueFlowRun({
				flowRunId: scope.flowRunId,
				pauseEventId: "event_pause_current",
			}),
		).toBe(true);
		await parked;
		expect(resumed).toBe(true);
		registry.releaseAINodeTurn(scope);
	});

	it("takes a new Pause generation after Continue while the same execution stays alive", async () => {
		const registry = createInMemoryFlowRunModelCancellationRegistry();
		const scope = { flowRunId: "flow-run-repause", nodeRunId: "node-run-repause", turnId: "turn-repause" };
		registry.tokenForAINodeTurn(scope);
		registry.requestPause({ flowRunId: scope.flowRunId, pauseEventId: "event_pause_first" });
		const firstParked = registry.checkpointAINodeTurn(scope);
		await Promise.resolve();
		expect(registry.continueFlowRun({ flowRunId: scope.flowRunId, pauseEventId: "event_pause_first" })).toBe(true);
		await firstParked;

		registry.requestPause({ flowRunId: scope.flowRunId, pauseEventId: "event_pause_second" });
		expect(registry.pauseRequested({ flowRunId: scope.flowRunId })).toBe(true);
		let resumed = false;
		const secondParked = registry.checkpointAINodeTurn(scope).then(() => { resumed = true; });
		await Promise.resolve();
		expect(registry.pauseQuiescent({ flowRunId: scope.flowRunId })).toBe(true);
		expect(registry.continueFlowRun({ flowRunId: scope.flowRunId, pauseEventId: "event_pause_first" })).toBe(false);
		await Promise.resolve();
		expect(resumed).toBe(false);
		expect(registry.continueFlowRun({ flowRunId: scope.flowRunId, pauseEventId: "event_pause_second" })).toBe(true);
		await secondParked;
		expect(resumed).toBe(true);
		registry.releaseAINodeTurn(scope);
	});

	it("remediation 261 bridges one replay AbortSignal to every active model and tool token", () => {
		const replay = new AbortController();
		const registry = (createInMemoryFlowRunModelCancellationRegistry as unknown as (
			input: { replayCancellationSignal: AbortSignal },
		) => ReturnType<typeof createInMemoryFlowRunModelCancellationRegistry>)({
			replayCancellationSignal: replay.signal,
		});
		const first = {
			flowRunId: "flow-run-261-a",
			nodeRunId: "node-run-261-a",
			turnId: "turn-261-a",
		};
		const second = {
			flowRunId: "flow-run-261-b",
			nodeRunId: "node-run-261-b",
			turnId: "turn-261-b",
		};
		const modelA = registry.tokenForAINodeTurn(first);
		const aiToolA = registry.toolTokenForAINodeTurn(first);
		const nodeToolB = registry.toolTokenForNodeRun(second);

		replay.abort("timeout");

		expect(modelA).toMatchObject({ aborted: true, reason: "shutdown" });
		expect(aiToolA).toMatchObject({ aborted: true, reason: "cancelled" });
		expect(nodeToolB).toMatchObject({ aborted: true, reason: "cancelled" });
		expect(registry.activeCount()).toBe(3);
	});
});
