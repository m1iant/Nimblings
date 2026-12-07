import { describe, expect, it } from "vitest";

import type { JsonObject } from "../../../../../core";
import {
	createAgentSpawnToolHandlers,
	validateAgentSpawnToolInput,
	validateNewAgentSpawnToolInput,
} from "../../../../../tools/builtins/agentSpawn";

const invalid = [
	{ side: "allow", pattern: "api.*" },
	{ side: "allow", pattern: "*example.com" },
	{ side: "deny", pattern: "api.*" },
	{ side: "deny", pattern: "*example.com" },
] as const;

function input(domains: { allow?: "*" | string[]; deny?: string[] }): JsonObject {
	return { prompt: "Review the assigned work.", requested_ability_policy: { id: "domain_policy", web: { domains } } };
}

describe("domain patterns in new agent.spawn calls", () => {
	it.each(invalid)("agent.spawn rejects $pattern in web.domains.$side with its path and value", ({ side, pattern }) => {
		const path = `$.requested_ability_policy.web.domains.${side}[0]`;
		let failure: unknown;
		try {
			validateNewAgentSpawnToolInput(input({ [side]: [pattern] }));
		} catch (error) {
			failure = error;
		}
		expect.soft(failure).toMatchObject({ code: "tool_input_invalid", path });
		const message = failure instanceof Error ? failure.message : undefined;
		expect.soft(message).toContain(path);
		expect.soft(message).toContain(pattern);
	});

	describe.each(["allow", "deny"] as const)("valid web.domains.%s patterns", (side) => {
		it.each(["*", "*.example.com", "example.com"])("accepts %s", (pattern) => {
			const value = input({ [side]: [pattern] });
			expect(validateNewAgentSpawnToolInput(value)).toMatchObject(value);
		});
	});

	it("agent.spawn accepts the scalar wildcard allow list", () => {
		const value = input({ allow: "*" });
		expect(validateNewAgentSpawnToolInput(value)).toMatchObject(value);
	});

	it("uses the new-call validator in the actual tool handler", () => {
		const [handler] = createAgentSpawnToolHandlers({} as Parameters<typeof createAgentSpawnToolHandlers>[0]);
		expect(handler?.validate).toBe(validateNewAgentSpawnToolInput);
	});
});

describe("an already accepted agent.spawn call with invalid domain patterns", () => {
	it("still parses through the recovery validator and preserves both old lists", () => {
		const value = input({ allow: ["api.*"], deny: ["*example.com"] });
		expect(validateAgentSpawnToolInput(value)).toMatchObject(value);
	});
});
