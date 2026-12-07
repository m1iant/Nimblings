import { createLiveResourceObservationPump, type LiveResourceObservationPump } from "../../support/harnesses/comprehensive/liveResourceObservation.support";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { createAppServerContextWithoutCaptain, readOperationDetail } from "../../../server";
import { createAINodeExecutionServices } from "../../../execution";
import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelInputItem,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelStreamEvent,
	ModelToolCall,
} from "../../../model";
import {
	type SessionDbHandle,
	closeSessionDb,
	listModelCallsSync,
	listNodeResultsSync,
	listToolInvocationsSync,
	openSessionDb,
	readFlowRun,
} from "../../../storage";
import {
	ShellProcessSupervisor,
	createFileSystemToolHandlers,
	createForegroundRealShellToolHandlers,
} from "../../../tools";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../support";
import { noHostProcesses, persistCompiledGraph } from "../../support/harnesses/flowHarness";
import {
	REPLAY_GIT_CONTROL_OWNER,
} from "../../tooling/replay/engine/replayResourceGitWorktree";
import { requireNativeReplayResourceObserver } from "../../tooling/replay/engine/replayResourceObserver";
import { createReplayFileMutationBoundary } from "../../tooling/replay/engine/replayResourceFileBoundary";
import {
	createReplayResourceScope,
	type ReplayResourceScope,
} from "../../tooling/replay/engine/replayResourceScope";
import type {
	ReplayResourceAttemptOutcome,
	ReplayResourceFinalReport,
	ReplayResourceOwnedPaths,
} from "../../tooling/replay/engine/replayResourceContract";
import { testTime } from "../../support/common/testTime";

const SESSION_ID = "session_comp_python_001";
const GRAPH_VERSION_ID = "graph_version_comp_python_001";
const GRAPH_NODE_ID = "python_repair";
const ACTOR_ID = "actor_captain";
const CONVERSATION_ID = "conversation_comp_python_001";
const CAPTAIN_TURN_ID = "turn_captain_comp_python_001";
const PYTHON_TEST_COMMAND = 'python3 "$TMPDIR/run-observed-test.py"';
const PYTHON_OBSERVATION_WRAPPER = `import os
from pathlib import Path
import runpy
import time

temp = Path(os.environ["TMPDIR"])
(temp / "python-ready").touch()
while not (temp / "python-observed").exists():
    time.sleep(0.01)
runpy.run_path("test_calculator.py", run_name="__main__")
`;
const HANDOFF =
	"Python calculator CLI repaired: the first real Python test run failed, add() was changed from subtraction to addition, and the rerun passed (1 passed).";
const PROMPT = [
	"Build a Python calculator CLI and a dependency-free Python test that checks 2 + 3.",
	"Run the real test, repair the implementation from the observed failure,",
	"rerun the identical test command, and complete only after it passes.",
].join(" ");

const BUGGY_CALCULATOR = `#!/usr/bin/env python3
import argparse


def add(left: int, right: int) -> int:
    return left - right


def main() -> None:
    parser = argparse.ArgumentParser(description="Add two integers")
    parser.add_argument("left", type=int)
    parser.add_argument("right", type=int)
    args = parser.parse_args()
    print(add(args.left, args.right))


if __name__ == "__main__":
    main()
`;

const REPAIRED_CALCULATOR = BUGGY_CALCULATOR.replace(
	"return left - right",
	"return left + right",
);

const PYTHON_TEST_SOURCE = `from pathlib import Path
import subprocess
import sys


PROJECT_ROOT = Path(__file__).resolve().parent


def test_calculator_cli_adds_two_integers() -> None:
    result = subprocess.run(
        [sys.executable, str(PROJECT_ROOT / "calculator.py"), "2", "3"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert result.stderr == ""
    assert result.stdout == "5\\n", f"expected 5, got {result.stdout.strip()}"


if __name__ == "__main__":
    test_calculator_cli_adds_two_integers()
    print("1 passed")
`;

const BUGGY_CALCULATOR_SHA256 = sha256(BUGGY_CALCULATOR);
const REPAIRED_CALCULATOR_SHA256 = sha256(REPAIRED_CALCULATOR);
const PYTHON_TEST_SOURCE_SHA256 = sha256(PYTHON_TEST_SOURCE);

const TOOL_CALL_IDS = {
	createCalculator: "call_comp_python_create_calculator",
	createTest: "call_comp_python_create_test",
	failingTest: "call_comp_python_test_failure",
	repair: "call_comp_python_repair",
	passingTest: "call_comp_python_test_pass",
	complete: "call_comp_python_complete",
} as const;
const CREATE_CHAIN = `${TOOL_CALL_IDS.createCalculator}|${TOOL_CALL_IDS.createTest}`;

describe("COMP-PYTHON-001 focused Python CLI repair", () => {
	it(
		"carries a real Python test failure through File repair, rerun, handoff, and scoped cleanup",
		async () => {
			const fixture = createResourceFixture();
			let scope: ReplayResourceScope | undefined;
			let db: SessionDbHandle | undefined;
			let liveObservationPump: LiveResourceObservationPump | undefined;
			let finalReport: ReplayResourceFinalReport | undefined;
			let bodyError: unknown;
			let cleanupError: unknown;
			let outcome: ReplayResourceAttemptOutcome = "failed";

			try {
				scope = await createReplayResourceScope({
					identity: {
						run_id: "comp-python-001",
						attempt_id: "focused-runtime",
					},
					owned_paths: fixture.owned,
					protected_roots: [
						{ root_id: "fixture_sentinel", path: fixture.protectedRoot },
					],
					git_worktree: {
						repository_root: fixture.repositoryRoot,
						excluded_paths: [],
						control: {
							owner: REPLAY_GIT_CONTROL_OWNER,
							timeout_ms: 30_000,
						},
					},
					observer: requireNativeReplayResourceObserver(),
				});
				const mutationBoundary = await createReplayFileMutationBoundary(
					scope.ownedPaths.workspace,
				);
				await expect(
					mutationBoundary.resolveMutationPath({
						path: "../outside.py",
						cwd: undefined,
						default_cwd: scope.ownedPaths.workspace,
					}),
				).rejects.toMatchObject({ code: "replay_file_path_not_allowed" });

				const observedControls: Array<{
					pid: number;
					process_group_id: number | null;
					isTreeAlive(): boolean;
				}> = [];
				const temp = scope.ownedPaths.tmpdir;
				const ready = join(temp, "python-ready");
				const observed = join(temp, "python-observed");
				writeFileSync(join(temp, "run-observed-test.py"), PYTHON_OBSERVATION_WRAPPER);
				// Wait for a real observation while Python is live, even on a fast host.
				liveObservationPump = createLiveResourceObservationPump(scope, () => {
					if (existsSync(ready) && !existsSync(observed)) writeFileSync(observed, "");
				});
				const scopeObserver = scope.createProcessSpawnObserver();
				const supervisor = new ShellProcessSupervisor({
					killGraceMs: 100,
					spawnObserver: {
						prepareSpawn(input) {
							rmSync(ready, { force: true });
							rmSync(observed, { force: true });
							const prepared = scopeObserver.prepareSpawn(input);
							return {
								...prepared,
								spawned(control) {
									prepared.spawned(control);
									observedControls.push(control);
									liveObservationPump?.start(control);
								},
								exited(control) {
									liveObservationPump?.stop(control.pid);
									prepared.exited?.(control);
								},
							};
						},
					},
				});

				const opened = await openSessionDb({
					session_id: SESSION_ID,
					project_root: scope.ownedPaths.workspace,
					state_dir: scope.ownedPaths.session,
				});
				db = opened.db;
				await persistCompiledGraph(db, GRAPH_VERSION_ID, buildPythonRepairGraph());

				const adapter = new CausalPythonRepairAdapter(scope.ownedPaths.workspace);
				const clock = createDeterministicClock({
					now: "2026-07-20T13:00:00.000Z",
					step_ms: 1,
				});
				const ids = createDeterministicIdSource("comp-python-001");
				const services = createAINodeExecutionServices({
					teammateIdleRuntime: noHostProcesses,
					db,
					ids,
					now: () => clock.tick(),
					model: { provider_id: "fake", model_id: "python-repair" },
					adapter,
					extraHandlers: [
						...createFileSystemToolHandlers({
							defaultCwd: scope.ownedPaths.workspace,
							replayMutationBoundary: mutationBoundary,
						}),
						...createForegroundRealShellToolHandlers({
							defaultCwd: scope.ownedPaths.workspace,
							supervisor,
						}),
					],
				});

				const started = await services.flowRunService.startGraphVersionRun({
					graphVersionId: GRAPH_VERSION_ID,
					clientCommandId: "client_command_comp_python_001",
					requestedBy: {
						actorId: ACTOR_ID,
						conversationId: CONVERSATION_ID,
						turnId: CAPTAIN_TURN_ID,
					},
				});
				const drained = await services.drainSchedulerUntilIdle({
					flowRunId: started.flowRunId,
				});

				if (drained.terminalStatus !== "succeeded") {
					throw new Error(
						`Python repair FlowRun did not succeed: ${JSON.stringify({
							drained,
							flowRun: await readFlowRun(db, started.flowRunId),
							modelCalls: await listModelCallsSync(db, {
								flow_run_id: started.flowRunId,
							}),
							invocations: await listToolInvocationsSync(db, {
								flow_run_id: started.flowRunId,
							}),
						})}`,
					);
				}
				expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
					flow_run_id: started.flowRunId,
					graph_version_id: GRAPH_VERSION_ID,
					status: "succeeded",
					active: false,
				});
				const nodeResults = await listNodeResultsSync(db, started.flowRunId);
				expect(nodeResults).toEqual([
					expect.objectContaining({
						graph_node_id: GRAPH_NODE_ID,
						result_text: HANDOFF,
					}),
				]);

				const modelCalls = await listModelCallsSync(db, {
					flow_run_id: started.flowRunId,
				});
				const invocations = await listToolInvocationsSync(db, {
					flow_run_id: started.flowRunId,
				});
				expect(modelCalls).toHaveLength(5);
				expect(invocations.map((row) => row.tool_id)).toEqual([
					"tool:file.write",
					"tool:file.write",
					"tool:shell.exec",
					"tool:file.update",
					"tool:shell.exec",
					"tool:ai_node.complete",
				]);
				expect(invocations.map((row) => row.source_model_tool_call_id)).toEqual([
					TOOL_CALL_IDS.createCalculator,
					TOOL_CALL_IDS.createTest,
					TOOL_CALL_IDS.failingTest,
					TOOL_CALL_IDS.repair,
					TOOL_CALL_IDS.passingTest,
					TOOL_CALL_IDS.complete,
				]);
				assertLineage(modelCalls, invocations, started.flowRunId);
				expect(invocations[5]).toMatchObject({
					source_model_call_id: modelCalls[4]?.model_call_id,
					source_model_tool_call_id: TOOL_CALL_IDS.complete,
					tool_id: "tool:ai_node.complete",
				});

				expect(adapter.requests).toHaveLength(5);
				const storedRequests = [...adapter.requests];
				expect(toolResults(storedRequests[2]).at(-1)).toMatchObject({
					toolCallId: TOOL_CALL_IDS.failingTest,
					toolId: "tool:shell.exec",
					// A finished command is a result; the model reads the exit code from the text.
					ok: true,
					modelText: expect.stringMatching(/^Exit code: 1\n/),
					structured: {
						command_display: PYTHON_TEST_COMMAND,
						exit_code: 1,
						timed_out: false,
					},
				});
				expect(toolResults(storedRequests[2]).at(-1)?.modelText).toContain(
					"AssertionError",
				);
				expect(toolResults(storedRequests[2]).at(-1)?.contentRefs).toBeUndefined();
				expect(toolResults(storedRequests[4]).at(-1)).toMatchObject({
					toolCallId: TOOL_CALL_IDS.passingTest,
					toolId: "tool:shell.exec",
					ok: true,
					structured: {
						command_display: PYTHON_TEST_COMMAND,
						exit_code: 0,
						timed_out: false,
					},
				});
				expect(toolResults(storedRequests[4]).at(-1)?.modelText).toContain(
					"1 passed",
				);
				expect(toolResults(storedRequests[4]).at(-1)?.contentRefs).toBeUndefined();

				const createdFiles = invocations
					.slice(0, 2)
					.map((row) => record(resultRecord(row.result_json).structured));
				const failingShellResult = resultRecord(invocations[2]?.result_json);
				const updateResult = resultRecord(invocations[3]?.result_json);
				const passingShellResult = resultRecord(invocations[4]?.result_json);
				expect(invocations.slice(0, 2)).toMatchObject([
					{ outcome: "success" },
					{ outcome: "success" },
				]);
				expect(createdFiles.map((file) => file.created)).toEqual([true, true]);
				expect(createdFiles.map((file) => file.path)).toEqual([
					join(scope.ownedPaths.workspace, "calculator.py"),
					join(scope.ownedPaths.workspace, "test_calculator.py"),
				]);
				const createDiffs = createdFiles.map((file) => string(file.diff_inline));
				expect(string(createdFiles[0]?.after_hash)).toBe(
					BUGGY_CALCULATOR_SHA256,
				);
				expect(string(createdFiles[1]?.after_hash)).toBe(PYTHON_TEST_SOURCE_SHA256);

				expect(invocations[2]).toMatchObject({ outcome: "success" });
				expect(failingShellResult.ok).toBe(true);
				const failingShellStructured = record(failingShellResult.structured);
				expect(failingShellStructured).toMatchObject({
					command_display: PYTHON_TEST_COMMAND,
					exit_code: 1,
					timed_out: false,
				});
				const failureText = [
					stringOrEmpty(failingShellStructured.stdout_preview),
					stringOrEmpty(failingShellStructured.stderr_preview),
				].join("\n");
				expect(failureText).toContain("test_calculator_cli_adds_two_integers");
				expect(failureText).toContain("-1");
				expect(failureText).toContain("5");
				expect(failureText).toContain("AssertionError");
				expect(failingShellResult.contentRefs).toBeUndefined();

				expect(invocations[3]).toMatchObject({ outcome: "success" });
				const updateStructured = record(updateResult.structured);
				expect(updateStructured).toMatchObject({
					path: join(scope.ownedPaths.workspace, "calculator.py"),
					replacement_count: 1,
					before_hash: BUGGY_CALCULATOR_SHA256,
					after_hash: REPAIRED_CALCULATOR_SHA256,
				});
				expect(updateStructured.before_hash).not.toBe(
					updateStructured.after_hash,
				);
				const updateDiff = string(updateStructured.diff_inline);

				expect(invocations[4]).toMatchObject({ outcome: "success" });
				expect(passingShellResult.ok).toBe(true);
				expect(record(passingShellResult.structured)).toMatchObject({
					command_display: PYTHON_TEST_COMMAND,
					exit_code: 0,
					timed_out: false,
				});
				expect(stringOrEmpty(passingShellResult.modelText)).toContain("1 passed");
				expect(invocations[5]).toMatchObject({
					outcome: "success",
				});
				expect(resultRecord(invocations[5]?.result_json)).toMatchObject({
					ok: true,
					structured: {
						kind: "ai_node.complete",
						text: HANDOFF,
					},
				});

				const calculatorCreateDiff = createDiffs[0] ?? "";
				const testCreateDiff = createDiffs[1] ?? "";
				expect(calculatorCreateDiff).toContain("+    return left - right");
				expect(testCreateDiff).toContain(
					'+    assert result.stdout == "5\\n"',
				);
				expect(updateDiff).toContain("-    return left - right");
				expect(updateDiff).toContain("+    return left + right");

				expect(
					readFileSync(join(scope.ownedPaths.workspace, "calculator.py"), "utf8"),
				).toBe(REPAIRED_CALCULATOR);
				expect(
					readFileSync(
						join(scope.ownedPaths.workspace, "test_calculator.py"),
						"utf8",
					),
				).toBe(PYTHON_TEST_SOURCE);

				const detailContext = createAppServerContextWithoutCaptain({
					sessionId: SESSION_ID,
					db,
					ids: createDeterministicIdSource("comp-python-detail"),
					now: () => clock.tick(),
					model: { provider_id: "fake", model_id: "python-repair" },
					adapter,
					projectRoot: scope.ownedPaths.workspace,
					shellRuntime: "disabled",
				});
				const details = await Promise.all(
					invocations.slice(0, 5).map((row) =>
						readOperationDetail(detailContext, row.operation_id),
					),
				);
				for (const detail of details.slice(0, 2)) {
					expect(detail).toMatchObject({
						status: "ok",
						detail_kind: "file_change",
						view: { kind: "file_change", change_kind: "write", created: true },
					});
				}
				expect(details[2]).toMatchObject({
					status: "ok",
					detail_kind: "shell",
					view: {
						kind: "shell",
						command: PYTHON_TEST_COMMAND,
					},
				});
				expect(details[3]).toMatchObject({
					status: "ok",
					detail_kind: "file_change",
					view: {
						kind: "file_change",
						change_kind: "update",
						replacements: 1,
					},
				});
				expect(details[4]).toMatchObject({
					status: "ok",
					detail_kind: "shell",
					view: {
						kind: "shell",
						command: PYTHON_TEST_COMMAND,
					},
				});

				await liveObservationPump.stopAndDrain();
				expect(observedControls).toHaveLength(2);
				expect(liveObservationPump.evidence).toHaveLength(2);
				expect(
					liveObservationPump.evidence.map((entry) => ({
						pid: entry.pid,
						process_group_id: entry.process_group_id,
						started_while_alive: entry.started_while_alive,
						completed_while_alive: entry.completed_while_alive,
						clean_completed_while_alive: entry.clean_completed_while_alive,
					})),
				).toEqual(
					observedControls.map((control) => ({
						pid: control.pid,
						process_group_id: control.process_group_id,
						started_while_alive: expect.any(Number),
						completed_while_alive: expect.any(Number),
						clean_completed_while_alive: expect.any(Number),
					})),
				);
				for (const evidence of liveObservationPump.evidence) {
					expect(evidence.started_while_alive).toBeGreaterThan(0);
					expect(evidence.completed_while_alive).toBeGreaterThan(0);
					expect(evidence.clean_completed_while_alive).toBeGreaterThan(0);
				}
				expect(observedControls.every((control) => !control.isTreeAlive())).toBe(
					true,
				);
				outcome = "succeeded";
			} catch (error) {
				bodyError = error;
			} finally {
				try {
					if (liveObservationPump) {
						await liveObservationPump.stopAndDrain();
					}
					if (db) await closeSessionDb(db);
					if (scope) {
						finalReport = await scope.finalize(outcome);
						assertCleanup(finalReport, fixture);
					}
				} catch (error) {
					cleanupError = error;
				} finally {
					rmSync(fixture.parentRoot, { recursive: true, force: true });
				}
			}

			if (bodyError || cleanupError) {
				throw new AggregateError(
					[bodyError, cleanupError].filter((error) => error !== undefined),
					"COMP-PYTHON-001 runtime or cleanup failed",
				);
			}
			expect(finalReport).toMatchObject({
				status: "completed",
				outcome: "succeeded",
				cleanup: { status: "completed", errors: [] },
				ledger: {
					verified: {
						process_scope_empty: true,
						owned_paths_removed: true,
						ports: [],
					},
				},
				violations: [],
			});
			console.info(
				`COMP-PYTHON-001 resource evidence ${JSON.stringify({
					processes: finalReport?.ledger.observed.processes.map((row) => ({
						pid: row.pid,
						process_group_id: row.process_group_id,
						status: row.status,
					})),
					workspace_changes: finalReport?.ledger.observed.workspace_changes,
					live_observations: liveObservationPump?.evidence,
					cleanup: finalReport?.cleanup,
				})}`,
			);
		},
		testTime(60_000),
	);
});

class CausalPythonRepairAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	private readonly seenChains = new Set<string>();
	private readonly seenModelCallIds = new Set<string>();
	private conversationId: string | undefined;

	constructor(private readonly workspace: string) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.assertCommonRequest(input);
		const results = toolResults(input.request);
		const chain = results.map((result) => result.toolCallId).join("|") || "initial";
		if (this.seenChains.has(chain)) {
			throw new Error(`Duplicate Python repair request chain: ${chain}`);
		}
		this.seenChains.add(chain);
		this.requests.push(input.request);

		const toolCalls = this.responseForChain(chain, results);
		for (const toolCall of toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				tool_calls: toolCalls,
				stop_reason: "tool_calls",
			},
		};
	}

	private assertCommonRequest(input: AdapterStreamInput): void {
		assert(input.call_context, "durable call context is required");
		assert(!this.seenModelCallIds.has(input.call_context.model_call_id));
		this.seenModelCallIds.add(input.call_context.model_call_id);
		assert.deepEqual(input.request.model, {
			provider_id: "fake",
			model_id: "python-repair",
		});
		assert.equal(input.request.provenance.session_id, SESSION_ID);
		assert.equal(input.request.provenance.graph_version_id, GRAPH_VERSION_ID);
		assert.equal(input.request.provenance.graph_node_id, GRAPH_NODE_ID);
		const conversationId = input.request.provenance.conversation_id;
		assert(conversationId);
		assert.notEqual(conversationId, CONVERSATION_ID);
		if (this.conversationId === undefined) this.conversationId = conversationId;
		assert.equal(conversationId, this.conversationId);
		assert(input.request.provenance.flow_run_id, "FlowRun provenance is required");
		assert(input.request.provenance.node_run_id, "NodeRun provenance is required");
		assert(input.request.provenance.turn_id, "Turn provenance is required");
		assert(
			input.request.input.some((item) => item.layer === "node_tasks" && item.text.includes(PROMPT)),
			`Python repair prompt is missing from ${JSON.stringify(input.request.input)}`,
		);
		const visibleTools = new Set(input.request.tools?.map((tool) => tool.id));
		for (const toolId of [
			"tool:file.write",
			"tool:file.update",
			"tool:shell.exec",
			"tool:ai_node.complete",
		]) {
			assert(visibleTools.has(toolId), `Missing visible tool ${toolId}`);
		}
	}

	private responseForChain(
		chain: string,
		results: NonNullable<ModelInputItem["tool_result"]>[],
	): ModelToolCall[] {
		switch (chain) {
			case "initial":
				assert.equal(results.length, 0);
				return [
					{
						tool_call_id: TOOL_CALL_IDS.createCalculator,
						tool_id: "tool:file.write",
						arguments_json: { path: "calculator.py", content: BUGGY_CALCULATOR, overwrite: false },
					},
					{
						tool_call_id: TOOL_CALL_IDS.createTest,
						tool_id: "tool:file.write",
						arguments_json: { path: "test_calculator.py", content: PYTHON_TEST_SOURCE, overwrite: false },
					},
				];
			case CREATE_CHAIN:
				this.assertCreateResults(results);
				return [shellToolCall(TOOL_CALL_IDS.failingTest)];
			case `${CREATE_CHAIN}|${TOOL_CALL_IDS.failingTest}`:
				this.assertCreateResults(results);
				this.assertFailingTestResult(results[2]);
				return [{
					tool_call_id: TOOL_CALL_IDS.repair,
					tool_id: "tool:file.update",
					arguments_json: {
						path: "calculator.py",
						expected_sha256: BUGGY_CALCULATOR_SHA256,
						replacements: [
							{
								old_text: "return left - right",
								new_text: "return left + right",
								replace_all: false,
							},
						],
					},
				}];
			case `${CREATE_CHAIN}|${TOOL_CALL_IDS.failingTest}|${TOOL_CALL_IDS.repair}`:
				this.assertFailingTestResult(results[2]);
				this.assertRepairResult(results[3]);
				return [shellToolCall(TOOL_CALL_IDS.passingTest)];
			case `${CREATE_CHAIN}|${TOOL_CALL_IDS.failingTest}|${TOOL_CALL_IDS.repair}|${TOOL_CALL_IDS.passingTest}`:
				this.assertRepairResult(results[3]);
				this.assertPassingTestResult(results[4]);
				return [{
					tool_call_id: TOOL_CALL_IDS.complete,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: HANDOFF },
				}];
			default:
				throw new Error(`Unexpected Python repair request chain: ${chain}`);
		}
	}

	private assertCreateResults(
		results: NonNullable<ModelInputItem["tool_result"]>[],
	): void {
		const created = results.slice(0, 2);
		assert.deepEqual(
			created.map((result) => [result.toolId, result.ok]),
			[["tool:file.write", true], ["tool:file.write", true]],
		);
		const files = created.map((result) => record(result.structured));
		assert.deepEqual(
			files.map((file) => ({ path: file.path, created: file.created })),
			[
				{ path: join(this.workspace, "calculator.py"), created: true },
				{ path: join(this.workspace, "test_calculator.py"), created: true },
			],
		);
		assert(files.every((file) => typeof file.diff_inline === "string"));
		assert.equal(files[0]?.after_hash, BUGGY_CALCULATOR_SHA256);
		assert.equal(files[1]?.after_hash, PYTHON_TEST_SOURCE_SHA256);
	}

	private assertFailingTestResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:shell.exec");
		assert.equal(result.ok, true);
		assert.match(result.modelText ?? "", /^Exit code: 1\n/);
		assert.deepEqual(result.toolArguments, shellArguments());
		const structured = record(result.structured);
		assert.equal(structured.command_display, PYTHON_TEST_COMMAND);
		assert.equal(structured.exit_code, 1);
		assert.equal(structured.timed_out, false);
		const failureText = `${stringOrEmpty(structured.stdout_preview)}\n${stringOrEmpty(
			structured.stderr_preview,
		)}`;
		for (const text of [
			"test_calculator_cli_adds_two_integers",
			"-1",
			"5",
			"AssertionError",
		]) {
			assert(failureText.includes(text), `Missing real Python test failure text: ${text}`);
		}
		assert.equal(result.contentRefs, undefined);
	}

	private assertRepairResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:file.update");
		assert.equal(result.ok, true);
		const structured = record(result.structured);
		assert.equal(structured.path, join(this.workspace, "calculator.py"));
		assert.equal(structured.replacement_count, 1);
		assert.equal(structured.before_hash, BUGGY_CALCULATOR_SHA256);
		assert.equal(structured.after_hash, REPAIRED_CALCULATOR_SHA256);
		assert.equal(typeof structured.diff_inline, "string");
	}

	private assertPassingTestResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:shell.exec");
		assert.equal(result.ok, true);
		assert.deepEqual(result.toolArguments, shellArguments());
		const structured = record(result.structured);
		assert.equal(structured.exit_code, 0);
		assert.equal(structured.timed_out, false);
		assert(stringOrEmpty(structured.stdout_preview).includes("1 passed"));
	}
}

function buildPythonRepairGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode(GRAPH_NODE_ID, {
			context_mode: "fresh",
			label: "Python CLI repair",
			initial_prompt: PROMPT,
		})
		.end("end")
		.edge("e_start_python", "start", GRAPH_NODE_ID)
		.edge("e_python_end", GRAPH_NODE_ID, "end")
		.build();
}

function shellToolCall(toolCallId: string): ModelToolCall {
	return {
		tool_call_id: toolCallId,
		tool_id: "tool:shell.exec",
		arguments_json: shellArguments(),
	};
}

function shellArguments() {
	return {
		command: PYTHON_TEST_COMMAND,
		mode: "foreground",
		timeout_ms: 15_000,
		output_limit: {
			max_stdout_bytes: 64 * 1024,
			max_stderr_bytes: 64 * 1024,
		},
	};
}

function toolResults(
	request: ModelRequest,
): NonNullable<ModelInputItem["tool_result"]>[] {
	return request.input.flatMap((item) =>
		item.kind === "tool_result" && item.tool_result ? [item.tool_result] : [],
	);
}

function assertLineage(
	modelCalls: Awaited<ReturnType<typeof listModelCallsSync>>,
	invocations: Awaited<ReturnType<typeof listToolInvocationsSync>>,
	flowRunId: string,
): void {
	const nodeRunIds = new Set(modelCalls.map((row) => row.node_run_id));
	const turnIds = new Set(modelCalls.map((row) => row.turn_id));
	const conversationId = modelCalls[0]?.conversation_id;
	expect(nodeRunIds.size).toBe(1);
	expect(turnIds.size).toBe(1);
	expect(conversationId).toEqual(expect.any(String));
	expect(conversationId).not.toBe(CONVERSATION_ID);
	expect(new Set(modelCalls.map((row) => row.model_call_id)).size).toBe(5);
	expect(new Set(modelCalls.map((row) => row.operation_id)).size).toBe(5);
	expect(new Set(invocations.map((row) => row.operation_id)).size).toBe(6);
	expect(
		new Set([
			...modelCalls.map((row) => row.operation_id),
			...invocations.map((row) => row.operation_id),
		]).size,
	).toBe(11);
	// Both files are written by the first response, so its two calls share the first model call.
	const sourceCallIndex = [0, 0, 1, 2, 3, 4];
	for (const row of modelCalls) {
		expect(row).toMatchObject({
			flow_run_id: flowRunId,
				graph_version_id: GRAPH_VERSION_ID,
				graph_node_id: GRAPH_NODE_ID,
				conversation_id: conversationId,
			operation_status: "finished",
			outcome: "success",
		});
	}
	for (const [index, row] of invocations.entries()) {
		const source = modelCalls[sourceCallIndex[index] ?? -1];
		expect(row).toMatchObject({
			flow_run_id: flowRunId,
			node_run_id: source?.node_run_id,
				graph_version_id: GRAPH_VERSION_ID,
				graph_node_id: GRAPH_NODE_ID,
				conversation_id: conversationId,
			turn_id: source?.turn_id,
			source_model_call_id: source?.model_call_id,
				operation_status: "finished",
		});
	}
}

function createResourceFixture(): {
	parentRoot: string;
	repositoryRoot: string;
	protectedRoot: string;
	sentinelPath: string;
	owned: ReplayResourceOwnedPaths;
} {
	const parentRoot = mkdtempSync(join(tmpdir(), "nimblings-comp-python-001-"));
	console.info(JSON.stringify({ fixture_root: parentRoot, runner_pid: process.pid, listeners: [] }));
	const protectedRoot = join(parentRoot, "protected");
	mkdirSync(protectedRoot);
	const sentinelPath = join(protectedRoot, "sentinel.txt");
	writeFileSync(sentinelPath, "COMP-PYTHON-001 protected sentinel\n", "utf8");
	return {
		parentRoot,
		repositoryRoot: findRepositoryRoot(import.meta.dirname),
		protectedRoot,
		sentinelPath,
		owned: {
			workspace: join(parentRoot, "workspace"),
			session: join(parentRoot, "session"),
			home: join(parentRoot, "home"),
			tmpdir: join(parentRoot, "tmp"),
		},
	};
}

function findRepositoryRoot(start: string): string {
	let current = start;
	while (current !== dirname(current)) {
		if (existsSync(join(current, ".git"))) return current;
		current = dirname(current);
	}
	throw new Error("Could not locate Nimblings repository root");
}

function assertCleanup(
	report: ReplayResourceFinalReport,
	fixture: ReturnType<typeof createResourceFixture>,
): void {
	assert.equal(report.cleanup.status, "completed");
	assert.deepEqual(report.cleanup.errors, []);
	assert.equal(report.ledger.verified.process_scope_empty, true);
	assert.equal(report.ledger.verified.owned_paths_removed, true);
	assert.deepEqual(report.ledger.verified.ports, []);
	assert.deepEqual(report.ledger.observed.protected_root_changes, []);
	assert.deepEqual(report.violations, []);
	assert.equal(
		readFileSync(fixture.sentinelPath, "utf8"),
		"COMP-PYTHON-001 protected sentinel\n",
	);
	for (const path of Object.values(fixture.owned)) assert.equal(existsSync(path), false);
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function resultRecord(value: unknown): Record<string, unknown> {
	const result = record(value);
	assert.equal(typeof result.ok, "boolean");
	return result;
}

function record(value: unknown): Record<string, unknown> {
	assert(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
	assert(Array.isArray(value));
	return value;
}

function string(value: unknown): string {
	assert.equal(typeof value, "string");
	return value as string;
}

function stringOrEmpty(value: unknown): string {
	return typeof value === "string" ? value : "";
}
