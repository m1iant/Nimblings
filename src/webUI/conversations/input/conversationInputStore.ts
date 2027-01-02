import { PendingSendController, type PendingSend } from "./pendingSendController";
import { type PendingSendReceipt } from "./pendingSendReceiptClient";
import type { CommandResultDTO } from "../../../core";
import { acceptedConversationInput, type AcceptedConversationInput } from "./acceptedConversationInput";


type InputSnapshot<T> = Readonly<{ value: T; revision: number }>;

/** Browser memory only. Values may contain File, Promise and opaque prepared command objects. */
export class ConversationInputCell<T> {
	private snapshot: InputSnapshot<T>;
	private listeners = new Set<() => void>();
	constructor(value: T) {
		this.snapshot = { value, revision: 0 };
	}
	get = (): InputSnapshot<T> => this.snapshot;
	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};
	set = (update: T | ((value: T) => T), edited = true) => {
		const value =
			typeof update === "function"
				? (update as (value: T) => T)(this.snapshot.value)
				: update;
		if (Object.is(value, this.snapshot.value)) return;
		this.snapshot = {
			value,
			revision: this.snapshot.revision + (edited ? 1 : 0),
		};
		for (const listener of this.listeners) listener();
	};
	clearIfRevision(revision: number, empty: T): boolean {
		if (this.snapshot.revision !== revision) return false;
		this.set(empty);
		return true;
	}
}

export class ConversationInputStore {
	readonly pendingSends: PendingSendController;
	constructor(storageScope?: string | null) {
		this.pendingSends = new PendingSendController(undefined, storageScope);
	}
	readonly acceptedSessions = new ConversationInputCell<readonly string[]>([]);
	readonly acceptedInputs = new ConversationInputCell<readonly AcceptedConversationInput[]>([]);
	retainAcceptedInput(job: PendingSend, result: CommandResultDTO | PendingSendReceipt) {
		if (result.status === "cancelled" || ("commandStatus" in result && result.commandStatus === "cancelled")) {
			this.adoptInputs([job.id]);
			return;
		}
		const accepted = acceptedConversationInput(job, result);
		if (!accepted) return;
		const previous = this.acceptedInputs.get().value.find(input => input.job.id === job.id);
		if (!previous) this.acceptedInputs.set(inputs => [...inputs, accepted]);
		else {
			const updated = { ...previous, ...accepted, commandId: accepted.commandId ?? previous.commandId,
				itemId: accepted.itemId ?? previous.itemId, commandStatus: accepted.commandStatus ?? previous.commandStatus };
			if (updated.commandId !== previous.commandId || updated.itemId !== previous.itemId || updated.commandStatus !== previous.commandStatus)
				this.acceptedInputs.set(inputs => inputs.map(input => input === previous ? updated : input));
		}
	}
	adoptInputs = (ids: readonly string[]) => {
		if (!ids.length) return;
		const current = this.acceptedInputs.get().value;
		const next = current.filter(input => !ids.includes(input.job.id));
		if (next.length !== current.length) this.acceptedInputs.set(next);
	};
	recordReceipt(job: Pick<PendingSend, "sessionId" | "target">, result: CommandResultDTO | PendingSendReceipt): boolean {
		const accepted = result.status === "accepted" || result.status === "completed" || result.status === "already_applied" || (result.status === "cancelled" && Boolean(result.commandId));
		if (!accepted || job.target.kind !== "captain") return false;
		if (!this.acceptedSessions.get().value.includes(job.sessionId))
			this.acceptedSessions.set((ids) => [...ids, job.sessionId]);
		return true;
	}
	forgetSession(id: string) {
		this.pendingSends.forgetSession(id);
		this.acceptedSessions.set(ids => ids.filter(candidate => candidate !== id));
		this.acceptedInputs.set(inputs => inputs.filter(input => input.job.sessionId !== id));
		const prefix = "[" + JSON.stringify(id) + ",";
		for (const key of this.cells.keys()) if (key.startsWith(prefix)) this.cells.delete(key);
	}
	private cells = new Map<string, object>();
	cell<T>(key: string, initial: () => T): ConversationInputCell<T> {
		let cell = this.cells.get(key) as ConversationInputCell<T> | undefined;
		if (!cell) {
			cell = new ConversationInputCell(initial());
			this.cells.set(key, cell);
		}
		return cell as ConversationInputCell<T>;
	}
}
