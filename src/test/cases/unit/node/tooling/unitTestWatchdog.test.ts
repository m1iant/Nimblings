import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testTime } from "../../../../support/common/testTime";
import { startUnitTestWatchdog } from "../../../../support/common/unitTestWatchdog";

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
const test = { name: "stuck I/O", file: "owned-fixture", previous: ["preceding case"], timeoutMs: 30_000 };
it("takes evidence once at 80% of the effective deadline without scaling it again", async () => {
 vi.useFakeTimers(); vi.stubEnv("NIMBLINGS_TEST_TIME_SCALE", "2");
 const capture = vi.fn(async () => {});
 const stop = startUnitTestWatchdog(test, capture);
 try {
  await vi.advanceTimersByTimeAsync(23_999); expect(capture).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(capture).toHaveBeenCalledExactlyOnceWith(test);
  await vi.advanceTimersByTimeAsync(24_000); expect(capture).toHaveBeenCalledTimes(1);
 } finally { stop(); }
});
it("cancels evidence collection when the test finishes", async () => {
 vi.useFakeTimers(); const capture = vi.fn(async () => {});
 const stop = startUnitTestWatchdog(test, capture); stop();
 await vi.advanceTimersByTimeAsync(600_000); expect(capture).not.toHaveBeenCalled();
});
it("does not turn a diagnostic error into a test failure", async () => {
 vi.useFakeTimers(); vi.stubEnv("NIMBLINGS_TEST_TIME_SCALE", "1");
 const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
 const capture = vi.fn(async () => { throw new Error("sample unavailable"); });
 const stop = startUnitTestWatchdog(test, capture);
 try { await vi.advanceTimersByTimeAsync(24_000); expect(warn).toHaveBeenCalledWith(expect.stringContaining("sample unavailable")); }
 finally { stop(); warn.mockRestore(); }
});

// Re-import the real setup with hook registration intercepted, then feed it this
// runner's actual task (including its effective default/explicit timeout).
for (const mode of ["capture", "explicit", "cancel"] as const) {
it(`wires before/afterEach to ${mode} before this task deadline`, async context => {
 const dir = mkdtempSync(join(tmpdir(), "unit-watchdog-lifecycle-"));
 const artifact = join(dir, "test.json");
 const capture = vi.fn(async (test: unknown) => { writeFileSync(artifact, JSON.stringify(test)); });
 let before!: (context: unknown) => void;
 let after!: () => void;
 vi.useFakeTimers();
 vi.doMock("vitest", () => ({ beforeEach: (fn: typeof before) => { before = fn; }, afterEach: (fn: typeof after) => { after = fn; } }));
 vi.doMock("../../../../support/common/unitTestWatchdog", async importOriginal => {
  const original = await importOriginal<typeof import("../../../../support/common/unitTestWatchdog")>();
  return { ...original, startUnitTestWatchdog: (test: Parameters<typeof original.startUnitTestWatchdog>[0]) => original.startUnitTestWatchdog(test, capture) };
 });
 try {
  vi.resetModules();
  await import("../../../../support/common/unitDiagnostics");
  before(context);
  const at = Math.floor(context.task.timeout * 0.8);
  expect(at).toBeGreaterThan(0); expect(at).toBeLessThan(context.task.timeout);
  if (mode === "cancel") after();
  await vi.advanceTimersByTimeAsync(at - 1);
  expect(existsSync(artifact)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  if (mode !== "cancel") {
   expect(capture).toHaveBeenCalledTimes(1);
   expect(JSON.parse(readFileSync(artifact, "utf8"))).toMatchObject({ name: context.task.name, timeoutMs: context.task.timeout });
  } else expect(existsSync(artifact)).toBe(false);
  await vi.advanceTimersByTimeAsync(context.task.timeout);
  expect(capture).toHaveBeenCalledTimes(mode !== "cancel" ? 1 : 0);
 } finally {
  after?.(); vi.doUnmock("vitest"); vi.doUnmock("../../../../support/common/unit-test-watchdog"); vi.resetModules();
  rmSync(dir, { recursive: true, force: true });
 }
}, mode === "explicit" ? testTime(45_000) : undefined);
}

for (const timeoutMs of [0, Number.POSITIVE_INFINITY]) {
 it(`does not invent a deadline for timeout=${timeoutMs}`, async () => {
  vi.useFakeTimers(); const capture = vi.fn(async () => {});
  const stop = startUnitTestWatchdog({ ...test, timeoutMs }, capture);
  try { await vi.advanceTimersByTimeAsync(600_000); expect(capture).not.toHaveBeenCalled(); }
  finally { stop(); }
 });
}
