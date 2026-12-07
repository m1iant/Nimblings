import { questionnaireArgs } from "../../../support/fixtures/questionnaire.support";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertJsonSafe, type EffectiveAbilityPolicy } from "../../../../core";
import {
	answerInputRequest,
	createAINodeExecutionServices,
	createExecutionServices,
	createRuntimeToolInvocationService,
	resumeFlowRun,
} from "../../../../execution";
import { markModelRequestForRecordingNormalization } from "../../../../modelContext/recordingNormalization";
import type { ModelRequest, ModelToolCall } from "../../../../model";
import {
	prepareSessionRuntimeStartup,
	beginSessionRuntimeClose,
	completeSessionRuntimeClose,
	recoverSessionStartup,
	startNodeRun,
	startTurn,
} from "../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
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
import {
	openTempSessionDb,
	reopenTempSessionDb,
} from "../../../support/storage/tempSessionDbHooks";
import {
	authoringWaitingIsSoleIncompleteness,
	type RecoveryReopenEvidence,
	captureRecoveryReopenEvidence,
	validateReplayCausality,
} from "../../../tooling/replay/engine/causalValidator";
import {
	claimAlreadyCompletedCall,
	identityToolHandler,
	modelToolCounts,
	persistTerminal,
	persistRejectedSpawnStartingCall,
	persistStartingCall,
	persistToolFollowupCall,
	requireGraphProvenance,
	scenarioWithCompletedAndMissingSibling,
	scenarioWithPartialAgentCausalResponse,
	scenarioWithReferencedActorMissingResponse,
	withFixture,
	withRejectedSpawnResponse,
} from "../../../support/replay/engine/causalValidatorHarness.support";
import {
	graphSourceText,
	persistCaptainGraphCreateVersionFixture,
	productionChildSequence,
	productionSpawnIds,
} from "../../../support/replay/engine/modelCallChannelResolverProductionFixture";
import { initializeReplayLedger, openReplayLedger, type ReplayLedger } from "../../../tooling/replay/engine/replayLedger";
import {
	ReplayAuthoringWaitingError,
	createReplayModelProviderAdapter,
	createReplayPersistenceDecorator,
} from "../../../tooling/replay/engine/replayModelProvider";
import {
	attestReplayResourceRuntimeQuiescence,
	claimReplayResourceRuntimeQuiescenceAttestation,
	createReplayResourceRuntimeBinding,
} from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { createReplayResourceScope } from "../../../tooling/replay/engine/replayResourceScope";
import {
	createAuthoringWaitingResponse,
	parseScenarioInputDocuments,
} from "../../../tooling/replay/engine/scenarioInput";

describe("REPLAY-002 behavioral causal validator", () => {
	it.each(["same process", "persisted Input reopen", "two persisted Input reopens", "answer while paused then Continue", "answer during reopen"] as const)("verifies the product-written answered input continuation: %s", async (reopenMode) => {
		const root = mkdtempSync(
			join(tmpdir(), "nimblings-causal-input-continuation-732-"),
		);
		let db = await openTempSessionDb();
		const graphVersionId = "graph_version_input_continuation_732";
		const graphNodeId = "input_continuation_732";
		const channelId = "graph-input-continuation-732";
		const graphBindingId = "graph-binding-input-continuation-732";
		const prompt = "Which Gallery direction should the team implement?";
		const answerLabel = "Gallery direction";
		const answerText = "A — Nocturne Systems.";
		const graph = createGraphFixtureBuilder()
			.start("start_1")
			.aiNode(graphNodeId, {
				label: "Gallery coordinator",
				initial_prompt: "Request one exact Gallery direction.",
				context_mode: "fresh",
			})
			.end("end_1")
			.edge("edge_start_input", "start_1", graphNodeId)
			.edge("edge_input_end", graphNodeId, "end_1")
			.build();
		const graphRevision = {
			name: "Input continuation Graph",
			execution_profile: {
				rerun: "safe" as const,
				recovery: "resume" as const,
				reason: "Exercise exact answered-input continuation.",
			},
			draft_graph: graph,
		};
		const captainGraphToolCall: ModelToolCall = {
			tool_call_id: "call-captain-graph-create-input-continuation-732",
			tool_id: "tool:graph.create",
			arguments_json: assertJsonSafe({ source: graphSourceText(graphRevision) }),
		};
		const captainGraph = await persistCaptainGraphCreateVersionFixture(
			db,
			{
				graphVersionId,
				captainGraphToolCall,
				messageText: "Build the Gallery through one explicit direction choice.",
			},
		);
		const scenario = parseScenarioInputDocuments(
			JSON.stringify({
				scenario_id: "example-3-parallel-audit",
				title: "Answered input continuation causal fixture",
				description:
					"Exercise the product-written AINode input wait and same-Turn resume.",
				classification: "large_visual_scenario",
				input_state: "authoring",
				workspace: { seed_files: [] },
				graph_bindings: [
					{
						binding_id: graphBindingId,
						source: {
							kind: "captain_graph_create_tool_result",
							captain_channel_id: "captain",
							turn_ordinal: 1,
							call_ordinal: 1,
							tool_call_id: captainGraph.captainGraphToolCall.tool_call_id,
						},
					},
				],
				actors: [{ actor_key: "captain", expected_kind: "captain" }],
				channels: [
					{ channel_id: "captain", kind: "captain", actor_key: "captain" },
					{
						channel_id: channelId,
						kind: "graph_ai_node",
						actor_key: "captain",
						graph_binding_id: graphBindingId,
						graph_node_id: graphNodeId,
					},
				],
				actions: [
					{
						action_id: "session-create-input-continuation-732",
						kind: "session.create",
						target: { control: "new_session" },
						payload: { title: "Answered input continuation causal fixture" },
						wait_for: { kind: "none" },
						timeout_ms: 30_000,
					},
					{
						action_id: "captain-turn-input-continuation-732",
						kind: "captain.prompt.submit",
						message_entry_id: "message-input-continuation-captain-732",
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
					requested_loopback_ports: 0,
					cleanup_required: true,
					protected_worktree_unchanged: true,
				},
				acceptance: {
					required_story: ["answered input continuation causal fixture"],
					...(reopenMode === "same process" ? {} : { required_causal_links: ["recovery_no_rerun"] }),
				},
			}),
			[
				{
					entry_id: "message-input-continuation-captain-732",
					channel_id: "captain",
					turn_ordinal: 1,
					kind: "message",
					role: "user",
					content: "Build the Gallery through one explicit direction choice.",
				},
				{
					entry_id: "response-input-continuation-captain-732",
					channel_id: "captain",
					turn_ordinal: 1,
					call_ordinal: 1,
					kind: "model_response",
					role: "assistant",
					content: null,
					tool_calls: [captainGraph.captainGraphToolCall],
				},
				{
					entry_id: "response-input-continuation-prefix-one-732",
					channel_id: channelId,
					turn_ordinal: 1,
					call_ordinal: 1,
					kind: "model_response",
					role: "assistant",
					content: null,
					tool_calls: [
						{
							tool_call_id: "call-input-continuation-prefix-one-732",
							tool_id: "tool:test.identity",
							arguments_json: { value: "prefix-one" },
						},
					],
				},
				{
					entry_id: "response-input-continuation-prefix-two-732",
					channel_id: channelId,
					turn_ordinal: 1,
					call_ordinal: 2,
					kind: "model_response",
					role: "assistant",
					content: null,
					tool_calls: [
						{
							tool_call_id: "call-input-continuation-prefix-two-732",
							tool_id: "tool:test.identity",
							arguments_json: { value: "prefix-two" },
						},
					],
				},
				{
					entry_id: "response-input-continuation-request-732",
					channel_id: channelId,
					turn_ordinal: 1,
					call_ordinal: 3,
					kind: "model_response",
					role: "assistant",
					content: null,
					tool_calls: [
						{
							tool_call_id: "call-input-continuation-request-732",
							tool_id: "tool:user.input_request",
							arguments_json: questionnaireArgs(prompt, answerLabel.slice(0, 12)),
						},
					],
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n"),
		);
		let ledger = initializeReplayLedger({
			artifact_path: join(root, "replay-ledger.sqlite"),
			run_id: "run_input_continuation_732",
			scenario_input: scenario,
		});
		try {
			const createAdapter = () => createReplayModelProviderAdapter({
				mode: "authoring",
				ledger,
				scenario_input: scenario,
				product_db: () => db,
			});
			let adapter = createAdapter();
			const clock = createDeterministicClock({
				now: "2026-07-24T09:00:00.000Z",
				step_ms: 1,
			});
			prepareSessionRuntimeStartup(db, clock.tick());
			const ids = createDeterministicIdSource("input-continuation-732");
			const sourcePath = join(root, "completed-source-effects.txt");
			let sourceWrites = 0;
			const identity = identityToolHandler();
			const createServices = () => createAINodeExecutionServices({
				teammateIdleRuntime: noHostProcesses,
				db,
				ids,
				now: () => clock.tick(),
				model: {
					provider_id: adapter.id,
					model_id: "normalized-authoring-fixture",
				},
				adapter,
				modelCallPersistenceDecorator:
					createReplayPersistenceDecorator({
						ledger,
						product_db: () => db,
						authoring_waits: adapter.authoring_waits,
					}),
				extraHandlers: reopenMode === "same process" ? [identity] : [{
					...identity,
					spec: { ...identity.spec, mutating: true },
					execute() {
						appendFileSync(sourcePath, `completed source effect ${++sourceWrites}\n`);
						return { ok: true, summary: "causal identity executed" };
					},
				}],
			});
			let services = createServices();
			let reopenEvidence: RecoveryReopenEvidence[] = [];
			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId,
				clientCommandId: "client_input_continuation_run_732",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: captainGraph.captainCall.request.provenance.conversation_id,
					turnId: captainGraph.captainCall.request.provenance.turn_id,
				},
			});
			const firstDrain = await services.drainSchedulerUntilIdle({
				flowRunId: started.flowRunId,
			});
			expect(firstDrain.steps.at(-1)).toMatchObject({
				kind: "blocked",
				reason: "waiting_input",
			});
			const inputRequest = db.sqlite
				.prepare(
					`SELECT request.*, tool.tool_invocation_id,
					        tool.source_model_call_id AS model_call_id,
					        turn.node_run_id
					 FROM input_requests request
					 JOIN tool_invocations tool
					   ON tool.tool_invocation_id=request.input_request_id
					 JOIN model_calls call
					   ON call.model_call_id=tool.source_model_call_id
					 JOIN turns turn ON turn.turn_id=call.turn_id
					 JOIN node_runs node ON node.node_run_id=turn.node_run_id
					 WHERE node.flow_run_id=?`,
				)
				.get(started.flowRunId) as Record<string, unknown>;
			const requestItem = db.sqlite
				.prepare(
					`SELECT source_item.*
					 FROM input_requests request
					 JOIN tool_invocations tool
					   ON tool.tool_invocation_id = request.input_request_id
					 JOIN conversation_items source_item
					   ON source_item.item_id = tool.source_tool_call_item_id
					 WHERE request.input_request_id = ?`,
				)
				.get(String(inputRequest.input_request_id)) as Record<
				string,
				unknown
			>;
			expect(requestItem).toMatchObject({
				item_kind: "tool_call",
			});
			expect(JSON.parse(String(requestItem.json_body))).toMatchObject({
				arguments_json: questionnaireArgs(prompt, answerLabel.slice(0, 12)),
			});
			const reopenPendingInput = () => captureRecoveryReopenEvidence({
				product_db: db,
				async reopen() {
					ledger.close();
					beginSessionRuntimeClose(db, clock.tick());
					completeSessionRuntimeClose(db, clock.tick());
					db = await reopenTempSessionDb(db);
					prepareSessionRuntimeStartup(db, clock.tick());
					ledger = openReplayLedger({
						artifact_path: join(root, "replay-ledger.sqlite"),
						run_id: "run_input_continuation_732",
						product_db: db,
					});
					recoverSessionStartup({ db, now: () => clock.tick() });
					expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "paused" });
					if (reopenMode === "answer during reopen") {
						await answerInputRequest({ db, now: () => clock.tick() }, {
							inputRequestId: String(inputRequest.input_request_id), answer: answerText,
							clientCommandId: "client_answer_inside_reopen_732", requestedBy: { actorId: "actor_captain" },
						});
					}
					return db;
				},
			});
			if (reopenMode !== "same process") {
				expect(sourceWrites).toBe(2);
				const sourceBefore = readFileSync(sourcePath, "utf8");
				const countsBefore = modelToolCounts(db);
				const capture = reopenPendingInput();
				if (reopenMode === "answer during reopen") {
					await expect(capture).rejects.toThrow("Normalized recovery reopen changed a persisted Input waiting Turn or dependency.");
					expect(sourceWrites).toBe(2);
					expect(readFileSync(sourcePath, "utf8")).toBe(sourceBefore);
					return;
				}
				const boundary = await capture;
				reopenEvidence = [boundary.evidence];
				adapter = createAdapter();
				services = createServices();
				expect(modelToolCounts(db)).toEqual(countsBefore);
				expect(readFileSync(sourcePath, "utf8")).toBe(sourceBefore);
				const pendingReport = validateReplayCausality({
					mode: "authoring", scenario_input: scenario, ledger, product_db: db,
					recovery_reopen_evidence: reopenEvidence,
				});
				expect(pendingReport.links).toContainEqual(expect.objectContaining({
					link_kind: "recovery_no_rerun", status: "verified",
					source: { kind: "reopened_input_request", id: String(inputRequest.input_request_id) },
					target: { kind: "waiting_turn", id: expect.any(String) },
				}));
				for (const evidence of [[], [structuredClone(boundary.evidence)]]) {
					const withoutProof = validateReplayCausality({
						mode: "authoring", scenario_input: scenario, ledger, product_db: db,
						recovery_reopen_evidence: evidence,
					});
					expect(withoutProof.links).toContainEqual(expect.objectContaining({
						link_kind: "recovery_no_rerun", status: "failed", failure_code: "declared_link_missing",
					}));
				}
			}
			const continueFlow = async (clientCommandId = "client_continue_input_732") => {
				const continued = await services.executionControlService.resumeFlowRun({
					flowRunId: started.flowRunId,
					clientCommandId,
					requestedBy: { actorId: "actor_captain" },
				});
				expect(continued).toMatchObject({ status: "completed", flowRunId: started.flowRunId });
			};
			if (reopenMode === "persisted Input reopen" || reopenMode === "two persisted Input reopens") {
				await continueFlow();
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "waiting_input" });
			}
			if (reopenMode === "two persisted Input reopens") {
				const firstProof = reopenEvidence[0]!;
				const boundary = await reopenPendingInput();
				reopenEvidence = [...reopenEvidence, boundary.evidence];
				expect(reopenEvidence).toHaveLength(2);
				expect(reopenEvidence[0]).toBe(firstProof);
				adapter = createAdapter();
				services = createServices();
				await continueFlow("client_continue_input_732_again");
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "waiting_input" });
				const controls = db.sqlite.prepare(`SELECT command.command_id, applied.event_seq
				 FROM commands command JOIN events applied ON applied.subject_id=command.command_id
				 WHERE command.command_type='flow.continue' AND command.status='applied'
				 AND command.target_flow_run_id=? AND applied.event_type='command.applied'
				 ORDER BY applied.event_seq`).all(started.flowRunId) as Array<{ command_id: string; event_seq: number }>;
				expect(controls).toHaveLength(2);
				expect(controls[0]!.event_seq).toBeLessThan(controls[1]!.event_seq);
				const reportFor = (evidence: readonly RecoveryReopenEvidence[]) => validateReplayCausality({
					mode: "authoring", scenario_input: scenario, ledger, product_db: db,
					recovery_reopen_evidence: evidence,
				});
				const chainFor = (report: ReturnType<typeof reportFor>, index: number) =>
					report.links.find(link => link.link_id === `recovery-continue:${controls[index]!.command_id}`);
				const both = reportFor(reopenEvidence);
				expect(chainFor(both, 0), "first Continue recovery chain").toMatchObject({ status: "verified", failure_code: null });
				expect(chainFor(both, 1), "second Continue recovery chain").toMatchObject({ status: "verified", failure_code: null });
				const missingSecond = reportFor([firstProof]);
				expect(chainFor(missingSecond, 0)).toMatchObject({ status: "verified", failure_code: null });
				expect(chainFor(missingSecond, 1), "missing the second reopen proof").toMatchObject({
					status: "failed", failure_code: "recovery_reopen_evidence_missing",
				});
				for (const { evidence, failedIndex } of [
					{ evidence: [boundary.evidence], failedIndex: 0 },
					{ evidence: [firstProof, firstProof, boundary.evidence], failedIndex: 0 },
					{ evidence: [firstProof, boundary.evidence, boundary.evidence], failedIndex: 1 },
					{ evidence: [firstProof, structuredClone(boundary.evidence)], failedIndex: 1 },
				]) {
					const rejected = reportFor(evidence);
					expect(chainFor(rejected, 1 - failedIndex)).toMatchObject({ status: "verified", failure_code: null });
					expect(chainFor(rejected, failedIndex)).toMatchObject({ status: "failed", failure_code: "recovery_reopen_evidence_missing" });
				}
			}
			const answer = {
				inputRequestId: String(inputRequest.input_request_id),
				answer: answerText,
				clientCommandId: "client_input_continuation_answer_732",
				requestedBy: { actorId: "actor_captain" },
			};
			const countsBeforeAnswer = modelToolCounts(db);
			if (reopenMode === "answer while paused then Continue") {
				// Persist the real answer command while the reopened host is quiescent;
				// only the subsequent Continue wakes this fixture's scheduler.
				await answerInputRequest({ db, now: () => clock.tick() }, answer);
			} else {
				await services.executionControlService.answerInputRequest(answer);
			}
			if (reopenMode === "answer while paused then Continue") {
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "paused" });
				expect(modelToolCounts(db)).toEqual(countsBeforeAnswer);
				await continueFlow();
				const continued = db.sqlite.prepare(`SELECT answer.event_seq AS answer_seq,
				 effect.event_seq AS continued_seq, applied.event_seq AS applied_seq
				 FROM events answer JOIN events effect ON effect.subject_id=? AND effect.event_type='flow_run.continued'
				 JOIN commands command ON command.client_command_id='client_continue_input_732' AND command.status='applied'
				 JOIN events applied ON applied.subject_id=command.command_id AND applied.event_type='command.applied'
				 WHERE answer.subject_id=? AND answer.event_type='input_request.answered'`).get(
					started.flowRunId, String(inputRequest.input_request_id),
				) as { answer_seq: number; continued_seq: number; applied_seq: number };
				expect(continued.answer_seq).toBeLessThan(continued.continued_seq);
				expect(continued.continued_seq).toBeLessThan(continued.applied_seq);
			}
			let authoringYield: ReplayAuthoringWaitingError | undefined;
			try {
				await services.drainSchedulerUntilIdle({
					flowRunId: started.flowRunId,
					reason: "after_input_answer",
				});
			} catch (error) {
				if (!(error instanceof ReplayAuthoringWaitingError)) throw error;
				authoringYield = error;
			}
			if (!authoringYield) {
				throw new Error("The resumed ModelRequest did not yield for authoring.");
			}
			expect(authoringYield).toMatchObject({
				code: "AUTHORING_WAITING_RESPONSE",
				exitCode: 20,
			});
			const waitingRecord = adapter.authoring_waits.firstAuthenticatedRecord();
			if (!waitingRecord) {
				throw new Error("The exact resumed ModelRequest did not yield.");
			}
			expect(authoringYield.waiting).toBe(waitingRecord.waiting);
			expect(adapter.authoring_waits.firstRecord()).toEqual({
				model_call_id: waitingRecord.model_call_id,
				waiting: waitingRecord.waiting,
			});
			expect(
				adapter.authoring_waits.waitingForModelCall(waitingRecord.model_call_id),
			).toBe(waitingRecord.waiting);
			const nonterminalOwner = db.sqlite
				.prepare(
					`SELECT flow.status AS flow_status, node.status AS node_status,
					        turn.status AS turn_status,
					        operation.operation_status, operation.outcome
					   FROM model_calls call
					   JOIN operations operation
					     ON operation.operation_id=call.model_call_id
					   JOIN turns turn ON turn.turn_id=call.turn_id
					   JOIN node_runs node ON node.node_run_id=turn.node_run_id
					   JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
					  WHERE call.model_call_id=?`,
				)
				.get(waitingRecord.model_call_id);
			expect(nonterminalOwner).toEqual({
				flow_status: "running",
				node_status: "running",
				turn_status: "running",
				operation_status: "running",
				outcome: null,
			});
			const waitingCall = db.sqlite
				.prepare("SELECT call_ordinal FROM model_calls WHERE model_call_id=?")
				.get(waitingRecord.model_call_id) as
				| { call_ordinal: number }
				| undefined;
			expect({
				status: waitingRecord.waiting.status,
				model_call_id: waitingRecord.model_call_id,
				call_ordinal: waitingCall?.call_ordinal,
				coordinate: waitingRecord.waiting.coordinate,
			}).toEqual({
				status: "authoring_waiting_response",
				model_call_id: expect.any(String),
				call_ordinal: 4,
				coordinate: {
					channel_id: channelId,
					turn_ordinal: 1,
					call_ordinal: 4,
				},
			});
			const waiting = waitingRecord.waiting;
			const readNoDuplicateFacts = () =>
				db.sqlite
					.prepare(
						`SELECT
						   (SELECT COUNT(*) FROM model_calls sibling
						     WHERE sibling.turn_id=call.turn_id) AS model_call_count,
						   (SELECT COUNT(*) FROM events started
						     WHERE started.operation_id=call.model_call_id
						       AND started.event_type='operation.starting') AS waiting_start_count,
						   (SELECT COUNT(*) FROM events answer
						     WHERE answer.subject_kind='input_request'
						       AND answer.subject_id=?
						       AND answer.event_type='input_request.answered') AS answer_count,
						   (SELECT COUNT(*) FROM events continued
						     WHERE continued.event_type='flow_run.continued'
						       AND continued.caused_by_event_seq=(
						         SELECT answer.event_seq FROM events answer
						          WHERE answer.subject_kind='input_request'
						            AND answer.subject_id=?
						            AND answer.event_type='input_request.answered'
						       )) AS continued_count
						 FROM model_calls call WHERE call.model_call_id=?`,
					)
					.get(
						String(inputRequest.input_request_id),
						String(inputRequest.input_request_id),
						waitingRecord.model_call_id,
					);
			const noDuplicateFacts = readNoDuplicateFacts();
			expect(noDuplicateFacts).toEqual({
				model_call_count: 4,
				waiting_start_count: 1,
				answer_count: 1,
				continued_count: reopenMode === "answer while paused then Continue" ? 0 : 1,
			});
			const report = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: db,
				authoring_waiting_response: waiting,
				authoring_waiting_record: waitingRecord,
				recovery_reopen_evidence: reopenEvidence,
			});
			for (const [entryId, toolCallId] of [
				[
					"response-input-continuation-prefix-one-732",
					"call-input-continuation-prefix-one-732",
				],
				[
					"response-input-continuation-prefix-two-732",
					"call-input-continuation-prefix-two-732",
				],
			] as const) {
				expect(report.links).toContainEqual(
					expect.objectContaining({
						link_id: `followup:${entryId}:${toolCallId}`,
						link_kind: "tool_result_to_next_model_request",
						status: "verified",
					}),
				);
			}
			const resumedModelCall = db.sqlite
				.prepare(
					`SELECT call.model_call_id, started.event_seq AS created_event_seq
	           FROM model_calls call
	           JOIN turns turn ON turn.turn_id=call.turn_id
	           JOIN events started
	             ON started.operation_id=call.model_call_id
	            AND started.event_type='operation.starting'
	           WHERE turn.node_run_id=?
	             AND call.model_call_id<>?
	             AND started.event_seq>(
	               SELECT event_seq FROM events
	               WHERE event_type='input_request.answered'
	                 AND subject_kind='input_request' AND subject_id=?
	             )
	           ORDER BY started.event_seq`,
				)
				.get(
					String(inputRequest.node_run_id),
					String(inputRequest.model_call_id),
					String(inputRequest.input_request_id),
				) as { model_call_id: string; created_event_seq: number } | undefined;
			const invocation = db.sqlite
				.prepare(
					`SELECT tool_invocation_id, result_item_id
	           FROM tool_invocations WHERE tool_invocation_id=?`,
				)
				.get(String(inputRequest.tool_invocation_id)) as
				| {
						tool_invocation_id: string;
						result_item_id: string;
				  }
				| undefined;
			const answerEvent = db.sqlite
				.prepare(
					`SELECT answer.event_seq,
	             response.item_id AS response_item_id
	           FROM events AS answer
	           JOIN tool_invocations AS tool
	             ON tool.tool_invocation_id = answer.subject_id
	           JOIN conversation_items AS response
	             ON response.item_id = tool.result_item_id
	           WHERE answer.event_type = 'input_request.answered'
	             AND answer.subject_kind = 'input_request'
	             AND answer.subject_id = ?`,
				)
				.get(String(inputRequest.input_request_id)) as
				| { event_seq: number; response_item_id: string }
				| undefined;
			let flowResume = answerEvent
				? (db.sqlite
						.prepare(
							`SELECT event_seq
	               FROM events
	               WHERE event_type = 'flow_run.continued'
	                 AND caused_by_event_seq = ?`,
						)
						.get(answerEvent.event_seq) as { event_seq: number } | undefined)
				: undefined;
			if (reopenMode === "answer while paused then Continue" && answerEvent) {
				flowResume = db.sqlite.prepare(`SELECT continued.event_seq FROM events continued
				 JOIN commands command ON command.client_command_id='client_continue_input_732'
				  AND command.command_type='flow.continue' AND command.status='applied'
				 JOIN events applied ON applied.subject_id=command.command_id AND applied.event_type='command.applied'
				 WHERE continued.event_type='flow_run.continued' AND continued.subject_id=command.target_flow_run_id
				  AND continued.event_seq>? AND continued.event_seq<applied.event_seq`).get(
					answerEvent.event_seq,
				) as { event_seq: number } | undefined;
			}
			if (!resumedModelCall || !invocation || !answerEvent || !flowResume) {
				const missing = [
					!resumedModelCall ? "resumed_model_call" : undefined,
					!invocation ? "tool_invocation" : undefined,
					!answerEvent ? "answer_event" : undefined,
					!flowResume ? "flow_resume" : undefined,
				].filter((value): value is string => value !== undefined);
				throw new Error(
					`Answered continuation fixture lacks its product-written causal chain: ${missing.join(", ")}.`,
				);
			}
			expect(answerEvent.event_seq).toBeLessThan(flowResume.event_seq);
			expect(flowResume.event_seq).toBeLessThan(
				resumedModelCall.created_event_seq,
			);
			expect(report.links).toContainEqual(
				expect.objectContaining({
					link_id:
						"followup:response-input-continuation-request-732:call-input-continuation-request-732",
					link_kind: "tool_result_to_next_model_request",
					source: {
						kind: "tool_invocation",
						id: invocation.tool_invocation_id,
					},
					target: { kind: "model_request", id: resumedModelCall.model_call_id },
					status: "verified",
				}),
			);
			expect(report.links).toContainEqual(
				expect.objectContaining({
					link_id: `input:${String(inputRequest.input_request_id)}`,
					link_kind: "input_wait_to_resume",
					source: {
						kind: "input_request",
						id: String(inputRequest.input_request_id),
					},
					target: {
						kind: "model_call",
						id: resumedModelCall.model_call_id,
					},
					status: "verified",
				}),
			);

			if (reopenMode !== "same process") {
				expect(sourceWrites).toBe(2);
				expect(readFileSync(sourcePath, "utf8")).toBe("completed source effect 1\ncompleted source effect 2\n");
				expect(report.links).toContainEqual(expect.objectContaining({
					link_kind: "recovery_no_rerun", status: "verified",
					source: { kind: "reopened_input_request", id: String(inputRequest.input_request_id) },
					target: { kind: "model_call", id: resumedModelCall.model_call_id },
				}));
				expect(db.sqlite.prepare("SELECT count(*) AS count FROM commands WHERE command_type IN ('flow.recovery_resume','flow.restart')").get()).toEqual({ count: 0 });
				expect(db.sqlite.prepare("SELECT count(*) AS count FROM events WHERE event_type='node_run.recovery_selected'").get()).toEqual({ count: 0 });
			}

			const followupLinkId =
				"followup:response-input-continuation-request-732:call-input-continuation-request-732";
			const stableRows = ledger.readRowsForExport();
			const expectAuthoringProofRejected = (input: {
				label: string;
				mode?: "authoring" | "strict";
				rows?: typeof stableRows;
				waiting?: typeof waiting;
				record?: typeof waitingRecord;
			}) => {
				const rejected = validateReplayCausality({
					mode: input.mode ?? "authoring",
					scenario_input: scenario,
					ledger: (input.rows
						? {
								artifactPath: ledger.artifactPath,
								runId: ledger.runId,
								readRowsForExport: () => input.rows!,
							}
						: ledger) as ReplayLedger,
					product_db: db,
					authoring_waiting_response: input.waiting ?? waiting,
					authoring_waiting_record: input.record ?? waitingRecord,
				});
				expect(rejected.links, input.label).toContainEqual(
					expect.objectContaining({
						link_id: followupLinkId,
						status: "failed",
					}),
				);
			};
			expectAuthoringProofRejected({
				label: "detached waiting object",
				waiting: structuredClone(waiting),
			});
			expectAuthoringProofRejected({
				label: "detached provider record",
				record: structuredClone(waitingRecord),
			});
			for (const [label, mutate] of [
				[
					"wrong operation",
					(route: Record<string, unknown>) => {
						route.operation_id = "model_call_wrong_authoring_operation";
					},
				],
				[
					"wrong request ref",
					(route: Record<string, unknown>) => {
						route.request_ref = "model-call:wrong-authoring-request:1";
					},
				],
				[
					"wrong coordinate",
					(route: Record<string, unknown>) => {
						route.call_ordinal = 5;
					},
				],
				[
					"wrong product lineage",
					(route: Record<string, unknown>) => {
						route.conversation_id = "conversation_wrong_authoring_owner";
					},
				],
			] as const) {
				const changed = structuredClone(stableRows);
				const missing = changed.routes.find(
					(route) => route.model_call_id === waitingRecord.model_call_id,
				);
				if (!missing) throw new Error(`Missing ${label} Route control.`);
				mutate(missing);
				expectAuthoringProofRejected({ label, rows: changed });
			}
			expectAuthoringProofRejected({
				label: "strict mode cannot consume authoring proof",
				mode: "strict",
			});
			expect(readNoDuplicateFacts()).toEqual(noDuplicateFacts);
		} finally {
			ledger.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("REPLAY-002 behavioral causal validator", () => {
	it("accepts a real native InputNode request without imposing ModelCall or ToolInvocation lineage", async () => {
		await withFixture(async (ignoredFixture, ledger, scenario) => {
			const db = await openTempSessionDb();
			const graphVersionId = "graph_version_native_input_causal_366";
			await persistCompiledGraph(
				db,
				graphVersionId,
				createGraphFixtureBuilder()
					.start("start")
					.inputNode("native_input", {
						prompt: "Which native environment?",
						answer_label: "Environment",
					})
					.outputNode("output", { label: "Native answer" })
					.end("end")
					.edge("e_start_input", "start", "native_input")
					.edge("e_input_output", "native_input", "output")
					.edge("e_output_end", "output", "end")
					.build(),
			);
			const clock = createDeterministicClock({
				now: "2036-07-17T08:20:00.000Z",
				step_ms: 1,
			});
			const services = createExecutionServices({
				db,
				ids: createDeterministicIdSource("native-input-causal-366"),
				now: () => clock.tick(),
				aiNodeTurnRunner: {
					async runAINodeTurn() {
						throw new Error("Native InputNode fixture must not run an AINode.");
					},
				},
				toolInvocationService: createRuntimeToolInvocationService({
					db,
				}),
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId,
				clientCommandId: "client_native_input_run_366",
				requestedBy: { actorId: "actor_captain" },
			});
			await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
			const request = db.sqlite
				.prepare(
					`SELECT request.input_request_id, request.status,
					        tool.source_model_call_id, tool.direct_node_run_id
					 FROM input_requests request
					 JOIN tool_invocations tool
					   ON tool.tool_invocation_id=request.input_request_id
					 JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
					 WHERE node.flow_run_id=?`,
				)
				.get(started.flowRunId) as Record<string, unknown>;
			expect(request).toMatchObject({
				status: "pending",
				source_model_call_id: null,
				direct_node_run_id: expect.any(String),
			});
			await services.executionControlService.answerInputRequest({
				inputRequestId: String(request.input_request_id),
				answer: "staging",
				clientCommandId: "client_native_input_answer_366",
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
					link_kind: "input_wait_to_resume",
					status: "verified",
				}),
			);
		});
	});

	it("requires actual reopen recovery, explicit continue, ordered events, and no pre-command rerun", async () => {
		await withFixture(async (fixture, ledger, scenario) => {
			const graph = requireGraphProvenance(fixture);
			prepareSessionRuntimeStartup(fixture.db, "2099-07-17T05:10:00.000Z");
			const inFlight = await persistStartingCall(
				fixture,
				structuredClone(fixture.childACall.request),
				{
					modelCallId: "model_call_process_loss_unknown",
				},
			);
			const reopenedBoundary = await captureRecoveryReopenEvidence({
				product_db: fixture.db,
				async reopen() {
					beginSessionRuntimeClose(fixture.db, "2099-07-17T05:10:01.000Z");
					completeSessionRuntimeClose(fixture.db, "2099-07-17T05:10:02.000Z");
					const reopened = await fixture.reopenDb();
					prepareSessionRuntimeStartup(reopened, "2099-07-17T05:11:00.000Z");
					const recovery = recoverSessionStartup({ db: reopened, now: () => "2099-07-17T05:11:01.000Z" });
					expect(recovery.crashedOperationIds).toContain(inFlight.callContext.operation_id);
					return reopened;
				},
			});
			const reopened = reopenedBoundary.product_db;
			expect(reopened.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(graph.flowRunId)).toEqual({ status: "paused" });
			const beforeCounts = modelToolCounts(reopened);
			const continued = await resumeFlowRun(
				{
					db: reopened,
					teammateIdleRuntime: noHostProcesses,
					now: () => "2099-07-17T05:12:00.000Z",
					ids: { next: (prefix) => `${prefix}_resume_causal` },
				},
				{
					flowRunId: graph.flowRunId,
					clientCommandId: "client_flow_continue_causal",
					requestedBy: { actorId: "actor_captain" },
				},
			);
			expect(continued).toMatchObject({ status: "completed", flowRunId: graph.flowRunId });
			expect(reopened.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(continued.flowRunId)).toEqual({ graph_snapshot_id: graph.graphVersionId });
			expect(modelToolCounts(reopened)).toEqual(beforeCounts);
			const successor = reopened.sqlite.prepare(`SELECT next.node_run_id, next.attempt, old.attempt AS old_attempt,
			 next.flow_run_id, old.status AS old_status FROM node_runs next
			 JOIN node_runs old ON old.flow_run_id=next.flow_run_id AND old.graph_node_id=next.graph_node_id
			 WHERE old.node_run_id=? AND next.attempt=old.attempt+1`).get(graph.nodeRunId) as {
			 node_run_id: string; attempt: number; old_attempt: number; flow_run_id: string; old_status: string;
			};
			expect(successor).toMatchObject({ flow_run_id: graph.flowRunId, old_status: "interrupted", attempt: successor.old_attempt + 1 });
			const continuedNodeRunId = successor.node_run_id;
			startNodeRun(
				reopened,
				continuedNodeRunId,
				"2099-07-17T05:13:02.000Z",
			);
			const continuedTurn = reopened.transaction((tx) => {
				const item = appendAcceptedItemInTx(tx, {
					item_id: "item_flow_continue_causal",
					conversation_id: graph.conversationId,
					item_kind: "user_input",
					text_body: "Continue only the new attempt in the same continued Flow.",
					created_at: "2099-07-17T05:13:03.000Z",
				});
				return createTurnInTx(tx, {
					turn_id: "turn_flow_continue_causal",
					conversation_id: graph.conversationId,
					input_item_id: item.item_id,
					actor_id: graph.actorId,
					node_run_id: continuedNodeRunId,
					execution_teammate_id: "resolver-host",
					created_at: "2099-07-17T05:13:03.000Z",
				});
			});
			startTurn(
				reopened,
				continuedTurn.turn_id,
				"2099-07-17T05:13:04.000Z",
			);
			const continuedRequest = structuredClone(fixture.parentCall.request);
			continuedRequest.provenance = {
				...continuedRequest.provenance,
				flow_run_id: continued.flowRunId,
				node_run_id: continuedNodeRunId,
				turn_id: continuedTurn.turn_id,
			};
			const resumedIncompleteCall = await persistStartingCall(
				{ ...fixture, db: reopened },
				continuedRequest,
				{
					modelCallId: "model_call_recovery_incomplete_continuation",
				},
			);
			expect(resumedIncompleteCall.callContext.model_call_id).toBe(
				"model_call_recovery_incomplete_continuation",
			);
			const baseline = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: reopened,
			});
			expect(baseline.links).toContainEqual(
				expect.objectContaining({
					link_kind: "recovery_no_rerun",
					status: "failed",
					failure_code: "recovery_reopen_evidence_missing",
				}),
			);
			const verified = validateReplayCausality({
				mode: "authoring",
				scenario_input: scenario,
				ledger,
				product_db: reopened,
				recovery_reopen_evidence: [reopenedBoundary.evidence],
			});
			expect(verified.links).toContainEqual(
				expect.objectContaining({
					link_kind: "recovery_no_rerun",
					status: "verified",
				}),
			);
			for (const recoveryEvidence of [
				[reopenedBoundary.evidence, reopenedBoundary.evidence],
				[
					Object.freeze({
						kind: "normalized_in_process_db_reopen" as const,
						scope: "offline_in_process_pre_gate" as const,
					}),
				],
			]) {
				const rejectedEvidence = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: reopened,
					recovery_reopen_evidence: recoveryEvidence,
				});
				expect(rejectedEvidence.links).toContainEqual(
					expect.objectContaining({
						link_kind: "recovery_no_rerun",
						status: "failed",
						failure_code: "recovery_reopen_evidence_missing",
					}),
				);
			}

			const resourceRoot = mkdtempSync(
				join(tmpdir(), "nimblings-causal-recovery-stop-"),
			);
			const resourceScope = await createReplayResourceScope({
				identity: {
					run_id: "causal-recovery-stop",
					attempt_id: "attempt-causal-recovery-stop",
				},
				owned_paths: {
					workspace: join(resourceRoot, "workspace"),
					session: join(resourceRoot, "session"),
					home: join(resourceRoot, "home"),
					tmpdir: join(resourceRoot, "tmpdir"),
				},
				declared_ports: [{ host: "127.0.0.1", port: 43_292 }],
				granted_ports: [{ host: "127.0.0.1", port: 43_292 }],
			});
			const resourceBinding = await createReplayResourceRuntimeBinding({
				scope: resourceScope,
				listener: { host: "127.0.0.1", port: 43_292 },
				observation_interval_ms: 0,
			});
			let resourceAttestation:
				| ReturnType<typeof claimReplayResourceRuntimeQuiescenceAttestation>
				| undefined;
			try {
				const stoppedWithoutAttestation = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: reopened,
					recovery_reopen_evidence: [reopenedBoundary.evidence],
					resource_runtime_binding: resourceBinding,
				});
				expect(stoppedWithoutAttestation.links).toContainEqual(
					expect.objectContaining({
						link_kind: "recovery_no_rerun",
						status: "failed",
						failure_code: "recovery_runtime_evidence_invalid",
					}),
				);
				attestReplayResourceRuntimeQuiescence(resourceBinding);
				resourceAttestation =
					claimReplayResourceRuntimeQuiescenceAttestation(resourceBinding);
				const stoppedAfterSupportedClose = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: reopened,
					recovery_reopen_evidence: [reopenedBoundary.evidence],
					resource_runtime_binding: resourceBinding,
					resource_runtime_quiescence_attestation: resourceAttestation,
				});
				expect(stoppedAfterSupportedClose.links).toContainEqual(
					expect.objectContaining({
						link_kind: "recovery_no_rerun",
						status: "verified",
					}),
				);

				await persistTerminal(
					{ ...fixture, db: reopened },
					resumedIncompleteCall,
					{
						status: "completed",
						assistant_text: "New work in the explicitly continued Flow.",
						tool_calls: [],
					},
				);
				const deliberateContinueWork = validateReplayCausality({
					mode: "authoring",
					scenario_input: scenario,
					ledger,
					product_db: reopened,
					recovery_reopen_evidence: [reopenedBoundary.evidence],
					resource_runtime_binding: resourceBinding,
					resource_runtime_quiescence_attestation: resourceAttestation,
				});
				expect(deliberateContinueWork.links).toContainEqual(
					expect.objectContaining({
						link_kind: "recovery_no_rerun",
						status: "verified",
						failure_code: null,
					}),
				);
			} finally {
				await resourceBinding.stop_observation();
				await resourceScope.finalize("cancelled", resourceAttestation);
				rmSync(resourceRoot, { recursive: true, force: true });
			}
		});
	});
});
