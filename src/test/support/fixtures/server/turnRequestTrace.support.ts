import { vi } from "vitest";
import { installTurnLoopSources } from "../../storage/turnLoopSources";
import { createTurnRequestTrace } from "./turnRequestTraceCore.support";
import * as sessionDb from "../../../../storage/sessions/sessionDb";
import { captureDatabase } from "../../../tooling/turnRuntime/requestCaptureTrace";

let ordinal = 0;
let captureFile: string | undefined;
let finish: (() => void) | undefined;
export function beginTurnRequestTrace(): void {
 const encoded = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
 if (!encoded) return;
 const config = JSON.parse(encoded) as { trace?: boolean; file: string; scene: string };
 if (!config.trace) return;
 if (finish) throw new Error("Previous request trace was not closed");
 if (captureFile !== config.file) { ordinal = 0; captureFile = config.file; }
 const caseId = ++ordinal;
 const sources = installTurnLoopSources(config.scene + ":case-" + caseId);
 const finishTrace = createTurnRequestTrace(sources, config, caseId, date => { vi.setSystemTime(date); });
 const originalOpen = sessionDb.openSessionDb;
 const opener = config.scene.startsWith("reopen-") ? vi.spyOn(sessionDb, "openSessionDb").mockImplementation(async input => {
  const opened = await originalOpen(input);
  return { ...opened, db: captureDatabase(opened.db) };
 }) : undefined;
 finish = () => { try { finishTrace(); } finally { opener?.mockRestore(); } };
 process.env.NIMBLINGS_TURN_REQUEST_CASE = String(caseId);
}
export function finishTurnRequestTrace(): void {
 try { finish?.(); } finally { finish = undefined; delete process.env.NIMBLINGS_TURN_REQUEST_CASE; }
}
