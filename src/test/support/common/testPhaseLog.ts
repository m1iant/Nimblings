import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

/** Synchronous tiny phase markers survive a later worker timeout; failures only warn. */
export function createTestPhaseLog(name: string) {
 const root = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR
  ?? `artifacts/test-runs/${process.env.NIMBLINGS_TEST_RUN_ID ?? `unit-${process.pid}`}`);
 const file = join(root, "unit-phases", `${name}-${process.pid}.jsonl`);
 return (phase: string, detail: unknown = null) => {
  try {
   mkdirSync(join(root, "unit-phases"), { recursive: true });
   appendFileSync(file, JSON.stringify({ phase, detail, pid: process.pid, at: new Date().toISOString() }) + "\n");
  } catch (error) { console.warn(`[unit-phase] ${String(error)}`); }
 };
}
