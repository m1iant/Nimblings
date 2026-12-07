import { mkdtempSync, symlinkSync, truncateSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createRuntimeToolInvocationService,
} from "../../../../execution";
import { type ModelResponse, type ModelToolCall } from "../../../../model";
import {
	recoverSessionStartup,
	type SessionDbHandle,
} from "../../../../storage";
import { appendAcceptedItemInTx } from "../../../../storage/conversations/conversationItemWriter";
import { openTempSessionDb } from "../../../support/storage/tempSessionDbHooks";
import {
	ORACLE_SCAN_MAX_BYTES,
	captureRecoveryReopenEvidence,
	finalizeReplayCleanup,
	validateReplayCausality,
} from "../../../tooling/replay/engine/causalValidator";
import {
	identityToolHandler,
	mutableResourceReport,
	type MutableResourceReport,
	persistTerminal,
	persistToolStartingCall,
	reopenAndResumeRecoveryFixture,
	requireGraphProvenance,
	scenarioWithAcceptance,
	verifiedCausalReport,
	withFixture,
} from "../../../support/replay/engine/causalValidatorHarness.support";
import {
	initializeReplayLedger,
	type ReplayLedger,
} from "../../../tooling/replay/engine/replayLedger";
import { testTime } from "../../../support/common/testTime";

describe("REPLAY-002 behavioral causal validator", () => {
	it("rejects still-open and foreign-Session recovery reopen evidence", async () => {
		await withFixture(async (fixture) => {
			await expect(
				captureRecoveryReopenEvidence({
					product_db: fixture.db,
					reopen: async () => fixture.db,
				}),
			).rejects.toThrow("requires an actual close and same-Session reopen");
		});

		await withFixture(async (fixture) => {
			let foreignDb: Awaited<ReturnType<typeof openTempSessionDb>> | undefined;
			await expect(
				captureRecoveryReopenEvidence({
					product_db: fixture.db,
					async reopen() {
						await fixture.reopenDb();
						foreignDb = await openTempSessionDb();
						return foreignDb;
					},
				}),
			).rejects.toThrow("requires an actual close and same-Session reopen");
			expect(foreignDb?.session.session_id).not.toBe(
				fixture.db.session.session_id,
			);
		});
	}, testTime(15_000));
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("fingerprints every oracle leaf and rejects individual nested leakage", async () => {
		await withFixture(async (fixture, originalLedger, base, trackLedger) => {
			const scenario = scenarioWithAcceptance(base, {
				required_story: ["oracle-secret-leaf-363"],
				required_surfaces: ["nested-oracle-surface-363"],
			});
			originalLedger.close();
			const ledger = trackLedger(
				initializeReplayLedger({
					artifact_path: join(
						dirname(originalLedger.artifactPath),
						"oracle-ledger.sqlite",
					),
					run_id: "run_causal_oracle",
					scenario_input: scenario,
				}),
			);
			const clean = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: fixture.db,
				oracle_isolation_canaries: [
					"oracle-secret-leaf-363",
					"nested-oracle-surface-363",
				],
			});
			expect(clean.links).toContainEqual(
				expect.objectContaining({
					link_kind: "expected_oracle_isolation",
					status: "verified",
				}),
			);

			const conversationId =
				fixture.parentCall.request.provenance.conversation_id;
			if (!conversationId) {
				throw new Error("Oracle fixture lacks its normalized Conversation.");
			}
			fixture.db.transaction((tx) =>
				appendAcceptedItemInTx(tx, {
					item_id: "item_oracle_leak_causal",
					conversation_id: conversationId,
					item_kind: "system",
					text_body: "oracle-secret-leaf-363",
				}),
			);
			const leaked = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: fixture.db,
				oracle_isolation_canaries: [
					"oracle-secret-leaf-363",
					"nested-oracle-surface-363",
				],
			});
			expect(leaked.links).toContainEqual(
				expect.objectContaining({
					link_kind: "expected_oracle_isolation",
					status: "failed",
					failure_code: "expected_oracle_leaked",
				}),
			);
		});
	});

	it("treats public acceptance labels as comparator vocabulary rather than runtime secrets", async () => {
		await withFixture(async (fixture, originalLedger, base, trackLedger) => {
			const publicLabel = "public acceptance surface label 366";
			const scenario = scenarioWithAcceptance(base, {
				required_story: [publicLabel],
			});
			originalLedger.close();
			const ledger = trackLedger(
				initializeReplayLedger({
					artifact_path: join(
						dirname(originalLedger.artifactPath),
						"public-acceptance-ledger.sqlite",
					),
					run_id: "run_public_acceptance_366",
					scenario_input: scenario,
				}),
			);
			const report = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: fixture.db,
			});
			expect(report.links).toContainEqual(
				expect.objectContaining({
					link_kind: "expected_oracle_isolation",
					status: "verified",
				}),
			);
		});
	});

	it("does not apply the content budget without canaries but preserves it when comparison is required", async () => {
		await withFixture(async (fixture, ledger, scenario) => {
			const workspace = mkdtempSync(
				join(tmpdir(), "nimblings-oracle-zero-canary-budget-"),
			);
			const oversized = join(workspace, "oversized-runtime-value.bin");
			writeFileSync(oversized, "");
			truncateSync(oversized, ORACLE_SCAN_MAX_BYTES + 1);
			try {
				const zeroCanary = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: fixture.db,
					oracle_runtime_roots: [{ kind: "owned_workspace", path: workspace }],
				});
				expect(zeroCanary.links).toContainEqual(
					expect.objectContaining({
						link_kind: "expected_oracle_isolation",
						status: "verified",
					}),
				);

				const comparisonRequired = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: fixture.db,
					oracle_runtime_roots: [{ kind: "owned_workspace", path: workspace }],
					oracle_isolation_canaries: ["still-secret"],
				});
				expect(comparisonRequired.links).toContainEqual(
					expect.objectContaining({
						link_kind: "expected_oracle_isolation",
						status: "failed",
						failure_code: "expected_oracle_scan_limit",
					}),
				);
			} finally {
				rmSync(workspace, { recursive: true, force: true });
			}
		});
	});

	it("fails closed on a symlink in every supplied runtime root regardless of target content", async () => {
		await withFixture(async (fixture, ledger, scenario) => {
			const workspace = mkdtempSync(
				join(tmpdir(), "nimblings-oracle-symlink-366-"),
			);
			const target = join(workspace, "ordinary-target.txt");
			writeFileSync(target, "ordinary public runtime content", "utf8");
			symlinkSync(target, join(workspace, "linked-entry"));
			try {
				const report = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: fixture.db,
					oracle_runtime_roots: [{ kind: "owned_workspace", path: workspace }],
				});
				expect(report.links).toContainEqual(
					expect.objectContaining({
						link_kind: "expected_oracle_isolation",
						status: "failed",
						failure_code: "expected_oracle_filesystem_unsafe",
						diagnostic_code: "oracle_owned_workspace_untrusted_symlink",
					}),
				);
			} finally {
				rmSync(workspace, { recursive: true, force: true });
			}
		});
	});

	it("follows only an exact trusted internal directory symlink", async () => {
		await withFixture(async (fixture, ledger, scenario) => {
			const workspace = mkdtempSync(
				join(tmpdir(), "nimblings-oracle-trusted-link-"),
			);
			const target = mkdtempSync(
				join(tmpdir(), "nimblings-oracle-trusted-target-"),
			);
			writeFileSync(
				join(target, "runtime.txt"),
				"ordinary runtime content",
				"utf8",
			);
			symlinkSync(target, join(workspace, ".nimblings"));
			try {
				const report = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: fixture.db,
					oracle_runtime_roots: [
						{
							kind: "owned_workspace",
							path: workspace,
							trusted_internal_directory_symlinks: [
								{
									relative_path: ".nimblings",
									target_path: target,
								},
							],
						},
					],
				});
				const isolation = report.links.find(
					(link) => link.link_kind === "expected_oracle_isolation",
				);
				expect(isolation).toEqual(
					expect.objectContaining({
						status: "verified",
					}),
				);
				expect(isolation).not.toHaveProperty("diagnostic_code");
			} finally {
				[workspace, target].forEach(path => rmSync(path, { recursive: true, force: true }));
			}
		});
	});

	it.each(["owned_workspace", "runtime_artifacts"] as const)(
		"rejects individual oracle leakage from %s files",
		async (captainKind) => {
			await withFixture(async (fixture, originalLedger, base, trackLedger) => {
				const scenario = scenarioWithAcceptance(base, {
					required_story: [
						"workspace-oracle-secret-363",
						"artifact-oracle-secret-363",
					],
				});
				originalLedger.close();
				const ledger = trackLedger(
					initializeReplayLedger({
						artifact_path: join(
							dirname(originalLedger.artifactPath),
							"filesystem-oracle-ledger.sqlite",
						),
						run_id: "run_causal_filesystem_oracle",
						scenario_input: scenario,
					}),
				);
				const workspace = mkdtempSync(
					join(tmpdir(), "nimblings-oracle-workspace-363-"),
				);
				const artifacts = mkdtempSync(
					join(tmpdir(), "nimblings-oracle-artifacts-363-"),
				);
				const validate = () =>
					validateReplayCausality({
						mode: "authoring",
						scenario_input: scenario,
						ledger,
						product_db: fixture.db,
						oracle_runtime_roots: [
							{ kind: "owned_workspace", path: workspace },
							{ kind: "runtime_artifacts", path: artifacts },
						],
						oracle_isolation_canaries: [
							"workspace-oracle-secret-363",
							"artifact-oracle-secret-363",
						],
					} as Parameters<typeof validateReplayCausality>[0] & {
						oracle_runtime_roots: readonly {
							kind: "owned_workspace" | "runtime_artifacts";
							path: string;
						}[];
					});
				try {
					if (captainKind === "owned_workspace") {
						writeFileSync(
							join(workspace, "nested-runtime-value.txt"),
							"workspace-oracle-secret-363",
							"utf8",
						);
					} else {
						writeFileSync(
							join(artifacts, "runtime-input.txt"),
							JSON.stringify({ nested: "artifact-oracle-secret-363" }),
							"utf8",
						);
					}
					expect(validate().links).toContainEqual(
						expect.objectContaining({
							link_kind: "expected_oracle_isolation",
							status: "failed",
							failure_code: "expected_oracle_leaked",
						}),
					);
				} finally {
					[workspace, artifacts].forEach(path => rmSync(path, { recursive: true, force: true }));
				}
			});
		},
	);
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("requires a strict ledger run to be exactly completed with its terminal row invariants", async () => {
		await withFixture(async (fixture, ledger, scenario) => {
			const rows = ledger.readRowsForExport();
			for (const [name, run] of [
				["initializing", { ...rows.run, status: "initializing" }],
				["running", { ...rows.run, status: "running" }],
				[
					"missing finished_at",
					{
						...rows.run,
						status: "completed",
						finished_at: null,
					},
				],
				[
					"completed failure",
					{
						...rows.run,
						status: "completed",
						finished_at: "2026-07-17T06:00:00.000Z",
						failure_code: "CORRUPT_COMPLETED_RUN",
					},
				],
			] as const) {
				const mutatedLedger = Object.create(ledger) as ReplayLedger;
				Object.defineProperty(mutatedLedger, "readRowsForExport", {
					value: () => ({ ...rows, run }),
				});
				const report = validateReplayCausality({
					mode: "strict",
					scenario_input: scenario,
					ledger: mutatedLedger,
					product_db: fixture.db,
				});
				expect(report.failures, name).toContain("strict_ledger_run_incomplete");
			}
		});
	});

	it("permits inventoried owned-workspace changes but requires every cleanup terminal invariant", () => {
		const runId = "run_cleanup_terminal_363";
		const attemptId = "attempt_cleanup_terminal_363";
		const baseReport = verifiedCausalReport(runId);
		const changedWorkspaceReport = mutableResourceReport(runId, attemptId);
		changedWorkspaceReport.ledger.observed.workspace_changes.push({
			path: "created-by-real-tool.txt",
			change: "modified",
		});
		expect(
			finalizeReplayCleanup({
				report: baseReport,
				resource_report: changedWorkspaceReport,
				expected_run_id: runId,
				expected_attempt_id: attemptId,
			}).links.find((link) => link.link_kind === "resource_cleanup"),
		).toMatchObject({
			status: "verified",
			failure_code: null,
		});
		const mutations: Array<
			readonly [string, (report: MutableResourceReport) => void]
		> = [
			[
				"truncated violations",
				(report) => {
					report.violations_truncated = true;
				},
			],
			[
				"protected-root change",
				(report) => {
					report.ledger.observed.protected_root_changes.push({
						root_id: "protected",
						path: "changed.txt",
						change: "modified",
					});
				},
			],
			[
				"extra released port",
				(report) => {
					report.ledger.verified.ports.push({
						host: "127.0.0.1",
						port: 41002,
						released: true,
					});
				},
			],
			[
				"duplicate granted and verified port",
				(report) => {
					for (let index = 0; index < 2; index += 1) {
						report.ledger.granted.ports.push({
							host: "127.0.0.1",
							port: 41003,
						});
						report.ledger.verified.ports.push({
							host: "127.0.0.1",
							port: 41003,
							released: true,
						});
					}
				},
			],
		];

		for (const [name, mutate] of mutations) {
			const resourceReport = mutableResourceReport(runId, attemptId);
			mutate(resourceReport);
			const finalized = finalizeReplayCleanup({
				report: baseReport,
				resource_report: resourceReport,
				expected_run_id: runId,
				expected_attempt_id: attemptId,
			});
			expect(
				finalized.links.find((link) => link.link_kind === "resource_cleanup"),
				name,
			).toMatchObject({
				status: "failed",
				failure_code: "resource_cleanup_incomplete",
			});
		}
	});
});
