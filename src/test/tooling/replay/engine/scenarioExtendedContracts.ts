import { z } from "zod";

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const ordinal = z.number().int().positive().safe();
export const scenarioToolCoordinateSchema = z.object({ channel_id: key, turn_ordinal: ordinal, call_ordinal: ordinal, tool_call_id: key }).strict();
export const EXTENDED_ACTION_KINDS = ["process.stop", "process.signal", "reopen_report.send_to_captain", "reopen_report.hand_back", "flow.continue_from"] as const;
export type ExtendedActionKind = typeof EXTENDED_ACTION_KINDS[number];
export const extendedActionPayloadSchemas = {
	"process.stop": z.object({ call_ordinal: ordinal, tool_call_id: key }).strict(),
	"process.signal": z.object({ call_ordinal: ordinal, tool_call_id: key, signal: z.enum(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"]) }).strict(),
	"reopen_report.send_to_captain": z.object({ note: z.string().max(24000).optional(), analysis_only: z.boolean().optional(), pending_captain: z.enum(["abandon_and_send", "resume_with_report"]).optional() }).strict(),
	"reopen_report.hand_back": z.object({ note: z.string().max(24000).optional(), excluded_sources: z.array(scenarioToolCoordinateSchema).max(256).optional() }).strict(),
	"flow.continue_from": z.object({ run_ordinal: ordinal, attempt_ordinal: ordinal }).strict(),
} as const;
export function isExtendedActionKind(kind: string): kind is ExtendedActionKind {
	return (EXTENDED_ACTION_KINDS as readonly string[]).includes(kind);
}
