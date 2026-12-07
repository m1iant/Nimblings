import { describe, expect, it } from "vitest";
import { revalidateHistoricalModelCallChannel } from "../../../tooling/replay/engine/modelCallChannelResolver";
import {
	authorityRestorationSnapshot,
	resolve,
	resolveAgainstDb,
	totalChanges,
	withProductionResolverFixture,
} from "../../../support/replay/engine/modelCallChannelResolverProductionPathHarness.support";

/**
 * product-path controls. The superseded queue/lease/capture/Event
 * envelope forgery matrix intentionally does not live here: those facts no
 * longer exist, while schema/fact-owner suites own impossible-row rejection.
 */
describe("REPLAY-002 product ModelCall/channel authority", () => {
	it("keeps Captain, Graph, spawned, and Teammate routes stable through a query-only physical reopen", async () => {
		await withProductionResolverFixture(async (fixture) => {
			const expected = {
				captain: resolve(fixture, fixture.captainCall),
				graph: resolve(fixture, fixture.parentCall),
				childA: resolve(fixture, fixture.childACall),
				childB: resolve(fixture, fixture.childBCall),
				existing: resolve(fixture, fixture.existingCall),
				reviewer: resolve(fixture, fixture.reviewerOriginCall),
			};
			expect(expected).toMatchObject({
				captain: { channel_id: "captain" },
				graph: { channel_id: "spawn-parent" },
				childA: { channel_id: "child-a" },
				childB: { channel_id: "child-b" },
				reviewer: { channel_id: "reviewer-origin" },
			});
			const durableBefore = authorityRestorationSnapshot(fixture.db);
			const reopened = await fixture.reopenDb();
			reopened.sqlite.exec("PRAGMA query_only = ON");
			const beforeReads = totalChanges(reopened);
			expect({
				captain: resolveAgainstDb(reopened, fixture.scenarioInput, fixture.captainCall),
				graph: resolveAgainstDb(
					reopened,
					fixture.scenarioInput,
					fixture.parentCall,
				),
				childA: resolveAgainstDb(
					reopened,
					fixture.scenarioInput,
					fixture.childACall,
				),
				childB: resolveAgainstDb(
					reopened,
					fixture.scenarioInput,
					fixture.childBCall,
				),
				existing: resolveAgainstDb(
					reopened,
					fixture.scenarioInput,
					fixture.existingCall,
				),
				reviewer: resolveAgainstDb(
					reopened,
					fixture.scenarioInput,
					fixture.reviewerOriginCall,
				),
			}).toEqual(expected);
			expect(totalChanges(reopened)).toBe(beforeReads);
			expect(authorityRestorationSnapshot(reopened)).toBe(durableBefore);
		});
	});

	it("revalidates a frozen Graph and spawned route against the exact current owners", async () => {
		await withProductionResolverFixture((fixture) => {
			for (const call of [fixture.parentCall, fixture.childACall] as const) {
				const expected = resolve(fixture, call);
				expect(
					revalidateHistoricalModelCallChannel({
						scenario_input: fixture.scenarioInput,
						model_call_id: call.callContext.model_call_id,
						operation_id: call.callContext.operation_id,
						expected_resolution: expected,
						db: fixture.db,
					}),
				).toEqual(expected);
			}
		});
	});
});
