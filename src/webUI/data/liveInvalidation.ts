import type { QueryKey } from "@tanstack/react-query";

import type { ReadModelHint, ServerPush } from "../../core";
import type { ConversationAgentSummaryDTO, ConversationPageRouteReadDTO, ElementPageRouteReadDTO, OperationDetailReadDTO, OperationDTO } from "../../server";

export function queryKeysForTargetUpdated(
	push: Extract<ServerPush, { kind: "target_updated" }>,
	sessionId: string,
): QueryKey[] {
	const keys = new Map<string, QueryKey>();
	const add = (key: QueryKey) => {
		keys.set(JSON.stringify(key), key);
	};
	for (const hint of push.read_model_hints) {
		if (hint.session_id !== sessionId) continue;
		for (const key of queryKeysForReadModelHint(hint)) add(key);
	}
	if (keys.size === 0) add(["read", sessionId]);
	return [...keys.values()];
}

export function queryKeysForReadModelHint(hint: ReadModelHint): QueryKey[] {
	switch (hint.kind) {
		case "element_tree":
			return [["read", hint.session_id, "tree"]];
		case "session_page":
		case "session_timeline":
			return [["read", hint.session_id, "session"]];
		case "session_list":
			return [["read", "sessions"]];
		case "conversation_page":
		case "conversation_turn":
			return hint.conversation_id
				? [
						["read", hint.session_id, "element"],
						[
							"read",
							hint.session_id,
							"conversation",
							hint.conversation_id,
						],
					]
				: [];
		case "message":
			return hint.conversation_id
				? [
						["read", hint.session_id, "element"],
						[
							"read",
							hint.session_id,
							"conversation",
							hint.conversation_id,
						],
					]
				: [];
		case "graph_preview_page":
			return [
				["read", hint.session_id, "graph-preview", hint.graph_preview_id],
				["read", hint.session_id, "session"],
			];
		case "graph_version_page":
			return [
				["read", hint.session_id, "graph-version", hint.graph_version_id],
			];
		case "flow_run_page":
			return [
				["read", hint.session_id, "flow-run", hint.flow_run_id],
				["read", hint.session_id, "graph-variable"],
			];
		case "flow_run_timeline":
			return [
				["read", hint.session_id, "flow-run", hint.flow_run_id, "timeline"],
			];
		case "operation_detail":
			return [["read", hint.session_id, "operation", hint.operation_id]];
		case "session_processes":
			return [["read", hint.session_id, "processes"]];
		case "teammate_list":
			return [["read", hint.session_id, "teammates"]];
		case "teammate_detail":
			return [["read", hint.session_id, "teammate", hint.teammate_id]];
		case "input_request":
			return hint.flow_run_id
				? [["read", hint.session_id, "flow-run", hint.flow_run_id]]
				: [];
		default:
			return [];
	}
}

export type ReadInvalidation = { queryKey: QueryKey; exact: boolean };

/** Query families state their match behavior explicitly, including paged reads. */
export function liveReadInvalidations(
 push: Extract<ServerPush, { kind: "target_updated" }>,
 sessionId: string,
 operationReads: ReadonlyArray<readonly [QueryKey, OperationDetailReadDTO | undefined]> = [],
 conversationReads: ReadonlyArray<readonly [QueryKey, ConversationPageRouteReadDTO | ElementPageRouteReadDTO | undefined]> = [],
): ReadInvalidation[] {
 if (push.session_id !== sessionId) return [];
 const found = new Map<string, ReadInvalidation>();
 const add = (queryKey: QueryKey, exact: boolean) => {
  const key = JSON.stringify(queryKey);
  const prior = found.get(key);
  found.set(key, { queryKey, exact: prior ? prior.exact && exact : exact });
 };
 for (const key of queryKeysForTargetUpdated(push, sessionId)) {
  const family = key[2];
  const prefix = key.length === 2 ||
   (key.length === 3 && (family === "element" || family === "graph-variable" || family === "processes")) ||
   (key.length === 4 && (family === "conversation" || family === "operation"));
  add(key, !prefix);
  if (family === "flow-run" && key.length === 4) add([...key, "summary"], true);
 }
 for (const hint of push.read_model_hints) {
  if (hint.session_id !== sessionId) continue;
  if (["element_tree", "conversation_page", "conversation_turn", "message"].includes(hint.kind)) {
   // A new or reused execution can change a Teammate's selected conversation.
   add(["read", sessionId, "teammate"], false);
  }
  if (["session_page", "session_timeline", "flow_run_page", "flow_run_timeline", "input_request", "conversation_page", "conversation_turn", "message"].includes(hint.kind)) {
   add(["read", sessionId, "session"], true);
   add(["read", sessionId, "queue"], false);
   add(["read", sessionId, "steers"], false);
  }
  if (hint.kind === "message") add(["read", sessionId, "message", hint.message_id], false);
 }
 for (const ref of [...push.affected_targets, ...(push.affected_refs ?? [])]) {
  if (ref.session_id !== sessionId) continue;
  if (ref.kind === "command") add(["read", sessionId, "command", ref.command_id], false);
  if (ref.kind === "message") add(["read", sessionId, "message", ref.message_id], false);
 }
 for (const key of affectedCurrentAgentDetails(push, sessionId, operationReads)) add(key, true);
 // Admission can finish after the first Captain transcript read. Resolve the
 // command's Flow identity when a Flow changes, without choosing the latest Run.
 const flowRunChanged = push.read_model_hints.some(hint => hint.session_id === sessionId &&
  (hint.kind === "flow_run_page" || hint.kind === "flow_run_timeline"));
 if (flowRunChanged) for (const [key, data] of operationReads) {
  if (key[1] === sessionId && data?.status === "ok" && "view_boundary" in data && data.session_id === sessionId &&
   data.view_boundary.kind === "current_latest" && flowRunNeedsFlowRunIdentity(data.operation)) add(key, true);
 }
 // A running command's detail is not named by the Conversation updates that
 // end it; read it again on any update so an open page shows the end at once.
 for (const [key, data] of operationReads) {
  if (key[1] === sessionId && data?.status === "ok" && "view_boundary" in data && data.session_id === sessionId &&
   data.view_boundary.kind === "current_latest" && data.view.kind === "shell" && data.view.live_stream_id) add(key, true);
 }
 const changed = agentChangedRelations(push, sessionId);
 for (const [key, data] of conversationReads) {
  if (key[0] !== "read" || key[1] !== sessionId || !["element", "conversation"].includes(String(key[2])) || data?.status !== "ok" || data.session_id !== sessionId) continue;
  const body = "body" in data ? data.body : data;
  if (!("kind" in body) || body.kind !== "conversation") continue;
  const affected = body.recent_turns.some(turn => turn.items.some(item => {
   if (flowRunChanged && item.tool?.operation && flowRunNeedsFlowRunIdentity(item.tool.operation)) return true;
   const agent = item.tool?.agent;
   return agent && agent.parent_conversation_id === body.conversation_id && agent.parent_turn_id === turn.turn_id &&
    (changed.has(`operation:${item.tool?.tool_invocation_id}`) || agentChildChanged(changed, agent));
  }));
  if (affected) add(key, true);
 }
 return [...found.values()];
}

function flowRunNeedsFlowRunIdentity(operation: OperationDTO): boolean {
 return operation.tool_id === "tool:graph.run" && ["starting", "running"].includes(operation.operation_status) && !operation.graph_run?.flow_run_id;
}

/** Once admission identifies the child, unrelated parent activity cannot change its detail. */
function affectedCurrentAgentDetails(
	push: Extract<ServerPush, { kind: "target_updated" }>,
	sessionId: string,
	reads: ReadonlyArray<readonly [QueryKey, OperationDetailReadDTO | undefined]>,
): QueryKey[] {
	const changed = agentChangedRelations(push, sessionId);
	return reads.flatMap(([key, data]) => {
		if (
			key.length !== 5 || key[0] !== "read" || key[1] !== sessionId ||
			key[2] !== "operation" || key[4] !== "latest" ||
			data?.status !== "ok" || data.session_id !== sessionId ||
			data.view_boundary.kind !== "current_latest" || data.view.kind !== "agent" ||
			data.operation.operation_id !== key[3]
		) return [];
		if (changed.has(`operation:${data.operation.operation_id}`)) return [key];
		const child = data.view;
		if (child.child_conversation_id && child.child_turn_id) {
			const conversationId = child.child_conversation_id;
			const exactTurn = `turn:${conversationId}:${child.child_turn_id}`;
			// A Teammate may reuse a conversation for a later execution. A push
			// naming another exact Turn must not refresh all of its older Agents.
			const namedTurns = [...changed].filter((relation) => relation.startsWith(`turn:${conversationId}:`));
			return changed.has(exactTurn) || (namedTurns.length === 0 && (
				changed.has(`conversation:${conversationId}`) ||
				(child.child_actor_id && changed.has(`actor:${child.child_actor_id}`))
			)) ? [key] : [];
		}
		// Failed/invalid admission has no child whose future parent messages
		// could update it. Explicit operation hints still repair this detail.
		if (data.operation.operation_status === "finished" || data.operation.operation_status === "crashed") return [];
		return data.related_refs.some((ref) => {
				if (ref.session_id !== sessionId) return false;
				const relation = agentRelationKey(ref);
				return relation !== undefined && changed.has(relation);
			}) ? [key] : [];
	});
}

function agentChangedRelations(push: Extract<ServerPush, { kind: "target_updated" }>, sessionId: string): Set<string> {
	const changed = new Set<string>();
	for (const ref of [...push.affected_targets, ...(push.affected_refs ?? [])]) {
		if (ref.session_id !== sessionId) continue;
		const key = agentRelationKey(ref);
		if (key) changed.add(key);
	}
	for (const hint of push.read_model_hints) {
		if (hint.session_id !== sessionId) continue;
		if (hint.kind === "conversation_page" || hint.kind === "message") {
			if (hint.conversation_id) changed.add(`conversation:${hint.conversation_id}`);
		} else if (hint.kind === "conversation_turn") {
			changed.add(`turn:${hint.conversation_id}:${hint.turn_id}`);
		} else if (hint.kind === "operation_detail") {
			changed.add(`operation:${hint.operation_id}`);
		}
	}
	return changed;
}

function agentChildChanged(changed: Set<string>, child: ConversationAgentSummaryDTO): boolean {
 const conversationId = child.child_conversation_id;
 if (!conversationId || !child.child_turn_id) return false;
 const namedTurnPrefix = `turn:${conversationId}:`;
 return changed.has(`${namedTurnPrefix}${child.child_turn_id}`) || (![...changed].some(relation => relation.startsWith(namedTurnPrefix)) && (
  changed.has(`conversation:${conversationId}`) || Boolean(child.child_actor_id && changed.has(`actor:${child.child_actor_id}`))
 ));
}

function agentRelationKey(ref: {
	kind: string;
	conversation_id?: string;
	turn_id?: string;
	operation_id?: string;
	actor_id?: string;
}): string | undefined {
	switch (ref.kind) {
		case "conversation": return `conversation:${ref.conversation_id}`;
		case "conversation_turn": return `turn:${ref.conversation_id}:${ref.turn_id}`;
		case "operation": return `operation:${ref.operation_id}`;
		case "actor": return `actor:${ref.actor_id}`;
		default: return undefined;
	}
}
