import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SESSION_SCHEMA_SQL } from "../../../../../storage/sqlite/schema/schema";

const REGISTERED_SCHEMA_HASH = "eba5065522b00bdc6f9133b29cd8cd65e6ec16a341588237cec8ed354222c7ed";

describe("fresh schema identity", () => {
	it("keeps the registered schema text", () => {
		const actual = createHash("sha256").update(SESSION_SCHEMA_SQL).digest("hex");
		expect(actual, "The schema text changed: register a new hash here if intentional. There is no migration; older databases are refused").toBe(REGISTERED_SCHEMA_HASH);
	});
});
