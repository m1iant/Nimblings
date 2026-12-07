import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { buildContextCompactionRequestFrom } from "../../../../turnLoop/contextCompaction";
import { assertJsonSafe, validateJsonSchemaLite } from "../../../../core";
import { isExecutionIntentionalYieldError } from "../../../../execution";
import {
	markModelRequestForRecordingNormalization,
} from "../../../../modelContext/recordingNormalization";
import {
	type ModelOutputContract,
	renderToolResultFollowups,
} from "../../../../modelContext";
import {
	createModelCancellationController,
	generateDurableModel,
	type ModelCallPersistenceEvent,
	type ModelRequest,
	type ModelResponse,
} from "../../../../model";
import {
	createStorageModelCallPersistence,
	getArtifactTextSync,
	startTurn,
	terminalizeTurn,
} from "../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import { createIntrospectionToolHandlers } from "../../../../tools";
import {
	type ProductionPersistedModelCall,
	type ProductionResolverFixture,
	withProductionResolverFixture,
} from "../../../support/replay/engine/modelCallChannelResolverProductionFixture";
import { testGraphIdForVersion } from "../../../support/harnesses/flowHarness";
import { createActionDeadline } from "../../../tooling/replay/engine/waitObserver";
import { completeAuthoringTimeoutWait } from "../../../tooling/replay/engine/runtime";
import { validateReplayCausality } from "../../../tooling/replay/engine/causalValidator";
import {
	ReplayAuthoringWaitRegistry,
	ReplayAuthoringWaitingError,
	type ReplayProviderError,
	createReplayModelProviderAdapter,
	createReplayPersistenceDecorator,
} from "../../../tooling/replay/engine/replayModelProvider";
import {
	initializeReplayLedger,
	openReplayLedger,
	ReplayLedgerError,
} from "../../../tooling/replay/engine/replayLedger";
import {
	type AuthoringWaitingResponse,
	type LoadedScenarioInput,
	isAuthenticAuthoringWaitingResponse,
	parseScenarioInputDocuments,
} from "../../../tooling/replay/engine/scenarioInput";
import { testTime } from "../../../support/common/testTime";

const graphBindingId = "graph-primary";

describe("REPLAY-002 normalized Replay model provider", () => {
	it.each(["yielded child", "graph branch"] as const)("does not spread %s deferral to a prefix-sharing response ID", async kind => {
		await withFixture(async (fixture, ledgerPath) => {
			if (kind === "graph branch") await prepareParentContinuation(fixture);
			const scenario = scenarioWithResponses(fixture, kind === "yielded child" ? [
				childResponse("recorded-child-a-1", "child-a", 1, "Child A first."),
				childResponse("recorded-child-b-1", "child-b", 1, "Child B first."),
				childResponse("recorded-worker-1", "child-b", 2, "Actually yielded."),
				childResponse("recorded-worker-10", "child-b", 3, "Never requested from the adapter."),
			] : [
				childResponse("recorded-worker-1", "teammate-graph", 1, "Deferred Graph branch."),
				childResponse("recorded-worker-10", "captain", 2, "Never requested from the adapter."),
			]);
			const missing = await persistAdditionalStartingCall(fixture,
				kind === "yielded child" ? fixture.childACall.request : fixture.parentCall.request,
				"prefix-primary-gap", {output_contract: workflowOutputContract()});
			const child = kind === "yielded child" ? await persistAdditionalStartingCall(fixture,
				fixture.childBCall.request, "prefix-yielded-child", {output_contract: workflowOutputContract()}) : undefined;
			const ledger = initializeReplayLedger({artifact_path: ledgerPath, run_id: "run-provider-prefix-deferral", scenario_input: scenario});
			try {
				const adapter = createReplayModelProviderAdapter({mode: "authoring", ledger, scenario_input: scenario, product_db: () => fixture.db});
				await expect(collect(adapter.stream({request: missing.request, call_context: missing.callContext})))
					.rejects.toBeInstanceOf(ReplayAuthoringWaitingError);
				if (child) await expect(collect(adapter.stream({request: child.request, call_context: child.callContext})))
					.rejects.toSatisfy(isExecutionIntentionalYieldError);
				expect(adapter.authoring_yields).toHaveLength(child ? 1 : 0);
				const record = adapter.authoring_waits.firstAuthenticatedRecord()!;
				const report = validateReplayCausality({mode: "authoring", ledger, scenario_input: scenario, product_db: fixture.db,
					defer_resource_cleanup: true, authoring_waiting_record: record, authoring_waiting_response: record.waiting,
					authoring_yields: adapter.authoring_yields});
				expect(report.links.find(link => link.link_id === "response:recorded-worker-1"))
					.toMatchObject({status: "inapplicable", failure_code: null});
				expect(report.links.find(link => link.link_id === "response:recorded-worker-10"))
					.toMatchObject({status: "failed", failure_code: "response_route_missing"});
				expect(ledger.readRowsForExport().responses.find(row => row.entry_id === "recorded-worker-10"))
					.toMatchObject({state: "available"});
			} finally { ledger.close(); }
		});
	});
	it("defers only the exact response whose call this adapter actually yielded before claim", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const scenario = scenarioWithResponses(fixture, [
				childResponse("recorded-child-a-1", "child-a", 1, "Child A first."),
				childResponse("recorded-child-b-1", "child-b", 1, "Child B first."),
				childResponse("recorded-child-b-2", "child-b", 2, "Not yet requested from the adapter."),
			]);
			const missing = await persistAdditionalStartingCall(fixture, fixture.childACall.request, "yield-primary-a-2", { output_contract: workflowOutputContract() });
			const child = await persistAdditionalStartingCall(fixture, fixture.childBCall.request, "yield-sibling-b-2", { output_contract: workflowOutputContract() });
			const ledger = initializeReplayLedger({artifact_path: ledgerPath, run_id: "run-provider-yield-identity", scenario_input: scenario});
			try {
				const adapter = createReplayModelProviderAdapter({mode: "authoring", ledger, scenario_input: scenario, product_db: () => fixture.db});
				await expect(collect(adapter.stream({request: missing.request, call_context: missing.callContext})))
					.rejects.toBeInstanceOf(ReplayAuthoringWaitingError);
				const record = adapter.authoring_waits.firstAuthenticatedRecord()!;
				const validate = (mode: "authoring" | "strict", evidence = adapter.authoring_yields) =>
					validateReplayCausality({mode, ledger, scenario_input: scenario, product_db: fixture.db,
						defer_resource_cleanup: true, authoring_waiting_record: record, authoring_waiting_response: record.waiting,
						authoring_yields: evidence}).links.find(link => link.link_id === "response:recorded-child-b-2");
				// A recorded response with no route has no exemption just because another call is missing.
				expect(adapter.authoring_yields).toEqual([]);
				expect(validate("authoring")).toMatchObject({status: "failed", failure_code: "response_route_missing"});
				await expect(collect(adapter.stream({request: child.request, call_context: child.callContext})))
					.rejects.toSatisfy(isExecutionIntentionalYieldError);
				expect(adapter.authoring_yields).toMatchObject([{model_call_id: child.callContext.model_call_id, operation_id: child.callContext.operation_id}]);
				expect(validate("authoring")).toMatchObject({status: "inapplicable", failure_code: null});
				expect(validate("strict")).toMatchObject({status: "failed", failure_code: "response_route_missing"});
				expect(validate("authoring", adapter.authoring_yields.map(evidence => ({...evidence}))))
					.toMatchObject({status: "failed", failure_code: "response_route_missing"});
				expect(ledger.readRowsForExport().routes).toHaveLength(1);
				expect(ledger.readRowsForExport().responses.find(row => row.entry_id === "recorded-child-b-2"))
					.toMatchObject({state: "available"});
			} finally { ledger.close(); }
		});
	});
	it("awaits the exactly-once authoring wait before or after record", async () => {
		const before = new ReplayAuthoringWaitRegistry();
		const beforeController = new AbortController();
		const pending = before.waitForFirst(beforeController.signal);
		const beforeWaiting = registryWaiting("child-a");
		before.record("model-call-before", beforeWaiting);
		await expect(pending).resolves.toBe(beforeWaiting);
		expect(before.firstRecord()).toEqual({
			model_call_id: "model-call-before",
			waiting: beforeWaiting,
		});

		const after = new ReplayAuthoringWaitRegistry();
		const afterWaiting = registryWaiting("child-b");
		after.record("model-call-after", afterWaiting);
		await expect(
			after.waitForFirst(new AbortController().signal),
		).resolves.toBe(afterWaiting);
		expect(after.firstRecord()).toEqual({
			model_call_id: "model-call-after",
			waiting: afterWaiting,
		});
	});

	it("rejects every duplicate or different authoring wait record", async () => {
		const waits = new ReplayAuthoringWaitRegistry();
		const waiting = registryWaiting("child-a");
		expect(() => waits.record("model-call-forged", waiting, {})).toThrowError(
			expect.objectContaining<Partial<ReplayProviderError>>({
				code: "AUTHORING_WAIT_REJECTED",
			}),
		);
		waits.record("model-call-a", waiting);
		for (const [modelCallId, candidate] of [
			["model-call-a", waiting],
			["model-call-b", registryWaiting("child-b")],
		] as const) {
			expect(() => waits.record(modelCallId, candidate)).toThrowError(
				expect.objectContaining<Partial<ReplayProviderError>>({
					code: "AUTHORING_ALREADY_WAITING",
				}),
			);
		}
		expect(waits.first()).toBe(waiting);
		await expect(
			waits.waitForFirstAuthenticatedRecord(new AbortController().signal),
		).rejects.toMatchObject({ code: "AUTHORING_WAIT_REJECTED" });
	});

	it("removes its abort listener when the existing deadline cancels the wait", async () => {
		const waits = new ReplayAuthoringWaitRegistry();
		const deadline = createActionDeadline({
			action_id: "registry-first-wait",
			timeout_ms: 20,
		});
		const remove = vi.spyOn(
			deadline.abort_controller.signal,
			"removeEventListener",
		);
		const pending = waits.waitForFirst(deadline.abort_controller.signal);
		const reason = new Error("deterministic deadline abort");
		deadline.abort_controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
		expect(waits.first()).toBeUndefined();
		expect(() =>
			waits.record(
				"model-call-after-abort",
				registryWaiting("child-after-abort"),
			),
		).toThrowError(
			expect.objectContaining<Partial<ReplayProviderError>>({
				code: "AUTHORING_WAIT_REJECTED",
			}),
		);
		await expect(waits.waitForFirst(new AbortController().signal)).rejects.toBe(
			reason,
		);
	});

	it("claims the exact persisted call and emits normalized text and every tool call without repair", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			await prepareParentContinuation(fixture);
			const starting = await persistAdditionalStartingCall(
				fixture,
				fixture.parentCall.request,
				"provider_tools",
				{
					tools: [echoTool()],
					output_contract: workflowOutputContract(),
				},
			);
			const scenario = scenarioWithResponses(fixture, [
				{
					entry_id: "response-spawn-parent-3",
					channel_id: "spawn-parent",
					turn_ordinal: 1,
					call_ordinal: 3,
					kind: "model_response",
					role: "assistant",
					content: "Call the exact visible echo tool.",
					tool_calls: [
						{
							tool_call_id: "call-provider-echo",
							tool_id: "tool:test.echo",
							arguments_json: { value: "exact" },
						},
					],
				},
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_exact_stream",
				scenario_input: scenario,
			});
			try {
				const beforeResponseDelivery = vi.fn(async () => undefined);
				const adapter = createReplayModelProviderAdapter({
					mode: "strict",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
					before_response_delivery: beforeResponseDelivery,
				});
				const events = await collect(
					adapter.stream({
						request: starting.request,
						call_context: starting.callContext,
					}),
				);
				const expected = scenario.model_responses.find(
					(entry) => entry.entry_id === "response-spawn-parent-3",
				);
				expect(expected).toBeDefined();
				expect(
					events.filter((event) => event.kind === "tool_call_completed"),
				).toEqual(
					expected!.response.tool_calls!.map((toolCall) => ({
						kind: "tool_call_completed",
						tool_call: toolCall,
					})),
				);
				expect(events.at(-1)).toEqual({
					kind: "completed",
					response: expected!.response,
				});
				expect(beforeResponseDelivery).toHaveBeenCalledOnce();
				expect(beforeResponseDelivery).toHaveBeenCalledWith({
					model_call_id: starting.callContext.model_call_id,
					operation_id: starting.callContext.operation_id,
				});
				expect(ledger.readRowsForExport().routes).toEqual([
					expect.objectContaining({
						model_call_id: starting.callContext.model_call_id,
						channel_id: "spawn-parent",
						turn_ordinal: 1,
						call_ordinal: 3,
						route_status: "matched",
					}),
				]);
			} finally {
				ledger.close();
			}
		});
	});

	it("preserves one symbolic current-Flow call across fresh AINode request provenance", async () => {
		await withFixture(async (fixture) => {
			const argumentsJson = {
				view: "tools",
				filter: {
					flow_run: { type: "flow_run", scope: "current" },
					tool_id: "tool:file.read",
				},
			};
			const handler = createIntrospectionToolHandlers(() => ({
				ok: true,
				summary: "unused",
			})).find((candidate) => candidate.spec.tool_id === "tool:introspection.query");
			if (!handler) throw new Error("Missing Introspection tool handler.");
			const tool = {
				id: handler.spec.tool_id,
				description: handler.spec.description,
				kind: handler.spec.kind,
				input_schema: handler.spec.input_schema,
			};
			expect(
				validateJsonSchemaLite(argumentsJson, tool.input_schema),
			).toBeNull();
			const scenario = scenarioWithResponses(fixture, [
				{
					entry_id: "response-current-flow-symbolic",
					channel_id: "spawn-parent",
					turn_ordinal: 1,
					call_ordinal: 3,
					kind: "model_response",
					role: "assistant",
					content: null,
					tool_calls: [
						{
							tool_call_id: "call-current-flow-symbolic",
							tool_id: tool.id,
							arguments_json: argumentsJson,
						},
					],
				},
			]);
			const normalized = scenario.model_responses.find(
				(entry) => entry.entry_id === "response-current-flow-symbolic",
			);
			if (!normalized) throw new Error("Missing symbolic normalized response.");
			const seenFlowRunIds: Array<string | undefined> = [];
			const adapter = createReplayModelProviderAdapter({
				mode: "strict",
				ledger: {
					async claimResponse(input) {
						seenFlowRunIds.push(input.request.provenance.flow_run_id);
						return normalized;
					},
				},
				scenario_input: scenario,
				product_db: () => fixture.db,
			});

			for (const [index, flowRunId] of [
				"flow_run_fresh_a",
				"flow_run_fresh_b",
			].entries()) {
				const request = structuredClone(fixture.parentCall.request);
				request.provenance.flow_run_id = flowRunId;
				request.tools = [tool];
				request.output_contract = workflowOutputContract();
				const events = await collect(
					adapter.stream({
						request,
						call_context: {
							model_call_id: `model_call_current_flow_${index}`,
							operation_id: `operation_current_flow_${index}`,
						},
					}),
				);
				expect(
					events.find((event) => event.kind === "tool_call_completed"),
				).toEqual({
					kind: "tool_call_completed",
					tool_call: normalized.response.tool_calls?.[0],
				});
			}

			expect(seenFlowRunIds).toEqual(["flow_run_fresh_a", "flow_run_fresh_b"]);
			expect(normalized.response.tool_calls?.[0]?.arguments_json).toEqual(
				argumentsJson,
			);
			const sortedJson = JSON.stringify(normalized);
			expect(sortedJson).not.toContain("flow_run_fresh_a");
			expect(sortedJson).not.toContain("flow_run_fresh_b");
		});
	});

	it("does not claim or route a normalized response when cancellation already won", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const scenario = scenarioWithResponses(fixture, []);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_cancelled_before_claim",
				scenario_input: scenario,
			});
			try {
				const productDb = vi.fn(() => fixture.db);
				const adapter = createReplayModelProviderAdapter({
					mode: "strict",
					ledger,
					scenario_input: scenario,
					product_db: productDb,
				});
				const cancellation = createModelCancellationController();
				cancellation.abort("cancelled");
				const events = await collect(
					adapter.stream({
						request: fixture.parentCall.request,
						call_context: fixture.parentCall.callContext,
						cancellation,
					}),
				);
				expect(events).toEqual([
					{
						kind: "failed",
						error: {
							code: "cancelled",
							message: "Model call was cancelled.",
							retryable: false,
							provider_id: fixture.parentCall.request.model.provider_id,
							model_id: fixture.parentCall.request.model.model_id,
						},
					},
				]);
				expect(productDb).not.toHaveBeenCalled();
				const rows = ledger.readRowsForExport();
				expect(rows.routes).toEqual([]);
				expect(
					rows.responses.find(
						(row) => row.entry_id === "response-spawn-parent-1",
					),
				).toMatchObject({ state: "available" });
			} finally {
				ledger.close();
			}
		});
	});

	it("streams no normalized response when cancellation wins during an admitted claim", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const scenario = scenarioWithResponses(fixture, []);
			let releaseClaim!: () => void;
			let markClaimStarted!: () => void;
			const claimStarted = new Promise<void>((resolve) => {
				markClaimStarted = resolve;
			});
			const claimGate = new Promise<void>((resolve) => {
				releaseClaim = resolve;
			});
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_cancelled_during_claim",
				scenario_input: scenario,
				faults: {
					async before_claim_transaction() {
						markClaimStarted();
						await claimGate;
					},
				},
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "strict",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				const cancellation = createModelCancellationController();
				const running = collect(
					adapter.stream({
						request: fixture.parentCall.request,
						call_context: fixture.parentCall.callContext,
						cancellation,
					}),
				);
				await claimStarted;
				cancellation.abort("shutdown");
				releaseClaim();
				const events = await running;
				expect(events).toEqual([
					{
						kind: "failed",
						error: {
							code: "interrupted",
							message: "Model call was interrupted.",
							retryable: false,
							provider_id: fixture.parentCall.request.model.provider_id,
							model_id: fixture.parentCall.request.model.model_id,
						},
					},
				]);
				const rows = ledger.readRowsForExport();
				expect(rows.routes).toEqual([
					expect.objectContaining({
						model_call_id: fixture.parentCall.callContext.model_call_id,
						route_status: "matched",
					}),
				]);
				expect(
					rows.responses.find(
						(row) => row.entry_id === "response-spawn-parent-1",
					),
				).toMatchObject({ state: "claimed" });
			} finally {
				ledger.close();
			}
		});
	});

	it.each([false, true])("persists real progress before claim and finalizes after terminal (hosted activity: %s)", async (withHostedActivity) => {
		await withFixture(async (fixture, ledgerPath) => {
			await prepareParentContinuation(fixture);
			const request = additionalWorkflowRequest(fixture.parentCall.request);
			const scenario = scenarioWithResponses(fixture, [
				workflowEchoResponse("response-parent-progress-before-claim"),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_durable_progress",
				scenario_input: scenario,
			});
			const modelCallId = "model_call_durable_progress";
			const delegated: ModelCallPersistenceEvent[] = [];
			let observedPendingClaim = false;
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "strict", ledger, scenario_input: scenario,
					product_db: () => fixture.db,
					before_response_delivery() {
						expect(delegated.map((event) => event.event_type)).toEqual([
							"model.model_call.started", "model.model_call.progress",
						]);
						expect(delegated[1]?.payload).toEqual({
							progress: { phase: "preparing_provider_request", evidence: "model_call_started" },
						});
						expect(ledger.readRowsForExport().routes).toEqual([
							expect.objectContaining({ model_call_id: modelCallId, route_status: "matched", terminal_status: "pending" }),
						]);
						observedPendingClaim = true;
					},
				});
				const storage = createStorageModelCallPersistence({ db: fixture.db });
				const persistence = createReplayPersistenceDecorator({
					ledger, product_db: () => fixture.db,
					authoring_waits: adapter.authoring_waits,
					preclaim_cancellations: adapter.preclaim_cancellations,
				})({
					allocateIds: (input) => storage.allocateIds(input),
					writeArtifact: (input) => storage.writeArtifact(input),
					async appendEvent(event) {
						await storage.appendEvent(event);
						delegated.push(event);
					},
				});
				const response = await generateDurableModel({
					request, persistence,
					adapter: {
						...adapter,
						async *stream(input) {
							for await (const event of adapter.stream(input)) {
								// Focused model-stream fixture; the real gateway persists this fact.
								if (withHostedActivity && event.kind === "completed") yield {
									kind: "hosted_tool_call" as const,
									tool_call: { provider_tool_call_id: "search-progress", tool_id: "tool:web.search" as const, status: "completed", action: { type: "search", query: "test progress" } },
								};
								yield event;
							}
						},
					},
					execution: { model_call_id: modelCallId, operation_id: modelCallId },
				});
				expect(response.status).toBe("completed");
				expect(observedPendingClaim).toBe(true);
				expect(delegated.at(-1)?.event_type).toBe("model.model_call.completed");
				const rows = ledger.readRowsForExport();
				expect(rows.routes).toEqual([
					expect.objectContaining({ model_call_id: modelCallId, route_status: "matched", terminal_status: "completed" }),
				]);
				expect(rows.responses.find((row) => row.entry_id === "response-parent-progress-before-claim"))
					.toMatchObject({ state: "completed" });
				expect(fixture.db.sqlite.prepare(
					"SELECT event_type FROM events WHERE operation_id = ? ORDER BY event_seq",
				).all(modelCallId)).toEqual(expect.arrayContaining([
					{ event_type: "model_call.progress" }, { event_type: "operation.terminal" },
				]));
				if (withHostedActivity) {
					expect(delegated.some((event) => event.event_type === "model.model_call.hosted_activity")).toBe(true);
					expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE operation_id=? AND event_type='model_call.hosted_activity'").get(modelCallId))
						.toEqual({ count: 1 });
				}
				const reopened = openReplayLedger({ artifact_path: ledgerPath, run_id: "run_provider_durable_progress", product_db: fixture.db });
				try {
					expect(reopened.readRowsForExport().routes).toEqual(rows.routes);
				} finally {
					reopened.close();
				}
			} finally {
				ledger.close();
			}
		});
	});

	it("preserves the actual rejected-response diagnostic when a tool reply reaches a tool-free request", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			await prepareParentContinuation(fixture);
			const request = { ...additionalWorkflowRequest(fixture.parentCall.request), tools: [] };
			const scenario = scenarioWithResponses(fixture, [workflowEchoResponse("response-invalid-for-compaction")]);
			const ledger = initializeReplayLedger({ artifact_path: ledgerPath, run_id: "run_rejected_response", scenario_input: scenario });
			try {
				const adapter = createReplayModelProviderAdapter({ mode: "strict", ledger, scenario_input: scenario, product_db: () => fixture.db });
				const persistence = createReplayPersistenceDecorator({ ledger, product_db: () => fixture.db, authoring_waits: adapter.authoring_waits })(createStorageModelCallPersistence({ db: fixture.db }));
				const response = await generateDurableModel({ request, adapter, persistence, execution: { model_call_id: "rejected_compaction_reply", operation_id: "rejected_compaction_reply" } });
				expect(response.status).toBe("failed");
				expect(response.error?.message).toContain("not visible in the exact actual request");
				expect(response.error?.message).not.toContain("Terminal finalization");
				const rows = ledger.readRowsForExport();
				expect(rows.routes).toEqual([expect.objectContaining({ route_status: "invalid", failure_code: "TOOL_NOT_VISIBLE" })]);
				expect(rows.responses.find(row => row.entry_id === "response-invalid-for-compaction")).toMatchObject({ state: "available" });
				expect(fixture.db.sqlite.prepare("SELECT operation_status, outcome FROM operations WHERE operation_id = ?").get("rejected_compaction_reply")).toEqual({ operation_status: "crashed", outcome: "failure" });
			} finally { ledger.close(); }
		});
	});

	it.each([
		{ actual: "conversation", recorded: "context_compaction", ok: false },
		{ actual: "context_compaction", recorded: "conversation", ok: false },
		{ actual: "context_compaction", recorded: "context_compaction", ok: true },
	] as const)("keeps $recorded replies aligned with actual $actual requests", async ({ actual, recorded, ok }) => {
		await withFixture(async (fixture, ledgerPath) => {
			await prepareParentContinuation(fixture);
			const original = additionalWorkflowRequest(fixture.parentCall.request);
			const request: ModelRequest = actual === "context_compaction"
				? buildContextCompactionRequestFrom({ ...original, tools: [] })
				: { ...original, tools: [] };
			const scenario = scenarioWithResponses(fixture, [{ ...workflowEchoResponse("purpose-reply"), request_purpose: recorded, content: "A concise history checkpoint.", tool_calls: [] }]);
			const ledger = initializeReplayLedger({ artifact_path: ledgerPath, run_id: "run_purpose", scenario_input: scenario });
			try {
				const adapter = createReplayModelProviderAdapter({ mode: "strict", ledger, scenario_input: scenario, product_db: () => fixture.db });
				const persistence = createReplayPersistenceDecorator({ ledger, product_db: () => fixture.db, authoring_waits: adapter.authoring_waits })(createStorageModelCallPersistence({ db: fixture.db }));
				const response = await generateDurableModel({ request, adapter, persistence, execution: { model_call_id: "purpose_call", operation_id: "purpose_call" } });
				expect(response.status).toBe(ok ? "completed" : "failed");
				const rows = ledger.readRowsForExport();
				expect(rows.responses.find(row => row.entry_id === "purpose-reply")?.state).toBe(ok ? "completed" : "available");
				if (!ok) {
					expect(response.error?.message).toContain("actual ModelRequest");
					expect(rows.routes[0]).toMatchObject({ route_status: "invalid", failure_code: "REQUEST_PURPOSE_MISMATCH" });
				}
			} finally { ledger.close(); }
		});
	});

	it("persists one pre-claim cancellation terminal without a route or decorator failure", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			await prepareParentContinuation(fixture);
			const request = additionalWorkflowRequest(fixture.parentCall.request);
			const scenario = scenarioWithResponses(fixture, [
				workflowEchoResponse("response-parent-cancel-before-claim"),
			]);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_durable_cancelled_before_claim",
				scenario_input: scenario,
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "strict",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				const persistence = createReplayPersistenceDecorator({
					ledger,
					product_db: () => fixture.db,
					authoring_waits: adapter.authoring_waits,
					preclaim_cancellations: adapter.preclaim_cancellations,
				})(createStorageModelCallPersistence({ db: fixture.db }));
				const cancellation = createModelCancellationController();
				cancellation.abort("cancelled");
				const response = await generateDurableModel({
					request,
					adapter,
					persistence,
					cancellation,
					execution: {
						model_call_id: "model_call_durable_cancel_before_claim",
						operation_id: "model_call_durable_cancel_before_claim",
					},
				});
				expect(response.status).toBe("cancelled");
				expect(
					fixture.db.sqlite
						.prepare(
							`SELECT operation_status, outcome
							 FROM operations WHERE operation_id = ?`,
						)
						.get("model_call_durable_cancel_before_claim"),
				).toEqual({
					operation_status: "finished",
					outcome: "cancelled",
				});
				expect(
					fixture.db.sqlite
						.prepare(
							`SELECT COUNT(*) AS value
							 FROM events
							 WHERE operation_id = ?
							   AND event_type = 'operation.terminal'`,
						)
						.get("model_call_durable_cancel_before_claim"),
				).toEqual({ value: 1 });
				const rows = ledger.readRowsForExport();
				expect(rows.routes).toEqual([]);
				expect(
					rows.responses.find(
						(row) => row.entry_id === "response-parent-cancel-before-claim",
					),
				).toMatchObject({ state: "available" });
			} finally {
				ledger.close();
			}
		});
	});

	it("durably finalizes the exact claimed route when cancellation wins during claim", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			await prepareParentContinuation(fixture);
			const request = additionalWorkflowRequest(fixture.parentCall.request);
			const scenario = scenarioWithResponses(fixture, [
				workflowEchoResponse("response-parent-cancel-during-claim"),
			]);
			let releaseClaim!: () => void;
			let markClaimStarted!: () => void;
			const claimStarted = new Promise<void>((resolve) => {
				markClaimStarted = resolve;
			});
			const claimGate = new Promise<void>((resolve) => {
				releaseClaim = resolve;
			});
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_durable_cancelled_during_claim",
				scenario_input: scenario,
				faults: {
					async before_claim_transaction() {
						markClaimStarted();
						await claimGate;
					},
				},
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "strict",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				const persistence = createReplayPersistenceDecorator({
					ledger,
					product_db: () => fixture.db,
					authoring_waits: adapter.authoring_waits,
					preclaim_cancellations: adapter.preclaim_cancellations,
				})(createStorageModelCallPersistence({ db: fixture.db }));
				const cancellation = createModelCancellationController();
				const running = generateDurableModel({
					request,
					adapter,
					persistence,
					cancellation,
					execution: {
						model_call_id: "model_call_durable_cancel_during_claim",
						operation_id: "model_call_durable_cancel_during_claim",
					},
				});
				await claimStarted;
				cancellation.abort("shutdown");
				releaseClaim();
				const response = await running;
				expect(response.status).toBe("interrupted");
				expect(
					fixture.db.sqlite
						.prepare(
							`SELECT operation_status, outcome
							 FROM operations WHERE operation_id = ?`,
						)
						.get("model_call_durable_cancel_during_claim"),
				).toEqual({
					operation_status: "finished",
					outcome: "interrupted",
				});
				expect(
					fixture.db.sqlite
						.prepare(
							`SELECT COUNT(*) AS value
							 FROM events
							 WHERE operation_id = ?
							   AND event_type = 'operation.terminal'`,
						)
						.get("model_call_durable_cancel_during_claim"),
				).toEqual({ value: 1 });
				const rows = ledger.readRowsForExport();
				expect(rows.routes).toEqual([
					expect.objectContaining({
						model_call_id: "model_call_durable_cancel_during_claim",
						route_status: "matched",
						terminal_status: "interrupted",
					}),
				]);
				expect(
					rows.responses.find(
						(row) => row.entry_id === "response-parent-cancel-during-claim",
					),
				).toMatchObject({ state: "interrupted" });
			} finally {
				ledger.close();
			}
		});
	});

	it("returns the accepted exact authoring handoff for one missing channel coordinate and emits no fake response", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const scenario = scenarioWithResponses(fixture, [
				childResponse("response-child-a-1", "child-a", 1, "child A first"),
				childResponse("response-child-b-1", "child-b", 1, "child B first"),
				childResponse("response-child-b-2", "child-b", 2, "child B second"),
			]);
			const starting = await persistAdditionalStartingCall(
				fixture,
				fixture.childACall.request,
				"authoring_child_a_2",
				{ output_contract: workflowOutputContract() },
			);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_authoring_wait",
				scenario_input: scenario,
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "authoring",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				let failure: unknown;
				try {
					await collect(
						adapter.stream({
							request: starting.request,
							call_context: starting.callContext,
						}),
					);
				} catch (error) {
					failure = error;
				}
				expect(failure).toBeInstanceOf(ReplayAuthoringWaitingError);
				expect(isExecutionIntentionalYieldError(failure)).toBe(true);
				const waiting = (failure as ReplayAuthoringWaitingError)
					.waiting;
				expect(waiting).toMatchObject({
					status: "authoring_waiting_response",
					code: "AUTHORING_WAITING_RESPONSE",
					exit_code: 20,
					channel_kind: "spawned_agent",
					verified_prior_runtime_facts: "none",
					coordinate: {
						channel_id: "child-a",
						turn_ordinal: 1,
						call_ordinal: 2,
					},
				});
				expect(
					adapter.authoring_waits.waitingForModelCall(
						starting.callContext.model_call_id,
					),
				).toEqual(waiting);
				expect(adapter.authoring_waits.firstRecord()).toEqual({
					model_call_id: starting.callContext.model_call_id,
					waiting,
				});
				const requestRow = fixture.db.sqlite
					.prepare(
						`SELECT 'model-call:' || call.model_call_id || ':' ||
						   (SELECT MIN(event.event_seq) FROM events event
						     WHERE event.operation_id=call.model_call_id) AS request_ref
						 FROM model_calls call WHERE call.model_call_id = ?`,
					)
					.get(starting.callContext.model_call_id) as {
					request_ref: string;
				};
				const authenticated =
					adapter.authoring_waits.firstAuthenticatedRecord();
				expect(authenticated).toEqual({
					model_call_id: starting.callContext.model_call_id,
					operation_id: starting.callContext.operation_id,
					request_ref: requestRow.request_ref,
					coordinate: {
						channel_id: "child-a",
						turn_ordinal: 1,
						call_ordinal: 2,
					},
					waiting,
				});
				await expect(
					adapter.authoring_waits.waitForFirstAuthenticatedRecord(
						new AbortController().signal,
					),
				).resolves.toBe(authenticated);
				expect(ledger.readRowsForExport().routes).toEqual([
					expect.objectContaining({
						channel_id: "child-a",
						route_status: "missing",
						failure_code: "RESPONSE_MISSING",
					}),
				]);
			} finally {
				ledger.close();
			}
		});
	});

	it("registers the authenticated Captain /3/3 wait with the actual bounded Graph-inspect projection", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const captainProvenance = fixture.captainCall.request.provenance;
			if (!captainProvenance.actor_id || !captainProvenance.conversation_id) {
				throw new Error("Captain fixture lacks Actor/Conversation provenance.");
			}
			const captainTurnIds = [
				"turn_captain_2_graph_inspect",
				"turn_captain_3_graph_inspect",
			];
			for (const [index, turnId] of captainTurnIds.entries()) {
				const createdAt = `2026-08-15T00:00:0${index + 1}.000Z`;
				fixture.db.transaction((tx) => {
					const input = appendAcceptedItemInTx(tx, {
						item_id: `item_${turnId}`,
						conversation_id: captainProvenance.conversation_id!,
						item_kind: "user_input",
						text_body: `Captain Graph-inspect prompt ${index + 2}.`,
						created_at: createdAt,
					});
					createTurnInTx(tx, {
						turn_id: turnId,
						conversation_id: captainProvenance.conversation_id!,
						input_item_id: input.item_id,
						actor_id: captainProvenance.actor_id!,
						created_at: createdAt,
					});
				});
				startTurn(fixture.db, turnId, createdAt);
				if (index === 0) {
					terminalizeTurn(fixture.db, {
						turn_id: turnId,
						status: "completed",
						terminal_at: "2026-08-15T00:00:01.500Z",
					});
				}
			}
			const turnThreeTemplate = structuredClone(fixture.captainCall.request);
			turnThreeTemplate.provenance.turn_id = captainTurnIds[1];
			for (const callOrdinal of [1, 2]) {
				const prior = await persistAdditionalStartingCall(
					fixture,
					turnThreeTemplate,
					`graph_inspect_captain_3_${callOrdinal}`,
					{ output_contract: workflowOutputContract() },
				);
				await persistCompletedCall(fixture, prior, {
					status: "completed",
					assistant_text: `Grounded prior Captain call ${callOrdinal}.`,
					tool_calls: [],
				});
			}
			const graphId = "graph-stable";
			const previewId = "preview-stable";
			const structured = {
				graph: {
					graph_id: graphId,
					session_id: "session-stable",
					latest_preview_id: previewId,
					created_at: "2026-08-15T00:00:00.000Z",
				},
				graph_id: graphId,
				status: "unconfirmed",
				selected_kind: "preview",
				selected_preview_id: previewId,
				selected_version_id: null,
				selected_snapshot_id: null,
				snapshot_event_seq: 1,
				selected_preview: {
					graph_preview_id: previewId,
					graph_id: graphId,
					preview_hash: "hash-stable",
					fragments: Array.from({ length: 82 }, (_, index) => ({
						index,
						text: "x".repeat(900),
					})),
				},
				selected_version: null,
				recent_revisions: [
					{ kind: "preview", graph_preview_id: previewId, graph_id: graphId },
				],
				total_revision_count: 1,
				truncated: false,
			};
			const modelText = JSON.stringify(
				Object.fromEntries(Object.entries(structured).reverse()),
			);
			const request = structuredClone(turnThreeTemplate);
			request.input = [
				...request.input,
				...renderToolResultFollowups([
					{
						toolCallId: "tool-call-graph-inspect-captain-3-2",
						toolId: "tool:graph.inspect",
						ok: true,
						summary: "Inspected the selected Graph revision authority.",
						modelText,
						structured,
						contentRefs: ["content-graph-inspect-captain-3-2"],
						toolArguments: {
							graph_id: graphId,
							graph_preview_id: previewId,
						},
					},
				]),
			];
			request.output_contract = workflowOutputContract();
			markModelRequestForRecordingNormalization(request, {
				source: "llm_context_builder",
			});
			const rawRequest = JSON.stringify(request);
			const starting = await persistAdditionalStartingCall(
				fixture,
				request,
				"authoring_large_graph_inspect_captain_3_3",
				{ output_contract: workflowOutputContract() },
			);
			const requestRow = fixture.db.sqlite
				.prepare(
					`SELECT 'model-call:' || call.model_call_id || ':' ||
					   (SELECT MIN(event.event_seq) FROM events event
					     WHERE event.operation_id=call.model_call_id) AS request_ref
					 FROM model_calls call WHERE call.model_call_id = ?`,
				)
				.get(starting.callContext.model_call_id) as { request_ref: string };
			const scenario = scenarioAtCaptainThirdCall(fixture);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_authoring_large_graph_inspect_captain_3_3",
				scenario_input: scenario,
			});
			const adapter = createReplayModelProviderAdapter({
				mode: "authoring",
				ledger,
				scenario_input: scenario,
				product_db: () => fixture.db,
			});

			await expect(
				collect(
					adapter.stream({
						request,
						call_context: starting.callContext,
					}),
				),
			).rejects.toBeInstanceOf(ReplayAuthoringWaitingError);
			const record = adapter.authoring_waits.firstAuthenticatedRecord();
			if (!record) throw new Error("Graph-inspect wait was not registered.");
			expect(record.coordinate).toEqual({
				channel_id: "captain",
				turn_ordinal: 3,
				call_ordinal: 3,
			});
			expect(record.waiting.channel_kind).toBe("captain");
			const publicItem = (
				record.waiting.actual_request.input as readonly Record<
					string,
					unknown
				>[]
			).find(
				(item) =>
					(item.tool_result as { toolId?: string } | undefined)?.toolId ===
					"tool:graph.inspect",
			);
			// The builder now bounds this oversized result before the handoff sees it.
			// The handoff must retain that actual projection, not restore the raw body.
			const projected = request.input.find((item) => item.tool_result?.toolId === "tool:graph.inspect")?.tool_result;
			expect(projected?.structured).toMatchObject({
				graph_id: graphId, selected_preview_id: previewId,
				model_projection: { omitted: true },
			});
			expect(publicItem?.text).toContain('"model_projection":{"omitted":true');
			expect(publicItem?.text).not.toContain(JSON.stringify(structured));
			expect(publicItem?.text).not.toContain(modelText);
			expect(
				(publicItem?.tool_result as { structured?: unknown })?.structured,
			).toEqual(projected?.structured);
			expect(isAuthenticAuthoringWaitingResponse(record.waiting)).toBe(true);
			await expect(
				adapter.authoring_waits.waitForFirstAuthenticatedRecord(
					new AbortController().signal,
				),
			).resolves.toBe(record);
			expect(record.request_ref).toBe(requestRow.request_ref);
			expect(
				getArtifactTextSync(fixture.db, requestRow.request_ref),
			).toBeNull();
			expect(record.waiting.actual_request).not.toEqual(request);
			expect(rawRequest.length).toBeGreaterThan(60_000);
			expect(ledger.readRowsForExport().routes).toEqual([
				expect.objectContaining({
					model_call_id: starting.callContext.model_call_id,
					channel_id: "captain",
					turn_ordinal: 3,
					call_ordinal: 3,
					route_status: "missing",
					failure_code: "RESPONSE_MISSING",
				}),
			]);
			ledger.close();
		});
	});

	it.each([
		{
			name: "captain",
			kind: "captain",
			channelId: "captain",
			turnOrdinal: 2,
			callOrdinal: 1,
		},
		{
			name: "graph",
			kind: "graph_ai_node",
			channelId: "spawn-parent",
			turnOrdinal: 1,
			callOrdinal: 3,
		},
		{
			name: "spawned",
			kind: "spawned_agent",
			channelId: "child-a",
			turnOrdinal: 1,
			callOrdinal: 2,
		},
	] as const)(
		"publishes the deterministic v2 $name handoff from its actual missing route",
		async (route) => {
			await withFixture(async (fixture, ledgerPath) => {
				if (route.name === "graph") await prepareParentContinuation(fixture);
				const template =
					route.name === "captain"
						? createCaptainFollowupRequest(fixture)
						: route.name === "graph"
							? fixture.parentCall.request
							: fixture.childACall.request;
				const starting = await persistAdditionalStartingCall(
					fixture,
					template,
					`authoring_${route.name}_kind`,
					{ output_contract: workflowOutputContract() },
				);
				const scenario =
					route.name === "captain"
						? scenarioWithCaptainFollowup(fixture)
						: scenarioWithResponses(
								fixture,
								route.name === "spawned"
									? [
											childResponse(
												"response-child-a-1-route-kind",
												"child-a",
												1,
												"child A first",
											),
										]
									: [],
							);
				const ledger = initializeReplayLedger({
					artifact_path: ledgerPath,
					run_id: `run_provider_authoring_${route.name}_kind`,
					scenario_input: scenario,
				});
				try {
					const adapter = createReplayModelProviderAdapter({
						mode: "authoring",
						ledger,
						scenario_input: scenario,
						product_db: () => fixture.db,
					});
					let failure: unknown;
					try {
						await collect(
							adapter.stream({
								request: starting.request,
								call_context: starting.callContext,
							}),
						);
					} catch (error) {
						failure = error;
					}
					expect(failure, JSON.stringify(failure)).toBeInstanceOf(
						ReplayAuthoringWaitingError,
					);
					const waiting = (failure as ReplayAuthoringWaitingError)
						.waiting;
					expect(waiting).toMatchObject({
						schema_version: 1,
						coordinate: {
							channel_id: route.channelId,
							turn_ordinal: route.turnOrdinal,
							call_ordinal: route.callOrdinal,
						},
						channel_kind: route.kind,
						verified_prior_runtime_facts: "none",
					});
					expect(waiting.visible_tools).toEqual(waiting.actual_request.tools);
					expect(waiting.actual_request.input).toEqual([
						expect.objectContaining({
							text:
								route.name === "captain"
									? "Continue the provider handoff fixture."
									: route.name === "graph"
										? "Resolve spawn parent."
										: "Resolve child_a.",
						}),
					]);
					if (route.kind !== "captain") {
						expect(JSON.stringify(waiting.actual_request)).not.toContain(
							"Every AINode with a restrictive ability_request.tools.toolIds policy",
						);
						expect(
							waiting.visible_tools.some(
								(tool) =>
									typeof tool.id === "string" &&
									tool.id.startsWith("tool:graph."),
							),
						).toBe(false);
					}
					expect(waiting.actual_request.tools).toEqual(starting.request.tools ?? []);
					expect(Object.isFrozen(waiting)).toBe(true);
					expect(ledger.readRowsForExport().routes).toEqual([
						expect.objectContaining({
							model_call_id: starting.callContext.model_call_id,
							operation_id: starting.callContext.operation_id,
							channel_id: route.channelId,
							turn_ordinal: route.turnOrdinal,
							call_ordinal: route.callOrdinal,
							route_status: "missing",
							failure_code: "RESPONSE_MISSING",
						}),
					]);
				} finally {
					ledger.close();
				}
			});
		},
	);

	it("rejects missing, unrecognized, or declaration-mismatched route kinds before registering a wait", async () => {
		await withFixture(async (fixture) => {
			const request = additionalWorkflowRequest(fixture.captainCall.request);
			const scenario = scenarioWithResponses(fixture, []);
			for (const details of [
				{
					channel_id: "captain",
					turn_ordinal: 1,
					call_ordinal: 2,
				},
				{
					channel_id: "captain",
					channel_kind: "future_channel",
					turn_ordinal: 1,
					call_ordinal: 2,
				},
			] as const) {
				const adapter = createReplayModelProviderAdapter({
					mode: "authoring",
					ledger: {
						async claimResponse() {
							throw new ReplayLedgerError(
								"RESPONSE_MISSING",
								"Focused invalid route kind.",
								details,
							);
						},
					},
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				await expect(
					collect(
						adapter.stream({
							request,
							call_context: fixture.captainCall.callContext,
						}),
					),
				).rejects.toMatchObject({ code: "AUTHORING_COORDINATE_INVALID" });
				expect(adapter.authoring_waits.first()).toBeUndefined();
			}

			const adapter = createReplayModelProviderAdapter({
				mode: "authoring",
				ledger: {
					async claimResponse() {
						throw new ReplayLedgerError(
							"RESPONSE_MISSING",
							"Focused declaration mismatch.",
							{
								channel_id: "captain",
								channel_kind: "graph_ai_node",
								turn_ordinal: 1,
								call_ordinal: 2,
							},
						);
					},
				},
				scenario_input: scenario,
				product_db: () => fixture.db,
			});
			await expect(
				collect(
					adapter.stream({
						request,
						call_context: fixture.captainCall.callContext,
					}),
				),
			).rejects.toMatchObject({
				diagnostics: expect.arrayContaining([
					expect.objectContaining({ code: "AUTHORING_CALLER_CHANNEL" }),
				]),
			});
			expect(adapter.authoring_waits.first()).toBeUndefined();
		});
	});

	it("binds a delayed provider record to one exact pre-deadline missing Route and live request authority", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const base = scenarioWithResponses(fixture, [
				childResponse("response-child-a-1", "child-a", 1, "child A first"),
				childResponse("response-child-b-1", "child-b", 1, "child B first"),
				childResponse("response-child-b-2", "child-b", 2, "child B second"),
			]);
			const timeoutWait = {
				kind: "flow.status",
				flow_run: {
					type: "flow_run",
					scope: "last_started",
					graph_binding_id: graphBindingId,
				},
				status: "failed",
			} as const;
			const scenarioDocument = {
				...structuredClone(base.scenario),
				actions: [
					...structuredClone(base.scenario.actions),
					{
						action_id: "predeadline-flow-wait",
						kind: "graph.preview.wait",
						target: {
							ref: {
								type: "preview",
								scope: "latest",
								graph_binding_id: graphBindingId,
							},
						},
						payload: {},
						wait_for: timeoutWait,
						timeout_ms: 120_000,
					},
				],
			};
			const scenario = parseScenarioInputDocuments(
				JSON.stringify(scenarioDocument),
				base.conversation.map((entry) => JSON.stringify(entry)).join("\n"),
			);
			await fixture.startExistingReuse("completed");
			await fixture.completeAllSpawnTurns("completed");
			await fixture.resumeParentAfterInitialChildren();
			const starting = await persistAdditionalStartingCall(
				fixture,
				fixture.parentCall.request,
				"authoring_predeadline_parent_3",
				{ output_contract: workflowOutputContract() },
			);
			const flowRunId = starting.request.provenance.flow_run_id;
			if (!flowRunId) throw new Error("Focused call lacks its FlowRun.");
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_authoring_predeadline",
				scenario_input: scenario,
			});
			let releaseRecord!: () => void;
			const recordGate = new Promise<void>((resolve) => {
				releaseRecord = resolve;
			});
			let markRouteCommitted!: () => void;
			const routeCommitted = new Promise<void>((resolve) => {
				markRouteCommitted = resolve;
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "authoring",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
					async before_authoring_wait_record() {
						markRouteCommitted();
						await recordGate;
					},
				});
				const streaming = collect(
					adapter.stream({
						request: starting.request,
						call_context: starting.callContext,
					}),
				).catch((error: unknown) => error);
				await routeCommitted;

				const context = {
					action_id: "predeadline-flow-wait",
					wait_for: timeoutWait,
					state: {
						session_id: fixture.db.session.session_id,
						graphs: [
							{
								binding_id: graphBindingId,
								graph_id: graphIdForCall(starting),
								graph_preview_id: "preview-focused",
								graph_version_id:
									starting.request.provenance.graph_version_id ?? null,
								flow_run_id: flowRunId,
							},
						],
					},
					wall_started_at_ms: 0,
					wall_expires_at_ms: Date.now() + 30_000,
				} as const;
				const boundary = ledger.captureAuthoringTimeoutMissingCallBoundary(
					context,
					fixture.db,
				);
				expect(boundary).toBeDefined();
				const missingRoute = ledger
					.readRowsForExport()
					.routes.find((route) => route.failure_code === "RESPONSE_MISSING");
				if (!missingRoute)
					throw new Error("Focused ledger lacks its missing Route.");
				if (typeof missingRoute.observed_at !== "string")
					throw new Error("Focused missing Route lacks its observed time.");
				const observedAt = Date.parse(missingRoute.observed_at);
				expect(Number.isFinite(observedAt)).toBe(true);
				expect(
					ledger.captureAuthoringTimeoutMissingCallBoundary(
						{ ...context, wall_expires_at_ms: observedAt },
						fixture.db,
					),
				).toBeUndefined();
				expect(
					ledger.captureAuthoringTimeoutMissingCallBoundary(
						{ ...context, wall_expires_at_ms: observedAt - 1 },
						fixture.db,
					),
				).toBeUndefined();
				expect(
					ledger.captureAuthoringTimeoutMissingCallBoundary(
						{ ...context, wall_expires_at_ms: observedAt + 1 },
						fixture.db,
					),
				).toBeDefined();
				for (const rejectedContext of [
					{ ...context, action_id: "wrong-action" },
					{
						...context,
						state: { ...context.state, session_id: "wrong-session" },
					},
					{
						...context,
						wait_for: {
							kind: "business_ref.available" as const,
							reference: {
								type: "session" as const,
								scope: "current" as const,
							},
						},
					},
				]) {
					expect(
						ledger.captureAuthoringTimeoutMissingCallBoundary(
							rejectedContext,
							fixture.db,
						),
					).toBeUndefined();
				}
				const originalTimeout = Object.assign(
					new Error("exact original action timeout"),
					{ code: "ACTION_WAIT_TIMEOUT" },
				);
				const emptyRegistry = new ReplayAuthoringWaitRegistry();
				await expect(
					completeAuthoringTimeoutWait({
						error: originalTimeout,
						boundary: boundary!,
						waits: emptyRegistry,
						ledger,
						product_db: fixture.db,
						grace_ms: 1,
					}),
				).rejects.toBe(originalTimeout);
				expect(() =>
					emptyRegistry.record(
						"late-model-call",
						registryWaiting("late-channel"),
					),
				).toThrowError(
					expect.objectContaining<Partial<ReplayProviderError>>({
						code: "AUTHORING_WAIT_REJECTED",
					}),
				);
				const wrongFirstRegistry = new ReplayAuthoringWaitRegistry();
				wrongFirstRegistry.record(
					"wrong-first-model-call",
					registryWaiting("wrong-first"),
				);
				await expect(
					completeAuthoringTimeoutWait({
						error: originalTimeout,
						boundary: boundary!,
						waits: wrongFirstRegistry,
						ledger,
						product_db: fixture.db,
						grace_ms: 1_000,
					}),
				).rejects.toBe(originalTimeout);
				const completion = completeAuthoringTimeoutWait({
					error: originalTimeout,
					boundary: boundary!,
					waits: adapter.authoring_waits,
					ledger,
					product_db: fixture.db,
					grace_ms: 1_000,
				});
				expect(
					ledger.captureAuthoringTimeoutMissingCallBoundary(
						{ ...context, wall_expires_at_ms: 0 },
						fixture.db,
					),
				).toBeUndefined();
				expect(
					ledger.captureAuthoringTimeoutMissingCallBoundary(
						{
							...context,
							state: {
								...context.state,
								graphs: context.state.graphs.map((graph) => ({
									...graph,
									flow_run_id: "wrong-flow",
								})),
							},
						},
						fixture.db,
					),
				).toBeUndefined();

				releaseRecord();
				expect(await streaming).toBeInstanceOf(
					ReplayAuthoringWaitingError,
				);
				const record = adapter.authoring_waits.firstAuthenticatedRecord();
				expect(record).toBeDefined();
				await expect(completion).resolves.toBe(record!.waiting);
				expect(
					ledger.authoringTimeoutMissingCallMatchesRegistry(
						boundary!,
						record!,
						fixture.db,
					),
				).toBe(true);
				for (const rejected of [
					{ ...record!, model_call_id: "wrong-model-call" },
					{ ...record!, operation_id: "wrong-operation" },
					{ ...record!, request_ref: "wrong-request-ref" },
					{
						...record!,
						coordinate: {
							...record!.coordinate,
							call_ordinal: record!.coordinate.call_ordinal + 1,
						},
					},
					{
						...record!,
						waiting: registryWaiting("child-a"),
					},
					{
						...record!,
						waiting: Object.freeze({
							...record!.waiting,
							scenario_id: "request-captain-ainode" as const,
						}),
					},
				]) {
					expect(
						ledger.authoringTimeoutMissingCallMatchesRegistry(
							boundary!,
							rejected,
							fixture.db,
						),
					).toBe(false);
				}
				await persistCompletedCall(fixture, starting, {
					status: "completed",
					assistant_text: "Source changed after timeout capture.",
					tool_calls: [],
				});
				expect(
					ledger.authoringTimeoutMissingCallMatchesRegistry(
						boundary!,
						record!,
						fixture.db,
					),
				).toBe(false);
			} finally {
				releaseRecord();
				ledger.close();
			}
		});
	}, testTime(15_000));

	it("authenticates one immediate Graph-run wait against the exact action interval and Flow", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const base = scenarioWithResponses(fixture, [
				childResponse("response-child-a-1", "child-a", 1, "child A first"),
				childResponse("response-child-b-1", "child-b", 1, "child B first"),
				childResponse("response-child-b-2", "child-b", 2, "child B second"),
			]);
			const actionId = "immediate-graph-run-wait";
			const scenario = scenarioWithImmediateAction(base, actionId);
			await fixture.startExistingReuse("completed");
			await fixture.completeAllSpawnTurns("completed");
			await fixture.resumeParentAfterInitialChildren();
			const starting = await persistAdditionalStartingCall(
				fixture,
				fixture.parentCall.request,
				"authoring_immediate_parent_3",
				{ output_contract: workflowOutputContract() },
			);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_authoring_immediate",
				scenario_input: scenario,
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "authoring",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				await expect(
					collect(
						adapter.stream({
							request: starting.request,
							call_context: starting.callContext,
						}),
					),
				).rejects.toBeInstanceOf(ReplayAuthoringWaitingError);
				const record = adapter.authoring_waits.firstAuthenticatedRecord();
				expect(record).toBeDefined();
				const route = ledger
					.readRowsForExport()
					.routes.find(
						(candidate) => candidate.failure_code === "RESPONSE_MISSING",
					);
				if (!route || typeof route.observed_at !== "string") {
					throw new Error("Immediate candidate lacks its exact missing Route.");
				}
				const observedAt = Date.parse(route.observed_at);
				const context = actionCandidateContext(
					actionId,
					fixture,
					starting,
					observedAt,
					observedAt + 1,
				);
				const boundary = ledger.captureAuthoringActionMissingCallBoundary(
					context,
					fixture.db,
				);
				expect(boundary).toBeDefined();
				expect(
					ledger.authoringActionMissingCallMatchesRegistry(
						boundary!,
						record!,
						fixture.db,
					),
				).toBe(true);

				for (const rejectedContext of [
					{ ...context, wall_started_at_ms: observedAt + 1 },
					{ ...context, wall_expires_at_ms: observedAt },
					{ ...context, action_id: `${actionId}-confirm` },
					{
						...context,
						wait_for: { ...context.wait_for, status: "failed" as const },
					},
					{
						...context,
						state: { ...context.state, session_id: "wrong-session" },
					},
					{
						...context,
						state: {
							...context.state,
							graphs: context.state.graphs.map((graph) => ({
								...graph,
								flow_run_id: "wrong-flow",
							})),
						},
					},
					{
						...context,
						state: {
							...context.state,
							graphs: context.state.graphs.map((graph) => ({
								...graph,
								graph_id: "wrong-graph",
							})),
						},
					},
					{
						...context,
						state: {
							...context.state,
							graphs: context.state.graphs.map((graph) => ({
								...graph,
								binding_id: "wrong-binding",
							})),
						},
					},
				]) {
					expect(
						ledger.captureAuthoringActionMissingCallBoundary(
							rejectedContext,
							fixture.db,
						),
					).toBeUndefined();
				}

				for (const rejectedRecord of [
					{ ...record!, model_call_id: "wrong-model-call" },
					{ ...record!, operation_id: "wrong-operation" },
					{ ...record!, request_ref: "wrong-request-ref" },
					{
						...record!,
						coordinate: {
							...record!.coordinate,
							call_ordinal: record!.coordinate.call_ordinal + 1,
						},
					},
				]) {
					expect(
						ledger.authoringActionMissingCallMatchesRegistry(
							boundary!,
							rejectedRecord,
							fixture.db,
						),
					).toBe(false);
				}
				await persistCompletedCall(fixture, starting, {
					status: "completed",
					assistant_text: "Immediate candidate became terminal.",
					tool_calls: [],
				});
				expect(
					ledger.captureAuthoringActionMissingCallBoundary(context, fixture.db),
				).toBeUndefined();
			} finally {
				ledger.close();
			}
		});
	});

	it("authenticates an immediate current-GraphVersion run wait without weakening its exact action lineage", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const base = scenarioWithResponses(fixture, [
				childResponse("response-child-a-1", "child-a", 1, "child A first"),
				childResponse("response-child-b-1", "child-b", 1, "child B first"),
				childResponse("response-child-b-2", "child-b", 2, "child B second"),
			]);
			const actionId = "immediate-current-version-graph-run-wait";
			const scenario = scenarioWithImmediateAction(
				base,
				actionId,
				"graph_version",
			);
			await fixture.startExistingReuse("completed");
			await fixture.completeAllSpawnTurns("completed");
			await fixture.resumeParentAfterInitialChildren();
			const starting = await persistAdditionalStartingCall(
				fixture,
				fixture.parentCall.request,
				"authoring_immediate_current_version_parent_3",
				{ output_contract: workflowOutputContract() },
			);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_authoring_immediate_current_version",
				scenario_input: scenario,
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "authoring",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				await expect(
					collect(
						adapter.stream({
							request: starting.request,
							call_context: starting.callContext,
						}),
					),
				).rejects.toBeInstanceOf(ReplayAuthoringWaitingError);
				const record = adapter.authoring_waits.firstAuthenticatedRecord();
				expect(record).toBeDefined();
				const route = ledger
					.readRowsForExport()
					.routes.find(
						(candidate) => candidate.failure_code === "RESPONSE_MISSING",
					);
				if (!route || typeof route.observed_at !== "string") {
					throw new Error(
						"Current-GraphVersion candidate lacks its exact missing Route.",
					);
				}
				const observedAt = Date.parse(route.observed_at);
				const context = actionCandidateContext(
					actionId,
					fixture,
					starting,
					observedAt,
					observedAt + 1,
				);
				const boundary = ledger.captureAuthoringActionMissingCallBoundary(
					context,
					fixture.db,
				);
				expect(boundary).toBeDefined();
				expect(
					ledger.authoringActionMissingCallMatchesRegistry(
						boundary!,
						record!,
						fixture.db,
					),
				).toBe(true);
				expect(
					ledger.captureAuthoringActionMissingCallBoundary(
						{ ...context, action_id: `${actionId}-other` },
						fixture.db,
					),
				).toBeUndefined();
			} finally {
				ledger.close();
			}
		});
	});

	it("prevents duplicate and rejects invalid, terminal, and exact-expiry candidates through supported paths", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const base = scenarioWithResponses(fixture, [
				childResponse("response-child-a-1", "child-a", 1, "child A first"),
				childResponse("response-child-b-1", "child-b", 1, "child B first"),
				childResponse("response-child-b-2", "child-b", 2, "child B second"),
			]);
			const actionId = "supported-candidate-controls";
			const scenario = scenarioWithTimeoutAction(base, actionId);

			const duplicateFirst = await persistAdditionalStartingCall(
				fixture,
				fixture.childACall.request,
				"candidate_duplicate_first",
				{ output_contract: workflowOutputContract() },
			);
			const duplicateSecond = await persistAdditionalStartingCall(
				fixture,
				fixture.childBCall.request,
				"candidate_duplicate_second",
				{ output_contract: workflowOutputContract() },
			);
			const duplicateLedger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_candidate_duplicates",
				scenario_input: scenario,
			});
			try {
				// The spawned candidate reaches its Graph through this authenticated parent route.
				await duplicateLedger.claimResponse({
					scenario_input: scenario,
					request: fixture.parentCall.request,
					call_context: fixture.parentCall.callContext,
					product_db: fixture.db,
				});
				duplicateLedger.finalizeModelCall({
					...fixture.parentCall.callContext,
					product_db: fixture.db,
				});
				await expect(
					duplicateLedger.claimResponse({
						scenario_input: scenario,
						request: duplicateFirst.request,
						call_context: duplicateFirst.callContext,
						product_db: fixture.db,
					}),
				).rejects.toMatchObject({ code: "RESPONSE_MISSING" });
				await expect(
					duplicateLedger.claimResponse({
						scenario_input: scenario,
						request: duplicateSecond.request,
						call_context: duplicateSecond.callContext,
						product_db: fixture.db,
					}),
				).rejects.toMatchObject({ code: "RUN_FAILED" });
				expect(
					duplicateLedger
						.readRowsForExport()
						.routes.filter((route) => route.route_status !== "matched"),
				).toHaveLength(1);
				expect(
					duplicateLedger.captureAuthoringTimeoutMissingCallBoundary(
						timeoutCandidateContext(actionId, fixture, Date.now() + 30_000),
						fixture.db,
					),
				).toBeDefined();
			} finally {
				duplicateLedger.close();
			}

			for (const call of [duplicateFirst, duplicateSecond]) {
				await persistCompletedCall(fixture, call, {
					status: "completed",
					assistant_text: "Candidate control completed.",
					tool_calls: [],
				});
			}
			const invalidCall = await persistAdditionalStartingCall(
				fixture,
				fixture.childACall.request,
				"candidate_invalid_route",
				{ output_contract: workflowOutputContract() },
			);
			const invalidLedger = initializeReplayLedger({
				artifact_path: ledgerPath.replace(".sqlite", "-invalid.sqlite"),
				run_id: "run_provider_candidate_invalid",
				scenario_input: scenario,
			});
			try {
				// The spawned candidate reaches its Graph through this authenticated parent route.
				await invalidLedger.claimResponse({
					scenario_input: scenario,
					request: fixture.parentCall.request,
					call_context: fixture.parentCall.callContext,
					product_db: fixture.db,
				});
				invalidLedger.finalizeModelCall({
					...fixture.parentCall.callContext,
					product_db: fixture.db,
				});
				await expect(
					invalidLedger.claimResponse({
						scenario_input: scenario,
						request: invalidCall.request,
						call_context: {
							...invalidCall.callContext,
							model_call_id: "model_call_invalid_candidate",
						},
						product_db: fixture.db,
					}),
				).rejects.toMatchObject({ code: "MODEL_CALL_ROUTE_INVALID" });
				expect(
					invalidLedger.captureAuthoringTimeoutMissingCallBoundary(
						timeoutCandidateContext(actionId, fixture, Date.now() + 30_000),
						fixture.db,
					),
				).toBeUndefined();
			} finally {
				invalidLedger.close();
			}

			await persistCompletedCall(fixture, invalidCall, {
				status: "completed",
				assistant_text: "Invalid candidate control completed.",
				tool_calls: [],
			});
			const exactExpiryCall = await persistAdditionalStartingCall(
				fixture,
				fixture.childACall.request,
				"candidate_exact_start_expiry",
				{ output_contract: workflowOutputContract() },
			);
			const modelRow = fixture.db.sqlite
				.prepare("SELECT created_at FROM operations WHERE operation_id = ?")
				.get(exactExpiryCall.callContext.model_call_id) as {
				created_at: string;
			};
			const startAt = Date.parse(modelRow.created_at);
			const exactExpiryLedger = initializeReplayLedger({
				artifact_path: ledgerPath.replace(".sqlite", "-exact-expiry.sqlite"),
				run_id: "run_provider_candidate_exact_expiry",
				scenario_input: scenario,
				now: () => new Date(startAt - 1_000).toISOString(),
			});
			try {
				// The spawned candidate reaches its Graph through this authenticated parent route.
				await exactExpiryLedger.claimResponse({
					scenario_input: scenario,
					request: fixture.parentCall.request,
					call_context: fixture.parentCall.callContext,
					product_db: fixture.db,
				});
				exactExpiryLedger.finalizeModelCall({
					...fixture.parentCall.callContext,
					product_db: fixture.db,
				});
				await expect(
					exactExpiryLedger.claimResponse({
						scenario_input: scenario,
						request: exactExpiryCall.request,
						call_context: exactExpiryCall.callContext,
						product_db: fixture.db,
					}),
				).rejects.toMatchObject({ code: "RESPONSE_MISSING" });
				expect(
					exactExpiryLedger.captureAuthoringTimeoutMissingCallBoundary(
						timeoutCandidateContext(actionId, fixture, startAt),
						fixture.db,
					),
				).toBeUndefined();
				const boundary =
					exactExpiryLedger.captureAuthoringTimeoutMissingCallBoundary(
						timeoutCandidateContext(actionId, fixture, startAt + 1),
						fixture.db,
					);
				expect(boundary).toBeDefined();
				await persistCompletedCall(fixture, exactExpiryCall, {
					status: "completed",
					assistant_text: "Terminal control.",
					tool_calls: [],
				});
				expect(
					exactExpiryLedger.captureAuthoringTimeoutMissingCallBoundary(
						timeoutCandidateContext(actionId, fixture, startAt + 1),
						fixture.db,
					),
				).toBeUndefined();
			} finally {
				exactExpiryLedger.close();
			}
		});
	});

	it("cannot swap reverse-completing sibling channels that share ordinals", async () => {
		await withFixture(async (fixture, ledgerPath) => {
			const scenario = scenarioWithSiblingResponses(fixture);
			const ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: "run_provider_reverse_siblings",
				scenario_input: scenario,
			});
			try {
				const adapter = createReplayModelProviderAdapter({
					mode: "strict",
					ledger,
					scenario_input: scenario,
					product_db: () => fixture.db,
				});
				const childB = await collect(
					adapter.stream({
						request: fixture.childBCall.request,
						call_context: fixture.childBCall.callContext,
					}),
				);
				const childA = await collect(
					adapter.stream({
						request: fixture.childACall.request,
						call_context: fixture.childACall.callContext,
					}),
				);
				expect(completedText(childB)).toBe("response for child B");
				expect(completedText(childA)).toBe("response for child A");
			} finally {
				ledger.close();
			}
		});
	});
});

function registryWaiting(channelId: string): AuthoringWaitingResponse {
	return Object.freeze({
		schema_version: 1,
		status: "authoring_waiting_response",
		code: "AUTHORING_WAITING_RESPONSE",
		exit_code: 20,
		message:
			"Authoring stopped at the exact next missing model response; this is not a Replay PASS.",
		scenario_id: "example-3-parallel-audit",
		coordinate: Object.freeze({
			channel_id: channelId,
			turn_ordinal: 1,
			call_ordinal: 2,
		}),
		channel_kind: "spawned_agent",
		actual_request: Object.freeze({}),
		visible_tools: Object.freeze([]),
		output_contract: Object.freeze({}),
		verified_prior_runtime_facts: "none",
	});
}

async function withFixture(
	run: (
		fixture: ProductionResolverFixture,
		ledgerPath: string,
	) => Promise<void>,
): Promise<void> {
	await withProductionResolverFixture(async (fixture) => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-replay-provider-360-"));
		try {
			await run(fixture, join(root, "replay-ledger.sqlite"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}

async function prepareParentContinuation(
	fixture: ProductionResolverFixture,
): Promise<void> {
	await fixture.startExistingReuse("completed");
	await fixture.completeAllSpawnTurns("completed");
	await fixture.resumeParentAfterInitialChildren();
}

function createCaptainFollowupRequest(
	fixture: ProductionResolverFixture,
): ModelRequest {
	const request = structuredClone(fixture.captainCall.request);
	const { conversation_id: conversationId, actor_id: actorId } =
		request.provenance;
	if (!conversationId || !actorId)
		throw new Error("Captain fixture lacks its exact owner.");
	const turnId = "turn_captain_provider_followup";
	fixture.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: "item_captain_provider_followup",
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Continue the provider handoff fixture.",
			created_at: "2026-07-15T00:00:00.000Z",
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			actor_id: actorId,
			input_item_id: item.item_id,
			created_at: "2026-07-15T00:00:00.000Z",
		});
	});
	startTurn(fixture.db, turnId, "2026-07-15T00:00:00.000Z");
	request.provenance = { ...request.provenance, turn_id: turnId };
	request.input = request.input.map((item) =>
		item.role_hint === "user"
			? { ...item, text: "Continue the provider handoff fixture." }
			: item,
	);
	return request;
}

function scenarioWithCaptainFollowup(
	fixture: ProductionResolverFixture,
): LoadedScenarioInput {
	const base = fixture.scenarioInput;
	const message = {
		entry_id: "message-captain-provider-followup",
		channel_id: "captain",
		turn_ordinal: 2,
		kind: "message",
		role: "user",
		content: "Continue the provider handoff fixture.",
	};
	return parseScenarioInputDocuments(
		JSON.stringify({
			...base.scenario,
			actions: [
				...base.scenario.actions,
				{
					action_id: "captain-provider-followup",
					kind: "captain.prompt.submit",
					message_entry_id: message.entry_id,
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
			],
		}),
		[...base.conversation, message]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

function scenarioWithSiblingResponses(fixture: ProductionResolverFixture) {
	return scenarioWithResponses(fixture, [
		childResponse("response-child-a-1", "child-a", 1, "response for child A"),
		childResponse("response-child-b-1", "child-b", 1, "response for child B"),
	]);
}

function scenarioWithResponses(
	fixture: ProductionResolverFixture,
	additional: readonly Record<string, unknown>[],
) {
	const scenario = structuredClone(fixture.scenarioInput.scenario);
	const conversation = [
		...fixture.scenarioInput.conversation.map((entry) =>
			structuredClone(entry),
		),
		...additional,
	];
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function scenarioAtCaptainThirdCall(fixture: ProductionResolverFixture) {
	const base = scenarioWithResponses(fixture, []);
	const response = (turn: number, call: number) => ({
		entry_id: `response-captain-${turn}-${call}`,
		channel_id: "captain",
		turn_ordinal: turn,
		call_ordinal: call,
		kind: "model_response",
		role: "assistant",
		content: `Captain ${turn}/${call} completed before Graph inspection.`,
		tool_calls: [],
	});
	const messages = [2, 3].map((turn) => ({
		entry_id: `message-captain-${turn}`,
		channel_id: "captain",
		turn_ordinal: turn,
		kind: "message",
		role: "user",
		content: `Continue the grounded Captain turn ${turn}.`,
	}));
	const conversation = [
		...base.conversation,
		messages[0]!,
		response(2, 1),
		response(2, 2),
		messages[1]!,
		response(3, 1),
		response(3, 2),
	];
	const scenario = {
		...structuredClone(base.scenario),
		actions: [
			...structuredClone(base.scenario.actions),
			...messages.map((message, index) => ({
				action_id: `captain-turn-0${index + 2}`,
				kind: "captain.prompt.submit",
				message_entry_id: message.entry_id,
				target: { ref: { type: "session", scope: "current" } },
				payload: {},
				wait_for: { kind: "none" },
				timeout_ms: 30_000,
			})),
		],
	};
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function scenarioWithTimeoutAction(
	base: ReturnType<typeof scenarioWithResponses>,
	actionId: string,
) {
	const scenario = {
		...structuredClone(base.scenario),
		actions: [
			...structuredClone(base.scenario.actions),
			{
				action_id: actionId,
				kind: "graph.preview.wait",
				target: {
					ref: {
						type: "preview",
						scope: "latest",
						graph_binding_id: graphBindingId,
					},
				},
				payload: {},
				wait_for: {
					kind: "flow.status",
					flow_run: {
						type: "flow_run",
						scope: "last_started",
						graph_binding_id: graphBindingId,
					},
					status: "failed",
				},
				timeout_ms: 120_000,
			},
		],
	};
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		base.conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function scenarioWithImmediateAction(
	base: ReturnType<typeof scenarioWithResponses>,
	actionId: string,
	targetType: "preview" | "graph_version" = "preview",
) {
	const scenario = {
		...structuredClone(base.scenario),
		actions: [
			...structuredClone(base.scenario.actions),
			...(targetType === "preview"
				? [
						{
							action_id: `${actionId}-confirm`,
							kind: "graph.preview.confirm",
							target: {
								ref: {
									type: "preview",
									scope: "latest",
									graph_binding_id: graphBindingId,
								},
							},
							payload: {},
							wait_for: { kind: "none" },
							timeout_ms: 120_000,
						},
					]
				: []),
			{
				action_id: actionId,
				kind: "graph.run.start",
				target: {
					ref: {
						type: targetType,
						scope: targetType === "preview" ? "latest" : "current",
						graph_binding_id: graphBindingId,
					},
				},
				payload: {},
				wait_for: {
					kind: "flow.status",
					flow_run: {
						type: "flow_run",
						scope: "last_started",
						graph_binding_id: graphBindingId,
					},
					status: "succeeded",
				},
				timeout_ms: 120_000,
			},
		],
	};
	return parseScenarioInputDocuments(
		JSON.stringify(scenario),
		base.conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function actionCandidateContext(
	actionId: string,
	fixture: ProductionResolverFixture,
	call: ProductionPersistedModelCall,
	wallStartedAtMs: number,
	wallExpiresAtMs: number,
) {
	const flowRunId = call.request.provenance.flow_run_id;
	if (!flowRunId) throw new Error("Immediate candidate lacks its FlowRun.");
	const graph = fixture.db.sqlite
		.prepare(`
			SELECT snapshot.graph_id
			FROM flow_runs fr
			JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id = fr.graph_snapshot_id
			WHERE fr.flow_run_id = ?
		`)
		.get(flowRunId) as { graph_id: string } | undefined;
	if (!graph) throw new Error("Immediate candidate lacks its Graph lineage.");
	return {
		action_id: actionId,
		wait_for: {
			kind: "flow.status" as const,
			flow_run: {
				type: "flow_run" as const,
				scope: "last_started" as const,
				graph_binding_id: graphBindingId,
			},
			status: "succeeded" as const,
		},
		state: {
			session_id: fixture.db.session.session_id,
			graphs: [
				{
					binding_id: graphBindingId,
					graph_id: graph.graph_id,
					graph_preview_id: "preview-focused",
					graph_version_id: call.request.provenance.graph_version_id ?? null,
					flow_run_id: flowRunId,
				},
			],
		},
		wall_started_at_ms: wallStartedAtMs,
		wall_expires_at_ms: wallExpiresAtMs,
	};
}

function timeoutCandidateContext(
	actionId: string,
	fixture: ProductionResolverFixture,
	wallExpiresAtMs: number,
) {
	return {
		action_id: actionId,
		wait_for: {
			kind: "flow.status" as const,
			flow_run: {
				type: "flow_run" as const,
				scope: "last_started" as const,
				graph_binding_id: graphBindingId,
			},
			status: "failed" as const,
		},
		state: {
			session_id: fixture.db.session.session_id,
			graphs: [
				{
					binding_id: graphBindingId,
					graph_id: graphIdForCall(fixture.parentCall),
					graph_preview_id: "preview-focused",
					graph_version_id:
						fixture.parentCall.request.provenance.graph_version_id ?? null,
					flow_run_id:
						fixture.parentCall.request.provenance.flow_run_id ?? null,
				},
			],
		},
		wall_started_at_ms: 0,
		wall_expires_at_ms: wallExpiresAtMs,
	};
}

function graphIdForCall(call: ProductionPersistedModelCall): string {
	const graphVersionId = call.request.provenance.graph_version_id;
	if (!graphVersionId) {
		throw new Error("Focused timeout candidate lacks its GraphVersion.");
	}
	return testGraphIdForVersion(graphVersionId);
}

function childResponse(
	entryId: string,
	channelId: string,
	callOrdinal: number,
	content: string,
) {
	return {
		entry_id: entryId,
		channel_id: channelId,
		turn_ordinal: 1,
		call_ordinal: callOrdinal,
		kind: "model_response",
		role: "assistant",
		content,
		tool_calls: [],
	};
}

function additionalWorkflowRequest(template: ModelRequest): ModelRequest {
	const request: ModelRequest = structuredClone(template);
	request.tools = [echoTool()];
	request.output_contract = workflowOutputContract();
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});
	return request;
}

function workflowEchoResponse(entryId: string) {
	return {
		entry_id: entryId,
		channel_id: "spawn-parent",
		turn_ordinal: 1,
		call_ordinal: 3,
		kind: "model_response",
		role: "assistant",
		content: "Call the exact visible echo tool.",
		tool_calls: [
			{
				tool_call_id: `${entryId}-echo`,
				tool_id: "tool:test.echo",
				arguments_json: { value: "exact" },
			},
		],
	};
}

async function persistAdditionalStartingCall(
	fixture: ProductionResolverFixture,
	template: ModelRequest,
	suffix: string,
	overrides:
		| Pick<ModelRequest, "tools" | "output_contract">
		| Pick<ModelRequest, "output_contract">,
): Promise<ProductionPersistedModelCall> {
	const request: ModelRequest = structuredClone(template);
	if ("tools" in overrides) request.tools = overrides.tools;
	request.output_contract = overrides.output_contract;
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});
	const persistence = createStorageModelCallPersistence({ db: fixture.db });
	const modelCallId = `model_call_${suffix}`;
	const ids = await persistence.allocateIds({
		requested_model_call_id: modelCallId,
		requested_operation_id: modelCallId,
		request,
	});
	await persistence.appendEvent({
		event_type: "model.model_call.started",
		operation_id: ids.operation_id,
		model_call_id: ids.model_call_id,
		provenance: request.provenance,
		request,
		payload: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
			provider_id: request.model.provider_id,
			model_id: request.model.model_id,
			provenance: request.provenance,
		},
	});
	return {
		request,
		callContext: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
		},
	};
}

async function persistCompletedCall(
	fixture: ProductionResolverFixture,
	call: ProductionPersistedModelCall,
	response: Readonly<ModelResponse>,
): Promise<void> {
	const persistence = createStorageModelCallPersistence({ db: fixture.db });
	const event: ModelCallPersistenceEvent = {
		event_type: "model.model_call.completed",
		operation_id: call.callContext.operation_id,
		model_call_id: call.callContext.model_call_id,
		provenance: call.request.provenance,
		response,
		payload: {
			model_call_id: call.callContext.model_call_id,
			operation_id: call.callContext.operation_id,
			outcome: "success",
			operation_status: "finished",
		},
	};
	await persistence.appendEvent(event);
}

function echoTool() {
	return {
		id: "tool:test.echo",
		description: "Echo one exact value.",
		kind: "framework" as const,
		input_schema: {
			type: "object",
			required: ["value"],
			additionalProperties: false,
			properties: { value: { type: "string" } },
		},
	};
}

function workflowOutputContract(): ModelOutputContract {
	return {
		result_text_required: true,
		input_request_tool: "tool:user.input_request",
		completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"] as const,
		result_contract_text: "Use one visible tool.",
	};
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
	const result: T[] = [];
	for await (const event of events) result.push(event);
	return result;
}

function completedText(
	events: readonly { kind: string; response?: { assistant_text?: string } }[],
) {
	return events.find((event) => event.kind === "completed")?.response
		?.assistant_text;
}
