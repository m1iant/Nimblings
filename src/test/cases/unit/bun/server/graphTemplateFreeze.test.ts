import { describe, expect, it } from "vitest";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGraphTemplateCatalog } from "../../../../../graphTemplates";
import { createGraphRevisionService, createDurableGraphPreviewStore, type AppServerContext } from "../../../../../server";
import { executeGraphSourceMutation } from "../../../../../server/captain/captainGraphSource";
import { executeCaptainGraphTemplate } from "../../../../../server/captain/captainGraphToolExecution";
import { buildAINodeEdit } from "../../../../../server/graphs/graphAINodeEdit";
import { postGraphAINodeUpdateRoute } from "../../../../../server/graphs/graphAINodeUpdateCommand";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const fragment = {
	id: "fixture_step", title: "Fixture", summary: "A step", use_when: "testing", avoid_when: "production",
	params: { entry: { description: "Previous node" }, out: { description: "Next node" } },
	variables: { "visits_<%_n_%>": { type: "number", initial: 0 } },
	nodes: { "step_<%_n_%>": { kind: "TypeScriptNode", code: 'return "frozen";' } },
	edges: { "<%_entry_%> > step_<%_n_%>": null, "step_<%_n_%> > <%_out_%>": null },
};
const source = `name: Template test
execution_profile: {rerun: safe, recovery: restart, reason: fixture}
templates: {lane: {from: fixture_step}}
uses: {lane: [{entry: start_1, out: done_1}]}
nodes:
  start_1: {kind: StartNode}
  done_1: {kind: EndNode}
edges: {}
`;
const lineage = (n: number) => ({
	coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: n, model_tool_call_ordinal: 1 },
	requester: { kind: "captain_tool" as const, captain_conversation_id: "conversation_captain", captain_turn_id: "turn_captain", tool_invocation_id: `invocation_${n}` },
});
const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };

describe("durable library template authoring", () => {
	it.each([
		{ catalogChange: "changed", nodeId: "plain_1" },
		{ catalogChange: "removed", nodeId: "plain_1" },
		{ catalogChange: "changed", nodeId: "step_1" },
		{ catalogChange: "removed", nodeId: "step_1" },
	])("keeps frozen template meaning through Inspector edit of $nodeId, reopen and Captain update when the catalog is $catalogChange", async ({ catalogChange, nodeId }) => {
		let db = await openTempSessionDb();
		const projectRoot = db.session.project_root;
		const catalog = createGraphTemplateCatalog(projectRoot);
		const savedTemplate = await catalog.save({ ...fragment,
			nodes: { "step_<%_n_%>": { kind: "AINode", initial_prompt: "Do the frozen task." } },
		});
		const editableSource = source
			.replace("out: done_1", "out: plain_1")
			.replace("  done_1:", "  plain_1: {kind: AINode, initial_prompt: 'Do the plain task.'}\n  done_1:")
			.replace("edges: {}", "edges:\n  plain_1 > done_1:");
		const context = { db, projectRoot, sessionId: db.session.session_id } as AppServerContext;
		let service = createGraphRevisionService({ db, projectRoot });
		context.graphRevisionService = service;
		const created = await executeGraphSourceMutation({ context, action: "create", rawInput: { source: editableSource }, service, lineage: lineage(1), actor });
		expect(created.ok).toBe(true);
		const firstId = (created.structured as { graph_preview_id: string }).graph_preview_id;
		let store = createDurableGraphPreviewStore(db);
		const first = (await store.read(firstId))!;
		const reference = `fixture_step@${savedTemplate.version}`;
		expect(Object.keys(first.template_snapshots ?? {})).toEqual([reference]);
		const templatePath = join(projectRoot, ".nimblings/graphTemplates/fixture_step.yaml");
		if (catalogChange === "changed") {
			await writeFile(templatePath, (await readFile(templatePath, "utf8")).replace("frozen task", "changed catalog task"));
			expect((await catalog.get("fixture_step")).snapshot.version).not.toBe(savedTemplate.version);
		} else await rm(templatePath);

		const edit = { initial_prompt: "Do the edited task." };
		const built = buildAINodeEdit(first, nodeId, edit);
		expect(built.templates_expanded ?? false).toBe(nodeId === "step_1");
		const response = await postGraphAINodeUpdateRoute(context, { sessionId: context.sessionId }, {
			client_command_id: "edit_frozen_template",
			payload: { graph_id: first.graph_id, base_snapshot_id: first.graph_snapshot_id, graph_node_id: nodeId,
				...edit, requested_by: { actor_id: "actor_captain" } },
		});
		expect(response.body).toMatchObject({ status: "completed" });
		const edited = (await store.readLatestByGraph(first.graph_id))!;
		expect(edited.revision_ordinal).toBe(first.revision_ordinal + 1);
		expect(edited.source_text).toBe(built.source_text);
		expect(edited.template_snapshots).toEqual(first.template_snapshots);
		expect((await store.read(firstId))?.source_text).toBe(first.source_text);
		if (nodeId === "plain_1") {
			expect(edited.source_text).toBe(first.source_text!.replace("  plain_1: {kind: AINode, initial_prompt: 'Do the plain task.'}", "  plain_1:\n    kind: AINode\n    initial_prompt: |-\n      Do the edited task."));
			expect(edited.source_text).toContain(`from: ${reference}`);
			expect(edited.source_text).toContain("uses:");
		} else {
			expect(edited.source_text).not.toContain("templates:");
			expect(edited.source_text).not.toContain("uses:");
		}

		db = await reopenTempSessionDb(db);
		context.db = db;
		store = createDurableGraphPreviewStore(db);
		const reopened = (await store.read(edited.graph_preview_id))!;
		expect(reopened.template_snapshots).toEqual(first.template_snapshots);
		service = createGraphRevisionService({ db, projectRoot });
		const updated = await executeGraphSourceMutation({ context, action: "update", rawInput: {
			base: reopened.graph_preview_id, replacements: [{ old_text: "name: Template test", new_text: "name: After Inspector edit" }],
		}, service, lineage: lineage(2), actor });
		expect(updated.ok).toBe(true);
		const latest = (await store.read((updated.structured as { graph_preview_id: string }).graph_preview_id))!;
		expect(latest.draft_graph.nodes.find(n => n.graph_node_id === nodeId)?.config).toMatchObject(edit);
		const otherId = nodeId === "plain_1" ? "step_1" : "plain_1";
		expect(latest.draft_graph.nodes.find(n => n.graph_node_id === otherId)?.config).toMatchObject({
			initial_prompt: nodeId === "plain_1" ? "Do the frozen task." : "Do the plain task.",
		});
		if (nodeId === "plain_1") {
			expect(latest.template_snapshots).toEqual(first.template_snapshots);
			expect(latest.source_text).toContain(`from: ${reference}`);
		}
	});

	it("saves small pinned source plus snapshot, survives DB reopen, catalog deletion, update and restore", async () => {
		let db = await openTempSessionDb();
		const projectRoot = db.session.project_root;
		const catalog = createGraphTemplateCatalog(projectRoot);
		const saved = await catalog.save(fragment);
		const context = { db, projectRoot } as AppServerContext;
		let service = createGraphRevisionService({ db, projectRoot });
		const created = await executeGraphSourceMutation({ context, action: "create", rawInput: { source }, service, lineage: lineage(1), actor });
		expect(created.ok).toBe(true);
		const firstId = (created.structured as { graph_preview_id: string }).graph_preview_id;
		db = await reopenTempSessionDb(db);
		context.db = db;
		service = createGraphRevisionService({ db, projectRoot });
		const store = createDurableGraphPreviewStore(db);
		const first = (await store.read(firstId))!;
		expect(first.source_text).toContain(`from: fixture_step@${saved.version}`);
		expect(first.source_text).not.toContain('return "frozen";');
		expect(first.template_snapshots?.[`fixture_step@${saved.version}`]?.source).toContain("frozen");
		await rm(join(projectRoot, ".nimblings/graphTemplates/fixture_step.yaml"));
		const updated = await executeGraphSourceMutation({ context, action: "update", rawInput: { base: firstId, replacements: [{ old_text: "name: Template test", new_text: "name: Updated template test" }] }, service, lineage: lineage(2), actor });
		expect(updated.ok).toBe(true);
		const second = (await store.read((updated.structured as { graph_preview_id: string }).graph_preview_id))!;
		expect(second.template_snapshots).toEqual(first.template_snapshots);
		expect(second.draft_graph.nodes.find(n => n.graph_node_id === "step_1")?.config).toMatchObject({ code: 'return "frozen";' });
		const restored = await service.restore({ graph_id: second.graph_id, base_preview_id: second.graph_preview_id, base_preview_hash: second.preview_hash,
			source_preview_id: firstId, source_preview_hash: first.preview_hash, requester: lineage(3).requester, actor });
		expect(restored.preview.template_snapshots).toEqual(first.template_snapshots);
	});
	it("adopts a changed library only when the source explicitly selects its new version", async () => {
		const db = await openTempSessionDb(); const projectRoot = db.session.project_root;
		const catalog = createGraphTemplateCatalog(projectRoot);
		const old = await catalog.save(fragment);
		const context = { db, projectRoot } as AppServerContext;
		const service = createGraphRevisionService({ db, projectRoot });
		const created = await executeGraphSourceMutation({ context, action: "create", rawInput: { source }, service, lineage: lineage(1), actor });
		const path = join(projectRoot, ".nimblings/graphTemplates/fixture_step.yaml");
		await writeFile(path, (await readFile(path, "utf8")).replace("frozen", "changed"));
		const next = await catalog.get("fixture_step");
		expect(next.snapshot.version).not.toBe(old.version);
		const updated = await executeGraphSourceMutation({ context, action: "update", rawInput: {
			base: (created.structured as { graph_preview_id: string }).graph_preview_id,
			replacements: [{ old_text: `fixture_step@${old.version}`, new_text: `fixture_step@${next.snapshot.version}` }],
		}, service, lineage: lineage(2), actor });
		expect(updated.ok).toBe(true);
		const preview = (await createDurableGraphPreviewStore(db).read((updated.structured as { graph_preview_id: string }).graph_preview_id))!;
		expect(preview.draft_graph.nodes.find(n => n.graph_node_id === "step_1")?.config).toMatchObject({ code: 'return "changed";' });
		expect(Object.keys(preview.template_snapshots ?? {})).toEqual([`fixture_step@${next.snapshot.version}`]);
	});

	it("keeps rejection snapshots durable but out of model output, with use locations for expanded errors", async () => {
		const db = await openTempSessionDb(); const projectRoot = db.session.project_root;
		await createGraphTemplateCatalog(projectRoot).save(fragment);
		const context = { db, projectRoot } as AppServerContext;
		const rejected = await executeGraphSourceMutation({ context, action: "create", rawInput: { source: source.replace("entry: start_1", "entry: missing_1") },
			service: createGraphRevisionService({ db, projectRoot }), lineage: lineage(1), actor });
		expect(rejected.ok).toBe(false);
		expect(rejected.structured).toMatchObject({ diagnostics: [expect.objectContaining({ line: 4, template: "lane", use: 1, code: "graph_source_edge_endpoint" })] });
		expect(rejected.error?.detail_json).toHaveProperty("template_snapshots");
		expect(rejected.modelText).not.toContain('return \\"frozen');
		expect(rejected.structured).not.toHaveProperty("template_snapshots");
	});
	it("maps compiler errors in an expanded library node to the real use", async () => {
		const db = await openTempSessionDb(); const projectRoot = db.session.project_root;
		await createGraphTemplateCatalog(projectRoot).save({ ...fragment, nodes: { "step_<%_n_%>": { kind: "TypeScriptNode", code: 'const a: number = "wrong"; return String(a);' } } });
		const rejected = await executeGraphSourceMutation({ context: { db, projectRoot } as AppServerContext, action: "create", rawInput: { source },
			service: createGraphRevisionService({ db, projectRoot }), lineage: lineage(1), actor });
		expect(rejected.ok).toBe(false);
		expect(rejected.structured).toMatchObject({ diagnostics: expect.arrayContaining([expect.objectContaining({ line: 4, template: "lane", use: 1 })]) });
	});

	it("executes project template tools and rejects duplicate saves and invalid update provenance", async () => {
		const db = await openTempSessionDb();
		const context = { db, projectRoot: db.session.project_root } as AppServerContext;
		expect((await executeCaptainGraphTemplate(context, "template.save", fragment)).ok).toBe(true);
		const list = await executeCaptainGraphTemplate(context, "template.list", { query: "fixture_step" });
		expect(list.structured).toMatchObject({ items: [expect.objectContaining({ id: "fixture_step", source: "project" })] });
		const get = await executeCaptainGraphTemplate(context, "template.get", { id: "fixture_step" });
		expect(get.structured).toHaveProperty("params"); expect(get.structured).not.toHaveProperty("fragment");
		expect((await executeCaptainGraphTemplate(context, "template.get", { id: "fixture_step", include_source: true })).structured).toHaveProperty("fragment");
		const path = join(db.session.project_root, ".nimblings/graphTemplates/fixture_step.yaml");
		const before = await readFile(path, "utf8");
		expect((await executeCaptainGraphTemplate(context, "template.save", fragment)).ok).toBe(false);
		expect((await executeCaptainGraphTemplate(context, "template.update", { ...fragment, origin: { graph_preview_id: "unknown", node_ids: ["step_1"] } })).ok).toBe(false);
		expect(await readFile(path, "utf8")).toBe(before);
		expect((await executeCaptainGraphTemplate(context, "template.save", { ...fragment, id: "other", origin: { graph_preview_id: "unknown", node_ids: ["step_1"] } })).ok).toBe(false);
	});
});
