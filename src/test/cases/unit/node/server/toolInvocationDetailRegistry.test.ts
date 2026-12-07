import { describe, expect, it } from "vitest";

import { selectToolInvocationDetailPlan } from "../../../../../server/operations/toolInvocationDetailRegistry";

describe("server OperationDetail tool invocation registry", () => {
	it("selects top-level and sub-renderer plans from the durable tool id", () => {
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:shell.exec",
				tool_kind: "builtin",
			}),
		).toEqual({ detail_kind: "shell" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:unknown.shell",
				tool_kind: "shell",
			}),
		).toEqual({ detail_kind: "tool", tool_renderer_hint: "generic" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:search.grep",
				tool_kind: "builtin",
			}),
		).toEqual({ detail_kind: "search" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:search.glob",
				tool_kind: "shell",
			}),
		).toEqual({ detail_kind: "search" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:file.write",
				tool_kind: "file",
			}),
		).toEqual({ detail_kind: "file_change" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:file.update",
				tool_kind: "file",
			}),
		).toEqual({ detail_kind: "file_change" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:file.read",
				tool_kind: "file",
			}),
		).toEqual({ detail_kind: "file_read" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:agent.spawn",
				tool_kind: "builtin",
			}),
		).toEqual({ detail_kind: "agent" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:skill.load",
				tool_kind: "builtin",
			}),
		).toEqual({ detail_kind: "tool", tool_renderer_hint: "skill" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:skill.resource.read",
				tool_kind: "skill_loader",
			}),
		).toEqual({ detail_kind: "tool", tool_renderer_hint: "skill" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "mcp:github.issues.search",
				tool_kind: "builtin",
			}),
		).toEqual({ detail_kind: "tool", tool_renderer_hint: "mcp" });
		expect(
			selectToolInvocationDetailPlan({
				tool_id: "tool:custom.lookup",
				tool_kind: "builtin",
			}),
		).toEqual({ detail_kind: "tool", tool_renderer_hint: "generic" });
	});
});
