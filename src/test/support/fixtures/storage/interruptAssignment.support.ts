/** Behavior 8's sender-origin matrix. Every relationship and retry is made by its real storage writer. */
import * as storage from "../../../../storage";
import { interruptSettledTurnForRecovery } from "../../../../storage/conversations/turnWriter";
import { addTeammate, addTurn, finishTurn, startTool, finishTool, startAsyncShell, endShell, CAPTAIN_HANDLE, type TeammateHandle } from "./teammateIdleFixture";
import type { NoticeScene } from "./noticeRuleMatrix";

export const TEAMMATE_ASSIGNMENT_ORIGINS = ["message", "captain-task", "teammate-task", "notice", "resume"] as const;
export type TeammateAssignmentOrigin = typeof TEAMMATE_ASSIGNMENT_ORIGINS[number];

export function teammateAssignment(scene: NoticeScene, mode: "foreground" | "background", origin: TeammateAssignmentOrigin,
	whileTaskRuns?: (turn: string) => void) {
	const { world, owner } = scene, sender = addTeammate(world, "planner");
	const spawn = (parent: string, target: TeammateHandle, tag: string) => {
		const tool = startTool(world, parent, tag, "tool:agent.spawn", { prompt: tag, mode, target: { kind: "teammate", teammate_id: target.teammateId } });
		const result = storage.spawnAgentChild(world.db, { agent_spawn_id: tool, child_actor_id: target.actorId,
			child_turn_id: `turn_${tag}`, child_input_item_id: `item_${tag}`, input: { task: tag }, mode, created_at: world.tick() });
		if (result.kind !== "spawned") throw new Error(JSON.stringify(result));
		storage.startTurn(world.db, result.child_turn_id, world.tick());
		return { turn: result.child_turn_id, finish: () => { finishTurn(world, result.child_turn_id, target.conversationId); finishTool(world, tool); } };
	};
	let parent: string, finishParent: () => void;
	if (origin === "captain-task" || origin === "teammate-task") {
		const ancestor = origin === "captain-task" ? CAPTAIN_HANDLE : addTeammate(world, "delegator");
		const ancestorTurn = addTurn(world, ancestor, "assignment_ancestor");
		const first = spawn(ancestorTurn, sender, "assignment_sender");
		parent = first.turn;
		finishParent = () => { first.finish(); finishTurn(world, ancestorTurn, ancestor.conversationId); };
	} else {
		parent = addTurn(world, sender, "assignment_sender");
		if (origin === "notice") {
			const shell = startAsyncShell(world, parent, "assignment_sender_shell");
			finishTurn(world, parent, sender.conversationId); endShell(world, shell.processRef);
			const delivered = storage.deliverRuntimeNoticeAsInput(world.db, { notice_id: `shell_exit_${shell.toolInvocationId}`,
				conversation_id: sender.conversationId, render: () => "sender's notice", now: world.tick() });
			if (delivered.kind !== "queued") throw new Error(JSON.stringify(delivered));
			const command = storage.readCommandQueueStateSync(world.db, `conversation:${sender.conversationId}`).head_command_id!;
			parent = "assignment_sender_notice";
			const applied = storage.applyQueuedCommand(world.db, command, { turn_id: parent }, world.tick());
			if (applied.status !== "applied") throw new Error(JSON.stringify(applied));
			storage.startTurn(world.db, parent, world.tick());
		} else if (origin === "resume") {
			storage.startModelCall(world.db, { model_call_id: "assignment_unknown", turn_id: parent, provider_id: "fixture", model_id: "deterministic", created_at: world.tick() });
			storage.completeModelCall(world.db, { model_call_id: "assignment_unknown", outcome: "unknown", terminal_at: world.tick() });
			interruptSettledTurnForRecovery(world.db, { turn_id: parent, terminal_at: world.tick() });
			const resumed = storage.submitCommand(world.db, { command_type: "turn.retry_interrupted", client_command_id: "assignment_resume",
				conversation_id: sender.conversationId, turn_id: parent, now: world.tick() });
			if (resumed.kind !== "accepted" || !resumed.command.applied_turn_id) throw new Error(JSON.stringify(resumed));
			parent = resumed.command.applied_turn_id;
			storage.startTurn(world.db, parent, world.tick());
		}
		finishParent = () => finishTurn(world, parent, sender.conversationId);
	}
	const child = spawn(parent, owner, "assignment_recipient");
	whileTaskRuns?.(child.turn);
	child.finish(); finishParent();
	return { task: child.turn, senderTurn: parent, sender };
}
