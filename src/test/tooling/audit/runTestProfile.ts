import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildNimblingsCoverageTestPortfolio } from "../coverage/coverageTestPortfolio";
import { observeProfileChildExit } from "./profileChildExit";
import { startTraceStallObserver } from "./traceStallObserver";

const name = process.argv[2];
if (name !== "replay-offline" && name !== "e2e-general") throw new Error("Select replay-offline or e2e-general");
const portfolio = buildNimblingsCoverageTestPortfolio();
const files = portfolio.profiles[name].test_files;
if (!files.length) throw new Error(`Empty test profile: ${name}`);
const command = name === "e2e-general"
  ? ["./node_modules/@playwright/test/cli.js", "test", "--config", "src/test/tooling/config/playwright.config.ts", "--workers=1", ...files]
  : ["./node_modules/vitest/vitest.mjs", "run", "--config", "src/test/tooling/config/vitest.config.ts", "--fileParallelism=false", ...files];
const args = process.argv.slice(3);
const env = { ...process.env };
const ownedNimblingsHome = mkdtempSync(join(tmpdir(), "nimblings-profile-home-"));
env.NIMBLINGS_HOME = ownedNimblingsHome;
if (name === "e2e-general") {
  env.NIMBLINGS_TEST_RUN_ID ||= `local-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${process.pid}`;
  env.NIMBLINGS_TEST_OUTPUT_DIR ||= `artifacts/test-runs/${env.NIMBLINGS_TEST_RUN_ID}`;
}
const outputArg = args.findLastIndex(arg => arg === "--output" || arg.startsWith("--output="));
const outputDir = resolve(outputArg < 0 ? `${env.NIMBLINGS_TEST_OUTPUT_DIR}/playwright-traces`
  : args[outputArg] === "--output" ? args[outputArg + 1] : args[outputArg].slice("--output=".length));
const child = spawn(process.execPath, [...command, ...args], { stdio: "inherit", env });
const waiting = observeProfileChildExit(child);
const stopReminder = name === "e2e-general" && child.pid ? startTraceStallObserver({
  runnerPid: child.pid, outputDir, onRunnerMissing: waiting.runnerMissing, evidenceDir: resolve(env.NIMBLINGS_TEST_OUTPUT_DIR!, "trace-stalls"),
}) : undefined;
try {
 process.exitCode = await waiting.result;
} finally {
 if (stopReminder) {
  console.info(`[test-profile] stop-reminder-before ${JSON.stringify(stopReminder.status())}`);
  await stopReminder();
  console.info(`[test-profile] stop-reminder-after ${JSON.stringify(stopReminder.status())}`);
 }
 if (ownedNimblingsHome) {
  rmSync(ownedNimblingsHome, { recursive: true, force: true });
 }
}
