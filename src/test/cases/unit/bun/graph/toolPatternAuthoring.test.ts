import { describe, expect, it } from "vitest";

import { toolPatternIssueMessage } from "../../../../../core";
import { type DraftGraph, validateDraftGraph } from "../../../../../graph/index";
import {
	createFlowRun,
	createGraphWithSnapshot,
	markFlowRunRunning,
} from "../../../../../storage";
import { parseGraphSnapshot } from "../../../../../storage/graphs/graphSnapshotCodec";
import { buildLinearDraftGraph, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};

const UNMATCHABLE = {
	id: "policy_unmatchable",
	profile: "custom",
	tools: { toolIds: { deny: ["file.read"] } },
	mcp: { tools: { deny: ["search"] } },
};

function draftWithPolicy(policy: unknown): DraftGraph {
	const draft = buildLinearDraftGraph();
	const aiNode = draft.nodes.find((node) => node.graph_node_id === "ai_complete");
	if (!aiNode) throw new Error("Missing fixture AINode");
	(aiNode as { ability_request?: unknown }).ability_request = policy;
	return draft;
}

function nodeIndex(draft: DraftGraph): number {
	return draft.nodes.findIndex((node) => node.graph_node_id === "ai_complete");
}

describe("unmatchable tool patterns in a new Graph draft", () => {
	it("rejects an unmatchable tools.toolIds or mcp.tools entry with its path, value, and fix", async () => {
		const draft = draftWithPolicy(UNMATCHABLE);
		const index = nodeIndex(draft);
		const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		const issues = result.diagnostics.filter((item) => item.code === "GRAPH_TOOL_PATTERN_UNMATCHABLE");
		expect(issues.map(({ path, message, severity }) => ({ path, message, severity }))).toEqual([
			{
				path: `$.nodes[${index}].ability_request.tools.toolIds.deny[0]`,
				message: `Node ai_complete: ${toolPatternIssueMessage({ path: `$.nodes[${index}].ability_request.tools.toolIds.deny[0]`, pattern: "file.read", domain: "tools" })}`,
				severity: "error",
			},
			{
				path: `$.nodes[${index}].ability_request.mcp.tools.deny[0]`,
				message: `Node ai_complete: ${toolPatternIssueMessage({ path: `$.nodes[${index}].ability_request.mcp.tools.deny[0]`, pattern: "search", domain: "mcp" })}`,
				severity: "error",
			},
		]);
	});

	it("accepts full IDs and the patterns the matcher supports", async () => {
		const draft = draftWithPolicy({
			id: "policy_valid",
			profile: "custom",
			tools: { toolIds: { allow: ["tool:*", "mcp:github.*"], deny: ["tool:file.read"] } },
			mcp: { tools: { allow: "*", deny: ["mcp:github.search", "*.search", "*search", "mcp:*"] } },
		});
		const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
		expect(result.diagnostics.filter((item) => item.code === "GRAPH_TOOL_PATTERN_UNMATCHABLE")).toEqual([]);
		expect(result.ok).toBe(true);
	});
});

describe("a stored GraphSnapshot that already has an unmatchable tool pattern", () => {
	it("still parses and still starts a Flow", async () => {
		const document = graphSnapshotDocument(draftWithPolicy(UNMATCHABLE));
		expect(() => parseGraphSnapshot(document)).not.toThrow();
		const db = await openTempSessionDb();
		createGraphWithSnapshot(db, {
			graph_id: "graph_old_pattern",
			graph_snapshot_id: "snapshot_old_pattern",
			graph_json: document,
		});
		createFlowRun(db, { flow_run_id: "flow_old_pattern", graph_snapshot_id: "snapshot_old_pattern" });
		expect(() => markFlowRunRunning(db, "flow_old_pattern")).not.toThrow();
		expect(
			db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow_old_pattern'").get(),
		).toEqual({ status: "running" });
	});
});
