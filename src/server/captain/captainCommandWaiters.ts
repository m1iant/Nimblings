import { isTerminalTurnStatus } from "../../execution";
import type { SessionDbHandle, StorageReader } from "../../storage";
import { subscribeCommandProgress } from "../../storage";
import type { CaptainUserMessageServiceResult } from "../bootstrap/contextTypes";

type Settlement =
	| { result: CaptainUserMessageServiceResult }
	| { error: unknown };
type Waiter = {
	commandId: string;
	check(settlement?: Settlement): void;
};

/** Observes each submitted Command; it neither claims nor selects queue work. */
export function createCaptainCommandWaiters(db: StorageReader) {
	const waiters = new Set<Waiter>();
	let closedError: Error | undefined;
	return {
		async execute(commandId: string, work: () => Promise<CaptainUserMessageServiceResult>) {
			try {
				const result = await work();
				for (const waiter of [...waiters]) if (waiter.commandId === commandId) waiter.check({ result });
				return result;
			} catch (error) {
				if (!(error instanceof CaptainQueueSelectionDeferredError)) {
					for (const waiter of [...waiters]) if (waiter.commandId === commandId) waiter.check({ error });
				}
				throw error;
			}
		},
		wait(commandId: string, fallback: CaptainUserMessageServiceResult) {
			return new Promise<CaptainUserMessageServiceResult>((resolve, reject) => {
				if (closedError) return reject(closedError);
				let finished = false;
				let unsubscribe = () => {};
				let timer: ReturnType<typeof setTimeout> | undefined;
				const finish = (settlement: Settlement) => {
					if (finished) return;
					finished = true;
					unsubscribe();
					clearTimeout(timer);
					waiters.delete(waiter);
					if ("error" in settlement) reject(settlement.error);
					else resolve(settlement.result);
				};
				const check = (settlement?: Settlement) => {
					if (finished) return;
					if (settlement) return finish(settlement);
					try {
						const row = db.sqlite.prepare(`
							SELECT command.status, turn_row.status AS turn_status
							FROM commands command LEFT JOIN turns turn_row
							ON turn_row.turn_id=command.applied_turn_id
							WHERE command.command_id=?
						`).get(commandId) as { status: string; turn_status: string | null } | undefined;
						if (!row) return finish({ error: new Error(`Captain Command ${commandId} is missing.`) });
						if (row.status === "cancelled" || row.status === "failed" ||
							(row.status === "applied" && row.turn_status &&
								isTerminalTurnStatus(row.turn_status))) {
							finish({ result: fallback });
						}
					} catch (error) { finish({ error }); }
				};
				const waiter: Waiter = { commandId, check };
				waiters.add(waiter);
				unsubscribe = subscribeCommandProgress(db, check);
				check(); // Register first, then recheck: a commit cannot lose its reminder.
				const poll = () => {
					check();
					if (!finished) timer = setTimeout(poll, 100);
				};
				if (!finished) timer = setTimeout(poll, 100);
			});
		},
		settle(commandId: string, settlement: Settlement) {
			for (const waiter of [...waiters]) {
				if (waiter.commandId === commandId) waiter.check(settlement);
			}
		},
		dispose(error = new Error("Captain runtime is closing.")) {
			closedError = error;
			for (const waiter of [...waiters]) waiter.check({ error });
		},
	};
}

export class CaptainQueueSelectionDeferredError extends Error {
	constructor() {
		super("The selected Captain queue item is no longer eligible to start.");
		this.name = "CaptainQueueSelectionDeferredError";
	}
}
