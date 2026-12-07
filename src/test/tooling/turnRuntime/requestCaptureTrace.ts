import type { SessionDbHandle } from "../../../storage";

type TraceBridge = {
	database(db: SessionDbHandle): SessionDbHandle;
	position(): Record<string, unknown>;
	advanceClock(ms: number): void;
};
let bridge: TraceBridge | undefined;

/** Pure bridge: importing a fixture never imports Vitest into a standalone host. */
export function installCaptureTrace(next: TraceBridge): () => void {
	if (bridge) throw new Error("A request trace is already installed");
	bridge = next;
	return () => { bridge = undefined; };
}
export const captureDatabase = (db: SessionDbHandle): SessionDbHandle => bridge?.database(db) ?? db;
export const captureTracePosition = (): Record<string, unknown> | undefined => bridge?.position();
/** An explicit fixture retry sleep advances the owned clock; observation never calls this. */
export function advanceCaptureClock(ms: number): boolean {
	if (!bridge) return false;
	bridge.advanceClock(ms);
	return true;
}
