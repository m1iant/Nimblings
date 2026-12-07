import { type RuntimeRef, uniqueRuntimeRefs } from "../../core";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { pageRef, captainBreadcrumb } from "./elementLinks";
import { EPOCH_TIMESTAMP } from "./readTimestamps";
import type {
	ElementBreadcrumbDTO,
	ElementPageDTO,
	ElementTreeNodeDTO,
} from "./elementContracts";
import type {
	SkillCatalogEntryDTO,
	SkillCatalogEntryPageDTO,
	SkillCatalogPageDTO,
	SkillCatalogResourceMetadataDTO,
	SkillCatalogResourcePageDTO,
} from "../runtime/skillCatalogContracts";
import {
	readSkillCatalogEntryPage,
	readSkillCatalogPage,
	readSkillCatalogResourcePage,
} from "../runtime/skillCatalogPages";
import { ROOT_ELEMENT_ID } from "./elementIds";

const SKILL_CATALOG_ELEMENT_ID = "skill-catalog";
const SKILL_CATALOG_ENTRY_PREFIX = "skill-catalog-entry:";
const SKILL_CATALOG_RESOURCE_PREFIX = "skill-catalog-resource:";

export type SkillCatalogElementTarget =
	| { kind: "skill_catalog" }
	| { kind: "skill_catalog_entry"; catalogId: string; skillId: string }
	| {
			kind: "skill_catalog_resource";
			catalogId: string;
			skillId: string;
			relativePath: string;
	  };

export async function readSkillCatalogElementTreeNodes(
	context: AppServerContext,
): Promise<{ nodes: ElementTreeNodeDTO[]; updated_at?: string }> {
	const page = await readSkillCatalogPage(context);
	if (
		page.kind !== "skill_catalog" ||
		page.catalog_status !== "active" ||
		!page.catalog_id
	) {
		return { nodes: [] };
	}
	const node = skillCatalogTreeNode(context, page, page.catalog_id);
	return {
		nodes: [node],
		updated_at: page.updated_at,
	};
}

export function parseSkillCatalogElementId(
	elementId: string,
): SkillCatalogElementTarget | null {
	if (elementId === SKILL_CATALOG_ELEMENT_ID) return { kind: "skill_catalog" };
	if (elementId.startsWith(SKILL_CATALOG_RESOURCE_PREFIX)) {
		const parts = decodeElementParts(
			elementId.slice(SKILL_CATALOG_RESOURCE_PREFIX.length),
			3,
		);
		return parts
			? {
					kind: "skill_catalog_resource",
					catalogId: parts[0],
					skillId: parts[1],
					relativePath: parts[2],
				}
			: null;
	}
	if (elementId.startsWith(SKILL_CATALOG_ENTRY_PREFIX)) {
		const parts = decodeElementParts(
			elementId.slice(SKILL_CATALOG_ENTRY_PREFIX.length),
			2,
		);
		return parts
			? {
					kind: "skill_catalog_entry",
					catalogId: parts[0],
					skillId: parts[1],
				}
			: null;
	}
	return null;
}

export async function readSkillCatalogElementPage(
	context: AppServerContext,
	elementId: string,
	target: SkillCatalogElementTarget,
): Promise<ElementPageDTO | null> {
	if (target.kind === "skill_catalog") {
		const body = await readSkillCatalogPage(context);
		return skillCatalogElementPage(context, elementId, body);
	}

	if (target.kind === "skill_catalog_entry") {
		const body = await readSkillCatalogEntryPage(context, {
			catalogId: target.catalogId,
			skillId: target.skillId,
		});
		if (!body) return null;
		if (body.kind !== "skill_catalog_entry") return null;
		return skillCatalogElementPage(context, elementId, body);
	}

	const body = await readSkillCatalogResourcePage(context, {
		catalogId: target.catalogId,
		skillId: target.skillId,
		relativePath: target.relativePath,
	});
	if (!body) return null;
	if (body.kind !== "skill_catalog_resource") return null;
	return skillCatalogElementPage(context, elementId, body);
}

function skillCatalogTreeNode(
	context: AppServerContext,
	page: SkillCatalogPageDTO,
	catalogId: string,
): ElementTreeNodeDTO {
	const targetRef = skillCatalogRef(context, catalogId);
	const entryNodes = page.entries.map((entry) =>
		skillCatalogEntryTreeNode(context, entry),
	);
	return {
		element_id: SKILL_CATALOG_ELEMENT_ID,
		parent_element_id: ROOT_ELEMENT_ID,
		kind: "skill_catalog",
		label: "Skill catalog",
		status: "active",
		badge: { label: `${page.entries.length} active`, tone: "info" },
		target_ref: targetRef,
		page_ref: pageRef(SKILL_CATALOG_ELEMENT_ID, "skill_catalog", targetRef),
		children: entryNodes,
		related_refs: uniqueRuntimeRefs(entryNodes.map((node) => node.target_ref)),
	};
}

function skillCatalogEntryTreeNode(
	context: AppServerContext,
	row: SkillCatalogEntryDTO,
): ElementTreeNodeDTO {
	const elementId = skillCatalogEntryElementId(row.catalog_id, row.skill_id);
	const targetRef = skillCatalogEntryRef(context, row.catalog_id, row.skill_id);
	const resourceNodes = row.resources.map((resource) =>
		skillCatalogResourceTreeNode(context, row, resource),
	);
	return {
		element_id: elementId,
		parent_element_id: SKILL_CATALOG_ELEMENT_ID,
		kind: "skill_catalog_entry",
		label: row.skill_name,
		status: row.active ? "active" : "inactive",
		badge: { label: row.root_source, tone: "neutral" },
		target_ref: targetRef,
		page_ref: pageRef(elementId, "skill_catalog_entry", targetRef),
		children: resourceNodes,
		related_refs: uniqueRuntimeRefs([
			skillCatalogRef(context, row.catalog_id),
			...resourceNodes.map((node) => node.target_ref),
		]),
	};
}

function skillCatalogResourceTreeNode(
	context: AppServerContext,
	row: SkillCatalogEntryDTO,
	resource: SkillCatalogResourceMetadataDTO,
): ElementTreeNodeDTO {
	const elementId = skillCatalogResourceElementId(
		row.catalog_id,
		row.skill_id,
		resource.relative_path,
	);
	const targetRef = skillCatalogResourceRef(
		context,
		row.catalog_id,
		row.skill_id,
		resource.relative_path,
	);
	return {
		element_id: elementId,
		parent_element_id: skillCatalogEntryElementId(row.catalog_id, row.skill_id),
		kind: "skill_catalog_resource",
		label: resource.relative_path,
		status: "available",
		badge: { label: resource.kind, tone: "neutral" },
		target_ref: targetRef,
		page_ref: pageRef(elementId, "skill_catalog_resource", targetRef),
		related_refs: uniqueRuntimeRefs([
			skillCatalogRef(context, row.catalog_id),
			skillCatalogEntryRef(context, row.catalog_id, row.skill_id),
		]),
	};
}

function skillCatalogElementPage(
	context: AppServerContext,
	elementId: string,
	body: SkillCatalogElementBody,
): ElementPageDTO {
	const breadcrumbs = [captainBreadcrumb(context)];
	if (body.kind === "skill_catalog_entry") {
		breadcrumbs.push(skillCatalogBreadcrumb(context, body.catalog_id));
	}
	if (body.kind === "skill_catalog_resource") {
		breadcrumbs.push(
			skillCatalogBreadcrumb(context, body.catalog_id),
			skillCatalogEntryBreadcrumb(
				context,
				body.catalog_id,
				body.skill_id,
				body.skill_name,
			),
		);
	}
	return {
		status: "ok",
		session_id: context.sessionId,
		element_id: elementId,
		page_kind: body.kind,
		title: body.title,
		subtitle: skillCatalogSubtitle(body),
		page_status: skillCatalogPageStatus(body),
		target_ref: body.target_ref,
		breadcrumbs,
		body,
		related_refs: body.related_refs,
		actions: [],
		updated_at: body.updated_at ?? EPOCH_TIMESTAMP,
	};
}

function skillCatalogSubtitle(
	body: SkillCatalogElementBody,
): string | undefined {
	if (body.kind === "skill_catalog") return body.catalog_status;
	if (body.kind === "skill_catalog_entry") return body.entry.description;
	return body.resource.relative_path;
}

function skillCatalogPageStatus(body: SkillCatalogElementBody): string {
	if (body.kind === "skill_catalog") return body.catalog_status;
	if (body.kind === "skill_catalog_entry") {
		return body.entry.active ? "active" : "inactive";
	}
	return "available";
}
function skillCatalogBreadcrumb(
	context: AppServerContext,
	catalogId: string,
): ElementBreadcrumbDTO {
	const targetRef = skillCatalogRef(context, catalogId);
	return {
		element_id: SKILL_CATALOG_ELEMENT_ID,
		label: "Skill catalog",
		target_ref: targetRef,
		page_ref: pageRef(SKILL_CATALOG_ELEMENT_ID, "skill_catalog", targetRef),
	};
}

function skillCatalogEntryBreadcrumb(
	context: AppServerContext,
	catalogId: string,
	skillId: string,
	skillName: string,
): ElementBreadcrumbDTO {
	const elementId = skillCatalogEntryElementId(catalogId, skillId);
	const targetRef = skillCatalogEntryRef(context, catalogId, skillId);
	return {
		element_id: elementId,
		label: skillName,
		target_ref: targetRef,
		page_ref: pageRef(elementId, "skill_catalog_entry", targetRef),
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

function skillCatalogEntryElementId(
	catalogId: string,
	skillId: string,
): string {
	return `${SKILL_CATALOG_ENTRY_PREFIX}${encodeURIComponent(
		catalogId,
	)}:${encodeURIComponent(skillId)}`;
}

function skillCatalogResourceElementId(
	catalogId: string,
	skillId: string,
	relativePath: string,
): string {
	return `${SKILL_CATALOG_RESOURCE_PREFIX}${encodeURIComponent(
		catalogId,
	)}:${encodeURIComponent(skillId)}:${encodeURIComponent(relativePath)}`;
}

function decodeElementParts(rest: string, count: number): string[] | undefined {
	const parts = rest.split(":");
	if (parts.length !== count) return undefined;
	try {
		const decoded = parts.map((part) => decodeURIComponent(part));
		return decoded.every((part) => part.length > 0) ? decoded : undefined;
	} catch {
		return undefined;
	}
}

type SkillCatalogElementBody =
	| SkillCatalogPageDTO
	| SkillCatalogEntryPageDTO
	| SkillCatalogResourcePageDTO;
