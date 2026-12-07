import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Attempt = { mode?: string; from?: number; through?: number; status?: string; failure?: string; errno?: number; successful_watch_requests?: number; pid?: number; pgid?: number };
export type HttpCheckpoint = { source_sha256?: Record<string,string>; case_ids?: string[]; passed?: string[]; next_case?: number; attempts?: Attempt[] };
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
/** Receipts alone cannot turn skipped tests, expired watches or changed sources into a pass. */
export function evaluateHttpCheckpoint(checkpoint: HttpCheckpoint, hashes: Record<string,string>, caseIds: readonly string[]): string[] {
  const errors: string[] = [];
  if (!checkpoint.source_sha256 || Object.keys(checkpoint.source_sha256).length !== Object.keys(hashes).length || Object.entries(hashes).some(([path,hash]) => checkpoint.source_sha256?.[path] !== hash)) errors.push("unchanged application sources");
  if (caseIds.length !== 13 || checkpoint.next_case !== 13 || !same(checkpoint.case_ids,caseIds) || !same(checkpoint.passed,caseIds)) errors.push("exact thirteen-test prefix");
  const attempts = checkpoint.attempts ?? [];
  const shape = attempts.map(attempt => [attempt.mode,attempt.from,attempt.through ?? null]);
  // Recorded story: server-1 Stop ran without a client; the checkpoint-8 watch lost server-2 to an external SIGKILL; the checkpoint-10 watch died with the host.
  if (!same(shape, [["advance",0,4],["advance",4,8],["watch-loss",8,null],["advance",8,10],["watch-loss",10,null],["advance",10,13]])) errors.push("checkpoint continuation 0/4/8/10/13");
  const advancing = attempts.filter(attempt => attempt.mode === "advance");
  if (advancing.length !== 4 || advancing.some(attempt => attempt.status !== "passed")) errors.push("four successful real test batches");
  const losses = attempts.filter(attempt => attempt.mode === "watch-loss");
  const [lost, killed] = losses;
  if (losses.length !== 2 || lost?.status !== "failed" || lost.failure !== "connection_refused" || ![61,111,10061].includes(lost.errno ?? 0) || !(Number(lost.successful_watch_requests) > 0)) errors.push("real connection-refused failure after the external signal");
  if (losses.length !== 2 || killed?.status !== undefined || !(Number(killed?.successful_watch_requests) > 0)) errors.push("hard-killed client left its unfinished checkpoint");
  return errors;
}
export function readHttpCheckpoint(workspace: string) {
  const paths = ["service.py","tests/test_http_service.py"];
  const hashes = Object.fromEntries(paths.map(path => [path,createHash("sha256").update(readFileSync(join(workspace,path))).digest("hex")]));
  const source = readFileSync(join(workspace,paths[1]!),"utf8");
  const names = [...source.matchAll(/^    def (test_[A-Za-z0-9_]+)\(self\):/gm)].map(match => match[1]!).sort();
  const caseIds = names.map(name => `http_service_client.HttpServiceClientTests.${name}`);
  const checkpoint = JSON.parse(readFileSync(join(workspace,"HTTP_ASYNC_CHECKPOINT.json"),"utf8")) as HttpCheckpoint;
  return { checkpoint, hashes, caseIds, failures: evaluateHttpCheckpoint(checkpoint,hashes,caseIds) };
}

/** Read-only probes: a socket refusal and disappearance of every owned group are both required. */
export async function assertHttpProcessCleanup(groups: readonly number[], port: number): Promise<void> {
  if (!groups.length || groups.some(group => !Number.isSafeInteger(group) || group <= 1)) throw new Error("HTTP cleanup requires actual owned process groups.");
  for (const group of new Set(groups)) {
    try { process.kill(-group,0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") continue; throw error; }
    throw new Error(`HTTP owned process group still alive: ${group}`);
  }
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("HTTP cleanup requires the actual granted port.");
  const { createConnection } = await import("node:net");
  await new Promise<void>((resolve,reject) => {
    const socket = createConnection({host:"127.0.0.1",port});
    socket.once("connect",() => { socket.destroy(); reject(new Error("HTTP task port still accepts connections.")); });
    socket.once("error",error => { socket.destroy(); if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") resolve(); else reject(error); });
    socket.setTimeout(1000,() => { socket.destroy(); reject(new Error("HTTP port cleanup did not prove connection refusal.")); });
  });
}

/** The visible decoration must explicitly describe the source-bound external signal. */
export function assertHttpExternalEventLabel(actual: string, action: import("../webuiActionSchema").WebUIAction): void {
  if (action.kind !== "process.signal" || action.payload.signal !== "SIGKILL" || !actual.startsWith("External event: process.signal ")) throw new Error("HTTP external signal lacks its external-event marker.");
  const expected = `External event: ${action.kind} ${JSON.stringify(action.target)} ${JSON.stringify(action.payload)}`;
  if (actual !== expected) throw new Error("HTTP external-event marker differs from its actual source/signal.");
}
