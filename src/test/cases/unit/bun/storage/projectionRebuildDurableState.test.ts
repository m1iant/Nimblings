import { describe, expect, it } from "vitest";

import { submitCommand } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Fresh fact durability excludes legacy projection rebuild", () => {
	it("keeps rejected normalized admission outside both Command and Event facts", async () => {
		const db = await openTempSessionDb();
		const before = normalizedCounts(db);

		expect(
			submitCommand(db, {
				client_command_id: "client_projection_boundary_missing_input",
				command_type: "input.answer",
				input_request_id: "input_request_missing",
				answer: "not admitted",
			}),
		).toMatchObject({ kind: "rejected" });
		expect(normalizedCounts(db)).toEqual(before);
	});
});

function normalizedCounts(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): Record<string, number> {
	return Object.fromEntries(
		["commands", "events", "turns", "operations", "node_results"].map(
			(table) => [
				table,
				(
					db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
						count: number;
					}
				).count,
			],
		),
	);
}
