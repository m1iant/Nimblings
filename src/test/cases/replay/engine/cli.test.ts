import { loadScenarioInput } from "../../../tooling/replay/engine/scenarioInput";
import { triggerSourceInputDigest, triggerSourceCompatibilityEnabled } from "../../../tooling/replay/engine/triggerSourceCompat";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildLinearDraftGraph } from "../../../support";
import {
	runReplayCli,
	type ReplayAttemptResult,
	type ReplayResourceBackend,
} from "../../../tooling/replay/engine/cli";
import type { ReplayResourceFinalReport } from "../../../tooling/replay/engine/replayResourceContract";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("REPLAY-002 normalized author/strict CLI", () => {
	it("requires an explicit author-only takeover flag before granting checkpoint takeover capability", async () => {
		const fixture = writeNormalizedInput("authoring"), runId = "run_checkpoint_takeover_cli";
		const args = ["--scenario", "example-3-parallel-audit", "--run-id", runId, "--input-root", fixture.inputRoot, "--artifact-root", fixture.artifactRoot];
		const directory = join(fixture.root, "checkpoint");
		const executeAttempt = vi.fn(async (): Promise<ReplayAttemptResult> => ({ status: "checkpoint_saved", checkpoint_directory: directory, causal_report: { ...causalReport(false, runId), result: "incomplete" } }));
		expect(await runReplayCli("author", [...args, "--checkpoint-out", directory, "--checkpoint-after-response", "2", "--checkpoint-allow-takeover", "true"], {
			resourceBackend: fakeBackend(vi.fn(async () => cleanReport(runId, `attempt_${runId}`))), executeAttempt,
		})).toMatchObject({ ok: true, phase: "checkpoint_saved" });
		expect(executeAttempt).toHaveBeenCalledWith(expect.objectContaining({ author_checkpoint: expect.objectContaining({ allow_takeover: true }) }));
		for (const flags of [["--checkpoint-allow-takeover", "true"], ["--checkpoint-out", directory, "--checkpoint-after-response", "2", "--checkpoint-allow-takeover", "false"]]) {
			expect(await runReplayCli("author", [...args, ...flags])).toMatchObject({ phase: "arguments", failure_code: "invalid_arguments" });
		}
		expect(await runReplayCli("strict", [...args, "--checkpoint-out", directory, "--checkpoint-after-response", "2", "--checkpoint-allow-takeover", "true"])).toMatchObject({ phase: "arguments", failure_code: "invalid_arguments" });
	});

	it("passes author checkpoint options through, returns saved without a causal PASS, and refuses incompatible flags", async () => {
		const fixture = writeNormalizedInput("authoring"), runId = "run_checkpoint_cli";
		const args = ["--scenario", "example-3-parallel-audit", "--run-id", runId, "--input-root", fixture.inputRoot, "--artifact-root", fixture.artifactRoot];
		const directory = join(fixture.root, "checkpoint");
		const executeAttempt = vi.fn(async (): Promise<ReplayAttemptResult> => ({ status: "checkpoint_saved", checkpoint_directory: directory, causal_report: { ...causalReport(false, runId), result: "incomplete" } }));
		const saved = await runReplayCli("author", [...args, "--checkpoint-out", directory, "--checkpoint-after-response", "2", "--checkpoint-after-action", "captain-prompt-01"], {
			resourceBackend: fakeBackend(vi.fn(async () => cleanReport(runId, `attempt_${runId}`))), executeAttempt,
		});
		expect(saved).toMatchObject({ ok: true, phase: "checkpoint_saved", checkpoint_directory: directory, exit_code: 0 });
		expect(saved.causal_report?.ok).not.toBe(true);
		expect(executeAttempt).toHaveBeenCalledWith(expect.objectContaining({ author_checkpoint: { kind: "save", directory, after_responses: 2, after_action_id: "captain-prompt-01" } }));
		for (const flags of [["--checkpoint-out", directory], ["--checkpoint-after-response", "2"], ["--checkpoint-out", directory, "--checkpoint-after-response", "1.5"], ["--checkpoint-out", directory, "--checkpoint-after-response", "2", "--resume-checkpoint", directory]]) {
			expect(await runReplayCli("author", [...args, ...flags])).toMatchObject({ phase: "arguments", failure_code: "invalid_arguments" });
		}
	});

	it("validates opt-in trigger policy before acquiring resources and persists the exact policy/audit", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const input = loadScenarioInput(join(fixture.inputRoot, "example-3-parallel-audit"));
		const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(input), captain_user_turns: [{ source_action_id: "captain-prompt-01", message_entry_id: "message-captain-1", conversation_channel: "captain", turn_kind: "user" }], inserted_turns: [] };
		const policyPath = join(fixture.root, "trigger-policy.json");
		const args = ["--scenario", "example-3-parallel-audit", "--run-id", "run_trigger_cli", "--input-root", fixture.inputRoot, "--artifact-root", fixture.artifactRoot, "--trigger-policy", policyPath];
		const finalize = vi.fn(async () => cleanReport("run_trigger_cli", "attempt_run_trigger_cli"));
		const backend = fakeBackend(finalize);
		const executeAttempt = vi.fn(async ({ scenario_input: scenarioInput }: { scenario_input: typeof input }): Promise<ReplayAttemptResult> => {
			expect(triggerSourceCompatibilityEnabled(scenarioInput)).toBe(true);
			return { status: "completed", causal_report: causalReport(true, "run_trigger_cli") };
		});
		writeFileSync(policyPath, JSON.stringify({ ...policy, input_sha256: "0".repeat(64) }));
		expect(await runReplayCli("strict", args, { resourceBackend: backend, executeAttempt })).toMatchObject({ failure_code: "trigger_source_policy_invalid" });
		expect(finalize).not.toHaveBeenCalled(); expect(executeAttempt).not.toHaveBeenCalled();
		writeFileSync(policyPath, JSON.stringify(policy));
		expect(await runReplayCli("strict", args, { resourceBackend: backend, executeAttempt })).toMatchObject({ ok: true });
		const artifacts = join(fixture.artifactRoot, "run_trigger_cli", "example-3-parallel-audit");
		expect(JSON.parse(readFileSync(join(artifacts, "trigger-source-policy.json"), "utf8"))).toEqual(policy);
		expect(JSON.parse(readFileSync(join(artifacts, "trigger-source-audit.json"), "utf8"))).toEqual([]);
		expect(triggerSourceCompatibilityEnabled(input)).toBe(false);
	});

	it("author mode loads only the two-file normalized input, finalizes cleanup, preserves waiting exit 20, and never reports PASS", async () => {
		const fixture = writeNormalizedInput("design_seed");
		const finalize = vi.fn(async () => cleanReport(
			"run_author_360",
			"attempt_run_author_360",
			{ outcome: "failed" },
		));
		const backend = fakeBackend(finalize);
		const executeAttempt = vi.fn(async (): Promise<ReplayAttemptResult> => ({
			status: "authoring_waiting_response",
			waiting: {
				schema_version: 1,
				status: "authoring_waiting_response",
				code: "AUTHORING_WAITING_RESPONSE",
				exit_code: 20,
				message: "Authoring stopped at the exact next missing model response; this is not a Replay PASS.",
				scenario_id: "example-3-parallel-audit",
				coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
				channel_kind: "captain",
				actual_request: {},
				visible_tools: [],
				output_contract: {},
				verified_prior_runtime_facts: "none",
			},
			causal_report: causalReport(false, "run_author_360"),
		}));

		const terminal = await runReplayCli("author", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_author_360",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], { resourceBackend: backend, executeAttempt });

		expect(terminal).toMatchObject({
			command: "replay:author",
			ok: false,
			phase: "authoring_waiting_response",
			exit_code: 20,
			failure_code: "AUTHORING_WAITING_RESPONSE",
		});
		expect(terminal).not.toHaveProperty("result", "PASS");
		expect(executeAttempt).toHaveBeenCalledTimes(1);
		expect(finalize).toHaveBeenCalledWith("failed");
	});

	it("passes the loaded Scenario loopback-port count into resource acquisition", async () => {
		const fixture = writeNormalizedInput("design_seed", 1);
		const finalize = vi.fn(async () => cleanReport(
			"run_author_port_count_565",
			"attempt_run_author_port_count_565",
			{ outcome: "failed" },
		));
		const backend = fakeBackend(finalize);
		const acquire = vi.spyOn(backend, "acquire");

		await runReplayCli("author", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_author_port_count_565",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: backend,
			executeAttempt: async () => ({
				status: "authoring_waiting_response",
				waiting: {
					schema_version: 1,
					status: "authoring_waiting_response",
					code: "AUTHORING_WAITING_RESPONSE",
					exit_code: 20,
					message: "Authoring stopped at the exact next missing model response; this is not a Replay PASS.",
					scenario_id: "example-3-parallel-audit",
					coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
					channel_kind: "captain",
					actual_request: {},
					visible_tools: [],
					output_contract: {},
					verified_prior_runtime_facts: "none",
				},
				causal_report: causalReport(false, "run_author_port_count_565"),
			}),
		});

		expect(acquire).toHaveBeenCalledWith({
			run_id: "run_author_port_count_565",
			scenario_id: "example-3-parallel-audit",
			mode: "replay",
			artifact_root: fixture.artifactRoot,
			requested_loopback_ports: 1,
		});
	});

	it("passes the explicit project Playwright opt-in without changing default acquisition", async () => {
		const fixture = writeNormalizedInput(
			"design_seed",
			0,
			"project_playwright",
		);
		const finalize = vi.fn(async () => cleanReport(
			"run_author_project_playwright",
			"attempt_run_author_project_playwright",
			{ outcome: "failed" },
		));
		const backend = fakeBackend(finalize);
		const acquire = vi.spyOn(backend, "acquire");

		await runReplayCli("author", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_author_project_playwright",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: backend,
			executeAttempt: async () => ({
				status: "authoring_waiting_response",
				waiting: {
					schema_version: 1,
					status: "authoring_waiting_response",
					code: "AUTHORING_WAITING_RESPONSE",
					exit_code: 20,
					message: "Authoring stopped at the exact next missing model response; this is not a Replay PASS.",
					scenario_id: "example-3-parallel-audit",
					coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
					channel_kind: "captain",
					actual_request: {},
					visible_tools: [],
					output_contract: {},
					verified_prior_runtime_facts: "none",
				},
				causal_report: causalReport(
					false,
					"run_author_project_playwright",
				),
			}),
		});

		expect(acquire).toHaveBeenCalledWith({
			run_id: "run_author_project_playwright",
			scenario_id: "example-3-parallel-audit",
			mode: "replay",
			artifact_root: fixture.artifactRoot,
			requested_loopback_ports: 0,
			browser_runtime: "project_playwright",
		});
	});

	it("does not enter model or tool execution when opted-in runtime acquisition fails", async () => {
		const fixture = writeNormalizedInput(
			"design_seed",
			0,
			"project_playwright",
		);
		const acquire = vi.fn(async () => {
			throw new Error("private runtime source detail");
		});
		const executeAttempt = vi.fn();
		const terminal = await runReplayCli("author", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_author_project_playwright_unavailable",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: {
				preflight: () => ({ status: "supported" }),
				acquire,
			},
			executeAttempt,
		});

		expect(terminal).toMatchObject({
			ok: false,
			phase: "sandbox_acquisition",
			failure_code: "replay_resource_backend_acquisition_failed",
		});
		expect(acquire).toHaveBeenCalledTimes(1);
		expect(executeAttempt).not.toHaveBeenCalled();
	});

	it("author mode finalizes a fully consumed completed attempt as succeeded", async () => {
		const fixture = writeNormalizedInput("authoring");
		const finalize = vi.fn(async () => cleanReport(
			"run_author_complete_560",
			"attempt_run_author_complete_560",
		));
		const terminal = await runReplayCli("author", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_author_complete_560",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: fakeBackend(finalize),
			executeAttempt: async () => ({
				status: "completed",
				causal_report: causalReport(true, "run_author_complete_560"),
			}),
		});

		expect(terminal).toMatchObject({
			ok: true,
			phase: "completed",
			exit_code: 0,
		});
		expect(finalize).toHaveBeenCalledWith("succeeded");
	});

	it("returns exit 1 when response_missing is accompanied by an independent causal failure", async () => {
		const fixture = writeNormalizedInput("design_seed");
		const runId = "run_author_failure_precedence_366";
		const report = causalReport(false, runId);
		const executeAttempt = vi.fn(async (): Promise<ReplayAttemptResult> => ({
			status: "authoring_waiting_response",
			waiting: {
				schema_version: 1,
				status: "authoring_waiting_response",
				code: "AUTHORING_WAITING_RESPONSE",
				exit_code: 20,
				message: "Authoring stopped at the exact next missing model response; this is not a Replay PASS.",
				scenario_id: "example-3-parallel-audit",
				coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
				channel_kind: "captain",
				actual_request: {},
				visible_tools: [],
				output_contract: {},
				verified_prior_runtime_facts: "none",
			},
			causal_report: {
				...report,
				links: [...report.links, {
					link_id: "independent-oracle-failure",
					link_kind: "expected_oracle_isolation",
					applicability: "implied",
					source: { kind: "acceptance_oracle", id: "structure" },
					target: { kind: "runtime_writers", id: "product" },
					status: "failed",
					failure_code: "expected_oracle_scan_limit",
					evidence_event_seq: null,
				}],
				failures: ["response_missing", "causal_link_failed"],
			},
		}));
		const terminal = await runReplayCli("author", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", runId,
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: fakeBackend(vi.fn(async () => cleanReport(
				runId,
				`attempt_${runId}`,
				{ outcome: "failed" },
			))),
			executeAttempt,
		});

		expect(terminal).toMatchObject({
			ok: false,
			exit_code: 1,
			phase: "validation",
		});
	});

	it("classifies an execution throw as runtime failure when failed-outcome cleanup is exact and clean", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const runId = "run_execution_throw_clean_780";
		const attemptId = `attempt_${runId}`;
		const finalize = vi.fn(async () =>
			cleanReport(runId, attemptId, { outcome: "failed" })
		);
		const executeAttempt = vi.fn(async () => {
			throw new Error("private runtime failure");
		});

		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", runId,
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: fakeBackend(finalize),
			executeAttempt,
		});

		expect(terminal).toMatchObject({
			command: "replay:run",
			ok: false,
			exit_code: 1,
			phase: "runtime_action",
			failure_code: "normalized_runtime_failed",
			cleanup_validation: {
				ok: true,
				failure_code: null,
				attempt_id: attemptId,
			},
		});
		expect(executeAttempt).toHaveBeenCalledTimes(1);
		expect(finalize).toHaveBeenCalledWith("failed");
		const diagnostic = JSON.parse(readFileSync(
			join(
				fixture.artifactRoot,
				runId,
				"example-3-parallel-audit",
				"runtime-error.json",
			),
			"utf8",
		)) as Record<string, unknown>;
		expect(diagnostic).toEqual({
			schema_version: 1,
			error_name: "Error",
			error_code: null,
			message_length: 23,
			message_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		expect(diagnostic).not.toHaveProperty("message");
		expect(diagnostic).not.toHaveProperty("stack");
	});

	it("finalizes failed cleanup when diagnostic normalization and persistence both fail", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const runId = "run_execution_throw_hostile_diagnostic_781";
		const attemptId = `attempt_${runId}`;
		const finalize = vi.fn(async () =>
			cleanReport(runId, attemptId, { outcome: "failed" })
		);
		const hostile = new Proxy(Object.create(null) as Record<string, unknown>, {
			get() {
				throw new Error("hostile diagnostic getter");
			},
			getPrototypeOf() {
				throw new Error("hostile diagnostic prototype");
			},
		});
		const executeAttempt = vi.fn(async (input: {
			artifact_directory: string;
		}) => {
			mkdirSync(join(input.artifact_directory, "runtime-error.json"));
			throw hostile;
		});

		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", runId,
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: fakeBackend(finalize),
			executeAttempt,
		});

		expect(terminal).toMatchObject({
			command: "replay:run",
			ok: false,
			exit_code: 1,
			phase: "runtime_action",
			failure_code: "normalized_runtime_failed",
			cleanup_validation: {
				ok: true,
				failure_code: null,
				attempt_id: attemptId,
			},
		});
		expect(executeAttempt).toHaveBeenCalledTimes(1);
		expect(finalize).toHaveBeenCalledWith("failed");
		expect(readFileSync(
			join(
				fixture.artifactRoot,
				runId,
				"example-3-parallel-audit",
				"resource-cleanup.json",
			),
			"utf8",
		)).toContain(`"attempt_id": "${attemptId}"`);
	});

	it("strict mode cannot remain ok when exact resource cleanup fails", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const failedCleanup = cleanReport("run_strict_360", "attempt_run_strict_360", {
			cleanupFailure: true,
		});
		const backend = fakeBackend(vi.fn(async () => failedCleanup));
		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_strict_360",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: backend,
			executeAttempt: async () => ({
				status: "completed",
				causal_report: causalReport(true, "run_strict_360"),
			}),
		});

		expect(terminal).toMatchObject({
			command: "replay:run",
			ok: false,
			exit_code: 1,
			phase: "sandbox_finalize",
			failure_code: "replay_resource_cleanup_failed",
		});
		expect(terminal.cleanup_validation).toMatchObject({ ok: false });
	});

	it("retains separate execution diagnostics and cleanup evidence when both fail", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const runId = "run_dual_execution_cleanup_failure";
		const attemptId = `attempt_${runId}`;
		const message = "private execution failure before resource cleanup";
		const finalize = vi.fn(async () => cleanReport(runId, attemptId, {
			outcome: "failed",
			cleanupFailure: true,
		}));
		const executeAttempt = vi.fn(async () => {
			throw Object.assign(new Error(message), { code: "controlled_execution_failure" });
		});
		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", runId,
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], { resourceBackend: fakeBackend(finalize), executeAttempt });

		expect(terminal).toMatchObject({
			ok: false,
			exit_code: 1,
			phase: "sandbox_finalize",
			failure_code: "replay_resource_cleanup_failed",
			cleanup_validation: { ok: false },
		});
		expect(executeAttempt).toHaveBeenCalledTimes(1);
		expect(finalize).toHaveBeenCalledExactlyOnceWith("failed");
		const artifactPath = join(fixture.artifactRoot, runId, "example-3-parallel-audit");
		const diagnostic = JSON.parse(readFileSync(join(artifactPath, "runtime-error.json"), "utf8"));
		expect(diagnostic).toEqual({
			schema_version: 1,
			error_name: "Error",
			error_code: "controlled_execution_failure",
			message_length: message.length,
			message_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
		});
		expect(JSON.stringify(diagnostic)).not.toContain(message);
		const cleanup = JSON.parse(readFileSync(join(artifactPath, "resource-cleanup.json"), "utf8"));
		expect(cleanup).toMatchObject({
			identity: { run_id: runId, attempt_id: attemptId },
			outcome: "failed",
			cleanup: {
				status: "completed_with_failures",
				errors: [{ component: "owned_path", path_kind: "workspace", code: "owned_path_remove_failed" }],
			},
		});
	});

	it.each([
		{ flag: "--run-id", value: ".." },
		{ flag: "--run-id", value: "../outside" },
		{ flag: "--scenario", value: ".." },
		{ flag: "--scenario", value: "../outside" },
	])("rejects traversal in $flag=$value before resource acquisition or execution", async ({ flag, value }) => {
		const fixture = writeNormalizedInput("strict_ready");
		const backend = fakeBackend(vi.fn());
		const preflight = vi.spyOn(backend, "preflight");
		const acquire = vi.spyOn(backend, "acquire");
		const executeAttempt = vi.fn();
		const terminal = await runReplayCli("strict", [
			"--scenario", flag === "--scenario" ? value : "example-3-parallel-audit",
			"--run-id", flag === "--run-id" ? value : "run_traversal_rejected",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], { resourceBackend: backend, executeAttempt });

		expect(terminal).toMatchObject({ ok: false, exit_code: 1, phase: "arguments", failure_code: "invalid_arguments" });
		expect(preflight).not.toHaveBeenCalled();
		expect(acquire).not.toHaveBeenCalled();
		expect(executeAttempt).not.toHaveBeenCalled();
	});

	it("strict mode rejects an ok-shaped causal report with zero derived non-cleanup links", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const backend = fakeBackend(vi.fn(async () => cleanReport(
			"run_zero_links_360",
			"attempt_run_zero_links_360",
		)));
		const shaped = causalReport(true, "run_zero_links_360");
		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_zero_links_360",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: backend,
			executeAttempt: async () => ({
				status: "completed",
				causal_report: { ...shaped, links: [] },
			}),
		});

		expect(terminal).toMatchObject({
			ok: false,
			exit_code: 1,
			phase: "validation",
			failure_code: "causal_validation_failed",
		});
	});

	it("strict mode exits zero only with nonempty derived causality and exact clean scope", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const backend = fakeBackend(vi.fn(async () => cleanReport(
			"run_strict_complete_360",
			"attempt_run_strict_complete_360",
		)));
		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_strict_complete_360",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: backend,
			executeAttempt: async () => ({
				status: "completed",
				causal_report: causalReport(true, "run_strict_complete_360"),
			}),
		});

		expect(terminal).toMatchObject({
			ok: true,
			exit_code: 0,
			phase: "completed",
			failure_code: null,
			cleanup_validation: { ok: true },
		});
	});

	it("rejects a malformed final resource report before normalization or apparent strict success", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		const malformed = structuredClone(cleanReport(
			"run_malformed_report_363",
			"attempt_run_malformed_report_363",
		)) as unknown as Record<string, unknown>;
		delete malformed.automatic_llm_retry;
		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_malformed_report_363",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: fakeBackend(vi.fn(async () =>
				malformed as unknown as ReplayResourceFinalReport
			)),
			executeAttempt: async () => ({
				status: "completed",
				causal_report: causalReport(true, "run_malformed_report_363"),
			}),
		});

		expect(terminal).toMatchObject({
			ok: false,
			phase: "sandbox_finalize",
			failure_code: "replay_resource_cleanup_failed",
		});
	});

	it("does not fall back to historical input when normalized files are malformed", async () => {
		const fixture = writeNormalizedInput("strict_ready");
		writeFileSync(
			join(fixture.inputRoot, "example-3-parallel-audit", "scenario.json"),
			"{not-json\n",
			"utf8",
		);
		const backend = fakeBackend(vi.fn());
		const acquire = vi.spyOn(backend, "acquire");
		const executeAttempt = vi.fn();
		const terminal = await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit",
			"--run-id", "run_malformed_360",
			"--input-root", fixture.inputRoot,
			"--artifact-root", fixture.artifactRoot,
		], {
			resourceBackend: backend,
			executeAttempt,
		});

		expect(terminal.ok).toBe(false);
		expect(terminal.phase).toBe("scenario_load");
		expect(acquire).not.toHaveBeenCalled();
		expect(executeAttempt).not.toHaveBeenCalled();
	});

	it("rejects the removed historical flag before resource acquisition or execution", async () => {
		const backend = fakeBackend(vi.fn());
		const preflight = vi.spyOn(backend, "preflight");
		const acquire = vi.spyOn(backend, "acquire");
		const executeAttempt = vi.fn();
		const terminal = await runReplayCli("strict", [
			"--historical",
			"--scenario", "example-3-parallel-audit",
			"--run-id", "historical",
		], { resourceBackend: backend, executeAttempt });
		expect(terminal).toMatchObject({ ok: false, phase: "arguments", exit_code: 1, failure_code: "invalid_arguments" });
		expect(preflight).not.toHaveBeenCalled();
		expect(acquire).not.toHaveBeenCalled();
		expect(executeAttempt).not.toHaveBeenCalled();
	});
});

describe("current Replay command and source boundaries", () => {
	it("registers exactly the current Replay scripts and their command entrypoints", () => {
		const scripts = JSON.parse(readFileSync(resolve("package.json"), "utf8")).scripts as Record<string, string>;
		const entries: Record<string, string> = {
			"replay:author": "replayAuthor.ts",
			"replay:finalize": "replayFinalize.ts",
			"replay:run": "replayRun.ts",
			"replay:watch": "replayWatch.ts",
			"replay:all": "replayAll.ts",
			"replay:requests:export": "replayRequestExport.ts",
			"replay:requests:user-messages": "replayUserMessages.ts",
			"replay:requests:diff": "replayRequestDiff.ts",
		};
		expect(Object.keys(scripts).filter((name) => name.startsWith("replay:")).sort()).toEqual(Object.keys(entries).sort());
		for (const [name, entry] of Object.entries(entries)) {
			expect(scripts[name]).toMatch(new RegExp(`(?:^|\\s)bun src/test/tooling/replay/commands/${entry.replace(".", "\\.")}$`));
		}
		expect(scripts["test:scenarios"]).toMatch(/(?:^|\s)bun src\/test\/tooling\/replay\/commands\/scenarioCheck\.ts$/u);
		expect(scripts).not.toHaveProperty("test:scenario-recordings");
		expect(scripts).not.toHaveProperty("test:web:scenarios");
	});

	it("recursively scans every Replay TypeScript source and detects forbidden runtime forgery examples", () => {
		const files = replayTypeScriptFiles(resolve("src/test/tooling/replay"));
		expect(files.length).toBeGreaterThan(0);
		expect(scanReplaySourceBoundaries(files.map((path) => ({ path, source: readFileSync(path, "utf8") })))).toEqual([]);
		const badSources = [
			"appendRuntimeEvent(db, event)",
			"appendEventsThroughEventLimit(db, events)",
			"const source = sandbox_fixture_operations;",
			'import { append } from "../../storage/eventWriter";',
			'import { project } from "../../storage/projectors/runtime";',
			"scheduler.kick()",
			"model_output_recorded_only: true",
			"safe_tool_calls_use_normal_runtime: true",
			"dangerous_actions_fake_or_sandboxed: true",
		].map((source, index) => ({ path: `src/test/tooling/replay/nested/late-helper-${index}.ts`, source }));
		const hits = scanReplaySourceBoundaries(badSources);
		expect(hits.map((hit) => hit.split(": ")[0])).toEqual(badSources.map(({ path }) => path));
	});
});

function replayTypeScriptFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true })
		.sort((left, right) => left.name.localeCompare(right.name))
		.flatMap((entry) => {
			const path = join(directory, entry.name);
			return entry.isDirectory() ? replayTypeScriptFiles(path) : entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
		});
}

function scanReplaySourceBoundaries(files: { path: string; source: string }[]): string[] {
	const forbidden = [
		/appendRuntimeEvent/,
		/appendEventsThroughEventLimit/,
		/sandbox_fixture_operations/,
		/from ["'][^"']*storage\/eventWriter["']/,
		/from ["'][^"']*storage\/projectors/,
		/\.kick\s*\(/,
		/model_output_recorded_only\s*:\s*true/,
		/safe_tool_calls_use_normal_runtime\s*:\s*true/,
		/dangerous_actions_fake_or_sandboxed\s*:\s*true/,
	];
	return files.flatMap(({ path, source }) => forbidden
		.filter((pattern) => pattern.test(source))
		.map((pattern) => `${path}: ${pattern.source}`));
}

function writeNormalizedInput(
	state: "design_seed" | "authoring" | "strict_ready",
	requestedLoopbackPorts = 0,
	browserRuntime?: "project_playwright",
) {
	const root = mkdtempSync(join(tmpdir(), "nimblings-normalized-cli-360-"));
	roots.push(root);
	const inputRoot = join(root, "inputs");
	const artifactRoot = join(root, "artifacts");
	const directory = join(inputRoot, "example-3-parallel-audit");
	mkdirSync(directory, { recursive: true });
	const entries: Record<string, unknown>[] = [{
		entry_id: "message-captain-1",
		channel_id: "captain",
		turn_ordinal: 1,
		kind: "message",
		role: "user",
		content: "Build a tiny normalized graph.",
	}];
	if (state === "strict_ready") {
		entries.push({
			entry_id: "response-captain-1",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: JSON.stringify({ draft_graph: buildLinearDraftGraph() }),
			tool_calls: [],
		});
	}
	writeFileSync(join(directory, "scenario.json"), `${JSON.stringify({
		scenario_id: "example-3-parallel-audit",
		title: "Normalized CLI fixture",
		description: "Offline normalized CLI fixture.",
		classification: "large_visual_scenario",
		input_state: state,
		workspace: { seed_files: [] },
		graph_bindings: [],
		actors: [{ actor_key: "captain", expected_kind: "captain" }],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }],
		actions: [
			{
				action_id: "session-create-01",
				kind: "session.create",
				target: { control: "new_session" },
				payload: { title: "Normalized CLI fixture" },
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
			{
				action_id: "captain-prompt-01",
				kind: "captain.prompt.submit",
				message_entry_id: "message-captain-1",
				target: { ref: { type: "session", scope: "current" } },
				payload: {},
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			},
		],
		lifecycle_controls: [],
		resource_policy: {
			require_replay_resource_scope: true,
			external_network: "deny",
			requested_loopback_ports: requestedLoopbackPorts,
			cleanup_required: true,
			protected_worktree_unchanged: true,
			...(browserRuntime ? { browser_runtime: browserRuntime } : {}),
		},
		acceptance: { required_story: ["normalized CLI fixture"] },
	}, null, 2)}\n`, "utf8");
	writeFileSync(
		join(directory, "conversation.jsonl"),
		`${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		"utf8",
	);
	return { root, inputRoot, artifactRoot };
}

function fakeBackend(
	finalize: (outcome: string) => Promise<ReplayResourceFinalReport>,
): ReplayResourceBackend {
	return {
		preflight: () => ({ status: "supported" }),
		acquire: async (input) => ({
			identity: { run_id: input.run_id, attempt_id: `attempt_${input.run_id}` },
			authority: Object.freeze({}),
			binding: Object.freeze({}),
			finalize: finalize as never,
		}),
	};
}

function causalReport(ok: boolean, runId: string) {
	return {
		schema_version: 1 as const,
		evidence_source: "derived_product_facts" as const,
		run_id: runId,
		scenario_id: "example-3-parallel-audit",
		mode: ok ? "strict" as const : "authoring" as const,
		ok,
		result: ok ? "verified" as const : "incomplete" as const,
		links: ok ? [{
			link_id: "response-captain-1",
			link_kind: "response_to_model_call" as const,
			applicability: "implied" as const,
			source: { kind: "normalized_response", id: "response-captain-1" },
			target: { kind: "model_call", id: "model_call_captain_1" },
			status: "verified" as const,
			failure_code: null,
			evidence_event_seq: 1,
		}] : [{
			link_id: "authoring-missing:captain:1:1",
			link_kind: "response_to_model_call" as const,
			applicability: "inapplicable" as const,
			source: { kind: "normalized_response_missing", id: "captain:1:1" },
			target: { kind: "model_call", id: "model_call_captain_missing" },
			status: "inapplicable" as const,
			failure_code: null,
			evidence_event_seq: null,
		}],
		failures: ok ? [] : ["response_missing"],
	};
}

function cleanReport(
	runId: string,
	attemptId: string,
	options: {
		cleanupFailure?: boolean;
		outcome?: ReplayResourceFinalReport["outcome"];
	} = {},
): ReplayResourceFinalReport {
	const capabilities = Object.fromEntries([
		"structured_file_mutation_boundary",
		"process_spawn_registration",
		"process_descendants",
		"open_files",
		"sockets",
		"port_release_verification",
		"workspace_manifest",
		"protected_root_manifest",
		"syscall_history",
		"network_pre_packet_denial",
		"hostile_code_confinement",
	].map((name) => [name, "snapshot"])) as ReplayResourceFinalReport["capability_report"]["capabilities"];
	const owned = { workspace: "/owned/workspace", session: "/owned/session", home: "/owned/home", tmpdir: "/owned/tmp" };
	const outcome = options.outcome ?? (options.cleanupFailure ? "failed" : "succeeded");
	return {
		schema_version: 1,
		identity: { run_id: runId, attempt_id: attemptId },
		capability_report: { schema_version: 1, adapter: "darwin_lsof_snapshot", capabilities },
		ledger: {
			declared: { owned_paths: owned, ports: [], protected_root_ids: [], shell_cwd_root_ids: ["workspace"] },
			granted: { owned_paths: owned, ports: [], shell_cwd_root_ids: ["workspace"] },
			observed: { processes: [], files: [], sockets: [], workspace_changes: [], protected_root_changes: [] },
			verified: {
				process_scope_empty: true,
				owned_paths_removed: !options.cleanupFailure,
				ports: [],
			},
		},
		violations: [],
		violations_truncated: false,
		status: options.cleanupFailure || outcome !== "succeeded" ? "failed" : "completed",
		outcome,
		automatic_llm_retry: false,
		cleanup: {
			status: options.cleanupFailure ? "completed_with_failures" : "completed",
			errors: options.cleanupFailure
				? [{ component: "owned_path", path_kind: "workspace", code: "owned_path_remove_failed" }]
				: [],
		},
	};
}
