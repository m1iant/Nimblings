import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postConversationPauseRoute } from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { readCommandQueueStateSync } from "../../../../../storage";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { waitUntil } from "../../../../support/common/wait";
import type { ModelToolCall } from "../../../../../model";

// WP22 behavior 4: provider replies only are scripted. Teammate's actual dispatcher uses the storage
// application entry; Captain's effective-head selection, deferred drain and wake paths were wired in 197c0261.
describe("direct Teammate Interrupt waits for applied user input before automatic notices", () => {
	it.each([false, true])("an old held reminder does not block a Captain task already queued at Interrupt, preserving Queue Hold=%s", async held => {
		let actorId = "";
		await withAsyncKeepWorld({ tag: "interrupt-held-before-task", teammates: [teammateDefinition("reviewer", "Reviewer")], script: call => {
			if (call.actorId === "actor_captain") return call.turnRequest === 1
				? { tools: [{ tool_call_id: "new_task", tool_id: "tool:agent.spawn", arguments_json: { prompt: "NEW TEAMMATE TASK", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } }] }
				: { text: "CAPTAIN ACK" };
			if (call.index === 0) return { tools: [{ tool_call_id: "reminder", tool_id: "tool:captain.reminder_set", arguments_json: { note: "OLD HELD REMINDER", delay_seconds: 60 } }] };
			return { text: "TEAMMATE ACK" };
		} }, async world => {
			const teammate = world.teammates.get("reviewer")!;
			actorId = teammate.actorId;
			const manage = async (action: "hold" | "release") => {
				const scope = `conversation:${teammate.conversationId}`;
				expect(await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, {
					client_command_id: world.ids.next(action), payload: { queue_scope: scope,
						expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq,
						requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
				})).toMatchObject({ body: { status: "completed" } });
			};
			await world.sendTeammate("reviewer", "Set a reminder");
			await world.waitForAgentsIdle();
			const caller = world.model.holdRequest(call => call.actorId === actorId && call.turnRequest === 1);
			try {
				await world.sendTeammate("reviewer", "Keep working while another task queues");
				const active = await caller.entered;
				world.clock.advanceBy(120_000); checkCaptainReminders(world.context);
				await waitUntil(() => !!world.db.sqlite.prepare("SELECT 1 FROM commands WHERE target_conversation_id=? AND status='queued'").get(teammate.conversationId), "the old reminder queues before the task");
				await world.sendCaptain("Give reviewer a new task");
				expect((await world.turns(teammate.conversationId)).map(turn => turn.status)).toEqual(["completed", "running", "queued"]);
				if (held) await manage("hold");
				expect(await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: teammate.conversationId }, {
					client_command_id: world.ids.next("interrupt"), payload: { expected_turn_id: active.turnId!, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
				})).toMatchObject({ body: { status: "completed" } });
				caller.release();
				await world.waitForAgentsIdle();
				if (held) {
					expect((await world.turns(teammate.conversationId)).map(turn => turn.status)).toEqual(["completed", "interrupted", "queued"]);
					await manage("release");
					await world.waitForAgentsIdle();
				}
				const later = world.model.requests.filter(call => call.actorId === actorId && call.index > active.index);
				expect(later.some(call => call.request.input.some(item => item.text.includes("NEW TEAMMATE TASK")))).toBe(true);
				expect((await world.turns(teammate.conversationId)).every(turn => ["interrupted", "completed"].includes(turn.status))).toBe(true);
				world.assertSound();
			} finally { caller.release(); }
		});
	});
	for (const source of ["shell", "spawn", "reminder"] as const) it(`${source}: queue page stays visible; the next message precedes the result request`, async () => {
		let actorId = "";
		const marker = `INTERRUPT_HELD_${source}_RESULT`;
		await withAsyncKeepWorld({ tag: `interrupt-hold-${source}`, teammates: [teammateDefinition("reviewer", "Reviewer")],
			script: call => {
				if (call.actorId !== actorId) return { text: marker };
				if (call.index !== 0) return { text: "ACK" };
				const launch: ModelToolCall = source === "shell"
					? { tool_call_id: "shell", tool_id: "tool:shell.exec", arguments_json: { command: `touch started; while [ ! -f release ]; do sleep 0.02; done; printf '${marker}'`, mode: "background" } }
					: source === "spawn"
						? { tool_call_id: "spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "report when done", mode: "background" } }
						: { tool_call_id: "reminder", tool_id: "tool:captain.reminder_set", arguments_json: { note: marker, delay_seconds: 60 } };
				return { tools: [launch] };
			},
		}, async world => {
			const teammate = world.teammates.get("reviewer")!;
			actorId = teammate.actorId;
			const caller = world.model.holdRequest(call => call.actorId === actorId && call.turnRequest === 2);
			const child = source === "spawn" ? world.model.holdRequest(call => call.actorId !== actorId && call.actorId !== "actor_captain") : undefined;
			try {
				await world.sendTeammate("reviewer", "Start background work and keep working.");
				const active = await caller.entered;
				if (source === "shell") await waitUntil(() => existsSync(join(world.db.session.project_root, "started")), "the real shell starts");
				if (child) await child.entered;
				expect(await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: teammate.conversationId }, {
					client_command_id: world.ids.next("interrupt"), payload: { expected_turn_id: active.turnId!, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
				})).toMatchObject({ body: { status: "completed" } });
				caller.release(); child?.release();
				if (source === "shell") writeFileSync(join(world.db.session.project_root, "release"), "go");
				if (source === "reminder") {
					world.clock.advanceBy(120_000);
					checkCaptainReminders(world.context);
				}
				await waitUntil(() => !!world.db.sqlite.prepare(`SELECT 1 FROM commands WHERE target_conversation_id=? AND status='queued'`).get(teammate.conversationId), "the source's actual result is queued");
				await world.waitForAgentsIdle();
				expect((await world.turns(teammate.conversationId)).map(turn => turn.status)).toEqual(["interrupted"]);
				expect(world.model.requests.filter(call => call.actorId === actorId)).toHaveLength(2);
				const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${teammate.conversationId}` });
				expect(page.body).toMatchObject({ status: "ok" });
				expect(JSON.stringify(page.body)).toContain(marker);
				await world.sendTeammate("reviewer", "CONTINUE_AFTER_INTERRUPT");
				await world.waitForAgentsIdle();
				const later = world.model.requests.filter(call => call.actorId === actorId && call.index > active.index);
				expect(later[0]!.request.input.some(item => item.text.includes("CONTINUE_AFTER_INTERRUPT"))).toBe(true);
				expect(later.some(call => call.request.input.some(item => item.text.includes(marker)))).toBe(true);
				world.assertSound();
			} finally { caller.release(); child?.release(); }
		});
	});
});
