import { describe, expect, it } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	type AdapterStreamInput,
	type ModelCallPersistence,
	type ModelCallPersistenceEvent,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { readTurnHostedSearchesSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Flow hosted search publication", () => {
	it.each(["complete", "stop"] as const)(
		"keeps exact AINode ancestry and fences late facts after %s",
		async (mode) => {
			let db = await openTempSessionDb();
			await persistCompiledGraph(
				db,
				"snapshot_hosted",
				createGraphFixtureBuilder()
					.start("start")
					.aiNode("research", {
						initial_prompt: "Search for actual sources.",
						context_mode: "fresh",
					})
					.end("end")
					.edge("start_research", "start", "research")
					.edge("research_end", "research", "end")
					.build(),
			);
			const gate = deferred();
			const entered = deferred();
			const adapter = new HeldSearchAdapter(entered.resolve, gate.promise);
			let persistence: ModelCallPersistence | undefined;
			let hostedEvent: ModelCallPersistenceEvent | undefined;
			const services = createAINodeExecutionServices({
				db,
				adapter,
				model: { provider_id: "fake", model_id: "hosted" },
				modelCallPersistenceDecorator(base) {
					persistence = base;
					return {
						allocateIds: (input) => base.allocateIds(input),
						writeArtifact: (input) => base.writeArtifact(input),
						async appendEvent(event) {
							await base.appendEvent(event);
							if (event.event_type === "model.model_call.hosted_activity")
								hostedEvent = event;
						},
					};
				},
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: "graph_fixture_snapshot_hosted",
				graphVersionId: "snapshot_hosted",
				clientCommandId: "command_hosted",
				requestedBy: { actorId: "actor_captain" },
			});
			const running = services.drainSchedulerUntilIdle({
				flowRunId: started.flowRunId,
			});
			try {
				await entered.promise;
				expect(hostedEvent).toBeDefined();
				if (!hostedEvent?.provenance.turn_id || !persistence)
					throw new Error("Missing active hosted search fixture.");
				const currentEvent = hostedEvent;
				const turnId = hostedEvent.provenance.turn_id;
				const current = readTurnHostedSearchesSync(db, [turnId]);
				expect(current).toHaveLength(1);
				expect(current[0]).toMatchObject({
					model_call_id: currentEvent.model_call_id,
					model_status: "running",
				});
				expect(currentEvent.provenance).toMatchObject({
					flow_run_id: started.flowRunId,
					graph_node_id: "research",
				});
				expect(
					db.sqlite
						.prepare("SELECT node_run_id FROM turns WHERE turn_id=?")
						.get(turnId),
				).toEqual({ node_run_id: currentEvent.provenance.node_run_id });
				expect(
					readTurnHostedSearchesSync(db, ["turn_captain", "missing_turn"]),
				).toEqual([]);
				if (mode === "stop") {
					const stopped = await services.executionControlService.cancelFlowRun({
						flowRunId: started.flowRunId,
						clientCommandId: "stop_hosted",
						requestedBy: { actorId: "actor_captain" },
					});
					expect(stopped.status).toBe("completed");
				}
				gate.resolve();
				await running;
				const settled = readTurnHostedSearchesSync(db, [turnId]);
				expect(settled[0]).toMatchObject({
					model_status: "finished",
					model_outcome: mode === "stop" ? "cancelled" : "success",
				});
				await persistence.appendEvent({
					...currentEvent,
					payload: {
						activity: {
							provider_tool_call_id: "ws_flow",
							tool_id: "tool:web.search",
							status: "completed",
							action: { query: "late query" },
						},
					},
				});
				expect(readTurnHostedSearchesSync(db, [turnId])).toEqual(settled);
				expect(
					db.sqlite
						.prepare(
							"SELECT COUNT(*) AS count FROM tool_invocations WHERE tool_id='tool:web.search'",
						)
						.get(),
				).toEqual({ count: 0 });
				await services.agentRuntime.stop();
				db = await reopenTempSessionDb(db);
				expect(readTurnHostedSearchesSync(db, [turnId])).toEqual(settled);
			} finally {
				gate.resolve();
				await running;
				await services.agentRuntime.stop();
			}
		},
	);
});

class HeldSearchAdapter extends FakeProviderAdapter {
	constructor(
		private readonly entered: () => void,
		private readonly release: Promise<void>,
	) {
		super({
			scripts: [
				{
					script_id: "flow_hosted",
					events: [
						{
							kind: "hosted_tool_call",
							tool_call: {
								provider_tool_call_id: "ws_flow",
								tool_id: "tool:web.search",
								status: "completed",
								action: {
									query: "actual Flow query",
									sources: [{ url: "https://example.com/flow" }],
								},
							},
						},
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "finish_search",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: "Search finished." },
							},
						},
					],
				},
			],
		});
	}
	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		for await (const event of super.stream(input)) {
			yield event;
			if (event.kind === "hosted_tool_call") {
				this.entered();
				await this.release;
			}
		}
	}
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
