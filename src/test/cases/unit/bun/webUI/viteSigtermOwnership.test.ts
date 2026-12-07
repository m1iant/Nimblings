import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { testTime } from "../../../../support/common/testTime";

// Vite registers its own SIGTERM handler when it runs outside middleware mode and calls process.exit() once its server is closed. The
// launcher's own SIGTERM handler must be the only owner of the exit: the process stays alive while the AppServer is still closing and
// exits with the code product.close() decides.

const HOST = join(import.meta.dirname, "../../../../support/fixtures/webUI/productSlowCloseHost.ts");
const APPSERVER_CLOSE_MS = 3_000;
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the launcher owns SIGTERM, not the embedded Vite server", () => {
	it("keeps the process alive until the AppServer has finished closing, then exits 0", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "nimblings-vite-sigterm-"));
		dirs.push(workspace);
		const child = spawn(process.execPath, [HOST, workspace, String(APPSERVER_CLOSE_MS)], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CI: "true" } });
		children.push(child);
		let output = "";
		child.stdout!.on("data", (chunk) => { output += String(chunk); });
		child.stderr!.on("data", (chunk) => { output += String(chunk); });
		const waitFor = async (condition: () => boolean, label: string, ms: number) => {
			const deadline = Date.now() + ms;
			while (!condition()) {
				if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}. Output:\n${output}`);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		};
		await waitFor(() => output.includes("READY"), "the host to start", 60_000);
		const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
		const sentAt = Date.now();
		child.kill("SIGTERM");
		await waitFor(() => output.includes("APPSERVER_CLOSE_START"), "the AppServer close to begin", 10_000);
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		// Web has had time to close; the AppServer is still busy, so the process must still be there.
		expect(child.exitCode, output).toBeNull();
		expect(output).not.toContain("APPSERVER_CLOSE_DONE");
		expect(await exited).toBe(0);
		expect(output).toContain("APPSERVER_CLOSE_DONE");
		expect(Date.now() - sentAt).toBeGreaterThanOrEqual(APPSERVER_CLOSE_MS);
	}, testTime(90_000));
});
