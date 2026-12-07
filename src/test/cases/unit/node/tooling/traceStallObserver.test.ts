import { describe, expect, it, vi } from "vitest";
import { isRunTrace, playwrightWorkerPids, startTraceStallObserver, TraceStallDetector, type OpenTrace } from "../../../../tooling/audit/traceStallObserver";

const zip: OpenTrace = { pid: 10, fd: "12", path: "/run/.playwright-artifacts-a/a.zip", size: 100, identity: "1:2" };
describe("trace stall observation", () => {
	it("reports once at 20 seconds, rearms on progress and on close/reopen", () => {
		const detector = new TraceStallDetector();
		expect(detector.observe([zip], 0)).toEqual([]);
		expect(detector.observe([zip], 19_999)).toEqual([]);
		expect(detector.observe([zip], 20_000)).toEqual([zip]);
		expect(detector.observe([zip], 40_000)).toEqual([]);
		const progressed = { ...zip, size: 101 };
		expect(detector.observe([progressed], 41_000)).toEqual([]);
		expect(detector.observe([progressed], 61_000)).toEqual([progressed]);
		detector.observe([], 62_000);
		expect(detector.observe([zip], 100_000)).toEqual([]);
		expect(detector.observe([zip], 120_000)).toEqual([zip]);
	});
	it("resets when the same fd/path refers to a different inode", () => {
		const detector = new TraceStallDetector();
		detector.observe([zip], 0);
		const replaced = { ...zip, identity: "1:3" };
		expect(detector.observe([replaced], 19_000)).toEqual([]);
		expect(detector.observe([replaced], 20_000)).toEqual([]);
		expect(detector.observe([replaced], 39_000)).toEqual([replaced]);
	});
	it("restricts paths to this run's temporary or final trace ZIPs", () => {
		expect(isRunTrace("/run", zip.path)).toBe(true);
		expect(isRunTrace("/run", "/run/test/trace.zip")).toBe(true);
		for (const path of ["/run-other/trace.zip", "/else/trace.zip", "/run/a.zip", "/run/.playwright-artifacts-x/a.txt"])
			expect(isRunTrace("/run", path)).toBe(false);
	});
	it("uses full command lines and only workers descended from this runner", () => {
		const ps = "10 1 /a/very/long/bun cli.js\n11 10 /long/bun /a/node_modules/playwright/lib/worker/workerProcessEntry.js\n12 1 bun /a/playwright/lib/worker/workerProcessEntry.js\n13 11 helper";
		expect(playwrightWorkerPids(ps, 10)).toEqual([11]);
	});
});


describe("profile runner independent liveness", () => {
 it("reports a runner missing from two process snapshots even when no exit event arrives", async () => {
  vi.useFakeTimers();
  const onRunnerMissing = vi.fn();
  const input = { runnerPid: 987654321, outputDir: "/unused", evidenceDir: "/unused",
   readProcessList: async () => "1 0 launchd", onRunnerMissing };
  const stop = startTraceStallObserver(input);
  try {
   await vi.advanceTimersByTimeAsync(2_100);
   expect(onRunnerMissing).toHaveBeenCalledTimes(1);
  } finally { await stop(); vi.useRealTimers(); }
 });
});

it("requires consecutive missing snapshots and rearms the count on a live snapshot", async () => {
 vi.useFakeTimers();
 const onRunnerMissing = vi.fn();
 const snapshots = ["1 0 launchd", "123 1 runner", "1 0 launchd", "1 0 launchd"];
 const stop = startTraceStallObserver({ runnerPid: 123, outputDir: "/unused", evidenceDir: "/unused",
  readProcessList: async () => snapshots.shift() ?? "1 0 launchd", onRunnerMissing });
 try {
  await vi.advanceTimersByTimeAsync(2_100); expect(onRunnerMissing).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000); expect(onRunnerMissing).toHaveBeenCalledTimes(1);
 } finally { await stop(); vi.useRealTimers(); }
});

it("reports the pending command and waits for it to settle when stopping", async () => {
 const gate = Promise.withResolvers<string>();
 const stop = startTraceStallObserver({ runnerPid: 123, outputDir: "/unused", evidenceDir: "/unused", readProcessList: () => gate.promise });
 let finished = false;
 const stopping = stop().then(() => { finished = true; });
 expect(stop.status()).toMatchObject({ waiting: "readProcessList" });
 await Promise.resolve(); expect(finished).toBe(false);
 gate.resolve("123 1 runner");
 await stopping; expect(finished).toBe(true);
});
