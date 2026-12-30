import { withReplayCliHome } from "./replayCliHome";
import { readAsyncDeskFacts } from "./scenarioAsyncDeskChecks";
import { readBusyBoundary, readBusyTeammateFacts, type BusyBoundaries } from "./scenarioBusyTeammateFacts";
import { evaluateBusyTeammate } from "./scenarioBusyTeammateChecks";
import type { SessionDbHandle } from "../../../../storage";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runReplayCli } from "../engine/cli";
import { executeGalleryReplayAttempt } from "./scenarioGalleryReplay";
import { parseReplayTheme, ReplayWatchController } from "./replayWatch";
import { ScenarioBrowserChecks } from "./scenarioBrowserChecks";
import type { WebUIAction } from "../webuiActionSchema";
import type { ScenarioActionResult } from "../engine/runtime";
import { runScenarioApplicationChecks, assertScenarioApplicationChecks, type ApplicationCheckResult } from "./scenarioApplicationChecks";

import { DEFAULT_SCENARIO_IDS, EXTENDED_SCENARIO_IDS, REGISTERED_SCENARIO_IDS } from "../engine/scenarioInput";

export const SCENARIOS = DEFAULT_SCENARIO_IDS;

/** Preserve the exact policy path across both browser workers and Replay CLI. */
export function scenarioTriggerPolicyArguments(args: ReadonlyMap<string, string>, scenario?: string): string[] {
  if (args.has("--trigger-policy")) return ["--trigger-policy", args.get("--trigger-policy")!];
  if (scenario === "example-2-art-gallery") return ["--trigger-policy", resolve(projectRoot, "src/test/data/scenario-trigger-policies", `${scenario}.json`)];
  return scenario === "example-1-http-server" ? ["--trigger-policy", resolve(projectRoot, "src/test/scenario-provenance/example-1-http-server-triggers.json")] : [];
}

/** The Scenarios one check runs: the whole registry by default, exactly the named one with --scenario. */
export function selectScenarios(selected: string | undefined, group: "default" | "extended" = "default"): readonly string[] {
  if (selected !== undefined && group !== "default") throw new Error("Choose either --scenario or --group.");
  if (selected === undefined) return group === "extended" ? EXTENDED_SCENARIO_IDS : SCENARIOS;
  if (!(REGISTERED_SCENARIO_IDS as readonly string[]).includes(selected)) throw new Error(`Unknown Scenario ${selected}`);
  return [selected];
}
export function planScenarioChecks(selected: string | undefined, states: Readonly<Record<string, string>>, group: "default" | "extended" = "default") {
  const candidates = selectScenarios(selected, group);
  const skipped = selected === undefined && group === "default" ? candidates.filter(id => states[id] === "design_seed").map(scenario => ({ scenario, status: "skipped", reason: "design_seed: no recorded model responses" })) : [];
  return { runnable: candidates.filter(id => !skipped.some(row => row.scenario === id)), skipped };
}
const projectRoot = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));

/** Replay replaces only model replies. UI commands, tools and public reads stay real. */
export async function checkScenarios(argv: readonly string[]) {
  const args = new Map<string, string>();
  const allowed = new Set(["--scenario", "--group", "--viewport", "--artifact-root", "--run-id", "--headless", "--mode", "--input-root", "--theme", "--trigger-policy"]);
  for (let i = 0; i < argv.length; i += 2) {
    if (!allowed.has(argv[i]!) || !argv[i + 1] || args.has(argv[i]!)) throw new Error(`Invalid Scenario check arguments: ${argv[i]}`);
    args.set(argv[i]!, argv[i + 1]!);
  }
  const mode = args.get("--mode") ?? "strict";
  if (mode !== "strict" && mode !== "authoring") throw new Error("Invalid Replay mode");
  const group = args.get("--group") ?? "default";
  if (group !== "default" && group !== "extended") throw new Error("Unknown Scenario group");
  const candidates = selectScenarios(args.get("--scenario"), group);
  const states: Record<string, string> = {};
  for (const id of candidates) states[id] = JSON.parse(await readFile(resolve(args.get("--input-root") ?? resolve(projectRoot, "src/test/data/scenarios"), id, "scenario.json"), "utf8")).input_state;
  const selection = planScenarioChecks(args.get("--scenario"), states, group);
  const scenarios = selection.runnable;
  for (const skipped of selection.skipped) console.log(JSON.stringify(skipped));
  const viewports = args.has("--viewport") ? [args.get("--viewport")!] : ["1200x800", "1440x900"];
  // The theme is a browser-local preset; recordings and replies stay the same.
  const theme = parseReplayTheme(args.get("--theme"));
  const runId = args.get("--run-id") ?? `scenario-check-${theme}-${Date.now()}-${process.pid}`;
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error("Invalid run ID");
  const root = resolve(args.get("--artifact-root") ?? "artifacts/test-runs", runId);
  await mkdir(root, { recursive: true });
  // Each real-runtime/browser case releases its process, module cache and Vite
  // state before the next case starts. Never share a product writer across cases.
  if (scenarios.length * viewports.length > 1) {
    const workers: unknown[] = [];
    const results: unknown[] = [...selection.skipped];
    let exitCode = 0;
    for (const scenario of scenarios) for (const viewport of viewports) {
      const childRunId = `${scenario}-${viewport}-${theme}`;
      const childArgs = [fileURLToPath(import.meta.url), "--scenario", scenario, "--viewport", viewport,
        "--artifact-root", root, "--run-id", childRunId, "--mode", mode, "--theme", theme,
        "--headless", args.get("--headless") ?? "true"];
      if (args.has("--input-root")) childArgs.push("--input-root", args.get("--input-root")!);
      childArgs.push(...scenarioTriggerPolicyArguments(args, scenario));
      const worker = spawn(process.execPath, childArgs, { stdio: "inherit", env: process.env });
      const outcome = await new Promise<{ code: number | null; signal: string | null }>((done, reject) => {
        worker.once("error", reject);
        worker.once("close", (code, signal) => done({ code, signal }));
      });
      workers.push({ scenario, viewport, theme, pid: worker.pid, ...outcome });
      if (outcome.code !== 0) exitCode = outcome.code === 20 && mode === "authoring" && exitCode !== 1 ? 20 : 1;
      try {
        const rows = JSON.parse(await readFile(resolve(root, childRunId, "results.json"), "utf8"));
        if (!Array.isArray(rows) || rows.length !== 1) throw new Error("Missing single-case result");
        results.push(...rows);
        if (outcome.code === 0 && rows[0]?.ok !== true) exitCode = 1;
      } catch (error) {
        exitCode = 1;
        results.push({ scenario, viewport, theme, ok: false, workerFailure: String(error), ...outcome });
      }
      await writeFile(resolve(root, "workers.json"), JSON.stringify(workers, null, 2));
      await writeFile(resolve(root, "results.json"), JSON.stringify(results, null, 2));
    }
    console.log(`Scenario evidence: ${root}. Review then delete this exact task-owned root.`);
    return exitCode;
  }
  const results: unknown[] = [...selection.skipped];
  let failed = false;
  let waiting = false;
  for (const scenario of scenarios) for (const size of viewports) {
    const dimensions = /^(\d+)x(\d+)$/.exec(size);
    if (!dimensions || Number(dimensions[1]) < 320 || Number(dimensions[2]) < 320) throw new Error("Invalid viewport");
    const viewport = { width: Number(dimensions[1]), height: Number(dimensions[2]) };
    const caseId = `${scenario}-${size}-${theme}`;
    const evidence = new ScenarioBrowserChecks(resolve(root, caseId, "browser"), scenario);
    const controller = new ReplayWatchController("fast", projectRoot, { viewport, cacheDir: resolve(evidence.directory, "vite-cache"), headless: args.get("--headless") !== "false", onPage: page => evidence.attach(page) }, theme);
    let result: unknown;
    let browserFailure: string | undefined;
    let currentAction: WebUIAction | undefined;
    let currentActionState: ScenarioActionResult | undefined;
    const recordFailure = (error: unknown) => evidence.recordFailure(error, controller.currentPage, currentAction, currentActionState);
    let application: ApplicationCheckResult | undefined;
    const busyBoundaries: BusyBoundaries = new Map();
    try {
      result = await runReplayCli(mode === "authoring" ? "author" : "strict", ["--scenario", scenario, "--run-id", caseId, "--input-root", args.get("--input-root") ?? resolve(projectRoot, "src/test/data/scenarios"), "--artifact-root", root, ...scenarioTriggerPolicyArguments(args, scenario)], {
        executeAttempt: attempt => {
          const input = attempt as Parameters<typeof executeGalleryReplayAttempt>[0];
          const busyStory = input.scenario_input.scenario.actions.some(action => action.action_id === "wait-busy-background");
          const withReadDb = async <T>(sessionId: string, read: (db: SessionDbHandle) => T): Promise<T> => {
            const { Database } = await import("bun:sqlite");
            const dbPath = resolve(input.binding.owned_paths.session, "sessions", `${sessionId}.sqlite`);
            const sqlite = new Database(dbPath, { readonly: true });
            // The resolver checks the actual Session identity as well as its rows.
            // These callbacks never use the writer/transaction methods.
            const session = { session_id: sessionId, project_root: input.binding.owned_paths.workspace, db_path: dbPath };
            try { return read({ sqlite, session } as unknown as SessionDbHandle); } finally { sqlite.close(); }
          };
          return executeGalleryReplayAttempt({ ...input, test_hooks: {
            execute_action_command: async command => { try {
              if (command.action.kind === "process.stop" && controller.currentPage) {
                const invocation = /\/operations\/([^/]+)\/shell-process\/stop$/.exec(command.request.path)?.[1];
                if (!invocation) throw new Error("Processes Stop has no resolved invocation.");
                await evidence.captureBusyProcess(controller.currentPage, decodeURIComponent(invocation), "busy-process-before-stop");
              }
              const result = await controller.executeActionCommand(command);
              if (command.action.kind === "process.stop" && controller.currentPage) await evidence.capture(controller.currentPage, "busy-process-after-stop");
              return result;
            } catch (error) { browserFailure = recordFailure(error); throw error; } },
            on_action_commanded: (action, state) => { currentAction = action; currentActionState = state; controller.onActionCommanded(action, state); },
            before_replay_response_delivery: call => controller.beforeReplayResponseDelivery(call),
            before_action_boundary: async (action, state) => {
              currentAction = action; currentActionState = state;
              try {
                if (busyStory && state.session_id && (action.kind === "graph.run.start" || action.kind === "conversation.interrupt")) {
                  busyBoundaries.set(action.action_id, { before: await withReadDb(state.session_id, readBusyBoundary) });
                }
                await controller.beforeAction(action, state, input.binding.listener.port, input.scenario_input);
                await evidence.before(action, controller.currentPage, state);
              } catch (error) { browserFailure = recordFailure(error); throw error; }
            },
            after_action_boundary: async (action, state) => {
              currentAction = action; currentActionState = state;
              try {
                await controller.afterAction(action, input.scenario_input.scenario.lifecycle_controls.some(control => (control.kind === "server.restart" || control.kind === "server.sigkill") && control.after_action_id === action.action_id));
                await evidence.after(action, controller.currentPage, controller.currentState);
                if (busyStory && state.session_id && busyBoundaries.has(action.action_id)) {
                  busyBoundaries.get(action.action_id)!.after = await withReadDb(state.session_id, readBusyBoundary);
                }
              } catch (error) { browserFailure = recordFailure(error); throw error; }
            },
            before_product_close: async () => {
              if (!controller.currentPage || !controller.currentState) return;
              try {
                if (!browserFailure && mode === "strict") {
                  if (busyStory) {
                    const facts = await withReadDb(controller.currentState.session_id!, db => readBusyTeammateFacts(db, input.scenario_input, busyBoundaries, evidence.busyRejections));
                    evidence.observations.push({ busyTeammateFacts: facts });
                    await evidence.captureBusyProcess(controller.currentPage, facts.command.launch_invocation, "busy-process-ended");
                    const failures = evaluateBusyTeammate(facts, scenario === "example-4-async-desk"
                      ? { teammate: "editor", reasons: [["turn_running", "background_shell"], ["background_shell"]], stop_source: "shell.stop" }
                      : { teammate: "stockkeeper", reasons: [["background_shell"]], stop_source: "process.stop" });
                    if (failures.length) throw new Error(`Busy Teammate checks failed: ${failures.join(", ")}`);
                    if (scenario === "example-4-async-desk") {
                      const partialPath = resolve(input.binding.owned_paths.workspace, "out/wordcount.txt");
                      const partial = await readFile(partialPath, "utf8");
                      await writeFile(resolve(evidence.directory, "wordcount-partial.txt"), partial);
                      for (const file of ["check-1.md", "check-2.md"]) {
                        await writeFile(resolve(evidence.directory, file), await readFile(resolve(input.binding.owned_paths.workspace, "checks", file)));
                      }
                      // Supplement the product's ended-process page with the actual
                      // generated file, not an HTML reconstruction of its rows.
                      const output = await controller.currentPage.context().newPage();
                      try { await output.goto(pathToFileURL(partialPath).href); await evidence.capture(output, "native-wordcount-partial"); }
                      finally { await output.close(); }
                    }
                  }
                  let asyncDeskFacts: ReturnType<typeof readAsyncDeskFacts> | undefined;
                  if (scenario === "example-4-async-desk") {
                    const { Database } = await import("bun:sqlite");
                    const db = new Database(resolve(input.binding.owned_paths.session, "sessions", `${controller.currentState.session_id}.sqlite`), { readonly: true });
                    try { asyncDeskFacts = readAsyncDeskFacts({ sqlite: db }, input.binding.owned_paths.workspace, input.scenario_input.scenario.workspace); } finally { db.close(); }
                  }
                  await evidence.final(controller.currentPage, controller.currentState, asyncDeskFacts);
                  application = await runScenarioApplicationChecks({
                    scenarioId: scenario, workspace: input.binding.owned_paths.workspace,
                    artifactRoot: resolve(root, caseId, "application"),
                    viewport, context: controller.currentPage.context(),
                  });
                  assertScenarioApplicationChecks(application);
                }
              } catch (error) { browserFailure = evidence.recordFailure(error, controller.currentPage); }
              if (browserFailure) await evidence.capture(controller.currentPage, "failure");
              await controller.close();
            },
          } });
        },
      });
    } catch (error) { browserFailure ??= recordFailure(error); }
    finally { await controller.close(); }
    const ok = Boolean((result as { ok?: boolean } | undefined)?.ok) && !browserFailure;
    const authoringWaiting = mode === "authoring" && !browserFailure && (result as { exit_code?: number } | undefined)?.exit_code === 20;
    waiting ||= authoringWaiting;
    failed ||= !ok && !authoringWaiting;
    const record = { scenario, viewport, theme, ok, runtime: result, browserFailure, application, visualReview: "pending" };
    results.push(record);
    await evidence.save(record);
    console.log(JSON.stringify({ scenario, viewport, theme, ok, failure: (result as { failure_code?: string } | undefined)?.failure_code, browserFailure }));
  }
  await writeFile(resolve(root, "results.json"), JSON.stringify(results, null, 2));
  console.log(`Scenario evidence: ${root}. Review then delete this exact task-owned root.`);
  return failed ? 1 : waiting ? 20 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await withReplayCliHome(() => checkScenarios(process.argv.slice(2)));
}
