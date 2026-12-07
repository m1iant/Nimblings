import { describe, expect, it } from "vitest";

import { sortedJson, normalize } from "../../../../../core";

describe("SANDBOX-001 bounded normalized admission remediation", () => {
	it("preserves root and nested JSON special keys in core normalized bytes", () => {
		const value = JSON.parse(
			'{"prototype":{"constructor":"nested"},"constructor":{"prototype":true},"__proto__":{"__proto__":"captain"}}',
		) as Record<string, unknown>;
		const normalized = normalize(value) as Record<string, unknown>;

		expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
		expect(Object.hasOwn(normalized, "constructor")).toBe(true);
		expect(Object.hasOwn(normalized, "prototype")).toBe(true);
		expect(
			Object.hasOwn(Reflect.get(normalized, "__proto__") as object, "__proto__"),
		).toBe(true);
		expect(sortedJson(value)).toBe(
			'{"__proto__":{"__proto__":"captain"},"constructor":{"prototype":true},"prototype":{"constructor":"nested"}}',
		);
		expect(sortedJson(value)).not.toBe(sortedJson({}));
	});
});
