import type { JsonValue } from "../core";

export type SkillRoot = {
	root_id: string;
	source:
		| "project_config"
		| "nimblings_project_local"
		| "nimblings_project"
		| "nimblings_global"
		| "codex_compatible_local"
		| "fixture";
	absolute_path: string;
	precedence: number;
	phase: "phase1" | "phase2";
	project_relative_path?: string;
};

export type SkillFrontmatter = {
	name: string;
	description: string;
	optional: Record<string, JsonValue>;
};

export type SkillResourceSummary = {
	kind: "script" | "reference" | "asset" | "agent_metadata";
	relative_path: string;
	size_bytes?: number;
};

export type SkillResourceInventory = {
	has_scripts: boolean;
	has_references: boolean;
	has_assets: boolean;
	has_openai_agent_metadata: boolean;
	entries: SkillResourceSummary[];
};

export type SkillDiagnostic = {
	code: string;
	message: string;
	path?: string;
	skill_name?: string;
};

export type SkillDefinition = {
	skill_id: string;
	name: string;
	root_id: string;
	skill_dir: string;
	skill_md_path: string;
	frontmatter: SkillFrontmatter;
	body_preview: {
		char_count: number;
		first_heading?: string;
	};
	body: string;
	content_hash: string;
	frontmatter_hash: string;
	resources: SkillResourceInventory;
};

export type SkillCatalog = {
	catalog_id: string;
	built_at: string;
	roots: SkillRoot[];
	active_by_name: Record<string, SkillDefinition>;
	all_manifests: SkillDefinition[];
	diagnostics: SkillDiagnostic[];
};

export type SkillCatalogSnapshotSource = {
	project_root: string;
	config_path: string;
	found: boolean;
};

export type SkillCatalogSnapshotDiagnostic = {
	code: string;
	message: string;
	path?: string;
	skill_name?: string;
	teammate_id?: string;
	source: "config" | "skills";
};

export type SkillCatalogSnapshotRoot = SkillRoot;

export type SkillCatalogSnapshotManifest = {
	name: string;
	root_id: string;
	root_source: SkillRoot["source"];
	precedence: number;
	skill_id: string;
	skill_dir: string;
	skill_md_path: string;
	description: string;
	content_hash: string;
	frontmatter_hash: string;
	body_preview: SkillDefinition["body_preview"];
	resources: SkillResourceInventory;
	active: boolean;
};

export type SkillCatalogSnapshot = {
	kind: "skill.catalog_snapshot";
	catalog_id: string;
	built_at: string;
	source?: SkillCatalogSnapshotSource;
	roots: SkillCatalogSnapshotRoot[];
	active_skill_count: number;
	manifest_count: number;
	diagnostics_count: number;
	active_skills: SkillCatalogSnapshotManifest[];
	all_manifests: SkillCatalogSnapshotManifest[];
	diagnostics: SkillCatalogSnapshotDiagnostic[];
};

export type DiscoverSkillsInput = {
	roots: SkillRoot[];
	now?: () => string;
};

export type SkillLoadResult =
	| {
			ok: true;
			manifest: SkillDefinition;
			instructions: string;
	  }
	| { ok: false; diagnostic: SkillDiagnostic };

export type ReadSkillResourceInput = {
	catalog: SkillCatalog;
	name: string;
	relative_path: string;
	expected_content_hash?: string;
};

export type ReadableSkillResourceKind = "reference" | "asset";

export type SkillResourceContent =
	| {
			encoding: "utf8";
			text: string;
	  }
	| {
			encoding: "base64";
			bytes_base64: string;
	  };

export type SkillResourceRead = {
	name: string;
	kind: ReadableSkillResourceKind;
	relative_path: string;
	size_bytes: number;
	content_hash: string;
	mime: string;
	content: SkillResourceContent;
};

export type SkillResourceReadResult =
	| {
			ok: true;
			resource: SkillResourceRead;
	  }
	| {
			ok: false;
			diagnostic: SkillDiagnostic;
	  };
