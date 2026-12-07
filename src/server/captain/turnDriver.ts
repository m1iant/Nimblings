import type { TurnInterruptSummary } from "../../core";
import {
	isSessionRuntimeClosingYield,
	type ExecutionControlCommandResult,
	type FlowRunModelCancellationRegistry,
} from "../../execution";
import {
	classifyTurnOwnerSync,
	readFlowRunExecutionFenceSync,
	readQueueScopeOwnerSync,
	readSessionExecutionStateSync,
	settleFlowRunPaused,
	startTurn,
	type SessionDbHandle,
} from "../../storage";
import type { AppServerContext, CaptainInteractionService } from "../bootstrap/contextTypes";
import type { executeCaptainTurnControl } from "./captainTurnControlService";
import { kickFlowRunRuntimeAfterDurableCommand } from "../runtime/runtimeKick";

type GuideTarget = { conversationId: string; turnId: string };
type CaptainControlInput = Pick<Parameters<typeof executeCaptainTurnControl>[0], "context" | "authorityConfig" | "executionControl" | "activeCaptainTurns" | "runUnownedTurn" | "input">;
type ReplacementReason = { kind: "replacement"; summary: TurnInterruptSummary; dispatching: ReadonlyMap<string, unknown> };
type AnswerReason = { kind: "input-answer"; result: ExecutionControlCommandResult };
type CaptainUnownedReason = {
	kind: "captain-unowned"; turnId: string; isClosing(): boolean; isActive(turnId: string): boolean;
	own(work: Promise<void>): unknown;
	recoverTurn: NonNullable<CaptainInteractionService["recoverTurn"]>;
	drainOwned(conversationId: string): Promise<unknown>;
};
type CaptainControlReason = { kind: "captain-control"; control: CaptainControlInput };
type AgentResumeReason = { kind: "agent-resume"; status: "completed" | "already_applied"; runtime: NonNullable<AppServerContext["agentRuntime"]> };
type DriveReason = ReplacementReason | AnswerReason | CaptainUnownedReason | CaptainControlReason | AgentResumeReason;

/** Dispatch only: each reason retains its original owner's admission and scheduling boundary. */
export function driveTurn(context: AppServerContext, reason: ReplacementReason): Promise<void> | undefined;
export function driveTurn(context: AppServerContext, reason: AnswerReason): Promise<void>;
export function driveTurn(context: AppServerContext, reason: CaptainUnownedReason | CaptainControlReason | AgentResumeReason): void;
export function driveTurn(context: AppServerContext, reason: DriveReason): Promise<void> | void {
	switch (reason.kind) {
		case "replacement": return driveReplacement(context, reason);
		case "input-answer": return driveAnsweredTurn(context, reason.result);
		case "captain-unowned": return driveUnownedCaptain(context, reason);
		case "captain-control": return driveCaptainControl(reason.control);
		case "agent-resume": {
			if (reason.status !== "completed") return;
			const { runtime } = reason;
			// The retry Turn is queued in the normalized Agent runtime; the reply is not awaited.
			void runtime.drainReadyTurns().catch((error: unknown) => {
				if (!isSessionRuntimeClosingYield(error)) console.error("[nimblings] Resumed Agent Turn failed:", error);
			});
			return;
		}
	}
}

function driveReplacement(context: AppServerContext, { summary, dispatching }: ReplacementReason): Promise<void> | undefined {
	if (readSessionExecutionStateSync(context.db).status !== "running") return;
	const turn = context.db.sqlite
		.prepare("SELECT status,started_at FROM turns WHERE turn_id=?")
		.get(summary.replacement_turn_id) as
		| { status: string; started_at: string | null }
		| undefined;
	if (
		turn?.status !== "queued" ||
		turn.started_at ||
		dispatching.has(summary.replacement_turn_id)
	)
		return;
	const work = Promise.resolve().then(async () => {
		// Inside a node's room the replacement Turn continues that node.
		if (summary.flow_run_id) {
			if (context.wakeFlowRuntime)
				context.wakeFlowRuntime(summary.flow_run_id);
			else
				await context.flowRuntimeService?.kick({
					flowRunId: summary.flow_run_id,
				});
		} else if (readQueueScopeOwnerSync(context.db, `conversation:${summary.conversation_id}`)?.kind === "captain") {
			await context.captainInteractionService?.recoverTurn?.(
				summary.replacement_turn_id,
			);
			await context.captainInteractionService?.kickCaptainQueue?.(
				summary.conversation_id,
			);
		} else {
			// The durable fence is already committed. Join only this old Agent's drain
			// before re-entering its lane; unrelated Agents must not delay replacement.
			if (summary.old_turn_id)
				await context.agentRuntime?.drainTurn(summary.old_turn_id);
			await context.agentRuntime?.drainReadyTurns();
		}
	});
	return work;
}

function driveUnownedCaptain(context: AppServerContext, reason: CaptainUnownedReason): void {
	const { turnId, isClosing, isActive, own, recoverTurn, drainOwned } = reason;
	if (isClosing() || isActive(turnId)) return;
	const conversationId = (context.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?")
		.get(turnId) as { conversation_id: string } | null | undefined)?.conversation_id;
	void own(Promise.resolve().then(async () => {
		if (isClosing()) return;
		const outcome = await recoverTurn(turnId);
		if (!isClosing() && outcome.kind !== "unresolved" && conversationId) await drainOwned(conversationId);
	}).catch((error) => {
		console.error("[nimblings] Captain Turn did not resume:", error);
	}));
}

function driveCaptainControl(input: CaptainControlInput): void {
	const action = input.input.action;
	const active = input.activeCaptainTurns.get(input.input.turnId);
	// The database effect is already committed. Runtime control only mirrors it
	// to the currently owned in-memory execution; absence is a recovery
	// concern and does not undo a durable control.
	if (active?.persisted.conversationId === input.input.conversationId) {
		if (action === "pause") {
			input.executionControl.requestPause(input.input.turnId);
		} else if (action === "continue") {
			// The durable Continue moves paused -> queued, or back to waiting_input while Captain's questionnaire is
			// still unanswered. This still-live owner is the only ordinary runtime allowed to dispatch that exact
			// Turn again; a waiting one is dispatched when its answer arrives. Either way its pause is released.
			const status = (input.context.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?")
				.get(input.input.turnId) as { status: string } | null | undefined)?.status;
			if (status === "queued")
				startTurn(
					input.context.db,
					input.input.turnId,
					input.authorityConfig.now?.(),
				);
			input.executionControl.continue(input.input.turnId);
		}
	} else if (action === "continue") {
		// No live owner, e.g. a questionnaire answered while paused across a restart: Continue left it queued.
		const status = (input.context.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(input.input.turnId) as { status: string } | null | undefined)?.status;
		if (status === "queued") input.runUnownedTurn?.(input.input.turnId);
	}
}

async function driveAnsweredTurn(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
): Promise<void> {
	if (result.commandType !== "input_request.answer") return;
	if (!isAppliedControlResult(result)) return;
	const asking = result.inputRequestId ? context.db.sqlite.prepare(`SELECT turn_row.turn_id,turn_row.conversation_id
		FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id WHERE request.input_request_id=?`)
		.get(result.inputRequestId) as { turn_id: string; conversation_id: string } | null : null;
	const classified = asking ? classifyTurnOwnerSync(context.db, asking.turn_id, asking.conversation_id) : undefined;
	// Captain polls its foreground dependencies; Teammate parents are drained along the exact chain below.
	const spawnedOwner = classified?.kind === "spawned" &&
		!(classified.spawnMode === "foreground" && classified.parentActorKind === "captain") ? classified : undefined;
	const owner = classified?.namedDirect ? classified : spawnedOwner;
	if (owner?.actorKind === "captain") {
		context.captainInteractionService?.resumeAnsweredTurn?.(owner.turnId!);
		return;
	}
	if (owner) {
		// The answer already committed to this exact Turn. Do not drain unrelated ready queues.
		if (result.status === "completed") void context.agentRuntime?.drainTurn(owner.turnId!).then(async () => {
			if (!spawnedOwner) return;
			let childTurnId = spawnedOwner.turnId!;
			for (;;) {
				// Each completed child commits its own result and recomposes its parent's
				// dependencies. Follow only that exact foreground edge while the parent is
				// ready; Captain's polling and Flow ancestors retain their existing owners.
				const parent = context.db.sqlite.prepare(`SELECT parent.turn_id FROM turns child
					JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id
					JOIN turns parent ON parent.turn_id=child.parent_turn_id
					JOIN actors actor ON actor.actor_id=parent.actor_id
					WHERE child.turn_id=? AND spawn.mode='foreground' AND actor.actor_kind='teammate'
					  AND parent.node_run_id IS NULL AND parent.status='queued'`)
					.get(childTurnId) as { turn_id: string } | null;
				if (!parent) return;
				await context.agentRuntime?.drainTurn(parent.turn_id);
				childTurnId = parent.turn_id;
			}
		}).catch((error: unknown) => {
			if (!isSessionRuntimeClosingYield(error)) console.error("[nimblings] Answered Agent Turn failed:", error);
		});
		return;
	}
	if (!context.flowRuntimeService) return;
	if (!isAutoRunnableFlowRunStatus(result.targetStatus) || !result.flowRunId) {
		return;
	}

	await kickFlowRunRuntimeAfterDurableCommand(context, {
		flowRunId: result.flowRunId,
		reason: "after_input_answer",
	});
}

function isAppliedControlResult(result: ExecutionControlCommandResult): boolean {
	return result.status === "completed" || result.status === "already_applied";
}
function isAutoRunnableFlowRunStatus(status: ExecutionControlCommandResult["targetStatus"]): boolean {
	return status === "queued" || status === "running" || status === "waiting_agent";
}

type GuideCapability = { db: SessionDbHandle; target: GuideTarget } & (
	| { kind: "agent-or-node"; agentSupportsGuide(): boolean; nodeSupportsGuide(): boolean }
	| { kind: "captain-overlay"; captainSupportsGuide(): boolean; previous?: (target: GuideTarget) => boolean }
);
/** Capability stays separate from durable target/authority admission. */
export function supportsGuide(capability: GuideCapability): boolean {
	if (capability.kind === "captain-overlay") {
		const { db, target, captainSupportsGuide, previous } = capability;
		const owner = classifyTurnOwnerSync(db, target.turnId, target.conversationId);
		return owner?.kind === "captain" ? captainSupportsGuide() : previous?.(target) === true;
	}
	const { db, target, agentSupportsGuide, nodeSupportsGuide } = capability;
	// Capability is independent of liveness: admission owns stale-target errors.
	const owner = classifyTurnOwnerSync(db, target.turnId, target.conversationId);
	return owner?.guideKind === "agent" ? agentSupportsGuide()
		: Boolean(owner?.kind === "node" && !owner.parentTurnId && nodeSupportsGuide());
}

type AbortRequest =
	| { kind: "owned-captain"; turnId: string; isActive(turnId: string): boolean; stop(turnId: string): unknown }
	| { kind: "interrupt-cleanup"; turnIds: readonly string[]; modelCancellationRegistry: FlowRunModelCancellationRegistry; failures: Set<string> };
/** Fence validation/cancellation remains synchronous; each runtime still owns its in-flight work. */
export function abortFencedTurns(context: AppServerContext, request: AbortRequest): boolean | void {
	if (request.kind === "owned-captain") {
		const { turnId, isActive, stop } = request;
		if (!isActive(turnId)) return false;
		const turn = context.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string } | undefined;
		if (!turn || !["interrupted", "cancelled"].includes(turn.status)) throw new Error("Captain abort requires its committed terminal fence.");
		stop(turnId);
		return true;
	}
	const { modelCancellationRegistry, failures } = request;
	const deps = { modelCancellationRegistry };
	for (const turnId of request.turnIds) {
		try {
			context.captainInteractionService?.abortFencedTurn?.(turnId);
			context.agentRuntime?.abortFencedTurns([turnId]);
			const owner = context.db.sqlite
				.prepare(
					"SELECT t.node_run_id,n.flow_run_id FROM turns t LEFT JOIN node_runs n ON n.node_run_id=t.node_run_id WHERE t.turn_id=?",
				)
				.get(turnId) as
				| { node_run_id: string | null; flow_run_id: string | null }
				| undefined;
			if (owner?.node_run_id && owner.flow_run_id) {
				const flowRunId = owner.flow_run_id;
				const flowRun = context.db.sqlite
					.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
					.get(flowRunId) as { status: string } | undefined;
				if (flowRun?.status === "pausing" || flowRun?.status === "paused") {
					// A paused node Turn: once its aborted model call lets go, the Flow
					// pause settles and the node reads `paused`.
					// The pause carries its durable event id so the later Continue
					// (which names the same id) releases the parked execution.
					const fence = context.db.transaction((tx) => readFlowRunExecutionFenceSync(tx, flowRunId));
					deps.modelCancellationRegistry.requestPause({
						flowRunId: flowRunId,
						...(fence.kind === "pause_pending" || fence.kind === "paused"
							? { pauseEventId: fence.pauseEventId }
							: {}),
						onQuiescent: () => {
							try {
								settleFlowRunPaused(context.db, flowRunId, context.now?.());
								// The node Turn is paused: the replacement direct chat Turn may run.
								void context.agentRuntime?.drainReadyTurns().catch((error) => {
									console.error("[nimblings] Direct chat dispatch after node pause failed:", error);
								});
							} catch (error) {
								// Another path may have settled this pause first.
								if (!(error instanceof Error && (error.message.startsWith("flow_pause_not_safe:") || error.message.startsWith("flow_pause_fenced:")))) throw error;
							}
						},
					});
				}
				deps.modelCancellationRegistry.interruptAINodeTurn({
					flowRunId: flowRunId,
					nodeRunId: owner.node_run_id,
					turnId,
					reason: "interrupted",
				});
			}
		} catch {
			failures.add("interrupt_abort_failed");
		}
	}

}
