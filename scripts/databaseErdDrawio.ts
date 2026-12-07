import type {
	DatabaseCatalog,
	DatabaseCatalogColumn,
	DatabaseCatalogForeignKey,
	DatabaseCatalogTable,
} from "./databaseErdCatalog";
import {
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
	TABLE_DOMAINS,
} from "./databaseErdModel";
import {
	COLUMN_X,
	CONTENT_Y,
	type Entity,
	FUNCTIONAL_ENTITY_PLACEMENTS,
	FUNCTIONAL_PAGE_WIDTH,
	GAP,
	HEADER,
	type LayoutColumn,
	type Point,
	type PortSide,
	ROW,
	W,
	anchorFor,
	physicalRelationshipCode,
	portX,
	routePhysicalRelationship,
} from "./databaseErdLayout";

function esc(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll("\n", "&#xa;")
		.replaceAll("\r", "&#xd;")
		.replaceAll("\t", "&#x9;");
}

export function html(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function attrs(values: Record<string, unknown>): string {
	return Object.entries(values)
		.filter(([, value]) => value !== undefined && value !== null)
		.map(([key, value]) => ` ${key}="${esc(value)}"`)
		.join("");
}

function idPart(value: string): string {
	return value.replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
}

export function fullFieldCellId(
	page: DatabaseErdPageId,
	table: string,
	column: string,
): string {
	return `p_${page}__t_${table}__c_${column}`;
}

export function stubFieldCellId(
	page: DatabaseErdPageId,
	table: string,
	column: string,
): string {
	return `p_${page}__stub_${table}__c_${column}`;
}

function fullTableId(page: DatabaseErdPageId, table: string): string {
	return `p_${page}__t_${table}`;
}

function stubTableId(page: DatabaseErdPageId, table: string): string {
	return `p_${page}__stub_${table}`;
}

export function detailPage(table: string): DatabaseErdPageId {
	for (const [page, tables] of Object.entries(FUNCTIONAL_PAGE_TABLES))
		if (tables.includes(table)) return page as DatabaseErdPageId;
	throw new Error(`No ER detail page owns ${table}`);
}

function pageNote(
	pageId: DatabaseErdPageId,
	geometry: { x: number; width: number } = { x: 180, width: 1320 },
): string {
	const page = DATABASE_ERD_PAGES.find((item) => item.id === pageId);
	if (!page) throw new Error(`Unknown page ${pageId}`);
	const value = `<div style="font-family:Inter,Arial,sans-serif;text-align:left"><div style="font-size:24px;font-weight:700">${html(page.title)}</div><div style="font-size:14px;color:#334155;margin-top:8px">${html(page.description)}</div><div style="font-size:13px;color:#155e75;margin-top:8px"><b>Example</b> ${html(page.example)}</div><div style="font-size:13px;color:#475569;margin-top:8px">Solid blue Crow’s Foot = SQLite FK; dashed purple = LOGICAL REF; dotted amber = JSON KEY. All physical FKs use ON DELETE RESTRICT and connect directly to field rows; see page 06 for FK numbers.</div></div>`;
	return `<mxCell${attrs({
		id: `p_${pageId}__page_note`,
		value,
		style:
			"rounded=0;whiteSpace=wrap;html=1;fillColor=#f8fafc;strokeColor=#94a3b8;fontSize=14;spacing=16;verticalAlign=top;align=left;",
		vertex: 1,
		parent: 1,
		"data-page-note": pageId,
		"data-collision-box": 1,
		"data-font-size": 13,
	})}><mxGeometry x="${geometry.x}" y="46" width="${geometry.width}" height="154" as="geometry"/></mxCell>`;
}

export function badges(
	catalog: DatabaseCatalog,
	table: DatabaseCatalogTable,
	column: DatabaseCatalogColumn,
): string[] {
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
				foreignKey.source_table === table.name &&
				foreignKey.endpoints.some(
					(endpoint) => endpoint.source_column === column.name,
				),
		)
	)
		result.push("FK");
	const uniqueIndexes = table.indexes.filter(
		(index) =>
			index.unique &&
			index.origin !== "pk" &&
			index.fields.some((field) => field.is_key && field.name === column.name),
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
			reference.source_table === table.name &&
			reference.source_columns.includes(column.name)
		)
			result.push(reference.kind === "json" ? "JSON KEY" : "LOGICAL");
	return [...new Set(result)];
}

function fieldValue(
	catalog: DatabaseCatalog,
	table: DatabaseCatalogTable,
	column: DatabaseCatalogColumn,
	stub: boolean,
): string {
	const badgeHtml = badges(catalog, table, column)
		.map(
			(badge) =>
				`<span style="border:1px solid #94a3b8;background:#eef2ff;color:#3730a3;padding:1px 5px;margin-right:4px;font-size:12px">${html(badge)}</span>`,
		)
		.join("");
	const type = `${column.type}${column.not_null ? " NOT NULL" : " NULL"}${
		column.default_sql === null ? "" : ` DEFAULT ${column.default_sql}`
	}`;
	return `<div style="font-family:Inter,Arial,sans-serif;text-align:left;white-space:nowrap"><b style="font-size:13px">${html(column.name)}</b> ${badgeHtml}<span style="float:right;font-size:12px;color:#475569">${html(type)}</span>${
		stub
			? ""
			: `<br><span style="font-size:12px;color:#64748b">${html(describeColumn(table, column))}</span>`
	}</div>`;
}

function entity(
	catalog: DatabaseCatalog,
	page: DatabaseErdPageId,
	table: DatabaseCatalogTable,
	kind: "full" | "stub",
	columns: readonly DatabaseCatalogColumn[],
	x: number,
	y: number,
	layoutColumn: LayoutColumn,
): { xml: string; entity: Entity } {
	const id =
		kind === "full"
			? fullTableId(page, table.name)
			: stubTableId(page, table.name);
	const height = HEADER + columns.length * ROW;
	const description = TABLE_DESCRIPTIONS[table.name] ?? table.name;
	const repeatedFullEntity = kind === "full" && page !== detailPage(table.name);
	const junctionEntity =
		kind === "full" &&
		page === "execution-artifact" &&
		table.name === "artifact_links";
	const header = `<div style="text-align:left"><b style="font-size:17px">${html(table.name)}</b><span style="float:right;font-size:12px;color:#475569">${
		junctionEntity
			? `${table.columns.length} fields · Association / junction table`
			: kind === "full"
			? repeatedFullEntity
				? `${table.columns.length} fields · Repeated entity across pages / connectors only`
				: `${table.columns.length} fields · STRICT`
			: `Cross-page reference · ${html(detailPage(table.name))}`
	}</span><br><span style="font-size:12px;color:#475569">${html(description)}</span></div>`;
	const parts = [
		`<mxCell${attrs({
			id,
			value: header,
			style: `shape=table;childLayout=tableLayout;recursiveResize=0;collapsible=0;rounded=0;whiteSpace=wrap;html=1;fillColor=${
				junctionEntity ? "#ecfeff" : kind === "full" ? "#ffffff" : "#f8fafc"
			};strokeColor=${kind === "full" ? "#334155" : "#94a3b8"};strokeWidth=${
				kind === "full" ? 2 : 1
			};dashed=${kind === "stub" ? 1 : 0};fontSize=14;spacing=12;verticalAlign=top;align=left;`,
			vertex: 1,
			parent: 1,
			"data-page": page,
			"data-entity-kind": kind,
			"data-entity-role":
				junctionEntity
					? "junction"
					: kind === "stub"
					? "cross-page-stub"
					: repeatedFullEntity
						? "cross-page-repeat"
						: "normalized",
			"data-table": table.name,
			"data-description": description,
			"data-strict": table.strict ? 1 : 0,
			"data-collision-box": 1,
			"data-font-size": 12,
			"data-layout-column": layoutColumn,
		})}><mxGeometry${attrs({ x, y, width: W, height, as: "geometry" })}/></mxCell>`,
	];
	const columnIds = new Map<string, string>();
	const columnAnchors = new Map<
		string,
		{ left: Point; right: Point }
	>();
	columns.forEach((column, index) => {
		const rowId =
			kind === "full"
				? fullFieldCellId(page, table.name, column.name)
				: stubFieldCellId(page, table.name, column.name);
		columnIds.set(column.name, rowId);
		const anchorY = y + HEADER + index * ROW + ROW / 2;
		columnAnchors.set(column.name, {
			left: { x, y: anchorY },
			right: { x: x + W, y: anchorY },
		});
		parts.push(
			`<mxCell${attrs({
				id: rowId,
				value: fieldValue(catalog, table, column, kind === "stub"),
				style:
					"shape=tableRow;horizontal=1;startSize=0;fillColor=none;strokeColor=#cbd5e1;fontSize=12;align=left;verticalAlign=middle;spacingLeft=10;spacingRight=10;html=1;whiteSpace=wrap;",
				vertex: 1,
				parent: id,
				"data-field-table": table.name,
				"data-field-name": column.name,
				"data-field-type": column.type,
				"data-field-not-null": column.not_null ? 1 : 0,
				"data-field-default": column.default_sql ?? "∅",
				"data-field-pk": column.primary_key_ordinal,
				"data-field-hidden": column.hidden,
				"data-field-comment": describeColumn(table, column),
				"data-field-badges": badges(catalog, table, column).join("|"),
				"data-font-size": 12,
			})}><mxGeometry${attrs({
				y: HEADER + index * ROW,
				width: W,
				height: ROW,
				as: "geometry",
			})}/></mxCell>`,
		);
	});
	return {
		xml: parts.join(""),
		entity: {
			table,
			id,
			box: { x, y, width: W, height },
			layout_column: layoutColumn,
			column_ids: columnIds,
			column_anchors: columnAnchors,
		},
	};
}

function physicalEdge(
	page: DatabaseErdPageId,
	foreignKey: DatabaseCatalogForeignKey,
	endpointIndex: number,
	source: Entity,
	target: Entity,
	route: readonly Point[],
	sourceSide: PortSide,
	targetSide: PortSide,
	edgeCode: string,
): string {
	const endpoint = foreignKey.endpoints[endpointIndex];
	if (!endpoint)
		throw new Error(`Missing FK endpoint ${foreignKey.key}:${endpointIndex}`);
	const sourceId = source.column_ids.get(endpoint.source_column);
	const targetId = target.column_ids.get(endpoint.target_column);
	const start = anchorFor(source, endpoint.source_column, sourceSide);
	const end = anchorFor(target, endpoint.target_column, targetSide);
	if (!sourceId || !targetId || !start || !end)
		throw new Error(
			`Cannot resolve exact FK row endpoint ${foreignKey.key}:${endpoint.sequence}`,
		);
	const sourceIds = foreignKey.endpoints.map((item) =>
		source.column_ids.get(item.source_column),
	);
	const targetIds = foreignKey.endpoints.map((item) =>
		target.column_ids.get(item.target_column),
	);
	if (sourceIds.some((id) => !id) || targetIds.some((id) => !id))
		throw new Error(`Cannot resolve ordered FK tuple ${foreignKey.key}`);
	const sourcePortX = portX(sourceSide);
	const targetPortX = portX(targetSide);
	const primaryEndpoint = endpointIndex === 0;
	return `<mxCell${attrs({
		id: `p_${page}__fk_${idPart(foreignKey.key)}__e${endpoint.sequence}`,
		value: "",
		style: `edgeStyle=orthogonalEdgeStyle;orthogonalLoop=1;rounded=0;html=1;strokeColor=#2563eb;strokeWidth=${
			primaryEndpoint ? 2 : 1
		};startArrow=${
			primaryEndpoint
				? foreignKey.parent_max === "many"
					? "ERzeroToMany"
					: "ERzeroToOne"
				: "none"
		};startFill=0;endArrow=${
			primaryEndpoint
				? foreignKey.child_min === 1
					? "ERone"
					: "ERzeroToOne"
				: "none"
		};endFill=0;jettySize=auto;jumpStyle=arc;jumpSize=8;labelBackgroundColor=#f8fafc;fontSize=12;exitX=${sourcePortX};exitY=0.5;exitDx=0;exitDy=0;entryX=${targetPortX};entryY=0.5;entryDx=0;entryDy=0;`,
		edge: 1,
		parent: 1,
		source: sourceId,
		target: targetId,
		"data-page": page,
		"data-relation-kind": "physical",
		"data-fk-key": foreignKey.key,
		"data-edge-code": edgeCode,
		"data-visible-label": 0,
		"data-fk-sequence": endpoint.sequence,
		"data-source-table": foreignKey.source_table,
		"data-source-column": endpoint.source_column,
		"data-target-table": foreignKey.target_table,
		"data-target-column": endpoint.target_column,
		"data-source-port-x": sourcePortX,
		"data-target-port-x": targetPortX,
		"data-source-cell-ids": sourceIds.join("|"),
		"data-target-cell-ids": targetIds.join("|"),
		"data-on-update": foreignKey.on_update,
		"data-on-delete": foreignKey.on_delete,
		"data-match": foreignKey.match,
		"data-child-min": foreignKey.child_min,
		"data-child-max": foreignKey.child_max,
		"data-parent-min": foreignKey.parent_min,
		"data-parent-max": foreignKey.parent_max,
		"data-unique-basis": foreignKey.unique_basis ?? "∅",
		"data-conditional-predicate":
			foreignKey.conditional_unique_predicate ?? "∅",
		"data-route": route.map((point) => `${point.x},${point.y}`).join(";"),
		"data-font-size": 12,
	})}><mxGeometry relative="1" as="geometry"><Array as="points">${route
		.slice(1, -1)
		.map((point) => `<mxPoint x="${point.x}" y="${point.y}"/>`)
		.join("")}</Array></mxGeometry></mxCell>`;
}

function functionalPage(
	catalog: DatabaseCatalog,
	page: DatabaseErdPageId,
): { xml: string; width: number; height: number } {
	const tableByName = new Map(
		catalog.tables.map((table) => [table.name, table]),
	);
	const fullNames = FUNCTIONAL_PAGE_TABLES[page];
	const foreignKeys = catalog.foreign_keys.filter(
		(foreignKey) => physicalPageForForeignKey(foreignKey) === page,
	);
	const stubColumns = new Map<string, Set<string>>();
	for (const foreignKey of foreignKeys) {
		if (fullNames.includes(foreignKey.target_table)) continue;
		const columns =
			stubColumns.get(foreignKey.target_table) ?? new Set<string>();
		for (const endpoint of foreignKey.endpoints)
			columns.add(endpoint.target_column);
		stubColumns.set(foreignKey.target_table, columns);
	}
	const parts = [
		pageNote(page, { x: COLUMN_X[0], width: COLUMN_X[2] + W - COLUMN_X[0] }),
	];
	const entities = new Map<string, Entity>();
	const placements = FUNCTIONAL_ENTITY_PLACEMENTS[page];
	if (!placements) throw new Error(`Missing ER placement plan for ${page}`);
	const renderEntity = (
		tableName: string,
		kind: "full" | "stub",
		columns: readonly DatabaseCatalogColumn[],
	): void => {
		const table = tableByName.get(tableName);
		if (!table) throw new Error(`Unknown ER table ${tableName}`);
		const placement = placements[tableName];
		if (!placement)
			throw new Error(`Missing ER placement for ${page}.${tableName}`);
		const [layoutColumn, y] = placement;
		const rendered = entity(
			catalog,
			page,
			table,
			kind,
			columns,
			COLUMN_X[layoutColumn],
			y,
			layoutColumn,
		);
		parts.push(rendered.xml);
		entities.set(tableName, rendered.entity);
	};
	for (const tableName of fullNames) {
		const table = tableByName.get(tableName);
		if (!table) throw new Error(`Unknown full ER table ${tableName}`);
		renderEntity(tableName, "full", table.columns);
	}
	for (const [tableName, names] of [...stubColumns].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const table = tableByName.get(tableName);
		if (!table) throw new Error(`Unknown ER stub table ${tableName}`);
		renderEntity(
			tableName,
			"stub",
			table.columns.filter((column) => names.has(column.name)),
		);
	}
	const unexpectedPlacements = Object.keys(placements).filter(
		(tableName) => !entities.has(tableName),
	);
	if (unexpectedPlacements.length > 0)
		throw new Error(
			`Unused ER placements for ${page}: ${unexpectedPlacements.join(", ")}`,
		);
	const entityList = [...entities.values()];
	const contentBottom = Math.max(
		...entityList.map((candidate) => candidate.box.y + candidate.box.height),
	);
	const usedRoutes: Point[][] = [];
	let endpointOrdinal = 0;
	for (const [foreignKeyOrdinal, foreignKey] of foreignKeys.entries()) {
		const source = entities.get(foreignKey.source_table);
		const target = entities.get(foreignKey.target_table);
		if (!source || !target)
			throw new Error(`ER page ${page} is missing ${foreignKey.key}`);
		for (let index = 0; index < foreignKey.endpoints.length; index += 1) {
			const code = physicalRelationshipCode(page, foreignKeyOrdinal);
			const edgeCode =
				index === 0 ? code : `${code}.${index + 1}`;
			const endpoint = foreignKey.endpoints[index];
			if (!endpoint)
				throw new Error(`Missing FK endpoint ${foreignKey.key}:${index}`);
			const routed = routePhysicalRelationship({
				source,
				target,
				sourceColumn: endpoint.source_column,
				targetColumn: endpoint.target_column,
				endpointOrdinal,
				entities: entityList,
				usedRoutes,
				contentBottom,
			});
			parts.push(
				physicalEdge(
					page,
					foreignKey,
					index,
					source,
					target,
					routed.route,
					routed.sourceSide,
					routed.targetSide,
					edgeCode,
				),
			);
			usedRoutes.push(routed.route);
			endpointOrdinal += 1;
		}
	}
	const routeBottom = Math.max(
		contentBottom,
		...usedRoutes.flat().map((point) => point.y),
	);
	return {
		xml: parts.join(""),
		width: FUNCTIONAL_PAGE_WIDTH,
		height: routeBottom + 70,
	};
}

function overviewPage(catalog: DatabaseCatalog): {
	xml: string;
	width: number;
	height: number;
} {
	const parts = [pageNote("overview")];
	const domains = [...new Set(Object.values(TABLE_DOMAINS))];
	const cardWidth = 1420;
	const gapX = 70;
	const columnY = [250, 250];
	let maxBottom = 250;
	domains.forEach((domain, domainIndex) => {
		const tables = catalog.tables.filter(
			(table) => TABLE_DOMAINS[table.name] === domain,
		);
		const column = domainIndex % 2;
		const x = 120 + column * (cardWidth + gapX);
		const y = columnY[column] ?? 250;
		const height = 64 + tables.length * 78;
		maxBottom = Math.max(maxBottom, y + height);
		columnY[column] = y + height + 42;
		const parent = `p_overview__domain_${idPart(domain)}`;
		parts.push(
			`<mxCell${attrs({
				id: parent,
				value: `<div style="font-size:18px;font-weight:700;text-align:left">${html(domain)}</div>`,
				style:
					"shape=table;childLayout=tableLayout;recursiveResize=0;collapsible=0;rounded=0;whiteSpace=wrap;html=1;fillColor=#ffffff;strokeColor=#334155;strokeWidth=2;fontSize=16;spacing=14;align=left;",
				vertex: 1,
				parent: 1,
				"data-domain": domain,
				"data-collision-box": 1,
				"data-font-size": 14,
			})}><mxGeometry${attrs({ x, y, width: cardWidth, height, as: "geometry" })}/></mxCell>`,
		);
		tables.forEach((table, index) => {
			parts.push(
				`<mxCell${attrs({
					id: `p_overview__table_${table.name}`,
					value: `<div style="text-align:left"><b style="font-size:14px">${html(table.name)}</b><span style="float:right;color:#475569">${table.columns.length} fields</span><br><span style="font-size:12px;color:#64748b">${html(TABLE_DESCRIPTIONS[table.name] ?? table.name)}</span></div>`,
					style:
						"shape=tableRow;horizontal=1;startSize=0;fillColor=none;strokeColor=#cbd5e1;fontSize=12;spacing=10;align=left;html=1;whiteSpace=wrap;",
					vertex: 1,
					parent,
					"data-overview-table": table.name,
					"data-domain": domain,
					"data-font-size": 12,
				})}><mxGeometry y="${64 + index * 78}" width="${cardWidth}" height="78" as="geometry"/></mxCell>`,
			);
		});
	});
	const noteY = maxBottom + 60;
	parts.push(
		`<mxCell${attrs({
			id: "p_overview__sqlite_type_note",
			value:
				'<div style="text-align:left;font-size:13px;line-height:1.55"><b>SQLite type mapping</b><br>Opaque IDs use TEXT (SQLite has no UUID class); UTC RFC3339 times use TEXT; JSON is TEXT constrained by json_valid; boolean/enum use INTEGER/TEXT plus CHECK. Only Artifact.inline_bytes uses BLOB. event_seq and artifact_link_id are INTEGER PRIMARY KEY rowid aliases. There is no REAL, NUMERIC, native timestamp/enum/array, JSON affinity, generated column, view, migration table or cascade. All 42 tables are STRICT.</div>',
			style:
				"rounded=0;whiteSpace=wrap;html=1;fillColor=#ecfeff;strokeColor=#0891b2;fontSize=13;spacing=16;align=left;verticalAlign=top;",
			vertex: 1,
			parent: 1,
			"data-type-note": 1,
			"data-collision-box": 1,
			"data-font-size": 13,
		})}><mxGeometry x="120" y="${noteY}" width="2910" height="150" as="geometry"/></mxCell>`,
	);
	return { xml: parts.join(""), width: 3150, height: noteY + 200 };
}

function tupleIds(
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

/** The most FK rows one card of the foreign-key catalog holds; a page with more is split into equal consecutive cards. */
const FK_CATALOG_CARD_ROWS = 24;

function foreignKeyCatalog(catalog: DatabaseCatalog): {
	xml: string;
	width: number;
	height: number;
} {
	const cardWidth = 1280;
	const rowHeight = 66;
	const cardX = [120, 1460, 2800] as const;
	const columnY = [CONTENT_Y, CONTENT_Y, CONTENT_Y];
	const parts = [pageNote("foreign-key-catalog", { x: cardX[0], width: 3960 })];
	// Place the tallest cards first, then fill the shortest column. Adding another
	// schema owner must not leave a late large card stranded below small groups.
	const cards = Object.entries(EXPECTED_PHYSICAL_FK_COUNTS).flatMap(([owner, expected]) => {
		const foreignKeys = catalog.foreign_keys.filter(key => physicalPageForForeignKey(key) === owner);
		if (foreignKeys.length !== expected) throw new Error(`FK count changed for ${owner}`);
		const chunkCount = Math.ceil(foreignKeys.length / FK_CATALOG_CARD_ROWS);
		return Array.from({ length: chunkCount }, (_, chunk) => {
			const first = chunk * FK_CATALOG_CARD_ROWS;
			return { owner, foreignKeys, chunkCount, chunk, first, cardKeys: foreignKeys.slice(first, first + FK_CATALOG_CARD_ROWS) };
		});
	}).sort((left, right) => right.cardKeys.length - left.cardKeys.length);
	for (const { owner, foreignKeys, chunkCount, chunk, first, cardKeys } of cards) {
		const layoutColumn = columnY.indexOf(Math.min(...columnY));
		const x = cardX[layoutColumn] ?? cardX[0];
		const y = columnY[layoutColumn] ?? CONTENT_Y;
		const parent = `p_foreign-key-catalog__group_${owner}${chunkCount > 1 ? `_part${chunk + 1}` : ""}`;
		const height = 58 + cardKeys.length * rowHeight;
		parts.push(
			`<mxCell${attrs({
				id: parent,
				value: `<div style="font-size:17px;font-weight:700;text-align:left">${html(owner)} · ${foreignKeys.length} FK constraints${chunkCount > 1 ? ` (part ${chunk + 1}/${chunkCount}: ${cardKeys.length})` : ""}</div>`,
				style:
					"shape=table;childLayout=tableLayout;recursiveResize=0;collapsible=0;rounded=0;whiteSpace=wrap;html=1;fillColor=#eff6ff;strokeColor=#2563eb;strokeWidth=2;fontSize=14;spacing=12;align=left;",
				vertex: 1,
				parent: 1,
				"data-fk-group-page": owner,
				"data-fk-group-count": foreignKeys.length,
				"data-fk-group-part": chunk + 1,
				"data-layout-column": layoutColumn,
				"data-collision-box": 1,
				"data-font-size": 12,
			})}><mxGeometry x="${x}" y="${y}" width="${cardWidth}" height="${height}" as="geometry"/></mxCell>`,
		);
		cardKeys.forEach((foreignKey, cardIndex) => {
			const index = first + cardIndex;
			const edgeLabel = physicalRelationshipCode(
				owner as DatabaseErdPageId,
				index,
			);
			const sourceColumns = foreignKey.endpoints
				.map((item) => item.source_column)
				.join(", ");
			const targetColumns = foreignKey.endpoints
				.map((item) => item.target_column)
				.join(", ");
			const value = `<div style="text-align:left"><b>${html(edgeLabel)} · ${html(
				foreignKey.source_table,
			)}(${html(
				sourceColumns,
			)}) → ${html(foreignKey.target_table)}(${html(targetColumns)})</b><br><span style="font-size:12px;color:#475569">child ${foreignKey.child_min}..1 · parent 0..${html(
				foreignKey.parent_max,
			)} · UPDATE ${html(foreignKey.on_update)} · DELETE ${html(
				foreignKey.on_delete,
			)} · UQ ${html(foreignKey.unique_basis ?? "none")}${
				foreignKey.conditional_unique_predicate
					? ` WHEN ${html(foreignKey.conditional_unique_predicate)}`
					: ""
			}</span></div>`;
			parts.push(
				`<mxCell${attrs({
					id: `p_foreign-key-catalog__fk_${idPart(foreignKey.key)}`,
					value,
					style:
						"shape=tableRow;horizontal=1;startSize=0;fillColor=#ffffff;strokeColor=#bfdbfe;fontSize=12;spacing=9;align=left;html=1;whiteSpace=wrap;",
					vertex: 1,
					parent,
					"data-catalog-kind": "foreign-key",
					"data-fk-key": foreignKey.key,
					"data-edge-label": edgeLabel,
					"data-page-owner": owner,
					"data-source-table": foreignKey.source_table,
					"data-source-columns": sourceColumns,
					"data-target-table": foreignKey.target_table,
					"data-target-columns": targetColumns,
					"data-source-cell-ids": tupleIds(foreignKey, "source").join("|"),
					"data-target-cell-ids": tupleIds(foreignKey, "target").join("|"),
					"data-on-update": foreignKey.on_update,
					"data-on-delete": foreignKey.on_delete,
					"data-child-min": foreignKey.child_min,
					"data-parent-max": foreignKey.parent_max,
					"data-unique-basis": foreignKey.unique_basis ?? "∅",
					"data-conditional-predicate":
						foreignKey.conditional_unique_predicate ?? "∅",
					"data-font-size": 12,
				})}><mxGeometry y="${58 + cardIndex * rowHeight}" width="${cardWidth}" height="${rowHeight}" as="geometry"/></mxCell>`,
			);
		});
		columnY[layoutColumn] = y + height + GAP;
	}
	return {
		xml: parts.join(""),
		width: 4200,
		height: Math.max(...columnY) - GAP + 40,
	};
}

type ConstraintItem = {
	kind: "index" | "check" | "default" | "trigger";
	table: string;
	key: string;
	text: string;
	metadata: Record<string, unknown>;
};

function constraintItems(catalog: DatabaseCatalog): ConstraintItem[] {
	const items: ConstraintItem[] = [];
	for (const table of catalog.tables) {
		const presentation = new Map(
			constraintFactsForTable(table).map((fact) => [
				`${fact.kind}|${fact.key}`,
				fact.detail,
			]),
		);
		for (const index of table.indexes) {
			items.push({
				kind: "index",
				table: table.name,
				key: index.name,
				text: presentation.get(`index|${index.name}`) ?? "",
				metadata: {
					"data-index-unique": index.unique ? 1 : 0,
					"data-index-origin": index.origin,
					"data-index-partial": index.partial ? 1 : 0,
					"data-index-fields": JSON.stringify(index.fields),
					"data-sql": index.sql ?? "∅",
				},
			});
		}
		for (const check of table.checks)
			items.push({
				kind: "check",
				table: table.name,
				key: String(check.ordinal),
				text: presentation.get(`check|${check.ordinal}`) ?? "",
				metadata: { "data-expression": check.expression },
			});
		for (const column of table.columns.filter(
			(candidate) => candidate.default_sql !== null,
		))
			items.push({
				kind: "default",
				table: table.name,
				key: column.name,
				text: presentation.get(`default|${column.name}`) ?? "",
				metadata: { "data-default-sql": column.default_sql },
			});
		for (const trigger of table.triggers)
			items.push({
				kind: "trigger",
				table: table.name,
				key: trigger.name,
				text: presentation.get(`trigger|${trigger.name}`) ?? "",
				metadata: {
					"data-sql": trigger.sql,
					"data-invariant-class": classifyTriggerInvariant(trigger),
				},
			});
	}
	return items;
}

function constraintCatalog(catalog: DatabaseCatalog): {
	xml: string;
	width: number;
	height: number;
} {
	const parts = [pageNote("constraint-catalog")];
	const items = constraintItems(catalog);
	const domains = [...new Set(Object.values(TABLE_DOMAINS))];
	const columnY = [CONTENT_Y, CONTENT_Y];
	const cardWidth = 1420;
	const rowHeight = 96;
	domains.forEach((domain, domainIndex) => {
		const column = domainIndex % 2;
		const x = 120 + column * (cardWidth + 70);
		const y = columnY[column] ?? CONTENT_Y;
		const tables = catalog.tables.filter(
			(table) => TABLE_DOMAINS[table.name] === domain,
		);
		const height = 64 + tables.length * rowHeight;
		const parent = `p_constraint-catalog__domain_${idPart(domain)}`;
		parts.push(
			`<mxCell${attrs({
				id: parent,
				value: `<div style="font-size:18px;font-weight:700;text-align:left">${html(domain)}</div>`,
				style:
					"shape=table;childLayout=tableLayout;recursiveResize=0;collapsible=0;rounded=0;whiteSpace=wrap;html=1;fillColor=#ffffff;strokeColor=#334155;strokeWidth=2;fontSize=14;spacing=12;align=left;",
				vertex: 1,
				parent: 1,
				"data-constraint-domain": domain,
				"data-collision-box": 1,
				"data-font-size": 14,
			})}><mxGeometry${attrs({ x, y, width: cardWidth, height, as: "geometry" })}/></mxCell>`,
		);
		tables.forEach((table, tableIndex) => {
			const defaults = table.columns.filter(
				(column) => column.default_sql !== null,
			);
			const indexNames = table.indexes.map((index) => index.name);
			const triggerNames = table.triggers.map((trigger) => trigger.name);
			const indexSummary =
				indexNames.length <= 3
					? indexNames.join(", ")
					: `${indexNames.slice(0, 3).join(", ")} …`;
			const triggerSummary =
				triggerNames.length === 0
					? "none"
					: triggerNames.length <= 2
						? triggerNames.join(", ")
						: `${triggerNames.slice(0, 2).join(", ")} …`;
			const summaryId = `p_constraint-catalog__summary_${table.name}`;
			const summaryLabel = `<div style="text-align:left"><b style="font-size:14px">${html(
				table.name,
			)}</b><span style="float:right">${table.indexes.length} IDX · ${table.checks.length} CHECK · ${
				defaults.length
			} DEFAULT · ${table.triggers.length} TRG</span><br><span style="font-size:12px;color:#475569">Index: ${html(
				indexSummary || "none",
			)}<br>Trigger: ${html(
				triggerSummary,
			)}<br><b>Hover this row for every exact table constraint</b></span></div>`;
			parts.push(
				`<object${attrs({
					id: summaryId,
					label: summaryLabel,
					tooltip: constraintTooltipForTable(table),
					"data-diagrams-net-value-node": "constraint-summary",
					"data-constraint-summary-table": table.name,
					"data-index-count": table.indexes.length,
					"data-check-count": table.checks.length,
					"data-default-count": defaults.length,
					"data-trigger-count": table.triggers.length,
					"data-human-fact-count": constraintFactsForTable(table).length,
					"data-font-size": 12,
				})}><mxCell${attrs({
					style:
						"shape=tableRow;horizontal=1;startSize=0;fillColor=none;strokeColor=#cbd5e1;fontSize=12;spacing=9;align=left;verticalAlign=middle;html=1;whiteSpace=wrap;",
					vertex: 1,
					parent,
				})}><mxGeometry y="${64 + tableIndex * rowHeight}" width="${cardWidth}" height="${rowHeight}" as="geometry"/></mxCell></object>`,
			);
		});
		columnY[column] = y + height + GAP;
	});
	for (const item of items) {
		parts.push(
			`<mxCell${attrs({
				id: `p_constraint-catalog__fact_${item.kind}_${idPart(item.table)}_${idPart(item.key)}`,
				value: item.text,
				parent: 1,
				visible: 0,
				"data-catalog-kind": item.kind,
				"data-table": item.table,
				"data-key": item.key,
				"data-full-text": item.text,
				"data-human-owner": `p_constraint-catalog__summary_${item.table}`,
				...item.metadata,
			})}/>`,
		);
	}
	return {
		xml: parts.join(""),
		width: 3150,
		height: Math.max(...columnY) + 40,
	};
}

function logicalCatalog(catalog: DatabaseCatalog): {
	xml: string;
	width: number;
	height: number;
} {
	const parts = [
		pageNote("logical-reference-catalog", { x: 120, width: 2750 }),
	];
	const tableByName = new Map(
		catalog.tables.map((table) => [table.name, table]),
	);
	const groupX = [120, 1570] as const;
	const sourceWidth = 500;
	const targetOffset = 700;
	const targetWidth = 600;
	const itemHeight = 164;
	LOGICAL_REFERENCES.forEach((reference, referenceIndex) => {
		const table = tableByName.get(reference.source_table);
		if (!table)
			throw new Error(`Unknown logical source ${reference.source_table}`);
		const layoutColumn = (referenceIndex % 2) as 0 | 1;
		const sourceX = groupX[layoutColumn];
		const targetX = sourceX + targetOffset;
		const y = CONTENT_Y + Math.floor(referenceIndex / 2) * (itemHeight + 34);
		const sourceId = `p_logical-reference-catalog__source_${reference.key}`;
		const sourceHeight = 58 + reference.source_columns.length * 42;
		parts.push(
			`<mxCell${attrs({
				id: sourceId,
				value: `<div style="font-size:15px;font-weight:700;text-align:left">${html(reference.source_table)}</div>`,
				style:
					"shape=table;childLayout=tableLayout;recursiveResize=0;collapsible=0;rounded=0;whiteSpace=wrap;html=1;fillColor=#ffffff;strokeColor=#64748b;fontSize=14;spacing=10;align=left;",
				vertex: 1,
				parent: 1,
				"data-logical-source-table": reference.source_table,
				"data-layout-column": layoutColumn,
				"data-collision-box": 1,
				"data-font-size": 12,
			})}><mxGeometry${attrs({
				x: sourceX,
				y,
				width: sourceWidth,
				height: sourceHeight,
				as: "geometry",
			})}/></mxCell>`,
		);
		const targetId = `p_logical-reference-catalog__target_${reference.key}`;
		const targetStyle = `rounded=0;whiteSpace=wrap;html=1;fillColor=${
			reference.kind === "json" ? "#fffbeb" : "#faf5ff"
		};strokeColor=${reference.kind === "json" ? "#d97706" : "#7e22ce"};strokeWidth=2;dashed=1;dashPattern=${
			reference.kind === "json" ? "2 2" : "8 4"
		};fontSize=12;spacing=12;align=left;verticalAlign=middle;`;
		parts.push(
			`<mxCell${attrs({
				id: targetId,
				value: `<div style="text-align:left"><b style="font-size:14px">${html(
					reference.target,
				)}</b><br><span style="font-size:12px;color:#475569">Authority: ${html(
					reference.authority,
				)}<br>Rebuild: ${html(reference.rebuild_route)}</span></div>`,
				style: targetStyle,
				vertex: 1,
				parent: 1,
				"data-logical-target": reference.target,
				"data-collision-box": 1,
				"data-font-size": 12,
			})}><mxGeometry${attrs({
				x: targetX,
				y,
				width: targetWidth,
				height: itemHeight,
				as: "geometry",
			})}/></mxCell>`,
		);
		reference.source_columns.forEach((columnName, columnIndex) => {
			const column = table.columns.find(
				(candidate) => candidate.name === columnName,
			);
			if (!column)
				throw new Error(
					`Unknown logical field ${reference.source_table}.${columnName}`,
				);
			const fieldId = `p_logical-reference-catalog__${reference.key}__c_${columnName}`;
			parts.push(
				`<mxCell${attrs({
					id: fieldId,
					value: `<div style="text-align:left"><b>${html(columnName)}</b><span style="float:right">${html(
						column.type,
					)}</span></div>`,
					style:
						"shape=tableRow;horizontal=1;startSize=0;fillColor=none;strokeColor=#cbd5e1;fontSize=12;spacing=8;align=left;html=1;",
					vertex: 1,
					parent: sourceId,
					"data-logical-field-table": reference.source_table,
					"data-logical-field-name": columnName,
					"data-font-size": 12,
				})}><mxGeometry y="${58 + columnIndex * 42}" width="${sourceWidth}" height="42" as="geometry"/></mxCell>`,
			);
			parts.push(
				`<mxCell${attrs({
					id: `p_logical-reference-catalog__edge_${reference.key}_${columnIndex}`,
					value: reference.kind === "json" ? "JSON KEY" : "LOGICAL REF",
					style: `edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;strokeColor=${
						reference.kind === "json" ? "#d97706" : "#7e22ce"
					};strokeWidth=2;dashed=1;dashPattern=${
						reference.kind === "json" ? "2 2" : "8 4"
					};endArrow=open;endFill=0;fontSize=12;exitX=1;exitY=0.5;exitDx=0;exitDy=0;entryX=0;entryY=0.5;entryDx=0;entryDy=0;`,
					edge: 1,
					parent: 1,
					source: fieldId,
					target: targetId,
					"data-relation-kind": reference.kind,
					"data-logical-key": reference.key,
					"data-logical-sequence": columnIndex,
					"data-source-table": reference.source_table,
					"data-source-column": columnName,
					"data-source-columns": reference.source_columns.join("|"),
					"data-target-name": reference.target,
					"data-authority": reference.authority,
					"data-rebuild-route": reference.rebuild_route,
					"data-route": `${sourceX + sourceWidth},${y + 58 + columnIndex * 42 + 21};${
						targetX
					},${y + itemHeight / 2}`,
					"data-font-size": 12,
				})}><mxGeometry relative="1" as="geometry"/></mxCell>`,
			);
		});
	});
	return {
		xml: parts.join(""),
		width: 2990,
		height:
			CONTENT_Y +
			Math.ceil(LOGICAL_REFERENCES.length / 2) * (itemHeight + 34) +
			40,
	};
}

function graphModel(
	page: DatabaseErdPageId,
	content: string,
	width: number,
	height: number,
): string {
	const name = DATABASE_ERD_PAGES.find((item) => item.id === page)?.name;
	return `<diagram${attrs({ id: page, name })}><mxGraphModel${attrs({
		dx: 1422,
		dy: 794,
		grid: 1,
		gridSize: 10,
		guides: 1,
		tooltips: 1,
		connect: 1,
		arrows: 1,
		fold: 1,
		page: 1,
		pageScale: 1,
		pageWidth: Math.ceil(width),
		pageHeight: Math.ceil(height),
		math: 0,
		shadow: 0,
		background: "#f8fafc",
		"data-page-id": page,
		"data-min-font-size": 12,
	})}><root><mxCell id="0"/><mxCell id="1" parent="0"/>${content}</root></mxGraphModel></diagram>`;
}

export function renderDrawio(catalog: DatabaseCatalog): string {
	const pages = DATABASE_ERD_PAGES.map((page) => {
		let rendered: { xml: string; width: number; height: number };
		if (page.id === "overview") rendered = overviewPage(catalog);
		else if (page.id === "foreign-key-catalog")
			rendered = foreignKeyCatalog(catalog);
		else if (page.id === "constraint-catalog")
			rendered = constraintCatalog(catalog);
		else if (page.id === "logical-reference-catalog")
			rendered = logicalCatalog(catalog);
		else rendered = functionalPage(catalog, page.id);
		return graphModel(page.id, rendered.xml, rendered.width, rendered.height);
	}).join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- @generated by scripts/generateDatabaseDrawio.ts; edit the generator, not this file. -->\n<mxfile${attrs(
		{
			host: "app.diagrams.net",
			agent: "Nimblings Fresh Schema ER generator",
			version: "24.7.17",
			compressed: "false",
			pages: DATABASE_ERD_PAGES.length,
			"data-catalog-digest": catalog.digest,
			...Object.fromEntries(
				Object.entries(catalog.totals).map(([key, value]) => [
					`data-total-${key.replaceAll("_", "-")}`,
					value,
				]),
			),
		},
	)}>\n${pages}\n</mxfile>\n`;
}
