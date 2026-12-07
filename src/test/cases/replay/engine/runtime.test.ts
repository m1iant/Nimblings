import { createSessionDbHandle, type SessionDbHandle } from "../../../../storage";
import { responseEntrySha256 } from "../../../tooling/replay/engine/responseProvenance";
import { resolveScenarioChannelTurn } from "../../../tooling/replay/engine/modelCallChannelResolver";
import { createTriggerSourceCommandObserver, triggerSourceInputDigest, withTriggerSourceCompatibility } from "../../../tooling/replay/engine/triggerSourceCompat";
import { readAuthoringModelRequest } from "../../../tooling/replay/engine/authoringModelRequest";
import "./runtimeExecution.cases";

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ConversationPageDTO, ConversationOwnerDTO } from "../../../../server/conversations/conversationContracts";
import type { FlowRunPageDTO } from "../../../../server/flowRuns/flowRunPageContracts";
import { nodeCommand, waitForCondition } from "../../../support/harnesses/toolsHarness";
import {
	executeReplayAttempt,
	executeScenarioActions,
	exportProductDbSnapshot,
	waitForFinalFlowRunState,
} from "../../../tooling/replay/engine/runtime";
import {
	backgroundToolMissingScenario,
	attemptFixture,
	graphBindingResolver,
	runtimeWaiting,
	designSeedScenario,
	firstGraphResponseMissingScenario,
	graphActionScenario,
	inputAnswerActionScenario,
	rejectUnexpectedGraphBinding,
	strictCaptainScenario,
	timeoutGraceMissingScenario,
} from "../../../support/replay/engine/runtimeHarness.support";
import {
	ReplayAuthoringWaitRegistry,
	createReplayModelProviderAdapter,
	createReplayPersistenceDecorator,
} from "../../../tooling/replay/engine/replayModelProvider";
import { type ReplayResourceObserver } from "../../../tooling/replay/engine/replayResourceContract";
import { requireNativeReplayResourceObserver } from "../../../tooling/replay/engine/replayResourceObserver";
import { claimReplayResourceRuntimeQuiescenceAttestation } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { tmpdir } from "node:os";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	postGraphPreviewConfirmRoute,
	postGraphVersionRunRoute,
	postCaptainUserMessageRoute,
	readGraphPreview,
} from "../../../../server";
import {
	closeSessionDb,
	completeModelCall,
	ensureCaptainActorConversation,
	openSessionDb,
	publishArtifact,
	startModelCall,
	startTurn,
} from "../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import { createDeterministicIdSource } from "../../../tooling/replay/deterministicIds";
import { validateReplayCausality } from "../../../tooling/replay/engine/causalValidator";
import { initializeReplayLedger, ReplayLedger } from "../../../tooling/replay/engine/replayLedger";
import {
	type LoadedScenarioInput,
	parseScenarioInputDocuments,
} from "../../../tooling/replay/engine/scenarioInput";
import { testTime } from "../../../support/common/testTime";

describe("REPLAY-002 normalized runtime composition", () => {
	it.each([
		{ stage: "single_wait", childCount: 1, completeFile: false, completeSibling: false, missingChannel: "agent-background-tool-child", missingCall: 2 },
		{ stage: "both_complete", childCount: 2, completeFile: true, completeSibling: true, missingChannel: "graph-background-parent", missingCall: 2 },
		{ stage: "both_wait", childCount: 2, completeFile: false, completeSibling: false, missingChannel: "agent-background-tool-sibling", missingCall: 1 },
		{ stage: "both_wait_at_binding", childCount: 2, completeFile: false, completeSibling: false, missingChannel: "agent-background-tool-sibling", missingCall: 1 },
		{ stage: "completed_sibling", childCount: 2, completeFile: false, completeSibling: true, missingChannel: "agent-background-tool-child", missingCall: 2 },
	] as const)(
		"exports the next request after two real File writes: $stage",
		async ({ stage, childCount, completeFile, completeSibling, missingChannel, missingCall }) => {
			const writes = [
				{ path: "gallery/design/contract.md", content: "# Child design contract\n" },
				{ path: "gallery/design/observation-matrix.md", content: "# Child observation matrix\n" },
			];
			const source = backgroundToolMissingScenario({
				childFileWrites: writes,
				boundRunWait: "waiting_input",
				missingChildren: childCount,
			});
			const scenario = withCaptainToolCompletions(parseScenarioInputDocuments(
				JSON.stringify(source.scenario),
				[
					...source.conversation,
					...(completeFile ? [{
						entry_id: "response-file-child-complete",
						channel_id: "agent-background-tool-child",
						turn_ordinal: 1,
						call_ordinal: 2,
						kind: "model_response",
						role: "assistant",
						content: "Both child files are written.",
						tool_calls: [],
					}] : []),
					...(completeSibling ? [{
						entry_id: "response-sibling-complete",
						channel_id: "agent-background-tool-sibling",
						turn_ordinal: 1,
						call_ordinal: 1,
						kind: "model_response",
						role: "assistant",
						content: "The sibling completed its independent assignment.",
						tool_calls: [],
					}] : []),
				].map((entry) => JSON.stringify(entry)).join("\n"),
			));
			const fixture = await attemptFixture(
				`child-file-tools-${stage}`, scenario.scenario.scenario_id,
			);
			console.info("Child File fixture start", JSON.stringify({
				stage, childCount, pid: process.pid, root: fixture.root, port: fixture.port,
			}));
			let releaseFileDelivery!: () => void;
			const fileDelivery = new Promise<void>((resolve) => { releaseFileDelivery = resolve; });
			let heldFileDelivery = false;
			let heldFileAtMissing = false;
			const gatedBinding = stage === "both_wait_at_binding";
			const bothWaiting = stage === "both_wait" || gatedBinding;
			let releasedAtBinding = false;
			const firstAuthenticatedRecord = ReplayAuthoringWaitRegistry.prototype.firstAuthenticatedRecord;
			// Release the real admitted response only when the action first reads the missing
			// request. Its asynchronous File work cannot finish within that synchronous read.
			const readWait = gatedBinding ? vi.spyOn(ReplayAuthoringWaitRegistry.prototype, "firstAuthenticatedRecord")
				.mockImplementation(function (this: ReplayAuthoringWaitRegistry) {
					const record = firstAuthenticatedRecord.call(this);
					if (record && heldFileDelivery && !releasedAtBinding) {
						const ledger = new Database(join(fixture.artifacts, "replay-ledger.sqlite"), { readonly: true });
						try {
							const child = ledger.query("SELECT channel_id, route_status, terminal_status FROM replay_model_call_routes WHERE channel_id='agent-background-tool-child'").get();
							console.info("Authoring binding gate release", JSON.stringify({ child, missing: record.coordinate }));
							expect(child).toEqual({ channel_id: "agent-background-tool-child", route_status: "matched", terminal_status: "pending" });
							expect(record.coordinate).toEqual({ channel_id: missingChannel, turn_ordinal: 1, call_ordinal: missingCall });
						} finally { ledger.close(); }
						releasedAtBinding = true;
						releaseFileDelivery();
					}
					return record;
				}) : undefined;
			const captureBoundary = ReplayLedger.prototype.captureAuthoringActionMissingCallBoundary;
			const captureWait = gatedBinding ? vi.spyOn(ReplayLedger.prototype, "captureAuthoringActionMissingCallBoundary")
				.mockImplementation(function (this: ReplayLedger, context, db) {
					const boundary = captureBoundary.call(this, context, db);
					console.info("Authoring binding capture", JSON.stringify({
						action_id: context.action_id, state: context.state, has_boundary: Boolean(boundary),
						routes: this.readRowsForExport().routes.map(({ channel_id: channelId, model_call_id: modelCallId, route_status: routeStatus, terminal_status: terminalStatus }) => ({ channel_id: channelId, model_call_id: modelCallId, route_status: routeStatus, terminal_status: terminalStatus })),
						operations: db.sqlite.prepare("SELECT call.model_call_id, operation.operation_status, operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id ORDER BY operation.created_at, call.model_call_id").all(),
					}));
					return boundary;
				}) : undefined;

			try {
				const result = await executeReplayAttempt({
					mode: "authoring", run_id: fixture.runId, scenario_input: scenario,
					artifact_directory: fixture.artifacts, authority: fixture.authority,
					binding: fixture.binding,
					...(bothWaiting ? { test_hooks: {
						async before_replay_response_delivery({ model_call_id: modelCallId }: { model_call_id: string }) {
							const ledger = new Database(join(fixture.artifacts, "replay-ledger.sqlite"), { readonly: true });
							let route: { channel_id: string } | null;
							try { route = ledger.query("SELECT channel_id FROM replay_model_call_routes WHERE model_call_id=?").get(modelCallId) as typeof route; }
							finally { ledger.close(); }
							if (route?.channel_id === "agent-background-tool-child") {
								heldFileDelivery = true;
								await fileDelivery;
							}
						},
						before_authoring_wait_record() {
							heldFileAtMissing = heldFileDelivery;
							if (!gatedBinding) setTimeout(releaseFileDelivery, 25);
						},
						before_product_close() {
							expect(heldFileAtMissing).toBe(true);
							if (gatedBinding) expect(releasedAtBinding).toBe(true);
							for (const write of writes) expect(readFileSync(
								join(fixture.scope.ownedPaths.workspace, write.path), "utf8",
							)).toBe(write.content);
						},
					} } : {}),
				});
				if (result.status === "failed") console.info("Child File causal failure", JSON.stringify({
					stage, failure_code: result.failure_code, failures: result.causal_report.failures,
					links: result.causal_report.links.filter((link) => link.status === "failed"),
				}));
				expect(result).toMatchObject({
					status: "authoring_waiting_response",
					waiting: { coordinate: {
						channel_id: missingChannel,
						turn_ordinal: 1, call_ordinal: missingCall,
					} },
				});
				for (const write of writes) expect(readFileSync(
					join(fixture.scope.ownedPaths.workspace, write.path), "utf8",
				)).toBe(write.content);
				const waiting = JSON.parse(readFileSync(
					join(fixture.artifacts, "authoring-waiting-response.json"), "utf8",
				));
				const results = waiting.actual_request.input.flatMap(
					(item: { tool_result?: unknown }) => item.tool_result ? [item.tool_result] : [],
				);
				if (missingChannel === "agent-background-tool-child") expect(results).toEqual(writes.map((write) => expect.objectContaining({
					toolId: "tool:file.write", ok: true,
					toolArguments: expect.objectContaining({ path: write.path, content: write.content }),
					structured: expect.objectContaining({ bytes_written: Buffer.byteLength(write.content), created: true }),
				})));
				else if (completeFile) expect(results).toEqual(expect.arrayContaining([
					expect.objectContaining({ toolId: "tool:agent.spawn", ok: true, structured: expect.objectContaining({ text: "Both child files are written." }) }),
					expect.objectContaining({ toolId: "tool:agent.spawn", ok: true, structured: expect.objectContaining({ text: "The sibling completed its independent assignment." }) }),
				]));
				else expect(results).toEqual([]);
				const db = new Database(join(fixture.artifacts, "product-db",
					"session_normalized_session-create-background-tool.sqlite"), { readonly: true });
				try {
					const tools = db.query(`
						SELECT tool.tool_invocation_id, tool.source_model_call_id,
						       tool.source_tool_call_item_id, tool.result_item_id,
						       operation.operation_status, operation.outcome, call.turn_id,
						       call.call_ordinal, child.node_run_id, child.parent_turn_id,
						       parent.node_run_id AS parent_node_run_id
						FROM tool_invocations tool
						JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
						JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
						JOIN turns child ON child.turn_id=call.turn_id
						JOIN turns parent ON parent.turn_id=child.parent_turn_id
						WHERE tool.tool_id='tool:file.write'
					`).all() as Array<Record<string, unknown>>;
					expect(tools).toEqual(writes.map(() => expect.objectContaining({
						tool_invocation_id: expect.any(String), source_model_call_id: expect.any(String),
						source_tool_call_item_id: expect.any(String), result_item_id: expect.any(String),
						operation_status: "finished", outcome: "success", call_ordinal: 1,
						turn_id: expect.any(String), node_run_id: null,
						parent_turn_id: expect.any(String), parent_node_run_id: expect.any(String),
					})));
					for (const field of ["tool_invocation_id", "source_tool_call_item_id", "result_item_id"])
						expect(new Set(tools.map((tool) => tool[field])).size).toBe(2);
					expect(new Set(tools.map((tool) => tool.source_model_call_id)).size).toBe(1);
					expect(new Set(tools.map((tool) => tool.turn_id)).size).toBe(1);
					expect(db.query(`
						SELECT call.call_ordinal, operation.operation_status, operation.outcome,
						       call.response_first_item_id, call.error_json
						FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id
						WHERE call.turn_id=? ORDER BY call.call_ordinal
					`).all(tools[0]!.turn_id as string)).toEqual([
						expect.objectContaining({ call_ordinal: 1, operation_status: "finished", outcome: "success" }),
						expect.objectContaining(!completeFile
							? { call_ordinal: 2, operation_status: "running", outcome: null, response_first_item_id: null, error_json: null }
							: { call_ordinal: 2, operation_status: "finished", outcome: "success", response_first_item_id: expect.any(String), error_json: null }),
					]);
					expect(db.query("SELECT COUNT(*) AS count FROM agent_spawns").get()).toEqual({ count: childCount });
					expect(db.query(`
						SELECT outcome, COUNT(*) AS count FROM operations
						WHERE operation_id IN (SELECT agent_spawn_id FROM agent_spawns) GROUP BY outcome
					`).all()).toEqual([
						...(childCount - Number(completeFile) - Number(completeSibling) > 0
							? [{ outcome: null, count: childCount - Number(completeFile) - Number(completeSibling) }] : []),
						...(completeFile || completeSibling
							? [{ outcome: "success", count: Number(completeFile) + Number(completeSibling) }] : []),
					]);
					expect(result.causal_report.links.filter((link) =>
						link.link_kind === "tool_result_to_next_model_request" &&
						tools.some((tool) => tool.tool_invocation_id === link.source.id),
					)).toEqual(writes.map(() => expect.objectContaining({ status: bothWaiting ? "inapplicable" : "verified", failure_code: null })));
				} finally { db.close(); }
			} finally {
				readWait?.mockRestore();
				captureWait?.mockRestore();
				releaseFileDelivery();
				const allocatedKiB = Number.parseInt(execFileSync("du", ["-sk", fixture.root], { encoding: "utf8" }), 10);
				await fixture.binding.stop_observation();
				const cleanup = await fixture.scope.finalize(
					"succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
				);
				console.info("Child File fixture cleanup", JSON.stringify({
					stage, childCount, pid: process.pid, root: fixture.root, port: fixture.port,
					allocatedKiB, cleanup: cleanup.cleanup, verified: cleanup.ledger.verified,
				}));
				rmSync(fixture.root, { recursive: true, force: true });
				expect(existsSync(fixture.root)).toBe(false);
				expect(cleanup).toMatchObject({
					status: "completed", cleanup: { status: "completed", errors: [] },
					ledger: { verified: { process_scope_empty: true, owned_paths_removed: true,
						ports: [{ host: "127.0.0.1", port: fixture.port, released: true }],
					} }, violations: [],
				});
			}
		}, testTime(60_000),
	);

});

describe("normalized final settlement boundary", () => {
	it.each(["strict", "authoring"] as const)("settles a real foreground Shell before closing the %s product host", async (mode) => {
		const source = withCaptainToolCompletions(backgroundToolMissingScenario());
		const child = source.conversation.find((entry) => entry.kind === "model_response" && entry.channel_id === "agent-background-tool-child");
		if (child?.kind !== "model_response") throw new Error("Missing real Shell response fixture.");
		const shellCall = child.tool_calls[0]!;
		const conversation = source.conversation
			.filter((entry) => entry.channel_id !== "agent-background-tool-child")
			.map((entry) => entry.kind === "model_response" && entry.channel_id === "graph-background-parent"
				? { ...entry, tool_calls: [{ ...shellCall, arguments_json: {
					...(shellCall.arguments_json as Record<string, unknown>),
					command: nodeCommand("process.stdout.write('shell pid=' + process.pid + '\\n'); setTimeout(() => process.stdout.write('foreground shell settled\\n'), 1200)"),
				} }] }
				: entry);
		if (mode === "strict") conversation.push({
			entry_id: "response-foreground-shell-complete", channel_id: "graph-background-parent",
			turn_ordinal: 1, call_ordinal: 2, kind: "model_response", role: "assistant", content: null,
			tool_calls: [{ tool_call_id: "call-foreground-shell-complete", tool_id: "tool:ai_node.complete",
				arguments_json: { text: "The real foreground Shell finished." } }],
		});
		const scenario = parseScenarioInputDocuments(JSON.stringify({
			...source.scenario, input_state: mode === "strict" ? "strict_ready" : "authoring",
			channels: source.scenario.channels.filter((channel) => channel.kind !== "spawned_agent"),
			actors: source.scenario.actors.filter((actor) => actor.actor_key !== "child"),
			acceptance: { required_causal_links: source.scenario.acceptance.required_causal_links?.filter(
				(link) => link !== "agent_spawn_to_handoff",
			) },
		}), conversation.map((entry) => JSON.stringify(entry)).join("\n"));
		const fixture = await attemptFixture(`foreground-shell-${mode}`, scenario.scenario.scenario_id);
		const dbPath = join(fixture.scope.ownedPaths.session, "sessions", "session_normalized_session-create-background-tool.sqlite");
		let observedWaitingTool = false;
		let checkedBeforeClose = false;
		let nativeShell: unknown;
		try {
			const result = await executeReplayAttempt({
				mode, run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts,
				authority: fixture.authority, binding: fixture.binding,
				test_hooks: {
					async after_action_boundary(action) {
						if (action.kind !== "graph.run.start") return;
						const db = new Database(dbPath, { readonly: true });
						try {
							await waitForCondition(() => {
								const flowRun = db.query("SELECT status FROM flow_runs").get() as { status: string };
								return flowRun.status === "waiting_tool" && fixture.scope.snapshot().ledger.observed.processes.some(
									(child) => child.role === "captain" && child.status === "running",
								);
							}, 5_000);
							observedWaitingTool = true;
						} finally { db.close(); }
					},
					before_product_close() {
						const db = new Database(dbPath, { readonly: true });
						try {
							const shell = db.query(`SELECT tool.tool_invocation_id, tool.source_model_call_id,
								operation.operation_status, operation.outcome, source.turn_id,
								(SELECT MAX(event_seq) FROM events WHERE operation_id=tool.tool_invocation_id) AS last_event_seq
								FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
								JOIN model_calls source ON source.model_call_id=tool.source_model_call_id
								WHERE tool.tool_id='tool:shell.exec'`).get() as {
								tool_invocation_id: string; operation_status: string; outcome: string;
								turn_id: string; last_event_seq: number;
							};
							nativeShell = shell;
							expect(observedWaitingTool).toBe(true);
							expect(shell).toMatchObject({ operation_status: "finished", outcome: "success" });
							const next = db.query(`SELECT MIN(event.event_seq) AS first_event_seq
								FROM model_calls call JOIN events event ON event.operation_id=call.model_call_id
								WHERE call.turn_id=? AND event.event_seq>?`).get(shell.turn_id, shell.last_event_seq) as { first_event_seq: number | null };
							expect(next.first_event_seq).toBeGreaterThan(shell.last_event_seq);
							if (mode === "strict") expect(db.query("SELECT status FROM flow_runs").get()).toEqual({ status: "succeeded" });
							checkedBeforeClose = true;
						} finally { db.close(); }
					},
				},
			});
			expect(checkedBeforeClose).toBe(true);
			if (result.status === "failed") console.info("Foreground Shell fixture failure", JSON.stringify(result));
			expect(result).toMatchObject(mode === "strict" ? { status: "completed" } : {
				status: "authoring_waiting_response", waiting: { coordinate: {
					channel_id: "graph-background-parent", turn_ordinal: 1, call_ordinal: 2,
				} },
			});
			if (result.status === "authoring_waiting_response") {
				expect(JSON.stringify(result.waiting.actual_request)).toContain("foreground shell settled");
			}
			expect(result.causal_report.links).toContainEqual(expect.objectContaining({
				link_kind: "tool_result_to_next_model_request", status: "verified",
			}));
		} finally {
			const processes = fixture.scope.snapshot().ledger.observed.processes;
			const allocatedKiB = Number.parseInt(execFileSync("du", ["-sk", fixture.root], { encoding: "utf8" }), 10);
			await fixture.binding.stop_observation();
			const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			console.info("Foreground Shell settlement cleanup", JSON.stringify({
				mode, pid: process.pid, root: fixture.root, port: fixture.port, observedWaitingTool, checkedBeforeClose,
				nativeShell, processes, allocatedKiB, cleanup: cleanup.cleanup, verified: cleanup.ledger.verified,
			}));
			rmSync(fixture.root, { recursive: true, force: true });
			expect(existsSync(fixture.root)).toBe(false);
			expect(cleanup).toMatchObject({ status: "completed", cleanup: { status: "completed", errors: [] },
				ledger: { verified: { process_scope_empty: true, owned_paths_removed: true,
					ports: [{ host: "127.0.0.1", port: fixture.port, released: true }],
				} }, violations: [],
			});
		}
	}, testTime(30_000));

	it.each(["waiting_agent", "waiting_tool", "pausing"] as const)("holds the public %s boundary until the exact durable authoring wait", async (status) => {
		const waits = new ReplayAuthoringWaitRegistry();
		const downstream: string[] = [];
		const waiting = runtimeWaiting();
		const boundary = waitForFinalFlowRunState({
			session_id: "session-authoring-boundary",
			flow_run_id: "flow-authoring-boundary",
			timeout_ms: 1_000,
			mode: "authoring",
			authoring_waits: waits,
			async request() {
				return { flow_status: status };
			},
		}).then((result) => {
			downstream.push("validate", "export");
			return result;
		});

		await Promise.resolve();
		await Promise.resolve();
		expect(downstream).toEqual([]);

		waits.record("model-call-authoring-boundary", waiting);
		const settledBoundary = await boundary;
		expect(settledBoundary).toMatchObject({
			status,
			waiting,
		});
		expect(settledBoundary.waiting).toBe(waiting);
		expect(downstream).toEqual(["validate", "export"]);
		expect(waits.waitingForModelCall("model-call-authoring-boundary")).toBe(
			waiting,
		);
	});

	it("accepts the exact durable authoring wait while the public Flow remains running", async () => {
		const waits = new ReplayAuthoringWaitRegistry();
		const waiting = runtimeWaiting();
		let requestCount = 0;
		const boundary = waitForFinalFlowRunState({
			session_id: "session-running-authoring-boundary",
			flow_run_id: "flow-running-authoring-boundary",
			timeout_ms: 1_000,
			mode: "authoring",
			authoring_waits: waits,
			async request() {
				requestCount += 1;
				return { flow_status: "running" };
			},
		});

		await waitForCondition(() => requestCount > 0, 500);
		waits.record("model-call-running-authoring-boundary", waiting);

		await expect(boundary).resolves.toMatchObject({
			status: "running",
			waiting,
		});
		expect(
			waits.waitingForModelCall("model-call-running-authoring-boundary"),
		).toBe(waiting);
	});

	it.each(["waiting_agent", "waiting_tool", "pausing"] as const)("keeps polling through transient %s when no response is missing", async (status) => {
		const waits = new ReplayAuthoringWaitRegistry();
		let requestCount = 0;
		const settledBoundary = await waitForFinalFlowRunState({
			session_id: "session-transient-waiting-agent",
			flow_run_id: "flow-transient-waiting-agent",
			timeout_ms: 1_000,
			mode: "authoring",
			authoring_waits: waits,
			async request() {
				requestCount += 1;
				return {
					flow_status: requestCount === 1 ? status : status === "pausing" ? "paused" : "succeeded",
				};
			},
		});

		expect(settledBoundary).toMatchObject({ status: status === "pausing" ? "paused" : "succeeded" });
		expect(settledBoundary).not.toHaveProperty("waiting");
		expect(requestCount).toBe(2);
		expect(waits.first()).toBeUndefined();
	});

	it.each(["waiting_agent", "waiting_tool", "pausing"] as const)("keeps strict Replay alive through transient %s", async (status) => {
		let requestCount = 0;
		const settledBoundary = await waitForFinalFlowRunState({
			session_id: "session-strict-transient-waiting-agent",
			flow_run_id: "flow-strict-transient-waiting-agent",
			timeout_ms: 1_000,
			mode: "strict",
			async request() {
				requestCount += 1;
				return {
					flow_status: requestCount === 1 ? status : status === "pausing" ? "paused" : "succeeded",
				};
			},
		});

		expect(settledBoundary).toMatchObject({ status: status === "pausing" ? "paused" : "succeeded" });
		expect(requestCount).toBe(2);
	});

	it.each(["waiting_agent", "waiting_tool", "pausing"] as const)("exports a %s wait registered while the next public read is hung", async (status) => {
		const waits = new ReplayAuthoringWaitRegistry();
		const waiting = runtimeWaiting();
		let requestCount = 0;
		const settledBoundary = await waitForFinalFlowRunState({
			session_id: "session-waiting-agent-hung-read",
			flow_run_id: "flow-waiting-agent-hung-read",
			timeout_ms: 2_000,
			mode: "authoring",
			authoring_waits: waits,
			async request() {
				requestCount += 1;
				if (requestCount === 1) return { flow_status: status };
				waits.record("model-call-waiting-agent-hung-read", waiting);
				return new Promise<never>(() => undefined);
			},
		});

		expect(settledBoundary).toMatchObject({
			status,
			waiting,
		});
		expect(requestCount).toBe(2);
		expect(waits.first()).toBe(waiting);
	});

	it.each(["waiting_agent", "waiting_tool", "pausing"] as const)("rejects a %s wait registered at the hard deadline while the public read hangs", async (status) => {
		const waits = new ReplayAuthoringWaitRegistry();
		const waiting = runtimeWaiting();
		let requestCount = 0;
		let now = 0;
		const boundary = waitForFinalFlowRunState({
			session_id: "session-waiting-agent-expired-hung-read",
			flow_run_id: "flow-waiting-agent-expired-hung-read",
			timeout_ms: 300,
			mode: "authoring",
			authoring_waits: waits,
			monotonic_now: () => now,
			async request() {
				requestCount += 1;
				if (requestCount === 1) return { flow_status: status };
				now = 300;
				waits.record("model-call-waiting-agent-expired-hung-read", waiting);
				return new Promise<never>(() => undefined);
			},
		});

		await expect(boundary).rejects.toMatchObject({
			code: "ACTION_WAIT_TIMEOUT",
		});
		expect(requestCount).toBe(2);
		expect(waits.first()).toBe(waiting);
	});

	for (const status of ["needs_recovery", "failed"] as const) {
		it(`preserves the exact registered authoring wait after the Flow reaches ${status}`, async () => {
			const waits = new ReplayAuthoringWaitRegistry();
			const waiting = runtimeWaiting();
			waits.record(`model-call-${status}`, waiting);

			const settledBoundary = await waitForFinalFlowRunState({
				session_id: `session-${status}`,
				flow_run_id: `flow-${status}`,
				timeout_ms: 1_000,
				mode: "authoring",
				authoring_waits: waits,
				async request() {
					return { flow_status: status };
				},
			});

			expect(settledBoundary.status).toBe(status);
			expect(settledBoundary.waiting).toBe(waiting);
		});
	}

	for (const status of ["waiting_input", "waiting_interaction", "paused", "needs_recovery", "succeeded", "failed", "cancelled", "interrupted"] as const) {
		it.each(["strict", "authoring"] as const)(`returns ${status} immediately in %s mode when no authoring wait was registered`, async (mode) => {
			const waits = new ReplayAuthoringWaitRegistry();
			let requestCount = 0;

			const settledBoundary = await waitForFinalFlowRunState({
				session_id: `session-without-wait-${status}`,
				flow_run_id: `flow-without-wait-${status}`,
				timeout_ms: 1_000,
				mode,
				authoring_waits: waits,
				async request() {
					requestCount += 1;
					return { flow_status: status };
				},
			});

			expect(settledBoundary).not.toHaveProperty("waiting");
			expect(requestCount).toBe(1);
		});
	}

	it("does not expose a registered authoring wait in strict mode", async () => {
		const waits = new ReplayAuthoringWaitRegistry();
		waits.record("model-call-strict-settled", runtimeWaiting());

		const settledBoundary = await waitForFinalFlowRunState({
			session_id: "session-strict-settled",
			flow_run_id: "flow-strict-settled",
			timeout_ms: 1_000,
			mode: "strict",
			authoring_waits: waits,
			async request() {
				return { flow_status: "needs_recovery" };
			},
		});

		expect(settledBoundary).not.toHaveProperty("waiting");
	});

	it.each(["running", "queued", "waiting_agent", "waiting_tool", "pausing"] as const)("does not fabricate an authoring stop for a %s Flow with no registered request", async (status) => {
		const waits = new ReplayAuthoringWaitRegistry();
		await expect(
			waitForFinalFlowRunState({
				session_id: "session-running-without-request",
				flow_run_id: "flow-running-without-request",
				timeout_ms: 25,
				mode: "authoring",
				authoring_waits: waits,
				async request() {
					return { flow_status: status };
				},
			}),
		).rejects.toMatchObject({
			code: "ACTION_WAIT_TIMEOUT",
		});
		expect(waits.first()).toBeUndefined();
	});

	it.each(["waiting_agent", "waiting_tool", "pausing"] as const)("keeps strict %s bounded even with an authoring registry record", async (status) => {
		const waits = new ReplayAuthoringWaitRegistry();
		waits.record("strict-must-not-export", runtimeWaiting());
		await expect(waitForFinalFlowRunState({
			session_id: "strict-active", flow_run_id: "strict-active", timeout_ms: 25,
			mode: "strict", authoring_waits: waits,
			async request() { return { flow_status: status }; },
		})).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
	});

	it("retries one hung final FlowRun read inside the unchanged hard deadline", async () => {
		let requestCount = 0;
		const settledBoundary = await waitForFinalFlowRunState({
			session_id: "session-retry-hung-read",
			flow_run_id: "flow-retry-hung-read",
			timeout_ms: 2_000,
			mode: "strict",
			async request() {
				requestCount += 1;
				if (requestCount === 1) return new Promise<never>(() => undefined);
				return { flow_status: "succeeded" };
			},
		});

		expect(settledBoundary.status).toBe("succeeded");
		expect(requestCount).toBe(2);
	});

	it("polls the lightweight Session page before proving terminal state from the exact FlowRun page", async () => {
		const paths: string[] = [];
		const settledBoundary = await waitForFinalFlowRunState({
			session_id: "session-lightweight-settlement",
			flow_run_id: "flow-lightweight-settlement",
			timeout_ms: 2_000,
			mode: "strict",
			async request(request) {
				paths.push(request.path);
				if (paths.length === 1) {
					return {
						status: "ok",
						kind: "session",
						session_id: "session-lightweight-settlement",
						active_flow_run_ids: ["flow-lightweight-settlement"],
						active_flow_runs: [
							{
								flow_run_id: "flow-lightweight-settlement",
								status: "running",
							},
						],
					};
				}
				if (paths.length === 2) {
					return {
						status: "ok",
						kind: "session",
						session_id: "session-lightweight-settlement",
						active_flow_run_ids: [],
						active_flow_runs: [],
					};
				}
				return { flow_status: "succeeded" };
			},
		});

		expect(settledBoundary.status).toBe("succeeded");
		expect(paths).toEqual([
			"/sessions/session-lightweight-settlement",
			"/sessions/session-lightweight-settlement",
			"/sessions/session-lightweight-settlement/flow-runs/flow-lightweight-settlement",
		]);
	});

	for (const [label, recordAt] of [
		["exact expiry", 10],
		["after expiry", 11],
	] as const) {
		it.each(["waiting_agent", "waiting_tool", "pausing"] as const)(`rejects a %s record at ${label} without registry recovery`, async (status) => {
			const waits = new ReplayAuthoringWaitRegistry();
			const waiting = runtimeWaiting();
			let now = 0;
			let releaseSettled!: () => void;
			const settled = new Promise<void>((resolve) => {
				releaseSettled = resolve;
			});
			const boundary = waitForFinalFlowRunState({
				session_id: `session-${label}`,
				flow_run_id: `flow-${label}`,
				timeout_ms: 10,
				mode: "authoring",
				authoring_waits: waits,
				monotonic_now: () => now,
				async request() {
					return { flow_status: status };
				},
				on_settled() {
					releaseSettled();
				},
			});
			await settled;
			await Promise.resolve();

			now = recordAt;
			waits.record(`model-call-${label}`, waiting);
			await expect(boundary).rejects.toMatchObject({
				code: "ACTION_WAIT_TIMEOUT",
			});
			expect(waits.first()).toBe(waiting);
		});
	}

	for (const [label, observedAt] of [
		["exact expiry", 10],
		["after expiry", 11],
	] as const) {
		it(`rejects a registered settled-Flow wait at ${label}`, async () => {
			let now = 0;
			class ExpiringRegistry extends ReplayAuthoringWaitRegistry {
				override first() {
					now = observedAt;
					return super.first();
				}
			}
			const waits = new ExpiringRegistry();
			const waiting = runtimeWaiting();
			waits.record(`model-call-settled-${label}`, waiting);

			await expect(
				waitForFinalFlowRunState({
					session_id: `session-settled-${label}`,
					flow_run_id: `flow-settled-${label}`,
					timeout_ms: 10,
					mode: "authoring",
					authoring_waits: waits,
					monotonic_now: () => now,
					async request() {
						return { flow_status: "needs_recovery" };
					},
				}),
			).rejects.toMatchObject({
				code: "ACTION_WAIT_TIMEOUT",
			});
			expect(waits.waitingForModelCall(`model-call-settled-${label}`)).toBe(
				waiting,
			);
		});
	}

	for (const [label, recordAt] of [
		["exact expiry", 10],
		["after expiry", 11],
	] as const) {
		it(`rejects a registered running-Flow wait at ${label}`, async () => {
			let now = 0;
			class ExpiringRegistry extends ReplayAuthoringWaitRegistry {
				override first() {
					now = recordAt;
					return super.first();
				}
			}
			const waits = new ExpiringRegistry();
			const waiting = runtimeWaiting();
			waits.record(`model-call-running-${label}`, waiting);

			await expect(
				waitForFinalFlowRunState({
					session_id: `session-running-${label}`,
					flow_run_id: `flow-running-${label}`,
					timeout_ms: 10,
					mode: "authoring",
					authoring_waits: waits,
					monotonic_now: () => now,
					async request() {
						return { flow_status: "running" };
					},
				}),
			).rejects.toMatchObject({
				code: "ACTION_WAIT_TIMEOUT",
			});
			expect(waits.waitingForModelCall(`model-call-running-${label}`)).toBe(
				waiting,
			);
		});
	}
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("preserves the real HTTP-translated direct missing-response authoring stop", async () => {
		const scenario = designSeedScenario({
			acceptance: { required_causal_links: ["response_to_model_call"] },
		});
		const fixture = await attemptFixture(
			"direct-missing",
			scenario.scenario.scenario_id,
		);
		const originalHttpProxy = process.env.HTTP_PROXY;
		process.env.HTTP_PROXY = "http://127.0.0.1:1";
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		try {
			const result = await executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
			});
			expect(result).toMatchObject({
				status: "authoring_waiting_response",
				waiting: {
					coordinate: {
						channel_id: "captain",
						turn_ordinal: 1,
						call_ordinal: 1,
					},
				},
			});
			const routes = JSON.parse(
				readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8"),
			) as { routes: Array<Record<string, unknown>> };
			expect(routes.routes).toEqual([
				expect.objectContaining({
					channel_id: "captain",
					route_status: "missing",
					failure_code: "RESPONSE_MISSING",
				}),
			]);
			expect(
				JSON.parse(
					readFileSync(
						join(fixture.artifacts, "authoring-waiting-response.json"),
						"utf8",
					),
				),
			).toEqual(
				result.status === "authoring_waiting_response"
					? result.waiting
					: undefined,
			);
		} finally {
			if (originalHttpProxy === undefined) delete process.env.HTTP_PROXY;
			else process.env.HTTP_PROXY = originalHttpProxy;
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [
						{
							host: "127.0.0.1",
							port: fixture.port,
							released: true,
						},
					],
				},
			},
			violations: [],
		});
	}, testTime(20_000));

	it("exports the authenticated Captain follow-up after a real Graph create", async () => {
		const scenario = captainToolFollowupMissingScenario();
		const fixture = await attemptFixture(
			"captain-tool-followup-missing",
			scenario.scenario.scenario_id,
		);
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		try {
			const result = await executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
			});
			expect(result).toMatchObject({
				status: "authoring_waiting_response",
				waiting: {
					coordinate: {
						channel_id: "captain",
						turn_ordinal: 1,
						call_ordinal: 2,
					},
					channel_kind: "captain",
				},
			});
			if (result.status !== "authoring_waiting_response") {
				throw new Error("The Captain follow-up did not suspend for authoring.");
			}
			const toolResult = (
				result.waiting.actual_request as {
					input: Array<Record<string, unknown>>;
				}
			).input.find((item) => item.kind === "tool_result");
			expect(toolResult).toMatchObject({
				kind: "tool_result",
				role_hint: "tool",
				layer: "owning_actor_history",
				title: "Tool result followup: tool:graph.create",
				provenance: { component: "llm-context" },
				tool_result: { toolId: "tool:graph.create", ok: true },
			});
			expect(toolResult?.text).toEqual(expect.any(String));
			expect(String(toolResult?.text)).toContain("Tool: tool:graph.create\n");
			expect(String(toolResult?.text)).toContain("\nok: true\n");
			expect(String(toolResult?.text)).toContain("\nStructured: ");
			expect(String(toolResult?.text)).toContain("\nModel text:\n");
			expect(result.waiting.verified_prior_runtime_facts).toEqual([toolResult]);
			expect(
				JSON.parse(
					readFileSync(
						join(fixture.artifacts, "authoring-waiting-response.json"),
						"utf8",
					),
				),
			).toEqual(result.waiting);

			const routes = JSON.parse(
				readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8"),
			) as { routes: Array<Record<string, unknown>> };
			expect(routes.routes).toEqual([
				expect.objectContaining({
					channel_id: "captain",
					turn_ordinal: 1,
					call_ordinal: 1,
					route_status: "matched",
					terminal_status: "completed",
				}),
				expect.objectContaining({
					channel_id: "captain",
					turn_ordinal: 1,
					call_ordinal: 2,
					route_status: "missing",
					terminal_status: "pending",
					failure_code: "RESPONSE_MISSING",
				}),
			]);

			const productDbFile = readdirSync(
				join(fixture.artifacts, "product-db"),
			)[0];
			if (!productDbFile)
				throw new Error("The product DB snapshot is missing.");
			const productDb = new Database(
				join(fixture.artifacts, "product-db", productDbFile),
				{ readonly: true, strict: true },
			);
			try {
				const modelCalls = productDb
					.query(`
						SELECT call.model_call_id, operation.operation_status,
						       operation.outcome,
						       MIN(event.event_seq) AS created_event_seq
						FROM model_calls call
						JOIN operations operation
						  ON operation.operation_id=call.model_call_id
						JOIN events event
						  ON event.operation_id=call.model_call_id
						GROUP BY call.model_call_id
						ORDER BY created_event_seq
					`)
					.all() as Array<{
					model_call_id: string;
					operation_status: string;
					outcome: string | null;
				}>;
				expect(modelCalls).toHaveLength(2);
				const firstModelCall = modelCalls[0];
				if (!firstModelCall)
					throw new Error("First Captain ModelCall is missing.");
				expect(firstModelCall).toMatchObject({
					operation_status: "finished",
					outcome: "success",
				});
				expect(modelCalls[1]).toMatchObject({
					operation_status: "running",
					outcome: null,
				});
				const tool = productDb
					.query(`
						SELECT operation.operation_status, operation.outcome,
						       tool.source_model_call_id AS model_call_id,
						       json_extract(source_item.json_body, '$.model_tool_call_id')
						         AS model_tool_call_id
						FROM tool_invocations tool
						JOIN operations operation
						  ON operation.operation_id=tool.tool_invocation_id
						JOIN conversation_items source_item
						  ON source_item.item_id=tool.source_tool_call_item_id
						WHERE tool.tool_id = 'tool:graph.create'
					`)
					.get() as Record<string, unknown>;
				expect(tool).toMatchObject({
					operation_status: "finished",
					outcome: "success",
					model_call_id: firstModelCall.model_call_id,
					model_tool_call_id: "call-captain-graph-create-1",
				});
				expect(
					productDb
						.query(`
							SELECT COUNT(*) AS value
							FROM sqlite_master
							WHERE type = 'table' AND name = 'graph_previews'
						`)
						.get(),
				).toEqual({ value: 0 });
			} finally {
				productDb.close(true);
			}
		} finally {
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [
						{
							host: "127.0.0.1",
							port: fixture.port,
							released: true,
						},
					],
				},
			},
			violations: [],
		});
	}, testTime(20_000));
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("closes the Replay host before observation join and frozen export, then closes the validation DB", async () => {
		const scenario = designSeedScenario({
			acceptance: { required_causal_links: ["response_to_model_call"] },
		});
		let releaseObservation!: () => void;
		const observationGate = new Promise<void>((resolve) => {
			releaseObservation = resolve;
		});
		let markObservationStarted!: () => void;
		const observationStarted = new Promise<void>((resolve) => {
			markObservationStarted = resolve;
		});
		let snapshotCalls = 0;
		const observer: ReplayResourceObserver = {
			capabilityReport: () =>
				requireNativeReplayResourceObserver().capabilityReport(),
			async snapshot(roots) {
				snapshotCalls += 1;
				if (snapshotCalls === 1) {
					markObservationStarted();
					await observationGate;
				}
				return {
					processes: roots.map((root) => ({
						pid: root.pid,
						parent_pid: process.pid,
						process_group_id: root.process_group_id,
						command: "normalized-observation-join-fixture",
					})),
					files: [],
					sockets: [],
				};
			},
			async isPortReleased() {
				return true;
			},
		};
		const fixture = await attemptFixture(
			"observation-join",
			scenario.scenario.scenario_id,
			{ observer, observationIntervalMs: 1 },
		);
		const prepared = fixture.scope.createProcessSpawnObserver().prepareSpawn({
			mode: "foreground",
			process_ref: null,
			command: "normalized-observation-join-fixture",
			cwd: fixture.scope.ownedPaths.workspace,
		});
		prepared.spawned({
			pid: 999_350,
			process_group_id: 999_350,
			process_ref: null,
			async stop() {},
			isTreeAlive: () => false,
		});
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		let released = false;
		try {
			await observationStarted;
			const running = executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
			});
			await waitForCondition(() => {
				const path = join(fixture.artifacts, "replay-ledger.sqlite");
				if (!existsSync(path)) return false;
				const ledger = new Database(path, { readonly: true, strict: true });
				try {
					const row = ledger
						.query(`
								SELECT COUNT(*) AS value
								FROM replay_model_call_routes
								WHERE route_status = 'missing'
								  AND failure_code = 'RESPONSE_MISSING'
							`)
						.get() as { value: number } | null;
					return Number(row?.value ?? 0) === 1;
				} finally {
					ledger.close(true);
				}
			}, 10_000);
			await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
			await expect(
				requireNativeReplayResourceObserver().isPortReleased(
					"127.0.0.1",
					fixture.port,
				),
			).resolves.toBe(true);
			expect(
				existsSync(join(fixture.artifacts, "authoring-waiting-response.json")),
			).toBe(false);
			expect(existsSync(join(fixture.artifacts, "channel-routes.json"))).toBe(
				false,
			);
			expect(snapshotCalls).toBe(1);

			released = true;
			releaseObservation();
			await expect(running).resolves.toMatchObject({
				status: "authoring_waiting_response",
			});
			expect(snapshotCalls).toBe(2);
			expect(existsSync(join(fixture.artifacts, "channel-routes.json"))).toBe(
				true,
			);
		} finally {
			if (!released) releaseObservation();
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(snapshotCalls).toBe(3);
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			violations: [],
		});
	}, testTime(20_000));
});

describe("REPLAY-002 normalized runtime composition", () => {
	it.each([
		{ waitStatus: "succeeded", queued: false },
		{ waitStatus: "waiting_input", queued: false },
		{ waitStatus: "succeeded", queued: true },
		{ waitStatus: "waiting_input", queued: true },
	] as const)(
		"exports the authenticated Graph request from its bound wait before deadline ($waitStatus, queued=$queued)",
		async ({ waitStatus, queued }) => {
			const scenario = withCaptainToolCompletions(
				queued ? backgroundToolMissingScenario({ boundQueueWait: waitStatus })
					: firstGraphResponseMissingScenario({ boundRunWait: waitStatus }),
			);
			const fixture = await attemptFixture(
				`bound-response-missing-${waitStatus}-${queued ? "queue" : "run"}`,
				scenario.scenario.scenario_id,
			);
			const commanded: string[] = [];
			const executed: string[] = [];
			let timeoutCandidates = 0;
			let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
			try {
				const startedAt = performance.now();
				const result = await executeReplayAttempt({
					mode: "authoring",
					run_id: fixture.runId,
					scenario_input: scenario,
					artifact_directory: fixture.artifacts,
					authority: fixture.authority,
					binding: fixture.binding,
					test_hooks: {
						on_action_commanded: (action) => commanded.push(action.action_id),
						on_action_executed: (actionId) => executed.push(actionId),
						on_authoring_timeout_candidate: () => {
							timeoutCandidates += 1;
						},
					},
				});
				expect(performance.now() - startedAt).toBeLessThan(10_000);
				expect(result).toMatchObject({
					status: "authoring_waiting_response",
					waiting: {
						coordinate: {
							channel_id: queued ? "agent-background-tool-child" : "graph-first-missing",
							turn_ordinal: 1,
							call_ordinal: queued ? 2 : 1,
						},
					},
				});
				expect(executed).toEqual(queued ? [
					"session-create-background-tool", "captain-prompt-background-tool",
					"graph-confirm-background-tool", "graph-run-background-tool",
				] : [
					"session-create-first-graph-missing",
					"captain-prompt-first-graph-missing",
					"graph-confirm-first-graph-missing",
				]);
				expect(executed).not.toContain(queued ? "after-background-queue-wait" : "after-first-graph-missing");
				expect(commanded).toEqual([
					...executed,
					queued ? "background-queue-wait" : "graph-run-first-graph-missing",
				]);
				expect(timeoutCandidates).toBe(0);
				expect(
					JSON.parse(
						readFileSync(
							join(fixture.artifacts, "authoring-waiting-response.json"),
							"utf8",
						),
					),
				).toEqual(
					result.status === "authoring_waiting_response"
						? result.waiting
						: undefined,
				);
			} finally {
				await fixture.binding.stop_observation();
				cleanup = await fixture.scope.finalize(
					"succeeded",
					claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
				);
				rmSync(fixture.root, { recursive: true, force: true });
				console.info(
					"Bound Run wait fixture cleanup",
					JSON.stringify({
						waitStatus,
						queued,
						pid: process.pid,
						root: fixture.root,
						port: fixture.port,
						cleanup: cleanup.cleanup,
						verified: cleanup.ledger.verified,
					}),
				);
			}
			expect(cleanup).toMatchObject({
				status: "completed",
				cleanup: { status: "completed", errors: [] },
				ledger: {
					verified: {
						process_scope_empty: true,
						owned_paths_removed: true,
						ports: [{ host: "127.0.0.1", port: fixture.port, released: true }],
					},
				},
				violations: [],
			});
		},
		testTime(20_000),
	);

	it.each([1, 2] as const)(
		"exports the first descendant request from a bound Run with %i real spawned children",
		async (childCount) => {
			const scenario = withCaptainToolCompletions(
				backgroundToolMissingScenario({
					missingChildren: childCount,
					boundRunWait: "waiting_input",
					laterCaptainPrompt: true,
					childCompletes: true,
				}),
			);
			const fixture = await attemptFixture(
				`descendant-missing-${childCount}`,
				scenario.scenario.scenario_id,
			);
			const commanded: string[] = [];
			const executed: string[] = [];
			let timeoutCandidates = 0;
			let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
			console.info(
				"Descendant fixture start",
				JSON.stringify({
					pid: process.pid,
					root: fixture.root,
					port: fixture.port,
				}),
			);
			try {
				const startedAt = performance.now();
				const result = await executeReplayAttempt({
					mode: "authoring",
					run_id: fixture.runId,
					scenario_input: scenario,
					artifact_directory: fixture.artifacts,
					authority: fixture.authority,
					binding: fixture.binding,
					test_hooks: {
						on_action_commanded: (action) => commanded.push(action.action_id),
						on_action_executed: (actionId) => executed.push(actionId),
						on_authoring_timeout_candidate: () => {
							timeoutCandidates += 1;
						},
					},
				});
				const routes = JSON.parse(
					readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8"),
				) as { routes: Array<Record<string, unknown>> };
				const productDb = new Database(
					join(
						fixture.artifacts,
						"product-db",
						"session_normalized_session-create-background-tool.sqlite",
					),
					{ readonly: true },
				);
				try {
					const children = productDb
						.query(`
							SELECT spawn.agent_spawn_id, child.turn_id, child.node_run_id,
							       child.parent_turn_id, parent.node_run_id AS parent_node_run_id,
							       node.flow_run_id, tool.source_model_call_id, tool.result_item_id,
							       spawn_op.operation_status AS spawn_status, spawn_op.outcome AS spawn_outcome,
							       call.model_call_id, call.error_json, call.response_first_item_id,
							       call_op.operation_status AS call_status, call_op.outcome AS call_outcome
							FROM agent_spawns spawn
							JOIN turns child ON child.turn_id=spawn.child_turn_id
							JOIN turns parent ON parent.turn_id=child.parent_turn_id
							JOIN node_runs node ON node.node_run_id=parent.node_run_id
							JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
							JOIN operations spawn_op ON spawn_op.operation_id=spawn.agent_spawn_id
							JOIN model_calls call ON call.turn_id=child.turn_id
							JOIN operations call_op ON call_op.operation_id=call.model_call_id
						`)
						.all() as Array<Record<string, unknown>>;
					console.info(
						"Descendant fixture facts",
						JSON.stringify({
							childCount,
							status: result.status,
							failures: result.causal_report.links
								.filter((link) => link.status === "failed")
								.map((link) => ({ id: link.link_id, code: link.failure_code })),
							children,
							missing: routes.routes
								.filter((route) => route.route_status !== "matched")
								.map((route) => ({
									model_call_id: route.model_call_id,
									channel_id: route.channel_id,
									failure_code: route.failure_code,
								})),
						}),
					);
					expect(performance.now() - startedAt).toBeLessThan(10_000);
					const exported = JSON.parse(
						readFileSync(
							join(fixture.artifacts, "authoring-waiting-response.json"),
							"utf8",
						),
					);
					expect(exported.coordinate).toEqual({
						channel_id: "agent-background-tool-child",
						turn_ordinal: 1,
						call_ordinal: 1,
					});
					expect(JSON.stringify(exported.actual_request)).toContain(
						"Run the visible delayed Shell tool, then continue from its real result.",
					);
					expect(children).toHaveLength(childCount);
					for (const child of children)
						expect(child).toMatchObject({
							node_run_id: null,
							parent_node_run_id: expect.any(String),
							flow_run_id: expect.any(String),
							result_item_id: null,
							spawn_status: "running",
							spawn_outcome: null,
							call_status: "running",
							call_outcome: null,
							error_json: null,
							response_first_item_id: null,
						});
					expect(
						new Set(children.map((child) => child.source_model_call_id)).size,
					).toBe(1);
					expect(
						new Set(children.map((child) => child.parent_turn_id)).size,
					).toBe(1);
					const missing = routes.routes.filter(
						(route) => route.route_status !== "matched",
					);
					expect(missing).toEqual([
						expect.objectContaining({
							channel_id: "agent-background-tool-child",
							route_status: "missing",
							terminal_status: "pending",
							failure_code: "RESPONSE_MISSING",
						}),
					]);
					expect(
						children.some(
							(child) => child.model_call_id === missing[0]?.model_call_id,
						),
					).toBe(true);
				} finally {
					productDb.close();
				}
				expect(commanded).toEqual([
					"session-create-background-tool",
					"captain-prompt-background-tool",
					"graph-confirm-background-tool",
					"graph-run-background-tool",
				]);
				expect(executed).toEqual(commanded.slice(0, -1));
				expect(timeoutCandidates).toBe(0);
				console.info(
					"Descendant suspension assertions passed",
					JSON.stringify({ childCount, commanded, timeoutCandidates }),
				);
				expect(result.status).toBe("authoring_waiting_response");
			} finally {
				const allocatedKiB = Number.parseInt(
					execFileSync("du", ["-sk", fixture.root], { encoding: "utf8" }),
					10,
				);
				await fixture.binding.stop_observation();
				cleanup = await fixture.scope.finalize(
					"succeeded",
					claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
				);
				rmSync(fixture.root, { recursive: true, force: true });
				console.info(
					"Descendant fixture cleanup",
					JSON.stringify({
						childCount,
						pid: process.pid,
						root: fixture.root,
						port: fixture.port,
						allocatedKiB,
						cleanup: cleanup.cleanup,
						verified: cleanup.ledger.verified,
					}),
				);
				expect(cleanup).toMatchObject({
					status: "completed",
					cleanup: { status: "completed", errors: [] },
					ledger: {
						verified: {
							process_scope_empty: true,
							owned_paths_removed: true,
							ports: [{ host: "127.0.0.1", port: fixture.port, released: true }],
						},
					},
					violations: [],
				});
			}
		},
		testTime(20_000),
	);

	it("exports the real first Graph request while the product Flow remains start-only", async () => {
		const scenario = withCaptainToolCompletions(
			firstGraphResponseMissingScenario(),
		);
		const fixture = await attemptFixture(
			"first-graph-response-missing",
			scenario.scenario.scenario_id,
		);
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		try {
			const result = await executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
			});
			expect(result).toMatchObject({
				status: "authoring_waiting_response",
				waiting: {
					coordinate: {
						channel_id: "graph-first-missing",
						turn_ordinal: 1,
						call_ordinal: 1,
					},
				},
			});

			const routes = JSON.parse(
				readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8"),
			) as { routes: Array<Record<string, unknown>> };
			expect(
				routes.routes.filter(
					(route) => route.failure_code === "RESPONSE_MISSING",
				),
			).toEqual([
				expect.objectContaining({
					channel_id: "graph-first-missing",
					graph_node_id: "missing_worker_1",
					route_status: "missing",
					terminal_status: "pending",
					turn_ordinal: 1,
					call_ordinal: 1,
				}),
			]);
			expect(
				JSON.parse(
					readFileSync(
						join(fixture.artifacts, "authoring-waiting-response.json"),
						"utf8",
					),
				),
			).toEqual(
				result.status === "authoring_waiting_response"
					? result.waiting
					: undefined,
			);

			const productDbFile = readdirSync(
				join(fixture.artifacts, "product-db"),
			)[0];
			const productDb = new Database(
				join(fixture.artifacts, "product-db", productDbFile!),
				{ readonly: true, strict: true },
			);
			try {
				expect(
					productDb
						.query(`
						SELECT status, terminal_at
						FROM flow_runs
					`)
						.get(),
				).toEqual({ status: "running", terminal_at: null });
				expect(
					productDb
						.query(`
						SELECT node.status, node.graph_node_id, turn.turn_id,
						       turn.status AS turn_status
						FROM node_runs node
						JOIN turns turn ON turn.node_run_id=node.node_run_id
						WHERE node.graph_node_id = 'missing_worker_1'
					`)
						.get(),
				).toMatchObject({
					status: "running",
					graph_node_id: "missing_worker_1",
					turn_id: expect.any(String),
					turn_status: "running",
				});
				expect(
					productDb
						.query(`
						SELECT operation.operation_status, operation.outcome,
						       call.response_first_item_id, call.response_last_item_id,
						       node.graph_node_id
						FROM model_calls call
						JOIN operations operation
						  ON operation.operation_id=call.model_call_id
						JOIN turns turn ON turn.turn_id=call.turn_id
						JOIN node_runs node ON node.node_run_id=turn.node_run_id
						WHERE node.graph_node_id = 'missing_worker_1'
					`)
						.get(),
				).toEqual({
					operation_status: "running",
					outcome: null,
					response_first_item_id: null,
					response_last_item_id: null,
					graph_node_id: "missing_worker_1",
				});
			} finally {
				productDb.close(true);
			}
		} finally {
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			violations: [],
		});
	}, testTime(20_000));
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("composes an issued Flow wait timeout through exact grace and writes its handoff only after close", async () => {
		const scenario = withCaptainToolCompletions(timeoutGraceMissingScenario());
		const fixture = await attemptFixture(
			"timeout-grace-missing",
			scenario.scenario.scenario_id,
		);
		let releaseRecord!: () => void;
		const recordGate = new Promise<void>((resolve) => {
			releaseRecord = resolve;
		});
		let releaseClosed!: () => void;
		const closedGate = new Promise<void>((resolve) => {
			releaseClosed = resolve;
		});
		let routeCommitted = false;
		let timeoutCandidate: unknown;
		let productClosed = false;
		let closedProduct:
			| Readonly<{ session_id: string; source_path: string }>
			| undefined;
		const executedActionIds: string[] = [];
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		let running: ReturnType<typeof executeReplayAttempt> | undefined;
		try {
			running = executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
				test_hooks: {
					async before_authoring_wait_record() {
						routeCommitted = true;
						await recordGate;
					},
					on_authoring_timeout_candidate(boundary) {
						timeoutCandidate = boundary;
						releaseRecord();
					},
					on_action_executed(actionId) {
						executedActionIds.push(actionId);
					},
					async after_product_close(input) {
						closedProduct = input;
						productClosed = true;
						await closedGate;
					},
				},
			});
			await waitForCondition(() => routeCommitted, 10_000);
			await waitForCondition(() => timeoutCandidate !== undefined, 10_000);
			await waitForCondition(() => productClosed, 10_000);
			expect(closedProduct?.session_id).toBeTruthy();
			expect(closedProduct?.source_path).toMatch(/\.sqlite$/u);
			expect(existsSync(closedProduct?.source_path ?? "")).toBe(true);

			expect(
				existsSync(join(fixture.artifacts, "authoring-waiting-response.json")),
			).toBe(false);
			expect(executedActionIds).toEqual([
				"session-create-timeout-grace",
				"captain-prompt-timeout-grace",
				"graph-confirm-timeout-grace",
				"graph-run-timeout-grace",
			]);
			expect(executedActionIds).not.toContain("flow-wait-timeout-grace");
			expect(executedActionIds).not.toContain("later-captain-timeout-grace");

			releaseClosed();
			const result = await running;
			expect(result).toMatchObject({
				status: "authoring_waiting_response",
				waiting: {
					coordinate: {
						channel_id: "graph-timeout-grace",
						turn_ordinal: 1,
						call_ordinal: 1,
					},
				},
			});
			expect(
				JSON.parse(
					readFileSync(
						join(fixture.artifacts, "authoring-waiting-response.json"),
						"utf8",
					),
				),
			).toEqual(
				result.status === "authoring_waiting_response"
					? result.waiting
					: undefined,
			);
			expect(executedActionIds).toEqual([
				"session-create-timeout-grace",
				"captain-prompt-timeout-grace",
				"graph-confirm-timeout-grace",
				"graph-run-timeout-grace",
			]);
		} finally {
			releaseRecord();
			releaseClosed();
			await running?.catch(() => undefined);
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			violations: [],
		});
	}, testTime(20_000));
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("never installs the authoring timeout candidate or registry grace in strict mode", async () => {
		const scenario = timeoutGraceMissingScenario();
		const fixture = await attemptFixture(
			"strict-timeout-no-grace",
			scenario.scenario.scenario_id,
		);
		let providerGraceCalls = 0;
		let timeoutCandidateCalls = 0;
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		try {
			const result = await executeReplayAttempt({
				mode: "strict",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
				test_hooks: {
					before_authoring_wait_record() {
						providerGraceCalls += 1;
					},
					on_authoring_timeout_candidate() {
						timeoutCandidateCalls += 1;
					},
				},
			});
			expect(result.status).toBe("failed");
			expect(providerGraceCalls).toBe(0);
			expect(timeoutCandidateCalls).toBe(0);
			expect(
				existsSync(join(fixture.artifacts, "authoring-waiting-response.json")),
			).toBe(false);
		} finally {
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"failed",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(cleanup).toMatchObject({
			status: "failed",
			cleanup: { status: "completed", errors: [] },
			violations: [],
		});
	}, testTime(20_000));

	it("waits for a real background tool terminal before exporting the next missing ModelCall", async () => {
		const scenario = withCaptainToolCompletions(backgroundToolMissingScenario());
		const fixture = await attemptFixture(
			"background-tool-missing",
			scenario.scenario.scenario_id,
		);
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		let running: ReturnType<typeof executeReplayAttempt> | undefined;
		let observedRootProcesses: Array<{
			pid: number;
			process_group_id: number | null;
			process_ref: string | null;
			status: string;
		}> = [];
		try {
			let attemptSettled = false;
			running = executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
			}).finally(() => {
				attemptSettled = true;
			});
			await waitForCondition(
				() =>
					attemptSettled ||
					fixture.scope
						.snapshot()
						.ledger.observed.processes.some(
							(process) =>
								process.role === "captain" && process.status === "running",
						),
				10_000,
			);
			if (attemptSettled) {
				const early = await running;
				const earlyRoutes = JSON.parse(
					readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8"),
				);
				throw new Error(
					`Background attempt settled before the real tool process: ${JSON.stringify({ early, earlyRoutes })}`,
				);
			}
			observedRootProcesses = fixture.scope
				.snapshot()
				.ledger.observed.processes.filter((process) => process.role === "captain")
				.map((process) => ({
					pid: process.pid,
					process_group_id: process.process_group_id,
					process_ref: process.process_ref,
					status: process.status,
				}));
			expect(attemptSettled).toBe(false);
			expect(existsSync(join(fixture.artifacts, "channel-routes.json"))).toBe(
				false,
			);
			expect(
				existsSync(join(fixture.artifacts, "authoring-waiting-response.json")),
			).toBe(false);

			const result = await running;
			expect(result).toMatchObject({
				status: "authoring_waiting_response",
				waiting: {
					coordinate: {
						channel_id: "agent-background-tool-child",
						turn_ordinal: 1,
						call_ordinal: 2,
					},
				},
			});
			expect(result.causal_report.links).toContainEqual(
				expect.objectContaining({
					link_kind: "tool_result_to_next_model_request",
					status: "verified",
				}),
			);
			const routes = JSON.parse(
				readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8"),
			) as { routes: Array<Record<string, unknown>> };
			expect(
				routes.routes.filter(
					(route) =>
						route.route_status === "missing" &&
						route.failure_code === "RESPONSE_MISSING",
				),
			).toEqual([
				expect.objectContaining({
					channel_id: "agent-background-tool-child",
					turn_ordinal: 1,
					call_ordinal: 2,
				}),
			]);
			expect(
				JSON.parse(
					readFileSync(
						join(fixture.artifacts, "authoring-waiting-response.json"),
						"utf8",
					),
				),
			).toEqual(
				result.status === "authoring_waiting_response"
					? result.waiting
					: undefined,
			);

			const productDbFile = readdirSync(
				join(fixture.artifacts, "product-db"),
			)[0];
			const productDb = new Database(
				join(fixture.artifacts, "product-db", productDbFile!),
				{ readonly: true, strict: true },
			);
			try {
				const tool = productDb
					.query(`
						SELECT operation.operation_status, operation.outcome,
						       source_turn.turn_id,
						       (SELECT MAX(event.event_seq) FROM events event
						        WHERE event.operation_id=tool.tool_invocation_id) AS last_event_seq
						FROM tool_invocations tool
						JOIN operations operation
						  ON operation.operation_id=tool.tool_invocation_id
						JOIN model_calls source_call
						  ON source_call.model_call_id=tool.source_model_call_id
						JOIN turns source_turn ON source_turn.turn_id=source_call.turn_id
						WHERE tool.tool_id = 'tool:shell.exec'
					`)
					.get() as {
					operation_status: string;
					outcome: string;
					last_event_seq: number;
					turn_id: string;
				};
				const modelCalls = productDb
					.query(`
						SELECT operation.operation_status, operation.outcome,
						       (SELECT MIN(event.event_seq) FROM events event
						        WHERE event.operation_id=call.model_call_id) AS created_event_seq
						FROM model_calls call
						JOIN operations operation
						  ON operation.operation_id=call.model_call_id
						WHERE call.turn_id = ?
						ORDER BY created_event_seq
					`)
					.all(tool.turn_id) as Array<{
					operation_status: string;
					outcome: string | null;
					created_event_seq: number;
				}>;
				expect(tool).toMatchObject({
					operation_status: "finished",
					outcome: "success",
				});
				expect(modelCalls).toHaveLength(2);
				expect(tool.last_event_seq).toBeLessThan(
					modelCalls[1]!.created_event_seq,
				);
				expect(modelCalls[1]).toMatchObject({
					operation_status: "running",
					outcome: null,
				});
				expect(
					productDb
						.query(`
						SELECT status
						FROM turns
						WHERE turn_id = ?
					`)
						.get(tool.turn_id),
				).toEqual({ status: "running" });
				expect(
					productDb
						.query(`
						SELECT turn_row.status, turn_row.execution_teammate_id,
						       actor.teammate_id
						FROM turns turn_row
						JOIN actors actor ON actor.actor_id=turn_row.actor_id
						WHERE turn_row.turn_id = ?
					`)
						.get(tool.turn_id),
				).toEqual({
					status: "running",
					execution_teammate_id: null,
					teammate_id: null,
				});
				expect(
					productDb
						.query(`
						SELECT COUNT(*) AS value
						FROM conversation_items
						WHERE item_kind = 'result_handoff'
						  AND producer_turn_id = ?
					`)
						.get(tool.turn_id),
				).toEqual({ value: 0 });
				expect(
					productDb
						.query(`
						SELECT COUNT(*) AS value
						FROM events
						WHERE subject_kind = 'turn' AND subject_id = ?
						  AND event_type = 'turn.terminal'
					`)
						.get(tool.turn_id),
				).toEqual({ value: 0 });
			} finally {
				productDb.close();
			}
			const postAttemptRoots = fixture.scope
				.snapshot()
				.ledger.observed.processes.filter((process) => process.role === "captain");
			expect(postAttemptRoots).toEqual(
				expect.arrayContaining(
					observedRootProcesses.map((process) =>
						expect.objectContaining({
							pid: process.pid,
							process_group_id: process.process_group_id,
							process_ref: process.process_ref,
							status: "exited",
						}),
					),
				),
			);
		} finally {
			await running?.catch(() => undefined);
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(observedRootProcesses).toHaveLength(1);
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [
						{
							host: "127.0.0.1",
							port: fixture.port,
							released: true,
						},
					],
				},
			},
			violations: [],
		});
	}, testTime(20_000));
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("exports the missing parent request after a real background child handoff", async () => {
		const scenario = withCaptainToolCompletions(
			backgroundToolMissingScenario({ childCompletes: true }),
		);
		const fixture = await attemptFixture(
			"background-parent-after-handoff-missing",
			scenario.scenario.scenario_id,
		);
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		try {
			const result = await executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
			});
			expect(result).toMatchObject({
				status: "authoring_waiting_response",
				waiting: {
					coordinate: {
						channel_id: "graph-background-parent",
						turn_ordinal: 1,
						call_ordinal: 2,
					},
				},
			});
			const routes = JSON.parse(
				readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8"),
			) as { routes: Array<Record<string, unknown>> };
			expect(
				routes.routes.filter(
					(route) =>
						route.route_status === "missing" &&
						route.failure_code === "RESPONSE_MISSING",
				),
			).toEqual([
				expect.objectContaining({
					channel_id: "graph-background-parent",
					turn_ordinal: 1,
					call_ordinal: 2,
					terminal_status: "pending",
				}),
			]);
			expect(
				JSON.parse(
					readFileSync(
						join(fixture.artifacts, "authoring-waiting-response.json"),
						"utf8",
					),
				),
			).toEqual(
				result.status === "authoring_waiting_response"
					? result.waiting
					: undefined,
			);

			const productDbFile = readdirSync(
				join(fixture.artifacts, "product-db"),
			)[0];
			const productDb = new Database(
				join(fixture.artifacts, "product-db", productDbFile!),
				{ readonly: true, strict: true },
			);
			try {
				const spawn = productDb
					.query(`
						SELECT spawn.agent_spawn_id, spawn.child_turn_id, tool.result_item_id
						FROM agent_spawns spawn
						JOIN tool_invocations tool
						  ON tool.tool_invocation_id=spawn.agent_spawn_id
						JOIN model_calls call
						  ON call.model_call_id=tool.source_model_call_id
						JOIN turns parent_turn ON parent_turn.turn_id=call.turn_id
						JOIN node_runs parent_node
						  ON parent_node.node_run_id=parent_turn.node_run_id
						WHERE parent_node.graph_node_id='background_worker_1'
					`)
					.get() as {
					agent_spawn_id: string;
					child_turn_id: string;
					result_item_id: string;
				};
				const childTerminal = productDb
					.query(`
						SELECT event_seq
						FROM events
						WHERE event_type='turn.terminal'
						  AND subject_kind='turn'
						  AND subject_id=?
					`)
					.get(spawn.child_turn_id) as { event_seq: number };
				const handoff = productDb
					.query(`
						SELECT event_seq
						FROM events
						WHERE event_type='conversation_item.published'
						  AND subject_kind='conversation_item'
						  AND subject_id=?
					`)
					.get(spawn.result_item_id) as { event_seq: number };
				const spawnTerminal = productDb
					.query(`
						SELECT event_seq
						FROM events
						WHERE event_type='operation.terminal' AND operation_id=?
					`)
					.get(spawn.agent_spawn_id) as { event_seq: number };
				const parentCalls = productDb
					.query(`
						SELECT
						  (
						    SELECT MIN(event.event_seq)
						    FROM events event
						    WHERE event.operation_id=call.model_call_id
						      AND event.event_type='operation.starting'
						  ) AS created_event_seq,
						  operation.operation_status,
						  operation.outcome
						FROM model_calls call
						JOIN operations operation
						  ON operation.operation_id=call.model_call_id
						JOIN turns turn_row ON turn_row.turn_id=call.turn_id
						JOIN node_runs node_row ON node_row.node_run_id=turn_row.node_run_id
						WHERE node_row.graph_node_id='background_worker_1'
						ORDER BY created_event_seq
					`)
					.all() as Array<{
					created_event_seq: number;
					operation_status: string;
					outcome: string | null;
				}>;
				expect(parentCalls).toHaveLength(2);
				expect(childTerminal.event_seq).toBeLessThan(handoff.event_seq);
				expect(handoff.event_seq).toBeLessThan(spawnTerminal.event_seq);
				expect(spawnTerminal.event_seq).toBeLessThan(
					parentCalls[1]!.created_event_seq,
				);
				expect(parentCalls[1]).toMatchObject({
					operation_status: "running",
					outcome: null,
				});
			} finally {
				productDb.close();
			}
		} finally {
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [
						{
							host: "127.0.0.1",
							port: fixture.port,
							released: true,
						},
					],
				},
			},
			violations: [],
		});
	}, testTime(20_000));
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("rejects a later Captain finalization while preserving the first authenticated child wait", async () => {
		const source = backgroundToolMissingScenario({ laterCaptainPrompt: true });
		const conversation = source.conversation.filter(
			(entry) => entry.entry_id !== "response-agent-background-tool-1",
		);
		conversation.splice(3, 0, {
			entry_id: "response-captain-background-tool-final",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 3,
			kind: "model_response",
			role: "assistant",
			content: "The Graph is ready for confirmation.",
			tool_calls: [],
		});
		const scenario = parseScenarioInputDocuments(
			JSON.stringify(source.scenario),
			conversation.map((entry) => JSON.stringify(entry)).join("\n"),
		);
		const fixture = await attemptFixture(
			"child-first-later-captain",
			scenario.scenario.scenario_id,
		);
		let cleanup: Awaited<ReturnType<typeof fixture.scope.finalize>> | undefined;
		try {
			let failure: unknown;
			let observedResult: Awaited<ReturnType<typeof executeReplayAttempt>> | undefined;
			try {
				observedResult = await executeReplayAttempt({
					mode: "authoring",
					run_id: fixture.runId,
					scenario_input: scenario,
					artifact_directory: fixture.artifacts,
					authority: fixture.authority,
					binding: fixture.binding,
				});
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeUndefined();
			expect(observedResult).toMatchObject({ status: "failed", failure_code: "ACTION_WAIT_TIMEOUT" });
			for (const artifact of ["channel-routes.json", "causal-links.json"]) {
				expect(existsSync(join(fixture.artifacts, artifact))).toBe(true);
			}
			expect(existsSync(join(fixture.artifacts, "authoring-waiting-response.json"))).toBe(false);

			const ledgerDb = new Database(
				join(fixture.artifacts, "replay-ledger.sqlite"),
				{ readonly: true, strict: true },
			);
			let missingChild:
				| {
						model_call_id: string;
						model_call_created_event_seq: number;
				  }
				| undefined;
			let routedModelCallIds: string[] = [];
			try {
				const routes = ledgerDb
					.query(`
						SELECT
							model_call_id,
							model_call_created_event_seq,
							channel_id,
							turn_ordinal,
							call_ordinal,
							route_status,
							failure_code
						FROM replay_model_call_routes
						ORDER BY model_call_created_event_seq
					`)
					.all() as Array<Record<string, unknown>>;
				expect(
					routes.filter((route) => route.route_status === "missing"),
				).toEqual([
					expect.objectContaining({
						channel_id: "agent-background-tool-child",
						turn_ordinal: 1,
						call_ordinal: 1,
						failure_code: "RESPONSE_MISSING",
					}),
				]);
				routedModelCallIds = routes.map((route) => String(route.model_call_id));
				missingChild = routes.find(
					(route) => route.route_status === "missing",
				) as typeof missingChild;
				expect(
					ledgerDb
						.query(`
						SELECT status, failure_code
						FROM replay_runs
						WHERE run_id = ?
					`)
						.get(fixture.runId),
				).toEqual({
					status: "failed",
					failure_code: "RESPONSE_MISSING",
				});
			} finally {
				ledgerDb.close();
			}
			if (!missingChild)
				throw new Error("The real child missing route was not durable.");

			const productDbFile = readdirSync(
				join(fixture.artifacts, "product-db"),
			)[0];
			if (!productDbFile)
				throw new Error("The product DB snapshot is missing.");
			const productDb = new Database(
				join(fixture.artifacts, "product-db", productDbFile),
				{ readonly: true, strict: true },
			);
			try {
				const captainCall = productDb
					.query(`
						SELECT
							call.model_call_id,
							turn_row.actor_id,
							turn_row.conversation_id,
							turn_row.turn_id,
							operation.operation_status,
							operation.outcome,
							(
							  SELECT MIN(event.event_seq)
							  FROM events event
							  WHERE event.operation_id=call.model_call_id
							    AND event.event_type='operation.starting'
							) AS created_event_seq
						FROM model_calls call
						JOIN turns turn_row ON turn_row.turn_id=call.turn_id
						JOIN operations operation
						  ON operation.operation_id=call.model_call_id
						WHERE call.model_call_id=
						  'model_call_for_captain_normalized_captain-prompt-after-child-missing'
					`)
					.get() as Record<string, unknown>;
				expect(captainCall).toMatchObject({
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
					turn_id: expect.stringMatching(/^turn_command_/),
				});
				expect(captainCall.model_call_id).not.toBe(missingChild.model_call_id);
				expect(captainCall.created_event_seq).toBeGreaterThan(
					missingChild.model_call_created_event_seq,
				);
				expect(routedModelCallIds).not.toContain(captainCall.model_call_id);
					expect(captainCall.operation_status).not.toBe("finished");
			} finally {
				productDb.close();
			}
		} finally {
			await fixture.binding.stop_observation();
			cleanup = await fixture.scope.finalize(
				"succeeded",
				claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
			);
			rmSync(fixture.root, { recursive: true, force: true });
		}
		expect(cleanup).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [
						{
							host: "127.0.0.1",
							port: fixture.port,
							released: true,
						},
					],
				},
			},
			violations: [],
		});
	}, testTime(20_000));
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("exports the post-close WAL state as one standalone product database", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-normalized-snapshot-617-"));
		const snapshotDirectory = join(root, "artifacts", "product-db");
		const snapshotPath = join(
			snapshotDirectory,
			"session_post_close_snapshot.sqlite",
		);
		const snapshotArtifactPath = join(
			snapshotDirectory,
			"artifacts",
			"ab",
			"artifact_abcd.artifact",
		);
		const artifactBytes = new TextEncoder().encode(
			"file-backed product snapshot evidence",
		);
		const opened = await openSessionDb({
			session_id: "session_post_close_snapshot",
			project_root: root,
			state_dir: join(root, ".nimblings", "sessions"),
		});
		const writer = opened.db;
		const sourcePath = writer.session.db_path;
		let writerOpen = true;
		let checkpointReader: Database | undefined;
		try {
			ensureCaptainActorConversation(writer, {
				actor_id: "actor_post_close_snapshot",
				conversation_id: "conversation_post_close_snapshot",
				created_at: "2026-07-23T00:00:00.000Z",
			});
			writer.transaction((tx) => {
				appendAcceptedItemInTx(tx, {
					item_id: "item_post_close_snapshot",
					conversation_id: "conversation_post_close_snapshot",
					item_kind: "user_input",
					text_body: "Export the final WAL-backed product state.",
					created_at: "2026-07-23T00:00:01.000Z",
				});
				createTurnInTx(tx, {
					turn_id: "turn_post_close_snapshot",
					conversation_id: "conversation_post_close_snapshot",
					input_item_id: "item_post_close_snapshot",
					actor_id: "actor_post_close_snapshot",
					created_at: "2026-07-23T00:00:02.000Z",
				});
			});
			startTurn(
				writer,
				"turn_post_close_snapshot",
				"2026-07-23T00:00:03.000Z",
			);
			startModelCall(writer, {
				model_call_id: "model_call_post_close_snapshot",
				turn_id: "turn_post_close_snapshot",
				provider_id: "fake",
				model_id: "deterministic",
				created_at: "2026-07-23T00:00:04.000Z",
			});
			const artifact = publishArtifact(writer, {
				artifact_id: "artifact_abcd",
				artifact_kind: "replay.snapshot.evidence",
				mime: "text/plain",
				bytes: artifactBytes,
				storage_preference: "file",
				created_at: "2026-07-23T00:00:05.000Z",
				links: [
					{
						operation_id: "model_call_post_close_snapshot",
						role: "attachment",
						ordinal: 0,
					},
				],
			});
			writer.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");

			checkpointReader = new Database(sourcePath, {
				readonly: true,
				strict: true,
			});
			checkpointReader.exec("BEGIN");
			const activeStatement = checkpointReader.prepare(
				"SELECT operation_status FROM operations WHERE operation_id = ?",
			);
			try {
				expect(activeStatement.get("model_call_post_close_snapshot")).toEqual({
					operation_status: "starting",
				});
			} finally {
				activeStatement.finalize();
			}

			completeModelCall(writer, {
				model_call_id: "model_call_post_close_snapshot",
				responses: [
					{
						item_id: "item_post_close_response",
						item_kind: "assistant_output",
						text_body: "Snapshot export completed.",
					},
				],
				outcome: "success",
				operation_status: "finished",
				terminal_at: "2026-07-23T00:01:00.000Z",
			});
			await closeSessionDb(writer);
			writerOpen = false;
			checkpointReader.exec("ROLLBACK");
			checkpointReader.close(true);
			checkpointReader = undefined;

			expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);
			const coreBeforeExport = new Database(sourcePath, {
				readonly: true,
				strict: true,
			});
			try {
				const coreStatement = coreBeforeExport.prepare(
					"SELECT operation_status FROM operations WHERE operation_id = ?",
				);
				try {
					expect(coreStatement.get("model_call_post_close_snapshot")).toEqual({
						operation_status: "finished",
					});
				} finally {
					coreStatement.finalize();
				}
			} finally {
				coreBeforeExport.close(true);
			}

			mkdirSync(snapshotDirectory, { recursive: true });
			exportProductDbSnapshot({
				source_path: sourcePath,
				destination_path: snapshotPath,
			});
			const snapshot = new Database(snapshotPath, {
				readonly: true,
				strict: true,
			});
			try {
				const quickCheck = snapshot.prepare("PRAGMA quick_check");
				const journalMode = snapshot.prepare("PRAGMA journal_mode");
				const operation = snapshot.prepare(`
						SELECT operation_status, outcome, terminal_at FROM operations
						WHERE operation_id = 'model_call_post_close_snapshot'
					`);
				const fileArtifact = snapshot.prepare(`
						SELECT storage_kind, storage_path, size_bytes, sha256
						FROM artifacts
						WHERE artifact_id = 'artifact_abcd'
					`);
				try {
					expect(quickCheck.get()).toEqual({ quick_check: "ok" });
					expect(journalMode.get()).toEqual({ journal_mode: "delete" });
					expect(operation.get()).toEqual({
						operation_status: "finished",
						outcome: "success",
						terminal_at: "2026-07-23T00:01:00.000Z",
					});
					expect(fileArtifact.get()).toEqual({
					storage_kind: "file",
					storage_path: snapshotArtifactPath,
					size_bytes: artifact.size_bytes,
					sha256: artifact.sha256,
				});
				expect(readFileSync(snapshotArtifactPath)).toEqual(
					Buffer.from(artifactBytes),
				);
			} finally {
				quickCheck.finalize();
				journalMode.finalize();
				operation.finalize();
				fileArtifact.finalize();
			}
			} finally {
				snapshot.close(true);
			}
			expect(existsSync(`${snapshotPath}-wal`)).toBe(false);
			expect(existsSync(`${snapshotPath}-shm`)).toBe(false);
			if (process.platform === "darwin") {
				const lsof = Bun.spawnSync([
					"/usr/sbin/lsof",
					"-Fn",
					"--",
					snapshotPath,
				]);
				expect({
					exit_code: lsof.exitCode,
					stdout: lsof.stdout.toString(),
				}).toEqual({ exit_code: 1, stdout: "" });
			}
		} finally {
			if (checkpointReader) {
				try {
					checkpointReader.exec("ROLLBACK");
				} catch {}
				checkpointReader.close(true);
			}
			if (writerOpen) await closeSessionDb(writer);
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("uses the real Captain GraphGenerator/AppServer/storage path and finalizes the sidecar only after the product terminal exists", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-normalized-runtime-360-"));
		const opened = await openSessionDb({
			session_id: "session_normalized_runtime",
			project_root: root,
			state_dir: join(root, ".nimblings", "sessions"),
		});
		const db = opened.db;
			ensureCaptainActorConversation(db, {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				created_at: "2026-07-23T01:00:00.000Z",
			});
		const scenario = withCaptainToolCompletions(strictCaptainScenario({flowNotices:true}));
		const ledger = initializeReplayLedger({
			artifact_path: join(root, "replay-ledger.sqlite"),
			run_id: "run_normalized_product_fixture",
			scenario_input: scenario,
		});
		try {
			const adapter = createReplayModelProviderAdapter({
				mode: "strict",
				ledger,
				scenario_input: scenario,
				product_db: () => db,
			});
			const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
				sessionId: db.session.session_id,
				projectRoot: root,
				db,
				ids: createDeterministicIdSource("normalized-product-fixture"),
				model: { provider_id: adapter.id, model_id: "internal-replay" },
				graphGeneratorModel: {
					provider_id: adapter.id,
					model_id: "internal-replay",
				},
				modelAdapters: [adapter],
				modelCallPersistenceDecorator:
					createReplayPersistenceDecorator({
						ledger,
						product_db: () => db,
						authoring_waits: adapter.authoring_waits,
					}),
			});
			const drainFlow = async (flowRunId: string) => {
				for (let step = 0; step < 12; step += 1) {
					const row = db.sqlite
						.prepare("SELECT status FROM flow_runs WHERE flow_run_id = ?")
						.get(flowRunId) as { status: string } | undefined;
					if (
						row &&
						["succeeded", "failed", "cancelled", "interrupted"].includes(
							row.status,
						)
					) {
						return row.status;
					}
					if (!context.flowRuntimeService)
						throw new Error("Captain fixture lacks its Flow runtime.");
					await context.flowRuntimeService.kick({
						flowRunId: flowRunId,
						reason: "test_drain",
					});
				}
				throw new Error(`FlowRun ${flowRunId} did not become terminal.`);
			};
			const captainResult = await postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: "captain-prompt-01",
					payload: {
						message_text: "Build a no-provider normalized graph.",
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: "turn_normalized_captain",
						},
					},
				},
			);
			if (
				captainResult.body.status !== "completed" ||
				captainResult.body.result_ref?.kind !== "graph_preview"
			) {
				throw new Error(
					`Captain product fixture did not create a GraphPreview: ${JSON.stringify({ body: captainResult.body, ledger: ledger.readRowsForExport() })}`,
				);
			}
			const previewId = captainResult.body.result_ref.graph_preview_id;
			const preview = await readGraphPreview(context, previewId);
			if (preview.status !== "ok") throw new Error("Preview missing.");
			const confirm = await postGraphPreviewConfirmRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: "confirm-01",
					payload: {
						graph_id: preview.graph_id,
						preview_id: previewId,
						confirmed: true,
						preview_hash: preview.preview_hash,
						source: "captain_control_command",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: "turn_normalized_captain",
						},
					},
				},
			);
			if (
				confirm.body.status !== "completed" ||
				confirm.body.result_ref?.kind !== "graph_version"
			) {
				throw new Error("Confirmation did not create a GraphVersion.");
			}
			const firstRun = await postGraphVersionRunRoute(
				context,
				{
					sessionId: db.session.session_id,
					graphVersionId: confirm.body.result_ref.graph_version_id,
				},
				{
					client_command_id: "run-01",
					payload: {
						graph_id: preview.graph_id,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: "turn_run",
						},
					},
				},
			);
			if (
				firstRun.body.status !== "accepted" ||
				firstRun.body.target_ref?.kind !== "flow_run"
			) {
				throw new Error(
					`First Run did not create a FlowRun: ${JSON.stringify(firstRun.body)}`,
				);
			}
			const firstFlowRunId = firstRun.body.target_ref.flow_run_id;
			expect(await drainFlow(firstFlowRunId)).toBe("succeeded");
			await context.captainInteractionService?.waitForIdle?.();

			const sameVersionRerun = await postGraphVersionRunRoute(
				context,
				{
					sessionId: db.session.session_id,
					graphVersionId: confirm.body.result_ref.graph_version_id,
				},
				{
					client_command_id: "run-02-same-version",
					payload: {
						graph_id: preview.graph_id,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: "turn_run_2",
						},
					},
				},
			);
			if (
				sameVersionRerun.body.status !== "accepted" ||
				sameVersionRerun.body.target_ref?.kind !== "flow_run"
			) {
				throw new Error("Same-GraphVersion rerun did not create a FlowRun.");
			}
			const secondFlowRunId = sameVersionRerun.body.target_ref.flow_run_id;
			expect(secondFlowRunId).not.toBe(firstFlowRunId);
			expect(await drainFlow(secondFlowRunId)).toBe("succeeded");
			await context.captainInteractionService?.waitForIdle?.();

			const secondCaptainResult = await postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: "captain-prompt-02",
					payload: {
						message_text: "Build the next normalized GraphVersion.",
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: "turn_normalized_captain_2",
						},
					},
				},
			);
			if (
				secondCaptainResult.body.status !== "completed" ||
				secondCaptainResult.body.result_ref?.kind !== "graph_preview"
			) {
				throw new Error("Second Captain turn did not create a GraphPreview.");
			}
			const secondPreview = await readGraphPreview(
				context,
				secondCaptainResult.body.result_ref.graph_preview_id,
			);
			if (secondPreview.status !== "ok")
				throw new Error("Second Preview missing.");
			const secondConfirm = await postGraphPreviewConfirmRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: "confirm-02",
					payload: {
						graph_id: secondPreview.graph_id,
						preview_id: secondPreview.graph_preview_id,
						confirmed: true,
						preview_hash: secondPreview.preview_hash,
						source: "captain_control_command",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: "turn_normalized_captain_2",
						},
					},
				},
			);
			if (
				secondConfirm.body.status !== "completed" ||
				secondConfirm.body.result_ref?.kind !== "graph_version"
			) {
				throw new Error(
					`Second confirmation did not create a GraphVersion: ${JSON.stringify(secondConfirm.body)}`,
				);
			}
			expect(secondConfirm.body.result_ref.graph_version_id).not.toBe(
				confirm.body.result_ref.graph_version_id,
			);
			const differentVersionRerun = await postGraphVersionRunRoute(
				context,
				{
					sessionId: db.session.session_id,
					graphVersionId: secondConfirm.body.result_ref.graph_version_id,
				},
				{
					client_command_id: "run-03-different-version",
					payload: {
						graph_id: secondPreview.graph_id,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: "turn_run_3",
						},
					},
				},
			);
			if (
				differentVersionRerun.body.status !== "accepted" ||
				differentVersionRerun.body.target_ref?.kind !== "flow_run"
			) {
				throw new Error(
					"Different-GraphVersion rerun did not create a FlowRun.",
				);
			}
			const thirdFlowRunId = differentVersionRerun.body.target_ref.flow_run_id;
			expect(await drainFlow(thirdFlowRunId)).toBe("succeeded");
			await context.captainInteractionService?.waitForIdle?.();
			expect(
				new Set([firstFlowRunId, secondFlowRunId, thirdFlowRunId]).size,
			).toBe(3);
			expect(
				(
					db.sqlite
						.prepare("SELECT COUNT(*) AS count FROM flow_runs")
						.get() as { count: number }
				).count,
			).toBe(3);

			const ledgerRows = ledger.readRowsForExport();
			expect(ledgerRows.responses).toHaveLength(7);
			expect(
				ledgerRows.responses.every((row) => row.state === "completed"),
			).toBe(true);
			expect(ledgerRows.routes).toHaveLength(7);
			expect(
				ledgerRows.routes.every(
					(row) =>
						row.route_status === "matched" &&
						row.terminal_status === "completed" &&
						typeof row.product_terminal_event_seq === "number",
				),
			).toBe(true);
			const causal = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: db,
			});
			expect(causal.links).toContainEqual(
				expect.objectContaining({
					link_kind: "captain_to_graph",
					status: "verified",
				}),
			);
			expect(
				causal.links.filter((link) => link.link_kind === "captain_to_graph"),
			).toHaveLength(2);

			const runCommands = db.sqlite
				.prepare(
					"SELECT * FROM commands WHERE command_type = 'graph.run' ORDER BY created_at, command_id",
				)
				.all() as Array<Record<string, unknown>>;
			expect(runCommands).toHaveLength(3);
		} finally {
			ledger.close();
			await closeSessionDb(db);
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("REPLAY-002 normalized runtime composition", () => {
	it("drives headless actions only through AppServer request boundaries in source order", async () => {
		const scenario = designSeedScenario();
		const calls: Array<{ method: string; path: string; body?: unknown }> = [];
		const actionMilestones: string[] = [];
		const result = await executeScenarioActions({
			scenario_input: scenario,
			resolve_graph_binding: rejectUnexpectedGraphBinding,
			request: async (request) => {
				calls.push(request);
				actionMilestones.push(`response:${request.path}`);
				if (request.path === "/sessions") {
					return {
						status: "completed",
						result_ref: { kind: "session", session_id: "session_command_1" },
					};
				}
				return {
					status: "completed",
					result_ref: { kind: "message", message_id: "message_1" },
				};
			},
			on_action_commanded(action) {
				actionMilestones.push(`commanded:${action.action_id}`);
			},
			on_action_executed(actionId) {
				actionMilestones.push(`executed:${actionId}`);
			},
		});
		expect(calls.map(({ method, path }) => ({ method, path }))).toEqual([
			{ method: "POST", path: "/sessions" },
			{ method: "POST", path: "/sessions/session_command_1/captain-turns" },
		]);
		expect(result).toMatchObject({
			status: "completed",
			executed_action_ids: ["session-create-01", "captain-prompt-01"],
		});
		expect(actionMilestones).toEqual([
			"response:/sessions",
			"commanded:session-create-01",
			"executed:session-create-01",
			"response:/sessions/session_command_1/captain-turns",
			"commanded:captain-prompt-01",
			"executed:captain-prompt-01",
		]);
	});

	it("confirms and runs a GraphPreview with the real preview creator authority used by WebUI", async () => {
		const scenario = graphActionScenario();
		const calls: Array<{ method: string; path: string; body?: unknown }> = [];
		await executeScenarioActions({
			scenario_input: scenario,
			resolve_graph_binding: graphBindingResolver("graph_authority"),
			request: async (request) => {
				calls.push(request);
				if (request.path === "/sessions")
					return {
						status: "completed",
						result_ref: {
							kind: "session",
							session_id: "session_graph_authority",
						},
					};
				if (request.path.endsWith("/captain-turns"))
					return {
						status: "completed",
						result_ref: {
							kind: "graph_preview",
							graph_id: "graph_authority",
							graph_preview_id: "preview_graph_authority",
						},
					};
				if (
					request.method === "GET" &&
					request.path.endsWith("/preview_graph_authority")
				) {
					return {
						status: "ok",
						session_id: "session_graph_authority",
						graph_id: "graph_authority",
						graph_preview_id: "preview_graph_authority",
						preview_hash: "preview_hash_graph_authority",
						created_by_actor_id: "actor_captain",
						created_by_conversation_id: "conversation_captain",
						created_by_turn_id: "turn_captain-prompt-01",
					};
				}
				if (request.path.endsWith("/graph-previews/confirm"))
					return {
						status: "completed",
						result_ref: {
							kind: "graph_version",
							graph_version_id: "graph_version_authority",
						},
					};
				if (
					request.path.endsWith("/graph-versions/graph_version_authority/runs")
				)
					return {
						status: "accepted",
						target_ref: { kind: "flow_run", flow_run_id: "flow_run_authority" },
					};
				throw new Error(`Unexpected request ${request.method} ${request.path}`);
			},
		});
		const confirm = calls.find((call) =>
			call.path.endsWith("/graph-previews/confirm"),
		);
		const run = calls.find((call) =>
			call.path.endsWith("/graph-versions/graph_version_authority/runs"),
		);
		for (const call of [confirm, run]) {
			expect((call?.body as { payload: { requested_by: unknown } }).payload.requested_by).toEqual({
				actor_id: "actor_captain", conversation_id: "conversation_captain",
			});
		}
	});

	it.each([
		"pending-default", "pending-teammate", "missing-input", "ambiguous-input",
		"stale-only", "missing-pending-summary", "wrong-flow-session", "wrong-graph", "wrong-flow",
		"wrong-node", "ambiguous-node", "missing-runtime-turn", "wrong-conversation-session",
		"wrong-conversation", "wrong-conversation-owner", "missing-current-turn", "ambiguous-turn",
		"wrong-turn-node", "wrong-turn-conversation", "wrong-turn-actor",
		"queue", "continue", "guide", "interrupt", "guide-missing-turn",
	] as const)("resolves Input/queue action DTOs: %s", async (variant) => {
		const source = inputAnswerActionScenario();
		const mode = variant === "queue" || variant === "continue" || variant === "guide" || variant === "interrupt"
			? variant : variant === "guide-missing-turn" ? "guide" : undefined;
		const scenario = mode ? parseScenarioInputDocuments(
			JSON.stringify({ ...source.scenario, actions: source.scenario.actions.map((action) =>
				action.kind === "input.answer" ? {
					...action, kind: "conversation.message.submit", payload: { mode },
					wait_for: { kind: "command.result", status: "accepted" },
					target: { ref: { type: "conversation", scope: "for_actor", actor: {
						type: "actor", scope: "for_node", node: {
							type: "graph_node", scope: "named", graph_binding_id: source.scenario.graph_bindings[0]!.binding_id,
							name: "coordinator_1",
						},
					} } },
				} : action,
			) }), source.conversation.map((entry) => JSON.stringify(entry)).join("\n"),
		) : source;
		const { flowPage, conversationPage } = inputActionDtoPages(variant === "pending-teammate" || variant === "queue");
		const node = flowPage.nodes[0]!;
		const turn = conversationPage.recent_turns[1]!;
		switch (variant) {
			case "missing-input": turn.dependencies = []; break;
			case "ambiguous-input": turn.dependencies.push({
				kind: "input_request", input_request_id: "input_second", tool_invocation_id: "tool_second", status: "pending",
			}); break;
			case "stale-only": turn.dependencies = turn.dependencies.map((dependency) =>
				dependency.kind === "input_request" ? { ...dependency, status: "answered" } : dependency,
			); break;
			case "missing-pending-summary": conversationPage.pending_input_requests.pop(); break;
			case "wrong-flow-session": flowPage.session_id = "session_other"; break;
			case "wrong-graph": flowPage.graph_id = "graph_other"; break;
			case "wrong-flow": flowPage.flow_run_id = "flow_other"; break;
			case "wrong-node": node.graph_node_id = "other"; break;
			case "ambiguous-node": flowPage.nodes.push({ ...node, node_run_id: "node_other" }); break;
			case "missing-runtime-turn":
			case "guide-missing-turn": delete node.ai_node_runtime!.turn_id; break;
			case "wrong-conversation-session": conversationPage.session_id = "session_other"; break;
			case "wrong-conversation": conversationPage.conversation_id = "conversation_other"; break;
			case "wrong-conversation-owner": conversationPage.conversation.owner = {
				kind: "actor", actor_id: "actor_other", actor_kind: "teammate", lifecycle: "active",
			}; break;
			case "missing-current-turn": conversationPage.recent_turns.pop(); break;
			case "ambiguous-turn": conversationPage.recent_turns.push({ ...turn }); break;
			case "wrong-turn-node": turn.node_run_id = "node_other"; break;
			case "wrong-turn-conversation": turn.conversation_id = "conversation_other"; break;
			case "wrong-turn-actor": turn.actor = {
				kind: "actor", actor_id: "actor_other", actor_kind: "teammate", lifecycle: "active",
			}; break;
		}
		const calls: Array<{ method: string; path: string; body?: unknown }> = [];
		const execution = executeScenarioActions({
			scenario_input: scenario,
			resolve_graph_binding:
				graphBindingResolver("graph_input_answer"),
			request: async (request) => {
				calls.push(request);
				if (request.path === "/sessions") {
					return {
						status: "completed",
						result_ref: {
							kind: "session",
							session_id: "session_input_answer",
						},
					};
				}
				if (request.path.endsWith("/captain-turns")) {
					return {
						status: "completed",
						result_ref: {
							kind: "graph_preview",
							graph_id: "graph_input_answer",
							graph_preview_id: "preview_input_answer",
						},
					};
				}
				if (
					request.method === "GET" &&
					request.path.endsWith("/preview_input_answer")
				) {
					return {
						status: "ok",
						session_id: "session_input_answer",
						graph_id: "graph_input_answer",
						graph_preview_id: "preview_input_answer",
						preview_hash: "preview_hash_input_answer",
						created_by_actor_id: "actor_captain",
						created_by_conversation_id: "conversation_captain",
						created_by_turn_id: "turn_captain-prompt-01",
					};
				}
				if (request.path.endsWith("/graph-previews/confirm")) {
					return {
						status: "completed",
						result_ref: {
							kind: "graph_version",
							graph_version_id: "graph_version_input_answer",
						},
					};
				}
				if (
					request.path.endsWith(
						"/graph-versions/graph_version_input_answer/runs",
					)
				) {
					return {
						status: "accepted",
						target_ref: {
							kind: "flow_run",
							flow_run_id: "flow_run_input_answer",
						},
					};
				}
				if (
					request.method === "GET" &&
					request.path.endsWith("/flow-runs/flow_run_input_answer")
				) {
					return flowPage;
				}
				if (request.method === "GET" && request.path ===
					"/sessions/session_input_answer/conversations/conversation_input_answer?node_run_id=node_input_answer&graph_node_id=coordinator_1") {
					return conversationPage;
				}
				if (request.path.endsWith("/ai-nodes/node_input_answer/messages") ||
					request.path.endsWith("/ai-nodes/node_input_answer/continue")) {
					return { status: "accepted" };
				}
				if (
					request.path.endsWith(
						"/input-requests/input_request_product_written/answer",
					)
				) {
					return {
						status: "completed",
						result_ref: {
							kind: "input_request",
							input_request_id: "input_request_product_written",
						},
					};
				}
				throw new Error(`Unexpected request ${request.method} ${request.path}`);
			},
		});
		if (mode === "guide" || mode === "interrupt") {
			await expect(execution).rejects.toMatchObject({
				code: "APP_SERVER_ACTION_FAILED",
				message: expect.stringContaining("was removed"),
			});
			expect(calls.filter((call) => call.method === "POST" && call.path.includes("/ai-nodes/"))).toEqual([]);
			return;
		}
		const shouldSucceed = variant.startsWith("pending-") || variant === mode;
		if (!shouldSucceed) {
			await expect(execution).rejects.toMatchObject({ code: "ACTION_REFERENCE_UNRESOLVED" });
			expect(calls.filter((call) => call.method === "POST" &&
				(call.path.includes("/input-requests/") || call.path.includes("/ai-nodes/")),
			)).toEqual([]);
			return;
		}
		await execution;
		if (mode) {
			const suffix = mode === "continue" ? "continue" : "messages";
			const message = calls.find((call) => call.path.endsWith(`/ai-nodes/node_input_answer/${suffix}`));
			if (!message) throw new Error("AINode message command was not submitted.");
			expect(message.method).toBe("POST");
			expect((message.body as { payload: unknown }).payload).toEqual({
				...(mode === "continue" ? { handoff_text: "Use the product-selected direction." } : { input_content: { parts: [{ type: "text", text: "Use the product-selected direction." }] } }),
				requested_by: mode === "continue" ? { actor_id: "actor_captain" } : { actor_id: "actor_input_answer", conversation_id: "conversation_input_answer" },
			});
			expect(calls.some((call) => call.path.includes("/conversations/"))).toBe(false);
			return;
		}
		expect(calls.filter((call) => call.path.includes("/conversations/"))).toHaveLength(1);

		const answer = calls.find((call) =>
			call.path.endsWith(
				"/input-requests/input_request_product_written/answer",
			),
		);
		expect(answer).toMatchObject({
			method: "POST",
			path: "/sessions/session_input_answer/input-requests/input_request_product_written/answer",
			body: {
				client_command_id: "normalized_coordinator-input-answer-01",
				payload: {
					answer: "Use the product-selected direction.",
					requested_by: { actor_id: "actor_captain" },
				},
			},
		});
		expect(JSON.stringify(answer?.body)).not.toContain("conversation_id");
		expect(JSON.stringify(answer?.body)).not.toContain("turn_id");
	});
});

function inputActionDtoPages(teammate: boolean) {
	const owner: ConversationOwnerDTO = teammate
		? { kind: "actor", actor_id: "actor_input_answer", actor_kind: "teammate", lifecycle: "active" }
		: { kind: "default_ai_node", discriminator: "actor_default_ai_node" };
	const flowPage: Pick<FlowRunPageDTO, "status" | "kind" | "session_id" | "graph_id" | "flow_run_id" | "nodes"> = {
		status: "ok", kind: "flow_run", session_id: "session_input_answer",
		graph_id: "graph_input_answer", flow_run_id: "flow_run_input_answer",
		nodes: [{
			graph_node_id: "coordinator_1", node_run_id: "node_input_answer", attempt: 1,
			status: "running", execution_state: "ran", has_error: false,
			created_at: "2026-09-12T00:00:00Z", pending_ai_node_user_message_count: 0,
			ai_node_runtime: {
				...(teammate ? { actor_id: "actor_input_answer" } : {}),
				conversation_id: "conversation_input_answer", turn_id: "turn_input_answer",
			},
		}],
	};
	const conversationRef = { kind: "conversation" as const, session_id: flowPage.session_id, conversation_id: "conversation_input_answer" };
	const conversationPage: Pick<ConversationPageDTO, "status" | "kind" | "session_id" | "conversation_id" | "conversation" | "recent_turns" | "pending_input_requests"> = {
		status: "ok", ...conversationRef,
		conversation: {
			conversation_id: conversationRef.conversation_id, owner, title: "Input", status: "open",
			created_at: "2026-09-12T00:00:00Z", target_ref: conversationRef,
		},
		recent_turns: ["stale", "input_answer"].map((suffix, index) => ({
			turn_id: `turn_${suffix}`, conversation_id: conversationRef.conversation_id,
			node_run_id: "node_input_answer", turn_ordinal: index + 1, status: "waiting_input", actor: owner,
			input_item_id: `item_${suffix}`, retry_captain_turn_id: `turn_${suffix}`, retry_ordinal: 0,
			ready_event_seq: index + 1, items: [], created_at: "2026-09-12T00:00:00Z",
			target_ref: { ...conversationRef, kind: "conversation_turn", turn_id: `turn_${suffix}` },
			dependencies: [{
				kind: "input_request", input_request_id: index === 0 ? "input_stale" : "input_request_product_written",
				tool_invocation_id: `tool_${suffix}`, status: "pending",
			}],
		})),
		pending_input_requests: ["input_stale", "input_request_product_written"].map((id) => ({
			input_request_id: id, source_kind: "conversation", status: "pending", has_prompt: true,
			has_answer: false, created_at: "2026-09-12T00:00:00Z",
		})),
	};
	return { flowPage, conversationPage };
}

function withCaptainToolCompletions(
	input: LoadedScenarioInput,
): LoadedScenarioInput {
	const conversation = [...input.conversation];
	const insertions = conversation
		.map((entry, index) => ({ entry, index }))
		.filter(
			({ entry }) =>
				entry.kind === "model_response" &&
				entry.channel_id === "captain" &&
				entry.tool_calls.some((call) => call.tool_id === "tool:graph.create") &&
				!conversation.some(
					(candidate) =>
						candidate.kind === "model_response" &&
						candidate.channel_id === "captain" &&
						candidate.turn_ordinal === entry.turn_ordinal &&
						candidate.call_ordinal === entry.call_ordinal + 1,
				),
		)
		.reverse();
	for (const { entry, index } of insertions) {
		if (entry.kind !== "model_response") continue;
		conversation.splice(index + 1, 0, {
			entry_id: `response-captain-${entry.turn_ordinal}-graph-tool-complete`,
			channel_id: "captain",
			turn_ordinal: entry.turn_ordinal,
			call_ordinal: entry.call_ordinal + 1,
			kind: "model_response",
			role: "assistant",
			content: "The requested Graph is ready.",
			tool_calls: [],
		});
	}
	return parseScenarioInputDocuments(
		JSON.stringify(input.scenario),
		conversation.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function captainToolFollowupMissingScenario(): LoadedScenarioInput {
	const source = strictCaptainScenario();
	return parseScenarioInputDocuments(
		JSON.stringify({
			...source.scenario,
			input_state: "authoring",
			graph_bindings: source.scenario.graph_bindings.slice(0, 1),
			actions: source.scenario.actions.slice(0, 2),
		}),
		source.conversation
			.filter(
				(entry) =>
					entry.turn_ordinal === 1 &&
					(entry.kind === "message" || entry.call_ordinal === 1),
			)
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

describe("Flow-terminal Captain authoring export", () => {
	it("exports a late authenticated Captain notification after the Flow becomes terminal", async () => {
		const original = withCaptainToolCompletions(strictCaptainScenario());
		const scenario = parseScenarioInputDocuments(JSON.stringify({
			...original.scenario, input_state: "authoring",
			graph_bindings: original.scenario.graph_bindings.slice(0, 1),
			actions: [...original.scenario.actions.slice(0, 2), {
				action_id: "notice-confirm", kind: "graph.preview.confirm",
				target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } },
				payload: {}, wait_for: { kind: "none" }, timeout_ms: testTime(5_000),
			}, {
				action_id: "notice-run", kind: "graph.run.start",
				target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } },
				payload: {}, wait_for: { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-primary" }, status: "succeeded" }, timeout_ms: testTime(5_000),
			}],
		}), original.conversation.filter(entry => entry.turn_ordinal === 1).map(entry => JSON.stringify(entry)).join("\n"));
		const fixture = await attemptFixture("late-flow-notice-export", scenario.scenario.scenario_id);
		let recordStarted = false;
		let recordFinished = false;
		try {
			const result = await executeReplayAttempt({
				mode: "authoring", run_id: fixture.runId, scenario_input: scenario,
				artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
				test_hooks: { async before_authoring_wait_record() {
					recordStarted = true;
					await new Promise(resolve => setTimeout(resolve, 80));
					recordFinished = true;
				}, before_product_close() { expect({ recordStarted, recordFinished }).toEqual({ recordStarted: true, recordFinished: true }); } },
			});
			expect(result).toMatchObject({ status: "authoring_waiting_response", waiting: { coordinate: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 } } });
			expect(JSON.parse(readFileSync(join(fixture.artifacts, "authoring-waiting-response.json"), "utf8"))).toMatchObject({ coordinate: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 } });
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("explicit Captain trigger-source compatibility", () => {
	it.each(["roundtrip", "roundtrip_future_graph", "roundtrip_browser", "roundtrip_browser_dispatch", "roundtrip_browser_captain_queue", "unknown_source", "wrong_run", "strict_missing"] as const)("requires an authored Flow notification reply/%s without stealing later user responses", async check => {
		const original = withCaptainToolCompletions(strictCaptainScenario());
		const scenario = parseScenarioInputDocuments(JSON.stringify({
			...original.scenario, input_state: "authoring",
			actions: [...original.scenario.actions.slice(0, 2), {
				action_id: "source-confirm", kind: "graph.preview.confirm",
				target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } },
				payload: {}, wait_for: { kind: "none" }, timeout_ms: testTime(5_000),
			}, {
				action_id: "source-run", kind: "graph.run.start",
				target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } },
				payload: {}, wait_for: { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-primary" }, status: "succeeded" }, timeout_ms: testTime(5_000),
			}, original.scenario.actions[2]],
		}), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		const policyFor = (source: LoadedScenarioInput) => ({
			schema_version: 1, input_sha256: triggerSourceInputDigest(source),
			captain_user_turns: [1, 2].map(n => ({ source_action_id: `captain-prompt-0${n}`, message_entry_id: `message-captain-${n}`, conversation_channel: "captain", turn_kind: "user" })),
			inserted_turns: [{ source: "flow_terminal", graph_binding_id: "graph-primary", run_ordinal: 1, conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 3 }],
		});
		let exportedNotice: ReturnType<typeof readAuthoringModelRequest> | undefined;
		for (const mode of (check.startsWith("roundtrip") ? ["authoring", "strict"] : ["strict"]) as ("authoring" | "strict")[]) {
			// Author only the executed prefix; unexecuted future responses remain frozen
			// in the original and are restored for the complete strict run below.
			const authoringPrefix = parseScenarioInputDocuments(JSON.stringify({
				...scenario.scenario, graph_bindings: scenario.scenario.graph_bindings.slice(0, 1), actions: scenario.scenario.actions.slice(0, -1),
			}), scenario.conversation.filter(entry => entry.turn_ordinal === 1).map(entry => JSON.stringify(entry)).join("\n"));
			if (mode === "strict" && check.startsWith("roundtrip")) expect(exportedNotice?.provenance?.turn_id).toBeTruthy();
			let untrackedSource = mode === "authoring" ? authoringPrefix : parseScenarioInputDocuments(JSON.stringify({ ...scenario.scenario, input_state: "strict_ready" }), [
				...scenario.conversation,
				...(check.startsWith("roundtrip") ? [{ entry_id: "response-native-flow-notice", channel_id: "captain", turn_ordinal: 3, call_ordinal: 1, kind: "model_response", role: "assistant", content: "The actual Flow terminal notification was received.", tool_calls: [] }] : []),
			].map(entry => JSON.stringify(entry)).join("\n"));
			if (check === "roundtrip_browser_captain_queue") {
				untrackedSource = parseScenarioInputDocuments(JSON.stringify({ ...untrackedSource.scenario, actions: untrackedSource.scenario.actions.map(action => action.action_id === "captain-prompt-02" ? {
					...action, kind: "conversation.message.submit", target: { ref: { type: "conversation", scope: "for_channel", channel_id: "captain" } }, payload: { ...action.payload, mode: "queue" },
				} : action) }), untrackedSource.conversation.map(entry => JSON.stringify(entry)).join("\n"));
			}
			const source = check === "roundtrip" ? parseScenarioInputDocuments(
				JSON.stringify({ ...untrackedSource.scenario, description: "Native fixture authored responses. [response-provenance:src/test/scenario-provenance/example-3-parallel-audit.json]" }),
				untrackedSource.conversation.map(entry => JSON.stringify(entry)).join("\n"), "registered",
				() => ({ schema_version: 1, scenario_id: untrackedSource.scenario.scenario_id,
					responses: untrackedSource.conversation.filter(entry => entry.kind === "model_response").map(entry => ({
						entry_id: entry.entry_id, sha256: responseEntrySha256(entry), classification: "authored",
						reason: "Authored test fixture response for the actual request; notice authored after exporting its request.",
					})),
				}),
			) : untrackedSource;
			const fixture = await attemptFixture(`source-authored-${check}-${mode}`, source.scenario.scenario_id);
			try {
				const policy = policyFor(source);
				if (check === "unknown_source") policy.inserted_turns = [];
				if (check === "wrong_run") policy.inserted_turns[0]!.run_ordinal = 2;
				if (check === "roundtrip_future_graph" && mode === "strict") policy.inserted_turns.push({ ...policy.inserted_turns[0]!, graph_binding_id: source.scenario.graph_bindings[1]!.binding_id, turn_ordinal: 4 });
				policy.captain_user_turns = policy.captain_user_turns.filter(rule => source.scenario.actions.some(action => action.action_id === rule.source_action_id));
				await withTriggerSourceCompatibility(source, policy, async scope => {
					const result = await executeReplayAttempt({
						mode, run_id: fixture.runId, scenario_input: source,
						artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
						test_hooks: { async execute_action_command(command) {
							if (!check.startsWith("roundtrip_browser") || !["captain.prompt.submit", "conversation.message.submit"].includes(command.action.kind)) return command.execute(command.request);
							const originalBody = command.request.body as { payload: { input_content: unknown } };
							const actual = { ...command.request, body: { ...originalBody, client_command_id: "web-" + command.action.action_id } };
							// The shared dispatch must bind the real identity without a Gallery-only wrapper.
							if (check === "roundtrip_browser") createTriggerSourceCommandObserver(source)(command.action.action_id, (actual.body as { client_command_id: string }).client_command_id);
							command.observe_dispatch?.(actual);
							return command.execute(actual);
						}, async before_action_boundary(action, state) {
							if (action.action_id === "captain-prompt-02") await waitForCondition(() => scope.audit.length > 0, testTime(5_000));
						} },
					});
					const missing = mode === "authoring";
					if (!check.startsWith("roundtrip")) {
						expect(result.status).toBe("failed");
						const routes = JSON.parse(readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8")).routes as { route_status: string; response_entry_id: string }[];
						expect(routes.filter(route => route.route_status === "matched").map(route => route.response_entry_id)).toEqual(original.model_responses.slice(0, 2).map(response => response.entry_id));
						if (check === "unknown_source" || check === "wrong_run") expect(scope.audit.some(entry => entry.handling === "rejected")).toBe(true);
						return;
					}
					if (result.status === "failed") console.info("Captain trigger roundtrip failure", { code: result.failure_code, audit: scope.audit, links: result.causal_report.links.filter(link => link.status === "failed") });
					expect(result.status).toBe(missing ? "authoring_waiting_response" : "completed");
					expect(scope.audit.length).toBeGreaterThan(0);
					if (missing) {
						const waiting = JSON.parse(readFileSync(join(fixture.artifacts, "authoring-waiting-response.json"), "utf8"));
						expect(waiting).toMatchObject({ coordinate: { channel_id: "captain", turn_ordinal: 3, call_ordinal: 1 }, trigger_source: { kind: "flow_terminal", run_ordinal: 1 } });
						const notice = scope.audit.find(entry => entry.handling === "requires_real_response")!;
						expect(waiting.trigger_source.flow_run_id).toBe(notice.flow_run_id);
						exportedNotice = readAuthoringModelRequest(fixture.artifacts, waiting);
						expect(exportedNotice.provenance?.turn_id).toBe(notice.turn_id);
						expect(JSON.stringify(exportedNotice.input)).toContain("succeeded");
					}
					const routes = JSON.parse(readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8")).routes as { route_status: string; response_entry_id: string }[];
					const matched = routes.filter(route => route.route_status === "matched").map(route => route.response_entry_id);
					if (check === "roundtrip") {
						const consumption = JSON.parse(readFileSync(join(fixture.artifacts, "recording-consumption.json"), "utf8"));
						expect(consumption.response_provenance.counts).toEqual({ total: source.model_responses.length, migrated: 0, modified: 0, authored: source.model_responses.length });
						if (mode === "strict") expect(consumption.response_provenance.authored_responses).toContainEqual(expect.objectContaining({ entry_id: "response-native-flow-notice", consumption_state: "completed" }));
					}
					expect(matched.filter(id => id !== "response-native-flow-notice")).toEqual(original.model_responses.slice(0, missing ? 2 : 4).map(response => response.entry_id));
					const snapshot = new Database(join(fixture.artifacts, "product-db", "session_normalized_session-create-01.sqlite"), { readonly: true });
					try {
						for (const audit of scope.audit) {
							const turn = snapshot.query("SELECT status,turn_ordinal FROM turns WHERE turn_id=?").get(audit.turn_id as string) as { status: string; turn_ordinal: number };
							if (mode === "strict") { expect(turn.status).toBe("completed"); expect(turn.turn_ordinal).toBe(2); }
						}
						if (mode === "strict") {
							const db = createSessionDbHandle(snapshot as unknown as SessionDbHandle["sqlite"], { session_id: "session_normalized_session-create-01", project_root: fixture.scope.ownedPaths.workspace, db_path: join(fixture.artifacts, "product-db", "session_normalized_session-create-01.sqlite") });
							expect(resolveScenarioChannelTurn(db, source, "captain", 3).turn_id).toBe(scope.audit.find(entry => entry.handling === "requires_real_response")!.turn_id);
						}
					} finally { snapshot.close(); }
				});
			} finally {
				await fixture.binding.stop_observation();
				await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
				rmSync(fixture.root, { recursive: true, force: true });
			}
		}
	});
});

// Use admitted product commands, not forged database rows, to check the source projection.
describe("browser plain-text trigger authentication", () => {
  it.each(["changed text", "additional part"] as const)("rejects %s even with the correctly observed command ID", async mismatch => {
    const source = withCaptainToolCompletions(strictCaptainScenario());
    const policy = {
      schema_version: 1, input_sha256: triggerSourceInputDigest(source),
      captain_user_turns: [1,2].map(n=>({source_action_id:`captain-prompt-0${n}`,message_entry_id:`message-captain-${n}`,conversation_channel:"captain",turn_kind:"user"})),
      inserted_turns: [],
    };
    const fixture = await attemptFixture(`browser-trigger-${mismatch.replaceAll(" ","-")}`, source.scenario.scenario_id);
    try {
      await withTriggerSourceCompatibility(source, policy, async () => {
        const observe = createTriggerSourceCommandObserver(source);
        const delivered: string[] = [];
        const result = await executeReplayAttempt({
          mode:"strict",run_id:fixture.runId,scenario_input:source,artifact_directory:fixture.artifacts,authority:fixture.authority,binding:fixture.binding,
          test_hooks:{before_replay_response_delivery: call => { delivered.push(call.model_call_id); }, async execute_action_command(command){
            if(command.action.kind!=="captain.prompt.submit") return command.execute(command.request);
            const body=command.request.body as {payload:{input_content:{parts:{type:"text";text:string}[]}}};
            const parts=structuredClone(body.payload.input_content.parts);
            if(mismatch==="changed text")parts[0]!.text+=" changed";
            if(mismatch==="additional part")parts.push({type:"text",text:"unexpected additional text"});
            const actual={...command.request,body:{...body,client_command_id:"web-wrong-content",payload:{...body.payload,input_content:{parts}}}};
            observe(command.action.action_id,actual.body.client_command_id);
            command.observe_dispatch?.(actual);
            return command.execute(actual);
          }},
        });
        expect(result).toMatchObject({status:"failed",failure_code:"APP_SERVER_ACTION_FAILED"});
        expect(delivered).toEqual([]);
      });
    } finally {
      await fixture.binding.stop_observation();
      await fixture.scope.finalize("failed",claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
      rmSync(fixture.root,{recursive:true,force:true});
    }
  });
});
