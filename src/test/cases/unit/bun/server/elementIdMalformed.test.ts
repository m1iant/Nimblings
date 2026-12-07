import { describe, expect, it } from "vitest";

import { getElementPageRoute } from "../../../../../server";
import { ensureCaptainActorConversation } from "../../../../../storage";
import {
	createTeammateAppServerContext,
	createInMemoryTeammateRegistry,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const PREFIXES = [
	"actor:",
	"teammate:",
	"conversation:",
	"conversation-turn:",
	"message:",
	"command:",
	"input-request:",
	"output-node-emission:",
	"graph:",
	"graph-version:",
	"flow-run:",
	"operation:",
	"skill-catalog-entry:",
	"skill-catalog-resource:",
];

const SUFFIXES = [
	"",
	"%E0%A4%A",
	"%",
	"a:b:c",
	":",
	":turn",
	"conversation:",
	"%3A",
	"missing%20id",
	"missing_id",
];

const OTHER_IDS = [
	"",
	"unknown:value",
	"unknown",
	"Captain",
	"root:",
	"mcp-runtime:",
	"skill-catalog:",
	"%E0%A4%A",
];

describe("Element page responses for malformed or unknown element IDs", () => {
	it("answers every malformed, empty, undecodable, or unknown element ID with the exact not_found body", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			title: "Captain",
		});
		const context = createTeammateAppServerContext(
			db,
			createInMemoryTeammateRegistry([]).registry,
		);
		const elementIds = [
			...PREFIXES.flatMap((prefix) => SUFFIXES.map((suffix) => `${prefix}${suffix}`)),
			...OTHER_IDS,
		];
		for (const elementId of elementIds) {
			const response = await getElementPageRoute(context, {
				sessionId: context.sessionId,
				elementId,
			});
			expect(response, elementId).toEqual({
				http_status: 404,
				body: {
					status: "not_found",
					session_id: context.sessionId,
					element_id: elementId,
				},
			});
		}
	});

	it("decodes percent-encoded actor IDs but reads conversation IDs as written", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			title: "Captain",
		});
		const context = createTeammateAppServerContext(
			db,
			createInMemoryTeammateRegistry([]).registry,
		);
		const status = async (elementId: string) =>
			(await getElementPageRoute(context, { sessionId: context.sessionId, elementId }))
				.http_status;
		expect(await status("actor:actor_captain")).toBe(200);
		expect(await status("actor:actor%5Fcaptain")).toBe(200);
		expect(await status("conversation:conversation_captain")).toBe(200);
		expect(await status("conversation:conversation%5Fcaptain")).toBe(404);
	});
});
