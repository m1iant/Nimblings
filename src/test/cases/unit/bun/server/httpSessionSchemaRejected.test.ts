import { describe, expect, it } from "vitest";

import { listenAppServerNodeHttpServer } from "../../../../../server";
import { SessionSchemaRejectedError } from "../../../../../storage/sqlite/schema/schemaInstaller";

describe("opening a Session whose database is of another schema version", () => {
	it("answers the request with the reason in words, not a generic server error", async () => {
		const reason = "Database objects do not exactly match the Session schema. Please create a new Session.";
		const listener = await listenAppServerNodeHttpServer(undefined, {
			resolveContext: async () => { throw new SessionSchemaRejectedError(reason); },
		});
		try {
			const response = await fetch(`${listener.url}/sessions/old_session/page`);
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ status: "error", code: "session_schema_rejected", message: reason });
		} finally {
			await listener.close();
		}
	});

	it("still answers any other failure of opening as a generic server error", async () => {
		const listener = await listenAppServerNodeHttpServer(undefined, {
			resolveContext: async () => { throw new Error("secret detail"); },
		});
		try {
			const response = await fetch(`${listener.url}/sessions/old_session/page`);
			expect(response.status).toBe(500);
			expect(JSON.stringify(await response.json())).not.toContain("secret detail");
		} finally {
			await listener.close();
		}
	});
});
