import { turnKeepsHistorySql } from "../../conversations/unansweredTurn";

/** A notice is delivered at most this many times, counting the deliveries that never reached the model. */
export const MAX_NOTICE_DELIVERIES = 3;

/**
 * Whether the Item a delivery row names still carries its notice: the one rule behind the triggers of the four delivery tables
 * (Flow end, runtime notice, agent spawn result, stop summary) and, through `flowTerminalDeliveryCountsSql`, behind the scan of
 * FlowRun endings Captain is still owed. The text of this rule is part of the schema identity (`SESSION_SCHEMA_SQL`
 * is checked byte for byte), so changing it or `turnKeepsHistorySql` requires registering the new hash.
 *
 * `itemIdExpr` is the SQL expression of the delivery's `item_id`. By the Item that carried the notice:
 *  - a tool_result (the result of a call that had a model answer): counts;
 *  - a system Item: counts while the Turn that produced it keeps its history (turnKeepsHistorySql);
 *  - the user_input Item of a notice Turn: counts when the Turn it started keeps its history; when no Turn started, while the
 *    command that carries it is not `failed` (queued: handed over; cancelled: handled, by the user or folded into a stop
 *    summary, whose own delivery may go again). A failed command never carried the notice (B7);
 *  - anything else: counts (never send twice on a guess).
 */
export function noticeCarrierCountsSql(itemIdExpr: string): string {
	return `(EXISTS (
	  SELECT 1 FROM conversation_items carrier WHERE carrier.item_id = ${itemIdExpr} AND (
	    carrier.item_kind NOT IN ('system', 'user_input')
	    OR (carrier.item_kind = 'system' AND (carrier.producer_turn_id IS NULL OR EXISTS (
	      SELECT 1 FROM turns carrier_turn WHERE carrier_turn.turn_id = carrier.producer_turn_id AND ${turnKeepsHistorySql("carrier_turn")})))
	    OR (carrier.item_kind = 'user_input' AND (
	      EXISTS (SELECT 1 FROM turns started WHERE started.input_item_id = carrier.item_id AND ${turnKeepsHistorySql("started")})
	      OR (NOT EXISTS (SELECT 1 FROM turns started WHERE started.input_item_id = carrier.item_id)
	        AND NOT EXISTS (SELECT 1 FROM commands carried WHERE carried.input_item_id = carrier.item_id AND carried.status = 'failed')))))))`;
}
