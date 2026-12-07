import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	sortedJsonStringify,
	normalizeJsonValue,
} from "../../../../support/builders/graph/sortedJson";
import type { JsonObject } from "../../../../support/types";

describe("SANDBOX-001 bounded normalized admission remediation", () => {
	it("preserves root and nested JSON special keys in graph-builder normalized bytes", () => {
		const value = JSON.parse(
			'{"prototype":{"__proto__":"nested"},"constructor":"constructor-value","__proto__":{"marker":"captain"}}',
		) as JsonObject;
		const normalized = normalizeJsonValue(value) as JsonObject;
		const text = sortedJsonStringify(value);

		expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
		expect(Object.hasOwn(normalized, "constructor")).toBe(true);
		expect(Object.hasOwn(normalized, "prototype")).toBe(true);
		expect(
			Object.hasOwn(
				normalized.prototype as JsonObject,
				"__proto__",
			),
		).toBe(true);
		expect(text).toBe(
			'{\n  "__proto__": {\n    "marker": "captain"\n  },\n  "constructor": "constructor-value",\n  "prototype": {\n    "__proto__": "nested"\n  }\n}\n',
		);
		expect(createHash("sha256").update(text).digest("hex")).not.toBe(
			createHash("sha256")
				.update(sortedJsonStringify({}))
				.digest("hex"),
		);
	});
});
