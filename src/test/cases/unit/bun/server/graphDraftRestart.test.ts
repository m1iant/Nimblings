import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	GraphPreviewRecord,
	SessionPageDTO,
} from "../../../../../server";
import { testTime } from "../../../../support/common/testTime";

const owned: string[] = [];
afterEach(() => {
	if (owned.length) owned.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
});

describe("Graph draft persistence across real process lifetimes", () => {
	it("retains unrun create/update/restore identity and rename, then runs only the explicitly confirmed exact revision once", () => {
		const root = resolve(
			process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? "src/test/test-results/graph-draft-restart",
		);
		mkdirSync(root, { recursive: true });
		const workspace = mkdtempSync(join(root, "restart-"));
		owned.push(workspace);
		const create = run(workspace, "create");
		expect(create.counts).toMatchObject({
			graphs: 1,
			snapshots: 1,
			flows: 0,
			modelCalls: 0,
			nodeRuns: 0,
		});
		expect(create.first.confirmed_graph_version_id).toBeUndefined();
		expect(create.page.graphs).toEqual([]);
		expect(create.page.preview_graphs).toHaveLength(1);
		const update = run(workspace, "update", create);
		expect(update.before).toEqual(create.first);
		expect(update.beforeLatest).toEqual(create.latest);
		expect(update.latest.graph_id).toBe(create.first.graph_id);
		expect(update.latest.revision_ordinal).toBe(2);
		expect(update.priorFlowCount).toBe(0);
		expect(update.counts.flows).toBe(0);
		const executed = run(workspace, "run", update);
		expect(executed.before).toEqual(create.first);
		expect(executed.beforeLatest).toEqual(update.latest);
		expect(executed.priorFlowCount).toBe(0);
		expect(executed.latest).toMatchObject({
			graph_id: create.first.graph_id,
			revision_ordinal: 3,
			preview_hash: create.first.preview_hash,
			restored_from_preview_id: create.first.graph_preview_id,
		});
		expect(executed.counts).toEqual({
			graphs: 1,
			snapshots: 3,
			flows: 1,
			modelCalls: 0,
			nodeRuns: 2,
		});
		expect(executed.flows).toEqual([
			expect.objectContaining({
				graph_snapshot_id: executed.latest.graph_snapshot_id,
				status: "succeeded",
			}),
		]);
		const reopened = run(workspace, "read", executed);
		expect(reopened.beforeLatest).toEqual(executed.latest);
		expect(reopened.flows).toEqual(executed.flows);
		expect(reopened.counts).toEqual(executed.counts);
		expect(reopened.revisions).toHaveLength(3);
		expect(reopened.title).toEqual({ title: "Renamed after restart" });
		for (const result of [create, update, executed, reopened]) {
			expect(result.inspected.ok).toBe(true);
			expect(result.list.ok).toBe(true);
			expect(JSON.stringify(result.missing)).toContain(
				"does not exist in this Session",
			);
			expect(result.integrity).toEqual([{ integrity_check: "ok" }]);
			expect(result.foreignKeys).toEqual([]);
		}
		expect(
			new Set([create.pid, update.pid, executed.pid, reopened.pid]).size,
		).toBe(4);
		if (process.env.NIMBLINGS_TEST_OUTPUT_DIR)
			appendFileSync(
				join(root, "restart-processes.jsonl"),
				`${JSON.stringify({
					workspace,
					pids: [create.pid, update.pid, executed.pid, reopened.pid],
					ports: [],
					exited: true,
					counts: reopened.counts,
					flow: reopened.flows,
					graph_id: create.first.graph_id,
					first_preview_id: create.first.graph_preview_id,
					restored_preview_id: reopened.latest.graph_preview_id,
				})}\n`,
			);
		console.info(
			`Graph restart fixture PIDs ${[create.pid, update.pid, executed.pid, reopened.pid].join(", ")}; no listeners; each exited 0; ${workspace} cleaned by afterEach.`,
		);
	}, testTime(60_000));
});

type Receipt = {
	pid: number;
	first: GraphPreviewRecord;
	latest: GraphPreviewRecord;
	before?: GraphPreviewRecord;
	beforeLatest?: GraphPreviewRecord;
	priorFlowCount: number;
	counts: {
		graphs: number;
		snapshots: number;
		flows: number;
		modelCalls: number;
		nodeRuns: number;
	};
	page: SessionPageDTO;
	revisions: GraphPreviewRecord[];
	flows: unknown[];
	inspected: { ok: boolean };
	list: { ok: boolean };
	missing: unknown;
	title: unknown;
	integrity: unknown[];
	foreignKeys: unknown[];
};
function run(workspace: string, mode: string, previous?: Receipt): Receipt {
	const child = spawnSync(
		process.execPath,
		[
			resolve(
				"src/test/support/fixtures/server/graphAuthoringRestartProcess.ts",
			),
			workspace,
			mode,
		],
		{
			encoding: "utf8",
			input: previous
				? JSON.stringify({ first: previous.first, latest: previous.latest })
				: "",
			timeout: 15_000,
			maxBuffer: 4 * 1024 * 1024,
		},
	);
	if (child.error || child.status !== 0)
		throw new Error(
			`Restart fixture ${mode}: ${String(child.error ?? child.status)}\n${child.stderr}\n${child.stdout}`,
		);
	return JSON.parse(child.stdout.trim()) as Receipt;
}
