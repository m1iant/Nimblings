import { describe, expect, it } from "vitest";
import { isSessionRuntimeClosingYield } from "../../../../../execution";

import {
	createCaptainExecutionControlRegistry,
	CaptainExecutionStoppedError,
} from "../../../../../server/captain/captainExecutionControl";

describe("Captain execution control registry", () => {
	it("host close releases a paused checkpoint without signalling a user Stop", async () => {
		const registry = createCaptainExecutionControlRegistry();
		const handle = registry.register({ turnId: "closing_captain", onPaused: async () => {} });
		registry.requestPause(handle.turnId);
		const checkpoint = handle.checkpoint().catch((error: unknown) => error);
		await Promise.resolve();
		let stopped = false;
		void handle.waitForStop().then(() => { stopped = true; });
		expect(registry.shutdown(handle.turnId)).toBe(true);
		expect(registry.shutdown(handle.turnId)).toBe(false);
		expect(isSessionRuntimeClosingYield(await checkpoint)).toBe(true);
		expect(handle).toMatchObject({ closing: true, stopped: false });
		expect(handle.modelCancellation.reason).toBe("shutdown");
		expect(handle.toolCancellation.reason).toBe("host_closing");
		expect(stopped).toBe(false);
	});

	it("pauses only at a checkpoint and continues the same execution", async () => {
		const registry = createCaptainExecutionControlRegistry();
		let pausedBoundaries = 0;
		const handle = registry.register({
			turnId: "turn_captain_pause",
			onPaused: async () => {
				pausedBoundaries += 1;
			},
		});

		expect(registry.requestPause(handle.turnId)).toBe("accepted");
		expect(registry.state(handle.turnId)).toBe("pausing");
		let continued = false;
		const checkpoint = handle.checkpoint().then(() => {
			continued = true;
		});
		await Promise.resolve();

		expect(pausedBoundaries).toBe(1);
		expect(registry.state(handle.turnId)).toBe("paused");
		expect(continued).toBe(false);
		expect(registry.continue(handle.turnId)).toBe("continued");
		await checkpoint;

		expect(continued).toBe(true);
		expect(registry.state(handle.turnId)).toBe("running");
	});

	it("aborts model and tool tokens and makes a stopped execution non-resumable", async () => {
		const registry = createCaptainExecutionControlRegistry();
		const handle = registry.register({
			turnId: "turn_captain_stop",
			onPaused: async () => {},
		});
		let modelReason: string | undefined;
		let toolReason: string | undefined;
		handle.modelCancellation.onAbort?.((reason) => {
			modelReason = reason;
		});
		handle.toolCancellation.onAbort?.((reason) => {
			toolReason = reason;
		});

		expect(registry.stop(handle.turnId)).toBe(true);

		expect(modelReason).toBe("cancelled");
		expect(toolReason).toBe("interrupted");
		expect(registry.continue(handle.turnId)).toBe("not_paused");
		await expect(handle.checkpoint()).rejects.toBeInstanceOf(
			CaptainExecutionStoppedError,
		);
	});
});
