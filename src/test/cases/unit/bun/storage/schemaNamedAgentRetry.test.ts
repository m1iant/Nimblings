import { describe, expect, it } from "vitest";

import { spawnAgentChild, startTurn } from "../../../../../storage";
import { settleManagedShellInTx } from "../../../../../storage/operations/executionArtifactFactOwner";
import { completeModelCallInTx } from "../../../../../storage/operations/modelCallWriter";
import {
	addTeammate,
	addTurn,
	openIdleWorld,
	CAPTAIN_HANDLE,
	spawnChild,
	startAsyncShell,
	startTool,
	startUnansweredModelCall,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// S9 step 2: the schema lets a named Agent's interrupted Turn (Captain's, or a Teammate's direct chat Turn) be marked retryable, and
// only that. A Teammate's Turn for a spawn, a Nimbling's Turn and a Graph node's Turn are not. Clock: 2030-01-01.

const CLOCK = "2030-01-01T00:00:00.000Z";

/** The model call that was in flight when the host died is a crashed unknown one; the Turn is interrupted. */
function interruptWithUnknownModel(world: IdleWorld, turnId: string, tag: string): void {
	startUnansweredModelCall(world, turnId, tag);
	world.db.transaction((tx) => completeModelCallInTx(tx, {
		model_call_id: `model_${tag}`, outcome: "unknown", operation_status: "crashed",
		error: { code: "process_loss_unknown", message: "lost", retryable: false }, stop_reason: "unknown", terminal_at: world.tick(),
	}));
	// As startup recovery ends it: the row is fenced directly, since a Turn with an unknown model call is not a settled closure.
	world.db.sqlite.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')").run(world.tick(), turnId);
}

function interruptedChat(world: IdleWorld, handle: TeammateHandle, tag: string): string {
	const turnId = addTurn(world, handle, tag);
	interruptWithUnknownModel(world, turnId, tag);
	return turnId;
}

function markRetryable(world: IdleWorld, turnId: string): void {
	world.db.sqlite.prepare(`
		INSERT INTO events (event_type, occurred_at, operation_id, caused_by_event_seq, subject_kind, subject_id, payload_json)
		VALUES ('turn.interrupted_retryable', ?, NULL, NULL, 'turn', ?, '{}')
	`).run(world.tick(), turnId);
}

const retryableCount = (world: IdleWorld, turnId: string) =>
	(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").get(turnId) as { n: number }).n;

describe("the retryable mark on an interrupted Turn", () => {
	it("is accepted for Captain's Turn and for a Teammate's direct chat Turn", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const captainTurn = interruptedChat(world, CAPTAIN_HANDLE, "captain_chat");
			const chatTurn = interruptedChat(world, ada, "ada_chat");
			markRetryable(world, captainTurn);
			markRetryable(world, chatTurn);
			expect(retryableCount(world, captainTurn)).toBe(1);
			expect(retryableCount(world, chatTurn)).toBe(1);
		} finally { world.db.close(); }
	});

	it("is refused for a Turn that a spawn made, whoever runs it (a Teammate's task, a Nimbling)", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const cara = addTeammate(world, "cara");
			const parentTurn = addTurn(world, cara, "cara_parent");
			const bob = addTeammate(world, "bob");
			const spawnToolId = startTool(world, parentTurn, "spawn_bob", "tool:agent.spawn", { task: "for bob", mode: "background" });
			const toBob = spawnAgentChild(world.db, { agent_spawn_id: spawnToolId, child_actor_id: bob.actorId, input: { task: "for bob" }, child_turn_id: "turn_bob_task", child_input_item_id: "item_bob_task", mode: "background", created_at: world.tick() });
			if (toBob.kind !== "spawned") throw new Error(`spawn rejected: ${toBob.code}`);
			startTurn(world.db, toBob.child_turn_id, world.tick());
			interruptWithUnknownModel(world, toBob.child_turn_id, "bob_task");
			expect(() => markRetryable(world, toBob.child_turn_id)).toThrow(/interrupted Turn of a named Agent/);
			const nimbling = spawnChild(world, cara, parentTurn, "nimbling_task", "background");
			startTurn(world.db, nimbling.childTurnId, world.tick());
			interruptWithUnknownModel(world, nimbling.childTurnId, "nimbling_task");
			expect(() => markRetryable(world, nimbling.childTurnId)).toThrow(/interrupted Turn of a named Agent/);
			expect(retryableCount(world, toBob.child_turn_id) + retryableCount(world, nimbling.childTurnId)).toBe(0);
		} finally { world.db.close(); }
	});

	it("must name the latest unresolved interruption of the Conversation, for a Teammate as for Captain", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const first = interruptedChat(world, ada, "ada_first");
			const second = interruptedChat(world, ada, "ada_second");
			markRetryable(world, second);
			expect(() => markRetryable(world, first)).toThrow(/latest unresolved interruption/);
			expect(retryableCount(world, first)).toBe(0);
		} finally { world.db.close(); }
	});

	it("is not held back by a later interrupted Turn of the Teammate that is not a chat Turn", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const chatTurn = interruptedChat(world, ada, "ada_chat");
			// A task a spawn handed to the same Teammate ran later and was interrupted too; it can never be resumed, so it must not
			// stop the chat Turn's mark.
			const cara = addTeammate(world, "cara");
			const parentTurn = addTurn(world, cara, "cara_parent");
			const spawnToolId = startTool(world, parentTurn, "spawn_ada", "tool:agent.spawn", { task: "for ada", mode: "background" });
			const toAda = spawnAgentChild(world.db, { agent_spawn_id: spawnToolId, child_actor_id: ada.actorId, input: { task: "for ada" }, child_turn_id: "turn_ada_task", child_input_item_id: "item_ada_task", mode: "background", created_at: world.tick() });
			if (toAda.kind !== "spawned") throw new Error(`spawn rejected: ${toAda.code}`);
			startTurn(world.db, toAda.child_turn_id, world.tick());
			interruptWithUnknownModel(world, toAda.child_turn_id, "ada_task");
			markRetryable(world, chatTurn);
			expect(retryableCount(world, chatTurn)).toBe(1);
		} finally { world.db.close(); }
	});
});

// C4: the retryable mark asks that the Turn's own work has a known end. Background work (a background command, a background spawn's
// child Turn) does not belong to the Turn: a Turn ends without waiting for it, so a cut-off Turn is no less resumable for having started it.
describe("the retryable mark on a Turn that started background work", () => {
	/** As startup recovery leaves a command whose process the host lost: crashed, outcome unknown. */
	function loseProcess(world: IdleWorld, processRef: string): void {
		world.db.transaction((tx) => settleManagedShellInTx(tx, {
			process_ref: processRef, outcome: "unknown",
			diagnostics: { code: "process_loss_unknown", message: "lost", retryable: false }, terminal_at: world.tick(),
		}));
	}

	it("is accepted when a background command of the Turn was lost", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_bg_shell");
			const shell = startAsyncShell(world, turnId, "bg_shell", { mode: "background" });
			loseProcess(world, shell.processRef);
			interruptWithUnknownModel(world, turnId, "captain_bg_shell");
			markRetryable(world, turnId);
			expect(retryableCount(world, turnId)).toBe(1);
		} finally { world.db.close(); }
	});

	it("is still refused when a foreground command of the Turn was lost", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_fg_shell");
			const shell = startAsyncShell(world, turnId, "fg_shell", { mode: "foreground" });
			loseProcess(world, shell.processRef);
			interruptWithUnknownModel(world, turnId, "captain_fg_shell");
			expect(() => markRetryable(world, turnId)).toThrow(/settled descendant closure/);
			expect(retryableCount(world, turnId)).toBe(0);
		} finally { world.db.close(); }
	});

	it.each([{ label: "mode left out", mode: null }, { label: "mode foreground", mode: "foreground" }])("is refused when a foreground command (%s) returned but its process was lost", async ({ mode }) => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_fg_unset");
			const shell = startAsyncShell(world, turnId, "fg_unset", { mode });
			loseProcess(world, shell.processRef);
			interruptWithUnknownModel(world, turnId, "captain_fg_unset");
			expect(() => markRetryable(world, turnId)).toThrow(/settled (Shell|descendant) closure/);
			expect(retryableCount(world, turnId)).toBe(0);
		} finally { world.db.close(); }
	});

	it("is accepted when a background spawn's child Turn has not ended", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_bg_spawn");
			const child = spawnChild(world, CAPTAIN_HANDLE, turnId, "bg_child", "background");
			startTurn(world.db, child.childTurnId, world.tick());
			interruptWithUnknownModel(world, turnId, "captain_bg_spawn");
			markRetryable(world, turnId);
			expect(retryableCount(world, turnId)).toBe(1);
		} finally { world.db.close(); }
	});

	it("is accepted when a background spawn's child Turn is interrupted with an unknown model call of its own", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_bg_spawn2");
			const child = spawnChild(world, CAPTAIN_HANDLE, turnId, "bg_child2", "background");
			startTurn(world.db, child.childTurnId, world.tick());
			interruptWithUnknownModel(world, child.childTurnId, "bg_child2");
			interruptWithUnknownModel(world, turnId, "captain_bg_spawn2");
			markRetryable(world, turnId);
			expect(retryableCount(world, turnId)).toBe(1);
		} finally { world.db.close(); }
	});
});
