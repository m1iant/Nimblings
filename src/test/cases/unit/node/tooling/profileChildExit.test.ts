import { ChildProcess } from "node:child_process";
import { expect, it, vi } from "vitest";
import { observeProfileChildExit } from "../../../../tooling/audit/profileChildExit";

it("fails a child absent twice even when the child never emits exit", async () => {
 const child = Object.defineProperty(new ChildProcess(), "pid", { value: 123 }) as ChildProcess;
 const log = vi.fn(); const wait = observeProfileChildExit(child, log);
 wait.runnerMissing();
 expect(await wait.result).toBe(1);
 expect(log).toHaveBeenCalledWith(expect.stringContaining("without an exit event"));
});
it.each([0, 7, null])("preserves a received exit result %s", async code => {
 const child = Object.defineProperty(new ChildProcess(), "pid", { value: 123 }) as ChildProcess;
 const log = vi.fn(); const wait = observeProfileChildExit(child, log);
 child.emit("exit", code, code === null ? "SIGTERM" : null);
 wait.runnerMissing();
 expect(await wait.result).toBe(code ?? 1); expect(log).not.toHaveBeenCalled();
});
it("propagates spawn failure without turning it into a missing-exit result", async () => {
 const child = new ChildProcess();
 const wait = observeProfileChildExit(child);
 const error = new Error("spawn failed");
 child.emit("error", error);
 await expect(wait.result).rejects.toBe(error);
});
