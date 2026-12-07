import { describe, expect, it } from "vitest";

import { normalizedGraphJson, normalize, hashGraphPayload } from "../../../../../graph/revisionIdentity";

describe("SANDBOX-001 bounded normalized admission remediation", () => {
	it("preserves root and nested JSON special keys in graph hashes", () => {
		const value = JSON.parse(
			'{"prototype":{"prototype":"nested"},"constructor":2,"__proto__":{"constructor":1}}',
		) as Record<string, unknown>;
		const normalized = normalize(value) as Record<string, unknown>;

		expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
		expect(Object.hasOwn(normalized, "constructor")).toBe(true);
		expect(Object.hasOwn(normalized, "prototype")).toBe(true);
		expect(normalizedGraphJson(value)).toBe(
			'{"__proto__":{"constructor":1},"constructor":2,"prototype":{"prototype":"nested"}}',
		);
		expect(hashGraphPayload(value)).not.toBe(hashGraphPayload({}));
	});
});
