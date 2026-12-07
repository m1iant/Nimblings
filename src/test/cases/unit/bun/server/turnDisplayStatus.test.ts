import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { readTurnMarkerStatus } from "../../../../../server/readModel/elementTreeNodes";

function contextWithStartedAt(startedAt: string | null): AppServerContext {
	const statement = { get: () => ({ started_at: startedAt }), all: () => [] };
	return { db: { sqlite: { prepare: () => statement } } } as unknown as AppServerContext;
}

describe("navigation status of a Turn", () => {
	it("shows a Turn that started and went back to queued as running", () => {
		expect(readTurnMarkerStatus(contextWithStartedAt("2026-10-30T00:00:00Z"), { turn_id: "turn", status: "queued" })).toBe("running");
	});

	it("keeps a Turn that has not started as queued", () => {
		expect(readTurnMarkerStatus(contextWithStartedAt(null), { turn_id: "turn", status: "queued" })).toBe("queued");
	});
});
