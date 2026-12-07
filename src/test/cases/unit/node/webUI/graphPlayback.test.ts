import { describe, expect, it } from "vitest";
import type { FlowRunPageDTO } from "../../../../../server";
import type { GraphCanvasDTO } from "../../../../../graphCanvas";
import { buildFlowRunPlayback, followViewport, formatRunTime, geometricCenter, graphVisitCounts, playbackFrame, playbackStepMs } from "../../../../../webUI/graphs/graphPlayback";

type NodeRun = FlowRunPageDTO["nodes"][number];

const node = (graphNodeId: string, label: string) => ({ graph_node_id: graphNodeId, label }) as unknown as GraphCanvasDTO["nodes"][number];
const edge = (edgeId: string, fromNodeId: string, toNodeId: string, kind: GraphCanvasDTO["edges"][number]["kind"] = "execution") =>
	({ edge_id: edgeId, from_node_id: fromNodeId, to_node_id: toNodeId, kind }) as unknown as GraphCanvasDTO["edges"][number];

// start → fix → test → check ─fail→ fix (loop); check ─pass→ end
const graph = {
	nodes: [node("start", "Start"), node("fix", "Fix"), node("test", "Run tests"), node("check", "Passed?"), node("end", "End")],
	edges: [
		edge("e-start", "start", "fix"), edge("e-fix", "fix", "test"), edge("e-test", "test", "check"),
		edge("e-again", "check", "fix"), edge("e-pass", "check", "end"),
	],
} as unknown as GraphCanvasDTO;

const at = (second: number) => new Date(Date.UTC(2026, 9, 25, 0, 0, second)).toISOString();
let seq = 0;
/** One NodeRun (attempt). `visit` groups attempts into the Progress visit they belong to. */
function run(graphNodeId: string, start: number, end: number | undefined, extra: { status?: string; selected_edge_id?: string; visit?: number } = {}) {
	seq += 1;
	const status = extra.status ?? (end === undefined ? "running" : "succeeded");
	return {
		visit: extra.visit ?? 1,
		run: {
			node_run_id: `run-${seq}`, graph_node_id: graphNodeId, status, attempt: 1, ready_event_seq: seq, selected_edge_id: extra.selected_edge_id,
			created_at: at(start), started_at: at(start), terminal_at: end === undefined ? undefined : at(end),
		} as unknown as NodeRun,
	};
}

/** The shape the AppServer returns: every NodeRun in `nodes`, visits without Start and End. */
function runtime(runs: ReturnType<typeof run>[], flowStatus: string, terminalAt?: string) {
	const visits = new Map<string, { graph_node_id: string; visit_no: number; attempts: NodeRun[] }>();
	for (const { run: nodeRun, visit } of runs) {
		if (nodeRun.graph_node_id === "start" || nodeRun.graph_node_id === "end") continue;
		const key = `${nodeRun.graph_node_id}:${visit}`;
		const group = visits.get(key) ?? { graph_node_id: nodeRun.graph_node_id, visit_no: visit, attempts: [] };
		group.attempts.push(nodeRun);
		visits.set(key, group);
	}
	return { flow_status: flowStatus, terminal_at: terminalAt, nodes: runs.map(item => item.run), presentation: { visits: [...visits.values()] } } as never;
}

const finished = () => runtime([
	run("start", 0, 1),
	run("fix", 2, 43),
	run("test", 44, 50),
	run("check", 51, 52, { selected_edge_id: "e-again" }),
	run("fix", 53, 60, { visit: 2 }),
	run("test", 61, 70, { visit: 2 }),
	run("check", 71, 72, { selected_edge_id: "e-pass", visit: 2 }),
	run("end", 73, 73),
], "succeeded", at(74));

const stepNames = (playback: ReturnType<typeof buildFlowRunPlayback>) =>
	playback.steps.map(step => step.kind === "end" ? "end" : `${step.kind}:${playback.runs[step.run_index].graph_node_id}`);

describe("graph playback", () => {
	it("steps edge then node from Start to End, labels each edge with the run time of the node it leaves, and follows the Decision's choice", () => {
		const playback = buildFlowRunPlayback(graph, finished());
		expect(playback.terminal).toBe(true);
		expect(stepNames(playback)).toEqual([
			"node:start", "edge:fix", "node:fix", "edge:test", "node:test", "edge:check", "node:check",
			"edge:fix", "node:fix", "edge:test", "node:test", "edge:check", "node:check", "edge:end", "node:end", "end",
		]);
		expect(playback.steps[1]).toMatchObject({ kind: "edge", edges: [{ edge_id: "e-start", ran_label: "ran 1s" }] });
		expect(playback.steps[3]).toMatchObject({ edges: [{ edge_id: "e-fix", ran_label: "ran 41s" }], caption: "Fix ran 41s → Run tests" });
		// Round 2 comes back over the loop edge the Decision selected, not from Start again.
		expect(playback.steps[7]).toMatchObject({ edges: [{ edge_id: "e-again", ran_label: "ran 1s" }] });
		expect(playback.steps[8]).toMatchObject({ caption: "Started (visit 2): Fix" });
		expect(playback.steps[13]).toMatchObject({ edges: [{ edge_id: "e-pass" }] });
	});

	it("shows what had run, what runs now and how often each node was reached at a given step", () => {
		const playback = buildFlowRunPlayback(graph, finished());
		expect(playbackFrame(playback, 0).nodes.get("start")).toMatchObject({ state: "running", status: "running", visit_no: 1 });
		const roundTwo = playbackFrame(playback, 8);
		expect(roundTwo.nodes.get("fix")).toMatchObject({ state: "running", status: "running", visit_no: 2 });
		expect(roundTwo.nodes.get("test")).toMatchObject({ state: "done", visit_no: 1 });
		expect(roundTwo.nodes.get("start")).toMatchObject({ state: "done", visit_no: 1 });
		expect(roundTwo.nodes.has("end")).toBe(false);
		expect([...roundTwo.travelled]).toEqual(expect.arrayContaining(["e-start", "e-fix", "e-test", "e-again"]));
		expect(playbackFrame(playback, 7).moving).toEqual([{ edge_id: "e-again", ran_label: "ran 1s" }]);
		const end = playbackFrame(playback, playback.steps.length - 1);
		expect(end.nodes.get("end")).toMatchObject({ state: "done" });
		expect([...end.nodes.values()].every(state => state.state === "done")).toBe(true);
	});

	it("an upstream Guard repair runs the source again and brings the token back to the checking node", () => {
		// B's input Guard sends A back for repair; the Progress groups A's repair into A's first visit.
		const ab = {
			nodes: [node("a", "A"), node("b", "B")],
			edges: [edge("ab", "a", "b")],
		} as unknown as GraphCanvasDTO;
		const playback = buildFlowRunPlayback(ab, runtime([
			run("a", 0, 10), run("b", 11, 12, { status: "failed" }), run("a", 13, 20), run("b", 21, 30),
		], "succeeded", at(31)));
		expect(stepNames(playback)).toEqual(["node:a", "edge:b", "node:b", "node:a", "edge:b", "node:b", "end"]);
		expect(playback.steps[1]).toMatchObject({ edges: [{ edge_id: "ab", ran_label: "ran 10s" }] });
		expect(playback.steps[3]).toMatchObject({ caption: "Running again: A" });
		expect(playbackFrame(playback, 2).nodes.get("a")?.state).toBe("done");
		expect(playback.steps[4]).toMatchObject({ edges: [{ edge_id: "ab", ran_label: "ran 7s" }] });
		expect(playbackFrame(playback, 5).nodes.get("b")).toMatchObject({ state: "running", status: "running", visit_no: 1 });
	});

	it("runs parallel branches at the same time and brings every finished branch into the join", () => {
		const parallel = {
			nodes: [node("split", "Split"), node("a", "A"), node("b", "B"), node("join", "Join")],
			edges: [edge("sa", "split", "a"), edge("sb", "split", "b"), edge("aj", "a", "join"), edge("bj", "b", "join")],
		} as unknown as GraphCanvasDTO;
		const playback = buildFlowRunPlayback(parallel, runtime([run("split", 0, 1), run("a", 2, 20), run("b", 3, 10), run("join", 21, 22)], "succeeded", at(30)));
		const bStarts = playback.steps.findIndex(step => step.kind === "node" && playback.runs[step.run_index].graph_node_id === "b");
		const frame = playbackFrame(playback, bStarts);
		expect(frame.nodes.get("a")?.state).toBe("running");
		expect(frame.nodes.get("b")?.state).toBe("running");
		const join = playback.steps.find(step => step.kind === "edge" && playback.runs[step.run_index].graph_node_id === "join");
		expect(join).toMatchObject({ edges: [{ edge_id: "aj", ran_label: "ran 18s" }, { edge_id: "bj", ran_label: "ran 7s" }] });
	});

	it("an unnamed execution edge carries the arrival into its target", () => {
		const data = {
			nodes: [node("plan", "Plan"), node("shell", "Shell")],
			edges: [edge("d", "plan", "shell")],
		} as unknown as GraphCanvasDTO;
		const playback = buildFlowRunPlayback(data, runtime([run("plan", 0, 30), run("shell", 31, undefined)], "running"));
		expect(playback.steps[1]).toMatchObject({ kind: "edge", edges: [{ edge_id: "d", ran_label: "ran 30s" }] });
	});

	it("an unfinished Run stops at the node running now, without an end step; an interrupted Run is finished", () => {
		const playback = buildFlowRunPlayback(graph, runtime([run("start", 0, 1), run("fix", 2, undefined, { status: "waiting_input" })], "running"));
		expect(playback.terminal).toBe(false);
		expect(playback.steps.at(-1)).toMatchObject({ kind: "node" });
		expect(playbackFrame(playback, playback.steps.length - 1).nodes.get("fix")).toMatchObject({ state: "running", status: "waiting_input", visit_no: 1 });
		const interrupted = buildFlowRunPlayback(graph, runtime([run("start", 0, 1), run("fix", 2, 5, { status: "interrupted" })], "interrupted"));
		expect(interrupted.terminal).toBe(true);
		expect(playbackFrame(interrupted, interrupted.steps.length - 1).nodes.get("fix")?.state).toBe("failed");
	});

	it("speed, visit counts with Start and End, run times and the focus point", () => {
		expect(playbackStepMs(1)).toBe(2000);
		expect(playbackStepMs(5)).toBeCloseTo(200);
		expect(Math.round(playbackStepMs(0.5))).toBe(5391);
		expect(playbackStepMs(2)).toBeLessThan(playbackStepMs(1));
		expect(playbackStepMs(3)).toBeLessThan(playbackStepMs(2));
		expect(graphVisitCounts(finished())).toEqual(new Map([["start", 1], ["fix", 2], ["test", 2], ["check", 2], ["end", 1]]));
		expect([formatRunTime(41_400), formatRunTime(192_000), formatRunTime(3_840_000)]).toEqual(["41s", "3m 12s", "1h 4m"]);
		expect(geometricCenter([{ x: 0, y: 0, width: 100, height: 50 }, { x: 200, y: 100, width: 100, height: 50 }])).toEqual({ x: 150, y: 75 });
		expect(geometricCenter([])).toBeUndefined();
		const view = { width: 1000, height: 800 };
		// One node at a tiny zoom is brought up to a readable 85%; a larger zoom is kept.
		expect(followViewport([{ x: 0, y: 0, width: 220, height: 64 }], view, 0.24)).toEqual({ x: 110, y: 32, zoom: 0.85 });
		expect(followViewport([{ x: 0, y: 0, width: 220, height: 64 }], view, 1.2)?.zoom).toBe(1.2);
		// Parallel nodes far apart: centred between them and zoomed out until both fit.
		const far = followViewport([{ x: 0, y: 0, width: 220, height: 64 }, { x: 2000, y: 0, width: 220, height: 64 }], view, 0.85)!;
		expect([far.x, far.y]).toEqual([1110, 32]);
		expect(far.zoom).toBeCloseTo(1000 / (2 * 1110 + 120));
	});

	it("marks a branch at its join's door once it delivered, red for a failure, and drops the marks once the join starts", () => {
		// start → fork → (a1 → a2) and (b1) → join → end; a2 and b1 hand their results to the join.
		const parallel = {
			nodes: ["start", "fork", "a1", "a2", "b1", "join", "end"].map(id => node(id, id)),
			edges: [
				edge("s", "start", "fork"), edge("fa", "fork", "a1"), edge("aa", "a1", "a2"), edge("fb", "fork", "b1"),
				edge("ja", "a2", "join"), edge("jb", "b1", "join"), edge("e", "join", "end"),
			],
			regions: [
				{ region_id: "branch:fork:a", kind: "branch", title: "a", node_ids: ["a1", "a2"], depth: 1, fork_node_id: "fork", join_node_id: "join", join_edge_id: "ja", exit_node_id: "a2" },
				{ region_id: "branch:fork:b", kind: "branch", title: "b", node_ids: ["b1"], depth: 1, fork_node_id: "fork", join_node_id: "join", join_edge_id: "jb", exit_node_id: "b1" },
			],
		} as unknown as GraphCanvasDTO;
		const playback = buildFlowRunPlayback(parallel, runtime([
			run("start", 0, 1), run("fork", 2, 3),
			run("a1", 4, 6), run("b1", 4, 5, { status: "failed" }), run("a2", 7, 20),
			run("join", 21, 22), run("end", 23, 23),
		], "succeeded", at(24)));
		const frameAt = (name: string) => playbackFrame(playback, playback.steps.findIndex(step => step.kind === "node" && playback.runs[step.run_index].graph_node_id === name));
		// While a2 still works, b1 failed and waits at the join; a has not arrived.
		expect([...frameAt("a2").arrivals]).toEqual([["jb", { outcome: "failed" }]]);
		// The tokens into the join travel while both wait; once the join runs, the marks are gone.
		const intoJoin = playback.steps.findIndex(step => step.kind === "edge" && playback.runs[step.run_index].graph_node_id === "join");
		expect(Object.fromEntries(playbackFrame(playback, intoJoin).arrivals)).toEqual({
			ja: { outcome: "succeeded" }, jb: { outcome: "failed" },
		});
		expect(frameAt("join").arrivals.size).toBe(0);
		// Before the fork ended nothing has arrived.
		expect(frameAt("fork").arrivals.size).toBe(0);
	});

	it("does not mark a cancelled branch, and drops the last round's marks once the fork starts again", () => {
		const looping = {
			nodes: ["start", "fork", "a1", "b1", "join", "again", "end"].map(id => node(id, id)),
			edges: [
				edge("s", "start", "fork"), edge("fa", "fork", "a1"), edge("fb", "fork", "b1"),
				edge("ja", "a1", "join"), edge("jb", "b1", "join"),
				edge("jd", "join", "again"), edge("loop", "again", "fork"), edge("e", "again", "end"),
			],
			regions: [
				{ region_id: "branch:fork:a", kind: "branch", title: "a", node_ids: ["a1"], depth: 1, fork_node_id: "fork", join_node_id: "join", join_edge_id: "ja", exit_node_id: "a1" },
				{ region_id: "branch:fork:b", kind: "branch", title: "b", node_ids: ["b1"], depth: 1, fork_node_id: "fork", join_node_id: "join", join_edge_id: "jb", exit_node_id: "b1" },
			],
		} as unknown as GraphCanvasDTO;
		const playback = buildFlowRunPlayback(looping, runtime([
			run("start", 0, 1), run("fork", 2, 3),
			run("a1", 4, 6), run("b1", 4, 5, { status: "cancelled" }),
			run("join", 7, 8), run("again", 9, 10, { selected_edge_id: "loop" }),
			run("fork", 11, 12, { visit: 2 }), run("a1", 13, 30, { visit: 2 }),
		], "running"));
		const frameAtRun = (index: number) => playbackFrame(playback, playback.steps.findIndex(step => step.kind === "node" && step.run_index === index));
		// Round 1: a delivered; b was cancelled, which is no delivery. Seen on the edge step into the join.
		const intoJoin = playback.steps.findIndex(step => step.kind === "edge" && playback.runs[step.run_index].graph_node_id === "join");
		expect(Object.fromEntries(playbackFrame(playback, intoJoin).arrivals)).toEqual({ ja: { outcome: "succeeded" } });
		// Round 2 has started (and handed out its shares) and nothing has delivered: round 1's marks are gone.
		const secondFork = playback.runs.findIndex((item, index) => item.graph_node_id === "fork" && index > 1);
		expect(frameAtRun(secondFork).arrivals.size).toBe(0);
		expect(frameAtRun(playback.runs.length - 1).arrivals.size).toBe(0);
	});
});

