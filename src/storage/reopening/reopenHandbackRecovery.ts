import { reopenReportPayloadSchema, type FrozenReopenReportItem } from "./reopenReportSchemas";
import { handBackItemKey, type ReopenHandBackPlan } from "./reopenHandbackPlan";
import { readReopenReportItemState } from "./reopenReportState";
import type { StorageReader, StorageTransaction } from "../types";

/** Exclusion is for one action. Keep its exact still-open authority in each later opening's report. */
export function readExcludedReopenHandBackItems(source: StorageReader): FrozenReopenReportItem[] {
	const actions = source.sqlite.prepare(`SELECT action.scope_json FROM reopen_handback_actions action
	 JOIN session_runtime_epochs epoch ON epoch.epoch_id=action.execution_epoch_id
	 WHERE epoch.ended_event_seq IS NOT NULL ORDER BY epoch.opened_event_seq,action.requested_at,action.action_id`)
		.all() as Array<{ scope_json: string }>;
	const items = new Map<string, FrozenReopenReportItem>();
	for (const action of actions) for (const section of (JSON.parse(action.scope_json) as ReopenHandBackPlan).sections) {
		if (!section.excluded_item_keys.length) continue;
		const row = source.sqlite.prepare("SELECT payload_json FROM events WHERE event_seq=? AND event_type='runtime_epoch.reopen_reported'")
			.get(section.report_id) as { payload_json: string };
		for (const item of reopenReportPayloadSchema.parse(JSON.parse(row.payload_json)).items) {
			const key = handBackItemKey(item);
			if (item.conversation_id === section.conversation_id && section.excluded_item_keys.includes(key)
				&& readReopenReportItemState(source, item).current.state === "open") items.set(key, item);
		}
	}
	return [...items.values()];
}

/** Read-only startup sampling. Each unfinished step gets a report identity; no executor is called. */
export function readReopenHandBackRestartItems(source: StorageReader): FrozenReopenReportItem[] {
	const rows = source.sqlite.prepare(`SELECT action.action_id,action.execution_epoch_id,action.scope_json FROM reopen_handback_actions action
	 JOIN session_runtime_epochs epoch ON epoch.epoch_id=action.execution_epoch_id WHERE epoch.ended_event_seq IS NOT NULL ORDER BY epoch.opened_event_seq,action.requested_at,action.action_id`).all() as Array<{ action_id: string; execution_epoch_id: string; scope_json: string }>;
	return rows.flatMap(action => (JSON.parse(action.scope_json) as ReopenHandBackPlan).steps.flatMap(step => {
		const result = source.sqlite.prepare("SELECT result FROM reopen_handback_steps WHERE action_id=? AND step_key=? ORDER BY attempt DESC LIMIT 1").get(action.action_id, step.step_key) as { result: string } | null;
		if (result && result.result !== "failed" && result.result !== "not_attempted_host_reopened") return [];
		return [{ kind: "handback_step", object_id: `${action.action_id}:${step.step_key}`, conversation_id: step.conversation_id,
			origin_turn_id: step.stage === "resume" ? step.object_id : null, origin_tool_invocation_id: null,
			boundary_ref: { epoch_id: action.execution_epoch_id, event_seq: step.boundary_ref.event_seq },
			ids: { handback_action_id: action.action_id, step_key: step.step_key },
			snapshot: { boundary_kind: null, runtime_fact: result?.result === "failed" ? "failed_before_host_reopened" : "not_attempted_host_reopened", external_outcome: "not_applicable" },
		} satisfies FrozenReopenReportItem];
	}));
}

/** Sealing, not reading, records steps the host never reached. Failed attempts retain their honest outcome. */
export function settleReopenHandBackRestartItemsInTx(tx: StorageTransaction, items: readonly FrozenReopenReportItem[], at: string): void {
	for (const item of items) {
		if (item.kind !== "handback_step" || item.snapshot.runtime_fact !== "not_attempted_host_reopened") continue;
		tx.sqlite.prepare(`INSERT INTO reopen_handback_steps(action_id,step_key,attempt,result,detail_json,recorded_at)
		 SELECT ?,?,1,'not_attempted_host_reopened',?,? WHERE NOT EXISTS(SELECT 1 FROM reopen_handback_steps WHERE action_id=? AND step_key=?)`)
			.run(item.ids.handback_action_id!, item.ids.step_key!, "{}", at, item.ids.handback_action_id!, item.ids.step_key!);
	}
}
