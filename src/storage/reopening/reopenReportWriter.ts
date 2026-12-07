import { insertEventInTx } from "../eventInsert";
import { settleReopenHandBackRestartItemsInTx } from "./reopenHandbackRecovery";
import { readCurrentRuntimeEpochSync } from "../sessions/sessionRuntimeLifecycle";
import type { ReopenReportSample } from "./reopenReportSample";
import type { SessionDbHandle } from "../types";

/** After all startup settlements; an incomplete/closing startup never calls this. */
export function sealSessionReopenReport(db: SessionDbHandle, sample: ReopenReportSample | undefined, at?: string): number | undefined {
	if (!sample || sample.items.length === 0) return undefined;
	return db.transaction(tx => {
		const existing = tx.sqlite.prepare(`SELECT event_seq FROM events WHERE event_type='runtime_epoch.reopen_reported'
		 AND json_extract(payload_json,'$.opened_epoch_id')=?`).get(sample.opened_epoch_id) as { event_seq: number } | null;
		if (existing) return existing.event_seq;
		const current = readCurrentRuntimeEpochSync(tx);
		if (current?.epoch_id !== sample.opened_epoch_id || current.close_started_event_seq !== null) return undefined;
		const ended = tx.sqlite.prepare("SELECT ended_event_seq FROM session_runtime_epochs WHERE epoch_id=?").get(sample.ended_epoch_id) as { ended_event_seq: number };
		const through = tx.sqlite.prepare("SELECT COALESCE(MAX(event_seq),0) AS seq,MAX(occurred_at) AS at FROM events").get() as { seq: number; at: string };
		settleReopenHandBackRestartItemsInTx(tx, sample.items, at ?? through.at);
		return insertEventInTx(tx, {
			event_type: "runtime_epoch.reopen_reported", subject_kind: "runtime_epoch", subject_id: sample.ended_epoch_id,
			caused_by_event_seq: ended.ended_event_seq, occurred_at: at ?? sample.items.reduce((latest,item) => item.snapshot.fired_at && item.snapshot.fired_at > latest ? item.snapshot.fired_at : latest, through.at),
			payload: { opened_epoch_id: sample.opened_epoch_id, cut_event_seq: sample.cut_event_seq,
				sampled_at: sample.sampled_at, settled_through_event_seq: through.seq, items: sample.items },
		}).event_seq;
	});
}
