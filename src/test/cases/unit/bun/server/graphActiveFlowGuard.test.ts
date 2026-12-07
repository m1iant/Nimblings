import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createDurableGraphPreviewStore,
	createGraphRevisionService,
	type GraphPreviewRecord,
	GraphHasActiveFlowRunError,
	postGraphPreviewConfirmRoute,
	restoreGraphPreviewCommand,
} from "../../../../../server";
import { postGraphAINodeUpdateRoute } from "../../../../../server/graphs/graphAINodeUpdateCommand";
import { createFlowRun, markFlowRunRunning } from "../../../../../storage";
import { buildLinearDraftGraph } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

type Db = Awaited<ReturnType<typeof openTempSessionDb>>;

describe("Graph changes while a Flow of that Graph is unfinished", () => {
	it("rejects Captain update and restore with graph_has_active_flow and saves nothing", async () => {
		const f = await fixture();
		startRun(f.db, "flow_a", f.first.graph_snapshot_id);
		const before = counts(f.db);
		await expect(updateOf(f, f.first, "Changed")).rejects.toBeInstanceOf(GraphHasActiveFlowRunError);
		await expect(updateOf(f, f.first, "Changed")).rejects.toMatchObject({
			code: "graph_has_active_flow",
			message: expect.stringContaining("Stop Flow"),
		});
		await expect(
			f.service.restore({
				graph_id: f.first.graph_id,
				base_preview_id: f.first.graph_preview_id,
				base_preview_hash: f.first.preview_hash,
				source_preview_id: f.first.graph_preview_id,
				source_preview_hash: f.first.preview_hash,
				requester: requester("t_r", "i_r"),
				actor: captainActor(),
			}),
		).rejects.toMatchObject({ code: "graph_has_active_flow" });
		expect(counts(f.db)).toEqual(before);
		expect((await f.store.readLatestByGraph(f.first.graph_id))?.graph_preview_id).toBe(f.first.graph_preview_id);
	});

	it("also rejects while the Flow is paused, waiting for input, waiting for an Agent or needs recovery", async () => {
		const f = await fixture();
		startRun(f.db, "flow_b", f.first.graph_snapshot_id);
		for (const status of ["pausing", "paused", "waiting_input", "waiting_agent", "waiting_tool", "running"]) {
			f.db.sqlite.prepare("UPDATE flow_runs SET status=? WHERE flow_run_id='flow_b'").run(status);
			await expect(updateOf(f, f.first, "Changed")).rejects.toMatchObject({ code: "graph_has_active_flow" });
		}
		expect((await f.store.listByGraph(f.first.graph_id)).length).toBe(1);
	});

	it("rejects a not yet started (queued) Flow", async () => {
		const f = await fixture();
		createFlowRun(f.db, { flow_run_id: "flow_q", graph_snapshot_id: f.first.graph_snapshot_id, created_at: "2026-08-13T01:01:00.000Z" });
		await expect(updateOf(f, f.first, "Changed")).rejects.toMatchObject({ code: "graph_has_active_flow" });
	});

	it("allows update and restore once the Flow is in any terminal status", async () => {
		const f = await fixture();
		let base = f.first;
		let n = 0;
		for (const status of ["succeeded", "failed", "cancelled", "interrupted"] as const) {
			n += 1;
			startRun(f.db, `flow_t${n}`, f.first.graph_snapshot_id);
			await expect(updateOf(f, base, "Blocked")).rejects.toMatchObject({ code: "graph_has_active_flow" });
			finish(f.db, `flow_t${n}`, status, `2026-08-13T01:0${n + 1}:00.000Z`);
			base = (await updateOf(f, base, `Changed ${n}`)).preview;
			expect(base.revision_ordinal).toBe(n + 1);
		}
		const restored = await restoreGraphPreviewCommand(f.context, {
			clientCommandId: "restore_after_terminal",
			graphId: f.first.graph_id,
			basePreviewId: base.graph_preview_id,
			basePreviewHash: base.preview_hash,
			sourcePreviewId: f.first.graph_preview_id,
			sourcePreviewHash: f.first.preview_hash,
			requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain", turnId: "turn_restore" },
		});
		expect(restored).toMatchObject({ status: "completed" });
	});

	it("rejects the Web restore command with graph_has_active_flow", async () => {
		const f = await fixture();
		const second = (await updateOf(f, f.first, "Second")).preview;
		startRun(f.db, "flow_w", f.first.graph_snapshot_id);
		const before = counts(f.db);
		const result = await restoreGraphPreviewCommand(f.context, {
			clientCommandId: "restore_blocked",
			graphId: f.first.graph_id,
			basePreviewId: second.graph_preview_id,
			basePreviewHash: second.preview_hash,
			sourcePreviewId: f.first.graph_preview_id,
			sourcePreviewHash: f.first.preview_hash,
			requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain", turnId: "turn_restore" },
		});
		expect(result).toMatchObject({ status: "failed", error: { code: "graph_has_active_flow" } });
		expect(counts(f.db)).toEqual(before);
	});

	it("rejects the Web AINode edit route, and allows it again after the Flow ends", async () => {
		const f = await fixture();
		startRun(f.db, "flow_e", f.first.graph_snapshot_id);
		const before = counts(f.db);
		const body = (id: string) => ({
			client_command_id: id,
			payload: {
				graph_id: f.first.graph_id,
				base_snapshot_id: f.first.graph_snapshot_id,
				graph_node_id: "ai_complete",
				initial_prompt: "A new task.",
				requested_by: { actor_id: "actor_captain" },
			},
		});
		const blocked = await postGraphAINodeUpdateRoute(f.context, { sessionId: f.context.sessionId }, body("edit_blocked"));
		expect(blocked.body).toMatchObject({
			status: "failed",
			error: { code: "graph_has_active_flow", message: expect.stringContaining("Stop Flow") },
		});
		expect(counts(f.db)).toEqual(before);
		finish(f.db, "flow_e", "cancelled", "2026-08-13T01:05:00.000Z");
		const allowed = await postGraphAINodeUpdateRoute(f.context, { sessionId: f.context.sessionId }, body("edit_allowed"));
		expect(allowed.body).toMatchObject({ status: "completed" });
		expect((await f.store.readLatestByGraph(f.first.graph_id))?.revision_ordinal).toBe(2);
	});

	it("only blocks the Graph whose Flow is unfinished, not another Graph of the Session", async () => {
		const f = await fixture();
		startRun(f.db, "flow_o", f.first.graph_snapshot_id);
		await expect(updateOf(f, f.first, "Blocked")).rejects.toMatchObject({ code: "graph_has_active_flow" });
		const changed = await updateOf(f, f.other, "Other changed");
		expect(changed.preview.revision_ordinal).toBe(2);
	});
});

describe("a Run that starts after the up-front check but before the revision is written", () => {
	/** Parks the change at its first awaited read, starts a real Run of the Graph, then lets the change continue. */
	async function raceWithRun(f: Awaited<ReturnType<typeof fixture>>, change: () => Promise<unknown>, snapshotId: string) {
		f.barrier.arm();
		const pending = change().then((value) => ({ value }), (error: unknown) => ({ error }));
		await f.barrier.arrived;
		startRun(f.db, "flow_race", snapshotId);
		f.barrier.release();
		return pending;
	}

	it("Captain update is refused with graph_has_active_flow and saves no revision", async () => {
		const f = await fixture();
		const before = revisionsOf(f.db);
		const outcome = await raceWithRun(f, () => updateOf(f, f.first, "Raced"), f.first.graph_snapshot_id);
		expect((outcome as { error?: unknown }).error).toBeInstanceOf(GraphHasActiveFlowRunError);
		expect(revisionsOf(f.db)).toEqual(before);
		expect((await f.store.listByGraph(f.first.graph_id)).length).toBe(1);
	});

	it("Captain restore is refused with graph_has_active_flow and saves no revision", async () => {
		const f = await fixture();
		const second = (await updateOf(f, f.first, "Second")).preview;
		const before = revisionsOf(f.db);
		const outcome = await raceWithRun(f, () => f.service.restore({
			graph_id: f.first.graph_id,
			base_preview_id: second.graph_preview_id,
			base_preview_hash: second.preview_hash,
			source_preview_id: f.first.graph_preview_id,
			source_preview_hash: f.first.preview_hash,
			requester: requester("t_race", "i_race"),
			actor: captainActor(),
		}), second.graph_snapshot_id);
		expect((outcome as { error?: unknown }).error).toBeInstanceOf(GraphHasActiveFlowRunError);
		expect(revisionsOf(f.db)).toEqual(before);
		expect((await f.store.listByGraph(f.first.graph_id)).length).toBe(2);
	});

	it("the Web restore command reports graph_has_active_flow", async () => {
		const f = await fixture();
		const second = (await updateOf(f, f.first, "Second")).preview;
		const before = revisionsOf(f.db);
		const outcome = await raceWithRun(f, () => restoreGraphPreviewCommand(f.context, {
			clientCommandId: "restore_race",
			graphId: f.first.graph_id,
			basePreviewId: second.graph_preview_id,
			basePreviewHash: second.preview_hash,
			sourcePreviewId: f.first.graph_preview_id,
			sourcePreviewHash: f.first.preview_hash,
			requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain", turnId: "turn_restore" },
		}), second.graph_snapshot_id);
		expect((outcome as { value?: unknown }).value).toMatchObject({ status: "failed", error: { code: "graph_has_active_flow" } });
		expect(revisionsOf(f.db)).toEqual(before);
	});

	it("the Web AINode edit route reports graph_has_active_flow", async () => {
		const f = await fixture();
		const before = revisionsOf(f.db);
		const outcome = await raceWithRun(f, () => postGraphAINodeUpdateRoute(f.context, { sessionId: f.context.sessionId }, {
			client_command_id: "edit_race",
			payload: {
				graph_id: f.first.graph_id,
				base_snapshot_id: f.first.graph_snapshot_id,
				graph_node_id: "ai_complete",
				initial_prompt: "A raced task.",
				requested_by: { actor_id: "actor_captain" },
			},
		}), f.first.graph_snapshot_id);
		expect((outcome as { value?: { body: unknown } }).value?.body).toMatchObject({ status: "failed", error: { code: "graph_has_active_flow" } });
		expect(revisionsOf(f.db)).toEqual(before);
	});

	it("a Run of another Graph in the window does not stop the edit", async () => {
		const f = await fixture();
		const outcome = await raceWithRun(f, () => updateOf(f, f.first, "Unaffected"), f.other.graph_snapshot_id);
		expect((outcome as { value?: { preview: { revision_ordinal: number } } }).value?.preview.revision_ordinal).toBe(2);
	});
});

/**
 * A barrier in the awaited store reads that every update, restore and AINode edit makes before it writes: once armed, the
 * first read parks until released, so a Run can start in the window between the up-front check and the revision's write.
 */
function readBarrier() {
	let release: () => void = () => undefined;
	let arrive: () => void = () => undefined;
	const released = new Promise<void>((resolve) => { release = resolve; });
	const arrived = new Promise<void>((resolve) => { arrive = resolve; });
	let armed = false;
	return {
		arm() { armed = true; },
		arrived,
		release,
		async wait() { if (!armed) return; arrive(); await released; },
	};
}

async function fixture() {
	const db = await openTempSessionDb();
	const durable = createDurableGraphPreviewStore(db);
	const barrier = readBarrier();
	const store: typeof durable = {
		...durable,
		read: async (id) => { await barrier.wait(); return durable.read(id); },
		readLatestByGraph: async (graphId) => { await barrier.wait(); return durable.readLatestByGraph(graphId); },
	};
	const service = createGraphRevisionService({
		db,
		projectRoot: db.session.project_root,
		graphPreviewStore: store,
		now: () => "2026-08-13T01:00:00.000Z",
	});
	const context: AppServerContext = {
		sessionId: db.session.session_id,
		db,
		flowRunService: {
			startGraphVersionRun() {
				throw new Error("Guard tests must not start FlowRuns.");
			},
		},
		graphPreviewStore: store,
		graphRevisionService: service,
	};
	const first = await createPreview(service, "First", 1);
	const other = await createPreview(service, "Other", 2);
	for (const preview of [first, other]) {
		const confirmed = await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: context.sessionId },
			{
				client_command_id: `confirm_${preview.graph_preview_id}`,
				payload: {
					graph_id: preview.graph_id,
					preview_id: preview.graph_preview_id,
					confirmed: true,
					preview_hash: preview.preview_hash,
					source: "webui_graph_preview_confirm",
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);
		expect(confirmed.body).toMatchObject({ status: "completed" });
	}
	return { db, store, service, context, first, other, barrier };
}

function startRun(db: Db, flowRunId: string, snapshotId: string) {
	createFlowRun(db, { flow_run_id: flowRunId, graph_snapshot_id: snapshotId, created_at: "2026-08-13T01:01:00.000Z" });
	markFlowRunRunning(db, flowRunId, "2026-08-13T01:01:00.000Z");
}

/** A Flow reaching a terminal status; cancelled and interrupted are written directly so every terminal status is covered. */
function finish(db: Db, flowRunId: string, status: string, at: string) {
	db.sqlite.prepare("UPDATE flow_runs SET status=?, terminal_at=? WHERE flow_run_id=?").run(status, at, flowRunId);
}

function updateOf(f: Awaited<ReturnType<typeof fixture>>, base: GraphPreviewRecord, name: string) {
	return f.service.update({
		graph_id: base.graph_id,
		base_preview_id: base.graph_preview_id,
		base_preview_hash: base.preview_hash,
		revision: revision(name),
		requester: requester(`turn_${name}`, `inv_${name}`),
		actor: captainActor(),
	});
}

async function createPreview(service: ReturnType<typeof createGraphRevisionService>, name: string, ordinal: number) {
	return (
		await service.create({
			revision: revision(name),
			coordinate: { captain_turn_ordinal: ordinal, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
			requester: requester(`turn_create_${ordinal}`, `inv_create_${ordinal}`),
			actor: captainActor(),
		})
	).preview;
}

function revision(name: string) {
	const draft = buildLinearDraftGraph();
	const ai = draft.nodes.find((node) => node.graph_node_id === "ai_complete");
	if (ai?.kind !== "AINode") throw new Error("AINode fixture missing.");
	ai.config.initial_prompt = `${name} result.`;
	return {
		name,
		execution_profile: { rerun: "safe" as const, recovery: "restart" as const, reason: "The fixture is deterministic." },
		draft_graph: draft,
	};
}

function requester(turnId: string, toolInvocationId: string) {
	return { kind: "captain_tool" as const, captain_conversation_id: "conversation_captain", captain_turn_id: turnId, tool_invocation_id: toolInvocationId };
}

function captainActor() {
	return { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };
}

function counts(db: Db) {
	const n = (t: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
	return { graphs: n("graphs"), snapshots: n("graph_snapshots"), events: n("events") };
}

/** Graphs and revisions only: the racing Run itself writes events. */
function revisionsOf(db: Db) {
	const { graphs, snapshots } = counts(db);
	return { graphs, snapshots };
}
