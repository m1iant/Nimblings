import { requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { describe, expect, it } from "vitest";

import { interruptConversationCommand } from "../../../../../server";
import { AGENT_SPAWN_NOTICE_TEXT } from "../../../../../execution";
import type { ModelToolCall } from "../../../../../model";
import { waitUntil } from "../../../../support/common/wait";
import {
	type AsyncKeepWorld, type KeepRequest, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

// The user interrupts a background round on its own page (Interrupt in that round's conversation). The Agent that started it is told
// so, in the words agreed for this case, not that a host restart cut it off and not to spawn it again: the round cannot be resumed
// and nothing more will come from it. External results: the text of the notice in the requests the caller's model received.

const until = (condition: () => boolean | Promise<boolean>, label: string) => waitUntil(condition, label, { timeoutMs: 15_000 });
const spawn: ModelToolCall = { tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD-JOB", mode: "background" } };
const isChild = (call: KeepRequest) => keepRequestText(call).includes("CHILD-JOB") && call.turnRequest === 1 && !keepRequestText(call).includes("delegate the job");
const USER_TAIL = "Its work may be partly done. Check what it changed before relying on it. Nothing more will come from this spawn. The user stopped it, so whether to run it again is for the user to say.";

function spawnFacts(world: AsyncKeepWorld) {
	return world.db.sqlite.prepare(`SELECT spawn.agent_spawn_id, spawn.child_turn_id, child.actor_id AS child_actor_id, child.conversation_id AS child_conversation_id
		FROM agent_spawns spawn JOIN turns child ON child.turn_id = spawn.child_turn_id`).get() as {
		agent_spawn_id: string; child_turn_id: string; child_actor_id: string; child_conversation_id: string;
	};
}

const expectedUserNotice = (facts: ReturnType<typeof spawnFacts>) => [
	`[Runtime notice, not a user message] Nimbling (actor_id ${facts.child_actor_id}) was interrupted by the user: the agent.spawn ${facts.agent_spawn_id} (your tool call delegate) that you started with mode "background".`,
	"Task: CHILD-JOB",
	USER_TAIL,
].join("\n");

/** Runs one case: the caller (Captain or Teammate `alpha`) spawns a background Nimbling; the user interrupts the Nimbling's round. */
async function interruptedByTheUser(caller: "captain" | "teammate", callerWaits: boolean) {
	await withAsyncKeepWorld({
		tag: `bg-interrupt-${caller}-${callerWaits ? "running" : "ended"}`,
		teammates: caller === "teammate" ? [teammateDefinition("alpha", "You work.")] : [],
		script: (call) => {
			if (isChild(call)) return { text: "never answered" };
			if (call.turnRequest === 1 && !keepRequestText(call).includes("[Runtime notice")) return { tools: [spawn] };
			if (callerWaits && call.turnRequest === 2) return { tools: [requestCheckpoint()] };
			return { text: "noted" };
		},
	}, async (world) => {
		const child = world.model.holdRequest(isChild);
		const callerHeld = callerWaits ? world.model.holdRequest((call) => !isChild(call) && call.turnRequest === 2) : undefined;
		if (caller === "captain") void world.sendCaptain("delegate the job");
		else await world.sendTeammate("alpha", "delegate the job");
		await child.entered;
		const callerConversation = caller === "captain" ? "conversation_captain" : world.teammates.get("alpha")!.conversationId;
		if (callerWaits) {
			await callerHeld!.entered;
		} else {
			await until(async () => (await world.turns(callerConversation))[0]?.status === "completed", "the caller's Turn ended");
		}
		const facts = spawnFacts(world);
		const result = await interruptConversationCommand(world.context, {
			conversationId: facts.child_conversation_id, clientCommandId: "user_interrupts_child", requestedBy: { actorId: "actor_captain" }, expectedTurnId: facts.child_turn_id,
		});
		expect(result).toMatchObject({ status: "completed" });
		callerHeld?.release();
		// Wait for the notice about this spawn, whatever it says, then compare its words.
		const header = `[Runtime notice, not a user message] Nimbling (actor_id ${facts.child_actor_id})`;
		await until(() => world.model.requests.some((call) => keepRequestText(call).includes(header)), "the caller told about its round");
		const text = keepRequestText(world.model.requests.find((call) => keepRequestText(call).includes(header))!);
		const notice = text.slice(text.indexOf(header)).split("\n").slice(0, 3).join("\n");
		expect(notice).toBe(expectedUserNotice(facts));
		for (const call of world.model.requests) expect(keepRequestText(call)).not.toContain("was interrupted by a host restart");
		child.release();
		await world.waitForCaptainIdle();
		await world.waitForAgentsIdle();
	});
}

describe("the user interrupts a background round: its caller is told the user did it", () => {
	it("Captain, whose Turn has ended: the notice Turn reads that the user interrupted it", async () => { await interruptedByTheUser("captain", false); });
	it("Captain, whose Turn is still running (held at the provider): the notice comes into that Turn and says the user interrupted it", async () => { await interruptedByTheUser("captain", true); });
	it("a Teammate, whose Turn has ended: its notice Turn reads that the user interrupted it", async () => { await interruptedByTheUser("teammate", false); });
	it("a Teammate, whose Turn is still running (held at the provider): the notice comes into that Turn and says the user interrupted it", async () => { await interruptedByTheUser("teammate", true); });

	it("an interrupted round with no recorded cause is said to be interrupted, without guessing a host restart", () => {
		const text = AGENT_SPAWN_NOTICE_TEXT({ agentSpawnId: "spawn_1", modelToolCallId: "call_1", agentLabel: "Nimbling", actorId: "actor_1", status: "interrupted" });
		expect(text).toBe([
			"[Runtime notice, not a user message] Nimbling (actor_id actor_1) was interrupted: the agent.spawn spawn_1 (your tool call call_1) that you started with mode \"background\".",
			"Its work may be partly done. Check what it changed before relying on it.",
		].join("\n"));
	});
});
