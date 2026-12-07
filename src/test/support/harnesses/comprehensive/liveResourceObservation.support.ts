import type { ReplayResourceScope } from "../../../tooling/replay/engine/replayResourceScope";

export type ObservedProcessControl = Readonly<{
	pid: number;
	process_group_id: number | null;
	isTreeAlive(): boolean;
}>;

export type LiveResourceObservationEvidence = {
	pid: number;
	process_group_id: number | null;
	started_while_alive: number;
	completed_while_alive: number;
	clean_completed_while_alive: number;
	statuses: Array<"clean" | "violation">;
};

export type LiveResourceObservationPump = {
	readonly evidence: LiveResourceObservationEvidence[];
	start(control: ObservedProcessControl): void;
	stop(pid: number): void;
	stopAndDrain(): Promise<void>;
};

export function createLiveResourceObservationPump(
	scope: ReplayResourceScope,
	onCleanObservation?: () => void,
): LiveResourceObservationPump {
	type State = {
		control: ObservedProcessControl;
		evidence: LiveResourceObservationEvidence;
		stopped: boolean;
		inFlight: boolean;
		timer?: ReturnType<typeof setInterval>;
	};
	const states = new Map<number, State>();
	const pending = new Set<Promise<void>>();
	const errors: unknown[] = [];
	const evidence: LiveResourceObservationEvidence[] = [];

	const observe = (state: State) => {
		if (state.stopped || state.inFlight || !state.control.isTreeAlive()) return;
		state.inFlight = true;
		state.evidence.started_while_alive += 1;
		let observation!: Promise<void>;
		observation = scope
			.observeNow()
			.then((result) => {
				state.evidence.statuses.push(result.status);
				if (state.control.isTreeAlive()) {
					state.evidence.completed_while_alive += 1;
					if (result.status === "clean") {
						state.evidence.clean_completed_while_alive += 1;
						onCleanObservation?.();
					}
				}
			})
			.catch((error: unknown) => {
				errors.push(error);
			})
			.finally(() => {
				state.inFlight = false;
				pending.delete(observation);
			});
		pending.add(observation);
	};

	const stop = (pid: number) => {
		const state = states.get(pid);
		if (!state || state.stopped) return;
		state.stopped = true;
		if (state.timer) clearInterval(state.timer);
	};

	return {
		evidence,
		start(control) {
			if (states.has(control.pid)) {
				throw new Error(`Duplicate observed process PID ${control.pid}`);
			}
			const entry: LiveResourceObservationEvidence = {
				pid: control.pid,
				process_group_id: control.process_group_id,
				started_while_alive: 0,
				completed_while_alive: 0,
				clean_completed_while_alive: 0,
				statuses: [],
			};
			const state: State = {
				control,
				evidence: entry,
				stopped: false,
				inFlight: false,
			};
			states.set(control.pid, state);
			evidence.push(entry);
			observe(state);
			state.timer = setInterval(() => observe(state), 10);
			state.timer.unref?.();
		},
		stop,
		async stopAndDrain() {
			for (const pid of states.keys()) stop(pid);
			while (pending.size > 0) await Promise.all([...pending]);
			if (errors.length > 0) {
				throw new AggregateError(errors, "Live resource observation failed");
			}
		},
	};
}
