import { createDeterministicClock } from "../../tooling/replay/deterministicClock";
import { createTracedIdSource } from "../common/turnLoopTrace";

export type TurnLoopSourceDriver = {
	assertAvailable(): void;
	useDate(date: Date): void;
	setSystemTime(date: Date): void;
	restoreDate(): void;
	storage(replacements: { newStorageId(prefix: string): string; nowIso(): string }): () => void;
};

/** Shared test-only implementation. Drivers own export mocking and Date, never timers. */
export function installTurnLoopSourceCore(seed: string, driver: TurnLoopSourceDriver) {
	driver.assertAvailable();
	const traced = createTracedIdSource(seed);
	const storageIds = traced.ids.fork("storage-default");
	const time: Array<{ sequence: number; action: string; returned: string }> = [];
	const baseClock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 0 });
	driver.useDate(baseClock.nowDate());
	const read = (action: string, returned: string) => {
		time.push({ sequence: time.length + 1, action, returned });
		driver.setSystemTime(baseClock.nowDate());
		return returned;
	};
	const clock = { ...baseClock,
		nowIso: () => read("nowIso", baseClock.nowIso()),
		tick: (steps?: number) => read("tick", baseClock.tick(steps)),
		advanceBy: (ms: number) => read("advanceBy", baseClock.advanceBy(ms)),
		set: (next: string | Date) => read("set", baseClock.set(next)),
	};
	const restoreStorage = driver.storage({ newStorageId: prefix => storageIds.next(prefix), nowIso: clock.nowIso });
	return { ...traced, clock, time,
		restore() { restoreStorage(); driver.restoreDate(); },
	};
}
