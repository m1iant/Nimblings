/** A Nimbling's independent chat keeps its first delegation Turn as provenance; sidebar Nimblings have none. */
export function nimblingDirectChatParentSql(conversation: string, actor: string): string {
	return `(SELECT origin.turn_id FROM turns origin JOIN agent_spawns spawn ON spawn.child_turn_id=origin.turn_id
		WHERE origin.conversation_id=${conversation} AND origin.actor_id=${actor}
		ORDER BY origin.turn_ordinal LIMIT 1)`;
}

/** Ordinary queued chat remains parentless; Nimbling provenance is shared by the writer and Session schema checks. */
export function queuedChatParentSql(conversation: string, actor: string): string {
	return `(CASE WHEN EXISTS(SELECT 1 FROM actors chat_owner WHERE chat_owner.actor_id=${actor} AND chat_owner.actor_kind='nimbling')
		THEN ${nimblingDirectChatParentSql(conversation, actor)} ELSE NULL END)`;
}
