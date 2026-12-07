import { expect, it } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	type AdapterStreamInput,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	startTurn,
	submitCommand,
	submitSessionStop,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	teammateDefinition,
	teammateRegistryFor,
	dispatchTeammateSpawn,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

it.each([false, true])(
	"retains only actually started Teammate work after parent Stop: started=%s",
	async (wasStarted) => {
		const db = await openTempSessionDb();
		const clock = createDeterministicClock({
			now: "2026-09-10T00:00:00.000Z",
			step_ms: 1,
		});
		const requests: ModelRequest[] = [];
		class Adapter extends FakeProviderAdapter {
			async *stream(
				input: AdapterStreamInput,
			): AsyncIterable<ModelStreamEvent> {
				requests.push(input.request);
				yield { kind: "text_delta", text: "Finished actual task." };
				yield {
					kind: "completed",
					response: {
						status: "completed",
						assistant_text: "Finished actual task.",
						stop_reason: "stop",
					},
				};
			}
		}
		const adapter = new Adapter();
		const services = createAINodeExecutionServices({
			db,
			adapter,
			model: { provider_id: adapter.id, model_id: "test" },
			ids: createDeterministicIdSource("cancelled-history-review"),
			now: () => clock.tick(),
			teammateRegistry: teammateRegistryFor(
				teammateDefinition("reviewer", "Current Teammate instructions"),
			),
		});
		ensureCaptainActorConversation(db, { created_at: clock.tick() });
		function parent(id: string) {
			submitCommand(db, {
				client_command_id: id,
				command_type: "captain.send_message",
				conversation_id: "conversation_captain",
				input: { text: id },
				server_ids: { command_id: id, input_item_id: `input_${id}` },
				now: clock.tick(),
			});
			applyQueuedCommand(db, id, { turn_id: `turn_${id}` }, clock.tick());
			startTurn(db, `turn_${id}`, clock.tick());
			return `turn_${id}`;
		}
		try {
			const firstParent = parent("first_parent");
			await dispatchTeammateSpawn({
				db,
				services,
				clock: () => clock.tick(),
				modelCallId: "first_spawn",
				prompt: "PRIOR_ASSIGNMENT",
				parentTurnId: firstParent,
			});
			const first = db.sqlite
				.prepare(
					"SELECT spawn.agent_spawn_id, child.turn_id, child.actor_id, child.conversation_id, child.status, child.started_at FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id",
				)
				.get() as {
				agent_spawn_id: string;
				turn_id: string;
				actor_id: string;
				conversation_id: string;
				status: string;
				started_at: string | null;
			};
			expect(first).toMatchObject({ status: "queued", started_at: null });
			expect(requests).toHaveLength(0);
			if (wasStarted)
				await services.agentRuntime.drainParentDependencies(
					firstParent,
				);
			const stopped = submitSessionStop(db, {
				client_command_id: "stop_first_parent",
				kind: "stop", requested_by: {kind:"user"},
				now: clock.tick(),
			});
			expect(stopped.kind).toBe("applied");
			const stoppedChild = db.sqlite
				.prepare("SELECT status, started_at FROM turns WHERE turn_id=?")
				.get(first.turn_id) as { status: string; started_at: string | null };
			expect(stoppedChild.status).toBe(wasStarted ? "completed" : "cancelled");
			expect(stoppedChild.started_at !== null).toBe(wasStarted);
			const secondParent = parent("second_parent");
			await dispatchTeammateSpawn({
				db,
				services,
				clock: () => clock.tick(),
				modelCallId: "second_spawn",
				prompt: "CURRENT_ACTUAL_ASSIGNMENT",
				parentTurnId: secondParent,
			});
			await services.agentRuntime.drainParentDependencies(
				secondParent,
			);
			const second = requests.at(-1);
			expect(requests).toHaveLength(wasStarted ? 2 : 1);
			expect(second?.provenance.actor_id).toBe(first.actor_id);
			expect(second?.provenance.conversation_id).toBe(first.conversation_id);
			expect(second?.provenance.turn_id).not.toBe(first.turn_id);
			const items = second?.input
				.filter((item) => item.layer === "owning_actor_history")
				.map((item) => ({ title: item.title, text: item.text }));
			expect(JSON.stringify(items)).toContain("CURRENT_ACTUAL_ASSIGNMENT");
			if (wasStarted)
				expect(JSON.stringify(items)).toContain("PRIOR_ASSIGNMENT");
			else expect(JSON.stringify(items)).not.toContain("PRIOR_ASSIGNMENT");
		} finally {
			await services.agentRuntime.stop();
		}
	},
);
