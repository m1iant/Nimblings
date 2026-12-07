import type {
	SkillCatalog,
	SkillCatalogSnapshot,
	SkillCatalogSnapshotDiagnostic,
	SkillCatalogSnapshotManifest,
	SkillCatalogSnapshotSource,
	SkillDiagnostic,
	SkillDefinition,
	SkillRoot,
} from "./types";

export type ConfigSkillCatalogSnapshotDiagnostic = {
	code: string;
	message: string;
	path?: string;
	teammate_id?: string;
};

export function buildSkillCatalogSnapshot(input: {
	catalog: SkillCatalog;
	source?: SkillCatalogSnapshotSource;
	configDiagnostics?: readonly ConfigSkillCatalogSnapshotDiagnostic[];
}): SkillCatalogSnapshot {
	const activeSkillIds = new Set(
		Object.values(input.catalog.active_by_name).map(
			(manifest) => manifest.skill_id,
		),
	);
	const diagnostics = [
		...(input.configDiagnostics ?? []).map(configDiagnosticSnapshot),
		...input.catalog.diagnostics.map(skillDiagnosticSnapshot),
	];
	const allManifests = input.catalog.all_manifests.map((manifest) =>
		manifestSnapshot({
			manifest,
			roots: input.catalog.roots,
			active: activeSkillIds.has(manifest.skill_id),
		}),
	);
	const activeSkills = allManifests
		.filter((manifest) => manifest.active)
		.sort((left, right) => left.name.localeCompare(right.name));
	return {
		kind: "skill.catalog_snapshot",
		catalog_id: input.catalog.catalog_id,
		built_at: input.catalog.built_at,
		source: input.source,
		roots: input.catalog.roots.map((root) => ({ ...root })),
		active_skill_count: activeSkills.length,
		manifest_count: allManifests.length,
		diagnostics_count: diagnostics.length,
		active_skills: activeSkills,
		all_manifests: allManifests,
		diagnostics,
	};
}

function manifestSnapshot(input: {
	manifest: SkillDefinition;
	roots: readonly SkillRoot[];
	active: boolean;
}): SkillCatalogSnapshotManifest {
	const root = input.roots.find(
		(candidate) => candidate.root_id === input.manifest.root_id,
	);
	return {
		name: input.manifest.name,
		root_id: input.manifest.root_id,
		root_source: root?.source ?? "fixture",
		precedence: root?.precedence ?? 0,
		skill_id: input.manifest.skill_id,
		skill_dir: input.manifest.skill_dir,
		skill_md_path: input.manifest.skill_md_path,
		description: input.manifest.frontmatter.description,
		content_hash: input.manifest.content_hash,
		frontmatter_hash: input.manifest.frontmatter_hash,
		body_preview: { ...input.manifest.body_preview },
		resources: {
			...input.manifest.resources,
			entries: input.manifest.resources.entries.map((entry) => ({ ...entry })),
		},
		active: input.active,
	};
}

function configDiagnosticSnapshot(
	diagnostic: ConfigSkillCatalogSnapshotDiagnostic,
): SkillCatalogSnapshotDiagnostic {
	return {
		code: diagnostic.code,
		message: diagnostic.message,
		path: diagnostic.path,
		teammate_id: diagnostic.teammate_id,
		source: "config",
	};
}

function skillDiagnosticSnapshot(
	diagnostic: SkillDiagnostic,
): SkillCatalogSnapshotDiagnostic {
	return {
		code: diagnostic.code,
		message: diagnostic.message,
		path: diagnostic.path,
		skill_name: diagnostic.skill_name,
		source: "skills",
	};
}
