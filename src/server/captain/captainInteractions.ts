import { abortFencedTurns, driveTurn, supportsGuide } from "./turnDriver";
import { ExecutionIntentionalYieldError, isSessionRuntimeClosingYield, SESSION_RUNTIME_CLOSING_MESSAGE } from "../../execution";
import { deliverCaptainSpawnNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "./captainRuntimeNotices";
import {
type CaptainTurnService,
} from "../../turnLoop";
import type {
AppServerContext,
CaptainInteractionService,
CaptainUserMessageServiceInput,
CaptainUserMessageServiceResult
} from "../bootstrap/contextTypes";
import { processCaptainMessage,publishCaptainInteractionUpdated,requiredIdentity,captainInteractionAuthorityConfig } from "./captainExecution";
import { createCaptainCommandWaiters } from "./captainCommandWaiters";
import {
createCaptainExecutionControlRegistry,
} from "./captainExecutionControl";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "./captainFlowTerminalNotices";
import { disposeCaptainFlowRunWaiters } from "./captainFlowRunWait";
import { checkCaptainReminders, disposeCaptainReminderWatch } from "../runtime/reminderWatch";
import { createCaptainMessageQueue,recoverCaptainTurnFromQueue } from "./captainMessageQueue";
import {
type ActiveCaptainTurn,
executeCaptainTurnControl
} from "./captainTurnControlService";
export type CaptainInteractionServiceInput = {
	context: AppServerContext;
	captainAgentService?: CaptainTurnService;
	runtimeLimits?: Partial<CaptainRuntimeLimits>;
	contextCompactionThresholdTokens?: number;
	ids?: { next(prefix: string): string };
	now?: () => string;
};

export type CaptainRuntimeLimits = {
	maxModelCallsPerTurn: number | null;
	maxToolInvocationsPerTurn: number | null;
};

export function createCaptainInteractionService(
	input: CaptainInteractionServiceInput,
): CaptainInteractionService {
	const previousSteerCapability = input.context.supportsTurnSteer;
	input.context.supportsTurnSteer = (target) => {
		return supportsGuide({
			kind: "captain-overlay", db: input.context.db, target,
			captainSupportsGuide: () => input.captainAgentService?.supportsTurnSteer === true,
			previous: previousSteerCapability,
		});
	};
	const captainQueue = createCaptainMessageQueue({
				...input,
				db: input.context.db,
				projectRoot:
					input.context.projectRoot ?? input.context.db.session.project_root,
			});
	const executionControl = createCaptainExecutionControlRegistry(input.context.db);
	const waiters = createCaptainCommandWaiters(input.context.db);
	const activeCaptainTurns = new Map<string, ActiveCaptainTurn>();
	let closing = false;
	const executions = new Set<Promise<unknown>>();
	const closeFailures: unknown[] = [];
	const own = <T>(work: Promise<T>): Promise<T> => {
		executions.add(work);
		void work.then(() => executions.delete(work), (error: unknown) => {
			executions.delete(work);
			if (closing && !isSessionRuntimeClosingYield(error)) closeFailures.push(error);
		});
		return work;
	};
	const process = (
		messageInput: CaptainUserMessageServiceInput,
		persisted: CaptainUserMessageServiceResult,
		options?: { alreadyStarted?: boolean },
	) =>
		own(waiters.execute(messageInput.commandId, () => {
			if (closing) return Promise.reject(new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE));
			return processCaptainMessage({
				input,
				messageInput,
				persisted,
				executionControl,
				activeCaptainTurns: activeCaptainTurns,
				start: !options?.alreadyStarted
					? () => captainQueue.start(messageInput, persisted)
					: undefined,
			}).finally(() => {
				if (closing) return;
				// A notify result that arrived after this Turn's last model request goes to a new notice Turn.
				deliverCaptainSpawnNoticesAndKick(input.context);
				// And the end of a background Shell command that finished after this Turn's last model request.
				deliverCaptainRuntimeNoticesAndKick(input.context);
				// And a Flow that ended after this Turn's last model request, or while it ran and nothing waited on it.
				deliverCaptainFlowRunTerminalNoticesAndKick(input.context);
				// A scheduled reminder that came due while the Turn ran is fired and delivered; the timer is armed for the next.
				checkCaptainReminders(input.context);
			});
		}));
	const drainOwned = (conversationId: string) => {
		return captainQueue.drainOwned(
			conversationId,
			async (work) => {
				publishCaptainInteractionUpdated(input.context, work.persisted, "user");
				return await process(work.input, work.persisted);
			},
		);
	};
	const recoverTurn = (turnId: string) =>
		recoverCaptainTurnFromQueue(
			{
				db: input.context.db,
				queue: captainQueue,
				turnId,
			},
			async (work, turnStatus) => {
				publishCaptainInteractionUpdated(
					input.context,
					work.persisted,
					"runtime_ready",
				);
				return process(work.input, work.persisted, {
					alreadyStarted: turnStatus === "running",
				});
			},
		);
	/** Re-enters an applied Captain Turn no live execution owns (lost to a restart), then the messages queued behind it. */
	const runUnownedTurn = (turnId: string) => {
		driveTurn(input.context, { kind: "captain-unowned", turnId, isClosing: () => closing, isActive: id => activeCaptainTurns.has(id), own, recoverTurn, drainOwned });
	};
	return {
		supportsInputInterruption: input.captainAgentService?.supportsTurnSteer === true,
		abortFencedTurn(turnId) {
			return abortFencedTurns(input.context, { kind: "owned-captain", turnId, isActive: id => activeCaptainTurns.has(id), stop: id => executionControl.stop(id) });
		},
		dispose: (error) => {
			closing = true;
			for (const turnId of activeCaptainTurns.keys()) executionControl.shutdown(turnId);
			waiters.dispose(error);
			disposeCaptainFlowRunWaiters(input.context);
			disposeCaptainReminderWatch(input.context);
		},
		waitForCommand: (commandId, fallback) => waiters.wait(commandId, fallback),
		async submitUserMessage(messageInput, admitted, options) {
			const persisted = admitted;
			const conversationId = requiredIdentity(
				persisted.conversationId ?? messageInput.conversationId,
				"Captain Conversation",
			);
			const waiting = options?.completion === "admitted" ? undefined : waiters.wait(messageInput.commandId, persisted);
            const resumed = input.context.db.sqlite.prepare("SELECT applied_turn_id FROM commands WHERE command_id=? AND status='applied' AND captain_pending_choice='resume_with_report'").get(messageInput.commandId) as {applied_turn_id:string}|null;
            if (resumed) { runUnownedTurn(resumed.applied_turn_id); return waiting ?? persisted; }
			void drainOwned(conversationId).then((drained) => {
				if (drained.blocked) throw drained.blocked.error;
			}).catch((error) => {
				waiters.settle(messageInput.commandId, { error });
				console.error("[nimblings] Captain queue dispatch failed:", error);
			});
			return waiting ?? persisted;
		},
		async kickCaptainQueue(conversationId) {
			const drained = await drainOwned(conversationId);
			if (drained.blocked) throw drained.blocked.error;
		},
		async continueSessionExecution() {
			const rows = input.context.db.sqlite.prepare(`
				SELECT turn_row.turn_id FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id
				WHERE actor.actor_kind='captain' AND turn_row.status IN ('queued','running')
				ORDER BY turn_row.ready_event_seq, turn_row.turn_id
			`).all() as Array<{ turn_id: string }>;
			for (const row of rows) if (!activeCaptainTurns.has(row.turn_id)) await recoverTurn(row.turn_id);
			const conversations = input.context.db.sqlite.prepare(`
				SELECT conversation_id FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
				WHERE actor.actor_kind='captain'
			`).all() as Array<{ conversation_id: string }>;
			for (const row of conversations) await drainOwned(row.conversation_id);
		},
		async waitForIdle() {
			do {
				await Promise.allSettled([...executions, captainQueue.waitForIdle()]);
			} while (executions.size);
			if (closeFailures.length) throw new AggregateError(closeFailures, "Captain shutdown writers failed.");
		},
		resumeAnsweredTurn: runUnownedTurn,
		recoverTurn,
		controlTurn: (controlInput) =>
			executeCaptainTurnControl({
				context: input.context,
				authorityConfig: captainInteractionAuthorityConfig(input),
				executionControl,
				activeCaptainTurns: activeCaptainTurns,
				runUnownedTurn,
				resumeTurn: async ({ conversationId, turnId }) => {
					const recovery = await recoverTurn(turnId);
					if (recovery.kind === "unresolved") {
						throw (
							recovery.error ??
							new Error(`Captain Resume did not terminalize Turn ${turnId}.`)
						);
					}
					// Later FIFO work is outcome-aware. Durable success or failure can
					// advance the lane; a blocked tail remains durably nonterminal and
					// is independent from the already-terminal Resume child response.
					await drainOwned(conversationId);
					if (recovery.error !== undefined) throw recovery.error;
				},
				input: controlInput,
			}),
		getMessageQueueState(conversationId) {
			const state = captainQueue.readState(conversationId);
			const activeTurnId = state.activeTurnId;
			if (
				activeTurnId &&
				activeCaptainTurns.get(activeTurnId)?.persisted.conversationId ===
					conversationId &&
				!["not_running", "stopped"].includes(
					executionControl.state(activeTurnId),
				)
			) {
				return { ...state, controllableTurnId: activeTurnId };
			}
			return state;
		},
	};
}
