import "./causalValidatorControls.cases";
import "./causalValidatorExecution.cases";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createAINodeExecutionServices,
	createRuntimeToolInvocationService,
} from "../../../../execution";
import { resolveNodeAbilityPolicy } from "../../../../abilityPolicy";
import { buildStaticAINodeModelRequest } from "../../../../modelContext";
import { markModelRequestForRecordingNormalization } from "../../../../modelContext/recordingNormalization";
import type { ModelRequest } from "../../../../model";
import {
	listToolInvocationsSync,
	readFlowRunSync,
	recordGuardFacts,
} from "../../../../storage";
import { readNormalizedToolResultItemSync } from "../../../../storage/operations/toolResultItemReader";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../support";
import {
	noHostProcesses,
	persistCompiledGraph,
	writeTestGraphPreview,
} from "../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../support/storage/tempSessionDbHooks";
import {
	ORACLE_SCAN_MAX_BYTES,
	ORACLE_SCAN_MAX_VALUES,
	authoringWaitingIsSoleIncompleteness,
	oracleRuntimeEntryDisappeared,
	scanOracleRuntimeRoot,
	validateReplayCausality,
	validateNormalizedTerminalControlAuthority,
} from "../../../tooling/replay/engine/causalValidator";
import {
	CausalSequencedCompletionAdapter,
	claimAlreadyCompletedCall,
	failedIdentityToolHandler,
	identityToolHandler,
	oracleDirectoryMetadata,
	oracleFileMetadata,
	oracleFilesystemFixture,
	oracleScanHooks,
	oracleSymlinkMetadata,
	persistTerminal,
	persistStartingCall,
	persistTerminalOwnerFacts,
	persistToolFollowupCall,
	persistToolStartingCall,
	requestToolResultForTest,
	requireGraphProvenance,
	scenarioWithAgentFailedRepairResponses,
	terminalSourceCausalScenario,
	updateTool,
	withExactToolChain,
	withFixture,
	withIdentityToolResponse,
	withTerminalToolChain,
} from "../../../support/replay/engine/causalValidatorHarness.support";
import {
	productionChildSequence,
	productionSpawnIds,
	productionTerminalSourceIds,
	withProductionTerminalSourceEmptyLedgerFixture,
	withProductionTerminalSourceFixture,
} from "../../../support/replay/engine/modelCallChannelResolverProductionFixture";
import {
	initializeReplayLedger,
	type AuthoringWaitRegistryEvidence,
	type ReplayLedger,
	recordReplayCausalLink,
} from "../../../tooling/replay/engine/replayLedger";
import { createReplayModelProviderAdapter } from "../../../tooling/replay/engine/replayModelProvider";
import {
	createAuthoringWaitingResponse,
	parseScenarioInputDocuments,
} from "../../../tooling/replay/engine/scenarioInput";
import { testTime } from "../../../support/common/testTime";

describe("REPLAY-002 behavioral causal validator", () => {
	it("keeps an already-exceeded shared scan limit separate from filesystem safety", () => {
		const hooks = oracleScanHooks();
		hooks.markLimitExceeded();
		const filesystem = oracleFilesystemFixture({
			lstat() {
				throw new Error("a skipped root must not be touched");
			},
		});

		expect(
			scanOracleRuntimeRoot(
				{ kind: "runtime_artifacts", path: "/runtime-artifacts" },
				hooks,
				filesystem,
			),
		).toEqual({
			unsafeFilesystem: false,
			unsafeDiagnostic: null,
		});
	});

	it("admits a legacy-limit-sized file within the current bounded oracle budget", () => {
		expect(ORACLE_SCAN_MAX_BYTES).toBe(128 * 1024 * 1024);
		const hooks = oracleScanHooks();
		const filesystem = oracleFilesystemFixture({
			lstat(path) {
				return path === "/runtime"
					? oracleDirectoryMetadata()
					: oracleFileMetadata(64 * 1024 * 1024 + 1);
			},
			readdir() {
				return [{ name: "large-runtime-value.bin" }];
			},
			readFile() {
				return { toString: () => "bounded runtime value" };
			},
		});

		expect(
			scanOracleRuntimeRoot(
				{ kind: "owned_workspace", path: "/runtime" },
				hooks,
				filesystem,
			),
		).toEqual({
			unsafeFilesystem: false,
			unsafeDiagnostic: null,
		});
		expect(hooks.limitExceeded()).toBe(false);
	});

	it("traverses runtime metadata without reading or budgeting file content when no comparison is required", () => {
		const hooks = oracleScanHooks();
		const visited: string[] = [];
		const retainedValues: unknown[] = [];
		let metadataEntries = 0;
		const filesystem = oracleFilesystemFixture({
			lstat(path) {
				visited.push(path);
				return path === "/runtime"
					? oracleDirectoryMetadata()
					: oracleFileMetadata(ORACLE_SCAN_MAX_BYTES + 1);
			},
			readdir(path) {
				expect(path).toBe("/runtime");
				return [{ name: "oversized-runtime-value.bin" }];
			},
			readFile(path) {
				throw new Error(`content must not be read: ${path}`);
			},
		});

		expect(
			scanOracleRuntimeRoot(
				{ kind: "runtime_artifacts", path: "/runtime" },
				{
					...hooks,
					add(value, retain = true) {
						metadataEntries += 1;
						if (retain) retainedValues.push(value);
					},
					contentRequired: () => false,
				},
				filesystem,
			),
		).toEqual({
			unsafeFilesystem: false,
			unsafeDiagnostic: null,
		});
		expect(visited).toEqual([
			"/runtime",
			"/runtime/oversized-runtime-value.bin",
		]);
		expect(metadataEntries).toBe(1);
		expect(retainedValues).toEqual([]);
		expect(hooks.limitExceeded()).toBe(false);
	});

	it("retains the established metadata breadth bound without retaining zero-canary paths", () => {
		let limitExceeded = false;
		let metadataEntries = 0;
		let retainedValues = 0;
		const entry = { name: "same-synthetic-runtime-entry" };
		const filesystem = oracleFilesystemFixture({
			lstat(path) {
				return path === "/runtime"
					? oracleDirectoryMetadata()
					: oracleFileMetadata();
			},
			readdir() {
				return Array(ORACLE_SCAN_MAX_VALUES + 1).fill(entry);
			},
			readFile(path) {
				throw new Error(`content must not be read: ${path}`);
			},
		});

		const scan = scanOracleRuntimeRoot(
			{ kind: "owned_workspace", path: "/runtime" },
			{
				add(ignoredValue, retain = true) {
					metadataEntries += 1;
					if (retain) retainedValues += 1;
					if (metadataEntries > ORACLE_SCAN_MAX_VALUES) {
						limitExceeded = true;
					}
				},
				remainingBytes: () => ORACLE_SCAN_MAX_BYTES,
				limitExceeded: () => limitExceeded,
				markLimitExceeded: () => {
					limitExceeded = true;
				},
				contentRequired: () => false,
			},
			filesystem,
		);

		expect(scan).toEqual({
			unsafeFilesystem: false,
			unsafeDiagnostic: null,
		});
		expect(metadataEntries).toBe(ORACLE_SCAN_MAX_VALUES + 1);
		expect(retainedValues).toBe(0);
		expect(limitExceeded).toBe(true);
	});

	it("ignores only a non-captain runtime entry that disappears during an oracle scan", () => {
		expect(
			oracleRuntimeEntryDisappeared("enumerated_child", {
				code: "ENOENT",
			}),
		).toBe(true);
		expect(
			oracleRuntimeEntryDisappeared("required_root", {
				code: "ENOENT",
			}),
		).toBe(false);
		expect(
			oracleRuntimeEntryDisappeared("enumerated_child", {
				code: "EACCES",
			}),
		).toBe(false);
		expect(
			oracleRuntimeEntryDisappeared(
				"enumerated_child",
				new Error("gone"),
			),
		).toBe(false);
	});

	it("ignores scanner-level ENOENT only for an ordinary enumerated child", () => {
		const filesystem = oracleFilesystemFixture({
			lstat(path) {
				if (path === "/runtime") return oracleDirectoryMetadata();
				throw Object.assign(new Error("gone"), { code: "ENOENT" });
			},
			readdir(path) {
				expect(path).toBe("/runtime");
				return [{ name: "sqlite-wal" }];
			},
		});

		expect(
			scanOracleRuntimeRoot(
				{ kind: "owned_workspace", path: "/runtime" },
				oracleScanHooks(),
				filesystem,
			),
		).toEqual({
			unsafeFilesystem: false,
			unsafeDiagnostic: null,
		});
	});

	it("fails closed when a validated trusted-symlink target root disappears", () => {
		let trustedTargetStats = 0;
		const filesystem = oracleFilesystemFixture({
			lstat(path) {
				if (path === "/runtime") return oracleDirectoryMetadata();
				if (path === "/runtime/.nimblings") return oracleSymlinkMetadata();
				if (path === "/trusted") {
					trustedTargetStats += 1;
					if (trustedTargetStats === 1) return oracleDirectoryMetadata();
					throw Object.assign(new Error("gone"), { code: "ENOENT" });
				}
				throw new Error(`unexpected lstat: ${path}`);
			},
			readdir(path) {
				expect(path).toBe("/runtime");
				return [{ name: ".nimblings" }];
			},
			realpath(path) {
				if (path === "/runtime/.nimblings" || path === "/trusted") {
					return "/trusted";
				}
				throw new Error(`unexpected realpath: ${path}`);
			},
		});

		expect(
			scanOracleRuntimeRoot(
				{
					kind: "owned_workspace",
					path: "/runtime",
					trusted_internal_directory_symlinks: [
						{
							relative_path: ".nimblings",
							target_path: "/trusted",
						},
					],
				},
				oracleScanHooks(),
				filesystem,
			),
		).toEqual({
			unsafeFilesystem: true,
			unsafeDiagnostic: "oracle_owned_workspace_required_root_lstat_enoent",
		});
		expect(trustedTargetStats).toBe(2);
	});

	it("reports only bounded operation and error classes for unsafe scans", () => {
		const invalidRoot = scanOracleRuntimeRoot(
			{ kind: "runtime_artifacts", path: "relative-artifacts" },
			oracleScanHooks(),
		);
		expect(invalidRoot).toEqual({
			unsafeFilesystem: true,
			unsafeDiagnostic: "oracle_runtime_artifacts_root_path_invalid",
		});

		const privateLookingRoot = "/private/runtime-secret";
		const readFailure = scanOracleRuntimeRoot(
			{ kind: "owned_workspace", path: privateLookingRoot },
			oracleScanHooks(),
			oracleFilesystemFixture({
				lstat(path) {
					return path === privateLookingRoot
						? oracleDirectoryMetadata()
						: oracleFileMetadata();
				},
				readdir() {
					return [{ name: "private-file-name" }];
				},
				readFile() {
					throw Object.assign(new Error("private failure detail"), {
						code: "EBUSY",
					});
				},
			}),
		);
		expect(readFailure).toEqual({
			unsafeFilesystem: true,
			unsafeDiagnostic:
				"oracle_owned_workspace_enumerated_child_read_file_ebusy",
		});
		expect(readFailure.unsafeDiagnostic).not.toContain("private");
	});

});

describe("REPLAY-002 behavioral causal validator", () => {
	it("derives a real ModelCall, ToolInvocation, and handler result while ignoring caller-inserted verified rows", async () => {
		await withFixture(async (fixture, ledger, scenario, trackLedger) => {
			const starting = await persistToolStartingCall(fixture);
			const toolScenario = withIdentityToolResponse(scenario);
			ledger.close();
			ledger = trackLedger(
				initializeReplayLedger({
					artifact_path: join(
						dirname(ledger.artifactPath),
						"tool-ledger.sqlite",
					),
					run_id: "run_causal_validator_tool",
					scenario_input: toolScenario,
				}),
			);
			const claimed = await ledger.claimResponse({
				scenario_input: toolScenario,
				request: starting.request,
				call_context: starting.callContext,
				product_db: fixture.db,
			});
			await persistTerminal(fixture, starting, claimed.response);
			const tools = createRuntimeToolInvocationService({
				db: fixture.db,
				extraHandlers: [identityToolHandler()],
			});
			const toolCall = claimed.response.tool_calls?.[0];
			if (!toolCall)
				throw new Error("Focused causal response lacks its tool call.");
			const execution = await tools.invokeModelToolCall({
				tool_call: {
					tool_call_id: toolCall.tool_call_id,
					tool_id: toolCall.tool_id,
					arguments_json: structuredClone(toolCall.arguments_json),
				},
				surface: "ai_node_tool_call",
				provenance: {
					...starting.request.provenance,
					model_call_id: starting.callContext.model_call_id,
				},
				tool_invocation_id: "tool_invocation_causal_identity",
				operation_id: "tool_invocation_causal_identity",
			});
			expect(execution.result.ok).toBe(true);
			ledger.finalizeModelCall({
				model_call_id: starting.callContext.model_call_id,
				operation_id: starting.callContext.operation_id,
				product_db: fixture.db,
			});
			recordReplayCausalLink({
				ledger,
				link_id: "caller-fabricated-pass",
				link_kind: "agent_spawn_to_handoff",
				source_kind: "acceptance_string",
				source_id: "trust-me",
				target_kind: "result",
				target_id: "pass",
				status: "verified",
			});

			const report = validateReplayCausality({
				mode: "authoring",
				scenario_input: toolScenario,
				ledger,
				product_db: fixture.db,
			});
			const modelToTool = report.links.filter(
				(link) =>
					link.link_kind === "model_to_tool" &&
					link.source.id === starting.callContext.model_call_id,
			);
			expect(modelToTool).toHaveLength(
				claimed.response.tool_calls?.length ?? 0,
			);
			expect(modelToTool.every((link) => link.status === "verified")).toBe(
				true,
			);
			expect(
				report.links.some((link) => link.link_id === "caller-fabricated-pass"),
			).toBe(false);
			expect(report.evidence_source).toBe("derived_product_facts");
		});
	});

	it("accepts the Captain graph.create ToolResult through its exact Graph-owned Preview, Version, and Run", async () => {
		await withFixture(async (fixture, ledger, scenario) => {
			await ledger.claimResponse({
				scenario_input: scenario,
				request: fixture.captainCall.request,
				call_context: fixture.captainCall.callContext,
				product_db: fixture.db,
			});
			ledger.finalizeModelCall({
				model_call_id: fixture.captainCall.callContext.model_call_id,
				operation_id: fixture.captainCall.callContext.operation_id,
				product_db: fixture.db,
			});
			const report = validateReplayCausality({
				mode: "strict",
				scenario_input: scenario,
				ledger,
				product_db: fixture.db,
			});

			expect(report.links).toContainEqual(
				expect.objectContaining({
					link_kind: "captain_to_graph",
					target: {
						kind: "flow_run",
						id: "flow_run_parent",
					},
					status: "verified",
					failure_code: null,
				}),
			);

			// A later supported Graph update selects and runs a different Snapshot.
			// The first creation must keep its original historical FlowRun target.
			await fixture.startTeammateGraphCall();
			const selected = fixture.db.sqlite
				.prepare("SELECT selected_snapshot_id FROM graphs")
				.get() as { selected_snapshot_id: string };
			expect(selected.selected_snapshot_id).toBe("graph_version_teammate");
			const afterUpdate = validateReplayCausality({
				mode: "strict",
				scenario_input: scenario,
				ledger,
				product_db: fixture.db,
			});
			expect(
				afterUpdate.links.filter((link) => link.link_kind === "captain_to_graph"),
			).toEqual(
				report.links.filter((link) => link.link_kind === "captain_to_graph"),
			);
		});
	});
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("binds a real Tool call with work-count metadata to its normalized result and typed follow-up", async () => {
		await withExactToolChain(
			async ({
				fixture,
				ledger,
				scenario,
				starting,
				followup,
				toolCall,
				execution,
			}) => {
				const startingEvent = fixture.db.sqlite.prepare(
					"SELECT payload_json FROM events WHERE operation_id=? AND event_type='operation.starting'",
				).get(execution.tool_invocation_id) as { payload_json: string } | undefined;
				if (!startingEvent) throw new Error("Real Tool start was not persisted.");
				expect(JSON.parse(startingEvent.payload_json)).toMatchObject({
					work_count: {
						policy_version: 1, scope_key: expect.any(String),
						targets: [expect.objectContaining({ key: expect.any(String), label: expect.any(String) })],
					},
				});
				const report = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: fixture.db,
				});
				expect(report.links).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							link_kind: "model_to_tool",
							status: "verified",
						}),
						expect.objectContaining({
							link_kind: "tool_result_to_next_model_request",
							status: "verified",
						}),
					]),
				);

				const invocation = fixture.db.sqlite
					.prepare(
						`SELECT tool.tool_id, tool.source_model_call_id,
						        tool.result_item_id, operation.operation_status,
						        operation.outcome
						 FROM tool_invocations tool
						 JOIN operations operation
						   ON operation.operation_id=tool.tool_invocation_id
						 WHERE tool.tool_invocation_id=?`,
					)
					.get(execution.tool_invocation_id) as
					| {
							tool_id: string;
							source_model_call_id: string;
							result_item_id: string;
							operation_status: string;
							outcome: string;
					  }
					| undefined;
				const resultItemId = invocation?.result_item_id;
				expect(invocation).toMatchObject({
					tool_id: toolCall.tool_id,
					source_model_call_id: starting.callContext.model_call_id,
					result_item_id: expect.any(String),
					operation_status: "finished",
					outcome: "success",
				});
				if (!resultItemId) {
					throw new Error(
						"Supported Tool call lacks its normalized result Item.",
					);
				}
				const normalized = readNormalizedToolResultItemSync(
					fixture.db,
					resultItemId,
				);
				expect(normalized).toMatchObject({
					tool_invocation_id: execution.tool_invocation_id,
					ok: true,
					payload_kind: "tool_result",
					error: null,
				});
				const followupResult = requestToolResultForTest(followup.request);
				expect(followupResult).toMatchObject({
					toolCallId: toolCall.tool_call_id,
					toolId: toolCall.tool_id,
					ok: true,
					toolArguments: { value: "causal", label: "ordered" },
				});
				expect(starting.request.provenance.turn_id).toBe(
					followup.request.provenance.turn_id,
				);
			},
		);
	});
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("binds an ordinary Tool business failure to its normalized error result and follow-up", async () => {
		await withExactToolChain(
			async ({ fixture, ledger, scenario, starting, followup, execution }) => {
				const report = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: fixture.db,
				});
				expect(report.links).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							link_kind: "model_to_tool",
							status: "verified",
						}),
						expect.objectContaining({
							link_kind: "tool_result_to_next_model_request",
							status: "verified",
						}),
					]),
				);

				const row = fixture.db.sqlite
					.prepare(
						`SELECT tool.source_model_call_id, tool.result_item_id,
						        tool.error_json, operation.operation_status,
						        operation.outcome
						 FROM tool_invocations tool
						 JOIN operations operation
						   ON operation.operation_id=tool.tool_invocation_id
						 WHERE tool.tool_invocation_id=?`,
					)
					.get(execution.tool_invocation_id) as
					| {
							source_model_call_id: string;
							result_item_id: string;
							error_json: string;
							operation_status: string;
							outcome: string;
					  }
					| undefined;
				const resultItemId = row?.result_item_id;
				const errorJson = row?.error_json;
				expect(row).toMatchObject({
					source_model_call_id: starting.callContext.model_call_id,
					result_item_id: expect.any(String),
					error_json: expect.any(String),
					operation_status: "finished",
					outcome: "failure",
				});
				if (!resultItemId || !errorJson) {
					throw new Error("Failed Tool call lacks its normalized error result.");
				}
				const normalized = readNormalizedToolResultItemSync(
					fixture.db,
					resultItemId,
				);
				expect(normalized).toMatchObject({
					tool_invocation_id: execution.tool_invocation_id,
					ok: false,
					payload_kind: "tool_result",
					error: JSON.parse(errorJson),
				});
				expect(requestToolResultForTest(followup.request)).toMatchObject({
					toolCallId: "call-causal-identity",
					ok: false,
					structured: { kind: "focused_failure" },
				});
			},
			failedIdentityToolHandler(),
		);
	});
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("rejects an undeclared model-origin ToolInvocation at the writer boundary with zero growth", async () => {
		let extraExecutions = 0;
		const baseHandler = identityToolHandler();
		const extraHandler: ReturnType<typeof identityToolHandler> = {
			...baseHandler,
			execute(input, context) {
				extraExecutions += 1;
				return baseHandler.execute(input, context);
			},
		};
		await withExactToolChain(async ({ fixture, starting }) => {
			const tools = createRuntimeToolInvocationService({
				db: fixture.db,
				extraHandlers: [extraHandler],
			});
			const facts = () => {
				const count = (table: "operations" | "tool_invocations" | "events") =>
					(
						fixture.db.sqlite
							.prepare(`SELECT COUNT(*) AS count FROM ${table}`)
							.get() as { count: number }
					).count;
				return {
					operations: count("operations"),
					tool_invocations: count("tool_invocations"),
					events: count("events"),
					side_effects: extraExecutions,
				};
			};
			const before = facts();
			await expect(
				tools.invokeModelToolCall({
					tool_call: {
						tool_call_id: "call-causal-unexpected-extra",
						tool_id: "tool:test.identity",
						arguments_json: { value: "extra" },
					},
					surface: "ai_node_tool_call",
					provenance: {
						...starting.request.provenance,
						model_call_id: starting.callContext.model_call_id,
					},
					tool_invocation_id: "tool_invocation_causal_unexpected_extra",
					operation_id: "tool_invocation_causal_unexpected_extra",
				}),
			).rejects.toThrow();
			expect(facts()).toEqual(before);
		});
	});

	it("accepts settled terminal authority when captured completion data has nonnormalized key insertion order", async () => {
		// Task75: native completion and all ownership facts exist before validation.
		// Scenario admission uses null-prototype records; DB readers return ordinary records.
		await withTerminalToolChain(async ({ fixture, ledger, scenario, starting, toolCall, execution }) => {
			await persistTerminalOwnerFacts(fixture, starting, toolCall, execution);
			expect(validateNormalizedTerminalControlAuthority({
				product_db: fixture.db, model_call_id: starting.callContext.model_call_id,
				tool_invocation_id: execution.tool_invocation_id,
				model_tool_call_id: toolCall.tool_call_id, tool_id: "tool:ai_node.complete",
			})).toMatchObject({ ok: true });
			const report = validateReplayCausality({
				mode: "authoring", scenario_input: scenario, ledger, product_db: fixture.db,
			});
			expect(report.links.filter(link => link.failure_code === "terminal_control_authority_missing")).toEqual([]);
		}, { toolId: "tool:ai_node.complete", argumentsJson: {
			text: "Native audit completion.", data: { status: "complete", result_path: "audit/result.json", summary: "Checked." },
		} });
	});

	it.each<{ difference: string; expected: Record<string, number | string[]>; published: Record<string, number | string[]> }>([
		{ difference: "value", expected: { count: 1 }, published: { count: 2 } },
		{ difference: "array order", expected: { entries: ["first", "second"] }, published: { entries: ["second", "first"] } },
	])("rejects terminal authority when completion data differs in $difference", async ({ expected, published }) => {
		await withTerminalToolChain(async ({ fixture, ledger, scenario, starting, toolCall, execution }) => {
			// Use the native fixture boundary to publish a different value; never rewrite its DB.
			await persistTerminalOwnerFacts(fixture, starting, {
				...toolCall, arguments_json: { text: "Native audit completion.", data: published },
			}, execution);
			const report = validateReplayCausality({
				mode: "authoring", scenario_input: scenario, ledger, product_db: fixture.db,
			});
			expect(report.links).toContainEqual(expect.objectContaining({
				failure_code: "terminal_control_authority_missing", status: "failed",
			}));
		}, { toolId: "tool:ai_node.complete", argumentsJson: { text: "Native audit completion.", data: expected } });
	});

	it("waives a terminal-control follow-up only for ordered owning execution terminal facts", async () => {
		await withTerminalToolChain(
			async ({ fixture, ledger, scenario, starting, toolCall, execution }) => {
				const validate = () => {
					try {
						return validateReplayCausality({
							mode: "authoring",
							scenario_input: scenario,
							ledger,
							product_db: fixture.db,
						});
					} catch (error) {
						const details =
							error && typeof error === "object" && "details" in error
								? (error as { details: unknown }).details
								: undefined;
						throw new Error(
							`Terminal validation failed: ${JSON.stringify(details)}`,
							{
								cause: error,
							},
						);
					}
				};
				expect(validate().links).toContainEqual(
					expect.objectContaining({
						link_kind: "tool_result_to_next_model_request",
						status: "failed",
						failure_code: "terminal_control_authority_missing",
					}),
				);

				await persistTerminalOwnerFacts(fixture, starting, toolCall, execution);
				const terminalAuthority = (productDb = fixture.db) =>
					validateNormalizedTerminalControlAuthority({
						product_db: productDb,
						model_call_id: starting.callContext.model_call_id,
						tool_invocation_id: execution.tool_invocation_id,
						model_tool_call_id: toolCall.tool_call_id,
						tool_id: "tool:ai_node.complete",
					});
				expect(terminalAuthority()).toMatchObject({ ok: true });
				const preparedQueries: string[] = [];
				const observedSqlite = new Proxy(fixture.db.sqlite, {
					get(target, property) {
						if (property === "prepare") {
							return (query: string) => {
								preparedQueries.push(query);
								return target.prepare(query);
							};
						}
						const value = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				expect(
					terminalAuthority({ ...fixture.db, sqlite: observedSqlite }),
				).toMatchObject({ ok: true });
				const terminalLookupSql = preparedQueries.find(
					(query) =>
						/\bFROM events\b/u.test(query) &&
						/\bWHERE event_seq=\?/u.test(query),
				);
				if (!terminalLookupSql) {
					throw new Error(
						"Terminal authority did not prepare an events query.",
					);
				}
				const terminalLookupPlan = fixture.db.sqlite
					.prepare(`EXPLAIN QUERY PLAN ${terminalLookupSql}`)
					.all(
						...Array.from(
							{ length: terminalLookupSql.match(/\?/gu)?.length ?? 0 },
							() => null,
						),
					) as Array<{ detail: string }>;
				expect(
					terminalLookupPlan.map((row) => row.detail).join("\n"),
				).toContain("USING INTEGER PRIMARY KEY");
				expect(
					terminalLookupPlan.map((row) => row.detail).join("\n"),
				).not.toContain("SCAN events");
			},
		);
	});
});

describe("REPLAY-002 behavioral causal validator", () => {
	it.each(["tool:ai_node.complete", "tool:ai_node.fail"] as const)(
		"rejects schema-invalid %s at the supported Tool writer",
		async (toolId) => {
			const control = { toolId, argumentsJson: {} };
			await withTerminalToolChain(
				async ({ fixture, ledger, scenario, execution }) => {
					expect(execution.result).toMatchObject({
						ok: false,
						error: { code: "tool_input_schema_invalid" },
					});
					const report = validateReplayCausality({
						mode: "authoring",
						scenario_input: scenario,
						ledger,
						product_db: fixture.db,
					});
					expect(
						report.links.filter((link) => link.link_kind === "model_to_tool"),
						`${control.toolId} invalid control`,
					).toContainEqual(expect.objectContaining({ status: "failed" }));
				},
				control,
			);
		},
	);

	it("binds a real OutputNode emission to the exact current NodeRun result pointer", async () => {
		await withFixture(async (ignoredFixture, ledger, scenario) => {
			const db = await openTempSessionDb();
			const graphVersionId = "graph_version_output_authority_366";
			await persistCompiledGraph(
				db,
				graphVersionId,
				createGraphFixtureBuilder()
					.start("start")
					.inputNode("producer", {
						prompt: "Provide authoritative output.",
						answer_label: "Output",
					})
					.outputNode("output", { label: "Authoritative output" })
					.end("end")
					.edge("e_start_producer", "start", "producer")
					.edge("e_producer_output", "producer", "output")
					.edge("e_output_end", "output", "end")
					.build(),
			);
			const clock = createDeterministicClock({
				now: "2026-07-17T08:10:00.000Z",
				step_ms: 1,
			});
			const services = createAINodeExecutionServices({
				teammateIdleRuntime: noHostProcesses,
				db,
				ids: createDeterministicIdSource("output-authority-366"),
				now: () => clock.tick(),
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new CausalSequencedCompletionAdapter([]),
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId,
				clientCommandId: "client_output_authority_366",
				requestedBy: { actorId: "actor_captain" },
			});
			expect(
				(
					await services.drainSchedulerUntilIdle({
						flowRunId: started.flowRunId,
					})
				).steps.at(-1),
			).toMatchObject({ kind: "blocked", reason: "waiting_input" });
			const request = db.sqlite
				.prepare(
					`SELECT request.input_request_id
					   FROM input_requests request
					   JOIN tool_invocations tool
					     ON tool.tool_invocation_id=request.input_request_id
					   JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
					  WHERE node.flow_run_id=?`,
				)
				.get(started.flowRunId) as { input_request_id: string };
			await services.executionControlService.answerInputRequest({
				inputRequestId: request.input_request_id,
				answer: "authoritative output 366",
				clientCommandId: "client_output_authority_answer_366",
				requestedBy: { actorId: "actor_captain" },
			});
			expect(
				(
					await services.drainSchedulerUntilIdle({
						flowRunId: started.flowRunId,
						reason: "after_input_answer",
					})
				).terminalStatus,
			).toBe("succeeded");

			const report = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: db,
			});
			expect(report.links).toContainEqual(
				expect.objectContaining({
					link_kind: "output_provenance",
					status: "verified",
				}),
			);

			const emission = db.sqlite
				.prepare(
					`SELECT emission.output_node_run_id, emission.source_node_result_id,
					        output.flow_run_id AS output_flow_run_id,
					        output.graph_node_id AS output_graph_node_id,
					        producer.node_run_id AS producer_node_run_id,
					        producer.flow_run_id AS producer_flow_run_id,
					        producer.graph_node_id AS producer_graph_node_id,
					        producer.attempt AS producer_attempt,
					        result.node_result_id AS producer_result_node_result_id
					   FROM output_node_emissions emission
					   JOIN node_runs output
					     ON output.node_run_id=emission.output_node_run_id
					   JOIN node_results result
					     ON result.node_result_id=emission.source_node_result_id
					   JOIN node_runs producer ON producer.node_run_id=result.node_run_id
					  WHERE output.flow_run_id=?`,
				)
				.get(started.flowRunId) as Record<string, unknown>;
			expect(emission).toMatchObject({
				output_flow_run_id: started.flowRunId,
				output_graph_node_id: "output",
				producer_flow_run_id: started.flowRunId,
				producer_graph_node_id: "producer",
				producer_attempt: 1,
			});
			expect(emission.producer_result_node_result_id).toBe(
				emission.source_node_result_id,
			);
		});
	});
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("rejects an unconfigured Guard at the supported fact-owner boundary with zero growth", async () => {
		await withFixture(async (fixture, ledger, scenario) => {
			const graph = requireGraphProvenance(fixture);
			const facts = () => ({
				guards: fixture.db.sqlite
					.prepare("SELECT COUNT(*) AS count FROM guard_checks")
					.get() as { count: number },
				policies: fixture.db.sqlite
					.prepare("SELECT COUNT(*) AS count FROM guard_policy_decisions")
					.get() as { count: number },
				events: fixture.db.sqlite
					.prepare("SELECT COUNT(*) AS count FROM events")
					.get() as { count: number },
			});
			const before = facts();
			expect(() =>
				recordGuardFacts(fixture.db, {
					node_run_id: graph.nodeRunId,
					guard_check_id: "guard_check_causal_unconfigured",
					guard_id: "output_guard",
					outcome: "failed",
					result: { ok: false, code: "GUARD_CONTRACT_FAILED" },
					created_at: "2026-07-17T08:00:00.000Z",
				}),
			).toThrow("guard_not_bound_to_snapshot_node");
			expect(facts()).toEqual(before);
			const report = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: fixture.db,
			});
			expect(
				report.links.filter((link) => link.link_kind === "guard_outcome"),
			).toEqual([]);
		});
	});

	it.each([0, 1])(
		"derives rejected completion authority from the normal output Guard runtime (repair limit %i)",
		async (maxRepairAttemptsPerNode) => {
			await withFixture(async (ignoredFixture, ledger, scenario) => {
				const rejectedSentinel = "runtime-only-guard-sensitive-value-366";
				const db = await openTempSessionDb();
				const graphVersionId = "graph_version_guard_authority_366";
				await persistCompiledGraph(
					db,
					graphVersionId,
					createGraphFixtureBuilder()
						.start("start")
						.aiNode("writer", {
							context_mode: "fresh",
							initial_prompt: "Return the release decision.",
							output_guard: {
								expression: {
									kind: "check",
									checker: {
										kind: "enum",
										input: { kind: "control_handoff" },
										values: ["ship"],
									},
								},
							},
						})
						.end("end")
						.edge("e_start_writer", "start", "writer")
						.edge("e_writer_end", "writer", "end")
						.build(),
				);
				const clock = createDeterministicClock({
					now: "2026-07-17T08:30:00.000Z",
					step_ms: 1,
				});
				const services = createAINodeExecutionServices({
					teammateIdleRuntime: noHostProcesses,
					db,
					ids: createDeterministicIdSource("guard-authority-366"),
					now: () => clock.tick(),
					runtimeLimits: { maxRepairAttemptsPerNode },
					model: { provider_id: "fake", model_id: "deterministic" },
					adapter: new CausalSequencedCompletionAdapter([
						rejectedSentinel,
						"ship",
					]),
				});
				const started = await services.flowRunService.startGraphVersionRun({
					graphVersionId,
					clientCommandId: "client_guard_authority_366",
					requestedBy: {
						actorId: "actor_captain",
						conversationId: "conversation_guard_authority_366",
						turnId: "turn_guard_authority_366",
					},
				});
				await services.drainSchedulerUntilIdle({
					flowRunId: started.flowRunId,
				});
				expect(readFlowRunSync(db, started.flowRunId)?.status).toBe(
					maxRepairAttemptsPerNode === 0 ? "failed" : "succeeded",
				);
				const controls = listToolInvocationsSync(db).filter(
					(invocation) =>
						invocation.flow_run_id === started.flowRunId &&
						invocation.tool_id === "tool:ai_node.complete",
				);
				expect(controls).toHaveLength(maxRepairAttemptsPerNode === 0 ? 1 : 2);
				for (const invocation of controls) {
					if (
						!invocation.source_model_call_id ||
						!invocation.source_model_tool_call_id
					) {
						throw new Error(
							"Runtime completion lacks its actual model/tool coordinate.",
						);
					}
					expect(invocation).toMatchObject({
						operation_status: "finished",
						outcome: "success",
					});
					expect(
						validateNormalizedTerminalControlAuthority({
							product_db: db,
							model_call_id: invocation.source_model_call_id,
							tool_invocation_id: invocation.tool_invocation_id,
							model_tool_call_id: invocation.source_model_tool_call_id,
							tool_id: "tool:ai_node.complete",
						}),
					).toMatchObject({ ok: true });
				}
				const rejected = db.sqlite
					.prepare(
						`SELECT node.node_run_id, node.status, turn.status AS turn_status,
					        (SELECT COUNT(*) FROM node_results result
					          WHERE result.node_run_id=node.node_run_id) AS results
					   FROM node_runs node JOIN turns turn ON turn.node_run_id=node.node_run_id
					  WHERE node.flow_run_id=? AND node.graph_node_id='writer'
					    AND node.attempt=1`,
					)
					.get(started.flowRunId) as Record<string, unknown>;
				expect(rejected).toMatchObject({
					status: "failed",
					turn_status: "failed",
					results: 0,
				});
				const guardFacts = db.sqlite
					.prepare(
						`SELECT guard.guard_id, guard.outcome, guard.result_json
					   FROM guard_checks guard
					   JOIN node_runs node ON node.node_run_id=guard.node_run_id
					  WHERE node.flow_run_id=?
					  ORDER BY guard.created_at, guard.guard_check_id`,
					)
					.all(started.flowRunId) as Array<{
					guard_id: string;
					outcome: string;
					result_json: string | null;
				}>;
				expect(
					guardFacts.map(({ guard_id: guardId, outcome }) => ({ guard_id: guardId, outcome })),
				).toEqual([
					{ guard_id: "output_guard", outcome: "failed" },
					...(maxRepairAttemptsPerNode === 0
						? []
						: [{ guard_id: "output_guard", outcome: "passed" }]),
				]);
				expect(JSON.stringify(guardFacts)).not.toContain(rejectedSentinel);

				const report = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: db,
				});
				const guardLinks = report.links.filter(
					(link) => link.link_kind === "guard_outcome",
				);
				expect(guardLinks).toHaveLength(maxRepairAttemptsPerNode === 0 ? 1 : 2);
				expect(
					guardLinks.every((link) => link.status === "verified"),
					JSON.stringify(guardLinks, null, 2),
				).toBe(true);
				expect(JSON.stringify(guardLinks)).not.toContain(rejectedSentinel);
			});
		},
	);
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("exports the exact terminal source causal chain from the live sidecar", async () => {
		await withProductionTerminalSourceFixture((fixture) => {
			const scenario = terminalSourceCausalScenario(fixture.scenarioInput);
			const expectedRoutes = [
				{
					call: fixture.parentInitialCall,
					channel_id: "terminal-parent",
					turn_ordinal: 1,
					call_ordinal: 1,
				},
				{
					call: fixture.parentResumeCall,
					channel_id: "terminal-parent",
					turn_ordinal: 1,
					call_ordinal: 2,
				},
				{
					call: fixture.mainFirstCall,
					channel_id: "terminal-main",
					turn_ordinal: 1,
					call_ordinal: 1,
				},
				{
					call: fixture.mainFinalCall,
					channel_id: "terminal-main",
					turn_ordinal: 1,
					call_ordinal: 2,
				},
				{
					call: fixture.siblingFinalCall,
					channel_id: "terminal-sibling",
					turn_ordinal: 1,
					call_ordinal: 1,
				},
			] as const;
			const routes = fixture.ledgerRows.routes;
			expect(fixture.ledgerReopened).toBe(true);
			expect(fixture.ledgerRows).toEqual(fixture.ledgerRowsBeforeReopen);
			expect(routes).toHaveLength(5);
			for (const expected of expectedRoutes) {
				expect(routes).toContainEqual(
					expect.objectContaining({
						model_call_id: expected.call.callContext.model_call_id,
						operation_id: expected.call.callContext.operation_id,
						channel_id: expected.channel_id,
						turn_ordinal: expected.turn_ordinal,
						call_ordinal: expected.call_ordinal,
						route_status: "matched",
						terminal_status: "completed",
					}),
				);
			}
			const completedResponses = fixture.ledgerRows.responses.filter(
				(row) => row.state === "completed",
			);
			expect(completedResponses).toHaveLength(5);
			expect(
				fixture.ledgerRows.responses.filter((row) => row.state === "available"),
			).toEqual([
				expect.objectContaining({
					entry_id: "response-terminal-authority-captain-368",
				}),
			]);
			expect(completedResponses.map((row) => row.entry_id).sort()).toEqual(
				routes.map((route) => route.response_entry_id).sort(),
			);

			const mainRoute = routes.find(
				(route) =>
					route.channel_id === "terminal-main" && route.call_ordinal === 1,
			);
			const siblingRoute = routes.find(
				(route) => route.channel_id === "terminal-sibling",
			);
			for (const route of [mainRoute, siblingRoute]) {
				expect(route).toMatchObject({
					parent_channel_id: "terminal-parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					parent_model_call_id:
						fixture.parentInitialCall.callContext.model_call_id,
				});
			}
			expect(mainRoute?.spawn_model_tool_call_id).toBe(
				productionTerminalSourceIds.main.spawnToolCallId,
			);
			expect(siblingRoute?.spawn_model_tool_call_id).toBe(
				productionTerminalSourceIds.sibling.spawnToolCallId,
			);
			expect(mainRoute?.spawn_tool_invocation_id).not.toBe(
				siblingRoute?.spawn_tool_invocation_id,
			);
			expect(routes).toContainEqual(
				expect.objectContaining({
					model_call_id: fixture.parentResumeCall.callContext.model_call_id,
					operation_id: fixture.parentResumeCall.callContext.operation_id,
					channel_id: "terminal-parent",
					call_ordinal: 2,
				}),
			);

			const report = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger: fixture.ledger,
				product_db: fixture.db,
			});
			expect(
				report,
				JSON.stringify(report.links.filter((link) => link.status === "failed")),
			).toMatchObject({ ok: true, result: "verified" });
			const responseLinks = report.links.filter(
				(link) => link.link_kind === "response_to_model_call",
			);
			expect(responseLinks).toHaveLength(5);
			expect(responseLinks.every((link) => link.status === "verified")).toBe(
				true,
			);
			expect(
				report.links.filter(
					(link) => link.link_kind === "agent_spawn_to_handoff",
				),
			).toEqual([
				expect.objectContaining({ status: "verified" }),
				expect.objectContaining({ status: "verified" }),
			]);
		});
	}, testTime(10_000));

	it("keeps an empty ledger non-PASS after an authentic completed terminal source causal chain", async () => {
		await withProductionTerminalSourceEmptyLedgerFixture((fixture) => {
			const scenario = terminalSourceCausalScenario(fixture.scenarioInput);
			const root = mkdtempSync(
				join(tmpdir(), "nimblings-causal-empty-ledger-370-"),
			);
			const ledger = initializeReplayLedger({
				artifact_path: join(root, "ledger.sqlite"),
				run_id: "run_causal_empty_ledger_370",
				scenario_input: fixture.scenarioInput,
			});
			try {
				const before = ledger.readRowsForExport();
				expect(before.routes).toEqual([]);
				expect(before.responses.length).toBeGreaterThan(0);
				expect(before.responses.every((row) => row.state === "available")).toBe(
					true,
				);

				const report = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: fixture.db,
				});
				expect(report).toMatchObject({ ok: false, result: "incomplete" });
				expect(
					report.links.filter(
						(link) =>
							link.link_kind === "response_to_model_call" &&
							link.status === "verified",
					),
				).toEqual([]);
				expect(ledger.readRowsForExport()).toEqual(before);
			} finally {
				ledger.close();
				rmSync(root, { recursive: true, force: true });
			}
		});
	});
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("requires exact spawn target, Teammate lane, child Turn, AgentSpawn handoff, and parent resume lineage", async () => {
		await withFixture(async (fixture, originalLedger, base, trackLedger) => {
			const scenario = scenarioWithAgentFailedRepairResponses(base);
			const authoringScenario = parseScenarioInputDocuments(
				JSON.stringify(structuredClone(scenario.scenario)),
				scenario.conversation
					.filter((entry) => entry.entry_id !== "response-spawn-parent-3")
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			originalLedger.close();
			const ledger = trackLedger(
				initializeReplayLedger({
					artifact_path: join(
						dirname(originalLedger.artifactPath),
						"agent-ledger.sqlite",
					),
					run_id: "run_causal_agent",
					scenario_input: scenario,
				}),
			);
			const authoringLedger = trackLedger(
				initializeReplayLedger({
					artifact_path: join(
						dirname(originalLedger.artifactPath),
						"agent-parent-authoring-ledger.sqlite",
					),
					run_id: "run_causal_agent_parent_authoring",
					scenario_input: authoringScenario,
				}),
			);
			await claimAlreadyCompletedCall(
				authoringLedger,
				authoringScenario,
				fixture,
				fixture.captainCall,
			);
			await writeTestGraphPreview(fixture.db, {
				graphPreviewId: "graph_preview_agent_parent_authoring",
				graphId: "graph_agent_parent_authoring",
				createdByModelCallId: fixture.captainCall.callContext.model_call_id,
				createdAt: "2026-07-24T18:00:00.000Z",
			});
			for (const call of [
				fixture.parentCall,
				fixture.childBCall,
				fixture.existingCall,
				fixture.reviewerOriginCall,
			]) {
				await claimAlreadyCompletedCall(ledger, scenario, fixture, call);
				await claimAlreadyCompletedCall(
					authoringLedger,
					authoringScenario,
					fixture,
					call,
				);
			}
			await claimAlreadyCompletedCall(
				ledger,
				scenario,
				fixture,
				fixture.childACall,
			);
			await claimAlreadyCompletedCall(
				authoringLedger,
				authoringScenario,
				fixture,
				fixture.childACall,
			);
			const childEffectivePolicy = resolveNodeAbilityPolicy({
				nodeKind: "AINode",
				graphNodeId: "spawned-agent-child-a",
				actorId: productionSpawnIds.childA.actorId,
				now: () => "2026-07-17T05:20:00.000Z",
			}).effectivePolicy;
			const childTools = createRuntimeToolInvocationService({
				db: fixture.db,
				extraHandlers: [failedIdentityToolHandler()],
			});
			const childExecution = await childTools.invokeModelToolCall({
				tool_call: {
					tool_call_id: productionChildSequence.toolCallId,
					tool_id: productionChildSequence.toolId,
					arguments_json: productionChildSequence.arguments,
				},
				surface: "ai_node_tool_call",
				effectivePolicy: childEffectivePolicy,
				provenance: {
					...fixture.childACall.request.provenance,
					model_call_id: fixture.childACall.callContext.model_call_id,
				},
				tool_invocation_id: productionChildSequence.toolInvocationId,
				operation_id: productionChildSequence.toolInvocationId,
			});
			const childFollowup = await persistToolFollowupCall(
				fixture,
				fixture.childACall,
				{
					tool_call_id: productionChildSequence.toolCallId,
					tool_id: productionChildSequence.toolId,
					arguments_json: productionChildSequence.arguments,
				},
				childExecution,
			);
			const childFollowupClaim = await ledger.claimResponse({
				scenario_input: scenario,
				request: childFollowup.request,
				call_context: childFollowup.callContext,
				product_db: fixture.db,
			});
			await persistTerminal(
				fixture,
				childFollowup,
				childFollowupClaim.response,
			);
			await claimAlreadyCompletedCall(
				authoringLedger,
				authoringScenario,
				fixture,
				childFollowup,
			);
			expect(childExecution.result.ok).toBe(false);
			const repairToolCall = childFollowupClaim.response.tool_calls?.[0];
			if (!repairToolCall) {
				throw new Error("Child repair response lacks its ordinary tool call.");
			}
			const repairTools = createRuntimeToolInvocationService({
				db: fixture.db,
				extraHandlers: [identityToolHandler()],
			});
			const childRepairExecution = await repairTools.invokeModelToolCall({
				tool_call: {
					tool_call_id: repairToolCall.tool_call_id,
					tool_id: repairToolCall.tool_id,
					arguments_json: structuredClone(repairToolCall.arguments_json),
				},
				surface: "ai_node_tool_call",
				effectivePolicy: childEffectivePolicy,
				provenance: {
					...childFollowup.request.provenance,
					model_call_id: childFollowup.callContext.model_call_id,
				},
				tool_invocation_id: "tool_invocation_child_a_repair",
				operation_id: "tool_invocation_child_a_repair",
			});
			expect(childRepairExecution.result.ok).toBe(true);
			const childTerminalCall = await persistToolFollowupCall(
				fixture,
				childFollowup,
				repairToolCall,
				childRepairExecution,
				{
					modelCallId: "model_call_child_a_terminal_after_repair",
				},
			);
			const childTerminalClaim = await ledger.claimResponse({
				scenario_input: scenario,
				request: childTerminalCall.request,
				call_context: childTerminalCall.callContext,
				product_db: fixture.db,
			});
			await persistTerminal(
				fixture,
				childTerminalCall,
				childTerminalClaim.response,
			);
			await claimAlreadyCompletedCall(
				authoringLedger,
				authoringScenario,
				fixture,
				childTerminalCall,
			);
			const terminalToolCall = childTerminalClaim.response.tool_calls?.[0];
			if (!terminalToolCall) {
				throw new Error(
					"Child terminal response lacks its completion control.",
				);
			}
			const childTerminalExecution = await repairTools.invokeModelToolCall({
				tool_call: {
					tool_call_id: terminalToolCall.tool_call_id,
					tool_id: terminalToolCall.tool_id,
					arguments_json: structuredClone(terminalToolCall.arguments_json),
				},
				surface: "ai_node_tool_call",
				effectivePolicy: childEffectivePolicy,
				provenance: {
					...childTerminalCall.request.provenance,
					model_call_id: childTerminalCall.callContext.model_call_id,
				},
				tool_invocation_id: productionChildSequence.terminalToolInvocationId,
				operation_id: productionChildSequence.terminalToolInvocationId,
			});
			expect(childTerminalExecution.result.structured).toEqual({
				kind: "ai_node.complete",
				text: productionChildSequence.terminalArguments.text,
			});
			ledger.finalizeModelCall({
				model_call_id: childFollowup.callContext.model_call_id,
				operation_id: childFollowup.callContext.operation_id,
				product_db: fixture.db,
			});
			ledger.finalizeModelCall({
				model_call_id: childTerminalCall.callContext.model_call_id,
				operation_id: childTerminalCall.callContext.operation_id,
				product_db: fixture.db,
			});
			const existingReuseCall = await fixture.startExistingReuse("completed");
			const reuseParentCall = fixture.requireReuseParentCall();
			await claimAlreadyCompletedCall(
				ledger,
				scenario,
				fixture,
				reuseParentCall,
			);
			await claimAlreadyCompletedCall(
				authoringLedger,
				authoringScenario,
				fixture,
				reuseParentCall,
			);
			await claimAlreadyCompletedCall(
				ledger,
				scenario,
				fixture,
				existingReuseCall,
			);
			await claimAlreadyCompletedCall(
				authoringLedger,
				authoringScenario,
				fixture,
				existingReuseCall,
			);
			const reviewerReuseCall = await fixture.startReviewerReuse("failed");
			await claimAlreadyCompletedCall(
				ledger,
				scenario,
				fixture,
				reviewerReuseCall,
			);
			await claimAlreadyCompletedCall(
				authoringLedger,
				authoringScenario,
				fixture,
				reviewerReuseCall,
			);
			await fixture.completeAllSpawnTurns("completed");

			const graph = requireGraphProvenance(fixture);
			const flowRun = readFlowRunSync(fixture.db, graph.flowRunId);
			if (!flowRun)
				throw new Error("Agent causal fixture lacks its parent FlowRun.");
			const parentTurns = fixture.db.sqlite
				.prepare(
					"SELECT conversation_id, turn_id FROM turns WHERE node_run_id = ?",
				)
				.all(graph.nodeRunId) as Array<{
				conversation_id: string;
				turn_id: string;
			}>;
			if (
				parentTurns.length !== 1 ||
				parentTurns[0]?.conversation_id !== graph.conversationId ||
				parentTurns[0]?.turn_id !== graph.turnId
			) {
				throw new Error(
					"Agent causal fixture lacks one exact parent Turn owner.",
				);
			}
			const parentNode = parentTurns[0];
			const acceptedResultHandoffs = (
				fixture.db.sqlite
					.prepare(`
						SELECT spawn.agent_spawn_id, child.turn_id AS child_turn_id,
						       child.actor_id AS child_actor_id,
						       child.conversation_id AS child_conversation_id,
						       child.input_item_id AS child_input_item_id,
						       result.item_id, result.text_body, result.json_body,
						       result.created_at,
						       json_extract(source.json_body, '$.model_tool_call_id') AS model_tool_call_id
						FROM agent_spawns spawn
						JOIN turns child ON child.turn_id=spawn.child_turn_id
						JOIN tool_invocations tool
						  ON tool.tool_invocation_id=spawn.agent_spawn_id
						JOIN conversation_items result ON result.item_id=tool.result_item_id
						JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
						WHERE child.parent_turn_id=?
						  AND result.conversation_id=?
						  AND result.item_kind='tool_result'
						ORDER BY result.item_ordinal
					`)
					.all(parentNode.turn_id, parentNode.conversation_id) as Array<{
					agent_spawn_id: string;
					model_tool_call_id: string;
					child_turn_id: string;
					child_actor_id: string;
					child_conversation_id: string;
					child_input_item_id: string;
					item_id: string;
					text_body: string | null;
					json_body: string | null;
					created_at: string;
				}>
			).map((row) => ({
				resultItemId: row.item_id, toolInvocationId: row.agent_spawn_id, toolCallId: row.model_tool_call_id,
				toolId: "tool:agent.spawn", ok: true, modelText: row.text_body ?? row.json_body ?? "null",
			}));
			if (acceptedResultHandoffs.length !== 6) {
				throw new Error(
					"Agent causal fixture lacks six accepted product handoffs.",
				);
			}
			const policy = resolveNodeAbilityPolicy({
				nodeKind: "AINode",
				graphNodeId: graph.graphNodeId,
				now: () => "2026-07-17T05:30:00.000Z",
			}).effectivePolicy;
			const parentRequest = (
				handoffs: Readonly<typeof acceptedResultHandoffs>,
			) =>
				buildStaticAINodeModelRequest({
					model: fixture.parentCall.request.model,
					requestProvenance: fixture.parentCall.request.provenance,
					baseInstructions: "Continue only from accepted product handoffs.",
					actorDefinition: { actorKind: "captain_agent", text: "Captain Agent." },
					sessionProjectContext: "Production resolver fixture.",
					visit: { graphNodeId: graph.graphNodeId },
					nodeTasks: { title: "Node tasks", text: "Consume the exact child results." },
					toolResultFollowups: handoffs,
					abilities: {
						effectivePolicy: policy,
						nodeKind: "AINode",
						actorKind: "captain_agent",
						toolCatalog: { specs: [] },
					},
					output: {},
				}).request;
			const followupRequest = parentRequest(acceptedResultHandoffs);
			const absentParentRequest = validateReplayCausality({
				mode: "authoring",
				scenario_input: authoringScenario,
				ledger: authoringLedger,
				product_db: fixture.db,
			});
			expect(absentParentRequest.links).toContainEqual(
				expect.objectContaining({
					link_kind: "agent_spawn_to_handoff",
					source: {
						kind: "tool_invocation",
						id: productionSpawnIds.existingReuse.toolInvocationId,
					},
					status: "failed",
					failure_code: "agent_parent_resume_missing",
				}),
			);
			const parentFollowup = await persistStartingCall(
				fixture,
				followupRequest,
				{
					modelCallId: "model_call_parent_handoff_followup",
				},
			);
			const authoringAdapter = createReplayModelProviderAdapter({
				mode: "authoring",
				ledger: authoringLedger,
				scenario_input: authoringScenario,
				product_db: () => fixture.db,
			});
			await expect(
				authoringAdapter
					.stream({
						request: parentFollowup.request,
						call_context: parentFollowup.callContext,
					})
					[Symbol.asyncIterator]()
					.next(),
			).rejects.toMatchObject({ code: "AUTHORING_WAITING_RESPONSE" });
			const waitingRecord =
				authoringAdapter.authoring_waits.firstAuthenticatedRecord();
			if (!waitingRecord) {
				throw new Error(
					"Missing provider-authenticated authoring wait record.",
				);
			}
			const waiting = waitingRecord.waiting;
			const authoringBoundary = validateReplayCausality({
				mode: "authoring",
				scenario_input: authoringScenario,
				ledger: authoringLedger,
				product_db: fixture.db,
				authoring_waiting_response: waiting,
				authoring_waiting_record: waitingRecord,
			});
			expect(
				authoringBoundary.failures,
				JSON.stringify(
					authoringBoundary.links.filter((link) => link.status === "failed"),
				),
			).toEqual(["response_missing"]);
			expect(
				authoringBoundary.links.filter(
					(link) => link.link_kind === "agent_spawn_to_handoff",
				),
			).toHaveLength(6);
			expect(
				authoringBoundary.links
					.filter((link) => link.link_kind === "agent_spawn_to_handoff")
					.every((link) => link.status === "verified"),
			).toBe(true);
			expect(
				authoringWaitingIsSoleIncompleteness({
					report: authoringBoundary,
					waiting,
					require_final_cleanup: false,
				}),
			).toBe(true);

			const strictBoundary = validateReplayCausality({
				mode: "strict",
				scenario_input: authoringScenario,
				ledger: authoringLedger,
				product_db: fixture.db,
				authoring_waiting_response: waiting,
				authoring_waiting_record: waitingRecord,
			});
			expect(strictBoundary.links).toContainEqual(
				expect.objectContaining({
					link_kind: "agent_spawn_to_handoff",
					source: {
						kind: "tool_invocation",
						id: productionSpawnIds.existingReuse.toolInvocationId,
					},
					status: "failed",
					failure_code: "agent_parent_resume_missing",
				}),
			);

			const stableAuthoringRows = authoringLedger.readRowsForExport();
			const missingRoute = stableAuthoringRows.routes.find(
				(route) =>
					route.model_call_id === parentFollowup.callContext.model_call_id,
			);
			if (!missingRoute) {
				throw new Error("Missing exact parent authoring Route control.");
			}
			const expectParentBoundaryFailure = (
				rows: typeof stableAuthoringRows,
				boundaryWaiting: typeof waiting,
				label: string,
				boundaryRecord: AuthoringWaitRegistryEvidence = waitingRecord,
			) => {
				const report = validateReplayCausality({
					mode: "authoring",
					scenario_input: authoringScenario,
					ledger: {
						artifactPath: authoringLedger.artifactPath,
						runId: authoringLedger.runId,
						readRowsForExport: () => rows,
					} as ReplayLedger,
					product_db: fixture.db,
					authoring_waiting_response: boundaryWaiting,
					authoring_waiting_record: boundaryRecord,
				});
				expect(report.links, label).toContainEqual(
					expect.objectContaining({
						link_kind: "agent_spawn_to_handoff",
						source: {
							kind: "tool_invocation",
							id: productionSpawnIds.existingReuse.toolInvocationId,
						},
						status: "failed",
						failure_code: "agent_parent_resume_missing",
					}),
				);
			};
			expectParentBoundaryFailure(
				stableAuthoringRows,
				structuredClone(waiting),
				"detached waiting proof",
			);

			const wrongRoute = structuredClone(stableAuthoringRows);
			const wrongRouteRow = wrongRoute.routes.find(
				(route) =>
					route.model_call_id === parentFollowup.callContext.model_call_id,
			);
			if (!wrongRouteRow) throw new Error("Missing wrong Route control.");
			wrongRouteRow.operation_id = "operation_wrong_parent_authoring";
			expectParentBoundaryFailure(wrongRoute, waiting, "wrong route identity");

			const duplicateRouteBase = structuredClone(stableAuthoringRows);
			const duplicateRoute = {
				...duplicateRouteBase,
				routes: [...duplicateRouteBase.routes, structuredClone(missingRoute)],
			};
			expectParentBoundaryFailure(
				duplicateRoute,
				waiting,
				"duplicate immediate and missing route",
			);

			const followupClaim = await ledger.claimResponse({
				scenario_input: scenario,
				request: parentFollowup.request,
				call_context: parentFollowup.callContext,
				product_db: fixture.db,
			});
			await persistTerminal(
				fixture,
				parentFollowup,
				followupClaim.response,
			);
			ledger.finalizeModelCall({
				model_call_id: parentFollowup.callContext.model_call_id,
				operation_id: parentFollowup.callContext.operation_id,
				product_db: fixture.db,
			});

			const baseline = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: fixture.db,
			});
			const agentLinks = baseline.links.filter(
				(link) => link.link_kind === "agent_spawn_to_handoff",
			);
			expect(agentLinks).toHaveLength(6);
			expect(agentLinks.every((link) => link.status === "verified")).toBe(true);
		});
	}, testTime(30_000));
});
