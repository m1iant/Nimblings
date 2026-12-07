export type CancellationToken<TReason extends string = string> = {
	readonly aborted: boolean;
	readonly reason?: TReason;
	// biome-ignore lint/suspicious/noConfusingVoidType: Existing tokens return void; newer tokens provide a disposer.
	onAbort(listener: (reason: TReason) => void): void | (() => void);
};

export type CancellationController<TReason extends string> =
	CancellationToken<TReason> & {
		abort(reason?: TReason): boolean;
	};

export function createCancellationController<TReason extends string>(
	defaultReason: TReason,
	reason?: TReason,
): CancellationController<TReason> {
	const controller = new MutableCancellationController(defaultReason);
	if (reason) controller.abort(reason);
	return controller;
}

class MutableCancellationController<TReason extends string>
	implements CancellationController<TReason>
{
	private abortedFlag = false;
	private abortReason: TReason | undefined;
	private readonly listeners = new Set<(reason: TReason) => void>();

	constructor(private readonly defaultReason: TReason) {}

	get aborted(): boolean {
		return this.abortedFlag;
	}

	get reason(): TReason | undefined {
		return this.abortReason;
	}

	onAbort(listener: (reason: TReason) => void): () => void {
		if (this.abortReason) {
			listener(this.abortReason);
			return () => {};
		}
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	abort(reason: TReason = this.defaultReason): boolean {
		if (this.abortedFlag) return false;
		this.abortedFlag = true;
		this.abortReason = reason;
		for (const listener of this.listeners) listener(reason);
		this.listeners.clear();
		return true;
	}
}
