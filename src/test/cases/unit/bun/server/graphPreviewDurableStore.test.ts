import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createGraphRevisionService,
	createDurableGraphPreviewStore,
	GraphRevisionCompilationError,
	type GraphPreviewRecord,
	type GraphPreviewStore,
	postGraphPreviewConfirmRoute,
	readGraphPreview,
	readSessionPage,
} from "../../../../../server";
import { createMemoryGraphPreviewStore } from "../../../../support/fakes/graphPreviewStoreMemory";
import {
	createFlowRun,
	createGraphWithSnapshot,
	readGraphSnapshotSync,
	markFlowRunRunning,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { postGraphAINodeUpdateRoute } from "../../../../../server/graphs/graphAINodeUpdateCommand";
import { graphSnapshotDocumentForPreview } from "../../../../../server/graphs/graphPreviewStore";
import { deriveGraphPreviewId, graphRevisionIdentitySha256 } from "../../../../../graph";
import { buildLinearDraftGraph, createGraphFixtureBuilder } from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: durable Graph authoring", () => {
	it("lets a user edit one AINode prompt into a new revision without changing the running source", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		const store = context.graphPreviewStore;
		if (!store) throw new Error("Graph Preview store is missing.");
		const original = await createPreview(context, "Editable workflow", 1);
		await confirmPreview(context, original);
		const body = (baseSnapshotId: string, nodeId = "ai_complete") => ({
			client_command_id: `edit_${baseSnapshotId}_${nodeId}`,
			payload: {
				graph_id: original.graph_id,
				base_snapshot_id: baseSnapshotId,
				graph_node_id: nodeId,
				initial_prompt: "Use the revised task instructions.",
				requested_by: { actor_id: "actor_captain" },
			},
		});
		const response = await postGraphAINodeUpdateRoute(context, { sessionId: context.sessionId }, body(original.graph_snapshot_id));
		expect(response.body).toMatchObject({ status: "completed", command_type: "graph_preview.update_ai_node" });
		const latest = await store.readLatestByGraph(original.graph_id);
		if (!latest) throw new Error("Edited Graph revision is missing.");
		expect(latest?.revision_ordinal).toBe(2);
		expect(latest?.draft_graph.nodes.find((node) => node.graph_node_id === "ai_complete")).toMatchObject({
			kind: "AINode",
			config: { initial_prompt: "Use the revised task instructions." },
		});
		expect((await store.read(original.graph_preview_id))?.draft_graph).toEqual(original.draft_graph);
		expect((await readSessionPage(context)).graphs[0]?.selected_graph_version_id).toBe(original.graph_snapshot_id);
		expect(tableCount(db, "graph_snapshots")).toBe(2);
		// The same command sent again answers with the revision it saved, and saves nothing more.
		const replayed = await postGraphAINodeUpdateRoute(context, { sessionId: context.sessionId }, body(original.graph_snapshot_id));
		expect(replayed.body).toMatchObject({ status: "completed", result_ref: { graph_preview_id: latest.graph_preview_id } });
		expect(tableCount(db, "graph_snapshots")).toBe(2);
		const stale = await postGraphAINodeUpdateRoute(context, { sessionId: context.sessionId }, { ...body(original.graph_snapshot_id), client_command_id: "edit_stale_again" });
		expect(stale.body).toMatchObject({ status: "failed", error: { code: "graph_ai_node_update_rejected" } });
		const missing = await postGraphAINodeUpdateRoute(context, { sessionId: context.sessionId }, body(latest.graph_snapshot_id, "missing_node"));
		expect(missing.body).toMatchObject({ status: "failed", error: { code: "graph_ai_node_update_rejected" } });
		expect(tableCount(db, "graph_snapshots")).toBe(2);
	});

	it("saves one normalized Graph/Snapshot before success and preserves explicit confirmation", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		const service = context.graphRevisionService;
		if (!service) throw new Error("Graph revision service is missing.");
		const created = await service.create({
			revision: revision("Durable workflow", "Review the workflow."),
			coordinate: {
				captain_turn_ordinal: 1,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: requester("turn_captain_create", "tool_invocation_captain_create"),
			actor: captainActor(),
			created_by_model_call_id: "model_call_captain_create",
		});

		expect(await readSessionPage(context)).toMatchObject({
			graphs: [],
			preview_graphs: [
				{
					graph_id: created.graph.graph_id,
					graph_preview_id: created.preview.graph_preview_id,
					name: "Durable workflow",
					revision_ordinal: 1,
					eligible_for_confirmation: true,
				},
			],
		});
		expect(tableCount(db, "graphs")).toBe(1);
		expect(tableCount(db, "graph_snapshots")).toBe(1);
		expect(tableCount(db, "flow_runs")).toBe(0);
		await expect(
			readGraphPreview(context, created.preview.graph_preview_id),
		).resolves.toMatchObject({
			status: "ok",
			graph_id: created.graph.graph_id,
			graph_preview_id: created.preview.graph_preview_id,
			revision_ordinal: 1,
			is_latest_revision: true,
		});

		const confirm = await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: db.session.session_id },
			{
				client_command_id: "client_confirm_current",
				payload: {
					graph_id: created.graph.graph_id,
					preview_id: created.preview.graph_preview_id,
					confirmed: true,
					preview_hash: created.preview.preview_hash,
					source: "webui_graph_preview_confirm",
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);
		expect(confirm.body).toMatchObject({
			status: "completed",
			result_ref: {
				kind: "graph_version",
				graph_version_id: created.preview.graph_snapshot_id,
			},
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT graph_id, selected_snapshot_id FROM graphs WHERE graph_id=?",
				)
				.get(created.graph.graph_id),
		).toEqual({
			graph_id: created.graph.graph_id,
			selected_snapshot_id: created.preview.graph_snapshot_id,
		});
		expect(await readSessionPage(context)).toMatchObject({
			graphs: [
				{
					graph_id: created.graph.graph_id,
					selected_graph_version_id: created.preview.graph_snapshot_id,
				},
			],
			preview_graphs: [],
		});
		const snapshot = db.sqlite
			.prepare(
				"SELECT graph_id, graph_json FROM graph_snapshots WHERE graph_snapshot_id=?",
			)
			.get(created.preview.graph_snapshot_id) as {
			graph_id: string;
			graph_json: string;
		};
		expect(snapshot.graph_id).toBe(created.graph.graph_id);
			expect(JSON.parse(snapshot.graph_json)).toEqual({
			name: created.preview.name,
			execution_profile: created.preview.execution_profile,
			graph: created.preview.graph_payload,
			authoring: {
				draft_graph: created.preview.draft_graph,
				requester: created.preview.requester,
				created_by_actor_id: "actor_captain",
				created_by_model_call_id: "model_call_captain_create",
			},
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT event_type FROM events WHERE subject_id IN (?, ?) ORDER BY event_seq",
				)
				.all(created.graph.graph_id, created.preview.graph_snapshot_id),
		).toEqual([
			{ event_type: "graph.created" },
			{ event_type: "graph.snapshot_created" },
			{ event_type: "graph.snapshot_selected" },
		]);
		expect(
			await context.graphPreviewStore?.read(created.preview.graph_preview_id),
		).toMatchObject({
			confirmed_graph_version_id: created.preview.graph_snapshot_id,
		});

		const beforeRetry = factCounts(db);
		const retry = await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: db.session.session_id },
			{
				client_command_id: "client_confirm_retry",
				payload: {
					graph_id: created.graph.graph_id,
					preview_id: created.preview.graph_preview_id,
					confirmed: true,
					preview_hash: created.preview.preview_hash,
					source: "webui_graph_preview_confirm",
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);
		expect(retry.body).toMatchObject({ status: "already_applied" });
		expect(factCounts(db)).toEqual(beforeRetry);
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("scopes durable latest revisions to their exact Graph and rejects foreign Session writes", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		const service = context.graphRevisionService;
		if (!service) throw new Error("Graph revision service is missing.");
		const created = await service.create({
			revision: revision("Initial workflow", "Initial result."),
			coordinate: {
				captain_turn_ordinal: 1,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: requester("turn_create", "invocation_create"),
			actor: captainActor(),
		});
		const updated = await service.update({
			graph_id: created.graph.graph_id,
			base_preview_id: created.preview.graph_preview_id,
			base_preview_hash: created.preview.preview_hash,
			revision: revision("Updated workflow", "Updated result."),
			requester: requester("turn_update", "invocation_update"),
			actor: captainActor(),
		});
		const other = await service.create({
			revision: revision("Independent workflow", "Independent result."),
			coordinate: {
				captain_turn_ordinal: 2,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: requester("turn_other", "invocation_other"),
			actor: captainActor(),
		});
		const store = context.graphPreviewStore;
		if (!store) throw new Error("Graph Preview store is missing.");
		expect(await store.readLatestByGraph(created.graph.graph_id)).toMatchObject(
			{
				graph_preview_id: updated.preview.graph_preview_id,
				revision_ordinal: 2,
			},
		);
		expect(await store.listByGraph(created.graph.graph_id)).toHaveLength(2);
		expect(await store.readLatestByGraph(other.graph.graph_id)).toMatchObject({
			graph_preview_id: other.preview.graph_preview_id,
			revision_ordinal: 1,
		});
		expect(() =>
			store.write({
				...created.preview,
				session_id: "another_session",
				graph_id: "foreign_graph",
				graph_preview_id: "foreign_preview",
			}),
		).toThrow("another Session");
		const page = await readSessionPage(context);
		expect(page.preview_graphs).toHaveLength(2);
		expect(page.preview_graphs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					graph_id: created.graph.graph_id,
					graph_preview_id: updated.preview.graph_preview_id,
					revision_ordinal: 2,
					name: "Updated workflow",
				}),
				expect.objectContaining({
					graph_id: other.graph.graph_id,
					graph_preview_id: other.preview.graph_preview_id,
				}),
			]),
		);
		expect(tableCount(db, "graphs")).toBe(2);
		expect(tableCount(db, "graph_snapshots")).toBe(3);

		await confirmPreview(context, updated.preview);
		const confirmed = await readSessionPage(context);
		expect(confirmed.preview_graphs).toEqual([
			expect.objectContaining({
				graph_id: other.graph.graph_id,
				graph_preview_id: other.preview.graph_preview_id,
			}),
		]);
		expect(await store.read(created.preview.graph_preview_id)).toEqual(
			created.preview,
		);
		expect(confirmed.graphs).toMatchObject([
			{
				graph_id: created.graph.graph_id,
				selected_graph_version_id: updated.preview.graph_snapshot_id,
			},
		]);
	});

	it("projects revised Previews beside durable Graphs without changing selected Snapshots or run history", async () => {
		let db = await openTempSessionDb();
		let context = createContext(db);
		const service = context.graphRevisionService;
		if (!service) throw new Error("Graph revision service is missing.");
		const first = await createPreview(context, "First workflow", 1);
		const other = await createPreview(context, "Other workflow", 2);
		await confirmPreview(context, first);
		await confirmPreview(context, other);
		createFlowRun(db, {
			flow_run_id: "flow_run_first_snapshot",
			graph_snapshot_id: first.graph_snapshot_id,
			created_at: "2026-08-13T01:01:00.000Z",
		});
		markFlowRunRunning(db, "flow_run_first_snapshot", "2026-08-13T01:01:00.000Z");
		terminalizeFlowRun(db, {
			flow_run_id: "flow_run_first_snapshot",
			status: "succeeded",
			terminal_at: "2026-08-13T01:02:00.000Z",
		});
		const confirmedPage = await readSessionPage(context);
		const revised = revision("Revised workflow", "Revised result.");
		revised.draft_graph.contract.variables = [
			{ name: "revised_count", type: "number", initial: 1 },
		];
		const updated = await service.update({
			graph_id: first.graph_id,
			base_preview_id: first.graph_preview_id,
			base_preview_hash: first.preview_hash,
			revision: revised,
			requester: requester("turn_revised", "invocation_revised"),
			actor: captainActor(),
		});
		const otherUpdated = await service.update({
			graph_id: other.graph_id,
			base_preview_id: other.graph_preview_id,
			base_preview_hash: other.preview_hash,
			revision: revision("Other revised workflow", "Other revised result."),
			requester: requester("turn_other_revised", "invocation_other_revised"),
			actor: captainActor(),
		});
		const page = await readSessionPage(context);
		expect(page.graphs).toEqual(confirmedPage.graphs);
		expect(page.recent_flow_runs).toEqual(confirmedPage.recent_flow_runs);
		expect(page.active_flow_runs).toEqual([]);
		expect(page.preview_graphs).toHaveLength(2);
		expect(page.preview_graphs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					graph_id: first.graph_id,
					graph_preview_id: updated.preview.graph_preview_id,
					name: "Revised workflow",
					revision_ordinal: 2,
					variables: [expect.objectContaining({
						name: "revised_count", type: "number",
						watch_value: { state: "initial", preview: expect.objectContaining({ text: "1" }) },
					})],
				}),
				expect.objectContaining({
					graph_id: other.graph_id,
					graph_preview_id: otherUpdated.preview.graph_preview_id,
					revision_ordinal: 2,
					variables: [],
				}),
			]),
		);
		expect(
			page.graphs.find((graph) => graph.graph_id === first.graph_id),
		).toMatchObject({
			selected_graph_version_id: first.graph_snapshot_id,
			revision_ordinal: 1,
			variables: [],
			latest_flow_run: {
				flow_run_id: "flow_run_first_snapshot",
				graph_version_id: first.graph_snapshot_id,
				status: "succeeded",
			},
		});

		// No process-local authoring store is carried across this database reopen.
		db = await reopenTempSessionDb(db);
		context = createContext(db);
		expect(await readSessionPage(context)).toEqual(page);
		await confirmPreview(context, updated.preview);
		const afterConfirm = await readSessionPage(context);
		expect(afterConfirm.preview_graphs).toEqual([
			expect.objectContaining({ graph_id: other.graph_id }),
		]);
		expect(
			afterConfirm.graphs.find((graph) => graph.graph_id === first.graph_id),
		).toMatchObject({
			selected_graph_version_id: updated.preview.graph_snapshot_id,
			revision_ordinal: 2,
			snapshot_count: 2,
			variables: [{ name: "revised_count", type: "number" }],
			latest_flow_run: page.graphs.find(
				(graph) => graph.graph_id === first.graph_id,
			)?.latest_flow_run,
		});
		expect(afterConfirm.recent_flow_runs).toEqual(page.recent_flow_runs);
		expect(tableCount(db, "graphs")).toBe(2);
		expect(tableCount(db, "graph_snapshots")).toBe(4);

		db = await reopenTempSessionDb(db);
		const freshPage = await readSessionPage(createContext(db));
		expect(freshPage.graphs).toEqual(afterConfirm.graphs);
		expect(freshPage.recent_flow_runs).toEqual(page.recent_flow_runs);
		expect(freshPage.preview_graphs).toEqual(afterConfirm.preview_graphs);
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("keeps an ineligible latest Preview visible instead of falling back to an earlier eligible revision", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db, createMemoryGraphPreviewStore());
		const first = await createPreview(context, "Earlier eligible workflow", 1);
		const store = context.graphPreviewStore;
		if (!store) throw new Error("Graph Preview store is missing.");
		await store.write({
			...first,
			graph_preview_id: "preview_latest_ineligible",
			revision_ordinal: 2,
			name: "Latest ineligible workflow",
			eligible_for_confirmation: false,
		});
		expect((await readSessionPage(context)).preview_graphs).toEqual([
			expect.objectContaining({
				graph_id: first.graph_id,
				graph_preview_id: "preview_latest_ineligible",
				revision_ordinal: 2,
				eligible_for_confirmation: false,
			}),
		]);
	});

	it("keeps an already saved Snapshot immutable and does not resurrect discarded in-memory drafts", async () => {
		let db = await openTempSessionDb();
		const oldContext = createContext(db, createMemoryGraphPreviewStore());
		const legacy = await createPreview(
			oldContext,
			"Legacy confirmed workflow",
			1,
		);
		const discarded = await createPreview(
			oldContext,
			"Discarded historical draft",
			2,
		);
		const document = graphSnapshotDocumentForPreview(legacy);
		createGraphWithSnapshot(db, {
			graph_id: legacy.graph_id,
			graph_snapshot_id: legacy.graph_snapshot_id,
			graph_json: document,
		});
		const before = readGraphSnapshotSync(db, legacy.graph_snapshot_id);
		await confirmPreview(oldContext, legacy);
		expect(readGraphSnapshotSync(db, legacy.graph_snapshot_id)).toEqual(before);
		db = await reopenTempSessionDb(db);
		const context = createContext(db);
		expect(
			readGraphSnapshotSync(db, legacy.graph_snapshot_id)?.document,
		).toEqual(document);
		// The saved Snapshot carries its authoring record, so its own Preview is readable again.
		expect(
			await context.graphPreviewStore!.read(legacy.graph_preview_id),
		).toMatchObject({
			// What is restored from the Snapshot's authoring record is the whole content of the Preview (compiler version and times
			// are provenance of the restoring read, so they are not compared).
			graph_preview_id: legacy.graph_preview_id,
			graph_snapshot_id: legacy.graph_snapshot_id,
			graph_id: legacy.graph_id,
			preview_hash: legacy.preview_hash,
			name: legacy.name,
			execution_profile: legacy.execution_profile,
			draft_graph: legacy.draft_graph,
			graph_payload: legacy.graph_payload,
		});
		expect(
			await context.graphPreviewStore!.read(discarded.graph_preview_id),
		).toBeNull();
		const page = await readSessionPage(context);
		expect(page.graphs).toMatchObject([{ graph_id: legacy.graph_id }]);
		expect(page.preview_graphs).toEqual([]);
		expect(tableCount(db, "graphs")).toBe(1);
		expect(tableCount(db, "flow_runs")).toBe(0);
	});

	it("refuses to confirm a Preview whose Snapshot id is already saved with other bytes (no authoring record), and leaves that Snapshot as it was", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db, createMemoryGraphPreviewStore());
		const preview = await createPreview(context, "Conflicting Snapshot", 1);
		const { authoring: ignoredAuthoring, ...withoutAuthoring } = graphSnapshotDocumentForPreview(preview);
		createGraphWithSnapshot(db, {
			graph_id: preview.graph_id,
			graph_snapshot_id: preview.graph_snapshot_id,
			graph_json: withoutAuthoring,
		});
		const before = readGraphSnapshotSync(db, preview.graph_snapshot_id);
		const attempt = await postGraphPreviewConfirmRoute(context, { sessionId: context.sessionId }, {
			client_command_id: `confirm_conflict_${preview.graph_preview_id}`,
			payload: {
				graph_id: preview.graph_id, preview_id: preview.graph_preview_id, confirmed: true, preview_hash: preview.preview_hash,
				source: "webui_graph_preview_confirm", requested_by: { actor_id: "actor_captain" },
			},
		}).then((response) => ({ settled: response.body }), (error: unknown) => ({ thrown: error }));
		// It is not a completed confirmation; whichever way the route reports it, the cause is the identity conflict.
		expect(JSON.stringify("settled" in attempt ? attempt.settled : String((attempt.thrown as Error)?.message ?? attempt.thrown))).toContain("GraphSnapshot identity conflicts with this Preview.");
		if ("settled" in attempt) expect(attempt.settled).not.toMatchObject({ status: "completed" });
		expect(readGraphSnapshotSync(db, preview.graph_snapshot_id)).toEqual(before);
		expect(tableCount(db, "graph_snapshots")).toBe(1);
		expect(tableCount(db, "flow_runs")).toBe(0);
	});

	it("restores a saved historical source after reopen and preserves all exact identities", async () => {
		let db = await openTempSessionDb();
		let context = createContext(db);
		const first = await createPreview(context, "First", 1);
		const second = await context.graphRevisionService!.update({
			graph_id: first.graph_id,
			base_preview_id: first.graph_preview_id,
			base_preview_hash: first.preview_hash,
			revision: revision("Changed", "Changed content"),
			requester: requester("turn_update", "tool_update"),
			actor: captainActor(),
		});
		db = await reopenTempSessionDb(db);
		context = createContext(db);
		expect(
			await context.graphPreviewStore!.read(first.graph_preview_id),
		).toEqual(first);
		expect(
			await context.graphPreviewStore!.read(second.preview.graph_preview_id),
		).toEqual(second.preview);
		const restored = await context.graphRevisionService!.restore({
			graph_id: first.graph_id,
			base_preview_id: second.preview.graph_preview_id,
			base_preview_hash: second.preview.preview_hash,
			source_preview_id: first.graph_preview_id,
			source_preview_hash: first.preview_hash,
			requester: {
				kind: "web_command",
				requester_actor_id: "actor_captain",
				command_id: "restore_original",
			},
			actor: captainActor(),
		});
		expect(restored.preview).toMatchObject({
			revision_ordinal: 3,
			preview_hash: first.preview_hash,
			name: "First",
			restored_from_preview_id: first.graph_preview_id,
			parent_preview_id: second.preview.graph_preview_id,
		});
		db = await reopenTempSessionDb(db);
		context = createContext(db);
		expect(
			await context.graphPreviewStore!.readLatestByGraph(first.graph_id),
		).toEqual(restored.preview);
		expect(
			await context.graphPreviewStore!.listByGraph(first.graph_id),
		).toHaveLength(3);
		expect(tableCount(db, "flow_runs")).toBe(0);
		await confirmPreview(context, restored.preview);
		expect(tableCount(db, "graph_snapshots")).toBe(3);
	});

	it("rejects compilation, failed commits and racing stale bases without a false successful revision", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		const invalid = revision("Invalid", "Invalid");
		invalid.draft_graph.nodes = invalid.draft_graph.nodes.filter(
			(node) => node.kind !== "EndNode",
		);
		await expect(
			context.graphRevisionService!.create({
				revision: invalid,
				coordinate: {
					captain_turn_ordinal: 1,
					captain_model_call_ordinal: 1,
					model_tool_call_ordinal: 1,
				},
				requester: requester("invalid", "invalid"),
				actor: captainActor(),
			}),
		).rejects.toThrow("compilation");
		expect(tableCount(db, "graphs")).toBe(0);
		const failingDb = Object.create(db) as typeof db;
		failingDb.transactionImmediate = (write) =>
			db.transactionImmediate!((tx) => {
				write(tx);
				throw new Error("Simulated commit failure");
			});
		await expect(
			createPreview(createContext(failingDb), "Unsaved", 1),
		).rejects.toThrow("Simulated commit failure");
		expect(tableCount(db, "graphs")).toBe(0);
		expect(tableCount(db, "graph_snapshots")).toBe(0);
		const first = await createPreview(context, "Initial", 1);
		const before = factCounts(db);
		expect(await createPreview(context, "Initial", 1)).toEqual(first);
		expect(factCounts(db)).toEqual(before);
		const results = await Promise.allSettled(
			["A", "B"].map((name) =>
				context.graphRevisionService!.update({
					graph_id: first.graph_id,
					base_preview_id: first.graph_preview_id,
					base_preview_hash: first.preview_hash,
					revision: revision(name, name),
					requester: requester(`turn_${name}`, `tool_${name}`),
					actor: captainActor(),
				}),
			),
		);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			results.filter((result) => result.status === "rejected"),
		).toHaveLength(1);
		expect(tableCount(db, "graph_snapshots")).toBe(2);
		expect(tableCount(db, "flow_runs")).toBe(0);
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("stops a large loop without a loop_label until it is named or the author forces it", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		const service = context.graphRevisionService!;
		const coordinate = { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 };
		const unnamed = largeLoopRevision();
		const rejected = await service
			.create({ revision: unnamed, coordinate, requester: requester("turn_loop", "tool_loop"), actor: captainActor() })
			.then(() => undefined, (error: unknown) => error);
		expect(rejected).toBeInstanceOf(GraphRevisionCompilationError);
		const hints = (rejected as GraphRevisionCompilationError).diagnostics;
		expect(hints.map((item) => [item.severity, item.code, item.ref])).toEqual([
			["warning", "GRAPH_LOOP_LABEL_MISSING", { graph_node_id: "head" }],
		]);
		expect(hints[0]?.message).toContain("Give head a loop_label");
		expect(hints[0]?.message).toContain("force: true");
		expect(tableCount(db, "graph_snapshots")).toBe(0);

		const forced = await service.create({ revision: unnamed, coordinate, requester: requester("turn_loop", "tool_loop"), actor: captainActor(), force: true });
		expect(tableCount(db, "graph_snapshots")).toBe(1);
		const named = largeLoopRevision();
		const head = named.draft_graph.nodes.find((node) => node.graph_node_id === "head");
		if (head) head.loop_label = "Fix each step";
		const updated = await service.update({
			graph_id: forced.graph.graph_id,
			base_preview_id: forced.preview.graph_preview_id,
			base_preview_hash: forced.preview.preview_hash,
			revision: named,
			requester: requester("turn_loop_named", "tool_loop_named"),
			actor: captainActor(),
		});
		expect(updated.preview.revision_ordinal).toBe(2);
		expect(tableCount(db, "graph_snapshots")).toBe(2);
	});

	it("lets a user edit a prompt in a Graph that was forced past the unnamed-loop hint", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		const service = context.graphRevisionService!;
		const coordinate = { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 };
		const forced = await service.create({ revision: largeLoopRevision({ aiNodeStep: "c" }), coordinate, requester: requester("turn_loop", "tool_loop"), actor: captainActor(), force: true });
		const edited = await service.updateAINodeWebCommand({
			client_command_id: "edit_forced_loop",
			graph_id: forced.graph.graph_id,
			base_snapshot_id: forced.preview.graph_snapshot_id,
			graph_node_id: "c",
			edit: { initial_prompt: "Write the step again, more briefly." },
			requested_by: { actor_id: "actor_captain" },
		});
		expect(edited.preview.revision_ordinal).toBe(2);
		expect(edited.preview.draft_graph.nodes.find((node) => node.graph_node_id === "c")).toMatchObject({
			config: { initial_prompt: "Write the step again, more briefly." },
		});
	});

	it("keeps durable Graph revisions on empty AINode context origins, so preview_hash and graph_preview_id share one identity hash", async () => {
		// preview_hash and graph_preview_id are computed with the same identity hash (graphRevisionIdentitySha256), which
		// depends on durable revisions never carrying AINode context origins: the durable store refuses non-empty origins
		// and reads `{}` back. To let origins be non-empty later, first revisit what that hash takes as input.
		let db = await openTempSessionDb();
		const candidate = await createPreview(
			createContext(db, createMemoryGraphPreviewStore()),
			"Fresh-context workflow",
			1,
		);
		expect(candidate.ai_node_context_origins).toStrictEqual({});
		expect(candidate.eligible_for_confirmation).toBe(true);
		expect(candidate.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
		expect(candidate.session_id).toBe(db.session.session_id);
		const identityHash = graphRevisionIdentitySha256({
			name: candidate.name,
			execution_profile: candidate.execution_profile,
			draft_graph: candidate.draft_graph,
			ai_node_context_origins: {},
		});
		// Compared before saving: a durable read recomputes the hash, which would hide a different one written at save time.
		expect(candidate.preview_hash).toBe(identityHash);
		expect(candidate.graph_preview_id).toBe(
			deriveGraphPreviewId({
				graph_id: candidate.graph_id,
				revision_ordinal: candidate.revision_ordinal,
				revision_identity_sha256: identityHash,
			}),
		);

		const store = createDurableGraphPreviewStore(db);
		const before = factCounts(db);
		const withOrigins: GraphPreviewRecord = {
			...candidate,
			ai_node_context_origins: {
				ai_complete: {
					kind: "fresh",
					filter_policy: { policy_id: "nimblings.ai-node.captain-context", policy_version: 1 },
					selected_context_ref: "artifact_selected_context",
					selected_context_sha256: "a".repeat(64),
				},
			},
		};
		expect(() => store.write(withOrigins)).toThrow(
			"Only a validated fresh-context Graph revision can be saved.",
		);
		expect(readGraphSnapshotSync(db, candidate.graph_snapshot_id)).toBeFalsy();
		expect(await store.read(candidate.graph_preview_id)).toBeNull();
		expect(factCounts(db)).toEqual(before);

		await store.write(candidate);
		db = await reopenTempSessionDb(db);
		const reread = await createDurableGraphPreviewStore(db).read(candidate.graph_preview_id);
		expect(reread).not.toBeNull();
		expect(reread?.ai_node_context_origins).toStrictEqual({});
		expect(reread).toMatchObject({
			graph_id: candidate.graph_id,
			graph_preview_id: candidate.graph_preview_id,
			graph_snapshot_id: candidate.graph_snapshot_id,
			preview_hash: identityHash,
		});
	});
});

/** One loop of eight nodes: head, six steps and the DecisionNode that repeats or ends. */
function largeLoopRevision(options: { aiNodeStep?: string } = {}) {
	const ts = { code: `return "ok";` };
	const builder = createGraphFixtureBuilder().start("start").typeScriptNode("head", ts).edge("s", "start", "head");
	let previous = "head";
	for (const step of ["a", "b", "c", "d", "e", "f"]) {
		if (step === options.aiNodeStep) builder.aiNode(step, { context_mode: "fresh", label: "Write", initial_prompt: "Write the step." });
		else builder.typeScriptNode(step, ts);
		builder.edge(`to_${step}`, previous, step);
		previous = step;
	}
	const draft = builder
		.decisionNode("again", { code: `return "done";` }).end("end")
		.edge("to_again", previous, "again")
		.edge("more", "again", "head", { condition: { kind: "decision_case", value: "more" }, label: "more" })
		.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
		.build();
	return {
		name: "Large loop",
		execution_profile: { rerun: "safe" as const, recovery: "restart" as const, reason: "The fixture is deterministic." },
		draft_graph: draft,
	};
}

function createContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	graphPreviewStore: GraphPreviewStore = createDurableGraphPreviewStore(db),
): AppServerContext {
	return {
		sessionId: db.session.session_id,
		db,
		flowRunService: {
			startGraphVersionRun() {
				throw new Error("Graph Preview tests must not start FlowRuns.");
			},
		},
		graphPreviewStore,
		graphRevisionService: createGraphRevisionService({
			db,
			projectRoot: db.session.project_root,
			graphPreviewStore,
			now: () => "2026-08-13T01:00:00.000Z",
		}),
	};
}

async function createPreview(
	context: AppServerContext,
	name: string,
	ordinal: number,
) {
	const service = context.graphRevisionService;
	if (!service) throw new Error("Graph revision service is missing.");
	return (
		await service.create({
			revision: revision(name, `${name} result.`),
			coordinate: {
				captain_turn_ordinal: ordinal,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: requester(
				`turn_create_${ordinal}`,
				`invocation_create_${ordinal}`,
			),
			actor: captainActor(),
		})
	).preview;
}

async function confirmPreview(
	context: AppServerContext,
	preview: GraphPreviewRecord,
) {
	const result = await postGraphPreviewConfirmRoute(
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
	expect(result.body).toMatchObject({ status: "completed" });
}

function revision(name: string, prompt: string) {
	const draft = buildLinearDraftGraph();
	const ai = draft.nodes.find((node) => node.graph_node_id === "ai_complete");
	if (ai?.kind !== "AINode") throw new Error("AINode fixture missing.");
	ai.config.initial_prompt = prompt;
	return {
		name,
		execution_profile: {
			rerun: "safe" as const,
			recovery: "restart" as const,
			reason: "The fixture is deterministic.",
		},
		draft_graph: draft,
	};
}

function requester(turnId: string, toolInvocationId: string) {
	return {
		kind: "captain_tool" as const,
		captain_conversation_id: "conversation_captain",
		captain_turn_id: turnId,
		tool_invocation_id: toolInvocationId,
	};
}

function captainActor() {
	return {
		actor_id: "actor_captain",
		actor_kind: "captain" as const,
		captain_capability: true,
	};
}

function tableCount(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	table: string,
): number {
	return (
		db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
			count: number;
		}
	).count;
}

function factCounts(db: Awaited<ReturnType<typeof openTempSessionDb>>) {
	return {
		graphs: tableCount(db, "graphs"),
		snapshots: tableCount(db, "graph_snapshots"),
		events: tableCount(db, "events"),
	};
}
