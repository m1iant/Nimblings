/**
 * The one rule for "this ended background round has nothing to report to its caller", shared by the scan that queues notices
 * and by the Teammate idle reader.
 *
 * Only a round the runtime ended TOGETHER WITH a larger scope above it (an ancestor Stop such as Send now, or the end of a
 * graph node's scope) has no result to report: its terminal event says so, `stopped_by: {kind: "system", reason: "ancestor"}`.
 * Every other end is reported, whatever became of the caller: a normal end, a failure, a stop by the user or by Captain on that
 * round's own, and an interruption by a host restart (the caller's own Turn may have been stopped on its own meanwhile, which
 * never reaches background rounds).
 *
 * A session-wide Stop or Kill stops every Agent, replies included, and reports to each starter in its own summary
 * (session-stop-background-turns.ts), never again as a notice. So two more cases are not reported:
 *  - a round the action ended (`stopped_by.reason` session_stop or session_kill);
 *  - a round that had ended before it and whose notice a Turn was carrying when the action ended that Turn: the notice never
 *    reached the model, so it would be owed again, but the summary tells its result.
 * A round that ended on its own and was not being read yet is still reported, later, with the notices the Stop held back.
 *
 * `spawnAlias` is the alias of the `agent_spawns` row of the round (`childAlias` is its child Turn).
 */
export function agentNoticeReportedSql(childAlias: string, spawnAlias = "spawn"): string {
	return `(NOT EXISTS (
		  SELECT 1 FROM events stop_event
		  WHERE stop_event.subject_kind='turn' AND stop_event.subject_id=${childAlias}.turn_id
		    AND stop_event.event_type='turn.terminal'
		    AND ((json_extract(stop_event.payload_json, '$.stopped_by.kind')='system'
		          AND json_extract(stop_event.payload_json, '$.stopped_by.reason')='ancestor')
		         OR json_extract(stop_event.payload_json, '$.stopped_by.reason') IN ('session_stop', 'session_kill')))
		AND NOT EXISTS (
		  SELECT 1 FROM agent_spawn_deliveries taken
		  JOIN conversation_items carrier ON carrier.item_id=taken.item_id
		  JOIN turns carrier_turn ON carrier_turn.turn_id=carrier.producer_turn_id OR carrier_turn.input_item_id=carrier.item_id
		  JOIN events carrier_stop ON carrier_stop.subject_kind='turn' AND carrier_stop.subject_id=carrier_turn.turn_id
		    AND carrier_stop.event_type='turn.terminal'
		  WHERE taken.agent_spawn_id=${spawnAlias}.agent_spawn_id
		    AND json_extract(carrier_stop.payload_json, '$.stopped_by.reason') IN ('session_stop', 'session_kill')))`;
}
