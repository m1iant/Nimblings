import { noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";

/**
 * When a delivery of a Flow's end still counts (the rule is the shared one of every notice delivery). A delivery is the Item that carries the news; it counts while that Item still reaches Captain's later
 * model requests, which is what "Captain has read it" means here (an external model call that crashed midway proves nothing more).
 * The rule is `noticeCarrierCountsSql` in schema-notice-carrier.ts: a tool_result always counts;
 * a system Item counts while its Turn keeps its history; the input of a notice Turn counts while its Turn keeps its history, or,
 * if none started, while its command has not failed.
 * The same text is used by the scan that lists owed ends and by the trigger that refuses a second counting delivery, so the two
 * cannot disagree. It is part of the schema identity an existing Session is checked against.
 */

/** SQL condition, for the `captain_flow_terminal_deliveries` row aliased `alias`, that the delivery still counts. */
export function flowRunTerminalDeliveryCountsSql(alias: string): string {
	return noticeCarrierCountsSql(`${alias}.item_id`);
}
