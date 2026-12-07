import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { postConversationPauseRoute } from "../../../../server";
import { checkCaptainReminders } from "../../../../server/runtime/reminderWatch";
import { getQueuePageRoute } from "../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../server/conversations/queueCommandHandlers";
import { postSessionExecutionControlRoute } from "../../../../server/sessions/sessionExecutionCommands";
import { readCommandQueueStateSync, readSessionExecutionStateSync } from "../../../../storage";
import type { ModelToolCall } from "../../../../model";
import type { TeammateDefinition } from "../../../../config";
import { createGraphFixtureBuilder } from "../../index";
import { waitUntil } from "../../common/wait";
import { teammateDefinition } from "../execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepReply, type KeepRequest } from "./asyncKeepWorld.support";

export function heldQueuePage(world: AsyncKeepWorld, conversationId: string, limit = 100, cursor?: string) {
	const response = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${conversationId}`, limit, cursor });
	if (response.body.status !== "ok") throw new Error(JSON.stringify(response));
	return response.body;
}
export async function heldQueueControl(world: AsyncKeepWorld, conversationId: string, action: "hold" | "release") {
	const queueScope = `conversation:${conversationId}`;
	const response = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action), payload: { queue_scope: queueScope,
			expected_snapshot_event_seq: readCommandQueueStateSync(world.db, queueScope).snapshot_event_seq,
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
	expect(response.body.status).toBe("completed");
}
export async function heldSessionControl(world: AsyncKeepWorld, action: "pause" | "continue") {
	const response = await postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action), payload: { expected_control_sequence: readSessionExecutionStateSync(world.db).control_sequence,
			requested_by: { actor_id: "actor_captain" } },
	});
	expect(response.body.status).toBe("completed");
}

type Source = "shell" | "spawn" | "reminder" | "flow";
export type HeldNoticeScene = {
	world: AsyncKeepWorld; owner: { actorId: string; conversationId: string }; interruptedTurnId: string; marker: string;
};
/** Real source/tool/Interrupt/delivery/dispatcher preparation shared by the behavior-6 product cases. */
export async function withInterruptHeldNotice(options: {
	source?: Source; receiver?: "captain" | "teammate"; reply?: (call: KeepRequest) => KeepReply | undefined;
	extraTeammates?: TeammateDefinition[];
}, run: (scene: HeldNoticeScene) => Promise<void>) {
	const source = options.source ?? "reminder", receiver = options.receiver ?? "teammate";
	if (source === "flow" && receiver !== "captain") throw new Error("Flow notices belong to Captain");
	const marker = `OLD_INTERRUPT_HELD_${source.toUpperCase()}`;
	let actorId = "", launch = true, graph: { graphId: string; graphVersionId: string } | undefined;
	await withAsyncKeepWorld({ tag: `held-idle-${receiver}-${source}`, teammates: [teammateDefinition("reviewer", "Reviewer"), ...options.extraTeammates ?? []], script: call => {
		if (call.actorId === actorId && launch) {
			launch = false;
			const tool: ModelToolCall = source === "reminder"
				? { tool_call_id: "old_reminder", tool_id: "tool:captain.reminder_set", arguments_json: { note: marker, delay_seconds: 60 } }
				: source === "shell"
					? { tool_call_id: "old_shell", tool_id: "tool:shell.exec", arguments_json: { command: `touch started; while [ ! -f release ]; do sleep 0.02; done; printf '${marker}'`, mode: "background" } }
					: source === "spawn"
						? { tool_call_id: "old_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: marker, mode: "background" } }
						: { tool_call_id: "old_flow", tool_id: "tool:graph.run", arguments_json: { graph_id: graph!.graphId, graph_version_id: graph!.graphVersionId, mode: "background" } };
			return { tools: [tool] };
		}
		return options.reply?.(call) ?? (call.request.provenance?.node_run_id
			? { tools: [{ tool_call_id: "complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE_DONE" } }] }
			: { text: "ACK" });
	} }, async world => {
		const owner = receiver === "captain" ? { actorId: "actor_captain", conversationId: "conversation_captain" } : world.teammates.get("reviewer")!;
		actorId = owner.actorId;
		if (source === "flow") graph = await world.saveGraph(createGraphFixtureBuilder().start().aiNode("work", {
			context_mode: "fresh", initial_prompt: marker,
		}).end().edge("in", "start", "work").edge("out", "work", "end").build());
		const caller = world.model.holdRequest(call => call.actorId === actorId && call.turnRequest === 2);
		const child = source === "spawn" || source === "flow" ? world.model.holdRequest(call => call.actorId !== actorId) : undefined;
		try {
			const original = receiver === "captain" ? world.sendCaptain("Start old work and keep working")
				: world.sendTeammate("reviewer", "Start old work and keep working");
			const active = await caller.entered;
			if (source === "shell") await waitUntil(() => existsSync(join(world.db.session.project_root, "started")), "the held-idle shell really starts");
			if (child) await child.entered;
			const interrupted = await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: owner.conversationId }, {
				client_command_id: world.ids.next("interrupt"), payload: { expected_turn_id: active.turnId!,
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			expect(interrupted.body.status).toBe("completed");
			caller.release(); child?.release();
			await original;
			if (source === "shell") writeFileSync(join(world.db.session.project_root, "release"), "go");
			if (source === "reminder") { world.clock.advanceBy(120_000); checkCaptainReminders(world.context); }
			await waitUntil(() => heldQueuePage(world, owner.conversationId).pending_count > 0, "the actual old result is queued after Interrupt");
			await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			expect((await world.turns(owner.conversationId)).map(turn => turn.status)).toEqual(["interrupted"]);
			await run({ world, owner, marker, interruptedTurnId: active.turnId! });
		} finally { caller.release(); child?.release(); }
	});
}
