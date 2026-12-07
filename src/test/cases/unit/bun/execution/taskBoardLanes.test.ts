import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import type { DraftGraph } from "../../../../../graph";
import { parseGraphSource } from "../../../../../graph/source";
import { createGraphTemplateCatalog, resolveGraphTemplateReferences } from "../../../../../graphTemplates";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { testTime } from "../../../../support/common/testTime";

let workspace: string;
beforeAll(async () => { workspace = await mkdtemp(join(tmpdir(), "nimblings-board-lanes-")); });
afterAll(async () => { await rm(workspace, { recursive: true, force: true }); });

/** Instantiate the shipped board and lane fragments, with one summarizer per lane. */
async function laneExample(files: string[]): Promise<DraftGraph> {
	const source = stringify({
		name: "Summarize files using two task-board lanes",
		execution_profile: { rerun: "safe", recovery: "restart", reason: "Each item is an independent summary." },
		templates: {
			board: { from: "task_board" }, lane: { from: "board_lane" },
			item: {
				params: [],
				nodes: {
					"msg_<%_n_%>": {
						kind: "TypeScriptNode", reads_variables: ["current_1"],
						code: 'const items = (ctx.variables.get("current_1") ?? {}) as Record<string, string>; return "Summarize item: " + items["lane_<%_n_%>"];',
					},
					"worker_<%_n_%>": {
						kind: "AINode", conversation_scope: "visit",
						initial_prompt: "Summarize the file named in your incoming message. Complete with data.verdict pass.",
						data_schema: { type: "object", properties: { verdict: { enum: ["pass"] } }, required: ["verdict"] },
					},
				},
				edges: { "msg_<%_n_%> > worker_<%_n_%>": null },
			},
		},
		uses: {
			board: [{ lanes: 2, out: "publish_1" }],
			lane: [1, 2].map(n => ({ board: "board_1", current: "current_1", fork: "fork_1", join: "join_1", work: `msg_${n}`, work_end: `worker_${n}` })),
			item: [{}, {}],
		},
		nodes: { start_1: { kind: "StartNode" }, publish_1: { kind: "OutputNode", format: "plain_text" }, done_1: { kind: "EndNode" } },
		edges: { "start_1 > fork_1": null, "publish_1 > done_1": null },
	}, { defaultStringType: "QUOTE_DOUBLE" });
	const resolved = await resolveGraphTemplateReferences(source, createGraphTemplateCatalog(workspace));
	expect(resolved.diagnostics).toEqual([]);
	const parsed = parseGraphSource(resolved.text, { templates: resolved.templates });
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
	const draft = parsed.revision.draft_graph;
	return { ...draft, contract: { ...draft.contract, variables: draft.contract.variables.map(variable => variable.name === "items_1" ? { ...variable, initial: files } : variable) } };
}

const completed = (ordinal: number) => ({ tool_call_id: `complete_${ordinal}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "Summarized item", data: { verdict: "pass" } } });

describe("Lanes that take items from the bundled task board templates", () => {
	it("hands every item to exactly one lane, and a lane that is done early takes the next item", async () => {
		const files = ["src/one.ts", "src/two.ts", "src/three.ts", "src/four.ts", "src/five.ts"];
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
		let slowEntered!: () => void;
		const slowStarted = new Promise<void>(resolve => { slowEntered = resolve; });
		let fastVisits = 0;
		let tookNextWhileSlowRunning = false;
		const f = await redesignFixture(await laneExample(files), async (request, ordinal) => {
			const row = f.db.sqlite.prepare("SELECT graph_node_id, status FROM node_runs WHERE node_run_id=?").get(request.provenance.node_run_id!) as { graph_node_id: string; status: string };
			if (row.graph_node_id === "worker_1") {
				slowEntered();
				await slowGate;
			} else {
				await slowStarted;
				if (++fastVisits === 2) {
					const slow = f.db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id='worker_1' ORDER BY attempt DESC LIMIT 1").get() as { status: string };
					tookNextWhileSlowRunning = slow.status === "running";
					releaseSlow();
				}
			}
			return completed(ordinal);
		});
		try {
			const flowRunId = await f.run();
			const claims = f.db.sqlite.prepare(
				"SELECT n.graph_node_id AS node, r.text_body AS text FROM node_runs n JOIN node_results r ON r.node_run_id=n.node_run_id WHERE n.flow_run_id=? AND n.graph_node_id IN ('claim_1','claim_2') ORDER BY n.started_at, n.node_run_id",
			).all(flowRunId) as { node: string; text: string }[];
			const taken = claims.filter((claim) => claim.text !== "none");
			expect(taken.map((claim) => claim.text).sort()).toEqual([...files].sort());
			expect(new Set(taken.map((claim) => claim.node))).toEqual(new Set(["claim_1", "claim_2"]));
			expect(claims.filter((claim) => claim.text === "none").map((claim) => claim.node).sort()).toEqual(["claim_1", "claim_2"]);
			const board = JSON.parse((f.db.sqlite.prepare("SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='board_1'").get(flowRunId) as { value_json: string }).value_json);
			expect(board.todo).toEqual([]);
			expect(board.taken).toEqual({});
			expect(Object.keys(board.done).sort()).toEqual([...files].sort());
			expect(Object.values(board.done)).toEqual(files.map(() => "passed"));
			expect(tookNextWhileSlowRunning).toBe(true);
			const joined = f.db.sqlite.prepare(
				"SELECT r.text_body AS text FROM node_runs n JOIN node_results r ON r.node_run_id=n.node_run_id WHERE n.flow_run_id=? AND n.graph_node_id='join_1'",
			).get(flowRunId) as { text: string };
			expect(joined.text).toContain("Done:\n");
			expect(joined.text).not.toContain("Left over:");
		} finally {
			releaseSlow();
			await f.services.agentRuntime.stop();
		}
	}, testTime(30_000));

	it("starts one lane for one item and none for no item", async () => {
		for (const [files, lanes] of [[["src/only.ts"], ["claim_1"]], [[], []]] as const) {
			const f = await redesignFixture(await laneExample([...files]), (ignoredRequest, ordinal) => completed(ordinal));
			try {
				const flowRunId = await f.run();
				const started = f.db.sqlite.prepare("SELECT DISTINCT graph_node_id AS node FROM node_runs WHERE flow_run_id=? AND graph_node_id LIKE 'claim_%' ORDER BY 1").all(flowRunId) as { node: string }[];
				expect(started.map((row) => row.node)).toEqual([...lanes]);
			} finally {
				await f.services.agentRuntime.stop();
			}
		}
	}, testTime(30_000));
});
