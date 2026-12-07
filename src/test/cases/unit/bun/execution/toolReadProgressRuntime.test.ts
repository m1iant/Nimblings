import { admitSteer } from "../../../../support/fixtures/steerRuntime.support";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAINodeExecutionServices, readToolResultFollowups } from "../../../../../execution";
import { type AdapterStreamInput, type ModelStreamEvent, type ModelToolCall } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createGraphWithSnapshot, ensureCaptainActorConversation } from "../../../../../storage";
import { createFileSystemToolHandlers } from "../../../../../tools";
import { renderToolReadProgressWarning } from "../../../../../modelContext";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { at, freshDb, cleanupFlowRuntimeFixtures, teammateDefinition, teammateRegistryFor, assertIntegrity } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";

afterEach(cleanupFlowRuntimeFixtures);

class ReadLoopAdapter extends FakeProviderAdapter {
	readonly requests: AdapterStreamInput["request"][] = [];
	readonly rounds = new Map<string, number>();
	constructor(readonly kind: "nimbling" | "teammate", readonly onGuidance?: (turn: string) => void) { super(); }
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const turn = input.request.provenance!.turn_id!;
		const round = this.rounds.get(turn) ?? 0;
		this.rounds.set(turn, round + 1);
		if (round > 7) throw new Error("Read-loop test adapter exceeded its finite script");
		const parent = Boolean(input.request.provenance?.node_run_id);
		let call: ModelToolCall | undefined;
		if (parent && round === 5 && this.onGuidance) this.onGuidance(turn);
		const spawnRound = this.onGuidance ? 6 : 5;
		if (round < 5 || (parent && this.onGuidance && round === 5)) call = { tool_call_id: `read_${turn}_${round}`, tool_id: "tool:file.read", arguments_json: { path: "repeat.txt" } };
		else if (parent && round === spawnRound) call = { tool_call_id: `spawn_${turn}`, tool_id: "tool:agent.spawn", arguments_json: {
			prompt: "Read the shared file and answer.",
			target: this.kind === "teammate" ? { kind: "teammate", teammate_id: "reader" } : { kind: "new" },
		} };
		else if (parent) call = { tool_call_id: `complete_${turn}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "Finished." } };
		if (call) {
			yield { kind: "tool_call_completed", tool_call: call };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
		} else {
			yield { kind: "text_delta", text: "Finished child task." };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		}
	}
}

describe("read-progress warning in normalized AINode and child execution", () => {
	it.each(["nimbling", "teammate", "guided"] as const)("uses only current-task results for %s child and its AINode parent", async kind => {
		const db = await freshDb(`read_progress_${kind}`);
		await writeFile(join(db.session.project_root, "repeat.txt"), "unchanged shared file");
		ensureCaptainActorConversation(db, { actor_id: "captain", conversation_id: "captain_conversation", title: "Captain", created_at: at(0) });
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: kind === "teammate" ? [{ teammateId: "parent-reader" }, { teammateId: "reader" }] : [] } })
			.start("start").aiNode("work", { initial_prompt: "Read then delegate.", context_mode: "fresh",
				...(kind === "teammate" ? { teammate_ref: { teammateId: "parent-reader" } } : {}) })
			.end("end").edge("a", "start", "work").edge("b", "work", "end").build();
		createGraphWithSnapshot(db, { graph_id: "g", graph_snapshot_id: "v", graph_json: graphSnapshotDocument(graph) });
		const adapter = new ReadLoopAdapter(kind === "guided" ? "nimbling" : kind, kind === "guided" ? turn => { admitSteer(db, turn, "new-guidance", "Please check again for this new instruction."); } : undefined);
		const clock = createDeterministicClock({ now: at(100), step_ms: 1 });
		const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource(`read-progress-${kind}`),
			now: kind === "guided" ? () => new Date().toISOString() : () => clock.tick(), adapter, model: { provider_id: adapter.id, model_id: "read-progress" },
			teammateRegistry: teammateRegistryFor(teammateDefinition("reader", "Complete the assigned reading task."), teammateDefinition("parent-reader", "Delegate to the reader.")),
			extraHandlers: createFileSystemToolHandlers({ defaultCwd: db.session.project_root }),
		});
		try {
			const started = await services.flowRunService.startGraphVersionRun({ graphId: "g", graphVersionId: "v", clientCommandId: "start", requestedBy: { actorId: "captain" } });
			const result = await services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			expect(result.result, JSON.stringify({ result: result.result, errors: db.sqlite.prepare("SELECT error_json FROM node_runs WHERE error_json IS NOT NULL").all(), requests: adapter.requests.length })).toMatchObject({ kind: "terminal", status: "succeeded" });
			expect(adapter.rounds.size).toBe(2);
			for (const turnId of adapter.rounds.keys()) {
				const requests = adapter.requests.filter(request => request.provenance?.turn_id === turnId);
				const hints = requests.map(request => request.input.filter(item => item.title === "Runtime read progress warning"));
				expect(hints.slice(0, 5).map(items => items.length)).toEqual([0, 0, 0, 0, 0]);
				expect(hints[5]).toHaveLength(1);
				expect(hints[5]![0]!.role_hint).toBe("user");
				// The reminder is the last input item of that request, outside the cached prefix.
				const fifth = requests[5]!;
				expect(fifth.input.at(-1)?.title).toBe("Runtime read progress warning");
				if (kind === "guided" && requests[0]!.provenance?.node_run_id) {
					expect(hints[6]).toHaveLength(0);
					expect(hints[7]).toHaveLength(0);
				}
				const restored = readToolResultFollowups(db, turnId).map(row => row.snapshot).filter(row => row.toolId === "tool:file.read");
				expect(restored).toHaveLength(kind === "guided" && requests[0]!.provenance?.node_run_id ? 6 : 5);
				expect(renderToolReadProgressWarning(restored)).toHaveLength(1);
			}
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE text_body LIKE '%Runtime observation:%'").get()).toEqual({ n: 0 });
			assertIntegrity(db);
		} finally { await services.agentRuntime.stop(); }
	});
});
