import { describe, expect, it } from "vitest";

import { type AppServerContext, readOperationDetail } from "../../../../../server";
import {
	completeAgentChildRound,
	createActorConversation,
	spawnAgentChild,
	startTurn,
} from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	appendNativeAgentInvocationStarted,
	appendNativeAgentInvocationTerminal,
} from "../../../../support/fixtures/server/agentOperationDetailFixtures.support";

const provenance = {
	actor_id: "actor_captain",
	conversation_id: "conversation_parameters_parent",
	turn_id: "turn_parameters_parent",
};

describe("Operation detail Parameters for agent.spawn", () => {
	it("names a successful spawn's target and keeps its other arguments as written", async () => {
		const db = await openTempSessionDb();
		const context = { sessionId: "session_app_server", projectRoot: db.session.project_root, db } as AppServerContext;
		const id = "tool_invocation_parameters_spawn";
		await appendNativeAgentInvocationStarted(db, {
			tool_invocation_id: id,
			operation_id: id,
			arguments_json: {
				prompt: "Check the note again.",
				target: { kind: "agent", actor_id: "actor_parameters_reviewer" },
				requested_ability_policy: { agents: { spawn: "deny" } },
			},
			occurred_at: "2026-10-29T08:00:01.000Z",
			provenance,
		});
		createActorConversation(db, {
			actor_id: "actor_parameters_reviewer",
			actor_kind: "nimbling",
			parent_actor_id: "actor_captain",
			conversation_id: "conversation_parameters_reviewer",
			title: "Review the note",
			created_at: "2026-10-29T08:00:01.200Z",
		});
		expect(spawnAgentChild(db, {
			agent_spawn_id: id,
			child_actor_id: "actor_parameters_reviewer",
			child_turn_id: "turn_parameters_child",
			child_input_item_id: "item_parameters_child_input",
			input: { kind: "agent.spawn_input", text: "Check the note again." },
			created_at: "2026-10-29T08:00:01.500Z",
		})).toMatchObject({ kind: "spawned" });
		startTurn(db, "turn_parameters_child", "2026-10-29T08:00:01.700Z");
		completeAgentChildRound(db, {
			agent_spawn_id: id,
			child_turn_id: "turn_parameters_child",
			result: { ok: true, summary: "Reviewed." },
			terminal_at: "2026-10-29T08:00:02.000Z",
		});

		const detail = await readOperationDetail(context, id);
		if (detail.status !== "ok") throw new Error("expected detail");
		// Arguments come in their stored (sorted) order.
		expect(detail.parameters).toEqual([
			{ name: "requested_ability_policy", value: { agents: { spawn: "deny" } } },
			{
				name: "target",
				value: "Agent Review the note",
				link: {
					kind: "agent",
					conversation_id: "conversation_parameters_reviewer",
					turn_id: "turn_parameters_child",
					title: "Review the note",
				},
			},
		]);
	});

	it("keeps a failed admission's request readable, with a new Nimbling target and raw values", async () => {
		const db = await openTempSessionDb();
		const context = { sessionId: "session_app_server", projectRoot: db.session.project_root, db } as AppServerContext;
		const id = "tool_invocation_parameters_rejected";
		const started = await appendNativeAgentInvocationStarted(db, {
			tool_invocation_id: id,
			operation_id: id,
			arguments_json: {
				prompt: "Build the site.",
				target: { kind: "new" },
				label: "",
				note: null,
				reason: "null",
				settings: "{\"depth\":2}",
			},
			occurred_at: "2026-10-29T08:10:00.000Z",
			provenance,
		});
		appendNativeAgentInvocationTerminal(db, {
			tool_invocation_id: id,
			operation_id: id,
			event_type: "tools.tool_invocation.failed",
			outcome: "failure",
			result: {
				ok: false,
				summary: "Spawn rejected.",
				error: { code: "agent_spawn_denied", message: "Spawn rejected.", retryable: false },
			},
			occurred_at: "2026-10-29T08:10:01.000Z",
			provenance: started,
		});

		const detail = await readOperationDetail(context, id);
		if (detail.status !== "ok") throw new Error("expected detail");
		// No child exists; the arguments still say what was asked, with their JSON types.
		expect(detail.parameters).toEqual([
			{ name: "label", value: "" },
			{ name: "note", value: null },
			{ name: "reason", value: "null" },
			{ name: "settings", value: "{\"depth\":2}" },
			{ name: "target", value: "new Nimbling" },
		]);
	});
});
