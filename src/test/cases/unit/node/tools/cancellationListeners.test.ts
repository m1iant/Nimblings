import { describe, expect, it } from "vitest";

import { createToolCancellationBridge, createToolCancellationController } from "../../../../../tools/cancellation";

// OnAbort hands back a disposer, so a wait that ends without an abort takes its listener back.

describe("tool cancellation listener disposers", () => {
	for (const make of [
		{ name: "controller", create: () => { const controller = createToolCancellationController(); return { token: controller, abort: () => controller.abort("cancelled") }; } },
		{ name: "bridge", create: () => { const controller = createToolCancellationController(); return { token: createToolCancellationBridge(controller) as NonNullable<ReturnType<typeof createToolCancellationBridge>>, abort: () => controller.abort("cancelled") }; } },
	] as const) {
		it(`removes the first, a middle and the last of several listeners (${make.name})`, () => {
			const { token, abort } = make.create();
			const called: string[] = [];
			const disposers = ["a", "b", "c", "d"].map((name) => token.onAbort?.(() => called.push(name)) as () => void);
			expect(disposers.every((dispose) => typeof dispose === "function")).toBe(true);
			disposers[0]!();
			disposers[2]!();
			disposers[3]!();
			abort();
			expect(called).toEqual(["b"]);
		});

		it(`is idempotent, and one function registered twice is two registrations (${make.name})`, () => {
			const { token, abort } = make.create();
			let calls = 0;
			const listener = () => { calls += 1; };
			const first = token.onAbort?.(listener) as () => void;
			token.onAbort?.(listener);
			first();
			first();
			abort();
			expect(calls).toBe(1);
		});

		it(`a disposer called after the abort does nothing, and a listener added after it is called at once (${make.name})`, () => {
			const { token, abort } = make.create();
			let calls = 0;
			const dispose = token.onAbort?.(() => { calls += 1; }) as () => void;
			abort();
			expect(calls).toBe(1);
			expect(() => dispose()).not.toThrow();
			token.onAbort?.(() => { calls += 1; });
			expect(calls).toBe(2);
		});
	}
});
