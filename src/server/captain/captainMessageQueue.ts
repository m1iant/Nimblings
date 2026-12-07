import { isTerminalTurnStatus } from "../../execution";
import { readTurnStatus, runSessionExecutionStart, readTurnInterruptByReplacementTurnSync, readAcceptedInputContentSync, readAutomaticConversationInputCommandIdSync, readSessionExecutionStateSync, readSessionKillInProgressSync, unresolvedRetryableTurnsSql, type StorageReader } from "../../storage";
import type { SessionDbHandle } from "../../storage";
import { CaptainQueueSelectionDeferredError } from "./captainCommandWaiters";
import type {
	CaptainMessageQueueState,
	CaptainTurnRecoveryOutcome,
	CaptainUserMessageServiceInput,
	CaptainUserMessageServiceResult,
} from "../bootstrap/contextTypes";
import {
	captainTurnIdForCommand,
	type CaptainQueueAuthorityConfig,
	readCaptainQueueState,
	startCaptainPromptExecution,
} from "./captainQueueAuthority";

export type CaptainQueueExecutionOutcome<T> =
	| { kind: "deferred"; work: CaptainQueueOwnedWork }
	| { kind: "durably_advanced"; work: CaptainQueueOwnedWork; result: T }
	| { kind: "durably_advanced"; work: CaptainQueueOwnedWork; error: unknown }
	| { kind: "blocked"; work: CaptainQueueOwnedWork; error: unknown };

export type CaptainQueueDrainResult<T> = {
	outcomes: Array<
		Extract<CaptainQueueExecutionOutcome<T>, { kind: "durably_advanced" }>
	>;
	blocked?: Extract<CaptainQueueExecutionOutcome<T>, { kind: "blocked" }>;
};

export type CaptainMessageQueue = {
	waitForIdle(): Promise<void>;
	start(
		input: CaptainUserMessageServiceInput,
		persisted: CaptainUserMessageServiceResult,
	): Promise<boolean>;
	drainOwned<T>(
		conversationId: string,
		execute: (work: CaptainQueueOwnedWork) => Promise<T>,
	): Promise<CaptainQueueDrainResult<T>>;
	recoverOwned<T>(
		turnId: string,
		execute: (work: CaptainQueueOwnedWork) => Promise<T>,
	): Promise<CaptainQueueExecutionOutcome<T> | undefined>;
	readState(conversationId: string): CaptainMessageQueueState;
};

type CaptainMessagePersistenceInput = {
	db: SessionDbHandle;
	ids?: { next(prefix: string): string };
	now?: () => string;
};

export function createCaptainMessageQueue(
	input: CaptainMessagePersistenceInput & { projectRoot: string },
): CaptainMessageQueue {
	let tail = Promise.resolve();
	const serialize = <T>(work: () => Promise<T>): Promise<T> => {
		const run = tail.then(work);
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};
	const drainOwned = <T>(
		conversationId: string,
		execute: (work: CaptainQueueOwnedWork) => Promise<T>,
	): Promise<CaptainQueueDrainResult<T>> =>
		serialize(async () => {
			const config = captainQueueAuthorityConfig(input);
			const outcomes: CaptainQueueDrainResult<T>["outcomes"] = [];
			while (true) {
				const work = readCaptainQueueOwnedWork(config, conversationId);
				if (!work) break;
				const outcome = await executeAndClassifyCaptainQueueWork(
					work,
					execute,
					() => assertCaptainQueueOwnedWorkAdvanced(config, work.coordinate),
				);
				if (outcome.kind === "deferred") {
					// Re-read after the application transaction: Interrupt/Hold may have removed all eligible work.
					// A changed head can proceed (Move/Cancel); retrying the same unadvanced selection would spin.
					const next = readCaptainQueueOwnedWork(config, conversationId);
					if (!next || next.coordinate.sourceCommandId === work.coordinate.sourceCommandId) break;
					continue;
				}
				if (outcome.kind === "blocked") return { outcomes, blocked: outcome };
				outcomes.push(outcome);
			}
			return { outcomes };
		});
	const recoverOwned = <T>(
		turnId: string,
		execute: (work: CaptainQueueOwnedWork) => Promise<T>,
	): Promise<CaptainQueueExecutionOutcome<T> | undefined> =>
		serialize(async () => {
			const config = captainQueueAuthorityConfig(input);
			const work = readCaptainRecoveryOwnedWork(config, turnId);
			if (!work) return undefined;
			return await executeAndClassifyCaptainQueueWork(work, execute, () =>
				assertCaptainRecoveryOwnedWorkTerminal(config, work.coordinate),
			);
		});

	return {
		waitForIdle: () => tail,
		start: async (messageInput, persisted) =>
			await runSessionExecutionStart(input.db, () => startCaptainPromptExecution(captainQueueAuthorityConfig(input), {
				messageInput,
				persisted,
			})),
		drainOwned,
		recoverOwned,
		readState: (conversationId) =>
			readCaptainQueueState(captainQueueAuthorityConfig(input), conversationId),
	};
}

export async function recoverCaptainTurnFromQueue(
	input: {
		db: StorageReader;
		queue: CaptainMessageQueue;
		turnId: string;
	},
	execute: (
		work: CaptainQueueOwnedWork,
		turnStatus: "queued" | "running",
	) => Promise<CaptainUserMessageServiceResult>,
): Promise<CaptainTurnRecoveryOutcome> {
	const { db, queue, turnId } = input;
	let outcome:
		| CaptainQueueExecutionOutcome<CaptainUserMessageServiceResult>
		| undefined;
	try {
		outcome = await queue.recoverOwned(turnId, async (work) => {
			const status = readTurnStatus(db, turnId) as "queued" | "running" | undefined;
			if (status === undefined) {
				throw new Error(`Captain recovery Turn is not executable: ${turnId}`);
			}
			return execute(work, status);
		});
	} catch (error) {
		return { kind: "unresolved", turnId, error };
	}
	if (!outcome) {
		const existingStatus = readTurnStatus(db, turnId);
		if (
			existingStatus !== undefined &&
			isTerminalTurnStatus(existingStatus)
		) {
			return {
				kind: "terminal",
				turnId,
				status: existingStatus as
					| "completed"
					| "failed"
					| "cancelled"
					| "interrupted",
			};
		}
		return { kind: "unresolved", turnId, status: existingStatus };
	}
	if (outcome.kind === "deferred") return { kind: "unresolved", turnId };
	if (outcome.kind === "blocked") {
		return {
			kind: "unresolved",
			turnId,
			status: readTurnStatus(db, turnId),
			error: outcome.error,
		};
	}
	const terminalStatus = readCaptainRecoveryTurnTerminalStatus(
		input,
		outcome.work.coordinate,
	);
	if (!terminalStatus) return { kind: "unresolved", turnId };
	return {
		kind: "terminal",
		turnId,
		status: terminalStatus,
		...("error" in outcome ? { error: outcome.error } : {}),
	};
}

async function executeAndClassifyCaptainQueueWork<T>(
	work: CaptainQueueOwnedWork,
	execute: (work: CaptainQueueOwnedWork) => Promise<T>,
	assertDurablyAdvanced: () => void,
): Promise<CaptainQueueExecutionOutcome<T>> {
	try {
		const result = (await execute(work)) as T;
		try {
			assertDurablyAdvanced();
		} catch (error) {
			return { kind: "blocked", work, error };
		}
		return { kind: "durably_advanced", work, result };
	} catch (error) {
		if (error instanceof CaptainQueueSelectionDeferredError) return { kind: "deferred", work };
		try {
			assertDurablyAdvanced();
		} catch {
			return { kind: "blocked", work, error };
		}
		return { kind: "durably_advanced", work, error };
	}
}

function captainQueueAuthorityConfig(
	input: CaptainMessagePersistenceInput & { projectRoot: string },
): CaptainQueueAuthorityConfig {
	return {
		db: input.db,
		sessionId: input.db.session.session_id,
		projectRoot: input.projectRoot,
		ids: input.ids,
		now: input.now,
	};
}

type CaptainQueueOwnedWorkCoordinate = {
	sessionId: string;
	conversationId: string;
	queueScope: string;
	queueSeq: number;
	sourceCommandId: string;
	inputItemId: string;
	turnId: string;
};

export type CaptainQueueOwnedWork = {
	coordinate: CaptainQueueOwnedWorkCoordinate;
	input: CaptainUserMessageServiceInput;
	persisted: CaptainUserMessageServiceResult;
};

export type CaptainRecoveryTurnTerminalStatus =
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

type CaptainQueueOwnerReadConfig = {
	db: SessionDbHandle;
	sessionId: string;
	projectRoot: string;
};

export function readCaptainQueueOwnedWork(
	config: CaptainQueueOwnerReadConfig,
	conversationId: string,
): CaptainQueueOwnedWork | undefined {
	if (readSessionExecutionStateSync(config.db).status !== "running") return undefined;
	// A Kill that has not finished its cleanup lets Captain's queued input wait: the queue is read again when it has.
	if (readSessionKillInProgressSync(config.db)) return undefined;
	const head = readAutomaticConversationInputCommandIdSync(config.db, `conversation:${conversationId}`);
	if (!head) return undefined;
	const row = config.db.sqlite
		.prepare(`
			SELECT command.command_id, command.client_command_id,
			       command.queue_scope, command.queue_seq,
			       command.input_item_id, item.text_body, conversation.owner_actor_id
			FROM commands command
			JOIN conversation_items item ON item.item_id=command.input_item_id
			JOIN conversations conversation
			  ON conversation.conversation_id=command.target_conversation_id
			WHERE command.command_type IN ('captain.send_message','steer.retarget_as_queue')
			  AND command.status='queued'
			  AND command.target_conversation_id=?
			  AND command.command_id=?
			  AND NOT EXISTS (
			    SELECT 1 FROM turns turn_row
			    WHERE turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			      AND (
			        turn_row.conversation_id=command.target_conversation_id
			        OR (conversation.owner_actor_id IS NOT NULL
			          AND turn_row.actor_id=conversation.owner_actor_id)
			      )
			  )
			  AND (command.captain_pending_choice='resume_with_report' OR NOT EXISTS (SELECT 1 FROM ${unresolvedRetryableTurnsSql("command.target_conversation_id")}))
			LIMIT 1
		`)
		.get(conversationId, head) as
		| {
				command_id: string;
				client_command_id: string;
				queue_scope: string;
				queue_seq: number;
				input_item_id: string;
				text_body: string | null;
				owner_actor_id: string | null;
		  }
		| undefined;
	if (!row) return undefined;
	const content = readAcceptedInputContentSync(config.db, row.input_item_id);
	if (!content) {
		throw new Error(
			`Captain Command ${row.command_id} requires normalized input content.`,
		);
	}
	if (!row.owner_actor_id) {
		throw new Error(
			`Captain Conversation ${conversationId} requires an Actor owner.`,
		);
	}
	const turnId = captainTurnIdForCommand(row.command_id);
	return captainQueueOwnedWork(config, row, content, {
		conversationId,
		turnId,
		ownerActorId: row.owner_actor_id,
		summary: "Captain user input accepted in the normalized Conversation lane.",
	});
}

export function readCaptainRecoveryOwnedWork(
	config: CaptainQueueOwnerReadConfig,
	turnId: string,
): CaptainQueueOwnedWork | undefined {
	const replacement = readTurnInterruptByReplacementTurnSync(config.db,turnId);
	if (replacement && !["prepared","not_required"].includes(replacement.cleanup.status)) return undefined;
	const row = config.db.sqlite
		.prepare(`
			SELECT command.command_id, command.client_command_id,
			       command.queue_scope, command.queue_seq,
			       turn_row.input_item_id, item.text_body,
			       conversation.conversation_id,
			       conversation.owner_actor_id, turn_row.turn_id
			FROM turns turn_row
			JOIN conversations conversation
			  ON conversation.conversation_id=turn_row.conversation_id
			JOIN commands command
			  ON command.applied_turn_id=turn_row.turn_id
			 AND command.command_type IN ('captain.send_message','turn.retry_interrupted','steer.retarget_as_queue','turn.interrupt_and_run')
			 AND command.status='applied'
			JOIN conversation_items item ON item.item_id=turn_row.input_item_id
			WHERE turn_row.turn_id=?
			  AND turn_row.status IN ('queued','running')
		`)
		.get(turnId) as
		| {
				command_id: string;
				client_command_id: string;
				queue_scope: string;
				queue_seq: number;
				input_item_id: string;
				text_body: string | null;
				conversation_id: string;
				owner_actor_id: string | null;
				turn_id: string;
		  }
		| undefined;
	if (!row) return undefined;
	const content = readAcceptedInputContentSync(config.db, row.input_item_id);
	if (!content || !row.owner_actor_id) {
		throw new Error(`Captain recovery work ${turnId} is missing its source facts.`);
	}
	return captainQueueOwnedWork(config, row, content, {
		conversationId: row.conversation_id,
		turnId: row.turn_id,
		ownerActorId: row.owner_actor_id,
		summary: "Captain user input resumed from durable startup recovery.",
	});
}

/** One admitted Captain message read from its Command row; the two readers differ only in the values passed here. */
function captainQueueOwnedWork(
	config: { sessionId: string; projectRoot: string },
	row: { command_id: string; client_command_id: string; queue_scope: string; queue_seq: number; input_item_id: string },
	content: { text: string; parts: CaptainUserMessageServiceInput["acceptedInputContent"] },
	at: { conversationId: string; turnId: string; ownerActorId: string; summary: string },
): CaptainQueueOwnedWork {
	return {
		coordinate: {
			sessionId: config.sessionId,
			conversationId: at.conversationId,
			queueScope: row.queue_scope,
			queueSeq: row.queue_seq,
			sourceCommandId: row.command_id,
			inputItemId: row.input_item_id,
			turnId: at.turnId,
		},
		input: {
			sessionId: config.sessionId,
			projectRoot: config.projectRoot,
			commandId: row.command_id,
			clientCommandId: row.client_command_id,
			messageText: content.text,
			acceptedInputContent: content.parts,
			conversationId: at.conversationId,
			turnId: at.turnId,
			requestedBy: { actorId: at.ownerActorId, conversationId: at.conversationId },
		},
		persisted: {
			conversationId: at.conversationId,
			turnId: at.turnId,
			userMessageId: row.input_item_id,
			summary: at.summary,
		},
	};
}

export function assertCaptainQueueOwnedWorkAdvanced(
	config: CaptainQueueOwnerReadConfig,
	coordinate: CaptainQueueOwnedWorkCoordinate,
): void {
	const row = config.db.sqlite
		.prepare("SELECT status FROM commands WHERE command_id=?")
		.get(coordinate.sourceCommandId) as { status: string } | undefined;
	if (!row || row.status === "queued") {
		throw new Error(
			`Captain queue work did not advance Command ${coordinate.sourceCommandId}.`,
		);
	}
}

export function readCaptainRecoveryTurnTerminalStatus(
	config: { db: StorageReader },
	coordinate: CaptainQueueOwnedWorkCoordinate,
): CaptainRecoveryTurnTerminalStatus | undefined {
	const row = config.db.sqlite
		.prepare(`
			SELECT turn_row.status
			FROM turns turn_row
			JOIN commands command ON command.command_id=?
			WHERE turn_row.turn_id=?
			  AND command.applied_turn_id=turn_row.turn_id
			  AND command.status='applied'
		`)
		.get(coordinate.sourceCommandId, coordinate.turnId) as
		| { status: string }
		| undefined;
	if (
		!row ||
		!isTerminalTurnStatus(row.status)
	) {
		return undefined;
	}
	return row.status as CaptainRecoveryTurnTerminalStatus;
}

export function assertCaptainRecoveryOwnedWorkTerminal(
	config: CaptainQueueOwnerReadConfig,
	coordinate: CaptainQueueOwnedWorkCoordinate,
): void {
	if (!readCaptainRecoveryTurnTerminalStatus(config, coordinate)) {
		throw new Error(
			`Captain recovery work did not terminalize Turn ${coordinate.turnId}.`,
		);
	}
}
