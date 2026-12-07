import type { SessionDbHandle } from "../../../storage";
import type {
	CaptainInteractionService,
	CaptainUserMessageServiceInput,
	CaptainUserMessageServiceResult,
} from "../../../server/bootstrap/contextTypes";
import { requiredIdentity } from "../../../server/captain/captainExecution";
import { createCaptainCommandWaiters, CaptainQueueSelectionDeferredError } from "../../../server/captain/captainCommandWaiters";
import { createCaptainMessageQueue } from "../../../server/captain/captainMessageQueue";
import { settleCaptainPromptCommand } from "../../../server/captain/captainQueueAuthority";
import type { CaptainQueueOwnedWork } from "../../../server/captain/captainMessageQueue";

export type StorageCaptainInteractionServiceInput = {
	db: SessionDbHandle;
	ids?: { next(prefix: string): string };
	now?: () => string;
	onUserMessagePersisted?: (
		result: CaptainUserMessageServiceResult,
	) => void | Promise<void>;
};

export function createStorageCaptainInteractionService(
	input: StorageCaptainInteractionServiceInput,
): CaptainInteractionService {
	const queue = createCaptainMessageQueue({
		...input,
		projectRoot: input.db.session.project_root,
	});
	const waiters = createCaptainCommandWaiters(input.db);
	const executeOwned = async (
		work: CaptainQueueOwnedWork,
	): Promise<CaptainUserMessageServiceResult> => {
		if (!await queue.start(work.input, work.persisted)) throw new CaptainQueueSelectionDeferredError();
		try {
			await input.onUserMessagePersisted?.(work.persisted);
			settleStorageCaptainMessage(input, work.input, work.persisted, "completed");
			return work.persisted;
		} catch (error) {
			settleStorageCaptainMessage(
				input,
				work.input,
				work.persisted,
				"failed",
				error,
			);
			throw error;
		}
	};
	const drainOwned = (conversationId: string) =>
		queue.drainOwned(conversationId, (work) => waiters.execute(work.input.commandId, () => executeOwned(work)));
	return {
		dispose: (error) => waiters.dispose(error),
		waitForCommand: (commandId, fallback) => waiters.wait(commandId, fallback),
		waitForIdle: () => queue.waitForIdle(),
		async submitUserMessage(messageInput, persisted, options) {
			const conversationId = requiredIdentity(
				persisted.conversationId ?? messageInput.conversationId,
				"Captain Conversation",
			);
			const waiting = options?.completion === "admitted" ? undefined : waiters.wait(messageInput.commandId, persisted);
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

	};
}

function settleStorageCaptainMessage(
	input: StorageCaptainInteractionServiceInput,
	messageInput: CaptainUserMessageServiceInput,
	persisted: CaptainUserMessageServiceResult,
	status: "completed" | "failed",
	error?: unknown,
): void {
	settleCaptainPromptCommand({
		config: {
			db: input.db,
			sessionId: input.db.session.session_id,
			projectRoot: input.db.session.project_root,
			ids: input.ids,
			now: input.now,
		},
		messageInput,
		persisted,
		status,
		...(status === "failed"
			? {
					diagnostics: {
						code: "captain_user_message_failed",
						message: error instanceof Error ? error.message : String(error),
					},
				}
			: {}),
	});
}
