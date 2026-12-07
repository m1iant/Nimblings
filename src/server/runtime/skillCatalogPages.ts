import {
	type ReadModelHint,
	type RuntimeRef,
	uniqueReadModelHints,
	uniqueRuntimeRefs,
} from "../../core";
import type {
	SkillCatalogSnapshot,
	SkillCatalogSnapshotDiagnostic,
	SkillCatalogSnapshotManifest,
	SkillCatalogSnapshotRoot,
	SkillResourceSummary,
} from "../../skills";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	SkillCatalogDiagnosticsSummaryDTO,
	SkillCatalogEntryDTO,
	SkillCatalogEntryPageDTO,
	SkillCatalogEntryPageRouteParams,
	SkillCatalogPageDTO,
	SkillCatalogPageReadDTO,
	SkillCatalogPageRouteParams,
	SkillCatalogPageRouteResponse,
	SkillCatalogResourceHintsDTO,
	SkillCatalogResourceMetadataDTO,
	SkillCatalogResourcePageDTO,
	SkillCatalogResourcePageRouteParams,
	SkillCatalogRootDTO,
	SkillCatalogSnapshotDTO,
} from "./skillCatalogContracts";

const SKILL_CATALOG_DIAGNOSTIC_CODE_LIMIT = 5;

export type CurrentSkillCatalogSource = {
	readCurrentSkillCatalogSnapshot(): SkillCatalogSnapshot;
};

export async function readSkillCatalogPage(
	context: AppServerContext,
): Promise<SkillCatalogPageReadDTO> {
	const snapshot = currentSkillCatalogSnapshot(context);
	if (!snapshot) return emptySkillCatalogPage(context);
	return skillCatalogPageDTO(context, snapshot);
}

export async function readSkillCatalogEntryPage(
	context: AppServerContext,
	input: { catalogId: string; skillId: string },
): Promise<SkillCatalogEntryPageDTO | null> {
	const snapshot = currentSkillCatalogSnapshot(context);
	if (!snapshot || snapshot.catalog_id !== input.catalogId) return null;
	const entry = snapshot.all_manifests.find(
		(manifest) => manifest.skill_id === input.skillId,
	);
	return entry ? skillCatalogEntryPageDTO(context, snapshot, entry) : null;
}

export async function readSkillCatalogResourcePage(
	context: AppServerContext,
	input: { catalogId: string; skillId: string; relativePath: string },
): Promise<SkillCatalogResourcePageDTO | null> {
	const snapshot = currentSkillCatalogSnapshot(context);
	if (!snapshot || snapshot.catalog_id !== input.catalogId) return null;
	const entry = snapshot.all_manifests.find(
		(manifest) => manifest.skill_id === input.skillId,
	);
	if (!entry) return null;

	const resource = findSkillCatalogResource(
		context,
		snapshot.catalog_id,
		entry,
		input.relativePath,
	);
	return resource
		? skillCatalogResourcePageDTO(context, snapshot, entry, resource)
		: null;
}

function currentSkillCatalogSnapshot(
	context: AppServerContext,
): SkillCatalogSnapshot | null {
	const source = context as AppServerContext &
		Partial<CurrentSkillCatalogSource>;
	return typeof source.readCurrentSkillCatalogSnapshot === "function"
		? source.readCurrentSkillCatalogSnapshot()
		: null;
}

export async function getSkillCatalogPageRoute(
	context: AppServerContext,
	params: SkillCatalogPageRouteParams,
): Promise<SkillCatalogPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}

	const body = await readSkillCatalogPage(context);
	return { http_status: 200, body };
}

export async function getSkillCatalogEntryPageRoute(
	context: AppServerContext,
	params: SkillCatalogEntryPageRouteParams,
): Promise<SkillCatalogPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				catalog_id: params.catalogId,
				skill_id: params.skillId,
			},
		};
	}

	const body = await readSkillCatalogEntryPage(context, {
		catalogId: params.catalogId,
		skillId: params.skillId,
	});
	if (!body) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				catalog_id: params.catalogId,
				skill_id: params.skillId,
			},
		};
	}
	return { http_status: 200, body };
}

export async function getSkillCatalogResourcePageRoute(
	context: AppServerContext,
	params: SkillCatalogResourcePageRouteParams,
): Promise<SkillCatalogPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				catalog_id: params.catalogId,
				skill_id: params.skillId,
				relative_path: params.relativePath,
			},
		};
	}

	const body = await readSkillCatalogResourcePage(context, {
		catalogId: params.catalogId,
		skillId: params.skillId,
		relativePath: params.relativePath,
	});
	if (!body) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				catalog_id: params.catalogId,
				skill_id: params.skillId,
				relative_path: params.relativePath,
			},
		};
	}
	return { http_status: 200, body };
}

function emptySkillCatalogPage(context: AppServerContext): SkillCatalogPageDTO {
	return {
		status: "ok",
		kind: "skill_catalog",
		session_id: context.sessionId,
		catalog_status: "empty",
		title: "Skill catalog",
		target_ref: sessionRef(context),
		read_model_hints: [skillCatalogPageHint(context)],
		related_refs: [],
		entries: [],
	};
}

function skillCatalogResourcePageDTO(
	context: AppServerContext,
	snapshot: SkillCatalogSnapshot,
	row: SkillCatalogSnapshotManifest,
	resource: SkillCatalogResourceMetadataDTO,
): SkillCatalogResourcePageDTO {
	const entry = skillCatalogEntryDTO(context, snapshot.catalog_id, row);
	return {
		status: "ok",
		kind: "skill_catalog_resource",
		session_id: context.sessionId,
		catalog_id: snapshot.catalog_id,
		skill_id: row.skill_id,
		skill_name: row.name,
		title: `${row.name}: ${resource.relative_path}`,
		target_ref: skillCatalogResourceRef(
			context,
			snapshot.catalog_id,
			row.skill_id,
			resource.relative_path,
		),
		read_model_hints: uniqueReadModelHints([
			skillCatalogResourceHint(
				context,
				snapshot.catalog_id,
				row.skill_id,
				resource.relative_path,
			),
			...entry.read_model_hints,
		]),
		related_refs: uniqueRuntimeRefs([
			skillCatalogRef(context, snapshot.catalog_id),
			entry.target_ref,
		]),
		entry,
		resource,
		updated_at: snapshot.built_at,
	};
}

function skillCatalogEntryPageDTO(
	context: AppServerContext,
	snapshot: SkillCatalogSnapshot,
	row: SkillCatalogSnapshotManifest,
): SkillCatalogEntryPageDTO {
	const entry = skillCatalogEntryDTO(context, snapshot.catalog_id, row);
	return {
		status: "ok",
		kind: "skill_catalog_entry",
		session_id: context.sessionId,
		catalog_id: snapshot.catalog_id,
		skill_name: row.name,
		title: row.name,
		target_ref: entry.target_ref,
		read_model_hints: uniqueReadModelHints([
			...entry.read_model_hints,
			...entry.resources.flatMap((resource) => resource.read_model_hints),
		]),
		related_refs: uniqueRuntimeRefs([
			skillCatalogRef(context, snapshot.catalog_id),
			...entry.resources.map((resource) => resource.target_ref),
		]),
		entry,
		updated_at: snapshot.built_at,
	};
}

function skillCatalogPageDTO(
	context: AppServerContext,
	snapshot: SkillCatalogSnapshot,
): SkillCatalogPageDTO {
	const snapshotDTO = skillCatalogSnapshotDTO(context, snapshot);
	const entries = snapshot.active_skills.map((row) =>
		skillCatalogEntryDTO(context, snapshot.catalog_id, row),
	);
	const targetRef = skillCatalogRef(context, snapshot.catalog_id);
	const relatedRefs = uniqueRuntimeRefs(
		entries.map((entry) => entry.target_ref),
	);

	return {
		status: "ok",
		kind: "skill_catalog",
		session_id: context.sessionId,
		catalog_status: "active",
		title: "Skill catalog",
		catalog_id: snapshot.catalog_id,
		target_ref: targetRef,
		read_model_hints: uniqueReadModelHints([
			skillCatalogPageHint(context, snapshot.catalog_id),
			...snapshotDTO.read_model_hints,
			...entries.flatMap((entry) => entry.read_model_hints),
		]),
		related_refs: relatedRefs,
		active_snapshot: snapshotDTO,
		entries,
		updated_at: snapshot.built_at,
	};
}

function skillCatalogSnapshotDTO(
	context: AppServerContext,
	row: SkillCatalogSnapshot,
): SkillCatalogSnapshotDTO {
	return {
		catalog_id: row.catalog_id,
		generated_at: row.built_at,
		roots: row.roots.map(skillCatalogRootDTO),
		diagnostics: skillCatalogDiagnosticsSummaryDTO(row.diagnostics),
		active_count: row.active_skill_count,
		manifest_count: row.manifest_count,
		active: true,
		target_ref: skillCatalogRef(context, row.catalog_id),
		read_model_hints: [skillCatalogPageHint(context, row.catalog_id)],
	};
}

function skillCatalogRootDTO(
	value: SkillCatalogSnapshotRoot,
): SkillCatalogRootDTO {
	return {
		root_id: value.root_id,
		source: value.source,
		precedence: value.precedence,
		phase: value.phase,
		project_relative_path: value.project_relative_path,
		has_absolute_path: value.absolute_path.length > 0,
	};
}

function findSkillCatalogResource(
	context: AppServerContext,
	catalogId: string,
	row: SkillCatalogSnapshotManifest,
	relativePath: string,
): SkillCatalogResourceMetadataDTO | null {
	return (
		skillCatalogResourceMetadataListDTO(context, catalogId, row).find(
			(resource) => resource.relative_path === relativePath,
		) ?? null
	);
}

function skillCatalogResourceMetadataListDTO(
	context: AppServerContext,
	catalogId: string,
	row: SkillCatalogSnapshotManifest,
): SkillCatalogResourceMetadataDTO[] {
	return row.resources.entries.map((resource) =>
		skillCatalogResourceMetadataDTO(context, catalogId, row.skill_id, resource),
	);
}

function skillCatalogResourceMetadataDTO(
	context: AppServerContext,
	catalogId: string,
	skillId: string,
	value: SkillResourceSummary,
): SkillCatalogResourceMetadataDTO {
	const metadata: SkillCatalogResourceMetadataDTO = {
		kind: value.kind,
		relative_path: value.relative_path,
		target_ref: skillCatalogResourceRef(
			context,
			catalogId,
			skillId,
			value.relative_path,
		),
		read_model_hints: [
			skillCatalogResourceHint(
				context,
				catalogId,
				skillId,
				value.relative_path,
			),
		],
	};
	if (value.size_bytes !== undefined) metadata.size_bytes = value.size_bytes;
	return metadata;
}

function skillCatalogResourceHintsDTO(
	row: SkillCatalogSnapshotManifest,
): SkillCatalogResourceHintsDTO {
	return {
		has_scripts: row.resources.has_scripts,
		has_references: row.resources.has_references,
		has_assets: row.resources.has_assets,
		has_openai_agent_metadata: row.resources.has_openai_agent_metadata,
		resource_count: row.resources.entries.length,
	};
}

function skillCatalogDiagnosticsSummaryDTO(
	value: readonly SkillCatalogSnapshotDiagnostic[],
): SkillCatalogDiagnosticsSummaryDTO | undefined {
	if (value.length === 0) return undefined;
	const codes: string[] = [];
	const seenCodes = new Set<string>();
	let config = 0;
	let skills = 0;
	const unknown = 0;
	let hasMessages = false;
	let hasPaths = false;
	let hasSkillNames = false;
	let hasTeammateIds = false;

	for (const item of value) {
		if (
			item.code.length > 0 &&
			!seenCodes.has(item.code) &&
			codes.length < SKILL_CATALOG_DIAGNOSTIC_CODE_LIMIT
		) {
			seenCodes.add(item.code);
			codes.push(item.code);
		}
		if (item.source === "config") config += 1;
		else skills += 1;
		hasMessages ||= item.message.length > 0;
		hasPaths ||= Boolean(item.path);
		hasSkillNames ||= Boolean(item.skill_name);
		hasTeammateIds ||= Boolean(item.teammate_id);
	}

	return {
		count: value.length,
		codes,
		codes_truncated: uniqueCodeCount(value) > codes.length,
		code_limit: SKILL_CATALOG_DIAGNOSTIC_CODE_LIMIT,
		sources: { config, skills, unknown },
		has_messages: hasMessages,
		has_paths: hasPaths,
		has_skill_names: hasSkillNames,
		has_teammate_ids: hasTeammateIds,
	};
}

function uniqueCodeCount(
	value: readonly SkillCatalogSnapshotDiagnostic[],
): number {
	const codes = new Set<string>();
	for (const item of value) {
		if (item.code.length > 0) codes.add(item.code);
	}
	return codes.size;
}

function skillCatalogEntryDTO(
	context: AppServerContext,
	catalogId: string,
	row: SkillCatalogSnapshotManifest,
): SkillCatalogEntryDTO {
	const resources = skillCatalogResourceMetadataListDTO(
		context,
		catalogId,
		row,
	);
	return {
		catalog_id: catalogId,
		skill_id: row.skill_id,
		skill_name: row.name,
		root_id: row.root_id,
		root_source: row.root_source,
		precedence: row.precedence,
		description: row.description,
		content_hash: row.content_hash,
		frontmatter_hash: row.frontmatter_hash,
		resource_hints: skillCatalogResourceHintsDTO(row),
		resources,
		active: row.active,
		target_ref: skillCatalogEntryRef(context, catalogId, row.skill_id),
		read_model_hints: [skillCatalogEntryHint(context, catalogId, row.skill_id)],
	};
}

function skillCatalogPageHint(
	context: AppServerContext,
	catalogId?: string,
): ReadModelHint {
	return {
		kind: "skill_catalog_page",
		session_id: context.sessionId,
		catalog_id: catalogId,
	};
}

function skillCatalogEntryHint(
	context: AppServerContext,
	catalogId: string,
	skillId: string,
): ReadModelHint {
	return {
		kind: "skill_catalog_entry",
		session_id: context.sessionId,
		catalog_id: catalogId,
		skill_id: skillId,
	};
}

function skillCatalogResourceHint(
	context: AppServerContext,
	catalogId: string,
	skillId: string,
	relativePath: string,
): ReadModelHint {
	return {
		kind: "skill_catalog_resource",
		session_id: context.sessionId,
		catalog_id: catalogId,
		skill_id: skillId,
		relative_path: relativePath,
	};
}

function sessionRef(context: AppServerContext): RuntimeRef {
	return {
		kind: "session",
		session_id: context.sessionId,
	};
}

function skillCatalogRef(
	context: AppServerContext,
	catalogId: string,
): RuntimeRef {
	return {
		kind: "skill_catalog",
		session_id: context.sessionId,
		catalog_id: catalogId,
	};
}

function skillCatalogEntryRef(
	context: AppServerContext,
	catalogId: string,
	skillId: string,
): RuntimeRef {
	return {
		kind: "skill_catalog_entry",
		session_id: context.sessionId,
		catalog_id: catalogId,
		skill_id: skillId,
	};
}

function skillCatalogResourceRef(
	context: AppServerContext,
	catalogId: string,
	skillId: string,
	relativePath: string,
): RuntimeRef {
	return {
		kind: "skill_catalog_resource",
		session_id: context.sessionId,
		catalog_id: catalogId,
		skill_id: skillId,
		relative_path: relativePath,
	};
}
