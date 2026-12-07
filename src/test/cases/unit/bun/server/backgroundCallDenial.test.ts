import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { shellBackgroundDenial } from "../../../../../server/operations/shellNotifyCaller";
import {
	BACKGROUND_NOT_ALLOWED_DURING_FLOW,
	BACKGROUND_NOT_ALLOWED_FOR_NIMBLING,
	BACKGROUND_NOT_ALLOWED_FOR_ORDINARY_AGENT,
	BACKGROUND_NOT_ALLOWED_IN_GRAPH,
	backgroundSpawnDenial,
} from "../../../../../execution";
import type { SessionDbHandle } from "../../../../../storage";
import { createRealShellToolHandlers } from "../../../../../tools";
import type { ToolExecutionContext } from "../../../../../tools";
import { cleanupFlowRuntimeFixtures, freshDb } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";

// A background command or a background spawn is refused when it is called, by
// a graph node, by a Nimbling, and by a Teammate's direct chat while a Flow runs. Captain, and a Teammate chatting with no
// Flow running, are unchanged.

const tempRoots: string[] = [];
afterEach(async () => {
	await cleanupFlowRuntimeFixtures();
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const T = "2026-11-09T00:00:00.000Z";

type Executor = "captain" | "teammate_chat" | "teammate_in_node" | "nimbling" | "ordinary_chat" | "node_default_agent" | "nimbling_under_node_turn";
type FlowState = "none" | "running" | "paused" | "ended";

type Seeded = { turnId: string; surface: ToolExecutionContext["surface"] };

/** Raw rows are enough for the caller lookup; the checks under test read only actors, conversations, turns and flow_runs. */
function seed(db: SessionDbHandle, executor: Executor, flowRun: FlowState): Seeded {
	const sql = db.sqlite;
	sql.exec("PRAGMA foreign_keys=OFF");
	const actor = (id: string, kind: string, parent: string | null, teammate: string | null) =>
		sql.prepare("INSERT OR IGNORE INTO actors(actor_id, actor_kind, parent_actor_id, teammate_id, lifecycle, created_at, updated_at) VALUES (?,?,?,?, 'active', ?, ?)")
			.run(id, kind, parent, teammate, T, T);
	const turn = (id: string, ownerActor: string | null, nodeRun: string | null, parentTurn: string | null) => {
		const conv = `conv_${id}`;
		if (ownerActor) sql.prepare("INSERT INTO conversations(conversation_id, owner_actor_id, title, created_at) VALUES (?,?,?,?)").run(conv, ownerActor, id, T);
		else sql.prepare("INSERT INTO conversations(conversation_id, owner_discriminator, title, created_at) VALUES (?, 'actor_default_ai_node', ?, ?)").run(conv, id, T);
		sql.prepare("INSERT INTO conversation_items(item_id, conversation_id, item_ordinal, item_kind, text_body, created_at) VALUES (?,?,1,'user_input','x',?)").run(`item_${id}`, conv, T);
		sql.prepare(`INSERT INTO turns(turn_id, conversation_id, input_item_id, actor_id, actor_discriminator, node_run_id, parent_turn_id, execution_teammate_id, status, turn_ordinal, created_at, started_at)
			VALUES (?,?,?,?,?,?,?,?, 'running', 1, ?, ?)`)
			.run(id, conv, `item_${id}`, ownerActor, ownerActor ? null : "actor_default_ai_node", nodeRun, parentTurn, ownerActor === "actor_char" ? "reviewer" : null, T, T);
		return id;
	};
	actor("actor_captain", "captain", null, null);
	let seeded: Seeded;
	switch (executor) {
		case "captain":
			seeded = { turnId: turn("turn_captain", "actor_captain", null, null), surface: "captain_agent_tool_call" };
			break;
		case "teammate_chat":
			actor("actor_char", "teammate", null, "reviewer");
			seeded = { turnId: turn("turn_char", "actor_char", null, null), surface: "agent_tool_call" };
			break;
		case "teammate_in_node":
			actor("actor_char", "teammate", null, "reviewer");
			seeded = { turnId: turn("turn_char_node", "actor_char", "node_run_1", null), surface: "ai_node_tool_call" };
			break;
		case "nimbling":
			actor("actor_nimbling", "nimbling", "actor_captain", null);
			seeded = { turnId: turn("turn_nimbling", "actor_nimbling", null, null), surface: "agent_tool_call" };
			break;
		case "ordinary_chat":
			actor("actor_ordinary", "ordinary", "actor_captain", null);
			seeded = { turnId: turn("turn_ordinary", "actor_ordinary", null, null), surface: "agent_tool_call" };
			break;
		case "node_default_agent":
			seeded = { turnId: turn("turn_node_default", null, "node_run_1", null), surface: "ai_node_tool_call" };
			break;
		case "nimbling_under_node_turn": {
			const parent = turn("turn_node_parent", null, "node_run_1", null);
			actor("actor_nimbling", "nimbling", "actor_captain", null);
			seeded = { turnId: turn("turn_nimbling_child", "actor_nimbling", null, parent), surface: "agent_tool_call" };
			break;
		}
	}
	if (flowRun !== "none") {
		const status = { running: "running", paused: "paused", ended: "succeeded" }[flowRun];
		sql.prepare(`INSERT INTO flow_runs(flow_run_id, graph_snapshot_id, status, created_at, started_at, terminal_at)
			VALUES ('flow_1','snapshot_1',?,?,?,?)`).run(status, T, status === "paused" ? null : T, flowRun === "ended" ? T : null);
	}
	sql.exec("PRAGMA foreign_keys=ON");
	return seeded;
}

/** executor x flow state -> which refusal code the caller gets for any background option. */
const EXPECTED: Array<[Executor, FlowState, string | undefined]> = [
	["captain", "none", undefined],
	["captain", "running", undefined],
	["captain", "paused", undefined],
	["captain", "ended", undefined],
	["teammate_chat", "none", undefined],
	["teammate_chat", "ended", undefined],
	["teammate_chat", "running", BACKGROUND_NOT_ALLOWED_DURING_FLOW],
	["teammate_chat", "paused", BACKGROUND_NOT_ALLOWED_DURING_FLOW],
	["teammate_in_node", "running", BACKGROUND_NOT_ALLOWED_IN_GRAPH],
	["teammate_in_node", "paused", BACKGROUND_NOT_ALLOWED_IN_GRAPH],
	["node_default_agent", "running", BACKGROUND_NOT_ALLOWED_IN_GRAPH],
	["node_default_agent", "paused", BACKGROUND_NOT_ALLOWED_IN_GRAPH],
	["nimbling", "none", BACKGROUND_NOT_ALLOWED_FOR_NIMBLING],
	["nimbling", "running", BACKGROUND_NOT_ALLOWED_FOR_NIMBLING],
	["nimbling", "ended", BACKGROUND_NOT_ALLOWED_FOR_NIMBLING],
	["nimbling_under_node_turn", "running", BACKGROUND_NOT_ALLOWED_IN_GRAPH],
];

describe("background calls refused at call time", () => {
	it.each(EXPECTED)("%s with Flow %s: refusal %s for notify spawn and for the shell classifier", async (executor, flowRun, code) => {
		const db = await freshDb(`bg_${executor}_${flowRun}`);
		const { turnId, surface } = seed(db, executor, flowRun);
		const spawn = backgroundSpawnDenial(db, { surface, turnId });
		const shell = shellBackgroundDenial(db, { surface, provenance: { turn_id: turnId } } as ToolExecutionContext);
		expect(spawn?.code).toBe(code);
		expect(shell?.code).toBe(code);
		// handback_seconds hands a foreground command back as a background one: refused for the same callers, in its own words.
		const handback = shellBackgroundDenial(db, { surface, provenance: { turn_id: turnId } } as ToolExecutionContext, "handback");
		expect(handback?.code).toBe(code);
		if (code) expect(handback!.message).toContain("handback_seconds");
		if (code) {
			expect(spawn!.message).toContain('mode "background"');
			expect(shell!.message).toContain("foreground");
		}
	});

	it("a background spawn from a caller that is neither Captain, a Teammate nor a graph node is refused as unavailable; the shell classifier is unchanged", async () => {
		const db = await freshDb("bg_unknown_caller");
		expect(backgroundSpawnDenial(db, { surface: "agent_tool_call" })).toMatchObject({ code: "agent_spawn_notify_unavailable" });
		expect(backgroundSpawnDenial(db, { surface: "agent_tool_call", turnId: "turn_missing" })).toMatchObject({ code: "agent_spawn_notify_unavailable" });
		expect(shellBackgroundDenial(db, { surface: "agent_tool_call", provenance: {} } as ToolExecutionContext)).toBeUndefined();
	});

	// An Agent with no Teammate, chatted with after its Flow: shell is refused with its own code; agent.spawn keeps "unavailable".
	it.each<FlowState>(["none", "running", "paused", "ended"])("ordinary Agent chat with Flow %s: background shell and handback are refused, spawn stays unavailable", async (flowRun) => {
		const db = await freshDb(`bg_ordinary_${flowRun}`);
		const { turnId, surface } = seed(db, "ordinary_chat", flowRun);
		const context = { surface, provenance: { turn_id: turnId } } as ToolExecutionContext;
		for (const what of ["background_command", "handback"] as const) {
			const shell = shellBackgroundDenial(db, context, what);
			expect(shell?.code).toBe(BACKGROUND_NOT_ALLOWED_FOR_ORDINARY_AGENT);
			expect(shell!.message).toContain("foreground");
		}
		expect(backgroundSpawnDenial(db, { surface, turnId })?.code).toBe("agent_spawn_notify_unavailable");
	});

	it.each(["background", "handback"] as const)("ordinary Agent chat: shell.exec with %s starts no process", async (option) => {
		const db = await freshDb(`bg_ordinary_exec_${option}`);
		const { turnId, surface } = seed(db, "ordinary_chat", "ended");
		const dir = mkdtempSync(join(tmpdir(), "nimblings-bg-denial-"));
		tempRoots.push(dir);
		const marker = join(dir, "started");
		const [handler] = createRealShellToolHandlers({ backgroundDenial: (context, what) => shellBackgroundDenial(db, context, what) });
		const context: ToolExecutionContext = { tool_invocation_id: "ti_3", operation_id: "op_3", surface, provenance: { turn_id: turnId } };
		const extra: Record<string, string | number> = option === "background" ? { mode: "background" } : { handback_seconds: 60 };
		const input = handler.validate?.({ command: `touch ${marker}`, ...extra }, context) as Parameters<typeof handler.execute>[0];
		const result = await handler.execute(input, context);
		expect(result).toMatchObject({ ok: false, error: { code: BACKGROUND_NOT_ALLOWED_FOR_ORDINARY_AGENT, retryable: false } });
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(existsSync(marker)).toBe(false);
		expect(countNoticeSources(db)).toBe(0);
	});

	it("the shell node and tool node surfaces are graph nodes even without a Turn", async () => {
		const db = await freshDb("bg_blocks");
		for (const surface of ["shell_node", "tool_node", "ai_node_tool_call"] as const)
			expect(shellBackgroundDenial(db, { surface, provenance: {} } as ToolExecutionContext)?.code).toBe(BACKGROUND_NOT_ALLOWED_IN_GRAPH);
	});

	const OPTIONS: Array<[string, Record<string, unknown>]> = [
		["mode background", { mode: "background" }],
		["handback_seconds", { handback_seconds: 60 }],
	];
	it.each(EXPECTED.filter(([, , code]) => code))("shell.exec %s from %s with Flow %s starts no process", async (executor, flowRun, code) => {
		for (const [label, extra] of OPTIONS) {
			const db = await freshDb(`bg_shell_${executor}_${flowRun}_${label.length}`);
			const { turnId, surface } = seed(db, executor, flowRun);
			const dir = mkdtempSync(join(tmpdir(), "nimblings-bg-denial-"));
			tempRoots.push(dir);
			const marker = join(dir, "started");
			const [handler] = createRealShellToolHandlers({ backgroundDenial: (context, what) => shellBackgroundDenial(db, context, what) });
			const context: ToolExecutionContext = { tool_invocation_id: "ti_1", operation_id: "op_1", surface, provenance: { turn_id: turnId } };
			const input = handler.validate?.({ command: `touch ${marker}`, ...extra }, context) as Parameters<typeof handler.execute>[0];
			const result = await handler.execute(input, context);
			expect(result, label).toMatchObject({ ok: false, error: { code, retryable: false } });
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(existsSync(marker), `${label}: the command must not have run`).toBe(false);
			expect(JSON.stringify(result)).not.toContain("process_");
			expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get() as { n: number }).n).toBe(0);
			expect(countNoticeSources(db)).toBe(0);
		}
	});

	it("a foreground command is never refused by this rule", async () => {
		const db = await freshDb("bg_foreground");
		const { turnId, surface } = seed(db, "nimbling", "running");
		const dir = mkdtempSync(join(tmpdir(), "nimblings-bg-denial-"));
		tempRoots.push(dir);
		const marker = join(dir, "started");
		const [handler] = createRealShellToolHandlers({ backgroundDenial: (context) => shellBackgroundDenial(db, context) });
		const context: ToolExecutionContext = { tool_invocation_id: "ti_2", operation_id: "op_2", surface, provenance: { turn_id: turnId } };
		const input = handler.validate?.({ command: `touch ${marker}` }, context) as Parameters<typeof handler.execute>[0];
		const result = await handler.execute(input, context);
		expect(result).toMatchObject({ ok: true });
		expect(existsSync(marker)).toBe(true);
	});
});
