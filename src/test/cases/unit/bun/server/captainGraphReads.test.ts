import { graphSourceArgs } from "../../../../support/builders/graphSource";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolResultProviderBytes } from "../../../../../modelContext/toolResultProjection";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postGraphPreviewConfirmRoute,
	postCaptainUserMessageRoute,
	type GraphPreviewRecord,
} from "../../../../../server";
import { createMemoryGraphPreviewStore } from "../../../../support/fakes/graphPreviewStoreMemory";
import type { JsonValue } from "../../../../../core";
import { createGraphWithSnapshot, materializeToolResult, readNormalizedToolResultItemSync } from "../../../../../storage";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createAuthoringWaitingResponse } from "../../../../tooling/replay/engine/scenarioInput";
import { authoringCaller, baseScenario, parse, captainMessage } from "../../../../support/replay/engine/scenarioInputHarness.support";
import { testTime } from "../../../../support/common/testTime";

afterEach(() => vi.useRealTimers());

describe("Captain Graph reads across unconfirmed and durable revisions", () => {
	it("lists Graphs created in the same millisecond by admission before their IDs", async () => {
		const fixture = await captainFixture("same_millisecond_graphs");
		const ids = ["graph_z_created_first", "graph_a_created_second"];
		for (const graphId of ids) {
			const { draft_graph: draftGraph, ...metadata } = revision(graphId);
			createGraphWithSnapshot(fixture.context.db, {
				graph_id: graphId,
				graph_json: { ...metadata, graph: draftGraph },
				created_at: "2026-09-10T00:00:00.000Z",
			});
		}
		expect(fixture.context.db.sqlite.prepare("SELECT COUNT(DISTINCT created_at) AS n FROM graphs").get()).toEqual({ n: 1 });
		expect(fixture.context.db.sqlite.prepare("SELECT subject_id FROM events WHERE event_type='graph.created' ORDER BY event_seq").all())
			.toEqual(ids.map(subjectId => ({ subject_id: subjectId })));
		const listed = await fixture.invoke("list", {});
		const behavioral = await fixture.invoke("tool:introspection.graph", { view: "list" });
		expect((listed.graph_summaries as Array<{ graph_id: string }>).map(row => row.graph_id)).toEqual(ids);
		expect((behavioral.data as { items: Array<{ graph_id: string }> }).items.map(row => row.graph_id)).toEqual(ids);
	});

	it("reads behavioral structure and selected fields, then updates one node without reading or replacing its neighbours", async () => {
		const fixture = await captainFixture("introspection_graph_reads", undefined, 1_000_000);
		const draft = createGraphFixtureBuilder().start("start_1")
			.aiNode("target_1", { initial_prompt: "Inspect the one requested file.", context_mode: "fresh" })
			.aiNode("other_1", { initial_prompt: "x".repeat(35_000) + "NEIGHBOUR_PRIVATE_TAIL", context_mode: "fresh" })
			.end("end_1").edge("start_1-target_1", "start_1", "target_1").edge("target_1-other_1", "target_1", "other_1").edge("other_1-end_1", "other_1", "end_1").build();
		draft.nodes[1]!.description = "Inspect the files specified by the current task";
		const created = await fixture.invoke("create", graphSourceArgs({ ...revision("Behavioral"), draft_graph: draft }));
		const base = await fixture.preview(String(created.graph_preview_id));
		await fixture.confirm(base);
		const list = await fixture.invoke("inspect", { view: "list" });
		expect(list.graph_summaries).toMatchObject([{ name: "Behavioral", node_count: 4, edge_count: 3 }]);
		const overview = await fixture.invoke("inspect", { graph_id: base.graph_id });
		expect(overview).toMatchObject({ view: "structure", graph_preview_id: base.graph_preview_id,
			nodes: [{ id: "start_1" }, { id: "target_1", description: "Inspect the files specified by the current task" }, { id: "other_1", content: { prompt: { chars: 35022 } } }, { id: "end_1" }] });
		const visible = fixture.lastActualRequest().input.filter(item => item.tool_result?.toolId === "tool:graph.inspect").at(-1)!;
		for (const value of [overview, visible.tool_result]) {
			expect(JSON.stringify(value)).not.toContain("NEIGHBOUR_PRIVATE_TAIL");
			expect(JSON.stringify(value)).not.toContain("preview_hash");
			expect(JSON.stringify(value)).not.toContain("draft_graph");
		}
		expect(Buffer.byteLength(JSON.stringify(visible))).toBeLessThan(12_000);
		const selected = await fixture.invoke("inspect", { graph_id: base.graph_id, graph_preview_id: base.graph_preview_id,
			view: "nodes", node_ids: ["target_1"], fields: ["prompt"] });
		expect(selected.nodes).toEqual([{ id: "target_1", type: "AINode", name: "target_1", description: "Inspect the files specified by the current task", content: { prompt: "Inspect the one requested file." } }]);
		const updated = await fixture.invoke("update", { base: base.graph_preview_id,
			replacements: [{ old_text: "Inspect the one requested file.", new_text: "Use the supplied evidence; inspect only the missing range." }] });
		const after = await fixture.preview(String(updated.graph_preview_id));
		const expected = structuredClone(draft);
		(expected.nodes[1]!.config as { initial_prompt: string }).initial_prompt = "Use the supplied evidence; inspect only the missing range.";
		expect(after.draft_graph).toEqual(expected);
		expect(base.draft_graph).toEqual(draft);
		const historical = await fixture.invoke("inspect", { graph_id: base.graph_id, graph_preview_id: base.graph_preview_id,
			view: "nodes", node_ids: ["target_1"], fields: ["prompt"] });
		expect(historical.nodes).toEqual(selected.nodes);
		const metadata = await fixture.invoke("inspect", { graph_id: base.graph_id, view: "metadata", include_hashes: true });
		expect(metadata.hashes).toMatchObject({ preview_hash: after.preview_hash });
		const structure = await fixture.invoke("tool:introspection.graph", { graph_id: base.graph_id, graph_version_id: base.graph_snapshot_id,
			view: "structure" });
		expect(structure).toMatchObject({ view: "structure", data: { graph_version_id: base.graph_snapshot_id, node_count: 4 } });
		expect(JSON.stringify(structure)).not.toContain("NEIGHBOUR_PRIVATE_TAIL");
		expect(JSON.stringify(structure)).not.toContain("graph_payload_json");
		const persisted = await fixture.invoke("tool:introspection.graph", { graph_id: base.graph_id, graph_version_id: base.graph_snapshot_id,
			view: "nodes", node_ids: ["target_1"], fields: ["prompt"] });
		expect(persisted).toMatchObject({ data: { graph_version_id: base.graph_snapshot_id,
			nodes: [{ id: "target_1", fields: { prompt: { value: "Inspect the one requested file." } } }] } });
		// Existing revision admission still rejects an old base; no hidden overwrite.
		const stale = await fixture.invoke("update", { base: base.graph_preview_id,
			replacements: [{ old_text: "Inspect the one requested file.", new_text: "stale" }] }, false);
		expect(stale).toMatchObject({ kind: "graph.input_failed" });
		expect(graphCounts(fixture)).toEqual({ graphs: 1, snapshots: 1, flows: 0 });
	}, testTime(90_000));
	it("returns a large unnamed loop to Captain as a hint, saves it with force and names it through source replacements", async () => {
		const fixture = await captainFixture("loop_label_hint");
		const ts = { code: `return "ok";` };
		const builder = createGraphFixtureBuilder().start("start_1").typeScriptNode("head_1", ts).edge("start_1-head_1", "start_1", "head_1");
		let previous = "head_1";
		for (const step of ["a_1", "b_1", "c_1", "d_1", "e_1", "f_1"]) {
			builder.typeScriptNode(step, ts).edge(`to_${step}`, previous, step);
			previous = step;
		}
		const draft = builder.decisionNode("again_1", { code: `return "done";` }).end("end_1")
			.edge("to_again", previous, "again_1")
			.edge("again_1-head_1", "again_1", "head_1", { condition: { kind: "decision_case", value: "more" }, label: "more" })
			.edge("again_1-end_1", "again_1", "end_1", { condition: { kind: "decision_case", value: "done" }, label: "done" }).build();
		const hint = await fixture.invoke("create", graphSourceArgs({ ...revision("Steps"), draft_graph: draft }), false);
		expect(hint).toMatchObject({ kind: "graph.source_rejected", diagnostics: [{ code: "GRAPH_LOOP_LABEL_MISSING", line: expect.any(Number), message: expect.stringContaining("head_1") }] });
		expect(graphCounts(fixture).snapshots).toBe(0);
		const forced = await fixture.invoke("create", { ...graphSourceArgs({ ...revision("Steps"), draft_graph: draft }), force: true });
		const named = await fixture.invoke("update", { base: forced.graph_preview_id, replacements: [{ old_text: "  head_1:\n", new_text: "  head_1:\n    loop_label: Each step\n" }] });
		const after = await fixture.preview(String(named.graph_preview_id));
		expect(after.draft_graph.nodes.find((node) => node.graph_node_id === "head_1")?.loop_label).toBe("Each step");
		const misplaced = await fixture.invoke("update", { base: after.graph_preview_id, replacements: [{ old_text: "  c_1:\n", new_text: "  c_1:\n    loop_label: Step c\n" }] }, false);
		expect(misplaced).toMatchObject({ diagnostics: [{ code: "GRAPH_LOOP_LABEL_INVALID", line: expect.any(Number), message: expect.stringContaining("c_1") }] });
	}, testTime(90_000));

	it("keeps complete stored Graph inspections and exports bounded actual ModelRequests for every selection mode", async () => {
		// This fixture tests read/export contracts; its fake adapter does not author checkpoints.
		const fixture = await captainFixture("inspect_authoring", undefined, 1_000_000);
		const draft = createGraphFixtureBuilder().start("start_1")
			.aiNode("one_1", { initial_prompt: "a".repeat(17_000), context_mode: "fresh" })
			.aiNode("two_1", { initial_prompt: "b".repeat(17_000), context_mode: "fresh" })
			.end("end_1").edge("start_1-one_1", "start_1", "one_1")
			.edge("one_1-two_1", "one_1", "two_1").edge("two_1-end_1", "two_1", "end_1").build();
		const created = await fixture.invoke("create", graphSourceArgs({ ...revision("Large"), draft_graph: draft }));
		const preview = await fixture.preview(created.graph_preview_id as string);
		await fixture.confirm(preview);
		const loaded = parse(baseScenario(), [captainMessage()]);
		const selectors = [
			{ graph_id: preview.graph_id },
			{ graph_id: preview.graph_id, graph_preview_id: preview.graph_preview_id },
			{ graph_id: preview.graph_id, graph_version_id: preview.graph_snapshot_id },
		];
		for (const selector of selectors) {
			const actual = await fixture.invoke("inspect", { view: "program", include_hashes: true, ...selector });
			if (actual.selected_preview) expect((actual.selected_preview as GraphPreviewRecord).draft_graph).toEqual(draft);
			const request = fixture.lastActualRequest();
			const waiting = createAuthoringWaitingResponse(loaded, authoringCaller(request));
			const exported = waiting.actual_request as unknown as ModelRequest;
			const result = exported.input.filter((item) => item.tool_result?.toolId === "tool:graph.inspect").at(-1)!;
			// Budgeted on what the provider receives (arguments plus the output text); the durable structured facts beside it never travel.
			expect(toolResultProviderBytes(result.tool_result as Parameters<typeof toolResultProviderBytes>[0], result)).toBeLessThanOrEqual(65536);
			// The measure must see the prompt text: a non-native result counts its rendered segment, never a fixed overhead.
			expect(toolResultProviderBytes(result.tool_result as Parameters<typeof toolResultProviderBytes>[0], result)).toBeGreaterThan(1024);
			// Export exactly the bounded model view; durable Graph programs stay complete.
			expect(actual.selected_preview ?? actual.selected_version).toBeDefined();
			expect(result.tool_result?.structured).toMatchObject({
				graph_id: actual.graph_id, selected_kind: actual.selected_kind,
				selected_snapshot_id: actual.selected_snapshot_id,
				...(actual.selected_preview ? { selected_preview: {
					graph_preview_id: (actual.selected_preview as GraphPreviewRecord).graph_preview_id,
					preview_hash: (actual.selected_preview as GraphPreviewRecord).preview_hash,
				} } : {}),
			});
			// The complete program stays stored; the bounded model view must disclose its omitted bytes.
			expect(result.tool_result?.structured).toMatchObject({ model_projection: { omitted: true, reason: expect.stringContaining("The stored result is unchanged") } });
			expect(waiting.status).toBe("authoring_waiting_response");
		}
		fixture.context.graphPreviewStore = createMemoryGraphPreviewStore();
		const snapshotOnly = await fixture.invoke("inspect", { view: "program", include_hashes: true, graph_id: preview.graph_id });
		const waiting = createAuthoringWaitingResponse(loaded, authoringCaller(fixture.lastActualRequest()));
		const exported = waiting.actual_request as unknown as ModelRequest;
		const snapshotStructured = exported.input.filter((item) => item.tool_result?.toolId === "tool:graph.inspect").at(-1)?.tool_result?.structured;
		expect(snapshotStructured).toMatchObject({ graph_id: snapshotOnly.graph_id, selected_kind: "version", selected_snapshot_id: snapshotOnly.selected_snapshot_id });
		expect(snapshotStructured).toMatchObject({ model_projection: { omitted: true } });
		expect(snapshotOnly).not.toHaveProperty("selected_preview");
		expect(graphCounts(fixture)).toEqual({ graphs: 1, snapshots: 1, flows: 0 });
	}, testTime(90_000));

	it("reconstructs a large exact program from model-visible continuation pages and updates it without losing its suffix", async () => {
		const fixture = await captainFixture("program_pages", undefined, 1_000_000);
		const draft = createGraphFixtureBuilder().start("start_1")
			.aiNode("one_1", { initial_prompt: "あい😀".repeat(2200), context_mode: "fresh" })
			.aiNode("validator_1", { initial_prompt: "うえおか".repeat(2200), context_mode: "fresh" })
			.end("end_1").edge("start_1-one_1", "start_1", "one_1").edge("one_1-validator_1", "one_1", "validator_1").edge("validator_1-end_1", "validator_1", "end_1").build();
		const created = await fixture.invoke("create", graphSourceArgs({ ...revision("Paged Graph"), draft_graph: draft }));
		const preview = await fixture.preview(created.graph_preview_id as string);
		await fixture.confirm(preview);
		let recoveredProgram: typeof draft | undefined;
		for (const selector of [
			{ graph_id: preview.graph_id, graph_preview_id: preview.graph_preview_id },
			{ graph_id: preview.graph_id, graph_version_id: preview.graph_snapshot_id },
		]) {
			await fixture.invoke("inspect", { view: "program", include_hashes: true, ...selector });
			const overview = fixture.lastActualRequest().input.filter(item => item.tool_result?.toolId === "tool:graph.inspect").at(-1)!.tool_result!;
			expect(overview.modelText).toContain("program_read");
			let next = (overview.structured as { program_read: { next_read?: JsonValue } }).program_read.next_read;
			let complete = "", pages = 0;
			while (next) {
				expect(++pages).toBeLessThan(20);
				await fixture.invoke("inspect", next);
				const item = fixture.lastActualRequest().input.filter(item => item.tool_result?.toolId === "tool:graph.inspect").at(-1)!;
				const visible = item.tool_result!;
				const metadata = visible.structured as { program_page: { offset_chars: number; end_chars: number; total_chars: number; next_read?: JsonValue } };
				expect(visible.modelText).toMatch(/^Tool execution: /);
				const body = visible.modelText!.slice(visible.modelText!.indexOf("\n") + 1);
				expect(metadata.program_page.offset_chars).toBe(complete.length);
				expect(metadata.program_page.end_chars).toBe(complete.length + body.length);
				expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(65536);
				complete += body;
				next = metadata.program_page.next_read;
			}
			expect(pages).toBeGreaterThan(1);
			recoveredProgram = JSON.parse(complete) as typeof draft;
			expect(recoveredProgram).toEqual(draft);
		}
		if (!recoveredProgram) throw new Error("The model did not receive a complete Graph program.");
		const replacement = structuredClone(recoveredProgram);
		replacement.nodes.find(node => node.graph_node_id === "validator_1")!.label = "Updated validator";
		const updated = await fixture.invoke("update", { base: preview.graph_preview_id,
			...graphSourceArgs({ ...revision("Updated paged Graph"), draft_graph: replacement }) });
		expect((await fixture.preview(updated.graph_preview_id as string)).draft_graph).toEqual(replacement);
		expect(graphCounts(fixture)).toEqual({ graphs: 1, snapshots: 1, flows: 0 });
	}, testTime(90_000));

	it("creates, lists, inspects and updates one unconfirmed Graph through real Captain tool Turns", async () => {
		const fixture = await captainFixture();
		const created = await fixture.invoke("create", graphSourceArgs(revision("Before")));
		const graphId = created.graph_id as string;
		const listed = await fixture.invoke("list", {});
		expect(listed).toMatchObject({ total_count: 1, truncated: false });
		expect(listed.graph_summaries).toEqual([
			expect.objectContaining({
				graph_id: graphId,
				name: "Before",
				status: "unconfirmed",
				node_count: revision("Before").draft_graph.nodes.length,
			}),
		]);
		const inspected = await fixture.invoke("inspect", { view: "program", include_hashes: true, graph_id: graphId });
		expect(inspected).toMatchObject({
			graph_id: graphId,
			selected_kind: "preview",
			status: "unconfirmed",
			selected_preview_id: created.graph_preview_id,
			selected_version: null,
			selected_preview: { name: "Before", preview_hash: created.preview_hash },
		});
		const updated = await fixture.invoke(
			"update",
			updateInput(inspected, "After"),
		);
		expect(updated).toMatchObject({
			graph_id: graphId,
			name: "After",
			revision_ordinal: 2,
		});
		const current = await fixture.invoke("inspect", { view: "program", include_hashes: true, graph_id: graphId });
		expect(current).toMatchObject({
			selected_preview_id: updated.graph_preview_id,
			total_revision_count: 2,
			selected_preview: {
				name: "After",
				parent_preview_id: created.graph_preview_id,
			},
		});
		expect(inspected.selected_preview).toMatchObject({ name: "Before" });
		expect(graphCounts(fixture)).toEqual({ graphs: 0, snapshots: 0, flows: 0 });
		expect(
			fixture.context.db.sqlite
				.prepare(
					"SELECT tool.tool_id, operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id ORDER BY tool.rowid",
				)
				.all(),
		).toEqual(
			["create", "list", "inspect", "update", "inspect"].map((name) => ({
				tool_id: `tool:graph.${name}`,
				outcome: "success",
			})),
		);
	});

	it("reads a new draft after confirmation while exact historical Preview and Snapshot selectors remain exact", async () => {
		const fixture = await captainFixture();
		const created = await fixture.invoke("create", graphSourceArgs(revision("Before")));
		const graphId = created.graph_id as string;
		const before = await fixture.preview(created.graph_preview_id as string);
		await fixture.confirm(before);
		const confirmed = await fixture.invoke("inspect", { view: "program", include_hashes: true, graph_id: graphId });
		expect(confirmed).toMatchObject({
			status: "confirmed",
			selected_preview_id: before.graph_preview_id,
		});
		const updated = await fixture.invoke(
			"update",
			updateInput(confirmed, "After"),
		);
		const listed = await fixture.invoke("list", {});
		expect(listed).toMatchObject({
			total_count: 1,
			graph_summaries: [
				{
					graph_id: graphId,
					status: "unconfirmed",
					name: "After",
					revision: 2,
				},
			],
		});
		const current = await fixture.invoke("inspect", { view: "program", include_hashes: true, graph_id: graphId });
		expect(current).toMatchObject({
			selected_kind: "preview",
			status: "unconfirmed",
			selected_preview: { name: "After" },
			total_revision_count: 2,
		});
		const historicalPreview = await fixture.invoke("inspect", { view: "program", include_hashes: true,
			graph_id: graphId,
			graph_preview_id: before.graph_preview_id,
		});
		expect(historicalPreview).toMatchObject({
			selected_kind: "preview",
			status: "confirmed",
			selected_preview: { name: "Before" },
		});
		const historicalSnapshot = await fixture.invoke("inspect", { view: "program", include_hashes: true,
			graph_id: graphId,
			graph_version_id: before.graph_snapshot_id,
		});
		expect(historicalSnapshot).toMatchObject({
			selected_kind: "version",
			selected_preview_id: null,
			selected_version: { name: "Before" },
			total_revision_count: 2,
		});
		expect(historicalSnapshot).not.toHaveProperty("selected_preview");
		expect(graphCounts(fixture)).toEqual({ graphs: 1, snapshots: 1, flows: 0 });
		await fixture.confirm(
			await fixture.preview(updated.graph_preview_id as string),
		);
		expect(
			await fixture.invoke("inspect", { view: "program", include_hashes: true,
				graph_id: graphId,
				graph_version_id: before.graph_snapshot_id,
			}),
		).toMatchObject({
			selected_kind: "version",
			selected_version: { name: "Before" },
			total_revision_count: 2,
		});
		expect(graphCounts(fixture)).toEqual({ graphs: 1, snapshots: 2, flows: 0 });
		// A new process has no Preview cache; the confirmed selection remains readable.
		fixture.context.graphPreviewStore = createMemoryGraphPreviewStore();
		expect(
			await fixture.invoke("inspect", { view: "program", include_hashes: true, graph_id: graphId }),
		).toMatchObject({
			selected_kind: "version",
			selected_version: { name: "After" },
			selected_preview_id: null,
		});
		expect(await fixture.invoke("list", {})).toMatchObject({
			total_count: 1,
			graph_summaries: [{ name: "After", status: "confirmed" }],
		});
	});

	it("rejects wrong Graph, Session and exact revision identities without leaking foreign previews", async () => {
		const store = createMemoryGraphPreviewStore();
		const local = await captainFixture("local", store);
		const foreign = await captainFixture("foreign", store);
		const own = await local.invoke("create", graphSourceArgs(revision("Local")));
		const other = await foreign.invoke("create", graphSourceArgs(revision("Foreign secret")));
		const ownPreview = await local.preview(own.graph_preview_id as string);
		const otherPreview = await foreign.preview(
			other.graph_preview_id as string,
		);
		await foreign.confirm(otherPreview);
		const listed = await local.invoke("list", {});
		expect(listed).toMatchObject({
			total_count: 1,
			graph_summaries: [{ graph_id: own.graph_id }],
		});
		expect(JSON.stringify(listed)).not.toContain("Foreign secret");
		for (const input of [
			{ graph_id: other.graph_id },
			{ graph_id: other.graph_id, graph_preview_id: other.graph_preview_id },
			{ graph_id: own.graph_id, graph_preview_id: other.graph_preview_id },
			{
				graph_id: own.graph_id,
				graph_version_id: otherPreview.graph_snapshot_id,
			},
			{ graph_id: own.graph_id, graph_preview_id: "missing_preview" },
			{ graph_id: own.graph_id, graph_version_id: "missing_snapshot" },
			{ graph_id: own.graph_id, graph_preview_id: "" },
			{
				graph_id: own.graph_id,
				graph_preview_id: ownPreview.graph_preview_id,
				graph_version_id: ownPreview.graph_snapshot_id,
			},
		]) {
			const result = await local.invoke("inspect", input, false);
			expect(JSON.stringify(result)).not.toContain("Foreign secret");
		}
		const second = await local.invoke("create", graphSourceArgs(revision("Second local")));
		await local.invoke(
			"inspect",
			{ view: "program", include_hashes: true, graph_id: own.graph_id, graph_preview_id: second.graph_preview_id },
			false,
		);
		// A shared store adapter can contain the same Graph coordinate for two Sessions.
		// Filter ownership before choosing latest, so a foreign revision cannot hide local state.
		await store.write({
			...otherPreview,
			graph_id: ownPreview.graph_id,
			graph_preview_id: "foreign_newer_preview",
			revision_ordinal: 100,
		});
		expect(
			await local.invoke("inspect", { view: "program", include_hashes: true, graph_id: own.graph_id }),
		).toMatchObject({
			selected_preview_id: ownPreview.graph_preview_id,
			total_revision_count: 1,
		});
		const copies = await store.listBySession(local.context.sessionId);
		if (!copies[0]) throw new Error("Local Preview copy missing.");
		copies[0].name = "mutated returned copy";
		expect(await store.read(ownPreview.graph_preview_id)).toMatchObject({
			name: "Local",
		});
		expect(graphCounts(local)).toEqual({ graphs: 0, snapshots: 0, flows: 0 });
	});

	it("bounds merged Graph and revision summaries with exact counts while keeping an older selected Preview complete", async () => {
		const fixture = await captainFixture();
		const service = fixture.context.graphRevisionService;
		if (!service) throw new Error("Graph revision service missing.");
		const actor = {
			actor_id: "actor_captain",
			actor_kind: "captain" as const,
			captain_capability: true,
		};
		const requester = {
			kind: "captain_tool" as const,
			captain_conversation_id: "conversation_captain",
			captain_turn_id: "turn_seed",
			tool_invocation_id: "tool_seed",
		};
		let first: GraphPreviewRecord | undefined;
		for (let index = 1; index <= 51; index += 1) {
			const created = await service.create({
				revision: revision(`Graph ${index}`),
				actor,
				requester,
				coordinate: {
					captain_turn_ordinal: index,
					captain_model_call_ordinal: 100,
					model_tool_call_ordinal: 1,
				},
			});
			first ??= created.preview;
		}
		if (!first) throw new Error("Initial Preview missing.");
		await fixture.confirm(first);
		let latest = first;
		for (let index = 2; index <= 26; index += 1) {
			latest = (
				await service.update({
					graph_id: latest.graph_id,
					base_preview_id: latest.graph_preview_id,
					base_preview_hash: latest.preview_hash,
					revision: revision(`Revision ${index}`),
					actor,
					requester,
				})
			).preview;
		}
		const listed = await fixture.invoke("list", {});
		expect(listed).toMatchObject({ total_count: 51, truncated: true });
		expect(listed.graph_summaries).toHaveLength(50);
		expect(JSON.stringify(listed)).not.toContain("draft_graph");
		const current = await fixture.invoke("inspect", { view: "program", include_hashes: true,
			graph_id: latest.graph_id,
		});
		expect(current).toMatchObject({
			total_revision_count: 26,
			truncated: true,
			selected_preview_id: latest.graph_preview_id,
		});
		expect(current.recent_revisions).toHaveLength(24);
		expect(
			(current.recent_revisions as Array<{ revision_ordinal: number }>).map(
				(item) => item.revision_ordinal,
			),
		).toEqual(Array.from({ length: 24 }, (_, index) => index + 3));
		const historical = await fixture.invoke("inspect", { view: "program", include_hashes: true,
			graph_id: first.graph_id,
			graph_preview_id: first.graph_preview_id,
		});
		expect(historical).toMatchObject({
			selected_preview: { name: "Graph 1", draft_graph: first.draft_graph },
			total_revision_count: 26,
			truncated: true,
		});
		expect(historical.recent_revisions).toHaveLength(24);
		expect(graphCounts(fixture)).toEqual({ graphs: 1, snapshots: 1, flows: 0 });
		// This legacy memory fixture persists only confirmations, but its Preview
		// and Snapshot still describe one revision in the public read model.
		await fixture.confirm(latest);
		const afterConfirmation = await fixture.invoke("inspect", { view: "program", include_hashes: true,
			graph_id: latest.graph_id,
		});
		expect(afterConfirmation).toMatchObject({
			total_revision_count: 26,
			truncated: true,
		});
		expect(
			(afterConfirmation.recent_revisions as unknown[]).at(-1),
		).toMatchObject({
			kind: "preview",
			graph_preview_id: latest.graph_preview_id,
			confirmed_graph_version_id: latest.graph_snapshot_id,
			revision_ordinal: 26,
		});
	});
});

function revision(name: string) {
	return {
		name,
		execution_profile: {
			rerun: "safe" as const,
			recovery: "restart" as const,
			reason: "Deterministic read fixture.",
		},
		draft_graph: createGraphFixtureBuilder().start("start_1").aiNode("complete_1", { initial_prompt: "Complete the task.", context_mode: "fresh" }).end("end_1").edge("start_1-complete_1", "start_1", "complete_1").edge("complete_1-end_1", "complete_1", "end_1").build(),
	};
}

function updateInput(inspected: Record<string, unknown>, name: string) {
	const preview = inspected.selected_preview as GraphPreviewRecord;
	return {
		base: preview.graph_preview_id,
		...graphSourceArgs(revision(name)),
	};
}

function graphCounts(fixture: Awaited<ReturnType<typeof captainFixture>>) {
	const count = (table: string) =>
		(
			fixture.context.db.sqlite
				.prepare(`SELECT COUNT(*) AS count FROM ${table}`)
				.get() as { count: number }
		).count;
	return {
		graphs: count("graphs"),
		snapshots: count("graph_snapshots"),
		flows: count("flow_runs"),
	};
}

async function captainFixture(
	sessionId = "graph_reads",
	graphPreviewStore = createMemoryGraphPreviewStore(),
	contextCompactionThresholdTokens?: number,
) {
	vi.useFakeTimers({ toFake: ["Date"] });
	const db = await openTempSessionDb(sessionId);
	const clock = createDeterministicClock({
		now: "2026-09-10T00:00:00.000Z",
		step_ms: 1,
	});
	const now = () => {
		const value = clock.tick();
		vi.setSystemTime(value);
		return value;
	};
	await ensureCaptainSessionFacts(db, undefined, now);
	const adapter = new CaptainReadAdapter();
	const context = await createProviderBackedCaptainGraphGeneratorAppServerContext({
		db,
		sessionId,
		projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`graph-reads-${sessionId}`),
		now,
		model: { provider_id: "fake", model_id: "graph-reads" },
		graphGeneratorModel: { provider_id: "fake", model_id: "graph-reads" },
		modelAdapters: [adapter],
		shellRuntime: "disabled",
		graphPreviewStore,
		captainContextCompactionThresholdTokens: contextCompactionThresholdTokens,
	});
	let ordinal = 0;
	return {
		context,
		lastActualRequest: () => adapter.lastActualRequest!,
		async invoke(
			action: string,
			argumentsJson: unknown,
			ok = true,
		): Promise<Record<string, unknown>> {
			ordinal += 1;
			const toolCallId = `call_${ordinal}`;
			const firstRequestIndex = adapter.requests.length;
			adapter.pending = {
				tool_call_id: toolCallId,
				tool_id: action.startsWith("tool:") ? action : `tool:graph.${action}`,
				arguments_json: argumentsJson as JsonValue,
			};
			const route = await postCaptainUserMessageRoute(
				context,
				{ sessionId },
				{
					client_command_id: `client_read_${ordinal}`,
					payload: {
						message_text: `${action} Graph ${ordinal}.`,
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
						},
					},
				},
			);
			expect(route.body, JSON.stringify({ action, ordinal, body: route.body })).toMatchObject({ status: "completed" });
			expect(
				adapter.requests[firstRequestIndex]?.tools?.length ?? 0,
			).toBeGreaterThan(0);
			const finalRequest = adapter.requests.at(-1)!;
			if (ok && ["create", "update", "restore"].includes(action)) {
				expect(finalRequest.tools).toEqual(adapter.requests[firstRequestIndex]?.tools);
				// The definitions stay stable, and an explicitly requested Run may follow authoring.
				expect(finalRequest.tool_choice).toBeUndefined();
				expect(finalRequest.input.filter((item) => item.kind === "instruction"))
					.toEqual(adapter.requests[firstRequestIndex]?.input.filter((item) => item.kind === "instruction"));
			} else {
				expect(finalRequest.tools?.length ?? 0).toBeGreaterThan(0);
				expect(finalRequest.tool_choice).toBeUndefined();
			}
			const followup = adapter.requests
				.at(-1)
				?.input.find(
					(item) =>
						item.kind === "tool_result" &&
						item.tool_result?.toolCallId === toolCallId,
				)?.tool_result;
			expect(followup, JSON.stringify(route.body)).toBeDefined();
			if (!followup) throw new Error("Captain tool follow-up missing.");
			expect(followup.ok, JSON.stringify(followup)).toBe(ok);
			// Service assertions read the exact persisted result. Projection assertions
			// inspect lastActualRequest separately, since model output is deliberately bounded.
			const row = db.sqlite.prepare("SELECT tool.result_item_id FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE json_extract(item.json_body, '$.model_tool_call_id')=?")
				.get(toolCallId) as { result_item_id: string };
			const stored = materializeToolResult(db, readNormalizedToolResultItemSync(db, row.result_item_id));
			expect(stored.ok).toBe(ok);
			return stored.structured as Record<string, unknown>;
		},
		async preview(id: string) {
			const preview = await graphPreviewStore.read(id);
			if (!preview) throw new Error(`Missing test Preview ${id}`);
			return preview;
		},
		async confirm(preview: GraphPreviewRecord) {
			now();
			const route = await postGraphPreviewConfirmRoute(
				context,
				{ sessionId },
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
			expect(route.body).toMatchObject({ status: "completed" });
		},
	};
}

class CaptainReadAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	lastActualRequest?: ModelRequest;
	pending?: ModelToolCall;
	capabilities(selection: ModelProviderRef) {
		return new FakeProviderAdapter().capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.lastActualRequest = input.request;
		this.requests.push(structuredClone(input.request));
		const call = this.pending;
		this.pending = undefined;
		if (call) {
			yield { kind: "tool_call_completed", tool_call: call };
			yield {
				kind: "completed",
				response: {
					status: "completed",
					stop_reason: "tool_calls",
					tool_calls: [call],
				},
			};
		} else {
			yield { kind: "text_delta", text: "Graph action completed." };
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			};
		}
	}
}
