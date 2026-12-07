import type {
	CommandResultDTO,
	ReadModelHint,
	RuntimeRef,
} from "../../core";
import type {
	CommandRouteResponse,
	ReadRouteResponse,
} from "../http/routeSharedContracts";

export type SkillCatalogTargetRefDTO = RuntimeRef;
export type SkillCatalogReadModelHintDTO = ReadModelHint;

export type SkillCatalogDiagnosticsSummaryDTO = {
	count: number;
	codes: string[];
	codes_truncated: boolean;
	code_limit: number;
	sources: {
		config: number;
		skills: number;
		unknown: number;
	};
	has_messages: boolean;
	has_paths: boolean;
	has_skill_names: boolean;
	has_teammate_ids: boolean;
};

export type SkillCatalogSnapshotDTO = {
	catalog_id: string;
	generated_at: string;
	roots: SkillCatalogRootDTO[];
	diagnostics?: SkillCatalogDiagnosticsSummaryDTO;
	active_count: number;
	manifest_count: number;
	active: boolean;
	target_ref: SkillCatalogTargetRefDTO;
	read_model_hints: SkillCatalogReadModelHintDTO[];
};

export type SkillCatalogEntryDTO = {
	catalog_id: string;
	skill_id: string;
	skill_name: string;
	root_id: string;
	root_source: string;
	precedence: number;
	description: string;
	content_hash: string;
	frontmatter_hash: string;
	resource_hints: SkillCatalogResourceHintsDTO;
	resources: SkillCatalogResourceMetadataDTO[];
	active: boolean;
	target_ref: SkillCatalogTargetRefDTO;
	read_model_hints: SkillCatalogReadModelHintDTO[];
};

export type SkillCatalogRootDTO = {
	root_id: string;
	source: string;
	precedence: number;
	phase: string;
	project_relative_path?: string;
	has_absolute_path: boolean;
};

export type SkillCatalogResourceHintsDTO = {
	has_scripts: boolean;
	has_references: boolean;
	has_assets: boolean;
	has_openai_agent_metadata: boolean;
	resource_count: number;
};

export type SkillCatalogResourceMetadataDTO = {
	kind: "script" | "reference" | "asset" | "agent_metadata";
	relative_path: string;
	size_bytes?: number;
	content_hash?: string;
	target_ref: SkillCatalogTargetRefDTO;
	read_model_hints: SkillCatalogReadModelHintDTO[];
};

export type SkillCatalogPageDTO = {
	status: "ok";
	kind: "skill_catalog";
	session_id: string;
	catalog_status: "active" | "empty";
	title: string;
	catalog_id?: string;
	target_ref: SkillCatalogTargetRefDTO;
	read_model_hints: SkillCatalogReadModelHintDTO[];
	related_refs: SkillCatalogTargetRefDTO[];
	active_snapshot?: SkillCatalogSnapshotDTO;
	entries: SkillCatalogEntryDTO[];
	updated_at?: string;
};

export type SkillCatalogEntryPageDTO = {
	status: "ok";
	kind: "skill_catalog_entry";
	session_id: string;
	catalog_id: string;
	skill_name: string;
	title: string;
	target_ref: SkillCatalogTargetRefDTO;
	read_model_hints: SkillCatalogReadModelHintDTO[];
	related_refs: SkillCatalogTargetRefDTO[];
	entry: SkillCatalogEntryDTO;
	updated_at: string;
};

export type SkillCatalogResourcePageDTO = {
	status: "ok";
	kind: "skill_catalog_resource";
	session_id: string;
	catalog_id: string;
	skill_id: string;
	skill_name: string;
	title: string;
	target_ref: SkillCatalogTargetRefDTO;
	read_model_hints: SkillCatalogReadModelHintDTO[];
	related_refs: SkillCatalogTargetRefDTO[];
	entry: SkillCatalogEntryDTO;
	resource: SkillCatalogResourceMetadataDTO;
	updated_at: string;
};

export type SkillCatalogPageReadDTO =
	| SkillCatalogPageDTO
	| SkillCatalogEntryPageDTO
	| SkillCatalogResourcePageDTO;

export type SkillCatalogPageRouteParams = {
	sessionId: string;
};

export type SkillCatalogEntryPageRouteParams = {
	sessionId: string;
	catalogId: string;
	skillId: string;
};

export type SkillCatalogResourcePageRouteParams = {
	sessionId: string;
	catalogId: string;
	skillId: string;
	relativePath: string;
};

export type SkillCatalogPageRouteReadDTO =
	| SkillCatalogPageReadDTO
	| {
			status: "not_found";
			session_id: string;
			catalog_id?: string;
			skill_id?: string;
			relative_path?: string;
	  };

export type SkillCatalogPageRouteResponse = ReadRouteResponse<
	SkillCatalogPageRouteReadDTO,
	200 | 404
>;

export type SkillCatalogRefreshRouteParams = {
	sessionId: string;
};

export type SkillCatalogRouteUnavailableDTO = {
	status: "unavailable";
	session_id: string;
	code: "skill_runtime_not_configured";
	message: string;
};

export type SkillCatalogRefreshInvalidRequestDTO = {
	status: "invalid_request";
	session_id: string;
	code: string;
	message: string;
};

export type SkillCatalogRefreshRouteReadDTO =
	| CommandResultDTO
	| SkillCatalogRefreshInvalidRequestDTO
	| SkillCatalogRouteUnavailableDTO
	| { status: "not_found"; session_id: string };

export type SkillCatalogRefreshRouteResponse = CommandRouteResponse<
	SkillCatalogRefreshRouteReadDTO,
	200 | 400 | 404 | 503
>;
