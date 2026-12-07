import { describe, expect, it } from "vitest";

import { runProductSessionStartupSequence, startNimblingsServer } from "../../../../../server/bootstrap/start";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { prepareSessionRuntimeStartup } from "../../../../../storage/sessions/sessionRuntimeLifecycle";

describe("ordinary product startup cutover", () => {
	it("ordinary host defaults cannot enable the test takeover capability", async () => {
		let called = false;
		await expect(startNimblingsServer({ testCheckpointTakeover() { called = true; return undefined; } })).rejects.toThrow("explicitly configured offline test host");
		expect(called).toBe(false);
	});
	it("an explicitly supplied checkpoint test takeover runs before recovery and substitutes only that startup", async () => {
		const db = await openTempSessionDb();
		prepareSessionRuntimeStartup(db);
		const order: string[] = [];
		const input = {
			sessionId: db.session.session_id, db,
			beforeSessionRuntimeStart() { order.push("open"); },
			async testCheckpointTakeover() {
				expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_runtime_epochs").get()).toEqual({ n: 1 });
				order.push("takeover");
				return "reattached";
			},
			recover() { order.push("ordinary-recovery"); return "ordinary"; },
			startRuntime(recovery: string | undefined) { order.push(`runtime:${recovery}`); },
		};
		await runProductSessionStartupSequence(input);
		expect(order).toEqual(["open", "takeover", "runtime:reattached"]);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_runtime_epochs").get()).toEqual({ n: 1 });
		order.length = 0;
		await runProductSessionStartupSequence({ ...input, testCheckpointTakeover: undefined });
		expect(order).toEqual(["open", "ordinary-recovery", "runtime:ordinary"]);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_runtime_epochs").get()).toEqual({ n: 2 });
	});

	it("runs optional reconstruction before starting the current-process runtime", async () => {
		const db = await openTempSessionDb();
		const order: string[] = [];

		await runProductSessionStartupSequence({
			sessionId: db.session.session_id,
			db,
			async beforeSessionRuntimeStart(input) {
				expect(input).toEqual({
					sessionId: db.session.session_id,
					db,
				});
				order.push("reconstruct");
			},
			startRuntime() {
				order.push("runtime");
			},
		});

		expect(order).toEqual(["reconstruct", "runtime"]);
	});

	it("does not start the runtime when optional reconstruction fails", async () => {
		const db = await openTempSessionDb();
		let started = false;

		await expect(
			runProductSessionStartupSequence({
				sessionId: db.session.session_id,
				db,
				beforeSessionRuntimeStart() {
					throw new Error("bounded_reconstruction_failure");
				},
				startRuntime() {
					started = true;
				},
			}),
		).rejects.toThrow("bounded_reconstruction_failure");
		expect(started).toBe(false);
	});
});
