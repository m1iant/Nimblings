import { describe, expect, it } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	type AdapterStreamInput,
	type ModelCallPersistenceEvent,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { readModelRequestProgressSync } from "../../../../../storage/operations/modelRequestProgress";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Flow model progress owner boundary", () => {
	it("shows the exact live AINode phase, clears on Stop, rejects late observations and preserves historical cutoff after reopen", async () => {
		let db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"snapshot_progress",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("ai", {
					initial_prompt: "Observe this request",
					context_mode: "fresh",
				})
				.end("end")
				.edge("in", "start", "ai")
				.edge("out", "ai", "end")
				.build(),
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let fact: ModelCallPersistenceEvent | undefined;
		const adapter = new (class extends FakeProviderAdapter {
			override async *stream(
				ignoredInput: AdapterStreamInput,
			): AsyncIterable<ModelStreamEvent> {
				yield {
					kind: "request_progress",
					progress: {
						phase: "awaiting_output",
						evidence: "http_success_headers",
					},
				};
				entered.resolve();
				await release.promise;
				yield { kind: "reasoning_delta", text: "late reasoning after Stop" };
				yield {
					kind: "failed",
					error: { code: "cancelled", message: "Stopped", retryable: false },
				};
			}
		})();
		const services = createAINodeExecutionServices({
			db,
			adapter,
			model: { provider_id: "fake", model_id: "progress" },
			modelCallPersistenceDecorator: (base) => ({
				allocateIds: (input) => base.allocateIds(input),
				writeArtifact: (input) => base.writeArtifact(input),
				async appendEvent(event) {
					await base.appendEvent(event);
					if (event.event_type === "model.model_call.progress") fact = event;
				},
			}),
		});
		const start = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_fixture_snapshot_progress",
			graphVersionId: "snapshot_progress",
			clientCommandId: "start_progress",
			requestedBy: { actorId: "actor_captain" },
		});
		const running = services.drainSchedulerUntilIdle({
			flowRunId: start.flowRunId,
		});
		try {
			await entered.promise;
			if (!fact) throw new Error("Missing progress fact");
			const id = fact.model_call_id;
			expect(fact.provenance).toMatchObject({
				flow_run_id: start.flowRunId,
				graph_node_id: "ai",
			});
			const active = readModelRequestProgressSync(db, id);
			if (!active) throw new Error("Missing active progress");
			expect(active.progress).toEqual({
				phase: "awaiting_output",
				evidence: "http_success_headers",
			});
			const count = db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM events WHERE event_type='model_call.progress'",
				)
				.get();
			const stopped = await services.executionControlService.cancelFlowRun({
				flowRunId: start.flowRunId,
				clientCommandId: "stop_progress",
				requestedBy: { actorId: "actor_captain" },
			});
			expect(stopped.status).toBe("completed");
			expect(readModelRequestProgressSync(db, id)).toBeUndefined();
			release.resolve();
			await running;
			expect(
				db.sqlite
					.prepare(
						"SELECT COUNT(*) AS count FROM events WHERE event_type='model_call.progress'",
					)
					.get(),
			).toEqual(count);
			await services.agentRuntime.stop();
			db = await reopenTempSessionDb(db);
			expect(readModelRequestProgressSync(db, id)).toBeUndefined();
			expect(readModelRequestProgressSync(db, id, active.event_seq)).toEqual(
				active,
			);
		} finally {
			release.resolve();
			await running;
			await services.agentRuntime.stop();
		}
	});
});
