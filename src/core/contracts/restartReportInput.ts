import { z } from "zod";
const seq = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const transportRestartReportPartSchema = z.object({
    type: z.literal("restart_report"), report_ids: z.array(seq).nonempty().refine(ids => new Set(ids).size === ids.length),
    analysis_only: z.boolean().optional(),
}).strict();
export const storedRestartReportPartSchema = z.object({
    type: z.literal("restart_report"), report_ids: z.array(seq).nonempty(),
    analysis_only: z.boolean(), text: z.string().refine(text => Array.from(text).length <= 24_000),
    snapshot_event_seq: seq, execution_epoch_id: z.string().min(1), omitted_count: z.number().int().nonnegative(),
    members: z.array(z.object({
        item: z.string().min(1), report_id: seq, kind: z.string().min(1), object_id: z.string().min(1), conversation_id: z.string().min(1),
        boundary_ref: z.object({ epoch_id: z.string().nullable(), event_seq: seq.nullable() }).strict(),
    }).strict()),
    reopen_hold: z.object({ command_id: z.string().min(1), event_seq: seq, epoch_id: z.string().min(1) }).strict().optional(),
}).strict();
export type TransportRestartReportPart = z.infer<typeof transportRestartReportPartSchema>;
export type StoredRestartReportPart = z.infer<typeof storedRestartReportPartSchema>;
export const captainPendingTurnChoiceSchema = z.object({
    turn_id: z.string().min(1), expected_retryable_event_seq: seq,
    choice: z.enum(["abandon_and_send", "resume_with_report"]).default("abandon_and_send"),
}).strict();
export type CaptainPendingTurnChoice = z.infer<typeof captainPendingTurnChoiceSchema>;
