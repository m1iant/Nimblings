import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export type UnitWatchdogTest = { name: string; file: string; previous: string[]; timeoutMs: number };

/** Evidence only: never rejects a test, changes its timeout, or retries it. */
export function startUnitTestWatchdog(test: UnitWatchdogTest, capture = captureUnitWorker) {
 // Vitest already resolved suite overrides and applied the configured time scale.
 if (!Number.isFinite(test.timeoutMs) || test.timeoutMs <= 0) return () => {};
 const cancel = clearTimeout;
 const timer = setTimeout(() => {
  void capture(test).catch(error => console.warn(`[unit-watchdog] capture failed: ${String(error)}`));
 }, Math.floor(test.timeoutMs * 0.8));
 timer.unref?.();
 return () => cancel(timer);
}

export async function captureUnitWorker(test: UnitWatchdogTest): Promise<void> {
 const root = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR
  ?? `artifacts/test-runs/${process.env.NIMBLINGS_TEST_RUN_ID ?? `unit-${process.pid}`}`);
 const dir = join(root, "unit-watchdog", `worker-${process.pid}-${Date.now()}`);
 await mkdir(dir, { recursive: true });
 await writeFile(join(dir, "test.json"), JSON.stringify({ ...test, pid: process.pid, at: new Date().toISOString() }, null, 2));
 console.warn(`[unit-watchdog] test=${JSON.stringify(test.name)} pid=${process.pid} evidence=${dir}`);
 const commands: [string, string, string[]][] = [
  ["lsof", process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-nP", "-p", String(process.pid)]],
  // Keep the complete parent map: descendants may be several wrappers deep.
  ["processes", "/bin/ps", ["-ww", "-axo", "pid=,ppid=,state=,%cpu=,etime=,command="]],
 ];
 if (process.platform === "darwin") commands.push(["sample", "/usr/bin/sample", [String(process.pid), "3"]]);
 await Promise.allSettled(commands.map(async ([name, file, args]) => {
  let output: string;
  try { output = (await exec(file, args, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })).stdout; }
  catch (error) { output = String(error); }
  if (name === "processes") {
   const rows = output.split("\n").map(line => ({ line, ids: /^\s*(\d+)\s+(\d+)\s/.exec(line) }));
   const owned = new Set([process.pid]);
   for (let changed = true; changed;) {
    changed = false;
    for (const { ids } of rows) if (ids && owned.has(Number(ids[2])) && !owned.has(Number(ids[1]))) {
     owned.add(Number(ids[1])); changed = true;
    }
   }
   output = rows.filter(row => row.ids && owned.has(Number(row.ids[1]))).map(row => row.line).join("\n");
  }
  await writeFile(join(dir, `${name}.txt`), output);
 }));
}
