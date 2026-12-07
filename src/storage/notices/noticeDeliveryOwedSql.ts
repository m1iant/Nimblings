import { MAX_NOTICE_DELIVERIES, noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";
import { noticeOwnerSql } from "./runtimeNoticeSources";
import type { SessionDbHandle } from "../types";

/**
 * When a runtime notice or a background spawn result is still owed to its caller.
 *
 * One rule, shared by the scan that lists due notices, the delivery into a running Turn, the queued notice Turn and the Teammate
 * idle reader: a notice is owed while NO delivery of it still counts (`noticeCarrierCountsSql`: the Item that carried it still reaches
 * the model) and fewer than three deliveries were made. It is the text the delivery triggers use, so a scan and a trigger cannot
 * disagree. Three deliveries that never counted stop the sending; the fact stays readable (`readNoticeDeliveryStatusSync`).
 */

/** The two delivery tables with their key column. Both have an auto-increment `delivery_id` and a nullable `item_id`. */
export type NoticeDeliveryTable = { table: "captain_runtime_notice_deliveries"; key: "notice_id" } | { table: "agent_spawn_deliveries"; key: "agent_spawn_id" };

export const RUNTIME_NOTICE_DELIVERIES: NoticeDeliveryTable = { table: "captain_runtime_notice_deliveries", key: "notice_id" };
export const AGENT_SPAWN_DELIVERIES: NoticeDeliveryTable = { table: "agent_spawn_deliveries", key: "agent_spawn_id" };

/** Who a queued notice goes to: Captain's own conversation, or the conversation of a named Teammate outside any graph node. */
export type NoticeOwnerKind = "captain" | "teammate";

/** SQL (over `caller_actor` and `caller`, the Turn that asked for the notice): the caller is of that owner kind. */
export const NOTICE_OWNER_SQL: Record<NoticeOwnerKind, string> = {
	captain: noticeOwnerSql("captain", "caller", "caller_actor"),
	teammate: noticeOwnerSql("teammate", "caller", "caller_actor"),
};

/** SQL condition: a delivery of the notice `keyExpr` that still counts exists. */
export function noticeHasCountingDeliverySql(target: NoticeDeliveryTable, keyExpr: string): string {
	return `EXISTS (SELECT 1 FROM ${target.table} counted WHERE counted.${target.key} = ${keyExpr} AND ${noticeCarrierCountsSql("counted.item_id")})`;
}

/** SQL condition: the notice `keyExpr` has been delivered fewer than three times (counting the ones that never reached the model). */
export function noticeUnderDeliveryLimitSql(target: NoticeDeliveryTable, keyExpr: string): string {
	return `(SELECT COUNT(*) FROM ${target.table} given WHERE given.${target.key} = ${keyExpr}) < ${MAX_NOTICE_DELIVERIES}`;
}

/** SQL condition: the notice is owed as far as its deliveries go (the source having ended is the caller's to check). */
export function noticeOwedSql(target: NoticeDeliveryTable, keyExpr: string): string {
	return `(NOT ${noticeHasCountingDeliverySql(target, keyExpr)} AND ${noticeUnderDeliveryLimitSql(target, keyExpr)})`;
}

type Source = { sqlite: SessionDbHandle["sqlite"] };

type NoticeDeliveryStatus = {
	/** Deliveries made so far, the ones that never reached the model included. */
	attempts: number;
	/** One of them still counts. */
	counted: boolean;
	/** Three were made and none counts: nothing more is sent. */
	exhausted: boolean;
};

const TABLES = {
	runtime_notice: RUNTIME_NOTICE_DELIVERIES,
	agent_spawn: AGENT_SPAWN_DELIVERIES,
} as const;

/**
 * A notice (or a Flow end, or a Stop summary) is given up once it was delivered the maximum number of times and none of
 * those deliveries still counts. The one place that says so for every delivery table.
 */
export function noticeDeliveriesExhausted(counted: boolean, attempts: number): boolean {
	return !counted && attempts >= MAX_NOTICE_DELIVERIES;
}

/** How many times a notice was delivered and whether any of them counts. `runtime_notice`: a notice id; `agent_spawn`: the spawn id. */
export function readNoticeDeliveryStatusSync(source: Source, input: { kind: keyof typeof TABLES; id: string }): NoticeDeliveryStatus {
	const target = TABLES[input.kind];
	const row = source.sqlite.prepare(`
		SELECT (SELECT COUNT(*) FROM ${target.table} given WHERE given.${target.key} = @id) AS attempts,
		       ${noticeHasCountingDeliverySql(target, "@id")} AS counted
	`).get({ id: input.id }) as { attempts: number; counted: number };
	const counted = row.counted === 1;
	return { attempts: row.attempts, counted, exhausted: noticeDeliveriesExhausted(counted, row.attempts) };
}

/**
 * The delivery number the next delivery of the notice carries (1 for the first): the count of its rows plus one. A row is never
 * deleted, so a number is never used twice, and the command id built from it never meets an earlier one.
 */
export function nextNoticeDeliveryNoSync(source: Source, target: NoticeDeliveryTable, key: string): number {
	const row = source.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${target.table} WHERE ${target.key} = ?`).get(key) as { n: number };
	return row.n + 1;
}
