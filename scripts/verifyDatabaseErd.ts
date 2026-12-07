import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
	assertExpectedDatabaseCatalogTotals,
	type DatabaseCatalog,
	type DatabaseCatalogForeignKey,
	loadDatabaseCatalog,
} from "./databaseErdCatalog";
import {
	assertDatabaseErdModel,
	classifyTriggerInvariant,
	constraintFactsForTable,
	constraintTooltipForTable,
	DATABASE_ERD_PAGES,
	type DatabaseErdPageId,
	describeColumn,
	EXPECTED_PHYSICAL_FK_COUNTS,
	FUNCTIONAL_PAGE_TABLES,
	LOGICAL_REFERENCES,
	physicalPageForForeignKey,
	TABLE_DESCRIPTIONS,
} from "./databaseErdModel";
import {
	fullFieldCellId,
	stubFieldCellId,
} from "./databaseErdDrawio";
import {
	DATABASE_ERD_DRAWIO_PATH,
	DATABASE_ERD_PREVIEW_PATH,
	generateDatabaseErdArtifacts,
} from "./generateDatabaseDrawio";

export type DatabaseErdVerificationIssue = {
	code: string;
	message: string;
};

export type DatabaseErdVerificationReport = {
	status: "verified";
	page_count: number;
	table_count: number;
	column_count: number;
	foreign_key_constraints: number;
	foreign_key_endpoints: number;
	constraint_items: number;
	logical_references: number;
	catalog_digest: string;
};

export class DatabaseErdVerificationError extends Error {
	readonly issues: DatabaseErdVerificationIssue[];

	constructor(issues: DatabaseErdVerificationIssue[]) {
		super(
			`Database ER verification failed (${issues.length} issue${issues.length === 1 ? "" : "s"}):\n${issues
				.map((issue) => `[${issue.code}] ${issue.message}`)
				.join("\n")}`,
		);
		this.name = "DatabaseErdVerificationError";
		this.issues = issues;
	}
}

type Attributes = Record<string, string>;
type Point = { x: number; y: number };
type Geometry = { x: number; y: number; width: number; height: number };
type XmlElement = {
	name: string;
	attributes: Attributes;
	children: XmlElement[];
	text: string;
};
type ParsedCell = {
	attributes: Attributes;
	node: XmlElement;
	value_node?: XmlElement;
	geometry?: Geometry;
};
type ParsedPage = {
	id: string;
	name: string;
	model: Attributes;
	model_node: XmlElement;
	cells: ParsedCell[];
	cell_by_id: Map<string, ParsedCell>;
};

type ParsedDrawio = { root?: XmlElement; pages: ParsedPage[] };

function decodeEntities(value: string): string {
	return value
		.replaceAll(/&#x([0-9a-f]+);/giu, (ignoredMatch, digits: string) =>
			String.fromCodePoint(Number.parseInt(digits, 16)),
		)
		.replaceAll(/&#([0-9]+);/gu, (ignoredMatch, digits: string) =>
			String.fromCodePoint(Number.parseInt(digits, 10)),
		)
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
}

function parseAttributes(source: string): Attributes {
	const result: Attributes = {};
	const expression = /([:\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
	for (
		let match = expression.exec(source);
		match;
		match = expression.exec(source)
	) {
		const name = match[1] ?? "";
		if (name in result) throw new Error(`duplicate attribute ${name}`);
		result[name] = decodeEntities(match[2] ?? match[3] ?? "");
	}
	return result;
}

function parseGeometry(node: XmlElement): Geometry | undefined {
	const attributes = node.children.find(
		(child) => child.name === "mxGeometry",
	)?.attributes;
	if (!attributes) return undefined;
	const x = Number(attributes.x ?? 0);
	const y = Number(attributes.y ?? 0);
	const width = Number(attributes.width ?? 0);
	const height = Number(attributes.height ?? 0);
	return { x, y, width, height };
}

function validateCellElementGrammar(
	pageId: string,
	cell: ParsedCell,
	issues: DatabaseErdVerificationIssue[],
): void {
	const id = cell.attributes.id ?? "?";
	const geometries = cell.node.children.filter(
		(child) => child.name === "mxGeometry",
	);
	if (
		cell.node.text.trim() ||
		geometries.length > 1 ||
		cell.node.children.some((child) => child.name !== "mxGeometry")
	)
		issues.push({
			code: "A22_CELL_GRAMMAR",
			message: `${pageId}.${id} must contain at most one mxGeometry and no other child content`,
		});
	for (const geometry of geometries) {
		const arrays = geometry.children.filter((child) => child.name === "Array");
		const directPoints = geometry.children.filter(
			(child) => child.name === "mxPoint",
		);
		if (
			geometry.text.trim() ||
			arrays.length > 1 ||
			directPoints.length > 1 ||
			geometry.children.some(
				(child) => child.name !== "mxPoint" && child.name !== "Array",
			)
		)
			issues.push({
				code: "A22_GEOMETRY_GRAMMAR",
				message: `${pageId}.${id} has unsupported mxGeometry children`,
			});
		for (const point of directPoints)
			if (point.text.trim() || point.children.length > 0)
				issues.push({
					code: "A22_GEOMETRY_GRAMMAR",
					message: `${pageId}.${id} has a nonempty direct mxPoint`,
				});
		for (const array of arrays) {
			if (
				array.attributes.as !== "points" ||
				array.text.trim() ||
				array.children.some(
					(point) =>
						point.name !== "mxPoint" ||
						point.text.trim() ||
						point.children.length > 0,
				)
			)
				issues.push({
					code: "A22_GEOMETRY_GRAMMAR",
					message: `${pageId}.${id} has an invalid waypoint Array`,
				});
		}
	}
}

function parseGraphRootCells(
	pageId: string,
	graphRoot: XmlElement,
	issues: DatabaseErdVerificationIssue[],
): ParsedCell[] {
	const cells: ParsedCell[] = [];
	const recognizedCellNodes = new Set<XmlElement>();
	for (const child of graphRoot.children) {
		if (child.name === "mxCell") {
			recognizedCellNodes.add(child);
			cells.push({
				attributes: child.attributes,
				node: child,
				geometry: parseGeometry(child),
			});
			continue;
		}
		if (child.name !== "object") {
			issues.push({
				code: "A22_CELL_GRAMMAR",
				message: `${pageId} root contains unsupported ${child.name}`,
			});
			continue;
		}
		const wrappedCells = child.children.filter(
			(candidate) => candidate.name === "mxCell",
		);
		const wrapped = wrappedCells[0];
		if (
			child.attributes["data-diagrams-net-value-node"] !==
				"constraint-summary" ||
			!child.attributes["data-constraint-summary-table"] ||
			!child.attributes.id ||
			child.attributes.label === undefined ||
			child.attributes.tooltip === undefined ||
			child.text.trim() ||
			child.children.length !== 1 ||
			wrappedCells.length !== 1 ||
			!wrapped
		) {
			issues.push({
				code: "A22_VALUE_NODE_GRAMMAR",
				message: `${pageId} has an unsupported diagrams.net value node`,
			});
			continue;
		}
		if (
			wrapped.attributes.id !== undefined ||
			wrapped.attributes.value !== undefined ||
			wrapped.attributes.tooltip !== undefined
		)
			issues.push({
				code: "A22_VALUE_NODE_GRAMMAR",
				message: `${pageId}.${child.attributes.id} must take id/label/tooltip from its object value node`,
			});
		recognizedCellNodes.add(wrapped);
		cells.push({
			attributes: {
				...child.attributes,
				...wrapped.attributes,
				id: child.attributes.id,
				value: child.attributes.label,
				tooltip: child.attributes.tooltip,
			},
			node: wrapped,
			value_node: child,
			geometry: parseGeometry(wrapped),
		});
	}
	for (const nested of descendants(graphRoot, "mxCell")) {
		if (recognizedCellNodes.has(nested)) continue;
		issues.push({
			code: "A22_CELL_GRAMMAR",
			message: `${pageId} contains an mxCell outside a supported root/value-node position`,
		});
		cells.push({
			attributes: nested.attributes,
			node: nested,
			geometry: parseGeometry(nested),
		});
	}
	for (const cell of cells) validateCellElementGrammar(pageId, cell, issues);
	return cells;
}

function descendants(node: XmlElement, name: string): XmlElement[] {
	const result: XmlElement[] = [];
	for (const child of node.children) {
		if (child.name === name) result.push(child);
		result.push(...descendants(child, name));
	}
	return result;
}

function closingBracket(source: string, start: number): number {
	let quote: '"' | "'" | null = null;
	for (let cursor = start; cursor < source.length; cursor += 1) {
		const character = source[cursor];
		if (quote) {
			if (character === quote) quote = null;
			continue;
		}
		if (character === '"' || character === "'") quote = character;
		else if (character === ">") return cursor;
	}
	return -1;
}

function parseXmlDocument(
	source: string,
	issues: DatabaseErdVerificationIssue[],
): XmlElement | undefined {
	if (/<!DOCTYPE|<!ENTITY/iu.test(source)) {
		issues.push({
			code: "A22_XML_PARSE",
			message: "DOCTYPE/entity declarations are forbidden",
		});
		return undefined;
	}
	const parsed = spawnSync("/usr/bin/xmllint", ["--noout", "-"], {
		input: source,
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
	if (parsed.status !== 0) {
		issues.push({
			code: "A22_XML_PARSE",
			message: (
				parsed.stderr ||
				parsed.error?.message ||
				"libxml rejected the document"
			)
				.trim()
				.split("\n")[0],
		});
		return undefined;
	}
	const roots: XmlElement[] = [];
	const stack: XmlElement[] = [];
	let cursor = 0;
	while (cursor < source.length) {
		const opening = source.indexOf("<", cursor);
		const text = source.slice(cursor, opening < 0 ? source.length : opening);
		const current = stack.at(-1);
		if (current) current.text += decodeEntities(text);
		else if (text.trim()) {
			issues.push({
				code: "A22_XML_PARSE",
				message: "non-whitespace content outside XML root",
			});
			return undefined;
		}
		if (opening < 0) break;
		if (source.startsWith("<!--", opening)) {
			const end = source.indexOf("-->", opening + 4);
			if (end < 0) return undefined;
			cursor = end + 3;
			continue;
		}
		if (source.startsWith("<?", opening)) {
			const end = source.indexOf("?>", opening + 2);
			if (end < 0) return undefined;
			cursor = end + 2;
			continue;
		}
		if (source.startsWith("<![CDATA[", opening)) {
			const end = source.indexOf("]]>", opening + 9);
			if (end < 0) return undefined;
			const cdataOwner = stack.at(-1);
			if (cdataOwner) cdataOwner.text += source.slice(opening + 9, end);
			cursor = end + 3;
			continue;
		}
		const end = closingBracket(source, opening + 1);
		if (end < 0) return undefined;
		const token = source.slice(opening + 1, end).trim();
		if (token.startsWith("/")) {
			const name = token.slice(1).trim();
			if (stack.pop()?.name !== name) return undefined;
			cursor = end + 1;
			continue;
		}
		const selfClosing = token.endsWith("/");
		const content = selfClosing ? token.slice(0, -1).trimEnd() : token;
		const nameMatch = /^([A-Za-z_:][\w:.-]*)([\s\S]*)$/u.exec(content);
		if (!nameMatch) return undefined;
		const node: XmlElement = {
			name: nameMatch[1] ?? "",
			attributes: parseAttributes(nameMatch[2] ?? ""),
			children: [],
			text: "",
		};
		const parent = stack.at(-1);
		if (parent) parent.children.push(node);
		else roots.push(node);
		if (!selfClosing) stack.push(node);
		cursor = end + 1;
	}
	if (stack.length > 0 || roots.length !== 1) {
		issues.push({
			code: "A22_XML_PARSE",
			message: `expected exactly one XML root, received ${roots.length}`,
		});
		return undefined;
	}
	return roots[0];
}

function validateCellTree(
	pageId: string,
	cells: ParsedCell[],
	cellById: Map<string, ParsedCell>,
	issues: DatabaseErdVerificationIssue[],
): void {
	for (const cell of cells) {
		const id = cell.attributes.id;
		if (!id) {
			issues.push({
				code: "A22_MISSING_ID",
				message: `${pageId} contains mxCell without id`,
			});
			continue;
		}
		for (const reference of ["parent", "source", "target"] as const) {
			const target = cell.attributes[reference];
			if (target && !cellById.has(target))
				issues.push({
					code: "A22_DANGLING_REFERENCE",
					message: `${pageId}.${id} ${reference} points to missing ${target}`,
				});
		}
		const parents = new Set<string>([id]);
		let parent: string | undefined = cell.attributes.parent;
		while (parent) {
			if (parents.has(parent)) {
				issues.push({
					code: "A22_PARENT_CYCLE",
					message: `${pageId}.${id} has parent cycle`,
				});
				break;
			}
			parents.add(parent);
			parent = cellById.get(parent)?.attributes.parent;
		}
	}
}

function parseDrawio(
	source: string,
	issues: DatabaseErdVerificationIssue[],
): ParsedDrawio {
	if (!source.includes("@generated by scripts/generateDatabaseDrawio.ts"))
		issues.push({
			code: "A19_GENERATED_MARKER",
			message: "generated-by marker is absent",
		});
	const root = parseXmlDocument(source, issues);
	const pages: ParsedPage[] = [];
	if (root?.name !== "mxfile") {
		issues.push({
			code: "A22_ROOT",
			message: "document root must be exactly one mxfile",
		});
		return { root, pages };
	}
	if (root.text.trim())
		issues.push({
			code: "A22_PAYLOAD",
			message: "mxfile contains unexpected text payload",
		});
	for (const diagram of root.children) {
		if (diagram.name !== "diagram") {
			issues.push({
				code: "A22_PAYLOAD",
				message: `mxfile contains unexpected ${diagram.name}`,
			});
			continue;
		}
		const models = descendants(diagram, "mxGraphModel");
		const directModels = diagram.children.filter(
			(child) => child.name === "mxGraphModel",
		);
		if (
			models.length !== 1 ||
			directModels.length !== 1 ||
			diagram.children.length !== 1 ||
			diagram.text.trim()
		) {
			issues.push({
				code: "A22_PAYLOAD",
				message: `page ${diagram.attributes.id ?? "?"} must contain exactly one direct mxGraphModel`,
			});
			continue;
		}
		const model = directModels[0];
		if (!model) continue;
		const graphRoots = model.children.filter((child) => child.name === "root");
		if (
			graphRoots.length !== 1 ||
			model.children.length !== 1 ||
			model.text.trim()
		) {
			issues.push({
				code: "A22_PAYLOAD",
				message: `page ${diagram.attributes.id ?? "?"} mxGraphModel must contain one root`,
			});
			continue;
		}
		const graphRoot = graphRoots[0];
		if (!graphRoot) continue;
		if (graphRoot.text.trim()) {
			issues.push({
				code: "A22_PAYLOAD",
				message: `page ${diagram.attributes.id ?? "?"} root contains unexpected text`,
			});
		}
		const cells = parseGraphRootCells(
			diagram.attributes.id ?? "?",
			graphRoot,
			issues,
		);
		const cellById = new Map<string, ParsedCell>();
		for (const cell of cells) {
			const id = cell.attributes.id;
			if (!id) continue;
			if (cellById.has(id))
				issues.push({
					code: "A22_DUPLICATE_ID",
					message: `page ${diagram.attributes.id} duplicates ${id}`,
				});
			cellById.set(id, cell);
		}
		validateCellTree(diagram.attributes.id ?? "?", cells, cellById, issues);
		pages.push({
			id: diagram.attributes.id ?? "",
			name: diagram.attributes.name ?? "",
			model: model.attributes,
			model_node: model,
			cells,
			cell_by_id: cellById,
		});
	}
	return { root, pages };
}

function equalStrings(
	left: readonly string[],
	right: readonly string[],
): boolean {
	return (
		left.length === right.length &&
		left.every((value, index) => value === right[index])
	);
}

function equalStringSets(
	left: readonly string[],
	right: readonly string[],
): boolean {
	return (
		left.length === right.length &&
		new Set(left).size === left.length &&
		left.every((value) => right.includes(value))
	);
}

function check(
	condition: boolean,
	issues: DatabaseErdVerificationIssue[],
	code: string,
	message: string,
): void {
	if (!condition) issues.push({ code, message });
}

function expectedTupleIds(
	foreignKey: DatabaseCatalogForeignKey,
	side: "source" | "target",
): string[] {
	const page = physicalPageForForeignKey(foreignKey);
	const table =
		side === "source" ? foreignKey.source_table : foreignKey.target_table;
	return foreignKey.endpoints.map((endpoint) => {
		const column =
			side === "source" ? endpoint.source_column : endpoint.target_column;
		return FUNCTIONAL_PAGE_TABLES[page].includes(table)
			? fullFieldCellId(page, table, column)
			: stubFieldCellId(page, table, column);
	});
}

function expectedPhysicalLabel(
	catalog: DatabaseCatalog,
	foreignKey: DatabaseCatalogForeignKey,
	endpointIndex = 0,
): string {
	const page = physicalPageForForeignKey(foreignKey);
	const pageOrdinal = DATABASE_ERD_PAGES.filter(candidate => FUNCTIONAL_PAGE_TABLES[candidate.id].length > 0).findIndex(
		(candidate) => candidate.id === page,
	) + 1;
	const foreignKeyOrdinal = catalog.foreign_keys
		.filter((candidate) => physicalPageForForeignKey(candidate) === page)
		.findIndex((candidate) => candidate.key === foreignKey.key);
	const base = `P${String(pageOrdinal).padStart(2, "0")}-FK${String(
		foreignKeyOrdinal + 1,
	).padStart(2, "0")}`;
	return endpointIndex === 0 ? base : `${base}.${endpointIndex + 1}`;
}

function detailPageForTable(table: string): DatabaseErdPageId {
	for (const [page, tables] of Object.entries(FUNCTIONAL_PAGE_TABLES))
		if (tables.includes(table)) return page as DatabaseErdPageId;
	throw new Error(`No detail page for ${table}`);
}

function expectedColumnBadges(
	catalog: DatabaseCatalog,
	tableName: string,
	columnName: string,
): string[] {
	const table = catalog.tables.find(
		(candidate) => candidate.name === tableName,
	);
	const column = table?.columns.find(
		(candidate) => candidate.name === columnName,
	);
	if (!table || !column) return [];
	const result: string[] = [];
	const primaryKeyColumns = table.columns.filter(
		(candidate) => candidate.primary_key_ordinal > 0,
	);
	if (column.primary_key_ordinal > 0)
		result.push(
			primaryKeyColumns.length > 1 ? `PK${column.primary_key_ordinal}` : "PK",
		);
	if (
		catalog.foreign_keys.some(
			(foreignKey) =>
				foreignKey.source_table === tableName &&
				foreignKey.endpoints.some(
					(endpoint) => endpoint.source_column === columnName,
				),
		)
	)
		result.push("FK");
	const uniqueIndexes = table.indexes.filter(
		(index) =>
			index.unique &&
			index.origin !== "pk" &&
			index.fields.some((field) => field.is_key && field.name === columnName),
	);
	if (
		uniqueIndexes.some(
			(index) =>
				!index.partial &&
				index.fields.filter((field) => field.is_key).length === 1,
		)
	)
		result.push("UQ");
	if (
		uniqueIndexes.some(
			(index) =>
				!index.partial &&
				index.fields.filter((field) => field.is_key).length > 1,
		)
	)
		result.push("UQ composite");
	if (uniqueIndexes.some((index) => index.partial)) result.push("UQ partial");
	for (const reference of LOGICAL_REFERENCES)
		if (
			reference.source_table === tableName &&
			reference.source_columns.includes(columnName)
		)
			result.push(reference.kind === "json" ? "JSON KEY" : "LOGICAL");
	return [...new Set(result)];
}

function normalizedText(value: string): string {
	return value.replaceAll("\u00a0", " ").replaceAll(/\s+/gu, " ").trim();
}

function visibleHtmlText(value: string): string {
	return normalizedText(
		decodeEntities(
			value
				.replaceAll(/<br\s*\/?\s*>/giu, " ")
				.replaceAll(/<[^>]+>/gu, " ")
				.replaceAll("\u00a0", " "),
		),
	);
}

function fieldTypeText(
	column: DatabaseCatalog["tables"][number]["columns"][number],
): string {
	return `${column.type}${column.not_null ? " NOT NULL" : " NULL"}${
		column.default_sql === null ? "" : ` DEFAULT ${column.default_sql}`
	}`;
}

function expectedFieldVisibleText(
	catalog: DatabaseCatalog,
	table: DatabaseCatalog["tables"][number],
	column: DatabaseCatalog["tables"][number]["columns"][number],
	stub: boolean,
): string {
	return [
		column.name,
		...expectedColumnBadges(catalog, table.name, column.name),
		fieldTypeText(column),
		...(stub ? [] : [describeColumn(table, column)]),
	].join(" ");
}

function minimumNestedFont(value: string): number {
	const sizes = [...value.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/giu)].map(
		(match) => Number(match[1]),
	);
	return sizes.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...sizes);
}

function validatePagesAndFields(
	catalog: DatabaseCatalog,
	pages: ParsedPage[],
	issues: DatabaseErdVerificationIssue[],
): void {
	const expectedIds = DATABASE_ERD_PAGES.map((page) => page.id);
	const expectedNames = DATABASE_ERD_PAGES.map((page) => page.name);
	check(
		equalStrings(
			pages.map((page) => page.id),
			expectedIds,
		),
		issues,
		"A11_PAGE_IDS",
		`expected ordered pages ${expectedIds.join(", ")}`,
	);
	check(
		equalStrings(
			pages.map((page) => page.name),
			expectedNames,
		),
		issues,
		"A11_PAGE_NAMES",
		"draw.io page names/order differ from the ten-page contract",
	);
	const overview = pages.find((page) => page.id === "overview");
	const overviewTables =
		overview?.cells
			.map((cell) => cell.attributes["data-overview-table"])
			.filter((name): name is string => Boolean(name)) ?? [];
	check(
		equalStrings(
			[...overviewTables].sort(),
			catalog.tables.map((table) => table.name),
		),
		issues,
		"A11_OVERVIEW_TABLES",
		"overview must contain each Fresh table exactly once",
	);
	for (const page of pages) {
		const pageModel = DATABASE_ERD_PAGES.find(
			(candidate) => candidate.id === page.id,
		);
		const note = page.cells.find(
			(cell) => cell.attributes["data-page-note"] === page.id,
		);
		if (!pageModel || !note) continue;
		const expectedNote = `${pageModel.title} ${pageModel.description} Example ${pageModel.example} Solid blue Crow’s Foot = SQLite FK; dashed purple = LOGICAL REF; dotted amber = JSON KEY. All physical FKs use ON DELETE RESTRICT and connect directly to field rows; see page 06 for FK numbers.`;
		check(
			visibleHtmlText(note.attributes.value ?? "") === expectedNote,
			issues,
			"A02_VISIBLE_PAGE_NOTE",
			`${page.id} visible page note differs from the model`,
		);
	}
	for (const cell of overview?.cells.filter(
		(candidate) => candidate.attributes["data-overview-table"],
	) ?? []) {
		const table = catalog.tables.find(
			(candidate) => candidate.name === cell.attributes["data-overview-table"],
		);
		if (!table) continue;
		check(
			visibleHtmlText(cell.attributes.value ?? "") ===
				`${table.name} ${table.columns.length} fields ${TABLE_DESCRIPTIONS[table.name]}`,
			issues,
			"A02_VISIBLE_OVERVIEW_TABLE",
			`overview.${table.name} visible summary differs`,
		);
	}
	check(
		Boolean(
			overview?.cells.some((cell) => cell.attributes["data-type-note"] === "1"),
		),
		issues,
		"A18_TYPE_NOTE",
		"overview SQLite type note is missing",
	);
	const seenDetailTables = new Set<string>();
	for (const page of pages) {
		const expectedFull =
			FUNCTIONAL_PAGE_TABLES[page.id as DatabaseErdPageId] ?? [];
		const fullCells = page.cells.filter(
			(cell) => cell.attributes["data-entity-kind"] === "full",
		);
		const actualFull = fullCells.map(
			(cell) => cell.attributes["data-table"] ?? "",
		);
		check(
			equalStrings(actualFull, [...expectedFull]),
			issues,
			"A11_DETAIL_OWNERSHIP",
			`page ${page.id} full entities differ: ${actualFull.join(", ")}`,
		);
		for (const tableCell of fullCells) {
			const tableName = tableCell.attributes["data-table"] ?? "";
			const table = catalog.tables.find(
				(candidate) => candidate.name === tableName,
			);
			if (!table) {
				issues.push({
					code: "A03_STALE_TABLE",
					message: `${page.id} contains ${tableName}`,
				});
				continue;
			}
			seenDetailTables.add(tableName);
			const junction =
				page.id === "execution-artifact" && tableName === "artifact_links";
			check(
				tableCell.attributes["data-entity-role"] ===
					(junction
						? "junction"
						: page.id === detailPageForTable(tableName)
						? "normalized"
						: "cross-page-repeat"),
				issues,
				"A11_ENTITY_ROLE",
				`${page.id}.${tableName} normalized/repeated visual role is ambiguous`,
			);
			const repeated = page.id !== detailPageForTable(tableName);
			check(
				visibleHtmlText(tableCell.attributes.value ?? "") ===
					`${tableName} ${table.columns.length} fields · ${
						junction
							? "Association / junction table"
							: repeated
								? "Repeated entity across pages / connectors only"
								: "STRICT"
					} ${TABLE_DESCRIPTIONS[tableName]}`,
				issues,
				"A02_VISIBLE_TABLE_HEADER",
				`${page.id}.${tableName} visible header differs from the model`,
			);
			check(
				tableCell.attributes["data-description"] ===
					TABLE_DESCRIPTIONS[tableName],
				issues,
				"A17_TABLE_DESCRIPTION",
				`${page.id}.${tableName} has a stale/missing description`,
			);
			check(
				tableCell.attributes["data-strict"] === (table.strict ? "1" : "0"),
				issues,
				"A04_STRICT",
				`${page.id}.${tableName} STRICT marker differs`,
			);
			const rows = page.cells
				.filter((cell) => cell.attributes.parent === tableCell.attributes.id)
				.filter((cell) => cell.attributes["data-field-name"])
				.sort(
					(left, right) => (left.geometry?.y ?? 0) - (right.geometry?.y ?? 0),
				);
			check(
				equalStrings(
					rows.map((row) => row.attributes["data-field-name"] ?? ""),
					table.columns.map((column) => column.name),
				),
				issues,
				"A03_COLUMN_SET_ORDER",
				`${page.id}.${tableName} field set/order differs from table_xinfo`,
			);
			for (const column of table.columns) {
				const row = rows.find(
					(candidate) =>
						candidate.attributes["data-field-name"] === column.name,
				);
				if (!row) continue;
				const prefix = `${page.id}.${tableName}.${column.name}`;
				check(
					row.attributes["data-field-table"] === tableName &&
						row.attributes["data-field-type"] === column.type &&
						row.attributes["data-field-not-null"] ===
							(column.not_null ? "1" : "0") &&
						row.attributes["data-field-default"] ===
							(column.default_sql ?? "∅") &&
						row.attributes["data-field-pk"] ===
							String(column.primary_key_ordinal) &&
						row.attributes["data-field-hidden"] === String(column.hidden),
					issues,
					"A04_COLUMN_TRUTH",
					`${prefix} type/null/default/PK/hidden metadata differs`,
				);
				check(
					visibleHtmlText(row.attributes.value ?? "") ===
						expectedFieldVisibleText(catalog, table, column, false),
					issues,
					"A02_VISIBLE_FIELD",
					`${prefix} visible name/badge/type/null/default/comment differs`,
				);
				check(
					row.attributes["data-field-badges"] ===
						expectedColumnBadges(catalog, tableName, column.name).join("|"),
					issues,
					"A07_FIELD_BADGE",
					`${prefix} PK/FK/UQ/logical badges misstate constraint scope`,
				);
				const comment = row.attributes["data-field-comment"] ?? "";
				check(
					comment === describeColumn(table, column) &&
						comment.length >= 8 &&
						!comment.includes(` field ${column.name} business value`),
					issues,
					"A17_FIELD_COMMENT",
					`${prefix} comment is missing, stale or placeholder-like`,
				);
			}
		}
		for (const stub of page.cells.filter(
			(cell) => cell.attributes["data-entity-kind"] === "stub",
		)) {
			const tableName = stub.attributes["data-table"] ?? "";
			const table = catalog.tables.find(
				(candidate) => candidate.name === tableName,
			);
			check(
				Boolean(table),
				issues,
				"A03_STALE_STUB",
				`${page.id} has stale stub ${tableName}`,
			);
			check(
				stub.attributes["data-entity-role"] === "cross-page-stub",
				issues,
				"A11_ENTITY_ROLE",
				`${page.id}.${tableName} stub is not visibly marked cross-page`,
			);
			if (!table) continue;
			check(
				visibleHtmlText(stub.attributes.value ?? "") ===
					`${tableName} Cross-page reference · ${detailPageForTable(tableName)} ${TABLE_DESCRIPTIONS[tableName]}`,
				issues,
				"A02_VISIBLE_TABLE_HEADER",
				`${page.id}.${tableName} visible stub header differs`,
			);
			for (const row of page.cells.filter(
				(cell) => cell.attributes.parent === stub.attributes.id,
			)) {
				const column = table.columns.find(
					(candidate) => candidate.name === row.attributes["data-field-name"],
				);
				check(
					Boolean(column),
					issues,
					"A03_STALE_STUB_FIELD",
					`${page.id}.${tableName} stub field`,
				);
				if (!column) continue;
				check(
					row.attributes["data-field-type"] === column.type &&
						row.attributes["data-field-not-null"] ===
							(column.not_null ? "1" : "0"),
					issues,
					"A04_STUB_FIELD_TRUTH",
					`${page.id}.${tableName}.${column.name} stub truth differs`,
				);
				check(
					visibleHtmlText(row.attributes.value ?? "") ===
						expectedFieldVisibleText(catalog, table, column, true),
					issues,
					"A02_VISIBLE_FIELD",
					`${page.id}.${tableName}.${column.name} visible stub field differs`,
				);
			}
		}
	}
	check(
		equalStrings(
			[...seenDetailTables].sort(),
			catalog.tables.map((table) => table.name),
		),
		issues,
		"A11_DETAIL_COVERAGE",
		"every Fresh table must have a functional detail owner",
	);
}

function validatePhysicalRelations(
	catalog: DatabaseCatalog,
	pages: ParsedPage[],
	issues: DatabaseErdVerificationIssue[],
): void {
	const allPhysical = pages.flatMap((page) =>
		page.cells
			.filter((cell) => cell.attributes["data-relation-kind"] === "physical")
			.map((cell) => ({ page, cell })),
	);
	const groups = new Map<string, { page: ParsedPage; cells: ParsedCell[] }>();
	for (const item of allPhysical) {
		const key = item.cell.attributes["data-fk-key"] ?? "";
		const existing = groups.get(key);
		if (existing && existing.page.id !== item.page.id)
			issues.push({
				code: "A11_DUPLICATE_FK_OWNER",
				message: `${key} appears on two pages`,
			});
		const group = existing ?? { page: item.page, cells: [] };
		group.cells.push(item.cell);
		groups.set(key, group);
	}
	check(
		equalStringSets(
			[...groups.keys()],
			catalog.foreign_keys.map((foreignKey) => foreignKey.key),
		),
		issues,
		"A05_FK_SET",
		"physical FK key set differs from pragma_foreign_key_list",
	);
	for (const foreignKey of catalog.foreign_keys) {
		const group = groups.get(foreignKey.key);
		if (!group) continue;
		const expectedPage = physicalPageForForeignKey(foreignKey);
		check(
			group.page.id === expectedPage,
			issues,
			"A11_FK_PAGE",
			`${foreignKey.key} belongs on ${expectedPage}, not ${group.page.id}`,
		);
		group.cells.sort(
			(left, right) =>
				Number(left.attributes["data-fk-sequence"]) -
				Number(right.attributes["data-fk-sequence"]),
		);
		check(
			group.cells.length === foreignKey.endpoints.length,
			issues,
			"A05_COMPOSITE_IDENTITY",
			`${foreignKey.key} expected ${foreignKey.endpoints.length} ordered endpoint row(s)`,
		);
		const sourceIds = expectedTupleIds(foreignKey, "source");
		const targetIds = expectedTupleIds(foreignKey, "target");
		foreignKey.endpoints.forEach((endpoint, index) => {
			const cell = group.cells[index];
			if (!cell) return;
			check(
				cell.attributes["data-fk-sequence"] === String(endpoint.sequence) &&
					cell.attributes["data-source-table"] === foreignKey.source_table &&
					cell.attributes["data-source-column"] === endpoint.source_column &&
					cell.attributes["data-target-table"] === foreignKey.target_table &&
					cell.attributes["data-target-column"] === endpoint.target_column,
				issues,
				"A05_FK_TUPLE",
				`${foreignKey.key} endpoint ${index} tuple/order differs`,
			);
			check(
				cell.attributes.value === "" &&
					cell.attributes["data-visible-label"] === "0" &&
					cell.attributes["data-edge-code"] ===
						expectedPhysicalLabel(catalog, foreignKey, index),
				issues,
				"A15_VISIBLE_FK_LABEL",
				`${foreignKey.key} endpoint ${index} must keep its code as metadata without a cluttering visible label`,
			);
			check(
				cell.attributes.source === sourceIds[index] &&
					cell.attributes.target === targetIds[index],
				issues,
				"A13_ROW_ENDPOINT",
				`${foreignKey.key} endpoint ${index} is not pinned to the exact field cells`,
			);
			check(
				cell.attributes["data-source-cell-ids"] === sourceIds.join("|") &&
					cell.attributes["data-target-cell-ids"] === targetIds.join("|"),
				issues,
				"A05_ORDERED_ENDPOINT_IDS",
				`${foreignKey.key} does not retain the complete ordered endpoint arrays`,
			);
			check(
				group.page.cell_by_id.get(cell.attributes.source ?? "")?.attributes[
					"data-field-name"
				] === endpoint.source_column &&
					group.page.cell_by_id.get(cell.attributes.target ?? "")?.attributes[
						"data-field-name"
					] === endpoint.target_column,
				issues,
				"A13_HEADER_ENDPOINT",
				`${foreignKey.key} resolves to a header or wrong field`,
			);
			const sourcePortX = cell.attributes["data-source-port-x"];
			const targetPortX = cell.attributes["data-target-port-x"];
			check(
				(sourcePortX === "0" || sourcePortX === "1") &&
					(targetPortX === "0" || targetPortX === "1") &&
					(cell.attributes.style ?? "").includes(`exitX=${sourcePortX}`) &&
					(cell.attributes.style ?? "").includes(`entryX=${targetPortX}`),
				issues,
				"A13_PORT_CONSTRAINT",
				`${foreignKey.key} row ports are not explicitly pinned to their declared sides`,
			);
			check(
				index === 0
					? !(cell.attributes.style ?? "").includes("startArrow=none") &&
							!(cell.attributes.style ?? "").includes("endArrow=none")
					: (cell.attributes.style ?? "").includes("startArrow=none") &&
							(cell.attributes.style ?? "").includes("endArrow=none") &&
							(cell.attributes["data-edge-code"] ?? "").endsWith(
								`.${index + 1}`,
							),
				issues,
				"A14_COMPOSITE_VISUAL_IDENTITY",
				`${foreignKey.key} must show cardinality once and tuple-member lines without duplicate markers`,
			);
		});
		for (const cell of group.cells)
			check(
				cell.attributes["data-on-update"] === foreignKey.on_update &&
					cell.attributes["data-on-delete"] === foreignKey.on_delete &&
					cell.attributes["data-on-delete"] === "RESTRICT" &&
					cell.attributes["data-child-min"] === String(foreignKey.child_min) &&
					cell.attributes["data-child-max"] === "1" &&
					cell.attributes["data-parent-min"] === "0" &&
					cell.attributes["data-parent-max"] === foreignKey.parent_max &&
					cell.attributes["data-unique-basis"] ===
						(foreignKey.unique_basis ?? "∅") &&
					cell.attributes["data-conditional-predicate"] ===
						(foreignKey.conditional_unique_predicate ?? "∅"),
				issues,
				"A06_FK_BEHAVIOR",
				`${foreignKey.key} action/cardinality/UQ facts differ`,
			);
	}
	for (const [page, expected] of Object.entries(EXPECTED_PHYSICAL_FK_COUNTS)) {
		const actual = [...groups.values()].filter(
			(group) => group.page.id === page,
		).length;
		check(
			actual === expected,
			issues,
			"A11_FK_PAGE_COUNT",
			`${page} expected ${expected} physical constraints, received ${actual}`,
		);
	}
	check(
		allPhysical.length === catalog.totals.foreign_key_endpoints,
		issues,
		"A05_FK_ENDPOINT_COUNT",
		`expected ${catalog.totals.foreign_key_endpoints} FK endpoint edges`,
	);
}

function validateCatalogsAndLogicalRefs(
	catalog: DatabaseCatalog,
	pages: ParsedPage[],
	issues: DatabaseErdVerificationIssue[],
): void {
	const fkPage = pages.find((page) => page.id === "foreign-key-catalog");
	const fkCells =
		fkPage?.cells.filter(
			(cell) => cell.attributes["data-catalog-kind"] === "foreign-key",
		) ?? [];
	const fkByKey = new Map<string, ParsedCell>();
	for (const cell of fkCells) {
		const key = cell.attributes["data-fk-key"] ?? "";
		if (fkByKey.has(key))
			issues.push({
				code: "A09_FK_CATALOG_DUPLICATE",
				message: `duplicate FK catalog ${key}`,
			});
		fkByKey.set(key, cell);
	}
	check(
		equalStringSets(
			[...fkByKey.keys()],
			catalog.foreign_keys.map((foreignKey) => foreignKey.key),
		),
		issues,
		"A09_FK_CATALOG_SET",
		"foreign-key catalog exact key set differs",
	);
	for (const foreignKey of catalog.foreign_keys) {
		const cell = fkByKey.get(foreignKey.key);
		if (!cell) continue;
		const edgeLabel = expectedPhysicalLabel(catalog, foreignKey);
		const sourceColumns = foreignKey.endpoints
			.map((endpoint) => endpoint.source_column)
			.join(", ");
		const targetColumns = foreignKey.endpoints
			.map((endpoint) => endpoint.target_column)
			.join(", ");
		check(
			cell.attributes["data-page-owner"] ===
				physicalPageForForeignKey(foreignKey) &&
				cell.attributes["data-edge-label"] === edgeLabel &&
				cell.attributes["data-source-columns"] === sourceColumns &&
				cell.attributes["data-target-columns"] === targetColumns &&
				cell.attributes["data-source-cell-ids"] ===
					expectedTupleIds(foreignKey, "source").join("|") &&
				cell.attributes["data-target-cell-ids"] ===
					expectedTupleIds(foreignKey, "target").join("|") &&
				cell.attributes["data-on-update"] === foreignKey.on_update &&
				cell.attributes["data-on-delete"] === foreignKey.on_delete &&
				cell.attributes["data-child-min"] === String(foreignKey.child_min) &&
				cell.attributes["data-parent-max"] === foreignKey.parent_max &&
				cell.attributes["data-unique-basis"] ===
					(foreignKey.unique_basis ?? "∅") &&
				cell.attributes["data-conditional-predicate"] ===
					(foreignKey.conditional_unique_predicate ?? "∅"),
			issues,
			"A09_FK_CATALOG_TRUTH",
			`${foreignKey.key} catalog tuple/behavior differ`,
		);
		check(
			visibleHtmlText(cell.attributes.value ?? "") ===
				`${edgeLabel} · ${foreignKey.source_table}(${sourceColumns}) → ${
					foreignKey.target_table
				}(${targetColumns}) child ${foreignKey.child_min}..1 · parent 0..${
					foreignKey.parent_max
				} · UPDATE ${foreignKey.on_update} · DELETE ${foreignKey.on_delete} · UQ ${
					foreignKey.unique_basis ?? "none"
				}${
					foreignKey.conditional_unique_predicate
						? ` WHEN ${foreignKey.conditional_unique_predicate}`
						: ""
				}`,
			issues,
			"A02_VISIBLE_FK_CATALOG",
			`${foreignKey.key} visible FK catalog row differs`,
		);
	}

	const constraintPage = pages.find((page) => page.id === "constraint-catalog");
	const summaries =
		constraintPage?.cells.filter(
			(cell) => cell.attributes["data-constraint-summary-table"],
		) ?? [];
	check(
		equalStringSets(
			summaries.map(
				(cell) => cell.attributes["data-constraint-summary-table"] ?? "",
			),
			catalog.tables.map((table) => table.name),
		),
		issues,
		"A08_CONSTRAINT_SUMMARY_SET",
		"constraint page must show one compact summary row for every current table",
	);
	for (const table of catalog.tables) {
		const summary = summaries.find(
			(cell) => cell.attributes["data-constraint-summary-table"] === table.name,
		);
		if (!summary) continue;
		check(
			summary.attributes["data-index-count"] === String(table.indexes.length) &&
				summary.attributes["data-check-count"] ===
					String(table.checks.length) &&
				summary.attributes["data-default-count"] ===
					String(
						table.columns.filter((column) => column.default_sql !== null)
							.length,
					) &&
				summary.attributes["data-trigger-count"] ===
					String(table.triggers.length) &&
				summary.attributes["data-human-fact-count"] ===
					String(constraintFactsForTable(table).length),
			issues,
			"A08_CONSTRAINT_SUMMARY_TOTAL",
			`${table.name} compact constraint summary differs`,
		);
		check(
			summary.value_node?.name === "object" &&
				summary.value_node.attributes.tooltip ===
					constraintTooltipForTable(table) &&
				summary.node.name === "mxCell" &&
				summary.node.attributes.value === undefined &&
				summary.node.attributes.tooltip === undefined &&
				summary.attributes.vertex === "1" &&
				summary.attributes.visible !== "0" &&
				Boolean(summary.geometry) &&
				summary.attributes.tooltip === constraintTooltipForTable(table) &&
				visibleHtmlText(summary.attributes.value ?? "").includes(table.name) &&
				visibleHtmlText(summary.attributes.value ?? "").includes(
					"Hover this row for every exact table constraint",
				),
			issues,
			"A08_HUMAN_CONSTRAINT_REACHABILITY",
			`${table.name} exact constraints are not owned by one visible hoverable summary`,
		);
	}
	const actualConstraintCells =
		constraintPage?.cells.filter((cell) =>
			["index", "check", "default", "trigger"].includes(
				cell.attributes["data-catalog-kind"] ?? "",
			),
		) ?? [];
	const actualConstraints = new Map<string, ParsedCell>();
	for (const cell of actualConstraintCells) {
		const identity = `${cell.attributes["data-catalog-kind"]}|${cell.attributes["data-table"]}|${
			cell.attributes["data-key"]
		}`;
		if (actualConstraints.has(identity))
			issues.push({ code: "A08_CONSTRAINT_DUPLICATE", message: identity });
		actualConstraints.set(identity, cell);
	}
	const expectedConstraints = new Map<string, Attributes>();
	for (const table of catalog.tables) {
		const facts = new Map(
			constraintFactsForTable(table).map((fact) => [
				`${fact.kind}|${fact.key}`,
				fact.detail,
			]),
		);
		for (const index of table.indexes)
			expectedConstraints.set(`index|${table.name}|${index.name}`, {
				"data-index-unique": index.unique ? "1" : "0",
				"data-index-origin": index.origin,
				"data-index-partial": index.partial ? "1" : "0",
				"data-index-fields": JSON.stringify(index.fields),
				"data-sql": index.sql ?? "∅",
				"data-full-text": facts.get(`index|${index.name}`) ?? "",
			});
		for (const item of table.checks)
			expectedConstraints.set(`check|${table.name}|${item.ordinal}`, {
				"data-expression": item.expression,
				"data-full-text": facts.get(`check|${item.ordinal}`) ?? "",
			});
		for (const column of table.columns.filter(
			(item) => item.default_sql !== null,
		))
			expectedConstraints.set(`default|${table.name}|${column.name}`, {
				"data-default-sql": column.default_sql ?? "",
				"data-full-text": facts.get(`default|${column.name}`) ?? "",
			});
		for (const trigger of table.triggers)
			expectedConstraints.set(`trigger|${table.name}|${trigger.name}`, {
				"data-sql": trigger.sql,
				"data-invariant-class": classifyTriggerInvariant(trigger),
				"data-full-text": facts.get(`trigger|${trigger.name}`) ?? "",
			});
	}
	check(
		equalStringSets(
			[...actualConstraints.keys()],
			[...expectedConstraints.keys()],
		),
		issues,
		"A08_CONSTRAINT_SET",
		"index/CHECK/default/trigger exact identity set differs",
	);
	for (const [identity, expected] of expectedConstraints) {
		const actualCell = actualConstraints.get(identity);
		const actual = actualCell?.attributes;
		if (!actual) continue;
		for (const [name, value] of Object.entries(expected))
			check(
				actual[name] === value,
				issues,
				"A08_CONSTRAINT_TRUTH",
				`${identity} ${name} differs from sqlite_schema/PRAGMA`,
			);
		const tableName = identity.split("|")[1] ?? "";
		const humanOwner = summaries.find(
			(summary) =>
				summary.attributes["data-constraint-summary-table"] === tableName,
		);
		const ownerTable = catalog.tables.find((table) => table.name === tableName);
		check(
			actual.visible === "0" &&
				!actualCell?.geometry &&
				actual["data-human-owner"] === humanOwner?.attributes.id &&
				Boolean(
					ownerTable &&
						constraintTooltipForTable(ownerTable).includes(
							actual["data-full-text"] ?? "\0",
						),
				),
			issues,
			"A08_HUMAN_CONSTRAINT_REACHABILITY",
			`${identity} is not mapped to its visible summary tooltip`,
		);
	}

	const logicalEdges = pages.flatMap((page) =>
		page.cells.filter((cell) =>
			["logical", "json"].includes(cell.attributes["data-relation-kind"] ?? ""),
		),
	);
	const logicalGroups = new Map<string, ParsedCell[]>();
	for (const cell of logicalEdges) {
		const key = cell.attributes["data-logical-key"] ?? "";
		const group = logicalGroups.get(key) ?? [];
		group.push(cell);
		logicalGroups.set(key, group);
	}
	check(
		equalStringSets(
			[...logicalGroups.keys()],
			LOGICAL_REFERENCES.map((item) => item.key),
		),
		issues,
		"A10_LOGICAL_SET",
		"logical/runtime/JSON reference exact set differs",
	);
	const physicalKeys = new Set(
		catalog.foreign_keys.map((foreignKey) => foreignKey.key),
	);
	for (const reference of LOGICAL_REFERENCES) {
		check(
			!physicalKeys.has(reference.key),
			issues,
			"A10_LOGICAL_PHYSICAL_DISJOINT",
			`${reference.key} collides with a physical FK key`,
		);
		const cells = logicalGroups.get(reference.key) ?? [];
		cells.sort(
			(left, right) =>
				Number(left.attributes["data-logical-sequence"]) -
				Number(right.attributes["data-logical-sequence"]),
		);
		check(
			cells.length === reference.source_columns.length,
			issues,
			"A10_LOGICAL_ENDPOINTS",
			`${reference.key} endpoint count differs`,
		);
		reference.source_columns.forEach((column, index) => {
			const cell = cells[index];
			if (!cell) return;
			check(
				cell.attributes["data-relation-kind"] === reference.kind &&
					cell.attributes["data-source-table"] === reference.source_table &&
					cell.attributes["data-source-column"] === column &&
					cell.attributes["data-source-columns"] ===
						reference.source_columns.join("|") &&
					cell.attributes["data-target-name"] === reference.target &&
					cell.attributes["data-authority"] === reference.authority &&
					cell.attributes["data-rebuild-route"] === reference.rebuild_route,
				issues,
				"A10_LOGICAL_TRUTH",
				`${reference.key} classification/authority/rebuild differs`,
			);
			check(
				cell.attributes.value ===
					(reference.kind === "json" ? "JSON KEY" : "LOGICAL REF"),
				issues,
				"A10_VISIBLE_LOGICAL_LABEL",
				`${reference.key} visible logical/JSON label differs`,
			);
			const source = pages
				.flatMap((page) => page.cells)
				.find(
					(candidate) => candidate.attributes.id === cell.attributes.source,
				);
			const target = pages
				.flatMap((page) => page.cells)
				.find(
					(candidate) => candidate.attributes.id === cell.attributes.target,
				);
			const sourceColumn = catalog.tables
				.find((table) => table.name === reference.source_table)
				?.columns.find((candidate) => candidate.name === column);
			check(
				Boolean(sourceColumn) &&
					visibleHtmlText(source?.attributes.value ?? "") ===
						`${column} ${sourceColumn?.type}` &&
					visibleHtmlText(target?.attributes.value ?? "") ===
						`${reference.target} Authority: ${reference.authority} Rebuild: ${
							reference.rebuild_route
						}`,
				issues,
				"A10_VISIBLE_LOGICAL_TRUTH",
				`${reference.key} visible endpoint text differs from the model`,
			);
		});
	}
}

function absoluteFieldAnchor(
	page: ParsedPage,
	fieldId: string,
	side: "left" | "right",
): Point | undefined {
	const field = page.cell_by_id.get(fieldId);
	const parent = page.cell_by_id.get(field?.attributes.parent ?? "");
	if (!field?.geometry || !parent?.geometry) return undefined;
	return {
		x: parent.geometry.x + (side === "right" ? parent.geometry.width : 0),
		y: parent.geometry.y + field.geometry.y + field.geometry.height / 2,
	};
}

function pointsFromRoute(value: string): Point[] {
	return value
		.split(";")
		.filter(Boolean)
		.map((pair) => {
			const [x, y] = pair.split(",").map(Number);
			return { x: x ?? Number.NaN, y: y ?? Number.NaN };
		});
}

function geometryNode(cell: ParsedCell): XmlElement | undefined {
	return cell.node.children.find((child) => child.name === "mxGeometry");
}

function pointsFromCellWaypoints(cell: ParsedCell): Point[] {
	const array = geometryNode(cell)?.children.find(
		(child) => child.name === "Array" && child.attributes.as === "points",
	);
	return (array?.children ?? [])
		.filter((child) => child.name === "mxPoint")
		.map((point) => ({
			x: Number(point.attributes.x),
			y: Number(point.attributes.y),
		}));
}

function pointEqual(
	left: Point | undefined,
	right: Point | undefined,
): boolean {
	return Boolean(left && right && left.x === right.x && left.y === right.y);
}

function boxesOverlap(left: Geometry, right: Geometry): boolean {
	return (
		left.x < right.x + right.width &&
		left.x + left.width > right.x &&
		left.y < right.y + right.height &&
		left.y + left.height > right.y
	);
}

function segmentIntersectsInterior(
	start: Point,
	end: Point,
	box: Geometry,
): boolean {
	const epsilon = 0.001;
	const left = box.x + epsilon;
	const right = box.x + box.width - epsilon;
	const top = box.y + epsilon;
	const bottom = box.y + box.height - epsilon;
	let minimum = 0;
	let maximum = 1;
	const deltas = [end.x - start.x, end.y - start.y];
	const starts = [start.x, start.y];
	const minima = [left, top];
	const maxima = [right, bottom];
	for (let axis = 0; axis < 2; axis += 1) {
		const delta = deltas[axis] ?? 0;
		const origin = starts[axis] ?? 0;
		if (delta === 0) {
			if (origin < (minima[axis] ?? 0) || origin > (maxima[axis] ?? 0))
				return false;
			continue;
		}
		let near = ((minima[axis] ?? 0) - origin) / delta;
		let far = ((maxima[axis] ?? 0) - origin) / delta;
		if (near > far) [near, far] = [far, near];
		minimum = Math.max(minimum, near);
		maximum = Math.min(maximum, far);
		if (minimum > maximum) return false;
	}
	return maximum > 0 && minimum < 1;
}

function validateGeometry(
	pages: ParsedPage[],
	issues: DatabaseErdVerificationIssue[],
): void {
	for (const page of pages) {
		const pageWidth = Number(page.model.pageWidth);
		const pageHeight = Number(page.model.pageHeight);
		for (const cell of page.cells.filter(
			(candidate) => candidate.attributes.visible === "0",
		))
			check(
				page.id === "constraint-catalog" &&
					["index", "check", "default", "trigger"].includes(
						cell.attributes["data-catalog-kind"] ?? "",
					) &&
					cell.attributes.vertex !== "1" &&
					cell.attributes.edge !== "1" &&
					!cell.geometry,
				issues,
				"A14_REQUIRED_VISIBILITY",
				`${page.id}.${cell.attributes.id} is hidden outside the exact machine-fact inventory`,
			);
		check(
			Number.isFinite(pageWidth) &&
				Number.isFinite(pageHeight) &&
				pageWidth > 0 &&
				pageHeight > 0,
			issues,
			"A16_PAGE_BOUNDS",
			`${page.id} has invalid page bounds`,
		);
		check(
			Number(page.model["data-min-font-size"]) >= 12,
			issues,
			"A17_FONT_SIZE",
			`${page.id} model minimum font must be at least 12px`,
		);
		const boxes = page.cells.filter(
			(cell) => cell.attributes["data-collision-box"] === "1" && cell.geometry,
		);
		const functionalFullEntities = page.cells.filter(
			(cell) =>
				cell.attributes["data-entity-kind"] === "full" &&
				FUNCTIONAL_PAGE_TABLES[page.id as DatabaseErdPageId]?.length > 0,
		);
		if (functionalFullEntities.length > 1) {
			const layoutColumns = new Set(
				functionalFullEntities.map(
					(cell) => cell.attributes["data-layout-column"],
				),
			);
			const layoutX = new Set(
				functionalFullEntities.map((cell) => cell.geometry?.x),
			);
			check(
				layoutColumns.size === 3 &&
					layoutColumns.has("0") &&
					layoutColumns.has("1") &&
					layoutColumns.has("2") &&
					layoutX.size === 3,
				issues,
				"A16_BALANCED_COLUMNS",
				`${page.id} must distribute full entities across three relationship columns`,
			);
			check(
				pageWidth <= 4_000 && pageHeight <= 2_600,
				issues,
				"A16_USABLE_PAGE_ASPECT",
				`${page.id} page is too large for readable headed inspection (${pageWidth}x${pageHeight})`,
			);
		}
		if (page.id === "execution-artifact") {
			const artifactLinks = page.cells.find(
				(cell) => cell.attributes["data-table"] === "artifact_links",
			);
			const artifacts = page.cells.find(
				(cell) => cell.attributes["data-table"] === "artifacts",
			);
			const leftOwners = ["conversation_items", "node_results"].map(
				(table) =>
					page.cells.find((cell) => cell.attributes["data-table"] === table),
			);
			check(
				artifactLinks?.attributes["data-entity-role"] === "junction" &&
					artifactLinks.attributes["data-layout-column"] === "1" &&
					artifacts?.attributes["data-layout-column"] === "2" &&
					leftOwners.every(
						(owner) => owner?.attributes["data-layout-column"] === "0",
					),
				issues,
				"A16_JUNCTION_LAYOUT",
				"execution-artifact must place artifact_links between its left-side owners and right-side artifacts",
			);
		}
		if (page.id === "foreign-key-catalog") {
			const groups = page.cells.filter(
				(cell) => cell.attributes["data-fk-group-page"],
			);
			const layoutColumns = new Set(
				groups.map((cell) => cell.attributes["data-layout-column"]),
			);
			const layoutX = new Set(groups.map((cell) => cell.geometry?.x));
			check(
				layoutColumns.size === 3 && layoutX.size === 3 && pageHeight <= 3_000,
				issues,
				"A16_FK_CATALOG_LAYOUT",
				`foreign-key catalog must use three readable columns (${pageWidth}x${pageHeight})`,
			);
		}
		if (page.id === "logical-reference-catalog") {
			const sources = page.cells.filter(
				(cell) => cell.attributes["data-logical-source-table"],
			);
			const layoutColumns = new Set(
				sources.map((cell) => cell.attributes["data-layout-column"]),
			);
			const layoutX = new Set(sources.map((cell) => cell.geometry?.x));
			check(
				layoutColumns.size === 2 && layoutX.size === 2 && pageHeight <= 1_800,
				issues,
				"A16_LOGICAL_CATALOG_LAYOUT",
				`logical-reference catalog must use two readable columns (${pageWidth}x${pageHeight})`,
			);
		}
		for (const cell of page.cells.filter(
			(cell) => cell.attributes.vertex === "1" || cell.attributes.edge === "1",
		)) {
			const font = Number(cell.attributes["data-font-size"]);
			const minimum = cell.attributes["data-page-note"] ? 13 : 12;
			check(
				Number.isFinite(font) && font >= minimum,
				issues,
				"A17_FONT_SIZE",
				`${page.id}.${cell.attributes.id} lacks readable font metadata`,
			);
			check(
				minimumNestedFont(cell.attributes.value ?? "") >= minimum,
				issues,
				"A17_NESTED_FONT_SIZE",
				`${page.id}.${cell.attributes.id} has nested visible text below ${minimum}px`,
			);
		}
		for (const cell of boxes) {
			const geometry = cell.geometry;
			if (!geometry) continue;
			check(
				geometry.x >= 20 &&
					geometry.y >= 20 &&
					geometry.x + geometry.width <= pageWidth - 20 &&
					geometry.y + geometry.height <= pageHeight - 20,
				issues,
				"A16_CLIPPING",
				`${page.id}.${cell.attributes.id} clips or overflows page bounds`,
			);
		}
		for (const child of page.cells.filter(
			(cell) => cell.attributes.edge !== "1" && cell.geometry,
		)) {
			const parent = page.cell_by_id.get(child.attributes.parent ?? "");
			if (!parent?.geometry || !child.geometry) continue;
			check(
				child.geometry.x >= 0 &&
					child.geometry.y >= 0 &&
					child.geometry.x + child.geometry.width <= parent.geometry.width &&
					child.geometry.y + child.geometry.height <= parent.geometry.height,
				issues,
				"A16_PARENT_CLIPPING",
				`${page.id}.${parent.attributes.id} clips child ${child.attributes.id}`,
			);
		}
		for (let leftIndex = 0; leftIndex < boxes.length; leftIndex += 1) {
			for (
				let rightIndex = leftIndex + 1;
				rightIndex < boxes.length;
				rightIndex += 1
			) {
				const left = boxes[leftIndex];
				const right = boxes[rightIndex];
				if (!left?.geometry || !right?.geometry) continue;
				check(
					!boxesOverlap(left.geometry, right.geometry),
					issues,
					"A15_BOX_OVERLAP",
					`${page.id}.${left.attributes.id} overlaps ${right.attributes.id}`,
				);
			}
		}
		const relationEdges = page.cells.filter(
			(cell) => cell.attributes["data-relation-kind"],
		);
		for (const edge of relationEdges.filter(
			(candidate) => candidate.attributes["data-relation-kind"] === "physical",
		)) {
			check(
				edge.attributes.value === "" &&
					edge.attributes["data-visible-label"] === "0" &&
					/^(?:P0[1-6]-FK\d{2})(?:\.\d+)?$/u.test(
						edge.attributes["data-edge-code"] ?? "",
					) &&
					geometryNode(edge)?.attributes.relative === "1" &&
					!Object.keys(edge.attributes).some((key) =>
						key.startsWith("data-label-"),
					),
				issues,
				"A15_LABEL_SUPPRESSION",
				`${page.id}.${edge.attributes.id} must keep a bounded FK code in metadata and suppress redundant visible edge text`,
			);
		}
		for (const edge of relationEdges) {
			const route = pointsFromRoute(edge.attributes["data-route"] ?? "");
			check(
				route.length >= 2 &&
					route.every(
						(point) => Number.isFinite(point.x) && Number.isFinite(point.y),
					),
				issues,
				"A12_EXPLICIT_ROUTE",
				`${page.id}.${edge.attributes.id} has no valid explicit route`,
			);
			if (route.length < 2) continue;
			const relationKind = edge.attributes["data-relation-kind"];
			const sourceSide =
				relationKind === "physical" &&
				edge.attributes["data-source-port-x"] === "0"
					? "left"
					: "right";
			const targetSide =
				relationKind === "physical" &&
				edge.attributes["data-target-port-x"] === "0"
					? "left"
					: "right";
			const expectedStart = absoluteFieldAnchor(
				page,
				edge.attributes.source ?? "",
				sourceSide,
			);
			const targetCell = page.cell_by_id.get(edge.attributes.target ?? "");
			const expectedEnd =
				relationKind === "physical"
					? absoluteFieldAnchor(page, edge.attributes.target ?? "", targetSide)
					: targetCell?.geometry
						? {
								x: targetCell.geometry.x,
								y: targetCell.geometry.y + targetCell.geometry.height / 2,
							}
						: undefined;
			check(
				pointEqual(route[0], expectedStart) &&
					pointEqual(route.at(-1), expectedEnd),
				issues,
				"A12_ROUTE_ENDPOINT",
				`${page.id}.${edge.attributes.id} route is not derived from actual cell geometry`,
			);
			const actualWaypoints = pointsFromCellWaypoints(edge);
			const expectedWaypoints = route.slice(1, -1);
			check(
				actualWaypoints.length === expectedWaypoints.length &&
					actualWaypoints.every((point, index) =>
						pointEqual(point, expectedWaypoints[index]),
					),
				issues,
				"A12_WAYPOINT_GEOMETRY",
				`${page.id}.${edge.attributes.id} metadata and actual mxGeometry waypoints differ`,
			);
			for (const point of route)
				check(
					point.x >= 0 &&
						point.y >= 0 &&
						point.x <= pageWidth &&
						point.y <= pageHeight,
					issues,
					"A16_EDGE_CLIPPING",
					`${page.id}.${edge.attributes.id} route leaves page bounds`,
				);
			const sourceParent = page.cell_by_id.get(edge.attributes.source ?? "")
				?.attributes.parent;
			const targetParent = page.cell_by_id.get(edge.attributes.target ?? "")
				?.attributes.parent;
			if (edge.attributes["data-relation-kind"] === "physical") {
				const sourceColumn = Number(
					page.cell_by_id.get(sourceParent ?? "")?.attributes[
						"data-layout-column"
					],
				);
				const targetColumn = Number(
					page.cell_by_id.get(targetParent ?? "")?.attributes[
						"data-layout-column"
					],
				);
				if (
					Number.isInteger(sourceColumn) &&
					Number.isInteger(targetColumn) &&
					sourceColumn !== targetColumn
				)
					check(
						(sourceColumn < targetColumn &&
							edge.attributes["data-source-port-x"] === "1" &&
							edge.attributes["data-target-port-x"] === "0") ||
							(sourceColumn > targetColumn &&
								edge.attributes["data-source-port-x"] === "0" &&
								edge.attributes["data-target-port-x"] === "1"),
						issues,
						"A12_INWARD_PORTS",
						`${page.id}.${edge.attributes.id} must connect different columns from their inward-facing field ports`,
					);
			}
			for (let index = 0; index < route.length - 1; index += 1) {
				const start = route[index];
				const end = route[index + 1];
				if (!start || !end) continue;
				for (const box of boxes) {
					if (
						box.attributes.id === sourceParent ||
						box.attributes.id === targetParent ||
						box.attributes.id === edge.attributes.target
					)
						continue;
					if (!box.geometry) continue;
					check(
						!segmentIntersectsInterior(start, end, box.geometry),
						issues,
						"A12_ROUTE_INTERSECTION",
						`${page.id}.${edge.attributes.id} intersects ${box.attributes.id}`,
					);
				}
			}
		}
	}
}

function htmlDataTags(source: string): Attributes[] {
	const tags: Attributes[] = [];
	const expression = /<[a-z][^>]*\bdata-[^>]*>/giu;
	for (
		let match = expression.exec(source);
		match;
		match = expression.exec(source)
	)
		tags.push(parseAttributes(match[0]));
	return tags;
}

function htmlElements(
	source: string,
	tag: string,
): { attributes: Attributes; body: string }[] {
	const elements: { attributes: Attributes; body: string }[] = [];
	const expression = new RegExp(
		`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`,
		"giu",
	);
	for (
		let match = expression.exec(source);
		match;
		match = expression.exec(source)
	)
		elements.push({
			attributes: parseAttributes(match[1] ?? ""),
			body: match[2] ?? "",
		});
	return elements;
}

function validatePreview(
	catalog: DatabaseCatalog,
	preview: string,
	issues: DatabaseErdVerificationIssue[],
): void {
	check(
		preview.includes("@generated by scripts/generateDatabaseDrawio.ts"),
		issues,
		"A19_PREVIEW_MARKER",
		"preview generated-by marker is absent",
	);
	const htmlRoot = parseAttributes(
		/<html\b([^>]*)>/iu.exec(preview)?.[1] ?? "",
	);
	check(
		htmlRoot["data-catalog-digest"] === catalog.digest,
		issues,
		"A01_PREVIEW_DIGEST",
		"preview Fresh catalog digest differs",
	);
	for (const [key, value] of Object.entries(catalog.totals))
		check(
			htmlRoot[`data-total-${key.replaceAll("_", "-")}`] === String(value),
			issues,
			"A02_PREVIEW_TOTAL",
			`preview total ${key} differs`,
		);
	const sectionIds = [
		...preview.matchAll(/<section\b[^>]*\bdata-page-id="([^"]+)"/gu),
	].map((match) => decodeEntities(match[1] ?? ""));
	const buttonIds = [
		...preview.matchAll(/<button\b[^>]*\bdata-page-target="([^"]+)"/gu),
	].map((match) => decodeEntities(match[1] ?? ""));
	const expectedPages = DATABASE_ERD_PAGES.map((page) => page.id);
	check(
		equalStrings(sectionIds, expectedPages) &&
			equalStrings(buttonIds, expectedPages),
		issues,
		"A11_PREVIEW_PAGES",
		"preview sections and bottom tabs must match ten page IDs/order",
	);
	check(
		preview.includes(".erd-tabs{position:fixed") &&
			preview.includes("event.key==='ArrowRight'") &&
			preview.includes("event.key==='ArrowLeft'") &&
			preview.includes("event.key==='Home'") &&
			preview.includes("event.key==='End'"),
		issues,
		"A25_PREVIEW_NAVIGATION",
		"preview lacks fixed bottom navigation or keyboard controls",
	);
	check(
		preview.includes("@media print{") &&
			preview.includes(".erd-tabs,.kbd-help{display:none!important}") &&
			preview.includes("break-after:page") &&
			preview.includes("page-break-inside:avoid") &&
			preview.includes(".entity{overflow:visible}") &&
			preview.includes(".catalog pre{overflow:visible"),
		issues,
		"A16_PREVIEW_PRINT",
		"preview lacks print-safe fixed-overlay, page-break or non-clipping rules",
	);
	const sections = htmlElements(preview, "section");
	for (const [index, page] of DATABASE_ERD_PAGES.entries()) {
		const section = sections.find(
			(candidate) => candidate.attributes["data-page-id"] === page.id,
		);
		check(
			Boolean(section) &&
				visibleHtmlText(section?.body ?? "").startsWith(
					`PAGE ${String(index + 1).padStart(2, "0")} / 09 ${page.title} ${
						page.description
					} Example ${page.example}`,
				),
			issues,
			"A02_VISIBLE_PREVIEW_PAGE",
			`preview ${page.id} visible heading/example differs from the model`,
		);
	}
	const tags = htmlDataTags(preview);
	const overviewTables = tags
		.map((tag) => tag["data-overview-table"])
		.filter((value): value is string => Boolean(value));
	check(
		equalStrings(
			[...overviewTables].sort(),
			catalog.tables.map((table) => table.name),
		),
		issues,
		"A11_PREVIEW_OVERVIEW",
		"preview overview table set differs",
	);
	for (const table of catalog.tables) {
		const overviewMatch = new RegExp(
			`<div\\s+data-overview-table="${table.name}">([\\s\\S]*?)</div>`,
			"u",
		).exec(preview);
		check(
			visibleHtmlText(overviewMatch?.[1] ?? "") ===
				`${table.name} ${TABLE_DESCRIPTIONS[table.name]}`,
			issues,
			"A02_VISIBLE_PREVIEW_OVERVIEW",
			`preview overview visible summary differs for ${table.name}`,
		);
	}
	const entityArticles = htmlElements(preview, "article").filter(
		(article) => article.attributes["data-entity-kind"] === "full",
	);
	for (const table of catalog.tables) {
		const entities = entityArticles.filter(
			(article) => article.attributes["data-table"] === table.name,
		);
		const expectedOccurrences = Object.values(FUNCTIONAL_PAGE_TABLES).filter(
			(tables) => tables.includes(table.name),
		).length;
		check(
			entities.length === expectedOccurrences &&
				entities.filter(
					(entity) => entity.attributes["data-entity-role"] === "normalized",
				).length === 1 &&
				entities.filter(
					(entity) =>
						entity.attributes["data-entity-role"] === "cross-page-repeat",
				).length ===
					expectedOccurrences - 1,
			issues,
			"A11_PREVIEW_ENTITY_ROLE",
			`preview ${table.name} normalized/repeat roles differ`,
		);
		for (const entity of entities) {
			const repeated =
				entity.attributes["data-entity-role"] === "cross-page-repeat";
			const header =
				/<header\b[^>]*>([\s\S]*?)<\/header>/iu.exec(entity.body)?.[1] ?? "";
			check(
				visibleHtmlText(header) ===
					`${table.name} ${
						repeated
							? "Repeated entity across pages / connectors only"
							: `${table.columns.length} fields · STRICT`
					} ${TABLE_DESCRIPTIONS[table.name]}`,
				issues,
				"A02_VISIBLE_PREVIEW_TABLE",
				`preview ${table.name} visible header/repeat cue differs`,
			);
		}
	}
	const previewFieldRows = htmlElements(preview, "tr").filter(
		(row) =>
			row.attributes["data-field-table"] && row.attributes["data-field-name"],
	);
	for (const table of catalog.tables)
		for (const column of table.columns) {
			const rows = previewFieldRows.filter(
				(row) =>
					row.attributes["data-field-table"] === table.name &&
					row.attributes["data-field-name"] === column.name,
			);
			const expectedOccurrences = Object.values(FUNCTIONAL_PAGE_TABLES).filter(
				(tables) => tables.includes(table.name),
			).length;
			check(
				rows.length === expectedOccurrences,
				issues,
				"A03_PREVIEW_FIELD",
				`preview field occurrence count differs for ${table.name}.${column.name}`,
			);
			for (const row of rows)
				check(
					visibleHtmlText(row.body) ===
						expectedFieldVisibleText(catalog, table, column, false),
					issues,
					"A02_VISIBLE_PREVIEW_FIELD",
					`preview visible field differs for ${table.name}.${column.name}`,
				);
		}
	const listItems = htmlElements(preview, "li");
	const previewPhysicalRows = listItems.filter(
		(item) => item.attributes["data-relation-kind"] === "physical",
	);
	const previewPhysicalKeys = new Set(
		previewPhysicalRows.map((item) => item.attributes["data-fk-key"] ?? ""),
	);
	check(
		equalStringSets(
			[...previewPhysicalKeys],
			catalog.foreign_keys.map((item) => item.key),
		),
		issues,
		"A05_PREVIEW_FK_SET",
		"preview physical FK set differs",
	);
	for (const foreignKey of catalog.foreign_keys) {
		const rows = previewPhysicalRows.filter(
			(row) => row.attributes["data-fk-key"] === foreignKey.key,
		);
		const edgeLabel = expectedPhysicalLabel(catalog, foreignKey);
		const expected = `${edgeLabel} · ${foreignKey.key} child ${foreignKey.child_min}..1 · parent 0..${
			foreignKey.parent_max
		} · ON UPDATE ${foreignKey.on_update} · ON DELETE ${foreignKey.on_delete}${
			foreignKey.unique_basis ? ` · UQ ${foreignKey.unique_basis}` : ""
		}${
			foreignKey.conditional_unique_predicate
				? ` · WHEN ${foreignKey.conditional_unique_predicate}`
				: ""
		}`;
		check(
			rows.length === 2 &&
				rows.every(
					(row) =>
						row.attributes["data-edge-label"] === edgeLabel &&
						visibleHtmlText(row.body) === expected,
				),
			issues,
			"A02_VISIBLE_PREVIEW_FK",
			`preview visible FK rows differ for ${foreignKey.key}`,
		);
	}
	const previewLogical = new Map(
		tags
			.filter((tag) =>
				["logical", "json"].includes(tag["data-relation-kind"] ?? ""),
			)
			.map((tag) => [
				tag["data-logical-key"] ?? "",
				tag["data-relation-kind"] ?? "",
			]),
	);
	for (const reference of LOGICAL_REFERENCES)
		check(
			previewLogical.get(reference.key) === reference.kind,
			issues,
			"A10_PREVIEW_LOGICAL",
			`preview logical reference ${reference.key} differs`,
		);
	const logicalArticles = htmlElements(preview, "article").filter((article) =>
		["logical", "json"].includes(
			article.attributes["data-relation-kind"] ?? "",
		),
	);
	for (const reference of LOGICAL_REFERENCES) {
		const article = logicalArticles.find(
			(candidate) => candidate.attributes["data-logical-key"] === reference.key,
		);
		check(
			visibleHtmlText(article?.body ?? "") ===
				`${reference.source_table}.${reference.source_columns.join(" + ")} ${
					reference.kind === "json" ? "JSON KEY" : "LOGICAL REF"
				} → ${reference.target} Authority: ${reference.authority} Rebuild: ${reference.rebuild_route}`,
			issues,
			"A10_VISIBLE_PREVIEW_LOGICAL",
			`preview visible logical row differs for ${reference.key}`,
		);
	}
	const constraintRows = listItems.filter(
		(item) => item.attributes["data-catalog-kind"],
	);
	const expectedConstraintKeys: string[] = [];
	for (const table of catalog.tables)
		for (const fact of constraintFactsForTable(table)) {
			const identity = `${fact.kind}|${table.name}|${fact.key}`;
			expectedConstraintKeys.push(identity);
			const rows = constraintRows.filter(
				(row) =>
					`${row.attributes["data-catalog-kind"]}|${row.attributes["data-table"]}|${
						row.attributes["data-key"]
					}` === identity,
			);
			check(
				rows.length === 1 &&
					visibleHtmlText(rows[0]?.body ?? "") === normalizedText(fact.detail),
				issues,
				"A08_VISIBLE_PREVIEW_CONSTRAINT",
				`preview visible constraint differs for ${identity}`,
			);
		}
	check(
		constraintRows.length === expectedConstraintKeys.length,
		issues,
		"A08_PREVIEW_CONSTRAINT_SET",
		"preview must visibly expose every exact constraint fact once",
	);
}

export function verifyDatabaseErdArtifacts(input: {
	catalog: DatabaseCatalog;
	drawio: string;
	preview: string;
}): DatabaseErdVerificationReport {
	const { catalog, drawio, preview } = input;
	assertExpectedDatabaseCatalogTotals(catalog);
	assertDatabaseErdModel(catalog);
	const issues: DatabaseErdVerificationIssue[] = [];
	const expected = generateDatabaseErdArtifacts(catalog);
	check(
		drawio === expected.drawio,
		issues,
		"A22_DRAWIO_CLOSED_WORLD",
		"draw.io bytes differ from the deterministic Fresh/model artifact",
	);
	check(
		preview === expected.preview,
		issues,
		"A16_PREVIEW_CLOSED_WORLD",
		"preview bytes differ from the deterministic Fresh/model artifact",
	);
	const parsedDrawio = parseDrawio(drawio, issues);
	const root = parsedDrawio.root?.attributes ?? {};
	check(
		root.compressed === "false",
		issues,
		"A22_UNCOMPRESSED",
		"draw.io must be uncompressed XML",
	);
	check(
		root["data-catalog-digest"] === catalog.digest,
		issues,
		"A01_CATALOG_DIGEST",
		"draw.io Fresh catalog digest differs",
	);
	for (const [key, value] of Object.entries(catalog.totals))
		check(
			root[`data-total-${key.replaceAll("_", "-")}`] === String(value),
			issues,
			"A02_TOTAL",
			`draw.io total ${key} differs`,
		);
	const pages = parsedDrawio.pages;
	validatePagesAndFields(catalog, pages, issues);
	validatePhysicalRelations(catalog, pages, issues);
	validateCatalogsAndLogicalRefs(catalog, pages, issues);
	validateGeometry(pages, issues);
	validatePreview(catalog, preview, issues);
	check(
		!drawio.includes("GraphVersion") && !drawio.includes("TeammateRevision"),
		issues,
		"A03_LEGACY_ENTITY",
		"generated ER contains a deleted legacy entity name",
	);
	if (issues.length > 0) throw new DatabaseErdVerificationError(issues);
	return {
		status: "verified",
		page_count: pages.length,
		table_count: catalog.totals.tables,
		column_count: catalog.totals.columns,
		foreign_key_constraints: catalog.totals.foreign_key_constraints,
		foreign_key_endpoints: catalog.totals.foreign_key_endpoints,
		constraint_items:
			catalog.totals.indexes +
			catalog.totals.checks +
			catalog.totals.defaults +
			catalog.totals.triggers,
		logical_references: LOGICAL_REFERENCES.length,
		catalog_digest: catalog.digest,
	};
}

export async function verifyGeneratedDatabaseErdFiles(): Promise<DatabaseErdVerificationReport> {
	const catalog = await loadDatabaseCatalog();
	return verifyDatabaseErdArtifacts({
		catalog,
		drawio: readFileSync(DATABASE_ERD_DRAWIO_PATH, "utf8"),
		preview: readFileSync(DATABASE_ERD_PREVIEW_PATH, "utf8"),
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await verifyGeneratedDatabaseErdFiles()));
