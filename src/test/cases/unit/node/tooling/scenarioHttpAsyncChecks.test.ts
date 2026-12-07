import { describe, expect, it } from "vitest";
import { evaluateHttpCheckpoint } from "../../../../tooling/replay/commands/scenarioHttpAsyncChecks";

// These are inputs to the pure validator, not fabricated runtime/database evidence.
const hashes = { "service.py": "a".repeat(64), "tests/test_http_service.py": "b".repeat(64) };
const ids = Array.from({ length: 13 }, (_, index) => `http_service_client.HttpServiceClientTests.test_${String(index).padStart(2,"0")}`);
function completed() {
  return { source_sha256: hashes, case_ids: ids, next_case: 13, passed: [...ids], attempts: [
    { mode: "advance", from: 0, status: "passed", through: 4 },
    { mode: "advance", from: 4, status: "passed", through: 8 },
    { mode: "watch-loss", from: 8, status: "failed", failure: "connection_refused", errno: 61, successful_watch_requests: 1 },
    { mode: "advance", from: 8, status: "passed", through: 10 },
    { mode: "watch-loss", from: 10, successful_watch_requests: 1 } as { mode: string; from: number; status?: string; failure?: string; errno?: number; successful_watch_requests?: number; through?: number },
    { mode: "advance", from: 10, status: "passed", through: 13 },
  ] };
}
describe("HTTP asynchronous checkpoint acceptance", () => {
  it("requires the exact real 4/8/10/13 continuation, one observed loss and one hard-killed watch", () => {
    expect(evaluateHttpCheckpoint(completed(), hashes, ids)).toEqual([]);
  });
  it("rejects skipped or fabricated pass prefixes", () => {
    const value = completed(); value.passed[5] = ids[6]!;
    expect(evaluateHttpCheckpoint(value, hashes, ids)).toContain("exact thirteen-test prefix");
  });
  it("rejects a changed service or test suite", () => {
    const value = completed(); value.source_sha256 = { ...hashes, "service.py": "c".repeat(64) };
    expect(evaluateHttpCheckpoint(value, hashes, ids)).toContain("unchanged application sources");
  });
  it.each([0,1,2,3,4,5])("rejects missing checkpoint attempt %i", index => {
    const value = completed(); value.attempts.splice(index,1);
    expect(evaluateHttpCheckpoint(value, hashes, ids)).not.toEqual([]);
  });
  it("rejects a watch timeout as proof of server loss", () => {
    const value = completed(); value.attempts[2]!.failure = "watch_deadline";
    expect(evaluateHttpCheckpoint(value, hashes, ids)).toContain("real connection-refused failure after the external signal");
  });
  it("rejects loss before a single successful request", () => {
    const value = completed(); value.attempts[2]!.successful_watch_requests = 0;
    expect(evaluateHttpCheckpoint(value, hashes, ids)).toContain("real connection-refused failure after the external signal");
  });
  it("rejects a hard-killed watch that reports its own end or never sampled the server", () => {
    const ended = completed(); ended.attempts[4]!.status = "failed";
    expect(evaluateHttpCheckpoint(ended, hashes, ids)).toContain("hard-killed client left its unfinished checkpoint");
    const unsampled = completed(); unsampled.attempts[4]!.successful_watch_requests = 0;
    expect(evaluateHttpCheckpoint(unsampled, hashes, ids)).toContain("hard-killed client left its unfinished checkpoint");
  });
});

it("rejects a live owned process group and an open loopback port", async () => {
  const {spawn} = await import("node:child_process");
  const {createServer} = await import("node:net");
  const {assertHttpProcessCleanup} = await import("../../../../tooling/replay/commands/scenarioHttpAsyncChecks");
  const {testTime} = await import("../../../../support/common/testTime");
  const server = createServer(socket => socket.end());
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const port = (server.address() as {port:number}).port;
  const child = spawn("python3",["-c","import time;time.sleep(60)"],{detached:true,stdio:"ignore"});
  const exited = new Promise<void>((resolve,reject) => { child.once("close",()=>resolve());child.once("error",reject); });
  try {
    expect(child.pid).toBeGreaterThan(1);
    await expect(assertHttpProcessCleanup([child.pid!],port)).rejects.toThrow("group still alive");
    process.kill(-child.pid!,"SIGKILL"); await exited;
    await expect.poll(() => {try{process.kill(-child.pid!,0);return false;}catch(error){return (error as NodeJS.ErrnoException).code === "ESRCH";}},{timeout:testTime(5000)}).toBe(true);
    await expect(assertHttpProcessCleanup([child.pid!],port)).rejects.toThrow("port still accepts");
    await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    await expect(assertHttpProcessCleanup([child.pid!],port)).resolves.toBeUndefined();
  } finally {
    if(child.pid)try{process.kill(-child.pid,"SIGKILL");}catch(error){if((error as NodeJS.ErrnoException).code!=="ESRCH")throw error;}
    await exited;
    if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

it("requires the actual external signal marker and rejects an ordinary Stop label", async () => {
  const {assertHttpExternalEventLabel} = await import("../../../../tooling/replay/commands/scenarioHttpAsyncChecks");
  const action = { action_id: "http-p2-process-signal",kind:"process.signal" as const,target:{ref:{type:"turn" as const,scope:"for_channel" as const,channel_id:"captain",turn_ordinal:14}},payload:{call_ordinal:2,tool_call_id:"http-p2-server-2",signal:"SIGKILL"},wait_for:{kind:"none" as const},timeout_ms:30000 };
  const label = 'External event: process.signal {"ref":{"type":"turn","scope":"for_channel","channel_id":"captain","turn_ordinal":14}} {"call_ordinal":2,"tool_call_id":"http-p2-server-2","signal":"SIGKILL"}';
  expect(() => assertHttpExternalEventLabel(label,action)).not.toThrow();
  for(const bad of ["", "Stop",label.replace("process.signal","process.stop"),label.replace("server-2","server-1"),label.replace("SIGKILL","SIGTERM")]) expect(() => assertHttpExternalEventLabel(bad,action)).toThrow();
});
