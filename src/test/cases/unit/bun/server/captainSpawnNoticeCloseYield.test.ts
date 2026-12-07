import { afterEach, describe, expect, it, vi } from "vitest";

import { ExecutionIntentionalYieldError, SESSION_RUNTIME_CLOSING_MESSAGE } from "../../../../../execution";
import { deliverTeammateAgentSpawnNoticesAndKick, deliverCaptainSpawnNoticesAndKick } from "../../../../../server/captain/captainRuntimeNotices";

vi.mock("../../../../../execution", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../../../execution")>()),
	deliverCaptainSpawnNotices: () => ["conversation_captain"],
	deliverTeammateAgentSpawnNotices: () => ["conversation_teammate"],
}));

// Trial A T6: only the Session close's own yield is an expected cancellation of the notice Turn; every other failure stays visible.
describe("Agent spawn notice kick failures", () => {
	afterEach(() => vi.restoreAllMocks());

	const runCaptain = async (error: Error) => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		deliverCaptainSpawnNoticesAndKick({ db: {}, captainInteractionService: { kickCaptainQueue: () => Promise.reject(error) } } as never);
		await new Promise((resolve) => setTimeout(resolve, 10));
		return errors.mock.calls.filter((call) => String(call[0]).includes("did not start the Agent spawn notice")).length;
	};
	const runTeammate = async (error: Error) => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		deliverTeammateAgentSpawnNoticesAndKick({ db: {}, agentRuntime: { drainReadyTurns: () => Promise.reject(error) } } as never);
		await new Promise((resolve) => setTimeout(resolve, 10));
		return errors.mock.calls.filter((call) => String(call[0]).includes("did not start the Agent spawn notice")).length;
	};
	const closing = () => new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
	const otherYield = () => new ExecutionIntentionalYieldError("another boundary");

	for (const [name, run] of [["Captain", runCaptain], ["Teammate", runTeammate]] as const) {
		it(`${name}: stays quiet for the closing-Session yield`, async () => {
			expect(await run(closing())).toBe(0);
		});
		it(`${name}: still reports another kind of yield`, async () => {
			expect(await run(otherYield())).toBe(1);
		});
		it(`${name}: still reports an ordinary error`, async () => {
			expect(await run(new Error("boom"))).toBe(1);
		});
		it(`${name}: still reports a plain Error that merely carries the closing message`, async () => {
			expect(await run(new Error(SESSION_RUNTIME_CLOSING_MESSAGE))).toBe(1);
		});
	}
});
