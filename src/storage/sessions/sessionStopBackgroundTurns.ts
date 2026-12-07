import { firstLineWithin, agentSpawnBackgroundSql } from "../../core";
import { readAgentSpawnChildOutcomeSync } from "../agents/agentSpawnDeliveryFactOwner";
import { AGENT_SPAWN_DELIVERIES, noticeHasCountingDeliverySql } from "../notices/noticeDeliveryOwedSql";
import type { SessionDbHandle } from "../types";

/**
 * What a Session-wide Stop or Kill tells a Conversation about the background Agents it started (agent.spawn, mode background).
 * The action stops every Agent, replies included, so these are told here once and never again as notices
 * (agent-spawn-notice-rule.ts). Two kinds, each limited to the Conversation that started the round:
 *  - `stopped`: a round the action ended; nothing more will come from it;
 *  - `unread`: a round that had ended before the action whose notice was in a Turn the action ended before the model answered it
 *    (the notice would be owed again, so the summary carries what it said).
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

type BackgroundRoundOfAction = {
	kind: "stopped" | "unread";
	agent_spawn_id: string;
	model_tool_call_id: string | null;
	child_turn_id: string;
	child_status: string;
	child_actor_id: string;
	child_actor_kind: string;
	child_teammate_id: string | null;
	task_text: string | null;
};

/** The columns and joins both reads share; `from` supplies the rows of `spawn` and the `action` they belong to. */
const SELECT_ROUND = `
	SELECT spawn.agent_spawn_id,
	       json_extract(call_item.json_body, '$.model_tool_call_id') AS model_tool_call_id,
	       child.turn_id AS child_turn_id, child.status AS child_status,
	       child_actor.actor_id AS child_actor_id, child_actor.actor_kind AS child_actor_kind, child_actor.teammate_id AS child_teammate_id,
	       COALESCE(json_extract(task.json_body, '$.text'), task.text_body) AS task_text`;

const ROUND_JOINS = `
	JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
	JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns caller ON caller.turn_id=call.turn_id AND caller.conversation_id=@conversation_id
	JOIN turns child ON child.turn_id=spawn.child_turn_id
	JOIN actors child_actor ON child_actor.actor_id=child.actor_id
	LEFT JOIN conversation_items task ON task.item_id=child.input_item_id`;

const STOPPED_SQL = `${SELECT_ROUND}
	FROM session_stop_actions action, json_each(action.scope_json, '$.stopped_turns') stopped
	JOIN agent_spawns spawn ON spawn.child_turn_id=json_extract(stopped.value, '$.turn_id') AND ${agentSpawnBackgroundSql("spawn")}
	${ROUND_JOINS}
	WHERE action.stop_action_id=@stop_action_id
	ORDER BY child.created_at, spawn.agent_spawn_id`;

/** A carrier of the notice: the system Item a running Turn was handed, or the input Item of the notice Turn that was queued for it. */
const UNREAD_SQL = `${SELECT_ROUND}
	FROM session_stop_actions action, json_each(action.scope_json, '$.turn_ids') ended
	JOIN turns carrier_turn ON carrier_turn.turn_id=ended.value
	JOIN conversation_items carrier ON carrier.producer_turn_id=carrier_turn.turn_id OR carrier.item_id=carrier_turn.input_item_id
	JOIN agent_spawn_deliveries delivery ON delivery.item_id=carrier.item_id
	JOIN agent_spawns spawn ON spawn.agent_spawn_id=delivery.agent_spawn_id AND ${agentSpawnBackgroundSql("spawn")}
	${ROUND_JOINS}
	WHERE action.stop_action_id=@stop_action_id
	  AND NOT ${noticeHasCountingDeliverySql(AGENT_SPAWN_DELIVERIES, "spawn.agent_spawn_id")}
	  AND NOT EXISTS (SELECT 1 FROM json_each(action.scope_json, '$.turn_ids') ended_child WHERE ended_child.value=child.turn_id)
	GROUP BY spawn.agent_spawn_id
	ORDER BY child.terminal_at, spawn.agent_spawn_id`;

/** The background rounds the action reports to the Conversation, those it ended first, then those whose unread notice it cut off. */
function readBackgroundRoundsOfActionSync(source: Source, stopActionId: string, conversationId: string): BackgroundRoundOfAction[] {
	const params = { stop_action_id: stopActionId, conversation_id: conversationId };
	const stopped = (source.sqlite.prepare(STOPPED_SQL).all(params) as Array<Omit<BackgroundRoundOfAction, "kind">>)
		.map((row) => ({ kind: "stopped" as const, ...row }));
	const unread = (source.sqlite.prepare(UNREAD_SQL).all(params) as Array<Omit<BackgroundRoundOfAction, "kind">>)
		.map((row) => ({ kind: "unread" as const, ...row }));
	return [...stopped, ...unread];
}

const MAX_LISTED = 20;
const TASK_CHARS = 300;
const RESULT_CHARS = 2_000;

/** One line naming the round, as its notice would have: who, which spawn, which of the reader's own tool calls, what task. */
function roundLine(round: BackgroundRoundOfAction): string {
	const label = round.child_actor_kind === "teammate" && round.child_teammate_id ? `Teammate ${round.child_teammate_id}` : round.child_actor_kind === "nimbling" ? "Nimbling" : "Agent";
	const call = round.model_tool_call_id ? `, your tool call ${round.model_tool_call_id}` : "";
	const task = round.task_text ? firstLineWithin(round.task_text, TASK_CHARS) : "(no task text stored)";
	return `- ${label} (agent.spawn ${round.agent_spawn_id}${call}): ${task}`;
}

/**
 * The lines of the summary about the Conversation's background rounds; empty when there are none. A list is cut at 20 rounds
 * and says how many more there were. A round whose notice was cut off is told with how it ended and, when it has one, its answer,
 * cut to 2,000 characters and counted against `budget` (the summary's one total for text it carries, shared by all the actions it reports); once the total is used up the result is replaced by a line that says it was left out and where to read it.
 */
export function describeBackgroundRoundsOfAction(source: Source, stopActionId: string, conversationId: string, budget: { remaining: number }): string[] {
	const rounds = readBackgroundRoundsOfActionSync(source, stopActionId, conversationId);
	const lines: string[] = [];
	const stopped = rounds.filter((round) => round.kind === "stopped");
	if (stopped.length > 0) {
		lines.push("Background agents you started that this ended (nothing more will come from them, and no notice for them will follow):");
		for (const round of stopped.slice(0, MAX_LISTED)) lines.push(roundLine(round));
		if (stopped.length > MAX_LISTED) lines.push(`- and ${stopped.length - MAX_LISTED} more.`);
	}
	const unread = rounds.filter((round) => round.kind === "unread");
	if (unread.length > 0) {
		lines.push("Background agents you started whose result you had not finished reading when this ended your Turn (the result will not be sent again; it follows):");
		for (const round of unread.slice(0, MAX_LISTED)) {
			lines.push(roundLine(round), `  It ${round.child_status === "completed" ? "finished its task" : `ended as ${round.child_status}`}.`);
			const outcome = readAgentSpawnChildOutcomeSync(source, round.child_turn_id);
			const detail = outcome.text ?? (outcome.error ? `${outcome.error.code}: ${outcome.error.message}` : undefined);
			if (detail === undefined) continue;
			if (budget.remaining <= 0) {
				// Never dropped silently: no notice will follow, so say where the full result can be read.
				lines.push(`  ${outcome.text !== undefined ? "Result" : "Error"} left out, the summary reached its size limit (${detail.length} characters). It is stored: read Turn ${round.child_turn_id} of Agent ${round.child_actor_id} (agent.spawn ${round.agent_spawn_id}) with introspection.`);
				continue;
			}
			const shown = detail.length > Math.min(RESULT_CHARS, budget.remaining) ? `${detail.slice(0, Math.min(RESULT_CHARS, budget.remaining))}… [cut]` : detail;
			budget.remaining -= shown.length;
			lines.push(`  ${outcome.text !== undefined ? "Result" : "Error"}: ${shown}`);
		}
		if (unread.length > MAX_LISTED) lines.push(`- and ${unread.length - MAX_LISTED} more.`);
	}
	return lines;
}
