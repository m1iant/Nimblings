import { describe, expect, it } from "vitest";

import { type DraftGraph, compileGraph, validateDraftGraph } from "../../../../../graph";
import { createGraphWithSnapshot, ensureCaptainActorConversation, parseGraphSnapshot } from "../../../../../storage";
import { buildLinearDraftGraph, graphSnapshotDocument } from "../../../../support";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };
const invalid = [
	{ side: "allow", pattern: "api.*" },
	{ side: "allow", pattern: "*example.com" },
	{ side: "deny", pattern: "api.*" },
	{ side: "deny", pattern: "*example.com" },
] as const;

function draftWithDomains(domains: { allow?: "*" | string[]; deny?: string[] }): DraftGraph {
	const draft = buildLinearDraftGraph();
	const node = draft.nodes.find((node) => node.graph_node_id === "ai_complete")!;
	node.ability_request = { id: "domain_policy", profile: "custom", web: { domains } };
	return draft;
}

describe("domain patterns when authoring a new Graph", () => {
	it.each(invalid)("rejects $pattern in web.domains.$side with its path and value", async ({ side, pattern }) => {
		const draft = draftWithDomains({ [side]: [pattern] });
		const index = draft.nodes.findIndex((node) => node.graph_node_id === "ai_complete");
		const path = `$.nodes[${index}].ability_request.web.domains.${side}[0]`;
		const input = { draft, actor, projectRoot: process.cwd() };
		const validation = await validateDraftGraph(input);
		expect.soft(validation.ok).toBe(false);
		const issue = validation.diagnostics.find((issue) => issue.path === path);
		expect.soft(issue).toMatchObject({ code: "GRAPH_DOMAIN_PATTERN_INVALID", severity: "error", path });
		expect.soft(issue?.message).toContain(path);
		expect.soft(issue?.message).toContain(pattern);
		expect.soft((await compileGraph(input)).ok).toBe(false);
	});

	describe.each(["allow", "deny"] as const)("valid web.domains.%s patterns", (side) => {
		it.each(["*", "*.example.com", "example.com"])("compiles %s", async (pattern) => {
			const draft = draftWithDomains({ [side]: [pattern] });
			const result = await compileGraph({ draft, actor, projectRoot: process.cwd() });
			expect(result).toMatchObject({ ok: true, diagnostics: [] });
		});
	});

	it("accepts the scalar wildcard allow list", async () => {
		const result = await compileGraph({ draft: draftWithDomains({ allow: "*" }), actor, projectRoot: process.cwd() });
		expect(result).toMatchObject({ ok: true, diagnostics: [] });
	});
});

describe("a stored GraphSnapshot with invalid domain patterns", () => {
	it("still parses and runs its AINode to completion without reapplying authoring checks", async () => {
		const domains = { allow: ["api.*"], deny: ["*example.com"] };
		const snapshot = graphSnapshotDocument(draftWithDomains(domains));
		const parsed = parseGraphSnapshot(snapshot);
		expect(parsed.graph.nodes.find((node) => node.graph_node_id === "ai_complete")?.ability_request?.web?.domains).toEqual(domains);
		const db = await openTempSessionDb("legacy_domain_patterns");
		ensureCaptainActorConversation(db);
		// A historical snapshot is already authored; insert through its real storage writer, not the new-draft compiler.
		createGraphWithSnapshot(db, {
			graph_id: "graph_legacy_domains", graph_snapshot_id: "snapshot_legacy_domains",
			graph_json: snapshot,
		});
		let modelRequests = 0;
		const services = createCurrentTestFlowServices({ db, modelCompletion: () => {
			modelRequests += 1;
			return "Legacy snapshot still executes.";
		} });
		try {
			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId: "snapshot_legacy_domains", clientCommandId: "run_legacy_domains", requestedBy: { actorId: "actor_captain" },
			});
			expect(started.status).toBe("accepted");
			expect(await services.flowRuntimeService.kick({ flowRunId: started.flowRunId }))
				.toMatchObject({ result: { kind: "terminal", status: "succeeded" } });
			expect(modelRequests).toBe(1);
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId))
				.toEqual({ status: "succeeded" });
		} finally {
			await services.agentRuntime.stop();
		}
	});
});
