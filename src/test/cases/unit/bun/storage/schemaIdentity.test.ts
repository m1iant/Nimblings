import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SESSION_SCHEMA_SQL } from "../../../../../storage/sqlite/schema/schema";

const REGISTERED_SCHEMA_HASH = "1688d9d81d4d656740eb95c219e6011b6e9db868133034685b99752d4d48f619";

describe("fresh schema identity", () => {
	it("keeps the registered schema text", () => {
		const actual = createHash("sha256").update(SESSION_SCHEMA_SQL).digest("hex");
		expect(actual, "The schema text changed: register a new hash here if intentional. There is no migration; older databases are refused").toBe(REGISTERED_SCHEMA_HASH);
	});
});
