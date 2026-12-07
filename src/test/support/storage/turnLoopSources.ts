import { vi } from "vitest";
import * as storageUtils from "../../../storage/utils";
import { installTurnLoopSourceCore } from "./turnLoopSourcesCore";

/** Scoped Vitest export spies, using the existing test mocking seam (no production hook).
 * Install in an isolated, serial test, before opening the scene. Real timers stay real.
 * Do not overlap two installations or restore while a runtime still owns work. */
export function installTurnLoopSources(seed: string) {
	return installTurnLoopSourceCore(seed, {
		assertAvailable() { if (vi.isFakeTimers()) throw new Error("Turn-loop sources require ownership of the test Date clock"); },
		useDate(date) { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(date); },
		setSystemTime: date => { vi.setSystemTime(date); },
		restoreDate: () => { vi.useRealTimers(); },
		storage(replacements) {
			const idSpy = vi.spyOn(storageUtils, "newStorageId").mockImplementation(replacements.newStorageId);
			const nowSpy = vi.spyOn(storageUtils, "nowIso").mockImplementation(replacements.nowIso);
			return () => { idSpy.mockRestore(); nowSpy.mockRestore(); };
		},
	});
}
