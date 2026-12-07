import { describe, expect, it } from "vitest";

import { parseMcpToolId, toMcpToolId } from "../../../../../mcp";

describe("mcp: tool ids", () => {
	it("preserves normalized MCP identities independently of fixture managers", () => {
		expect(
			toMcpToolId({ server_id: "github", tool_name: "issues.search" }),
		).toBe("mcp:github.issues.search");
		expect(parseMcpToolId("mcp:github.issues.search")).toEqual({
			server_id: "github",
			tool_name: "issues.search",
		});
		expect(parseMcpToolId("mcp.resource.read")).toBeNull();
		expect(() =>
			toMcpToolId({ server_id: "bad/server", tool_name: "search" }),
		).toThrowError(
			new Error(
				'MCP server_id "bad/server" must use letters, numbers, "_" or "-".',
			),
		);
	});
});
