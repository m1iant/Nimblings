import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { expect } from "vitest";
import { readCommandQueueStateSync, submitQueueManagementCommand, type SubmitCommandResult } from "../../../../storage";
import { type QueueManagementRequest } from "../../../../core";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest, type KeepWorldOptions } from "./asyncKeepWorld.support";

// REFACTOR-ASYNC-20261113 / WP22 B. Provider replies and waits only; all owners,
// tasks, inputs and queue effects are created by existing product entry points.
export type NimblingOrigin = "sidebar" | "foreground" | "background";
export type NimblingOwner = { actorId: string; conversationId: string; originTurnId: string | null };
export function sendNimbling(world: AsyncKeepWorld, owner: Pick<NimblingOwner, "conversationId">, text: string, id = world.ids.next("nimbling-message")) {
	return handleAppServerHttpMutationRequest(world.context, { method: "POST",
		path: `/sessions/${world.context.sessionId}/conversations/${owner.conversationId}/agent-messages`,
		body: JSON.stringify({ client_command_id: id, payload: { message: text } }) });
}
export function nimblingCalls(world: AsyncKeepWorld, owner: NimblingOwner) {
	return world.model.requests.filter(call => call.actorId === owner.actorId);
}
export function acceptedNimblingCommand(result: SubmitCommandResult) {
	expect(result.kind, JSON.stringify(result)).toMatch(/^(accepted|idempotent)$/);
	if (result.kind !== "accepted" && result.kind !== "idempotent") throw new Error("Expected an accepted product command");
	return result.command;
}
export function nimblingQueue(world: AsyncKeepWorld, owner: NimblingOwner) {
	return readCommandQueueStateSync(world.db, `conversation:${owner.conversationId}`);
}
export function manageNimblingQueue(world: AsyncKeepWorld, owner: NimblingOwner,
	request: Omit<QueueManagementRequest, "client_command_id" | "queue_scope" | "expected_snapshot_event_seq"> & Partial<QueueManagementRequest>) {
	return submitQueueManagementCommand(world.db, { ...request, queue_scope: `conversation:${owner.conversationId}`,
		expected_snapshot_event_seq: nimblingQueue(world, owner).snapshot_event_seq,
		client_command_id: world.ids.next("nimbling-queue"), now: world.now() } as QueueManagementRequest);
}

export async function withRunningNimbling(tag: string, origin: NimblingOrigin,
	run: (world: AsyncKeepWorld, owner: NimblingOwner, first: KeepRequest, release: () => void) => Promise<void>,
	options: Partial<KeepWorldOptions> = {}) {
	let spawned = false;
	await withAsyncKeepWorld({ ...options, tag, script: call => {
		if (call.actorId === "actor_captain") {
			if (!spawned && origin !== "sidebar") { spawned = true; return { tools: [{ tool_call_id: "nimbling_task", tool_id: "tool:agent.spawn",
				arguments_json: { prompt: "NIMBLING ORIGINAL DELEGATION", mode: origin, target: { kind: "new" } } }] }; }
			return { text: "CAPTAIN RECEIVED RESULT" };
		}
		return options.script?.(call) ?? { text: `NIMBLING ANSWER ${call.turnRequest}` };
	} }, async world => {
		const held = world.model.holdRequest(call => call.actorId !== "actor_captain");
		let parent: ReturnType<AsyncKeepWorld["sendCaptain"]> | undefined;
		try {
			if (origin === "sidebar") {
				const created = await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/nimblings`,
					body: JSON.stringify({ client_command_id: "sidebar-nimbling", payload: {} }) });
				const owner = JSON.parse(created.body) as { status: string; conversation_id: string };
				expect(owner.status).toBe("created");
				await sendNimbling(world, { conversationId: owner.conversation_id }, "NIMBLING ORIGINAL INPUT", "nimbling-original");
			} else parent = world.sendCaptain("DELEGATE TO A NIMBLING", "spawn-nimbling");
			const first = await held.entered;
			const conversationId = first.request.provenance.conversation_id!;
			const task = world.db.sqlite.prepare("SELECT origin.turn_id FROM turns origin JOIN agent_spawns spawn ON spawn.child_turn_id=origin.turn_id WHERE origin.conversation_id=? ORDER BY origin.turn_ordinal LIMIT 1").get(conversationId) as { turn_id: string } | undefined;
			const owner = { actorId: first.actorId!, conversationId, originTurnId: task?.turn_id ?? null };
			expect(world.db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(owner.actorId)).toEqual({ actor_kind: "nimbling" });
			await run(world, owner, first, held.release);
		} finally { world.model.releaseHeldRequests(); await parent; await world.waitForAgentsIdle(); await world.waitForCaptainIdle(); }
	});
}
export async function withIdleNimbling(tag: string, origin: "sidebar" | "background",
	run: (world: AsyncKeepWorld, owner: NimblingOwner) => Promise<void>, options: Partial<KeepWorldOptions> = {}) {
	await withRunningNimbling(tag, origin, async (world, owner, ignoredFirst, release) => {
		release(); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
		await run(world, owner);
	}, options);
}
