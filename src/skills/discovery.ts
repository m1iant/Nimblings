import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

import { sortedJson } from "../core";
import { parseSkillMarkdown } from "./frontmatter";
import type {
	DiscoverSkillsInput,
	SkillCatalog,
	SkillDiagnostic,
	SkillDefinition,
	SkillResourceInventory,
} from "./types";

export async function discoverSkills(
	input: DiscoverSkillsInput,
): Promise<SkillCatalog> {
	const roots = [...input.roots].sort(
		(left, right) =>
			left.precedence - right.precedence ||
			left.root_id.localeCompare(right.root_id),
	);
	const diagnostics: SkillDiagnostic[] = [];
	const manifests: SkillDefinition[] = [];

	for (const root of roots) {
		const entries = await readdir(root.absolute_path, {
			withFileTypes: true,
		}).catch((error: unknown) => {
			// Nimblings defaults need no setup: an absent folder is an empty catalog.
			if (
				(root.source === "nimblings_project_local" ||
					root.source === "nimblings_project" ||
					root.source === "nimblings_global") &&
				error &&
				typeof error === "object" &&
				"code" in error &&
				error.code === "ENOENT"
			)
				return [];
			diagnostics.push({
				code: "skill_root_unreadable",
				message: `Skill root could not be read: ${root.absolute_path}`,
				path: root.absolute_path,
			});
			return [];
		});
		entries.sort((left, right) => left.name.localeCompare(right.name));
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const skillDir = join(root.absolute_path, entry.name);
			const skillMdPath = join(skillDir, "SKILL.md");
			const text = await readFile(skillMdPath, "utf8").catch(() => undefined);
			if (text === undefined) continue;
			const parsed = parseSkillMarkdown({
				path: skillMdPath,
				text,
				skillDirName: entry.name,
			});
			if (!parsed.ok) {
				diagnostics.push(...parsed.diagnostics);
				continue;
			}
			manifests.push({
				skill_id: `${root.root_id}:${parsed.frontmatter.name}`,
				name: parsed.frontmatter.name,
				root_id: root.root_id,
				skill_dir: skillDir,
				skill_md_path: skillMdPath,
				frontmatter: parsed.frontmatter,
				body_preview: {
					char_count: parsed.body.length,
					first_heading: firstHeading(parsed.body),
				},
				body: parsed.body,
				content_hash: sha256(text),
				frontmatter_hash: parsed.frontmatter_hash,
				resources: await inventoryResources(skillDir),
			});
		}
	}

	const activeByName: Record<string, SkillDefinition> = {};
	for (const manifest of manifests) {
		if (!activeByName[manifest.name]) {
			activeByName[manifest.name] = manifest;
			continue;
		}
		diagnostics.push({
			code: "skill_duplicate_shadowed",
			message: `Skill ${manifest.name} from ${manifest.root_id} is shadowed by higher precedence root ${activeByName[manifest.name].root_id}.`,
			path: manifest.skill_md_path,
			skill_name: manifest.name,
		});
	}

	return {
		catalog_id: sha256(
			sortedJson({
				roots,
				skills: manifests.map((manifest) => ({
					name: manifest.name,
					root_id: manifest.root_id,
					content_hash: manifest.content_hash,
				})),
			}),
		),
		built_at: input.now?.() ?? new Date(0).toISOString(),
		roots,
		active_by_name: activeByName,
		all_manifests: manifests,
		diagnostics,
	};
}

function firstHeading(body: string): string | undefined {
	return body
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.startsWith("# "))
		?.replace(/^#\s+/, "");
}

async function inventoryResources(skillDir: string): Promise<SkillResourceInventory> {
	const entries = [];
	for (const item of [
		{ kind: "script" as const, dir: "scripts" },
		{ kind: "reference" as const, dir: "references" },
		{ kind: "asset" as const, dir: "assets" },
	]) {
		for (const path of await childFiles(join(skillDir, item.dir))) {
			entries.push({
				kind: item.kind,
				relative_path: toPosix(relative(skillDir, path)),
				size_bytes: (await stat(path)).size,
			});
		}
	}
	const openaiMetadata = join(skillDir, "agents", "openai.yaml");
	const openaiStat = await stat(openaiMetadata).catch(() => undefined);
	if (openaiStat?.isFile()) {
		entries.push({
			kind: "agent_metadata" as const,
			relative_path: "agents/openai.yaml",
			size_bytes: openaiStat.size,
		});
	}
	return {
		has_scripts: entries.some((entry) => entry.kind === "script"),
		has_references: entries.some((entry) => entry.kind === "reference"),
		has_assets: entries.some((entry) => entry.kind === "asset"),
		has_openai_agent_metadata: openaiStat?.isFile() === true,
		entries: entries.sort((left, right) =>
			left.relative_path.localeCompare(right.relative_path),
		),
	};
}

async function childFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const files: string[] = [];
	for (const entry of entries.sort((left, right) =>
		left.name.localeCompare(right.name),
	)) {
		if (entry.isFile()) files.push(join(dir, entry.name));
	}
	return files;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function toPosix(path: string): string {
	return path.split("\\").join("/");
}
