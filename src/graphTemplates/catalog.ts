import { createHash, randomUUID } from "node:crypto";
import { ensureNimblingsGitignore, resolveProjectControlPaths } from "../config";
import { lstat, mkdir, readFile, readdir, writeFile, access, rename, unlink, open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Document, isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, Scalar, stringify, visit } from "yaml";
import { z } from "zod";
import { parseGraphSource, type GraphSourceDiagnostic, type GraphTemplateSnapshot } from "../graph";

const ID = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const REF = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)*)(?:@([a-f0-9]{12}))?$/;
const record = z.record(z.string(), z.unknown());
const TemplateSchema = z.object({
	id: z.string().regex(ID), title: z.string().min(1), summary: z.string().min(1),
	use_when: z.string(), avoid_when: z.string(), tags: z.array(z.string()).default([]),
	cost: z.string().optional(), pros: z.union([z.string(), z.array(z.string())]).optional(),
	cons: z.union([z.string(), z.array(z.string())]).optional(), guide: z.string().optional(),
	params: z.record(z.string().regex(/^[A-Za-z](?:[A-Za-z0-9_]*[A-Za-z0-9])?$/), z.object({ description: z.string() }).strict()).default({}),
	variables: record.default({}), nodes: record.default({}), edges: record.default({}),
	origin: z.object({ graph_preview_id: z.string().min(1), node_ids: z.array(z.string().min(1)).min(1) }).strict().optional(),
}).strict();
export type GraphTemplate = z.infer<typeof TemplateSchema>;
export type CatalogTemplate = { template: GraphTemplate; snapshot: GraphTemplateSnapshot; source: "builtin" | "project" | "local" | "snapshot" };
export class GraphTemplateError extends Error {
	constructor(message: string, readonly diagnostics?: GraphSourceDiagnostic[]) { super(message); this.name = "GraphTemplateError"; }
}
export const BUILTIN_GRAPH_TEMPLATE_ROOT = fileURLToPath(new URL("../../graphTemplates/", import.meta.url));
export const graphTemplateHash = (source: string) => createHash("sha256").update(source).digest("hex");

const writes = new Map<string, Promise<unknown>>();

async function serializeWrite<T>(path: string, write: () => Promise<T>) {
	const pending = (writes.get(path) ?? Promise.resolve()).then(write, write);
	writes.set(path, pending);
	try { return await pending; }
	finally { if (writes.get(path) === pending) writes.delete(path); }
}

/** Project templates override bundled templates. Exact-version requests may still select the bundled version. */
export function createGraphTemplateCatalog(workspace: string, builtinRoot = BUILTIN_GRAPH_TEMPLATE_ROOT) {
	const { controlDir, graphTemplatesDir: projectRoot, graphTemplatesLocalDir: localRoot } = resolveProjectControlPaths(workspace);
	const layers = [[localRoot, "local"], [projectRoot, "project"], [builtinRoot, "builtin"]] as const;
	async function load(root: string, id: string, source: "builtin" | "project" | "local"): Promise<CatalogTemplate | undefined> {
		try { return readTemplate(await readFile(join(root, `${id}.yaml`), "utf8"), source, id); }
		catch (error) { if (isMissing(error)) return undefined; throw error; }
	}
	async function get(reference: string, snapshots: Readonly<Record<string, GraphTemplateSnapshot>> = {}): Promise<CatalogTemplate> {
		const match = REF.exec(reference);
		if (!match) throw new GraphTemplateError(`Invalid template reference ${reference}; use id or id@12-character-version.`);
		const [, id, version] = match as unknown as [string, string, string | undefined];
		const frozen = version ? snapshots[`${id}@${version}`] : Object.values(snapshots).find(s => s.id === id);
		if (frozen) {
			return readFrozenTemplate(reference, id, version, frozen);
		}
		for (const [root, source] of layers) {
			const found = await load(root, id, source);
			if (found && (!version || version === found.snapshot.version)) return found;
		}
		throw new GraphTemplateError(`Template ${reference} was not found. Use graph.template.list for available templates; a new version requires its catalog file or a saved Graph snapshot.`);
	}
	async function projectPath(id: string) {
		if (typeof id !== "string" || !ID.test(id)) throw new GraphTemplateError("Invalid template id.");
		const file = id + ".yaml";
		if (await exists(join(builtinRoot, file))) throw new GraphTemplateError(`Built-in template ${id} is read-only.`);
		if (await exists(join(localRoot, file))) throw new GraphTemplateError(`Template ${id} is a local override. Only project templates can be changed.`);
		const path = join(projectRoot, file);
		try {
			for (const dir of [controlDir, projectRoot]) {
				if (!(await lstat(dir)).isDirectory()) throw new GraphTemplateError("Unsafe graphTemplates directory.");
			}
			if (!(await lstat(path)).isFile()) throw new GraphTemplateError("Unsafe project template file.");
		} catch (error) {
			if (isMissing(error)) throw new GraphTemplateError(`Project template ${id} was not found.`);
			throw error;
		}
		return path;
	}
	return {
		get,
		async list(query = "", limit?: number) {
			if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new GraphTemplateError("limit must be an integer from 1 to 100.");
			const ids = new Set<string>();
			for (const root of [builtinRoot, projectRoot, localRoot]) {
				let names: string[];
				try { names = await readdir(root); } catch (error) { if (isMissing(error)) continue; throw error; }
				for (const name of names) if (name.endsWith(".yaml") && ID.test(name.slice(0, -5))) ids.add(name.slice(0, -5));
			}
			const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
			const items = [];
			const diagnostics: { id: string; message: string }[] = [];
			for (const id of [...ids].sort()) {
				try {
					const entry = await get(id);
					const t = entry.template;
					const high = [id, t.title, ...t.tags].join(" ").toLowerCase();
					const low = [t.summary, t.use_when].join(" ").toLowerCase();
					const score = terms.reduce((sum, term) => sum + (high.includes(term) ? 4 : low.includes(term) ? 1 : 0), 0);
					if (terms.length && !score) continue;
					items.push({ id, source: entry.source, version: entry.snapshot.version, title: t.title, summary: t.summary,
						use_when: t.use_when, avoid_when: t.avoid_when, ...(t.cost ? { cost: t.cost } : {}), score });
				} catch (error) { diagnostics.push({ id, message: error instanceof Error ? error.message : String(error) }); }
			}
			items.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			return { items: items.slice(0, limit).map(({ score: _, ...item }) => item), total: items.length, ...(diagnostics.length ? { diagnostics } : {}) };
		},
		async update(input: unknown) {
			const { text, entry } = prepareTemplate(input);
			const { id, version } = entry.snapshot;
			return serializeWrite(join(projectRoot, id), async () => {
				const path = await projectPath(id);
				const temp = path + "." + randomUUID() + ".tmp";
				const handle = await open(temp, "wx");
				try {
					try {
						await handle.writeFile(text);
						await handle.sync();
					} finally { await handle.close(); }
					await rename(temp, path);
				} catch (error) {
					await unlink(temp).catch(() => {});
					throw error;
				}
				return { id, version, reference: id + "@" + version, path, source: "project" as const };
			});
		},
		async delete(id: string) {
			return serializeWrite(join(projectRoot, id), async () => {
				const path = await projectPath(id);
				await unlink(path);
				return { id, deleted: true as const, path };
			});
		},
		async save(input: unknown) {
			const { text, entry } = prepareTemplate(input);
			return serializeWrite(join(projectRoot, entry.template.id), async () => {
				// Never replace an existing file, including a bundled id. The exclusive write also closes the save/save race.
				for (const root of [builtinRoot, projectRoot, localRoot]) {
					try { await access(join(root, `${entry.template.id}.yaml`)); }
					catch (error) { if (isMissing(error)) continue; throw error; }
					throw new GraphTemplateError(`Template ${entry.template.id} already exists; choose a new id.`);
				}
				ensureNimblingsGitignore(controlDir);
				await mkdir(projectRoot, { recursive: true });
				if (!(await lstat(projectRoot)).isDirectory()) throw new GraphTemplateError("Unsafe graphTemplates directory.");
				try { await writeFile(join(projectRoot, `${entry.template.id}.yaml`), text, { flag: "wx" }); }
				catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new GraphTemplateError(`Template ${entry.template.id} already exists; choose a new id.`); throw error; }
				return { id: entry.template.id, version: entry.snapshot.version, source: "project" as const };
			});
		},
	};
}

async function exists(path: string) {
	try { await lstat(path); return true; }
	catch (error) { if (isMissing(error)) return false; throw error; }
}

function prepareTemplate(input: unknown) {
	const parsed = TemplateSchema.safeParse(input);
	if (!parsed.success) throw new GraphTemplateError(parsed.error.message);
	const text = templateYaml(parsed.data);
	return { text, entry: readTemplate(text, "project", parsed.data.id) };
}

export function graphTemplateFragment(template: GraphTemplate): string {
	return templateYaml({ params: Object.keys(template.params), variables: template.variables, nodes: template.nodes, edges: template.edges });
}

/** Rebuild a saved Graph's parser fragments from its frozen content, without consulting the catalog on disk. */
export function graphTemplateFragmentsFromSnapshots(snapshots: Readonly<Record<string, GraphTemplateSnapshot>> = {}): ReadonlyMap<string, string> {
	const fragments = new Map<string, string>();
	for (const snapshot of Object.values(snapshots)) {
		const reference = `${snapshot.id}@${snapshot.version}`;
		const entry = readFrozenTemplate(reference, snapshot.id, snapshot.version, snapshot);
		const fragment = graphTemplateFragment(entry.template);
		fragments.set(reference, fragment);
		if (!fragments.has(snapshot.id)) fragments.set(snapshot.id, fragment);
	}
	return fragments;
}

function readFrozenTemplate(reference: string, id: string, version: string | undefined, frozen: GraphTemplateSnapshot): CatalogTemplate {
	if (graphTemplateHash(frozen.source) !== frozen.sha256 || frozen.version !== frozen.sha256.slice(0, 12) || frozen.id !== id || (version && version !== frozen.version))
		throw new GraphTemplateError(`Template snapshot ${reference} failed its content hash check.`);
	return readTemplate(frozen.source, "snapshot", id);
}

/** Preserve code, including # and commas, as literal YAML instead of re-emitting an unsafe plain scalar. */
function templateYaml(value: unknown): string {
	const doc = new Document(value, { aliasDuplicateObjects: false });
	visit(doc, { Pair(_, pair) {
		if (isScalar(pair.key) && ["code", "command", "initial_prompt"].includes(String(pair.key.value)) && isScalar(pair.value) && typeof pair.value.value === "string")
			pair.value.type = Scalar.BLOCK_LITERAL;
	} });
	return doc.toString();
}

function readTemplate(source: string, scope: CatalogTemplate["source"], expectedId: string): CatalogTemplate {
	const doc = parseDocument(source, { uniqueKeys: true });
	let forbidden = false;
	let unsafeCode = false;
	visit(doc, { Pair(_, pair) {
		if (isScalar(pair.key) && ["code", "source", "command", "initial_prompt"].includes(String(pair.key.value)) && isScalar(pair.value) && typeof pair.value.value === "string" &&
			(pair.value.type === Scalar.PLAIN || pair.value.type === Scalar.BLOCK_FOLDED)) unsafeCode = true;
	}, Node(_, node) { if (isAlias(node) || (node as { anchor?: string; tag?: string }).anchor || (node as { tag?: string }).tag) forbidden = true; } });
	if (doc.errors.length || doc.warnings.length || forbidden) throw new GraphTemplateError(`Template ${expectedId}: invalid YAML (no anchors, aliases or tags). ${doc.errors[0]?.message ?? ""}`);
	if (unsafeCode) throw new GraphTemplateError(`Template ${expectedId}: code, source, command and initial_prompt must use | blocks or quoted strings, as in Graph source.`);
	const parsed = TemplateSchema.safeParse(doc.toJS());
	if (!parsed.success) throw new GraphTemplateError(`Template ${expectedId}: ${parsed.error.message}`);
	const template = parsed.data;
	if (template.id !== expectedId) throw new GraphTemplateError(`Template file ${expectedId}.yaml declares id ${template.id}.`);
	validateFragment(template);
	const sha256 = graphTemplateHash(source);
	return { template, source: scope, snapshot: { id: template.id, version: sha256.slice(0, 12), sha256, source } };
}

/** Check fragments through the same source parser; synthetic surrounding nodes stand for declared external slots. */
function validateFragment(template: GraphTemplate) {
	if (Object.hasOwn(template.params, "n")) throw new GraphTemplateError("n is supplied by the platform; do not declare it as a param.");
	if (![template.variables, template.nodes, template.edges].some(part => Object.keys(part).length)) return;
	for (const node of Object.values(template.nodes)) if (node && typeof node === "object" && ["StartNode", "EndNode"].includes(String((node as { kind?: unknown }).kind)))
		throw new GraphTemplateError(`Template ${template.id} cannot contain StartNode or EndNode.`);
	const externalParams = externalParamsOf(template);
	const stubId = slotIdGenerator(template);
	const params = sampleParams(template, externalParams, stubId);
	const { text, retainedNodeIds } = syntheticSource(template, params, externalParams, stubId);
	const result = parseGraphSource(text, { templates: new Map([[template.id, graphTemplateFragment(template)]]), retainedNodeIds });
	if (!result.ok) throw new GraphTemplateError(`Template ${template.id}: ${result.diagnostics.map(d => d.message).join("; ")}`, result.diagnostics);
}

/** Params an edge uses as an endpoint outside the template's nodes; an edge or endpoint that fits neither is an error. */
function externalParamsOf(template: GraphTemplate): Set<string> {
	const externalParams = new Set<string>();
	for (const key of Object.keys(template.edges)) {
		const edge = /^(\S+) > (\S+)$/.exec(key);
		if (!edge) throw new GraphTemplateError(`Template ${template.id}: edge ${key} must be written from_node > to_node.`);
		for (const endpoint of edge.slice(1)) {
			if (Object.hasOwn(template.nodes, endpoint)) continue;
			const slot = /^<%_([A-Za-z][A-Za-z0-9_]*?)_%>$/.exec(endpoint);
			if (!slot || !Object.hasOwn(template.params, slot[1]!))
				throw new GraphTemplateError(`Template ${template.id}: edge endpoint ${endpoint} is not defined in its nodes or a declared external-node param.`);
			externalParams.add(slot[1]!);
		}
	}
	return externalParams;
}

/** Fresh node IDs for the external slots, never equal to text already in the template. */
function slotIdGenerator(template: GraphTemplate): () => string {
	const written = JSON.stringify([template.nodes, template.edges]);
	let suffix = 0;
	return () => { let id: string; do { id = `catalogslot_${++suffix}`; } while (written.includes(id)); return id; };
}

/** A value for each param: a slot ID for an external node, 1 for a number variable's initial, else "sample". */
function sampleParams(template: GraphTemplate, externalParams: ReadonlySet<string>, stubId: () => string): Record<string, string | number> {
	const params: Record<string, string | number> = Object.fromEntries(Object.keys(template.params).map(key => [key, externalParams.has(key) ? stubId() : "sample"]));
	for (const decl of Object.values(template.variables)) {
		if (decl && typeof decl === "object" && (decl as { type?: unknown }).type === "number") {
			const match = /^<%_([A-Za-z][A-Za-z0-9_]*)_%>$/.exec(String((decl as { initial?: unknown }).initial));
			if (match && Object.hasOwn(params, match[1]!)) params[match[1]!] = 1;
		}
	}
	return params;
}

/** A Graph source that uses the template once with these params, with OutputNodes standing in for the external slots. */
function syntheticSource(
	template: GraphTemplate,
	params: Record<string, string | number>,
	externalParams: ReadonlySet<string>,
	stubId: () => string,
): { text: string; retainedNodeIds: Set<string> } {
	const syntheticNodes: Record<string, { kind: string; format: string }> = Object.fromEntries([...externalParams].map(key => [String(params[key]), { kind: "OutputNode", format: "plain_text" }]));
	if (!Object.keys(syntheticNodes).length && !Object.keys(template.nodes).length) syntheticNodes[stubId()] = { kind: "OutputNode", format: "plain_text" };
	// A sample prefix/index need not obey the final node naming rule; the real use is checked with its actual values.
	const retainedNodeIds = new Set(Object.keys(template.nodes).filter(key => key.includes("<%_")).map(key => key.replace(/<%_([A-Za-z][A-Za-z0-9_]*?)_%>/g,
		(whole, name: string) => name === "n" ? "1" : Object.hasOwn(params, name) ? String(params[name]) : whole)));
	const text = stringify({ name: "Validate template", execution_profile: { rerun: "safe", recovery: "restart", reason: "Validate a fragment, not run it." },
		templates: { fragment: { from: template.id } }, uses: { fragment: [params] }, nodes: syntheticNodes, edges: {} });
	return { text, retainedNodeIds };
}

/** Resolve and pin only from scalars, preserving Captain's text and line coordinates. Snapshots never enter the model-facing source. */
export async function resolveGraphTemplateReferences(text: string, catalog: ReturnType<typeof createGraphTemplateCatalog>, frozen: Readonly<Record<string, GraphTemplateSnapshot>> = {}) {
	const doc = parseDocument(text, { uniqueKeys: true });
	const templates = new Map<string, string>();
	const snapshots: Record<string, GraphTemplateSnapshot> = {};
	const replacements: { start: number; end: number; text: string }[] = [];
	const diagnostics: GraphSourceDiagnostic[] = [];
	if (doc.errors.length || !isMap(doc.contents)) return { text, templates, snapshots, diagnostics };
	const entries = doc.contents.get("templates", true);
	if (!isMap(entries)) return { text, templates, snapshots, diagnostics };
	const lines = new LineCounter(); lines.addNewLine(0);
	for (let i = 0; i < text.length; i++) if (text[i] === "\n") lines.addNewLine(i + 1);
	for (const pair of entries.items) {
		if (!isMap(pair.value)) continue;
		const ref = pair.value.get("from", true);
		if (!isScalar(ref) || typeof ref.value !== "string") continue;
		try {
			const entry = await catalog.get(ref.value, frozen);
			if (!Object.keys(entry.template.nodes).length && !Object.keys(entry.template.edges).length && !Object.keys(entry.template.variables).length)
				throw new GraphTemplateError(`Template ${entry.template.id} is guidance only; read its guide and write the needed Graph instead of instantiating it.`);
			const pinned = `${entry.snapshot.id}@${entry.snapshot.version}`;
			templates.set(ref.value, graphTemplateFragment(entry.template));
			templates.set(pinned, graphTemplateFragment(entry.template));
			snapshots[pinned] = entry.snapshot;
			if (ref.range) replacements.push({ start: ref.range[0], end: ref.range[1], text: pinned });
		} catch (error) {
			const alias = String(pair.key);
			const uses = doc.contents.get("uses", true);
			const copies = isMap(uses) ? uses.get(alias, true) : undefined;
			const locations = isSeq(copies) && copies.items.length > 0
				? copies.items.map((item, index) => ({ range: (item as { range?: [number, number, number] } | null)?.range, instance: index + 1 }))
				: [{ range: ref.range, instance: undefined }];
			for (const location of locations) {
				const position = lines.linePos(location.range?.[0] ?? ref.range?.[0] ?? 0);
				diagnostics.push({ code: "graph_source_template", message: error instanceof Error ? error.message : String(error), line: position.line, column: position.col, template: alias, ...(location.instance ? { instance: location.instance } : {}) });
			}
		}
	}
	let pinnedText = text;
	for (const edit of replacements.sort((a, b) => b.start - a.start)) pinnedText = pinnedText.slice(0, edit.start) + edit.text + pinnedText.slice(edit.end);
	return { text: pinnedText, templates, snapshots, diagnostics };
}

function isMissing(error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
