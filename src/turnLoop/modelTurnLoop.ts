/** One yielded value is one await in the owner's original loop. */
export type TurnPhaseGenerator<T> = Generator<unknown, T, unknown>;

export function* wait<T>(value: T | PromiseLike<T>): Generator<unknown, Awaited<T>, unknown> {
	return (yield value) as Awaited<T>;
}

export type TurnPhaseResult<R> = { kind: "proceed" } | { kind: "rebuild" } | { kind: "return"; result: R };
export type TurnToolsResult<R> = { kind: "continue" } | { kind: "exit"; result: R };

export interface ModelTurnLoopOwner<R, M> {
	initialize?(): TurnPhaseGenerator<TurnPhaseResult<R>>;
	enterRound(): TurnPhaseGenerator<TurnPhaseResult<R>>;
	prepareRound(): TurnPhaseGenerator<TurnPhaseResult<R>>;
	beforeModel(): TurnPhaseGenerator<TurnPhaseResult<R>>;
	obtainResponse(): TurnPhaseGenerator<Exclude<TurnPhaseResult<R>, { kind: "proceed" }> | { kind: "response"; response: M }>;
	afterResponse(response: M): TurnPhaseGenerator<TurnPhaseResult<R>>;
	inspect(response: M): TurnPhaseGenerator<TurnPhaseResult<R> | { kind: "tools" }>;
	runTools(response: M): TurnPhaseGenerator<TurnToolsResult<R>>;
}

export async function runModelTurn<R, M>(owner: ModelTurnLoopOwner<R, M>): Promise<R> {
	// Delegation is synchronous: phase returns and transitions never acquire a Promise.
	function* phases(): TurnPhaseGenerator<R> {
		if (owner.initialize) {
			const initialized = yield* owner.initialize();
			if (initialized.kind === "return") return initialized.result;
		}
		while (true) {
			const entered = yield* owner.enterRound();
			if (entered.kind === "return") return entered.result;
			if (entered.kind === "rebuild") continue;
			const prepared = yield* owner.prepareRound();
			if (prepared.kind === "return") return prepared.result;
			if (prepared.kind === "rebuild") continue;
			const before = yield* owner.beforeModel();
			if (before.kind === "return") return before.result;
			if (before.kind === "rebuild") continue;
			const obtained = yield* owner.obtainResponse();
			if (obtained.kind === "return") return obtained.result;
			if (obtained.kind === "rebuild") continue;
			if (obtained.kind !== "response") throw new Error("Invalid obtainResponse result: expected response, rebuild or return.");
			const after = yield* owner.afterResponse(obtained.response);
			if (after.kind === "return") return after.result;
			if (after.kind === "rebuild") continue;
			const inspected = yield* owner.inspect(obtained.response);
			if (inspected.kind === "return") return inspected.result;
			if (inspected.kind === "rebuild") continue;
			const tools = yield* owner.runTools(obtained.response);
			if (tools.kind === "exit") return tools.result;
		}
	}

	const gen = phases();
	let step = gen.next();
	while (!step.done) {
		let value: unknown;
		let rejected = false;
		let rejection: unknown;
		try {
			value = await step.value;
		} catch (error) {
			rejected = true;
			rejection = error;
		}
		// next/throw may themselves throw; never feed those errors back into gen.throw.
		step = rejected ? gen.throw(rejection) : gen.next(value);
	}
	return step.value;
}
