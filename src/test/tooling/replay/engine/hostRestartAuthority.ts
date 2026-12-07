import type { SessionDbHandle } from "../../../../storage";

/** Supplied only from the validator's private same-database reopen evidence and matching lifecycle declaration. */
export type HostSigkillBoundary = Readonly<{ control_id: string; event_seq: number; reopened_event_seq: number }>;
export type HostRestartTurnProof = Readonly<{ event_seq: number; turn_id: string; epoch_id: string; cut_event_seq: number; reopened_event_seq: number }>;
export function readHostRestartTurnProof(db: Pick<SessionDbHandle, "sqlite">, turnId: string, boundaries: readonly HostSigkillBoundary[]): HostRestartTurnProof | undefined {
    const matches = boundaries.flatMap(boundary => {
        if (!boundary.control_id || boundary.event_seq >= boundary.reopened_event_seq) return [];
        const rows = db.sqlite.prepare(`SELECT ended.event_seq,turn.turn_id,epoch.epoch_id FROM turns turn
            JOIN events ended ON ended.subject_kind='turn' AND ended.subject_id=turn.turn_id AND ended.event_type='turn.terminal'
            JOIN session_runtime_epochs epoch ON epoch.end_kind='lost' AND epoch.opened_event_seq<=? AND epoch.ended_event_seq>?
            JOIN events lost ON lost.event_seq=epoch.ended_event_seq AND lost.event_type='runtime_epoch.lost' AND lost.subject_id=epoch.epoch_id
            JOIN json_each(lost.payload_json,'$.turns') member ON json_extract(member.value,'$.turn_id')=turn.turn_id
            WHERE turn.turn_id=? AND turn.status='interrupted' AND ended.occurred_at=turn.terminal_at
              AND json_extract(ended.payload_json,'$.status')='interrupted'
              AND json_extract(ended.payload_json,'$.stopped_by.kind')='system'
              AND json_extract(ended.payload_json,'$.stopped_by.reason')='host_restart'
              AND ended.event_seq>lost.event_seq AND ended.event_seq<=?
              AND NOT EXISTS(SELECT 1 FROM model_calls call JOIN events requested ON requested.operation_id=call.model_call_id
                AND requested.event_type='operation.starting' WHERE call.turn_id=turn.turn_id AND requested.event_seq>ended.event_seq)`)
            .all(boundary.event_seq, boundary.event_seq, turnId, boundary.reopened_event_seq) as { event_seq: number; turn_id: string; epoch_id: string }[];
        return rows.map(row => ({ ...row, cut_event_seq: boundary.event_seq, reopened_event_seq: boundary.reopened_event_seq }));
    });
    return matches.length === 1 ? matches[0] : undefined;
}
export type HostRestartToolFacts = Readonly<{ operation_status: string; outcome: string | null; started_event_seq: number; terminal_event_seq: number; cut_event_seq: number; turn_terminal_event_seq: number; reopened_event_seq: number; later_model_call: boolean }>;
export function hostRestartToolFactsMatch(facts: HostRestartToolFacts): boolean {
    return (facts.operation_status === "crashed" && facts.outcome === "unknown" || facts.operation_status === "finished" && facts.outcome === "interrupted") &&
        facts.started_event_seq <= facts.cut_event_seq && facts.cut_event_seq < facts.terminal_event_seq &&
        facts.terminal_event_seq < facts.turn_terminal_event_seq && facts.turn_terminal_event_seq <= facts.reopened_event_seq && !facts.later_model_call;
}
/** A lost host ends this invocation without an externally confirmed result or a same-Turn follow-up. */
export function readHostRestartToolProof(db: Pick<SessionDbHandle, "sqlite">, toolId: string, boundaries: readonly HostSigkillBoundary[]): { event_seq: number } | undefined {
    if (!boundaries.length) return undefined;
    const row = db.sqlite.prepare(`SELECT call.turn_id,operation.operation_status,operation.outcome,started.event_seq AS started_event_seq,
            fenced.event_seq AS terminal_event_seq,
            EXISTS(SELECT 1 FROM model_calls later JOIN events requested ON requested.operation_id=later.model_call_id AND requested.event_type='operation.starting'
                WHERE later.turn_id=call.turn_id AND requested.event_seq>fenced.event_seq) AS later_model_call
        FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
        JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
        JOIN events started ON started.operation_id=operation.operation_id AND started.event_type='operation.starting'
        JOIN events fenced ON fenced.operation_id=operation.operation_id AND fenced.event_type='operation.terminal'
        WHERE tool.tool_invocation_id=? AND operation.operation_kind='tool' AND operation.terminal_at=fenced.occurred_at
          AND json_extract(fenced.payload_json,'$.operation_status')=operation.operation_status
          AND json_extract(fenced.payload_json,'$.outcome')=operation.outcome`).get(toolId) as Omit<HostRestartToolFacts, "cut_event_seq" | "turn_terminal_event_seq" | "reopened_event_seq" | "later_model_call"> & { turn_id: string; later_model_call: number } | undefined;
    if (!row) return undefined;
    const turn = readHostRestartTurnProof(db, row.turn_id, boundaries);
    return turn && hostRestartToolFactsMatch({ ...row, later_model_call: row.later_model_call !== 0, cut_event_seq: turn.cut_event_seq, turn_terminal_event_seq: turn.event_seq, reopened_event_seq: turn.reopened_event_seq }) ? { event_seq: row.terminal_event_seq } : undefined;
}
