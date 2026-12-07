import type { ChildProcess } from "node:child_process";

/** The exit event remains authoritative; two absent ps snapshots detect a lost event. */
export function observeProfileChildExit(child: Pick<ChildProcess, "once" | "pid">, log = console.error) {
 let settled = false;
 let finish!: (code: number) => void;
 const result = new Promise<number>((resolve, reject) => {
  finish = resolve;
  child.once("error", error => { if (!settled) { settled = true; reject(error); } });
  child.once("exit", (code, signal) => {
   if (settled) return;
   settled = true;
   console.info(`[test-profile] child-exit pid=${child.pid} code=${code} signal=${signal}`);
   resolve(code ?? 1);
  });
 });
 return {
  result,
  runnerMissing() {
   if (settled) return;
   settled = true;
   log(`[test-profile] child pid=${child.pid} absent from two process snapshots without an exit event; failing`);
   finish(1);
  },
 };
}
