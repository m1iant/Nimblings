import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	closeSessionDb,
	openSessionDb,
	type SessionDbHandle,
} from "../../../../../storage";
import { readModelRequestProgressSync } from "../../../../../storage/operations/modelRequestProgress";
import { createGraphFixtureBuilder } from "../../../../support";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { createAINodeExecutionServices } from "../../../../../execution/services";

const handles: SessionDbHandle[] = [];
const roots: string[] = [];

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("optional product model-call persistence decorator", () => {
	it("wraps Flow/AINode persistence after generation fencing and observes product terminal only after the delegate writes it", async () => {
		const db = await openTempDb();
		await persistCompiledGraph(
			db,
			"snapshot_persistence_decorator",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("interactive", {
					initial_prompt: "Prove persistence ordering",
					context_mode: "fresh",
				})
				.end("end")
				.edge("start_interactive", "start", "interactive")
				.edge("interactive_end", "interactive", "end")
				.build(),
		);
		const observations: Array<{ event: string; persisted: boolean }> = [];
		const services = createAINodeExecutionServices({
			db,
			model: { provider_id: "fake", model_id: "decorator" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "decorator_interactive_text",
						match: { contains_text: "Prove persistence ordering" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "complete_decorator",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "Durably observed.",
									},
								},
							},
						],
					},
				],
			}),
			modelCallPersistenceDecorator(base) {
				return {
					allocateIds: (input) => base.allocateIds(input),
					writeArtifact: (input) => base.writeArtifact(input),
					async appendEvent(event) {
						await base.appendEvent(event);
						const row = db.sqlite
							.prepare(
								"SELECT operation_status FROM operations WHERE operation_id=?",
							)
							.get(event.model_call_id) as
							| { operation_status: string }
							| undefined;
						if (event.event_type === "model.model_call.progress") {
							const progress = readModelRequestProgressSync(db, event.model_call_id);
							expect(progress).toBeDefined();
							expect(event.payload).toMatchObject({ progress: progress?.progress });
						}
						observations.push({
							event: event.event_type,
							persisted:
								event.event_type === "model.model_call.started" ||
								event.event_type === "model.model_call.progress"
									? row?.operation_status === "running"
									: row?.operation_status === "finished",
						});
					},
				};
			},
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphId: "graph_fixture_snapshot_persistence_decorator",
			graphVersionId: "snapshot_persistence_decorator",
			clientCommandId: "command_persistence_decorator",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(terminal.terminalStatus).toBe("succeeded");
		expect(observations).toEqual([
			{ event: "model.model_call.started", persisted: true },
			{ event: "model.model_call.progress", persisted: true },
			{ event: "model.model_call.progress", persisted: true },
			{ event: "model.model_call.completed", persisted: true },
		]);
		expect(
			db.sqlite
				.prepare(
					"SELECT operation_status, outcome FROM operations WHERE operation_kind='model'",
				)
				.all(),
		).toEqual([{ operation_status: "finished", outcome: "success" }]);
	});
});

async function openTempDb(): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-flow-decorator-360-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: "session_flow_decorator",
		project_root: root,
		state_dir: join(root, ".nimblings", "sessions"),
	});
	handles.push(opened.db);
	return opened.db;
}
