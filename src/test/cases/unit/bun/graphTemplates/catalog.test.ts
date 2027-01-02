import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { symlink, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify } from "yaml";
import { createGraphTemplateCatalog, graphTemplateFragment, resolveGraphTemplateReferences } from "../../../../../graphTemplates";
import { compileGraph, parseGraphSource } from "../../../../../graph";

const fixtureYaml = (value: unknown) => stringify(value, { defaultStringType: "QUOTE_DOUBLE" });
let root: string;
let builtin: string;
let project: string;
const template = (id = "step", summary = "Write one result") => ({
	id, title: "Step", summary, use_when: "repeat work", avoid_when: "one block is enough", tags: ["repeat", "repeat"],
	params: { label: { description: "Label" } },
	variables: { "count_<%_n_%>": { type: "number", initial: 0 } },
	nodes: { "step_<%_n_%>": { kind: "TypeScriptNode", label: "<%_label_%>", code: 'return "ok";' } },
	edges: {},
});
const source = `name: Use templates
execution_profile: {rerun: safe, recovery: restart, reason: fixture}
templates:
  lane: {from: step}
uses:
  lane:
    - {label: first}
    - {label: second}
nodes:
  start_1: {kind: StartNode}
  done_1: {kind: EndNode}
edges:
  start_1 > step_1:
  step_1 > step_2:
  step_2 > done_1:
`;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nimblings-template-catalog-"));
	builtin = join(root, "builtin"); project = join(root, "project");
	await mkdir(builtin); await mkdir(project);
	await writeFile(join(builtin, "step.yaml"), fixtureYaml(template()));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("project and bundled Graph template catalog", () => {
	it("lists compact ranked metadata, supports keyword search, and returns bodies only on demand", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const result = await catalog.list("repeat");
		expect(result).toMatchObject({ total: 1, items: [{ id: "step", source: "builtin", version: expect.stringMatching(/^[a-f0-9]{12}$/) }] });
		expect(result.items[0]).not.toHaveProperty("nodes");
		expect((await catalog.get("step")).template.nodes).toHaveProperty("step_<%_n_%>");
		expect((await catalog.list("unrelated")).items).toEqual([]);
		await expect(catalog.list("", 0)).rejects.toThrow("limit");
	});
	it("ranks title/tags ahead of summary, matches case-insensitively and reports truncation", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		await catalog.save({ ...template("low", "repair"), tags: [] });
		await catalog.save({ ...template("high"), tags: ["repair"] });
		expect(await catalog.list("REPAIR", 1)).toMatchObject({ total: 2, items: [{ id: "high" }] });
	});

	it("lets a project override discovery while exact versions still select bundled content", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const original = await catalog.get("step");
		await mkdir(join(project, ".nimblings/graphTemplates"), { recursive: true });
		await writeFile(join(project, ".nimblings/graphTemplates/step.yaml"), fixtureYaml(template("step", "Project version")));
		expect(await catalog.get("step")).toMatchObject({ source: "project", template: { summary: "Project version" } });
		expect((await catalog.get(`step@${original.snapshot.version}`)).snapshot).toEqual(original.snapshot);
	});
	it("saves parameterized fragments once, rejects whole Graphs, unknown params and external literal endpoints", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const saved = await catalog.save(template("new_step"));
		expect(saved).toMatchObject({ id: "new_step", source: "project" });
		const file = join(project, ".nimblings/graphTemplates/new_step.yaml");
		const bytes = await readFile(file, "utf8");
		await expect(catalog.save(template("new_step"))).rejects.toThrow("already exists");
		await expect(catalog.save(template())).rejects.toThrow("already exists");
		expect(await readFile(file, "utf8")).toBe(bytes);
		for (const kind of ["StartNode", "EndNode"]) await expect(catalog.save({ ...template("bad"), nodes: { begin_1: { kind } } })).rejects.toThrow("StartNode or EndNode");
		await expect(catalog.save({ ...template("bad"), nodes: { "step_<%_unknown_%>": { kind: "OutputNode" } } })).rejects.toThrow("not a param");
		await expect(catalog.save({ ...template("bad"), edges: { "step_1 > undeclared_1": null } })).rejects.toThrow("not defined");
		await expect(catalog.save({ ...template("../outside") })).rejects.toThrow();
	});
	it("admits exactly one concurrent save and preserves its complete bytes", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const results = await Promise.allSettled([catalog.save(template("racing")), catalog.save(template("racing", "Other content"))]);
		expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
		expect((await catalog.get("racing")).template.id).toBe("racing");
	});

	it("validates parameterized node names without inventing collisions with real fragment nodes", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		await expect(catalog.save({ ...template("prefix"), params: { prefix: { description: "Node prefix" } }, nodes: {
			"<%_prefix_%>_<%_n_%>": { kind: "OutputNode", format: "plain_text" },
			validation_1: { kind: "OutputNode", format: "plain_text" }, slot_1: { kind: "OutputNode", format: "plain_text" },
		} })).resolves.toHaveProperty("id", "prefix");
	});

	it("round-trips saved command text with YAML comments, commas, quotes and line breaks intact", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const command = "printf 'x,y # keep this'\nprintf \"done\"";
		await catalog.save({ ...template("literal"), nodes: { step_1: { kind: "ShellNode", command } } });
		const entry = await catalog.get("literal");
		expect(entry.template.nodes.step_1).toEqual({ kind: "ShellNode", command });
		expect(graphTemplateFragment(entry.template)).toContain("command: |-");
	});

	it("rejects unquoted code in manually authored YAML instead of silently accepting dropped comments", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const { nodes: _, ...metadata } = template("unsafe");
		await writeFile(join(builtin, "unsafe.yaml"), fixtureYaml(metadata) + 'nodes:\n  step_1:\n    kind: ShellNode\n    command: echo keep # silently lost\n');
		await expect(catalog.get("unsafe")).rejects.toThrow("must use | blocks");
	});

	it("allows guide-only entries but refuses to instantiate them", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		await catalog.save({ id: "guide", title: "Guide", summary: "Advice", use_when: "sometimes", avoid_when: "otherwise", guide: "Write one block." });
		expect((await catalog.get("guide")).template.nodes).toEqual({});
		const result = await resolveGraphTemplateReferences(source.replace("from: step", "from: guide"), catalog);
		expect(result.diagnostics[0]?.message).toContain("guidance only");
	});
	it("expands variables independently per use and reports instance conflicts at the use", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const resolved = await resolveGraphTemplateReferences(source, catalog);
		expect(resolved.diagnostics).toEqual([]);
		const parsed = parseGraphSource(resolved.text, { templates: resolved.templates });
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.revision.draft_graph.contract.variables.map(v => v.name)).toEqual(["count_1", "count_2"]);
		expect(parsed.sourceMap.nodes.get("step_2")).toMatchObject({ line: 8, template: "lane", instance: 2 });
		const compiled = await compileGraph({ draft: parsed.revision.draft_graph, actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true }, projectRoot: project });
		expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
		const bad = { ...template("duplicate"), variables: { count: { type: "number", initial: 0 } } };
		await catalog.save(bad);
		const duplicate = await resolveGraphTemplateReferences(source.replace("from: step", "from: duplicate"), catalog);
		expect(parseGraphSource(duplicate.text, { templates: duplicate.templates })).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "graph_source_duplicate_variable", line: 8, template: "lane", instance: 2 })] });
	});
	it("reports repeated node names without overwriting either use", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		await catalog.save({ ...template("fixed"), nodes: { step_1: { kind: "OutputNode", format: "plain_text" } } });
		const resolved = await resolveGraphTemplateReferences(source.replace("from: step", "from: fixed"), catalog);
		const parsed = parseGraphSource(resolved.text, { templates: resolved.templates });
		expect(parsed).toMatchObject({ ok: false, diagnostics: expect.arrayContaining([expect.objectContaining({ code: "graph_source_duplicate_node", line: 8, template: "lane", instance: 2 })]) });
	});

	it("freezes content even when the library changes or disappears, including explicit old versions", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		const resolved = await resolveGraphTemplateReferences(source, catalog);
		expect(resolved.text).toMatch(/from: step@[a-f0-9]{12}/);
		await writeFile(join(builtin, "step.yaml"), fixtureYaml(template("step", "Changed")));
		const old = await resolveGraphTemplateReferences(resolved.text, catalog, resolved.snapshots);
		expect(old.snapshots).toEqual(resolved.snapshots);
		await rm(join(builtin, "step.yaml"));
		expect((await resolveGraphTemplateReferences(resolved.text, catalog, resolved.snapshots)).diagnostics).toEqual([]);
		expect((await resolveGraphTemplateReferences(resolved.text, catalog)).diagnostics[0]?.message).toContain("not found");
		const [key, snapshot] = Object.entries(resolved.snapshots)[0]!;
		expect((await resolveGraphTemplateReferences(resolved.text, catalog, { [key]: { ...snapshot, source: snapshot.source + "# modified" } })).diagnostics[0]?.message).toContain("hash check");
	});
	it("supports inline template variables, numeric params and top-level variable collision diagnostics", () => {
		const inline = source.replace("lane: {from: step}", `lane:\n    params: [label]\n    variables:\n      budget_<%_n_%>: {type: number, initial: <%_label_%>}\n    nodes:\n      step_<%_n_%>: {kind: OutputNode, format: plain_text}`)
			.replace("label: first", "label: 4").replace("label: second", "label: 8");
		const parsed = parseGraphSource(inline);
		expect(parsed).toMatchObject({ ok: true, revision: { draft_graph: { contract: { variables: [{ name: "budget_1", initial: 4 }, { name: "budget_2", initial: 8 }] } } } });
		expect(parseGraphSource(inline.replace("templates:", "variables:\n  budget_1: {type: number, initial: 0}\ntemplates:"))).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "graph_source_duplicate_variable" })] });
	});
	it("validates fields and library errors with useful coordinates without changing source lines", async () => {
		const catalog = createGraphTemplateCatalog(project, builtin);
		await writeFile(join(builtin, "bad.yaml"), fixtureYaml({ ...template("bad"), nodes: { step_1: { kind: "DecisionNode", reads_variables: ["a"], code: 'return "pass";' } } }));
		const result = await resolveGraphTemplateReferences(source.replace("from: step", "from: bad"), catalog);
		expect(result.diagnostics).toMatchObject([{ line: 7, template: "lane", instance: 1, message: expect.stringContaining("unknown field reads_variables") }, { line: 8, instance: 2 }]);
		expect((await catalog.list()).diagnostics).toHaveLength(1);
	});
});

it("prefers frozen, local, team and bundled versions in order and protects local ids", async () => {
	const catalog = createGraphTemplateCatalog(project, builtin);
	const frozen = await catalog.get("step");
	const local = join(project, ".nimblings/graphTemplates.local");
	const team = join(project, ".nimblings/graphTemplates");
	for (const dir of [team, local]) await mkdir(dir, { recursive: true });
	await writeFile(join(team, "step.yaml"), fixtureYaml(template("step", "team")));
	const shared = await catalog.get("step");
	await writeFile(join(local, "step.yaml"), fixtureYaml(template("step", "personal")));
	expect((await catalog.get("step")).source).toBe("local");
	expect((await catalog.list()).items).toMatchObject([{ source: "local", summary: "personal" }]);
	expect((await catalog.get("step@" + shared.snapshot.version)).source).toBe("project");
	expect((await catalog.get("step", { step: frozen.snapshot })).source).toBe("snapshot");
	await writeFile(join(local, "mine.yaml"), fixtureYaml(template("mine")));
	await expect(catalog.save(template("mine"))).rejects.toThrow(/already exists/);
	await catalog.save(template("shared"));
	expect(await readFile(join(project, ".nimblings/.gitignore"), "utf8")).toContain("!/graphTemplates/");
});

it("updates a validated project fragment atomically and deletes only its project file", async () => {
	const catalog = createGraphTemplateCatalog(project, builtin);
	const first = await catalog.save(template("custom"));
	const path = join(project, ".nimblings", "graphTemplates", "custom.yaml");
	await expect(catalog.update({ ...template("custom"), nodes: { start: { kind: "StartNode" } } })).rejects.toThrow(/StartNode/);
	expect((await catalog.get("custom")).snapshot.version).toBe(first.version);
	const updated = await catalog.update(template("custom", "Changed"));
	expect(updated.version).not.toBe(first.version);
	expect(updated).toEqual({ id: "custom", version: updated.version, reference: "custom@" + updated.version, source: "project", path });
	expect((await catalog.get(updated.reference)).template.summary).toBe("Changed");
	expect(await catalog.delete("custom")).toEqual({ id: "custom", deleted: true, path });
	await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(catalog.get("custom")).rejects.toThrow(/not found/);
});

it("orders writes and deletion across catalogs for the same project", async () => {
	const first = createGraphTemplateCatalog(project, builtin);
	const second = createGraphTemplateCatalog(project, builtin);
	await Promise.all([first.save(template("custom")), second.update(template("custom", "Changed")), first.delete("custom")]);
	await expect(second.get("custom")).rejects.toThrow(/not found/);
});

it("rejects unknown, built-in, unsafe and symlinked template targets", async () => {
	const catalog = createGraphTemplateCatalog(project, builtin);
	for (const id of ["missing", "step", "../step"]) {
		await expect(catalog.update(template(id))).rejects.toMatchObject({ name: "GraphTemplateError" });
		await expect(catalog.delete(id)).rejects.toMatchObject({ name: "GraphTemplateError" });
	}
	const dir = join(project, ".nimblings", "graphTemplates");
	await mkdir(dir, { recursive: true });
	await symlink(join(builtin, "step.yaml"), join(dir, "link.yaml"));
	await expect(catalog.update(template("link"))).rejects.toThrow(/Unsafe/);
	await expect(catalog.delete("link")).rejects.toThrow(/Unsafe/);
	expect((await catalog.get("step")).source).toBe("builtin");
});
