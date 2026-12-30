import { ensureWorkspaceStoragePaths } from "../../../config";
import { readSessionReopenReportsSync } from "../../../storage";
import { recoverWithReopenReport } from "../../support/fixtures/storage/reopenReport.support";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts } from "../../../server";
import { resumeAppliedCaptainTurnsForStartup } from "../../../server/bootstrap/start";
import { createCaptainEffectivePolicy } from "../../../server/captain/captainToolSet";
import { admitCaptainUserMessageCommand, startCaptainPromptExecution, type CaptainQueueAuthorityConfig } from "../../../server/captain/captainQueueAuthority";
import { ExecutionIntentionalYieldError } from "../../../execution/types";
import { CAPTAIN_GRAPH_LIST_TOOL_ID } from "../../../turnLoop";
import { type JsonValue } from "../../../core";
import { createAINodeExecutionServices, createTeammateTurnLane } from "../../../execution";
import { type AdapterStreamInput, type ModelCapabilities, type ModelProviderAdapter, type ModelProviderRef, type ModelRequest, type ModelStreamEvent } from "../../../model";
import { FakeProviderAdapter, type FakeProviderScript } from "../../support/fakes/modelProviderFake";
import { applyQueuedCommand, completeModelCall, completeManagedShell, completeToolInvocation, completeTypeScriptExecution, closeSessionDb, createActorConversation, createAINodeTurn, createFlowRun, createNodeRun, ensureTeammateConversation, interruptSettledTurnForRecovery, openSessionDb, publishArtifact, listOrphanAsyncSources, prepareSessionRuntimeStartup, readFlowRunPauseFactsSync, recoverSessionStartup, markManagedShellRunning, spawnAgentChild, markFlowRunRunning, startInputRequest, startManagedShell, startModelCall, startNodeRun, startToolInvocation, startTurn, startTypeScriptExecution, submitAgentDirectMessage, submitCommand, terminalizeTurn, type SessionDbHandle, type SqliteParams, type StorageTransaction } from "../../../storage";
import { handleAppServerHttpMutationRequest } from "../../../server/http/mutationRouter";
import { appendAcceptedItemInTx } from "../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../storage/conversations/turnWriter";
import { transitionOperationRunningInTx } from "../../../storage/operations/operationWriter";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../support";
import { createInMemoryTeammateRegistry, fakeTeammateDefinition } from "../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../support/storage/tempSessionDbHooks";
import { completeTestModelToolInvocation } from "../../support/harnesses/storageHarness";
import { hostFactsAfterStartup } from "../../support/fixtures/storage/orphanAsyncFacts";
import { noHostProcesses, persistCompiledGraph, testGraphIdForVersion } from "../../support/harnesses/flowHarness";
import { expectedRecoveryClosure, readDatabaseValidity, readInterruptedUnknownClosure, readRecoveredInputCancellation, readRecoveryFactSnapshot } from "../../support/harnesses/comprehensive/restartRecovery.support";

const CAPTAIN_ACTOR_ID = "actor_captain";
const CAPTAIN_CONVERSATION_ID = "conversation_captain";
const RECOVERY_TIME = "2026-09-01T12:00:00.000Z";
const VALID_DATABASE = {
	integrity: "ok",
	foreignKeyViolations: [],
} as const;
const RECOVERED_INPUT_CANCELLATION = {
	request: {
		status: "cancelled",
		operationStatus: "finished",
		outcome: "interrupted",
	},
	events: [
		{ eventType: "input_request.created", payloadJson: "{}" },
		{ eventType: "input_request.cancelled", payloadJson: "{}" },
	],
} as const;

const CAPTAIN_RESUME_ADMISSION_NEGATIVE_CASES: ReadonlyArray<{
	name: string;
	suffix: string;
	models: ReadonlyArray<{
		operationStatus: "finished" | "crashed";
		outcome: "success" | "failure" | "unknown";
	}>;
}> = [
	{ name: "no Model boundary", suffix: "no_model", models: [] },
	{
		name: "known-success latest Model boundary",
		suffix: "finished_success",
		models: [{ operationStatus: "finished", outcome: "success" }],
	},
	{
		name: "known-failure latest Model boundary",
		suffix: "finished_failure",
		models: [{ operationStatus: "finished", outcome: "failure" }],
	},
	{
		name: "crashed but known-failure latest Model boundary",
		suffix: "crashed_known_failure",
		models: [{ operationStatus: "crashed", outcome: "failure" }],
	},
];

const CAPTAIN_MODEL_SUCCESSOR_REJECTION_CASES: ReadonlyArray<{
	name: string;
	suffix: string;
	successor: {
		operationStatus: "finished" | "crashed";
		outcome: "success" | "failure" | "unknown";
	};
}> = [
	{
		name: "multiple unknown Model boundaries",
		suffix: "multiple_unknown",
		successor: { operationStatus: "crashed", outcome: "unknown" },
	},
	{
		name: "unknown Model followed by known success",
		suffix: "unknown_not_latest_success",
		successor: { operationStatus: "finished", outcome: "success" },
	},
	{
		name: "unknown Model followed by known failure",
		suffix: "unknown_not_latest_failure",
		successor: { operationStatus: "finished", outcome: "failure" },
	},
];

const ownedDbHandles: SessionDbHandle[] = [];
const ownedTemporaryRoots: string[] = [];

afterEach(async () => {
	for (const db of ownedDbHandles.splice(0)) await closeSessionDb(db);
	for (const root of ownedTemporaryRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

/** The startup self-check (cleanup step S5a) lists nothing for what recovery just left: nothing is a source without an owner (a Flow end is not asked here: the startup deliveries that tell it do not run in these storage-level cases). */
function expectNoOrphanAsyncSources(db: SessionDbHandle, recovery: ReturnType<typeof recoverSessionStartup>): void {
	expect(listOrphanAsyncSources(db, hostFactsAfterStartup(recovery))).toEqual([]);
}

describe("DATABASE-REFACTOR-001 Phase 3 Fresh crash-recovery matrix", () => {
	it("1. drains a Command queued before Turn creation after a physical reopen", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		await ensureCaptainSessionFacts(db, undefined, clock);
		const authority = captainAuthority(db, "queued_command", clock);
		const admission = acceptedCaptain(
			admitCaptainUserMessageCommand(
				authority,
				captainInput("client_recovery_queued_command", "Resume queued Captain work."),
			),
		);
		expect(count(db, "commands")).toBe(1);
		expect(count(db, "turns")).toBe(0);

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.captainTurnIds).toEqual([]);
		const adapter = countingAdapter("queued_command", [
			textScript("queued_done"),
		]);
		const context = await captainContext(db, adapter, "queued_command", clock);
		await context.captainInteractionService?.kickCaptainQueue?.(CAPTAIN_CONVERSATION_ID);

		expect(adapter.requests).toHaveLength(1);
		expect(
			one(
				db,
				"SELECT status FROM commands WHERE command_id=?",
				admission.input.commandId,
			),
		).toEqual({ status: "applied" });
		expect(
			one(
				db,
				"SELECT status FROM turns WHERE turn_id=?",
				admission.input.turnId,
			),
		).toEqual({ status: "completed" });
		expect(count(db, "turns")).toBe(1);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("2. resumes an applied Captain Turn created before its first Model Operation", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		await ensureCaptainSessionFacts(db, undefined, clock);
		const authority = captainAuthority(db, "turn_before_model", clock);
		const admission = acceptedCaptain(
			admitCaptainUserMessageCommand(
				authority,
				captainInput(
					"client_recovery_turn_before_model",
					"Continue this exact Turn.",
				),
			),
		);
		applyQueuedCommand(
			db,
			admission.input.commandId,
			{ turn_id: admission.input.turnId },
			clock(),
		);
		expect(
			one(
				db,
				"SELECT status FROM turns WHERE turn_id=?",
				admission.input.turnId,
			),
		).toEqual({ status: "queued" });
		expect(count(db, "model_calls")).toBe(0);

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.captainTurnIds).toEqual([admission.input.turnId]);
		const adapter = countingAdapter("turn_before_model", [
			textScript("turn_done"),
		]);
		const context = await captainContext(db, adapter, "turn_before_model", clock);
		await context.captainInteractionService?.recoverTurn?.(admission.input.turnId);

		expect(adapter.requests).toHaveLength(1);
		expect(
			countWhere(db, "model_calls", "turn_id=?", admission.input.turnId),
		).toBe(1);
		expect(
			one(
				db,
				"SELECT status FROM turns WHERE turn_id=?",
				admission.input.turnId,
			),
		).toEqual({ status: "completed" });
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("3. resumes only an explicit missing Model boundary, preserves FIFO, and recovers its applied retry", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const captainTurn = await runningCaptainTurn(db, "model_unknown", clock);
		const completedTool = startStoredToolBatch(
			db,
			captainTurn.turnId,
			"model_unknown_completed_tool",
			[{ toolId: CAPTAIN_GRAPH_LIST_TOOL_ID, argumentsJson: {} }],
		)[0]!;
		markOperationRunning(db, completedTool.toolInvocationId, clock);
		completeTestModelToolInvocation(db, {
			tool_invocation_id: completedTool.toolInvocationId,
			outcome: "success",
			tool_result: {
				ok: true,
				summary: "Listed the existing Graph.",
				structured: { graphs: [{ graph_id: "graph_already_observed" }] },
			},
			terminal_at: clock(),
		});
		startTurn(db, captainTurn.turnId, clock());
		startModelCall(db, {
			model_call_id: "model_recovery_unknown",
			turn_id: captainTurn.turnId,
			provider_id: "fixture",
			model_id: "sent-before-exit",
			created_at: clock(),
		});
		db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "model_recovery_unknown", clock()),
		);

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.crashedOperationIds).toEqual(["model_recovery_unknown"]);
		expect(recovery.interruptedTurnIds).toEqual([captainTurn.turnId]);
		expect(
			readInterruptedUnknownClosure(db, {
				operationId: "model_recovery_unknown",
				turnIds: [captainTurn.turnId],
			}),
		).toEqual(
			expectedRecoveryClosure({
				operation: {
					operationId: "model_recovery_unknown",
					status: "crashed",
					outcome: "unknown",
				},
				turns: [{ turnId: captainTurn.turnId, status: "interrupted" }],
				events: { turnInterruptedRetryable: 1 },
			}),
		);
		expect(() =>
			completeModelCall(db, {
				model_call_id: "model_recovery_unknown",
				responses: [{ item_kind: "assistant_output", text_body: "late" }],
			}),
		).toThrow("model_completion_fenced");

		const laterAuthority = captainAuthority(db, "model_unknown_later", clock);
		const later = acceptedCaptain(
			admitCaptainUserMessageCommand(
				laterAuthority,
				captainInput(
					"client_recovery_model_unknown_later",
					"Run only after the explicit retry.",
				),
			),
		);
		const adapter = countingAdapter("model_unknown_resume", [
			textScript(
				"model_unknown_retry",
				"Retried only the missing Model boundary.",
			),
			textScript("model_unknown_later", "Processed the later FIFO prompt."),
		]);
		const context = await captainContext(
			db,
			adapter,
			"model_unknown_resume",
			clock,
		);
		await context.captainInteractionService?.kickCaptainQueue?.(CAPTAIN_CONVERSATION_ID);
		expect(adapter.requests).toHaveLength(0);
		expect(
			one(
				db,
				"SELECT status FROM commands WHERE command_id=?",
				later.input.commandId,
			),
		).toEqual({ status: "queued" });

		const unauthorized = await context.captainInteractionService?.controlTurn?.({
			conversationId: CAPTAIN_CONVERSATION_ID,
			turnId: captainTurn.turnId,
			clientCommandId: "client_recovery_model_unknown_unauthorized",
			action: "resume",
			requestedBy: {
				actorId: "actor_not_captain_owner",
				conversationId: CAPTAIN_CONVERSATION_ID,
			},
		});
		expect(unauthorized).toMatchObject({
			status: "failed",
			error: { code: "captain_turn_not_authorized" },
		});
		expect(
			countWhere(
				db,
				"commands",
				"client_command_id='client_recovery_model_unknown_unauthorized'",
			),
		).toBe(0);

		const resumeBody = captainTurnControlBody(
			"client_recovery_model_unknown_resume",
		);
		const resumed = await handleAppServerHttpMutationRequest(context, {
			method: "POST",
			path: `/sessions/${db.session.session_id}/captain-turns/${captainTurn.turnId}/resume`,
			body: JSON.stringify(resumeBody),
		});
		expect(resumed.statusCode).toBe(200);
		expect(JSON.parse(resumed.body)).toMatchObject({
			status: "completed",
			command_type: "captain_turn.resume",
		});
		expect(adapter.requests).toHaveLength(2);
		expect(
			adapter.requests[0]?.input.filter((item) => item.kind === "tool_result"),
		).toHaveLength(1);
		expect(
			adapter.requests[0]?.input.find((item) => item.kind === "tool_result")
				?.tool_result?.toolId,
		).toBe(CAPTAIN_GRAPH_LIST_TOOL_ID);

		const retryTurn = one<{
			turn_id: string;
			status: string;
			input_item_id: string;
		}>(
			db,
			"SELECT turn_id, status, input_item_id FROM turns WHERE retry_of_turn_id=?",
			captainTurn.turnId,
		);
		expect(retryTurn).toMatchObject({
			status: "completed",
			input_item_id: captainTurn.admission.persisted.userMessageId,
		});
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id=?", later.input.turnId),
		).toEqual({ status: "completed" });
		expect(
			countWhere(
				db,
				"tool_invocations",
				"tool_invocation_id=?",
				completedTool.toolInvocationId,
			),
		).toBe(1);
		expect(countWhere(db, "model_calls", "turn_id=?", retryTurn.turn_id)).toBe(
			1,
		);
		expect(
			countWhere(
				db,
				"events",
				"event_type='turn.interrupted_retried' AND subject_id=?",
				captainTurn.turnId,
			),
		).toBe(1);
		expect(() =>
			completeModelCall(db, {
				model_call_id: "model_recovery_unknown",
				responses: [
					{ item_kind: "assistant_output", text_body: "later still" },
				],
			}),
		).toThrow("model_completion_fenced");

		const duplicate = await handleAppServerHttpMutationRequest(
			context,
			{
				method: "POST",
				path: `/sessions/${db.session.session_id}/captain-turns/${captainTurn.turnId}/resume`,
				body: JSON.stringify(resumeBody),
			},
		);
		expect(JSON.parse(duplicate.body)).toMatchObject({
			status: "already_applied",
		});
		const conflict = await handleAppServerHttpMutationRequest(
			context,
			{
				method: "POST",
				// Reuse the Resume id for a different, still-supported action.
				path: `/sessions/${db.session.session_id}/captain-turns/${captainTurn.turnId}/pause`,
				body: JSON.stringify(resumeBody),
			},
		);
		expect(JSON.parse(conflict.body)).toMatchObject({
			status: "command_conflict",
			reason: "request_hash_mismatch",
		});
		const stale = await handleAppServerHttpMutationRequest(context, {
			method: "POST",
			path: `/sessions/${db.session.session_id}/captain-turns/${captainTurn.turnId}/resume`,
			body: JSON.stringify(
				captainTurnControlBody("client_recovery_model_unknown_resume_again"),
			),
		});
		expect(JSON.parse(stale.body)).toMatchObject({
			status: "failed",
			error: { code: "turn_recovery_stale" },
		});
		expect(countWhere(db, "turns", "retry_of_turn_id=?", captainTurn.turnId)).toBe(1);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);

		let appliedDb = await openTempSessionDb();
		const appliedClock = testClock();
		const appliedCaptain = await runningCaptainTurn(
			appliedDb,
			"applied_retry_reopen",
			appliedClock,
		);
		startModelCall(appliedDb, {
			model_call_id: "model_recovery_applied_retry_unknown",
			turn_id: appliedCaptain.turnId,
			provider_id: "fixture",
			model_id: "sent-before-explicit-resume",
			created_at: appliedClock(),
		});
		markOperationRunning(
			appliedDb,
			"model_recovery_applied_retry_unknown",
			appliedClock,
		);
		appliedDb = await reopenTempSessionDb(appliedDb);
		recoverSessionStartup({ db: appliedDb, now: appliedClock });
		const appliedLater = acceptedCaptain(
			admitCaptainUserMessageCommand(
				captainAuthority(appliedDb, "applied_retry_later", appliedClock),
				captainInput(
					"client_recovery_applied_retry_later",
					"Wait behind the already-applied retry.",
				),
			),
		);
		const retryApplied = submitCommand(appliedDb, {
			client_command_id: "client_recovery_applied_retry_resume",
			command_type: "turn.retry_interrupted",
			conversation_id: CAPTAIN_CONVERSATION_ID,
			turn_id: appliedCaptain.turnId,
			server_ids: {
				command_id: "command_recovery_applied_retry_resume",
				turn_id: "turn_recovery_applied_retry_child",
			},
			now: appliedClock(),
		});
		expect(retryApplied).toMatchObject({
			kind: "accepted",
			command: {
				status: "applied",
				applied_turn_id: "turn_recovery_applied_retry_child",
			},
		});
		expect(
			one(
				appliedDb,
				"SELECT status FROM turns WHERE turn_id='turn_recovery_applied_retry_child'",
			),
		).toEqual({ status: "queued" });

		appliedDb = await reopenTempSessionDb(appliedDb);
		const appliedRecovery = recoverSessionStartup({
			db: appliedDb,
			now: appliedClock,
		});
		expect(appliedRecovery.captainTurnIds).toEqual([
			"turn_recovery_applied_retry_child",
		]);
		const appliedAdapter = countingAdapter("applied_retry_reopen", [
			textScript("applied_retry_child", "Recovered the explicit retry."),
			textScript("applied_retry_later", "Then processed later FIFO work."),
		]);
		const appliedContext = await captainContext(
			appliedDb,
			appliedAdapter,
			"applied_retry_reopen",
			appliedClock,
		);
		expect(appliedAdapter.requests).toHaveLength(0);
		await appliedContext.captainInteractionService?.recoverTurn?.(
			"turn_recovery_applied_retry_child",
		);
		await appliedContext.captainInteractionService?.kickCaptainQueue?.(
			CAPTAIN_CONVERSATION_ID,
		);
		expect(appliedAdapter.requests).toHaveLength(2);
		expect(
			one(
				appliedDb,
				"SELECT status FROM turns WHERE turn_id='turn_recovery_applied_retry_child'",
			),
		).toEqual({ status: "completed" });
		expect(
			one(
				appliedDb,
				"SELECT status FROM turns WHERE turn_id=?",
				appliedLater.input.turnId,
			),
		).toEqual({ status: "completed" });
		expect(
			countWhere(
				appliedDb,
				"events",
				"event_type='turn.running' AND subject_id='turn_recovery_applied_retry_child'",
			),
		).toBe(1);
		expect(
			countWhere(
				appliedDb,
				"model_calls",
				"turn_id='turn_recovery_applied_retry_child'",
			),
		).toBe(1);
		expect(
			countWhere(appliedDb, "turns", "retry_of_turn_id=?", appliedCaptain.turnId),
		).toBe(1);
		expect(readDatabaseValidity(appliedDb)).toEqual(VALID_DATABASE);
	});

	describe("4. Captain Resume admission requires exactly one latest crashed/unknown Model boundary", () => {
		it.each(CAPTAIN_RESUME_ADMISSION_NEGATIVE_CASES)(
			"rejects $name without fact or side-effect growth",
			async ({ suffix, models }) => {
				const db = await openTempSessionDb();
				const clock = testClock();
				const captainTurn = await runningCaptainTurn(db, `eligibility_${suffix}`, clock);
				for (const [index, model] of models.entries()) {
					recordTerminalModelBoundary(
						db,
						captainTurn.turnId,
						`eligibility_${suffix}_${index}`,
						model,
						clock,
					);
				}
				const beforeHistory = retryModelHistory(db, captainTurn.turnId);
				const beforeFacts = readRecoveryFactSnapshot(db, {
					providerRequests: 0,
				});
				let interruptionError: unknown;
				try {
					interruptSettledTurnForRecovery(db, {
						turn_id: captainTurn.turnId,
						terminal_at: clock(),
					});
				} catch (error) {
					interruptionError = error;
				}
				const rejection = await attemptCaptainResume(
					db,
					captainTurn.turnId,
					`eligibility_${suffix}`,
					clock,
				);
				expect({
					interruptionError:
						interruptionError instanceof Error
							? interruptionError.message
							: String(interruptionError),
					resume: summarizeFailedCaptainControl(rejection.result),
					retryModelHistory: retryModelHistory(db, captainTurn.turnId),
					captainTurn: one(
						db,
						"SELECT status FROM turns WHERE turn_id=?",
						captainTurn.turnId,
					),
					retryableInterruptionEvents: countWhere(
						db,
						"events",
						"event_type='turn.interrupted_retryable' AND subject_id=?",
						captainTurn.turnId,
					),
				}).toEqual({
					interruptionError: `captain_retry_boundary_invalid: ${captainTurn.turnId}`,
					resume: { status: "failed", errorCode: "turn_recovery_stale" },
					retryModelHistory: beforeHistory,
					captainTurn: { status: "running" },
					retryableInterruptionEvents: 0,
				});
				expect(rejection.afterFacts).toEqual(beforeFacts);
				expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
			},
		);

		it.each(CAPTAIN_MODEL_SUCCESSOR_REJECTION_CASES)(
			"rejects $name at the ModelCall writer without fact growth",
			async ({ suffix, successor }) => {
				const db = await openTempSessionDb();
				const clock = testClock();
				const captainTurn = await runningCaptainTurn(
					db,
					`eligibility_${suffix}`,
					clock,
				);
				recordTerminalModelBoundary(
					db,
					captainTurn.turnId,
					`eligibility_${suffix}_0`,
					{ operationStatus: "crashed", outcome: "unknown" },
					clock,
				);
				const beforeHistory = retryModelHistory(db, captainTurn.turnId);
				const beforeFacts = readRecoveryFactSnapshot(db, {
					providerRequests: 0,
				});
				let admissionError: unknown;
				try {
					recordTerminalModelBoundary(
						db,
						captainTurn.turnId,
						`eligibility_${suffix}_1`,
						successor,
						clock,
					);
				} catch (error) {
					admissionError = error;
				}
				expect({
					admissionError:
						admissionError instanceof Error
							? admissionError.message
							: String(admissionError),
					retryModelHistory: retryModelHistory(db, captainTurn.turnId),
					facts: readRecoveryFactSnapshot(db, { providerRequests: 0 }),
				}).toEqual({
					admissionError: `model_call_admission_unreplayable_prior: ${captainTurn.turnId}/model_recovery_eligibility_${suffix}_0`,
					retryModelHistory: beforeHistory,
					facts: beforeFacts,
				});
				expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
			},
		);

		it("rejects a stale retry coordinate without fact or side-effect growth", async () => {
			const db = await openTempSessionDb();
			const clock = testClock();
			const first = await runningCaptainTurn(
				db,
				"eligibility_stale_coordinate_first",
				clock,
			);
			recordTerminalModelBoundary(
				db,
				first.turnId,
				"eligibility_stale_coordinate_first",
				{ operationStatus: "crashed", outcome: "unknown" },
				clock,
			);
			interruptSettledTurnForRecovery(db, {
				turn_id: first.turnId,
				terminal_at: clock(),
			});
			const secondTurnId = db.transaction((tx) => {
				const inputItem = appendAcceptedItemInTx(tx, {
					item_id: "item_eligibility_stale_coordinate_second",
					conversation_id: CAPTAIN_CONVERSATION_ID,
					item_kind: "user_input",
					text_body: "A later unresolved Captain interruption.",
					created_at: clock(),
				});
				return createTurnInTx(tx, {
					turn_id: "turn_eligibility_stale_coordinate_second",
					conversation_id: CAPTAIN_CONVERSATION_ID,
					input_item_id: inputItem.item_id,
					actor_id: CAPTAIN_ACTOR_ID,
					created_at: clock(),
				}).turn_id;
			});
			startTurn(db, secondTurnId, clock());
			recordTerminalModelBoundary(
				db,
				secondTurnId,
				"eligibility_stale_coordinate_second",
				{ operationStatus: "crashed", outcome: "unknown" },
				clock,
			);
			interruptSettledTurnForRecovery(db, {
				turn_id: secondTurnId,
				terminal_at: clock(),
			});
			const firstHistory = retryModelHistory(db, first.turnId);
			const beforeFacts = readRecoveryFactSnapshot(db, {
				providerRequests: 0,
			});
			const rejection = await attemptCaptainResume(
				db,
				first.turnId,
				"eligibility_stale_coordinate",
				clock,
			);
			expect({
				resume: summarizeFailedCaptainControl(rejection.result),
				retryModelHistory: retryModelHistory(db, first.turnId),
				retryTurns: countWhere(db, "turns", "retry_of_turn_id=?", first.turnId),
				retriedEvents: countWhere(
					db,
					"events",
					"event_type='turn.interrupted_retried' AND subject_id=?",
					first.turnId,
				),
			}).toEqual({
				resume: { status: "failed", errorCode: "retry_boundary_invalid" },
				retryModelHistory: firstHistory,
				retryTurns: 0,
				retriedEvents: 0,
			});
			expect(rejection.afterFacts).toEqual(beforeFacts);
			expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
		});
	});

	it("Captain Resume drains FIFO after durable retry success or failure and blocks on persistence uncertainty", async () => {
		const failed = await interruptedCaptainRetryFixture(
			"terminal_failure_tail_success",
		);
		expect(failed.recoveryEvidence).toEqual(
			expectedInterruptedCaptainRetryEvidence(failed),
		);
		const failedTail = acceptedCaptain(
			admitCaptainUserMessageCommand(
				captainAuthority(failed.db, "terminal_failure_tail", failed.clock),
				captainInput(
					"client_terminal_failure_tail",
					"This accepted tail must run after the failed retry.",
				),
			),
		);
		const failedAdapter = countingAdapter("terminal_failure_tail", [
			failureScript(
				"terminal_retry_failure",
				"Deterministic retry provider failure.",
			),
			textScript("terminal_failure_tail_success", "Tail completed once."),
		]);
		const failedContext = await captainContext(
			failed.db,
			failedAdapter,
			"terminal_failure_tail",
			failed.clock,
		);
		const failedResponse = await handleAppServerHttpMutationRequest(
			failedContext,
			{
				method: "POST",
				path: `/sessions/${failed.db.session.session_id}/captain-turns/${failed.captainTurn.turnId}/resume`,
				body: JSON.stringify(
					captainTurnControlBody("client_terminal_failure_resume"),
				),
			},
		);
		expect(JSON.parse(failedResponse.body)).toMatchObject({
			status: "failed",
			error: {
				code: "captain_resume_execution_failed",
				// The Turn keeps the model's own error instead of a generic sentence.
				message: "Deterministic retry provider failure.",
			},
		});
		const failedRetry = one<{ turn_id: string; status: string }>(
			failed.db,
			"SELECT turn_id, status FROM turns WHERE retry_of_turn_id=?",
			failed.captainTurn.turnId,
		);
		expect(failedRetry.status).toBe("failed");
		expect(
			one(
				failed.db,
				"SELECT status FROM turns WHERE turn_id=?",
				failedTail.input.turnId,
			),
		).toEqual({ status: "completed" });
		expect(failedAdapter.requests).toHaveLength(2);
		expect(
			failedAdapter.requests.map((request) => request.provenance.turn_id),
		).toEqual([failedRetry.turn_id, failedTail.input.turnId]);
		expect(
			countWhere(failed.db, "model_calls", "turn_id=?", failedRetry.turn_id),
		).toBe(1);
		expect(
			countWhere(
				failed.db,
				"model_calls",
				"turn_id=?",
				failedTail.input.turnId,
			),
		).toBe(1);
		expect(readDatabaseValidity(failed.db)).toEqual(VALID_DATABASE);

		const tailFailure = await interruptedCaptainRetryFixture("tail_failure");
		expect(tailFailure.recoveryEvidence).toEqual(
			expectedInterruptedCaptainRetryEvidence(tailFailure),
		);
		const failingTail = acceptedCaptain(
			admitCaptainUserMessageCommand(
				captainAuthority(tailFailure.db, "tail_failure", tailFailure.clock),
				captainInput(
					"client_tail_failure",
					"This tail fails independently after Resume succeeds.",
				),
			),
		);
		const tailFailureAdapter = countingAdapter("tail_failure", [
			textScript("retry_success", "Retry child succeeded."),
			failureScript("tail_failure", "Deterministic tail provider failure."),
		]);
		const tailFailureContext = await captainContext(
			tailFailure.db,
			tailFailureAdapter,
			"tail_failure",
			tailFailure.clock,
		);
		const successfulResume = await handleAppServerHttpMutationRequest(
			tailFailureContext,
			{
				method: "POST",
				path: `/sessions/${tailFailure.db.session.session_id}/captain-turns/${tailFailure.captainTurn.turnId}/resume`,
				body: JSON.stringify(captainTurnControlBody("client_tail_failure_resume")),
			},
		);
		expect(JSON.parse(successfulResume.body)).toMatchObject({
			status: "completed",
			command_type: "captain_turn.resume",
		});
		expect(
			one(
				tailFailure.db,
				"SELECT status FROM turns WHERE retry_of_turn_id=?",
				tailFailure.captainTurn.turnId,
			),
		).toEqual({ status: "completed" });
		expect(
			one(
				tailFailure.db,
				"SELECT status FROM turns WHERE turn_id=?",
				failingTail.input.turnId,
			),
		).toEqual({ status: "failed" });
		expect(
			one(
				tailFailure.db,
				`SELECT operation.outcome
				 FROM model_calls call JOIN operations operation
				   ON operation.operation_id=call.model_call_id
				 WHERE call.turn_id=?`,
				failingTail.input.turnId,
			),
		).toEqual({ outcome: "failure" });
		expect(tailFailureAdapter.requests).toHaveLength(2);
		expect(readDatabaseValidity(tailFailure.db)).toEqual(VALID_DATABASE);

		const uncertain = await interruptedCaptainRetryFixture(
			"persistence_uncertain",
		);
		expect(uncertain.recoveryEvidence).toEqual(
			expectedInterruptedCaptainRetryEvidence(uncertain),
		);
		const blockedTail = acceptedCaptain(
			admitCaptainUserMessageCommand(
				captainAuthority(uncertain.db, "persistence_uncertain", uncertain.clock),
				captainInput(
					"client_persistence_uncertain_tail",
					"This tail must remain blocked behind uncertain persistence.",
				),
			),
		);
		let armed = false;
		const uncertainDb: SessionDbHandle = {
			sqlite: uncertain.db.sqlite,
			session: uncertain.db.session,
			close: () => uncertain.db.close(),
			transaction: <T>(fn: (tx: StorageTransaction) => T) => {
				if (armed) {
					throw new Error("injected Captain terminal persistence uncertainty");
				}
				return uncertain.db.transaction(fn);
			},
			transactionImmediate: uncertain.db.transactionImmediate,
		};
		const uncertainAdapter = countingAdapter("persistence_uncertain", [
			textScript("must_not_run", "No provider request is expected."),
		]);
		const uncertainContext = await captainContext(
			uncertainDb,
			uncertainAdapter,
			"persistence_uncertain",
			uncertain.clock,
		);
		armed = true;
		const uncertainResponse = await handleAppServerHttpMutationRequest(
			uncertainContext,
			{
				method: "POST",
				path: `/sessions/${uncertain.db.session.session_id}/captain-turns/${uncertain.captainTurn.turnId}/resume`,
				body: JSON.stringify(
					captainTurnControlBody("client_persistence_uncertain_resume"),
				),
			},
		);
		expect(JSON.parse(uncertainResponse.body)).toMatchObject({
			status: "failed",
			error: {
				code: "captain_resume_execution_failed",
				message: expect.stringContaining("terminal persistence uncertainty"),
			},
		});
		const uncertainRetry = one<{ turn_id: string; status: string }>(
			uncertain.db,
			"SELECT turn_id, status FROM turns WHERE retry_of_turn_id=?",
			uncertain.captainTurn.turnId,
		);
		expect(uncertainRetry.status).toBe("queued");
		expect(
			one(
				uncertain.db,
				"SELECT status FROM commands WHERE command_id=?",
				blockedTail.input.commandId,
			),
		).toEqual({ status: "queued" });
		expect(
			countWhere(uncertain.db, "turns", "turn_id=?", blockedTail.input.turnId),
		).toBe(0);
		expect(uncertainAdapter.requests).toHaveLength(0);
		expect(readDatabaseValidity(uncertain.db)).toEqual(VALID_DATABASE);
	});

	it("startup continues later recovered Captain Turns after one durable terminal failure", async () => {
		const db = await openTempSessionDb();
		const clock = testClock();
		await ensureCaptainSessionFacts(db, undefined, clock);
		const adapter = countingAdapter("startup_outcome_classification", []);
		const context = await captainContext(
			db,
			adapter,
			"startup_outcome_classification",
			clock,
		);
		const service = context.captainInteractionService;
		if (!service) throw new Error("Captain startup recovery service is required.");
		const recovered: string[] = [];
		context.captainInteractionService = {
			...service,
			recoverTurn: async (turnId) => {
				recovered.push(turnId);
				return turnId === "turn_startup_terminal_failure"
					? {
							kind: "terminal" as const,
							turnId,
							status: "failed" as const,
							error: new Error("durable startup failure"),
						}
					: {
							kind: "terminal" as const,
							turnId,
							status: "completed" as const,
						};
			},
		};
		await resumeAppliedCaptainTurnsForStartup(context, [
			"turn_startup_terminal_failure",
			"turn_startup_later_success",
		]);
		expect(recovered).toEqual([
			"turn_startup_terminal_failure",
			"turn_startup_later_success",
		]);

		const stopped: string[] = [];
		context.captainInteractionService = {
			...service,
			recoverTurn: async (turnId) => {
				stopped.push(turnId);
				if (turnId === "turn_startup_unresolved") {
					return {
						kind: "unresolved" as const,
						turnId,
						status: "running",
						error: new Error("startup persistence remains uncertain"),
					};
				}
				return {
					kind: "terminal" as const,
					turnId,
					status: "failed" as const,
				};
			},
		};
		await expect(
			resumeAppliedCaptainTurnsForStartup(context, [
				"turn_startup_durable_failure",
				"turn_startup_unresolved",
				"turn_startup_must_not_run",
			]),
		).rejects.toThrow("startup persistence remains uncertain");
		expect(stopped).toEqual([
			"turn_startup_durable_failure",
			"turn_startup_unresolved",
		]);
		expect(adapter.requests).toHaveLength(0);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("4. executes the exact stored Model tool_call before issuing one follow-up Model request", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const captainTurn = await runningCaptainTurn(db, "stored_tool_call", clock);
		startModelCall(db, {
			model_call_id: "model_recovery_stored_tool",
			turn_id: captainTurn.turnId,
			provider_id: "fixture",
			model_id: "stored-response",
			created_at: clock(),
		});
		markOperationRunning(db, "model_recovery_stored_tool", clock);
		completeModelCall(db, {
			model_call_id: "model_recovery_stored_tool",
			responses: [
				{
					item_id: "item_recovery_stored_tool_call",
					item_kind: "tool_call",
					json_body: normalizedToolCall(
						"call_recovery_stored_graph_list",
						CAPTAIN_GRAPH_LIST_TOOL_ID,
						{},
					),
				},
			],
			stop_reason: "tool_calls",
			outcome: "success",
			terminal_at: clock(),
		});

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.captainTurnIds).toEqual([captainTurn.turnId]);
		const adapter = countingAdapter("stored_tool_call", [
			textScript("stored_tool_followup", "Stored call executed once."),
		]);
		const context = await captainContext(db, adapter, "stored_tool_call", clock);
		await context.captainInteractionService?.recoverTurn?.(captainTurn.turnId);

		expect(adapter.requests).toHaveLength(1);
		expect(countWhere(db, "model_calls", "turn_id=?", captainTurn.turnId)).toBe(2);
		expect(
			countWhere(
				db,
				"model_calls",
				"model_call_id=?",
				"model_recovery_stored_tool",
			),
		).toBe(1);
		expect(
			countWhere(
				db,
				"tool_invocations",
				"source_tool_call_item_id=?",
				"item_recovery_stored_tool_call",
			),
		).toBe(1);
		expect(
			one(
				db,
				`SELECT operation.operation_status, operation.outcome
				 FROM tool_invocations tool JOIN operations operation
				   ON operation.operation_id=tool.tool_invocation_id
				 WHERE tool.source_tool_call_item_id=?`,
				"item_recovery_stored_tool_call",
			),
		).toEqual({ operation_status: "finished", outcome: "success" });
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id=?", captainTurn.turnId),
		).toEqual({ status: "completed" });
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("5. never repeats a Tool whose side effect preceded durable result persistence", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const captainTurn = await runningCaptainTurn(db, "tool_side_effect_unknown", clock);
		const tool = startStoredToolBatch(db, captainTurn.turnId, "side_effect", [
			{ toolId: "tool:file.write", argumentsJson: { path: "effect.txt" } },
		])[0]!;
		markOperationRunning(db, tool.toolInvocationId, clock);
		const marker = join(db.session.project_root, "effect.txt");
		writeFileSync(marker, "external-side-effect-once\n", { flag: "wx" });

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.crashedOperationIds).toEqual([tool.toolInvocationId]);
		expectNoOrphanAsyncSources(db, recovery);
		expect(readFileSync(marker, "utf8")).toBe("external-side-effect-once\n");
		expect(
			readInterruptedUnknownClosure(db, {
				operationId: tool.toolInvocationId,
				turnIds: [captainTurn.turnId],
			}),
		).toEqual(
			expectedRecoveryClosure({
				operation: {
					operationId: tool.toolInvocationId,
					status: "crashed",
					outcome: "unknown",
				},
				turns: [{ turnId: captainTurn.turnId, status: "interrupted" }],
			}),
		);
		const rejection = await attemptCaptainResume(
			db,
			captainTurn.turnId,
			"unknown_tool",
			clock,
		);
		expect(summarizeFailedCaptainControl(rejection.result)).toEqual({
			status: "failed",
			errorCode: "retry_boundary_missing",
		});
		expect(rejection.afterFacts).toEqual(rejection.beforeFacts);
		expect(() =>
			completeToolInvocation(db, {
				tool_invocation_id: tool.toolInvocationId,
				outcome: "success",
				result: { repeated: true },
			}),
		).toThrow("tool_completion_fenced");
		expect(readFileSync(marker, "utf8")).toBe("external-side-effect-once\n");
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("6. preserves a renamed Artifact destination, cleans only exact staging, and publishes idempotently", async () => {
		const rootDirectory = mkdtempSync(
			join(tmpdir(), "nimblings-phase3-artifact-recovery-"),
		);
		ownedTemporaryRoots.push(rootDirectory);
		const sessionId = "session_phase3_artifact_recovery";
		let opened = await openSessionDb({
			session_id: sessionId,
			project_root: rootDirectory,
			state_dir: rootDirectory,
		});
		let db = opened.db;
		ownedDbHandles.push(db);
		const clock = testClock();
		const firstOwner = await runningCaptainTurn(db, "artifact_crash_owner", clock);
		startModelCall(db, {
			model_call_id: "model_artifact_crash_owner",
			turn_id: firstOwner.turnId,
			provider_id: "fixture",
			model_id: "artifact-owner",
			created_at: clock(),
		});
		markOperationRunning(db, "model_artifact_crash_owner", clock);
		await closeOwnedDb(db);

		const bytes = "durable-artifact-bytes\n";
		const childSource = `
			const storage = await import("./src/storage/index.ts");
			const artifactOwner = await import("./src/storage/operations/executionArtifactFactOwner.ts");
			const opened = await storage.openSessionDb(${JSON.stringify({
				session_id: sessionId,
				project_root: rootDirectory,
				state_dir: rootDirectory,
				create_if_missing: false,
			})});
			opened.db.transactionImmediate((tx) => {
				storage.setArtifactStoreFailureInjectorForTesting(tx, (point) => {
					if (point === "after_rename_before_sql_commit") process.exit(73);
				});
				artifactOwner.publishArtifactInTx(tx, {
					artifact_id: "artifact_crash_window",
					artifact_kind: "phase3_recovery",
					mime: "text/plain",
					bytes: new TextEncoder().encode(${JSON.stringify(bytes)}),
					storage_preference: "file",
					links: [{ operation_id: "model_artifact_crash_owner", role: "model.provider.response", ordinal: 0 }],
					created_at: ${JSON.stringify(RECOVERY_TIME)},
				});
			});
			process.exit(91);
		`;
		const child = spawnSync(process.execPath, ["-e", childSource], {
			env: { ...process.env },
			cwd: process.cwd(),
			encoding: "utf8",
		});
		console.info(
			`phase3_artifact_crash_subprocess pid=${child.pid ?? "unknown"} exit=${child.status ?? "signal"}`,
		);
		expect(child.status, child.stderr).toBe(73);

		const artifactDirectory = join(ensureWorkspaceStoragePaths(rootDirectory).sessionArtifactsDir(sessionId),
			"cr",
		);
		const finalPath = join(artifactDirectory, "artifact_crash_window.artifact");
		expect(readFileSync(finalPath, "utf8")).toBe(bytes);
		const exactStaging = `${finalPath}.4242.11111111-1111-4111-8111-111111111111.tmp`;
		const uncertainStaging = `${finalPath}.4242.not-a-uuid.tmp`;
		writeFileSync(exactStaging, "exact abandoned staging");
		writeFileSync(uncertainStaging, "uncertain bytes");

		opened = await openSessionDb({
			session_id: sessionId,
			project_root: rootDirectory,
			state_dir: rootDirectory,
			create_if_missing: false,
		});
		db = opened.db;
		ownedDbHandles.push(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.removedArtifactStagingPaths).toEqual([exactStaging]);
		expect(existsSync(exactStaging)).toBe(false);
		expect(readFileSync(uncertainStaging, "utf8")).toBe("uncertain bytes");
		expect(readFileSync(finalPath, "utf8")).toBe(bytes);
		expect(count(db, "artifacts")).toBe(0);
		expect(count(db, "artifact_links")).toBe(0);

		const secondOwner = runningOrdinaryTurn(db, "artifact_retry_owner", clock);
		startModelCall(db, {
			model_call_id: "model_artifact_retry_owner",
			turn_id: secondOwner.turnId,
			provider_id: "fixture",
			model_id: "artifact-retry-owner",
			created_at: clock(),
		});
		markOperationRunning(db, "model_artifact_retry_owner", clock);
		const published = publishArtifact(db, {
			artifact_id: "artifact_crash_window",
			artifact_kind: "phase3_recovery",
			mime: "text/plain",
			bytes: new TextEncoder().encode(bytes),
			storage_preference: "file",
			links: [
				{
					operation_id: "model_artifact_retry_owner",
					role: "model.provider.response",
					ordinal: 0,
				},
			],
			created_at: clock(),
		});
		expect(published.artifact_id).toBe("artifact_crash_window");
		expect(readFileSync(finalPath, "utf8")).toBe(bytes);
		expect(count(db, "artifacts")).toBe(1);
		expect(count(db, "artifact_links")).toBe(1);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("7. preserves waiting_input identity and accepts one later answer", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const captainTurn = await runningCaptainTurn(db, "waiting_input", clock);
		const request = startInputRequest(db, {
			tool_invocation_id: "input_recovery_pending",
			direct: {
				turn_id: captainTurn.turnId,
				input: { prompt: "Approve recovery?" },
			},
			created_at: clock(),
		});
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id=?", captainTurn.turnId),
		).toEqual({ status: "waiting_input" });

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.waitingInputRequestIds).toEqual([request.input_request_id]);
		expect(recovery.crashedOperationIds).toEqual([]);
		expect(
			countWhere(
				db,
				"events",
				"event_type='turn.interrupted_retryable' AND subject_id=?",
				captainTurn.turnId,
			),
		).toBe(0);
		const rejection = await attemptCaptainResume(
			db,
			captainTurn.turnId,
			"pending_input",
			clock,
		);
		expect(summarizeFailedCaptainControl(rejection.result)).toEqual({
			status: "failed",
			errorCode: "turn_recovery_stale",
		});
		expect(rejection.afterFacts).toEqual(rejection.beforeFacts);
		expect(
			one(
				db,
				`SELECT request.status AS request_status,
				        operation.operation_status, operation.outcome
				 FROM input_requests request JOIN operations operation
				   ON operation.operation_id=request.input_request_id
				 WHERE request.input_request_id=?`,
				request.input_request_id,
			),
		).toEqual({
			request_status: "pending",
			operation_status: "running",
			outcome: null,
		});
		const answered = submitCommand(db, {
			client_command_id: "client_recovery_input_answer",
			command_type: "input.answer",
			input_request_id: request.input_request_id,
			answer: "approved",
			now: clock(),
		});
		expect(answered).toMatchObject({
			kind: "accepted",
			command: { status: "applied" },
		});
		expect(
			submitCommand(db, {
				client_command_id: "client_recovery_input_answer",
				command_type: "input.answer",
				input_request_id: request.input_request_id,
				answer: "approved",
				now: clock(),
			}),
		).toMatchObject({ kind: "idempotent" });
		expect(
			one(
				db,
				`SELECT request.status AS request_status,
				        operation.operation_status, operation.outcome
				 FROM input_requests request JOIN operations operation
				   ON operation.operation_id=request.input_request_id
				 WHERE request.input_request_id=?`,
				request.input_request_id,
			),
		).toEqual({
			request_status: "answered",
			operation_status: "finished",
			outcome: "success",
		});
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id=?", captainTurn.turnId),
		).toEqual({ status: "queued" });
		expect(
			countWhere(
				db,
				"events",
				"event_type='input_request.answered' AND subject_id=?",
				request.input_request_id,
			),
		).toBe(1);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("7b. cancels a lost standalone question once, but preserves a Flow question until explicit Stop", async () => {
		let standaloneDb = await openTempSessionDb();
		const standaloneClock = testClock();
		prepareSessionRuntimeStartup(standaloneDb,standaloneClock());
		const standalone = await runningCaptainTurn(
			standaloneDb,
			"pending_input_cancel_standalone",
			standaloneClock,
		);
		const standaloneOperations = startManagedShellAndInputRequest(
			standaloneDb,
			standalone.turnId,
			"pending_input_cancel_standalone",
			standaloneClock,
		);

		standaloneDb = await reopenTempSessionDb(standaloneDb);
		prepareSessionRuntimeStartup(standaloneDb,standaloneClock());
		const standaloneRecovery = recoverWithReopenReport(standaloneDb,standaloneClock);
		expect(readSessionReopenReportsSync(standaloneDb,{include_resolved:true}).reports.flatMap(row=>row.sections.flatMap(section=>section.items)).filter(item=>item.kind==="pending_questionnaire")).toEqual([]);
		expect(standaloneRecovery.interruptedTurnIds).toEqual([standalone.turnId]);
		expect(standaloneRecovery.interruptedFlowRunIds).toEqual([]);
		expect(standaloneRecovery.crashedOperationIds).toEqual([
			standaloneOperations.triggerOperationId,
		]);
		expect(
			readRecoveredInputCancellation(
				standaloneDb,
				standaloneOperations.inputRequestId,
			),
		).toEqual(RECOVERED_INPUT_CANCELLATION);
		const standaloneAfterFirstRecovery = readRecoveryFactSnapshot(
			standaloneDb,
			{
				providerRequests: 0,
			},
		);
		recoverSessionStartup({ db: standaloneDb, now: standaloneClock });
		expect(
			readRecoveredInputCancellation(
				standaloneDb,
				standaloneOperations.inputRequestId,
			),
		).toEqual(RECOVERED_INPUT_CANCELLATION);
		expect(
			readRecoveryFactSnapshot(standaloneDb, { providerRequests: 0 }),
		).toEqual(standaloneAfterFirstRecovery);
		expect(readDatabaseValidity(standaloneDb)).toEqual(VALID_DATABASE);

		let flowDb = await openTempSessionDb();
		const flowRunClock = testClock();
		await ensureCaptainSessionFacts(flowDb,undefined,flowRunClock);
		prepareSessionRuntimeStartup(flowDb, flowRunClock());
		const flowRun = await runningFlowAINodeTurn(
			flowDb,
			"pending_input_cancel_flow",
			flowRunClock,
		);
		const flowOperations = startManagedShellAndInputRequest(
			flowDb,
			flowRun.turnId,
			"pending_input_cancel_flow",
			flowRunClock,
		);

		flowDb = await reopenTempSessionDb(flowDb);
		prepareSessionRuntimeStartup(flowDb, flowRunClock());
		const flowRecovery = recoverWithReopenReport(flowDb,flowRunClock);
		expect(readSessionReopenReportsSync(flowDb,{include_resolved:true}).reports.flatMap(row=>row.sections.flatMap(section=>section.items)).find(item=>item.object_id===flowOperations.inputRequestId)).toMatchObject({kind:"pending_questionnaire",current:{state:"open"}});
		// A durable question is not a half-executed node: the host pause preserves
		// its identity, even though a separate command's outcome became unknown.
		expect(flowRecovery.interruptedTurnIds).toEqual([]);
		expect(flowRecovery.interruptedNodeRunIds).toEqual([]);
		expect(flowRecovery.interruptedFlowRunIds).toEqual([flowRun.flowRunId]);
		expectHostReopenPause(flowDb, flowRun.flowRunId, []);
		expect(flowRecovery.waitingInputRequestIds).toEqual([flowOperations.inputRequestId]);
		expect(flowRecovery.crashedOperationIds).toEqual([flowOperations.triggerOperationId]);
		expect(readRecoveredInputCancellation(flowDb, flowOperations.inputRequestId)).toEqual({
			request: { status: "pending", operationStatus: "running", outcome: null },
			events: [{ eventType: "input_request.created", payloadJson: "{}" }],
		});
		const flowAfterFirstRecovery = readRecoveryFactSnapshot(flowDb, { providerRequests: 0 });
		recoverSessionStartup({ db: flowDb, now: flowRunClock });
		expect(readRecoveryFactSnapshot(flowDb, { providerRequests: 0 })).toEqual(flowAfterFirstRecovery);

		// Keep the original exact-cancellation check on the current product action
		// that actually ends this Flow, rather than pretending reopen authorizes it.
		const stop = { command_type: "flow.stop" as const, client_command_id: "pending_input_flow_stop", flow_run_id: flowRun.flowRunId };
		expect(submitCommand(flowDb, { ...stop, now: flowRunClock() })).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		const stoppedQuestion = {
			...RECOVERED_INPUT_CANCELLATION,
			request: { status: "cancelled", operationStatus: "finished", outcome: "cancelled" },
		};
		expect(readRecoveredInputCancellation(flowDb, flowOperations.inputRequestId)).toEqual(stoppedQuestion);
		const afterStop = readRecoveryFactSnapshot(flowDb, { providerRequests: 0 });
		expect(submitCommand(flowDb, { ...stop, now: flowRunClock() })).toMatchObject({ kind: "idempotent" });
		recoverSessionStartup({ db: flowDb, now: flowRunClock });
		expect(readRecoveredInputCancellation(flowDb, flowOperations.inputRequestId)).toEqual(stoppedQuestion);
		expect(readRecoveryFactSnapshot(flowDb, { providerRequests: 0 })).toEqual(afterStop);
		expect(readDatabaseValidity(flowDb)).toEqual(VALID_DATABASE);
	});

	it("8. reconstructs Agent admission and settles a parent waiting_agent exactly once", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const captainTurn = await runningCaptainTurn(db, "waiting_agent", clock);
		const child = createActorConversation(db, {
			actor_id: "actor_recovery_child",
			actor_kind: "ordinary",
			parent_actor_id: CAPTAIN_ACTOR_ID,
			conversation_id: "conversation_recovery_child",
			created_at: clock(),
		});
		const spawnTool = startStoredToolBatch(db, captainTurn.turnId, "agent_spawn", [
			{
				toolId: "tool:agent.spawn",
				argumentsJson: {
					prompt: "Return the recovered child handoff.",
					target: { kind: "agent", actor_id: child.actor_id },
				},
			},
		])[0]!;
		markOperationRunning(db, spawnTool.toolInvocationId, clock);
		const spawned = spawnAgentChild(db, {
			agent_spawn_id: spawnTool.toolInvocationId,
			child_actor_id: child.actor_id,
			child_turn_id: "turn_recovery_child",
			child_input_item_id: "item_recovery_child_input",
			input: {
				kind: "agent.spawn_input",
				text: "Return the recovered child handoff.",
			},
			created_at: clock(),
		});
		expect(spawned).toEqual({
			kind: "spawned",
			child_turn_id: "turn_recovery_child",
		});
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id=?", captainTurn.turnId),
		).toEqual({ status: "waiting_agent" });

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.agentTurnIds).toEqual(["turn_recovery_child"]);
		expectNoOrphanAsyncSources(db, recovery);
		const adapter = countingAdapter("waiting_agent", [
			textScript("agent_child_recovered", "Recovered child handoff."),
		]);
		const services = createAINodeExecutionServices({
			teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("agent-recovery-runtime"),
			now: clock,
			model: { provider_id: adapter.id, model_id: "recovered-agent" },
			adapter,
			captainEffectivePolicy: createCaptainEffectivePolicy(),
		});
		await services.agentRuntime.drainReadyTurns();

		expect(adapter.requests).toHaveLength(1);
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id='turn_recovery_child'"),
		).toEqual({ status: "completed" });
		expect(
			one(
				db,
				"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
				spawnTool.toolInvocationId,
			),
		).toEqual({ operation_status: "finished", outcome: "success" });
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id=?", captainTurn.turnId),
		).toEqual({ status: "queued" });
		expect(countWhere(db, "turns", "turn_id='turn_recovery_child'")).toBe(1);
		expect(
			countWhere(
				db,
				"tool_invocations",
				"tool_invocation_id=?",
				spawnTool.toolInvocationId,
			),
		).toBe(1);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);

		let unknownChildDb = await openTempSessionDb();
		const unknownChildClock = testClock();
		const unknownChildParent = await runningCaptainTurn(
			unknownChildDb,
			"unknown_child_model",
			unknownChildClock,
		);
		const unknownChildActor = createActorConversation(unknownChildDb, {
			actor_id: "actor_recovery_unknown_child",
			actor_kind: "ordinary",
			parent_actor_id: CAPTAIN_ACTOR_ID,
			conversation_id: "conversation_recovery_unknown_child",
			created_at: unknownChildClock(),
		});
		const unknownSpawn = startStoredToolBatch(
			unknownChildDb,
			unknownChildParent.turnId,
			"unknown_child_spawn",
			[
				{
					toolId: "tool:agent.spawn",
					argumentsJson: {
						prompt: "Start the child before process loss.",
						target: { kind: "agent", actor_id: unknownChildActor.actor_id },
					},
				},
			],
		)[0]!;
		markOperationRunning(
			unknownChildDb,
			unknownSpawn.toolInvocationId,
			unknownChildClock,
		);
		spawnAgentChild(unknownChildDb, {
			agent_spawn_id: unknownSpawn.toolInvocationId,
			child_actor_id: unknownChildActor.actor_id,
			child_turn_id: "turn_recovery_unknown_child",
			child_input_item_id: "item_recovery_unknown_child_input",
			input: {
				kind: "agent.spawn_input",
				text: "Start the child before process loss.",
			},
			created_at: unknownChildClock(),
		});
		startTurn(
			unknownChildDb,
			"turn_recovery_unknown_child",
			unknownChildClock(),
		);
		startModelCall(unknownChildDb, {
			model_call_id: "model_recovery_unknown_child",
			turn_id: "turn_recovery_unknown_child",
			provider_id: "fixture",
			model_id: "unknown-child-provider-call",
			created_at: unknownChildClock(),
		});
		markOperationRunning(
			unknownChildDb,
			"model_recovery_unknown_child",
			unknownChildClock,
		);

		unknownChildDb = await reopenTempSessionDb(unknownChildDb);
		const unknownChildRecovery = recoverSessionStartup({
			db: unknownChildDb,
			now: unknownChildClock,
		});
		expect(unknownChildRecovery.crashedOperationIds).toEqual([
			"model_recovery_unknown_child",
			unknownSpawn.toolInvocationId,
		]);
		expect(
			readInterruptedUnknownClosure(unknownChildDb, {
				operationId: "model_recovery_unknown_child",
				turnIds: [unknownChildParent.turnId, "turn_recovery_unknown_child"],
			}),
		).toEqual(
			expectedRecoveryClosure({
				operation: {
					operationId: "model_recovery_unknown_child",
					status: "crashed",
					outcome: "unknown",
				},
				turns: [
					{ turnId: unknownChildParent.turnId, status: "interrupted" },
					{ turnId: "turn_recovery_unknown_child", status: "interrupted" },
				],
			}),
		);
		const rejection = await attemptCaptainResume(
			unknownChildDb,
			unknownChildParent.turnId,
			"unknown_child",
			unknownChildClock,
		);
		expect(summarizeFailedCaptainControl(rejection.result)).toEqual({
			status: "failed",
			errorCode: "retry_boundary_missing",
		});
		expect(rejection.afterFacts).toEqual(rejection.beforeFacts);
		expect(readDatabaseValidity(unknownChildDb)).toEqual(VALID_DATABASE);
	});

	it("9. reconstructs waiting_tool and terminally classifies its unresolved Tool", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const captainTurn = await runningCaptainTurn(db, "waiting_tool", clock);
		const tool = startStoredToolBatch(db, captainTurn.turnId, "waiting_tool", [
			{ toolId: "tool:fixture.pending", argumentsJson: { ordinal: 1 } },
		])[0]!;
		markOperationRunning(db, tool.toolInvocationId, clock);
		expect(
			one(db, "SELECT status FROM turns WHERE turn_id=?", captainTurn.turnId),
		).toEqual({ status: "waiting_tool" });

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.crashedOperationIds).toEqual([tool.toolInvocationId]);
		expect(
			readInterruptedUnknownClosure(db, {
				operationId: tool.toolInvocationId,
				turnIds: [captainTurn.turnId],
			}),
		).toEqual(
			expectedRecoveryClosure({
				operation: {
					operationId: tool.toolInvocationId,
					status: "crashed",
					outcome: "unknown",
				},
				turns: [{ turnId: captainTurn.turnId, status: "interrupted" }],
			}),
		);
		expect(
			countWhere(
				db,
				"conversation_items",
				"item_kind='tool_result' AND producer_turn_id=?",
				captainTurn.turnId,
			),
		).toBe(0);
		const rejection = await attemptCaptainResume(
			db,
			captainTurn.turnId,
			"unknown_tool_waiting",
			clock,
		);
		expect(summarizeFailedCaptainControl(rejection.result)).toEqual({
			status: "failed",
			errorCode: "retry_boundary_missing",
		});
		expect(rejection.afterFacts).toEqual(rejection.beforeFacts);
		expect(() =>
			completeToolInvocation(db, {
				tool_invocation_id: tool.toolInvocationId,
				outcome: "failure",
				error: { code: "late_failure" },
			}),
		).toThrow("tool_completion_fenced");
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("10. crashes a nonterminal managed Shell as unknown and fences its late exit", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const captainTurn = await runningCaptainTurn(db, "managed_shell", clock);
		const origin = startStoredToolBatch(db, captainTurn.turnId, "shell_origin", [
			{ toolId: "tool:shell.exec", argumentsJson: { command: "fixture" } },
		])[0]!;
		markOperationRunning(db, origin.toolInvocationId, clock);
		completeTestModelToolInvocation(db, {
			tool_invocation_id: origin.toolInvocationId,
			outcome: "success",
			tool_result: {
				ok: true,
				summary: "Started the managed Shell process.",
				structured: {
					mode: "background",
					process_ref: "process_recovery_running",
				},
			},
			terminal_at: clock(),
		});
		startManagedShell(db, {
			process_ref: "process_recovery_running",
			origin_tool_invocation_id: origin.toolInvocationId,
			command: "fixture-managed-shell",
			cwd: db.session.project_root,
			created_at: clock(),
		});
		markManagedShellRunning(db, "process_recovery_running", {
			readiness: { kind: "process_started" },
			started_at: clock(),
		});

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.crashedOperationIds).toEqual(["process_recovery_running"]);
		// Epoch-less storage recovery preserves its legacy contract and invents no report.
		expect(readSessionReopenReportsSync(db,{include_resolved:true}).reports).toEqual([]);
		expectNoOrphanAsyncSources(db, recovery);
		expect(
			readInterruptedUnknownClosure(db, {
				operationId: "process_recovery_running",
				turnIds: [captainTurn.turnId],
			}),
		).toEqual(
			expectedRecoveryClosure({
				operation: {
					operationId: "process_recovery_running",
					status: "crashed",
					outcome: "unknown",
				},
				turns: [{ turnId: captainTurn.turnId, status: "interrupted" }],
			}),
		);
		const rejection = await attemptCaptainResume(
			db,
			captainTurn.turnId,
			"unknown_shell",
			clock,
		);
		expect(summarizeFailedCaptainControl(rejection.result)).toEqual({
			status: "failed",
			errorCode: "retry_boundary_missing",
		});
		expect(rejection.afterFacts).toEqual(rejection.beforeFacts);
		expect(() =>
			completeManagedShell(db, {
				process_ref: "process_recovery_running",
				outcome: "success",
				exit_code: 0,
			}),
		).toThrow("shell_completion_fenced");
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("11. preserves a failed AINode after reopen and Restart creates a fresh Run and anonymous Conversation", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		const failed = await createFailedRecoveryFlow(db, "failed_reopen", clock);
		const before = readInterruptedUnknownClosure(db, {
			turnIds: [failed.failedTurnId],
			nodeRunIds: [failed.failedNodeRunId],
			flowRunIds: [failed.flowRunId],
		});
		expect(before).toEqual(expectedRecoveryClosure({
			turns: [{ turnId: failed.failedTurnId, status: "failed" }],
			nodeRuns: [{ nodeRunId: failed.failedNodeRunId, status: "failed" }],
			flowRuns: [{ flowRunId: failed.flowRunId, status: "failed" }],
			events: { flowRunTerminal: 1 },
		}));
		const oldTurn = one<{ conversation_id: string }>(db,
			"SELECT conversation_id FROM turns WHERE turn_id=?", failed.failedTurnId);

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.interruptedFlowRunIds).toEqual([]);
		expect(recovery.flowRunIds).not.toContain(failed.flowRunId);
		const adapter = countingAdapter("failed_reopen_restart", [{
			script_id: "restart_complete",
			events: [{ kind: "tool_call_completed", tool_call: {
				tool_call_id: "call_failed_reopen_restart_complete",
				tool_id: "tool:ai_node.complete",
				arguments_json: { text: "Restart completed in a new Run." },
			} }],
		}]);
		const services = recoveryFlowServices(db, "failed_reopened", clock, adapter);

		expect(adapter.requests).toHaveLength(0);
		expect(readInterruptedUnknownClosure(db, {
			turnIds: [failed.failedTurnId], nodeRunIds: [failed.failedNodeRunId], flowRunIds: [failed.flowRunId],
		})).toEqual(before);

		const restarted = await services.executionControlService.restartFlowRun({
			flowRunId: failed.flowRunId,
			clientCommandId: "client_failed_reopen_restart",
			requestedBy: { actorId: CAPTAIN_ACTOR_ID },
		});
		expect(restarted).toMatchObject({ status: "completed", targetStatus: "queued" });
		const freshFlow = one<{ applied_flow_run_id: string; graph_snapshot_id: string }>(db,
			`SELECT command.applied_flow_run_id, flow.graph_snapshot_id
			 FROM commands command JOIN flow_runs flow ON flow.flow_run_id=command.applied_flow_run_id
			 WHERE command.command_id=?`, restarted.commandId);
		expect(freshFlow.applied_flow_run_id).not.toBe(failed.flowRunId);
		expect(freshFlow.graph_snapshot_id).toBe(failed.graphSnapshotId);
		expect(await services.drainSchedulerUntilIdle({ flowRunId: freshFlow.applied_flow_run_id }))
			.toMatchObject({ terminalStatus: "succeeded" });
		const fresh = one<{ node_run_id: string; attempt: number; turn_id: string; conversation_id: string }>(db,
			`SELECT node.node_run_id, node.attempt, turn.turn_id, turn.conversation_id
			 FROM node_runs node JOIN turns turn ON turn.node_run_id=node.node_run_id
			 WHERE node.flow_run_id=? AND node.graph_node_id='recoverable'`, freshFlow.applied_flow_run_id);
		expect(fresh.attempt).toBe(1);
		expect(fresh.node_run_id).not.toBe(failed.failedNodeRunId);
		expect(fresh.turn_id).not.toBe(failed.failedTurnId);
		expect(fresh.conversation_id).not.toBe(oldTurn.conversation_id);
		expect(adapter.requests).toHaveLength(1);
		expect(readInterruptedUnknownClosure(db, {
			turnIds: [failed.failedTurnId], nodeRunIds: [failed.failedNodeRunId], flowRunIds: [failed.flowRunId],
		})).toEqual(before);
		expect(countWhere(db, "node_runs", "flow_run_id=? AND graph_node_id='recoverable'", failed.flowRunId)).toBe(1);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("12. pauses a restarted Run at a real Model boundary and preserves exact-Snapshot Restart after Stop", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		prepareSessionRuntimeStartup(db, clock());
		const failed = await createFailedRecoveryFlow(db, "active_restart", clock);
		const services = recoveryFlowServices(db, "active_restart", clock, undefined, (boundary) => {
			if (boundary.kind === "model_call") {
				throw new ExecutionIntentionalYieldError("restart_model_boundary");
			}
		});
		const firstRestart = await services.executionControlService.restartFlowRun({
			flowRunId: failed.flowRunId,
			clientCommandId: "client_active_restart",
			requestedBy: { actorId: CAPTAIN_ACTOR_ID },
		});
		expect(firstRestart.status).toBe("completed");
		const activeFlowRunId = one<{ applied_flow_run_id: string }>(db,
			"SELECT applied_flow_run_id FROM commands WHERE command_id=?", firstRestart.commandId).applied_flow_run_id;
		expect(activeFlowRunId).not.toBe(failed.flowRunId);
		await expect(services.flowRuntimeService.kick({ flowRunId: activeFlowRunId }))
			.rejects.toBeInstanceOf(ExecutionIntentionalYieldError);
		const active = one<{ node_run_id: string; turn_id: string; model_call_id: string }>(db,
			`SELECT node.node_run_id, turn.turn_id, call.model_call_id FROM node_runs node
			 JOIN turns turn ON turn.node_run_id=node.node_run_id
			 JOIN model_calls call ON call.turn_id=turn.turn_id
			 WHERE node.flow_run_id=? AND node.graph_node_id='recoverable'`, activeFlowRunId);

		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db, clock());
		const recovery = recoverWithReopenReport(db,clock);
		expect(readSessionReopenReportsSync(db,{include_resolved:true}).reports.flatMap(row=>row.sections.flatMap(section=>section.items)).filter(item=>item.kind==="paused_flow").map(item=>item.object_id)).toEqual([activeFlowRunId]);
		expect(recovery.interruptedNodeRunIds).toContain(active.node_run_id);
		expect(recovery.interruptedFlowRunIds).toEqual([activeFlowRunId]);
		expectHostReopenPause(db, activeFlowRunId, [active.node_run_id]);
		expect(readInterruptedUnknownClosure(db, {
			operationId: active.model_call_id, turnIds: [active.turn_id],
			nodeRunIds: [active.node_run_id], flowRunIds: [activeFlowRunId],
		})).toEqual(expectedRecoveryClosure({
			operation: { operationId: active.model_call_id, status: "crashed", outcome: "unknown" },
			turns: [{ turnId: active.turn_id, status: "interrupted" }],
			nodeRuns: [{ nodeRunId: active.node_run_id, status: "interrupted" }],
			flowRuns: [{ flowRunId: activeFlowRunId, status: "paused" }],
		}));
		expect(() => startNodeRun(db, active.node_run_id, clock())).toThrow("node_dispatch_fenced");
		const reopenedServices = recoveryFlowServices(db, "active_restart_reopened", clock);
		// A host cut pauses the existing Run; only explicit Stop makes it terminal and Restartable.
		expect(await reopenedServices.executionControlService.cancelFlowRun({
			flowRunId: activeFlowRunId,
			clientCommandId: "client_active_restart_stop",
			requestedBy: { actorId: CAPTAIN_ACTOR_ID },
		})).toMatchObject({ status: "completed", targetStatus: "cancelled" });
		const restarted = await reopenedServices.executionControlService.restartFlowRun({
			flowRunId: activeFlowRunId,
			clientCommandId: "client_active_restart_again",
			requestedBy: { actorId: CAPTAIN_ACTOR_ID },
		});
		expect(restarted).toMatchObject({ status: "completed", targetStatus: "queued" });
		const freshFlow = one<{ applied_flow_run_id: string; graph_snapshot_id: string }>(db,
			`SELECT command.applied_flow_run_id, flow.graph_snapshot_id
			 FROM commands command JOIN flow_runs flow ON flow.flow_run_id=command.applied_flow_run_id
			 WHERE command.command_id=?`, restarted.commandId);
		expect(freshFlow.applied_flow_run_id).not.toBe(activeFlowRunId);
		expect(freshFlow.applied_flow_run_id).not.toBe(failed.flowRunId);
		expect(freshFlow.graph_snapshot_id).toBe(failed.graphSnapshotId);
		for (const { flowRunId: flowRunId, status } of [
			{ flowRunId: failed.flowRunId, status: "failed" },
			{ flowRunId: activeFlowRunId, status: "cancelled" },
		]) {
			expect(one(db, "SELECT status FROM flow_runs WHERE flow_run_id=?", flowRunId)).toEqual({ status });
			expect(countWhere(db, "events", "event_type='flow_run.terminal' AND subject_id=?", flowRunId)).toBe(1);
		}
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("13. restores Teammate FIFO by turn_ordinal in one Conversation with at most one running Turn", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		await ensureCaptainSessionFacts(db, undefined, clock);
		const firstActor = createActorConversation(db, {
			actor_id: "actor_recovery_teammate_first",
			actor_kind: "teammate",
			parent_actor_id: CAPTAIN_ACTOR_ID,
			teammate_id: "recovery_teammate",
			conversation_id: "conversation_recovery_teammate_first",
			created_at: clock(),
		});
		const turns = db.transaction((tx) => {
			const firstItem = appendAcceptedItemInTx(tx, {
				item_id: "item_recovery_teammate_first",
				conversation_id: firstActor.conversation_id,
				item_kind: "user_input",
				text_body: "First Teammate Turn.",
				created_at: clock(),
			});
			const first = createTurnInTx(tx, {
				turn_id: "turn_recovery_teammate_first",
				conversation_id: firstActor.conversation_id,
				input_item_id: firstItem.item_id,
				actor_id: firstActor.actor_id,
				execution_teammate_id: "recovery_teammate",
				created_at: clock(),
			});
			const secondItem = appendAcceptedItemInTx(tx, {
				item_id: "item_recovery_teammate_second",
				conversation_id: firstActor.conversation_id,
				item_kind: "user_input",
				text_body: "Second Teammate Turn.",
				created_at: clock(),
			});
			const second = createTurnInTx(tx, {
				turn_id: "turn_recovery_teammate_second",
				conversation_id: firstActor.conversation_id,
				input_item_id: secondItem.item_id,
				actor_id: firstActor.actor_id,
				execution_teammate_id: "recovery_teammate",
				created_at: clock(),
			});
			return { first, second };
		});
		const firstOrdinal = one<{ turn_ordinal: number }>(db,
			"SELECT turn_ordinal FROM turns WHERE turn_id=?", turns.first.turn_id).turn_ordinal;
		const secondOrdinal = one<{ turn_ordinal: number }>(db,
			"SELECT turn_ordinal FROM turns WHERE turn_id=?", turns.second.turn_id).turn_ordinal;
		expect(firstOrdinal).toBeLessThan(secondOrdinal);
		expect(countWhere(db, "conversations", "owner_actor_id=? AND closed_at IS NULL", firstActor.actor_id)).toBe(1);

		db = await reopenTempSessionDb(db);
		recoverSessionStartup({ db, now: clock });
		const registry = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "recovery_teammate",
				name: "Recovery Teammate",
				description: "Teammate FIFO restart fixture.",
				prompt: "Complete one Turn at a time.",
			}),
		]).registry;
		const lane = createTeammateTurnLane({
			db,
			teammateRegistry: registry,
			projectRoot: db.session.project_root,
			now: clock,
		});
		await expect(lane.acquire(turns.second.turn_id)).resolves.toEqual({
			kind: "queued",
			turnId: turns.second.turn_id,
			teammateId: "recovery_teammate",
			aheadTurnId: turns.first.turn_id,
		});
		await expect(lane.acquire(turns.first.turn_id)).resolves.toMatchObject({
			kind: "acquired",
			turnId: turns.first.turn_id,
			teammateId: "recovery_teammate",
		});
		await expect(lane.acquire(turns.second.turn_id)).resolves.toMatchObject({
			kind: "queued",
			aheadTurnId: turns.first.turn_id,
		});
		expect(activeTeammateTurnCount(db, "recovery_teammate")).toBe(1);
		terminalizeTurn(db, {
			turn_id: turns.first.turn_id,
			status: "completed",
			terminal_at: clock(),
		});
		lane.release(turns.first.turn_id);
		await expect(lane.acquire(turns.second.turn_id)).resolves.toMatchObject({
			kind: "acquired",
			turnId: turns.second.turn_id,
		});
		expect(activeTeammateTurnCount(db, "recovery_teammate")).toBe(1);
		terminalizeTurn(db, {
			turn_id: turns.second.turn_id,
			status: "completed",
			terminal_at: clock(),
		});
		lane.release(turns.second.turn_id);
		expect(activeTeammateTurnCount(db, "recovery_teammate")).toBe(0);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("guard: crashes a nonterminal TypeScript Operation as unknown and pauses its Flow without replay", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		prepareSessionRuntimeStartup(db, clock());
		const fixture = await createRunningNonAINode(
			db,
			"typescript_unknown",
			"typescript",
			clock,
		);
		startTypeScriptExecution(db, {
			typescript_execution_id: "typescript_recovery_unknown",
			node_run_id: fixture.nodeRunId,
			input: { value: "may-have-executed" },
			created_at: clock(),
		});
		markOperationRunning(db, "typescript_recovery_unknown", clock);

		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db, clock());
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.crashedOperationIds).toEqual([
			"typescript_recovery_unknown",
		]);
		expect(recovery.interruptedNodeRunIds).toEqual([fixture.nodeRunId]);
		expect(recovery.interruptedFlowRunIds).toEqual([fixture.flowRunId]);
		expectHostReopenPause(db, fixture.flowRunId, [fixture.nodeRunId]);
		expect(
			readInterruptedUnknownClosure(db, {
				operationId: "typescript_recovery_unknown",
				nodeRunIds: [fixture.nodeRunId],
				flowRunIds: [fixture.flowRunId],
			}),
		).toEqual(
			expectedRecoveryClosure({
				operation: {
					operationId: "typescript_recovery_unknown",
					status: "crashed",
					outcome: "unknown",
				},
				nodeRuns: [{ nodeRunId: fixture.nodeRunId, status: "interrupted" }],
				flowRuns: [
					{
						flowRunId: fixture.flowRunId,
						status: "paused",
					},
				],
			}),
		);
		const crashed = one<{
			diagnostics_json: string;
		}>(
			db,
			`SELECT execution.diagnostics_json
			 FROM typescript_executions execution
			 WHERE execution.typescript_execution_id=?`,
			"typescript_recovery_unknown",
		);
		expect(JSON.parse(crashed.diagnostics_json)).toEqual({
			code: "process_loss_unknown",
			message:
				"The process exited before a trustworthy terminal result was stored; the external outcome is unknown and was not retried.",
			retryable: false,
			operation_id: "typescript_recovery_unknown",
		});
		expect(() =>
			completeTypeScriptExecution(db, {
				typescript_execution_id: "typescript_recovery_unknown",
				outcome: "success",
				result: "late",
				terminal_at: clock(),
			}),
		).toThrow("typescript_completion_fenced");
		expect(
			countWhere(db, "events", "event_type='turn.interrupted_retryable'"),
		).toBe(0);
		expect(
			countWhere(db, "commands", "command_type='turn.retry_interrupted'"),
		).toBe(0);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});

	it("guard: interrupts a running DecisionNode with no trustworthy terminal fact instead of replaying it", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		prepareSessionRuntimeStartup(db, clock());
		const fixture = await createRunningNonAINode(
			db,
			"decision_without_fact",
			"decision",
			clock,
		);

		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db, clock());
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.crashedOperationIds).toEqual([]);
		expect(recovery.interruptedNodeRunIds).toEqual([fixture.nodeRunId]);
		expect(recovery.interruptedFlowRunIds).toEqual([fixture.flowRunId]);
		expectHostReopenPause(db, fixture.flowRunId, [fixture.nodeRunId]);
		expect(recovery.flowRunIds).not.toContain(fixture.flowRunId);
		expect(
			readInterruptedUnknownClosure(db, {
				nodeRunIds: [fixture.nodeRunId],
				flowRunIds: [fixture.flowRunId],
			}),
		).toEqual(
			expectedRecoveryClosure({
				nodeRuns: [{ nodeRunId: fixture.nodeRunId, status: "interrupted" }],
				flowRuns: [
					{
						flowRunId: fixture.flowRunId,
						status: "paused",
					},
				],
			}),
		);
		expect(countWhere(db, "operations", "1=1")).toBe(0);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
	});
});

/** Real startup snapshots the old host before recovery; no missing-epoch bypass or forged pause Event. */
function expectHostReopenPause(db: SessionDbHandle, flowRunId: string, nodeRunIds: string[]): void {
	const epoch = one<{ epoch_id: string; end_kind: string }>(db,
		"SELECT epoch_id,end_kind FROM session_runtime_epochs WHERE ended_event_seq IS NOT NULL ORDER BY opened_event_seq DESC LIMIT 1");
	expect(epoch.end_kind).toBe("lost");
	expect(readFlowRunPauseFactsSync(db, flowRunId)).toMatchObject({
		reason: "host_reopen", epoch_id: epoch.epoch_id, retry_node_run_ids: nodeRunIds,
	});
	expect(one(db, "SELECT status FROM flow_runs WHERE flow_run_id=?", flowRunId)).toEqual({ status: "paused" });
	expect(countWhere(db, "events", "event_type='flow_run.terminal' AND subject_id=?", flowRunId)).toBe(0);
}

type CaptainAdmission = Extract<
	ReturnType<typeof admitCaptainUserMessageCommand>,
	{ kind: "accepted" }
>;

function acceptedCaptain(
	admission: ReturnType<typeof admitCaptainUserMessageCommand>,
): CaptainAdmission {
	if (admission.kind !== "accepted") {
		throw new Error(`Expected accepted Captain Command, got ${admission.kind}.`);
	}
	return admission;
}

function captainInput(clientCommandId: string, messageText: string) {
	return {
		clientCommandId,
		messageText,
		conversationId: CAPTAIN_CONVERSATION_ID,
		requestedBy: {
			actorId: CAPTAIN_ACTOR_ID,
			conversationId: CAPTAIN_CONVERSATION_ID,
		},
	};
}

function captainTurnControlBody(clientCommandId: string) {
	return {
		client_command_id: clientCommandId,
		payload: {
			conversation_id: CAPTAIN_CONVERSATION_ID,
			requested_by: {
				actor_id: CAPTAIN_ACTOR_ID,
				conversation_id: CAPTAIN_CONVERSATION_ID,
			},
		},
	};
}

function captainAuthority(
	db: SessionDbHandle,
	suffix: string,
	now: () => string,
): CaptainQueueAuthorityConfig {
	return {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`recovery-${suffix}`),
		now,
	};
}

async function runningCaptainTurn(
	db: SessionDbHandle,
	suffix: string,
	now: () => string,
): Promise<{ turnId: string; admission: CaptainAdmission }> {
	await ensureCaptainSessionFacts(db, undefined, now);
	const authority = captainAuthority(db, suffix, now);
	const admission = acceptedCaptain(
		admitCaptainUserMessageCommand(
			authority,
			captainInput(
				`client_recovery_${suffix}`,
				`Captain recovery fixture ${suffix}.`,
			),
		),
	);
	startCaptainPromptExecution(authority, {
		messageInput: admission.input,
		persisted: admission.persisted,
	});
	return { turnId: admission.input.turnId, admission };
}

async function runningFlowAINodeTurn(
	db: SessionDbHandle,
	suffix: string,
	now: () => string,
): Promise<{ flowRunId: string; nodeRunId: string; turnId: string }> {
	const graphSnapshotId = `snapshot_phase3_${suffix}`;
	await persistCompiledGraph(
		db,
		graphSnapshotId,
		createGraphFixtureBuilder()
			.start("start")
			.aiNode("target", {
				context_mode: "fresh",
				initial_prompt: "Recover this pending InputRequest closure.",
			})
			.end("end")
			.edge("edge_start_target", "start", "target")
			.edge("edge_target_end", "target", "end")
			.build(),
	);
	const flowRunId = `flow_phase3_${suffix}`;
	const nodeRunId = `node_phase3_${suffix}`;
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: now(),
	});
	markFlowRunRunning(db, flowRunId, now());
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "target",
		status: "ready",
		created_at: now(),
	});
	startNodeRun(db, nodeRunId, now());
	const turn = createAINodeTurn(db, {
		node_run_id: nodeRunId,
		prompt: "Wait for one input while another Tool remains unknown.",
		conversation_id: `conversation_phase3_${suffix}`,
		input_item_id: `item_phase3_${suffix}`,
		turn_id: `turn_phase3_${suffix}`,
		created_at: now(),
	});
	return { flowRunId: flowRunId, nodeRunId, turnId: turn.turn_id };
}

function startManagedShellAndInputRequest(
	db: SessionDbHandle,
	turnId: string,
	suffix: string,
	now: () => string,
): { inputRequestId: string; triggerOperationId: string } {
	const [origin] = startStoredToolBatch(db, turnId, `${suffix}_shell_origin`, [
		{ toolId: "tool:shell.exec", argumentsJson: { command: "fixture" } },
	]);
	if (!origin) throw new Error("Expected managed-Shell recovery origin.");
	markOperationRunning(db, origin.toolInvocationId, now);
	const triggerOperationId = `process_recovery_${suffix}`;
	completeTestModelToolInvocation(db, {
		tool_invocation_id: origin.toolInvocationId,
		outcome: "success",
		tool_result: {
			ok: true,
			summary: "Started the managed Shell process.",
			structured: { mode: "background", process_ref: triggerOperationId },
		},
		terminal_at: now(),
	});
	startManagedShell(db, {
		process_ref: triggerOperationId,
		origin_tool_invocation_id: origin.toolInvocationId,
		command: "fixture-managed-shell",
		cwd: db.session.project_root,
		created_at: now(),
	});
	markManagedShellRunning(db, triggerOperationId, {
		readiness: { kind: "process_started" },
		started_at: now(),
	});
	const owner = one<{
		status: string;
		node_run_id: string | null;
		node_status: string | null;
	}>(
		db,
		`SELECT turn_row.status, turn_row.node_run_id, node.status AS node_status
		 FROM turns turn_row LEFT JOIN node_runs node
		   ON node.node_run_id=turn_row.node_run_id
		 WHERE turn_row.turn_id=?`,
		turnId,
	);
	if (owner.status === "queued") {
		if (owner.node_run_id && owner.node_status === "ready") {
			startNodeRun(db, owner.node_run_id, now());
		}
		startTurn(db, turnId, now());
	} else if (owner.status !== "running") {
		throw new Error(
			`Expected runnable recovery fixture Turn, got ${owner.status}.`,
		);
	}
	const inputRequestId = `tool_recovery_${suffix}_input`;
	startInputRequest(db, {
		tool_invocation_id: inputRequestId,
		direct: {
			turn_id: turnId,
			input: { prompt: "Approve recovery?" },
		},
		created_at: now(),
	});
	return { inputRequestId, triggerOperationId };
}

function recordTerminalModelBoundary(
	db: SessionDbHandle,
	turnId: string,
	suffix: string,
	terminal: {
		operationStatus: "finished" | "crashed";
		outcome: "success" | "failure" | "unknown";
	},
	now: () => string,
): void {
	const modelCallId = `model_recovery_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turnId,
		provider_id: "fixture",
		model_id: "retry-eligibility",
		created_at: now(),
	});
	markOperationRunning(db, modelCallId, now);
	completeModelCall(db, {
		model_call_id: modelCallId,
		...(terminal.outcome === "success"
			? {
					responses: [
						{
							item_id: `item_recovery_${suffix}`,
							item_kind: "assistant_output" as const,
							text_body: "Known terminal Model response.",
						},
					],
				}
			: terminal.outcome === "failure"
				? {
						error: {
							code: "known_model_failure",
							message: "Known terminal Model failure.",
						},
					}
				: {}),
		operation_status: terminal.operationStatus,
		outcome: terminal.outcome,
		terminal_at: now(),
	});
}

function retryModelHistory(
	db: SessionDbHandle,
	turnId: string,
): Array<{
	model_call_id: string;
	call_ordinal: number;
	operation_status: string;
	outcome: string | null;
	result_item_count: number;
}> {
	return db.sqlite
		.prepare(`
			SELECT call.model_call_id, call.call_ordinal,
			       operation.operation_status, operation.outcome,
			       (SELECT COUNT(*) FROM conversation_items item
			        WHERE item.producer_turn_id=call.turn_id) AS result_item_count
			FROM model_calls call
			JOIN operations operation ON operation.operation_id=call.model_call_id
			WHERE call.turn_id=?
			ORDER BY call.call_ordinal
		`)
		.all(turnId) as Array<{
		model_call_id: string;
		call_ordinal: number;
		operation_status: string;
		outcome: string | null;
		result_item_count: number;
	}>;
}

async function interruptedCaptainRetryFixture(suffix: string): Promise<{
	db: SessionDbHandle;
	clock: () => string;
	captainTurn: Awaited<ReturnType<typeof runningCaptainTurn>>;
	modelCallId: string;
	recoveryEvidence: {
		crashedOperationIds: string[];
		interruptedTurnIds: string[];
		closure: ReturnType<typeof readInterruptedUnknownClosure>;
	};
}> {
	let db = await openTempSessionDb();
	const clock = testClock();
	const captainTurn = await runningCaptainTurn(db, suffix, clock);
	const modelCallId = `model_recovery_${suffix}_unknown`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: captainTurn.turnId,
		provider_id: "fixture",
		model_id: "sent-before-exit",
		created_at: clock(),
	});
	markOperationRunning(db, modelCallId, clock);
	db = await reopenTempSessionDb(db);
	const recovery = recoverSessionStartup({ db, now: clock });
	return {
		db,
		clock,
		captainTurn,
		modelCallId,
		recoveryEvidence: {
			crashedOperationIds: recovery.crashedOperationIds,
			interruptedTurnIds: recovery.interruptedTurnIds,
			closure: readInterruptedUnknownClosure(db, {
				operationId: modelCallId,
				turnIds: [captainTurn.turnId],
			}),
		},
	};
}

function expectedInterruptedCaptainRetryEvidence(fixture: {
	modelCallId: string;
	captainTurn: { turnId: string };
}) {
	return {
		crashedOperationIds: [fixture.modelCallId],
		interruptedTurnIds: [fixture.captainTurn.turnId],
		closure: expectedRecoveryClosure({
			operation: {
				operationId: fixture.modelCallId,
				status: "crashed",
				outcome: "unknown",
			},
			turns: [{ turnId: fixture.captainTurn.turnId, status: "interrupted" }],
			events: { turnInterruptedRetryable: 1 },
		}),
	};
}

async function captainContext(
	db: SessionDbHandle,
	adapter: ModelProviderAdapter,
	suffix: string,
	now: () => string,
) {
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-recovery-context-${suffix}`),
		now,
		model: { provider_id: adapter.id, model_id: "flow-unused" },
		graphGeneratorModel: { provider_id: adapter.id, model_id: "captain-recovery" },
		modelAdapters: [adapter],
	});
}

async function attemptCaptainResume(
	db: SessionDbHandle,
	turnId: string,
	suffix: string,
	now: () => string,
) {
	const beforeFacts = readRecoveryFactSnapshot(db, { providerRequests: 0 });
	const adapter = countingAdapter(`resume_rejected_${suffix}`, [
		textScript(`resume_rejected_${suffix}`, "This response must never run."),
	]);
	const context = await captainContext(
		db,
		adapter,
		`resume_rejected_${suffix}`,
		now,
	);
	const result = await context.captainInteractionService?.controlTurn?.({
		conversationId: CAPTAIN_CONVERSATION_ID,
		turnId,
		clientCommandId: `client_recovery_resume_rejected_${suffix}`,
		action: "resume",
		requestedBy: {
			actorId: CAPTAIN_ACTOR_ID,
			conversationId: CAPTAIN_CONVERSATION_ID,
		},
	});
	if (!result) throw new Error("Captain control service is required.");
	return {
		result,
		beforeFacts,
		afterFacts: readRecoveryFactSnapshot(db, {
			providerRequests: adapter.requests.length,
		}),
	};
}

function summarizeFailedCaptainControl(result: {
	status: string;
	error?: { code: string };
}): { status: string; errorCode: string | null } {
	return {
		status: result.status,
		errorCode: result.error?.code ?? null,
	};
}

class CountingAdapter implements ModelProviderAdapter {
	readonly id: string;
	readonly requests: ModelRequest[] = [];
	private readonly delegate: FakeProviderAdapter;
	private readonly scripts: readonly FakeProviderScript[];

	constructor(id: string, scripts: readonly FakeProviderScript[]) {
		this.id = id;
		this.scripts = scripts;
		this.delegate = new FakeProviderAdapter({ id, scripts });
	}

	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.delegate.capabilities(selection);
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const script = this.scripts[this.requests.length - 1];
		const delegate = new FakeProviderAdapter({
			id: this.id,
			scripts: script ? [script] : [],
		});
		yield* delegate.stream(input);
	}
}

function countingAdapter(
	suffix: string,
	scripts: readonly FakeProviderScript[],
): CountingAdapter {
	return new CountingAdapter(`fake_recovery_${suffix}`, scripts);
}

function textScript(
	scriptId: string,
	text = "Recovered Captain response.",
): FakeProviderScript {
	return { script_id: scriptId, events: [{ kind: "text_delta", text }] };
}

function failureScript(scriptId: string, message: string): FakeProviderScript {
	return {
		script_id: scriptId,
		events: [
			{
				kind: "failed",
				error: {
					code: "provider_unavailable",
					message,
					retryable: false,
				},
			},
		],
	};
}

function normalizedToolCall(
	modelToolCallId: string,
	toolId: string,
	argumentsJson: JsonValue,
): JsonValue {
	return {
		model_tool_call_id: modelToolCallId,
		tool_id: toolId,
		arguments_json: argumentsJson,
	};
}

type StoredTool = {
	toolInvocationId: string;
	toolCallItemId: string;
	modelCallId: string;
};

function startStoredToolBatch(
	db: SessionDbHandle,
	turnId: string,
	suffix: string,
	tools: readonly { toolId: string; argumentsJson: JsonValue }[],
): StoredTool[] {
	const modelCallId = `model_recovery_${suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turnId,
		provider_id: "fixture",
		model_id: "stored-tool-batch",
		created_at: RECOVERY_TIME,
	});
	markOperationRunning(db, modelCallId, () => RECOVERY_TIME);
	const rows = tools.map((tool, index) => ({
		toolInvocationId: `tool_recovery_${suffix}_${index + 1}`,
		toolCallItemId: `item_recovery_${suffix}_${index + 1}`,
		modelToolCallId: `call_recovery_${suffix}_${index + 1}`,
		tool,
	}));
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: rows.map((row) => ({
			item_id: row.toolCallItemId,
			item_kind: "tool_call" as const,
			json_body: normalizedToolCall(
				row.modelToolCallId,
				row.tool.toolId,
				row.tool.argumentsJson,
			),
		})),
		stop_reason: "tool_calls",
		outcome: "success",
		terminal_at: RECOVERY_TIME,
	});
	for (const row of rows) {
		startToolInvocation(db, {
			tool_invocation_id: row.toolInvocationId,
			tool_id: row.tool.toolId,
			source: {
				model_call_id: modelCallId,
				tool_call_item_id: row.toolCallItemId,
			},
			created_at: RECOVERY_TIME,
		});
	}
	return rows.map((row) => ({
		toolInvocationId: row.toolInvocationId,
		toolCallItemId: row.toolCallItemId,
		modelCallId,
	}));
}

function markOperationRunning(
	db: SessionDbHandle,
	operationId: string,
	now: () => string,
): void {
	db.transaction((tx) =>
		transitionOperationRunningInTx(tx, operationId, now()),
	);
}

async function createRunningNonAINode(
	db: SessionDbHandle,
	suffix: string,
	kind: "typescript" | "decision",
	now: () => string,
): Promise<{ flowRunId: string; nodeRunId: string }> {
	const graphSnapshotId = `snapshot_phase3_${suffix}`;
	const graph =
		kind === "typescript"
			? createGraphFixtureBuilder()
					.start("start")
					.typeScriptNode("target", { code: "return 'done';" })
					.end("end")
					.edge("edge_start_target", "start", "target")
					.edge("edge_target_end", "target", "end")
					.build()
			: createGraphFixtureBuilder()
					.start("start")
					.decisionNode("target", { code: "return 'done';" })
					.end("end")
					.edge("edge_start_target", "start", "target")
					.edge("edge_target_end", "target", "end", { condition: {
						kind: "decision_case",
						value: "done",
					} })
					.build();
	await persistCompiledGraph(db, graphSnapshotId, graph);
	const flowRunId = `flow_phase3_${suffix}`;
	const nodeRunId = `node_phase3_${suffix}`;
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: now(),
	});
	markFlowRunRunning(db, flowRunId, now());
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "target",
		status: "ready",
		created_at: now(),
	});
	startNodeRun(db, nodeRunId, now());
	return { flowRunId: flowRunId, nodeRunId };
}

type RecoveryFlowServices = ReturnType<typeof createAINodeExecutionServices>;

async function createFailedRecoveryFlow(
	db: SessionDbHandle,
	suffix: string,
	now: () => string,
): Promise<{
	services: RecoveryFlowServices;
	flowRunId: string;
	failedNodeRunId: string;
	failedTurnId: string;
	graphSnapshotId: string;
}> {
	await ensureCaptainSessionFacts(db, undefined, now);
	const graphSnapshotId = `snapshot_phase3_recovery_${suffix}`;
	await persistCompiledGraph(
		db,
		graphSnapshotId,
		createGraphFixtureBuilder()
			.start("start")
			.aiNode("recoverable", {
				context_mode: "fresh",
				initial_prompt: "Fail once; Restart must create a new FlowRun.",
			})
			.end("end")
			.edge("edge_start_recoverable", "start", "recoverable")
			.edge("edge_recoverable_end", "recoverable", "end")
			.build(),
	);
	const adapter = countingAdapter(`failed_flow_${suffix}`, [
		{
			script_id: `failed_flow_${suffix}`,
			events: [
				{
					kind: "failed",
					error: {
						code: "fatal_adapter_error",
						message: "Deterministic terminal provider failure.",
						retryable: false,
					},
				},
			],
		},
	]);
	const services = recoveryFlowServices(db, `failed_${suffix}`, now, adapter);
	const started = await services.flowRunService.startGraphVersionRun({
		graphId: testGraphIdForVersion(graphSnapshotId),
		graphVersionId: graphSnapshotId,
		clientCommandId: `client_start_phase3_recovery_${suffix}`,
		requestedBy: {
			actorId: CAPTAIN_ACTOR_ID,
			conversationId: CAPTAIN_CONVERSATION_ID,
		},
	});
	const kicked = await services.flowRuntimeService.kick({
		flowRunId: started.flowRunId,
	});
	expect(kicked.result).toMatchObject({
		kind: "terminal",
		status: "failed",
	});
	const failed = one<{ node_run_id: string; turn_id: string }>(db,
		`SELECT node.node_run_id, turn.turn_id FROM node_runs node
		 JOIN turns turn ON turn.node_run_id=node.node_run_id
		 WHERE node.flow_run_id=? AND node.graph_node_id='recoverable' AND node.status='failed'`,
		started.flowRunId);
	return {
		services,
		flowRunId: started.flowRunId,
		failedNodeRunId: failed.node_run_id,
		failedTurnId: failed.turn_id,
		graphSnapshotId,
	};
}

function recoveryFlowServices(
	db: SessionDbHandle,
	suffix: string,
	now: () => string,
	adapter: CountingAdapter = countingAdapter(`flow_${suffix}`, [
		textScript(`flow_${suffix}`, "Unused recovery provider response."),
	]),
	afterFlowRunExecutionStart?: Parameters<typeof createAINodeExecutionServices>[0]["afterFlowExecutionStart"],
): RecoveryFlowServices {
	return createAINodeExecutionServices({
		teammateIdleRuntime: noHostProcesses,
		db,
		ids: createDeterministicIdSource(`phase3-flow-recovery-${suffix}`),
		now,
		model: { provider_id: adapter.id, model_id: "phase3-recovery" },
		adapter,
		captainEffectivePolicy: createCaptainEffectivePolicy(),
		afterFlowExecutionStart: afterFlowRunExecutionStart,
	});
}

function activeTeammateTurnCount(
	db: SessionDbHandle,
	teammateId: string,
): number {
	return countWhere(
		db,
		"turns",
		"execution_teammate_id=? AND status IN ('running','pausing')",
		teammateId,
	);
}

function testClock(): () => string {
	const clock = createDeterministicClock({ now: RECOVERY_TIME, step_ms: 1 });
	return () => clock.tick();
}

function runningOrdinaryTurn(
	db: SessionDbHandle,
	suffix: string,
	now: () => string,
): { turnId: string } {
	const actor = createActorConversation(db, {
		actor_id: `actor_${suffix}`,
		actor_kind: "ordinary",
		parent_actor_id: CAPTAIN_ACTOR_ID,
		conversation_id: `conversation_${suffix}`,
		created_at: now(),
	});
	const turnId = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}`,
			conversation_id: actor.conversation_id,
			item_kind: "user_input",
			text_body: `Ordinary recovery owner ${suffix}.`,
			created_at: now(),
		});
		return createTurnInTx(tx, {
			turn_id: `turn_${suffix}`,
			conversation_id: actor.conversation_id,
			input_item_id: item.item_id,
			actor_id: actor.actor_id,
			created_at: now(),
		}).turn_id;
	});
	startTurn(db, turnId, now());
	return { turnId };
}

async function closeOwnedDb(db: SessionDbHandle): Promise<void> {
	const index = ownedDbHandles.indexOf(db);
	if (index >= 0) ownedDbHandles.splice(index, 1);
	await closeSessionDb(db);
}

function one<T = Record<string, unknown>>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T {
	const row = db.sqlite.prepare(sql).get(...params) as T | undefined;
	if (!row) throw new Error(`Expected one row for ${sql}.`);
	return row;
}

function count(db: SessionDbHandle, table: string): number {
	return Number(
		(
			db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
				count: number;
			}
		).count,
	);
}

function countWhere(
	db: SessionDbHandle,
	table: string,
	where: string,
	...params: SqliteParams[]
): number {
	return Number(
		(
			db.sqlite
				.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`)
				.get(...params) as { count: number }
		).count,
	);
}

// S9 (written, to be run by the main Agent: it reopens the Session database as a restarted host does). A Teammate's direct chat Turn
// whose model call was in flight when the host died is interrupted and marked retryable by startup recovery; nothing runs it by itself;
// the user's Resume through the Teammate's own route runs the retry Turn as the Teammate (its Actor, Conversation, prompt) and never
// enters Captain's executor; a repeated click handles once; the retry Turn's reply is stored in the Teammate's Conversation.
describe("S9 a Teammate's direct chat Turn across a physical restart", () => {
	it("is interrupted and retryable, waits for the user's Resume, and then runs as the Teammate exactly once", async () => {
		let db = await openTempSessionDb();
		const clock = testClock();
		await ensureCaptainSessionFacts(db, undefined, clock);
		const teammate = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: clock() });
		const chat = submitAgentDirectMessage({ db, conversationId: teammate.conversation_id, clientCommandId: "chat_before_exit", text: "Review the plan.", at: clock() });
		if (!chat.turnId) throw new Error("The direct message should have become a Turn at once.");
		startTurn(db, chat.turnId, clock());
		startModelCall(db, { model_call_id: "model_teammate_unknown", turn_id: chat.turnId, provider_id: "fixture", model_id: "sent-before-exit", created_at: clock() });
		db.transaction((tx) => transitionOperationRunningInTx(tx, "model_teammate_unknown", clock()));

		db = await reopenTempSessionDb(db);
		const recovery = recoverSessionStartup({ db, now: clock });
		expect(recovery.crashedOperationIds).toEqual(["model_teammate_unknown"]);
		expect(recovery.interruptedTurnIds).toEqual([chat.turnId]);
		expect(recovery.captainTurnIds).not.toContain(chat.turnId);
		expect(recovery.agentTurnIds).not.toContain(chat.turnId);
		expect(countWhere(db, "events", "event_type='turn.interrupted_retryable' AND subject_id=?", chat.turnId)).toBe(1);
		expectNoOrphanAsyncSources(db, recovery);

		const adapter = countingAdapter("teammate_resume", [textScript("teammate_resume_reply", "Reviewed after the restart.")]);
		const registry = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, { id: "reviewer", name: "Reviewer", description: "Reviews plans", prompt: "REVIEWER-PROMPT-MARKER" }),
		]).registry;
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
			ids: createDeterministicIdSource("teammate-recovery-context"), now: clock,
			model: { provider_id: adapter.id, model_id: "flow-unused" }, graphGeneratorModel: { provider_id: adapter.id, model_id: "captain-recovery" },
			modelAdapters: [adapter], teammateRegistry: registry,
		});
		const captainCalls: string[] = [];
		const captainService = context.captainInteractionService as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
		for (const name of ["controlTurn", "recoverTurn", "resumeAnsweredTurn"]) {
			const original = captainService[name];
			if (original) captainService[name] = (...args: unknown[]) => { captainCalls.push(name); return original.apply(captainService, args); };
		}
		// Nothing runs the interrupted Turn by itself, even when the Agent runtime is asked to run what is ready.
		await context.agentRuntime?.drainReadyTurns();
		expect(adapter.requests).toHaveLength(0);
		expect(countWhere(db, "turns", "retry_of_turn_id=?", chat.turnId)).toBe(0);

		const resume = (clientCommandId: string) => handleAppServerHttpMutationRequest(context, {
			method: "POST", path: `/sessions/${db.session.session_id}/agent-turns/${chat.turnId}/resume`,
			body: JSON.stringify({ client_command_id: clientCommandId, payload: { conversation_id: teammate.conversation_id, requested_by: { actor_id: teammate.actor_id, conversation_id: teammate.conversation_id } } }),
		});
		const first = await resume("client_teammate_resume");
		expect(first.statusCode).toBe(200);
		expect(JSON.parse(first.body)).toMatchObject({ status: "completed", command_type: "agent_turn.resume" });
		await context.agentRuntime?.waitForIdle();
		expect(adapter.requests).toHaveLength(1);
		expect(adapter.requests[0]?.provenance).toMatchObject({ actor_id: teammate.actor_id });
		expect(JSON.stringify(adapter.requests[0]?.input)).toContain("REVIEWER-PROMPT-MARKER");
		expect(one<{ status: string; actor_id: string }>(db, "SELECT status, actor_id FROM turns WHERE retry_of_turn_id=?", chat.turnId)).toEqual({ status: "completed", actor_id: teammate.actor_id });
		expect(captainCalls).toEqual([]);
		// The same click again is the same answer; another click finds nothing to resume; nothing runs twice.
		expect(JSON.parse((await resume("client_teammate_resume")).body)).toMatchObject({ status: "already_applied" });
		expect(JSON.parse((await resume("client_teammate_resume_again")).body)).toMatchObject({ status: "failed", error: { code: "turn_recovery_stale" } });
		await context.agentRuntime?.waitForIdle();
		expect(adapter.requests).toHaveLength(1);
		expect(countWhere(db, "turns", "retry_of_turn_id=?", chat.turnId)).toBe(1);
		expect(readDatabaseValidity(db)).toEqual(VALID_DATABASE);
		await context.agentRuntime?.stop({ timeoutMs: 5_000 });
	});
});
