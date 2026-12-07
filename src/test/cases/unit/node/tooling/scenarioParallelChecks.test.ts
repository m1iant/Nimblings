import { describe, expect, it } from "vitest";
import {
	boxContains,
	boxesOverlap,
	evaluateParallelRun,
	pathHitsBox,
	type ParallelRunFacts,
} from "../../../../tooling/replay/commands/scenarioParallelChecks";

const regions = [
	{ region_id: "parallel:fork_1", kind: "parallel" as const, title: "Parallel · 3 branches", fork_node_id: "fork_1", join_node_id: "join_1", node_ids: ["fork_1", "a_1", "b_1", "c_1", "join_1"] },
	{ region_id: "branch:fork_1:alpha", kind: "branch" as const, title: "alpha", parent_region_id: "parallel:fork_1", fork_node_id: "fork_1", join_node_id: "join_1", node_ids: ["a_1"] },
	{ region_id: "branch:fork_1:beta", kind: "branch" as const, title: "beta", parent_region_id: "parallel:fork_1", fork_node_id: "fork_1", join_node_id: "join_1", node_ids: ["b_1"] },
	{ region_id: "branch:fork_1:gamma", kind: "branch" as const, title: "gamma", parent_region_id: "parallel:fork_1", fork_node_id: "fork_1", join_node_id: "join_1", node_ids: ["c_1"] },
];

function facts(overrides: Partial<ParallelRunFacts> = {}): ParallelRunFacts {
	return {
		expectedBranches: ["alpha", "beta", "gamma"],
		regions,
		nodeRuns: [
			{ graph_node_id: "fork_1", node_run_id: "n0", status: "succeeded", started_ms: 0, terminal_ms: 10 },
			{ graph_node_id: "a_1", node_run_id: "n1", status: "succeeded", started_ms: 20, terminal_ms: 400 },
			{ graph_node_id: "b_1", node_run_id: "n2", status: "succeeded", started_ms: 21, terminal_ms: 410 },
			{ graph_node_id: "c_1", node_run_id: "n3", status: "succeeded", started_ms: 22, terminal_ms: 420 },
			{ graph_node_id: "join_1", node_run_id: "n4", status: "succeeded", started_ms: 430, terminal_ms: 440 },
		],
		toolIntervals: [
			{ graph_node_id: "a_1", tool_id: "tool:shell.exec", started_ms: 50, ended_ms: 380 },
			{ graph_node_id: "b_1", tool_id: "tool:shell.exec", started_ms: 60, ended_ms: 390 },
		],
		inputWaits: [{ graph_node_id: "c_1", created_ms: 70, answered_ms: 300 }],
		...overrides,
	};
}

describe("parallel Run behavior", () => {
	it("accepts one fork, three owned branches, overlapping real tool intervals and a single late join", () => {
		const result = evaluateParallelRun(facts());
		expect(result.failures).toEqual([]);
		expect(result.observed.overlappingBranches).toEqual([["alpha", "beta"]]);
		expect(result.observed.questionOpenWhileOthersRan).toBe(true);
	});

	it("rejects the wrong number of parallel or branch regions", () => {
		expect(evaluateParallelRun(facts({ regions: regions.slice(0, 3) })).failures.join()).toContain("branch regions");
		expect(evaluateParallelRun(facts({ regions: regions.slice(1) })).failures.join()).toContain("parallel region");
	});

	it("rejects a branch that is not owned by the parallel region or shares a node", () => {
		const shared = regions.map((region) => region.region_id === "branch:fork_1:beta" ? { ...region, node_ids: ["a_1", "b_1"] } : region);
		expect(evaluateParallelRun(facts({ regions: shared })).failures.join()).toContain("shares node");
		const orphan = regions.map((region) => region.region_id === "branch:fork_1:gamma" ? { ...region, parent_region_id: undefined } : region);
		expect(evaluateParallelRun(facts({ regions: orphan })).failures.join()).toContain("parent");
	});

	it("does not take visited nodes for parallelism: sequential tool intervals fail", () => {
		const sequential = facts({ toolIntervals: [
			{ graph_node_id: "a_1", tool_id: "tool:shell.exec", started_ms: 50, ended_ms: 100 },
			{ graph_node_id: "b_1", tool_id: "tool:shell.exec", started_ms: 100, ended_ms: 200 },
		] });
		expect(evaluateParallelRun(sequential).failures.join()).toContain("overlap");
	});

	it("rejects a join that ran twice or before a started branch ended", () => {
		const twice = facts({ nodeRuns: [...facts().nodeRuns, { graph_node_id: "join_1", node_run_id: "n5", status: "succeeded", started_ms: 450, terminal_ms: 460 }] });
		expect(evaluateParallelRun(twice).failures.join()).toContain("join");
		const early = facts({ nodeRuns: facts().nodeRuns.map((run) => run.graph_node_id === "join_1" ? { ...run, started_ms: 415 } : run) });
		expect(evaluateParallelRun(early).failures.join()).toContain("before");
	});

	it("rejects a questionnaire that was never open while both other branches were running tools", () => {
		const late = facts({ inputWaits: [{ graph_node_id: "c_1", created_ms: 395, answered_ms: 500 }] });
		expect(evaluateParallelRun(late).failures.join()).toContain("questionnaire");
	});

	it("rejects a fork that did not run exactly once", () => {
		const forkTwice = facts({ nodeRuns: [...facts().nodeRuns, { graph_node_id: "fork_1", node_run_id: "n9", status: "succeeded", started_ms: 5, terminal_ms: 6 }] });
		expect(evaluateParallelRun(forkTwice).failures.join()).toContain("fork");
	});
});

describe("region geometry", () => {
	it("tells containment, overlap and a path crossing a foreign node apart", () => {
		const outer = { left: 0, top: 0, right: 100, bottom: 100 };
		expect(boxContains(outer, { left: 10, top: 10, right: 90, bottom: 90 })).toBe(true);
		expect(boxContains(outer, { left: 10, top: 10, right: 120, bottom: 90 })).toBe(false);
		expect(boxesOverlap({ left: 0, top: 0, right: 50, bottom: 50 }, { left: 40, top: 40, right: 90, bottom: 90 })).toBe(true);
		expect(boxesOverlap({ left: 0, top: 0, right: 50, bottom: 50 }, { left: 50, top: 0, right: 90, bottom: 90 })).toBe(false);
		const line = Array.from({ length: 11 }, (_, i) => ({ x: i * 10, y: 25 }));
		expect(pathHitsBox(line, { left: 40, top: 10, right: 60, bottom: 40 })).toBe(true);
		expect(pathHitsBox(line, { left: 40, top: 60, right: 60, bottom: 90 })).toBe(false);
	});
});

import { isParallelLiveMoment } from "../../../../tooling/replay/commands/scenarioParallelChecks";

describe("the live moment of the parallel Run", () => {
	it("needs two branches inside a Shell command and a third asking the user", () => {
		expect(isParallelLiveMoment([
			{ branch: "a", runningTools: ["tool:shell.exec"] },
			{ branch: "b", runningTools: ["tool:shell.exec"] },
			{ branch: "c", runningTools: ["tool:user.input_request"] },
		])).toBe(true);
		expect(isParallelLiveMoment([
			{ branch: "a", runningTools: ["tool:shell.exec"] },
			{ branch: "b", runningTools: [] },
			{ branch: "c", runningTools: ["tool:user.input_request"] },
		])).toBe(false);
		expect(isParallelLiveMoment([
			{ branch: "a", runningTools: ["tool:shell.exec"] },
			{ branch: "b", runningTools: ["tool:shell.exec"] },
			{ branch: "c", runningTools: [] },
		])).toBe(false);
		expect(isParallelLiveMoment([
			{ branch: "a", runningTools: ["tool:shell.exec", "tool:user.input_request"] },
			{ branch: "b", runningTools: ["tool:shell.exec"] },
			{ branch: "c", runningTools: [] },
		])).toBe(false);
	});
});
