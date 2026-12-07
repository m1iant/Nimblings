import type {
	DatabaseCatalog,
	DatabaseCatalogForeignKey,
	DatabaseCatalogTable,
} from "./databaseErdCatalog";
import {
	constraintFactsForTable,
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
	badges,
	detailPage,
	html,
} from "./databaseErdDrawio";
import {
	physicalRelationshipCode,
} from "./databaseErdLayout";

function previewTable(
	catalog: DatabaseCatalog,
	table: DatabaseCatalogTable,
	repeated: boolean,
): string {
	const rows = table.columns
		.map(
			(column) =>
				`<tr data-field-table="${html(table.name)}" data-field-name="${html(
					column.name,
				)}"><td><code>${html(column.name)}</code>${badges(
					catalog,
					table,
					column,
				)
					.map((badge) => `<span class="badge">${html(badge)}</span>`)
					.join(
						"",
					)}</td><td><code>${html(column.type)}${column.not_null ? " NOT NULL" : " NULL"}</code>${
					column.default_sql === null
						? ""
						: `<br><small>DEFAULT ${html(column.default_sql)}</small>`
				}</td><td>${html(describeColumn(table, column))}</td></tr>`,
		)
		.join("");
	return `<article class="entity${repeated ? " cross-page-repeat" : ""}" data-entity-kind="full" data-entity-role="${
		repeated ? "cross-page-repeat" : "normalized"
	}" data-table="${html(table.name)}"><header><h3>${html(table.name)}</h3><span>${
		repeated
			? "Repeated entity across pages / connectors only"
			: `${table.columns.length} fields · STRICT`
	}</span><p>${html(
		TABLE_DESCRIPTIONS[table.name] ?? table.name,
	)}</p></header><table><thead><tr><th>Field / badge</th><th>SQLite type</th><th>Meaning</th></tr></thead><tbody>${rows}</tbody></table></article>`;
}

function previewFk(
	foreignKey: DatabaseCatalogForeignKey,
	edgeLabel: string,
): string {
	return `<li data-relation-kind="physical" data-fk-key="${html(
		foreignKey.key,
	)}" data-edge-label="${html(edgeLabel)}"><code>${html(edgeLabel)} · ${html(
		foreignKey.key,
	)}</code><span>child ${foreignKey.child_min}..1 · parent 0..${html(
		foreignKey.parent_max,
	)} · ON UPDATE ${html(foreignKey.on_update)} · ON DELETE ${html(foreignKey.on_delete)}${
		foreignKey.unique_basis ? ` · UQ ${html(foreignKey.unique_basis)}` : ""
	}${
		foreignKey.conditional_unique_predicate
			? ` · WHEN <code>${html(foreignKey.conditional_unique_predicate)}</code>`
			: ""
	}</span></li>`;
}

function previewContent(
	catalog: DatabaseCatalog,
	page: DatabaseErdPageId,
): string {
	if (page === "overview") {
		const domains = [...new Set(Object.values(TABLE_DOMAINS))];
		return `<div class="domain-grid">${domains
			.map(
				(domain) =>
					`<article class="domain"><h3>${html(domain)}</h3>${catalog.tables
						.filter((table) => TABLE_DOMAINS[table.name] === domain)
						.map(
							(table) =>
								`<div data-overview-table="${html(table.name)}"><b>${html(
									table.name,
								)}</b><span>${html(TABLE_DESCRIPTIONS[table.name] ?? table.name)}</span></div>`,
						)
						.join("")}</article>`,
			)
			.join(
				"",
			)}</div><aside class="type-note" data-type-note="1"><b>SQLite type mapping</b><p>Opaque IDs use TEXT (SQLite has no UUID class); UTC RFC3339 times use TEXT; JSON is TEXT constrained by json_valid; boolean/enum use INTEGER/TEXT plus CHECK. Only Artifact.inline_bytes uses BLOB. event_seq and artifact_link_id are INTEGER PRIMARY KEY rowid aliases. There is no REAL, NUMERIC, native timestamp/enum/array, JSON affinity, generated column, view, migration table or cascade. All 42 tables are STRICT.</p></aside>`;
	}
	if (page in EXPECTED_PHYSICAL_FK_COUNTS) {
		const tables = FUNCTIONAL_PAGE_TABLES[page].map((name) => {
			const table = catalog.tables.find((candidate) => candidate.name === name);
			if (!table) throw new Error(`Missing preview table ${name}`);
			return previewTable(catalog, table, page !== detailPage(table.name));
		});
		const foreignKeys = catalog.foreign_keys.filter(
			(foreignKey) => physicalPageForForeignKey(foreignKey) === page,
		);
		return `${tables.join("")}<details class="catalog" open><summary>${foreignKeys.length} physical FKs (normalized owners on this page)</summary><ol>${foreignKeys
			.map((foreignKey, index) =>
				previewFk(foreignKey, physicalRelationshipCode(page, index)),
			)
			.join("")}</ol></details>`;
	}
	if (page === "foreign-key-catalog")
		return Object.keys(EXPECTED_PHYSICAL_FK_COUNTS)
			.map((owner) => {
				const fks = catalog.foreign_keys.filter(
					(foreignKey) => physicalPageForForeignKey(foreignKey) === owner,
				);
				return `<details class="catalog" open data-fk-group-page="${html(
					owner,
				)}"><summary>${html(owner)} · ${fks.length}</summary><ol>${fks
					.map((foreignKey, index) =>
						previewFk(
							foreignKey,
							physicalRelationshipCode(owner as DatabaseErdPageId, index),
						),
					)
					.join("")}</ol></details>`;
			})
			.join("");
	if (page === "constraint-catalog")
		return `<p class="constraint-help">Hover a draw.io table summary for full details; expand tables here to inspect all ${catalog.tables.reduce((total, table) => total + constraintFactsForTable(table).length, 0)} entries.</p><div class="constraint-tables">${catalog.tables
			.map((table) => {
				const facts = constraintFactsForTable(table);
				const groups = (["index", "check", "default", "trigger"] as const)
					.map((kind) => {
						const named = facts.filter((fact) => fact.kind === kind);
						return `<h4>${kind.toUpperCase()} (${named.length})</h4><ol>${named
							.map(
								(fact) =>
									`<li data-catalog-kind="${fact.kind}" data-table="${html(
										table.name,
									)}" data-key="${html(fact.key)}"><pre>${html(fact.detail)}</pre></li>`,
							)
							.join("")}</ol>`;
					})
					.join("");
				return `<details class="catalog" open data-constraint-table="${html(
					table.name,
				)}"><summary>${html(table.name)} · ${facts.length} exact facts</summary>${groups}</details>`;
			})
			.join("")}</div>`;
	return `<div class="logical-list">${LOGICAL_REFERENCES.map(
		(reference) =>
			`<article class="logical ${reference.kind}" data-relation-kind="${reference.kind}" data-logical-key="${html(
				reference.key,
			)}"><div><b>${html(reference.source_table)}.${html(
				reference.source_columns.join(" + "),
			)}</b><span>${reference.kind === "json" ? "JSON KEY" : "LOGICAL REF"}</span></div><div class="arrow">→</div><div><b>${html(
				reference.target,
			)}</b><p>Authority: ${html(reference.authority)}</p><p>Rebuild: ${html(
				reference.rebuild_route,
			)}</p></div></article>`,
	).join("")}</div>`;
}

export function renderPreview(catalog: DatabaseCatalog): string {
	const totalAttributes = Object.entries(catalog.totals)
		.map(([key, value]) => ` data-total-${key.replaceAll("_", "-")}="${value}"`)
		.join("");
	const sections = DATABASE_ERD_PAGES.map(
		(page, index) =>
			`<section class="erd-page${index === 0 ? " active" : ""}" id="page-${html(
				page.id,
			)}" data-page-id="${html(page.id)}" aria-hidden="${index === 0 ? "false" : "true"}"><header class="page-header"><div><small>PAGE ${String(
				index + 1,
			).padStart(2, "0")} / 09</small><h1>${html(page.title)}</h1><p>${html(
				page.description,
			)}</p></div><aside><b>Example</b><p>${html(page.example)}</p></aside></header>${previewContent(
				catalog,
				page.id,
			)}</section>`,
	).join("\n");
	const navigation = DATABASE_ERD_PAGES.map(
		(page, index) =>
			`<button type="button" data-page-target="${html(page.id)}" aria-current="${
				index === 0 ? "page" : "false"
			}"><span>${String(index).padStart(2, "0")}</span>${html(page.name.replace(/^\d+\s*/u, ""))}</button>`,
	).join("");
	return `<!doctype html>
<!-- @generated by scripts/generateDatabaseDrawio.ts; edit the generator, not this file. -->
<html lang="zh-CN" data-erd-ready="no" data-catalog-digest="${catalog.digest}"${totalAttributes}>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nimblings database ER</title><style>
:root{font-family:Inter,"PingFang SC",system-ui,sans-serif;color:#172033;background:#e9eef5;font-size:14px}*{box-sizing:border-box}body{margin:0;padding:24px 24px 104px;background:linear-gradient(145deg,#e6edf6,#f8fafc);min-height:100vh}.erd-page{display:none;max-width:1680px;margin:0 auto}.erd-page.active{display:block}.page-header{display:grid;grid-template-columns:minmax(0,1fr) minmax(340px,.55fr);gap:22px;padding:28px 32px;margin-bottom:22px;background:#0f2947;color:white;border:1px solid #071b30;box-shadow:0 12px 32px #0f294726}.page-header small{font-weight:700;letter-spacing:.16em;color:#7dd3fc}.page-header h1{font-size:30px;line-height:1.2;margin:7px 0}.page-header p{margin:0;color:#d8e9f7;line-height:1.55}.page-header aside{border-left:3px solid #22d3ee;background:#143653;padding:15px 18px}.domain-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.domain,.entity,.catalog,.type-note,.logical{background:white;border:1px solid #a8b5c5;box-shadow:0 5px 16px #1e293b12}.domain h3,.entity header{margin:0;padding:14px 18px;background:#e9f1fa;border-bottom:2px solid #4d6985}.domain>div{display:grid;grid-template-columns:220px 1fr;gap:12px;padding:11px 18px;border-top:1px solid #d8e1eb}.domain span{color:#526579}.type-note{margin-top:18px;padding:18px;border-left:5px solid #0891b2}.entity{margin:20px 0}.entity.cross-page-repeat{border:3px dashed #7c3aed}.entity header{display:grid;grid-template-columns:1fr auto;align-items:center}.entity h3{margin:0;font-size:21px}.entity header p{grid-column:1/-1;margin:5px 0 0;color:#526579}.entity table{width:100%;border-collapse:collapse;table-layout:fixed}.entity th{background:#f1f5f9;text-align:left;font-size:12px;color:#43566c}.entity th,.entity td{padding:8px 12px;border:1px solid #d8e1eb;vertical-align:top}.entity th:nth-child(1){width:30%}.entity th:nth-child(2){width:25%}.entity code,.catalog code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.badge{display:inline-block;margin-left:5px;padding:1px 5px;border:1px solid #93a4ca;background:#eef2ff;color:#3730a3;font:12px/1.5 system-ui}.constraint-help{padding:12px 16px;background:#ecfeff;border-left:5px solid #0891b2;font-weight:700}.catalog{display:block;margin:18px 0}.catalog summary{cursor:pointer;padding:13px 17px;background:#e9f1fa;font-weight:700}.catalog ol{margin:0;padding:8px 8px 8px 42px}.catalog li{padding:8px;border-bottom:1px solid #e2e8f0}.catalog li span{display:block;margin-top:4px;color:#526579}.catalog pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0 0;padding:8px;background:#f8fafc;border:1px solid #e2e8f0;font-size:12px}.constraint-tables{columns:2;column-gap:18px}.constraint-tables details{break-inside:avoid}.logical-list{display:grid;gap:14px}.logical{display:grid;grid-template-columns:1fr 70px 1.25fr;align-items:center;padding:16px 20px}.logical>div:first-child span{display:block;margin-top:8px;font-weight:700}.logical .arrow{text-align:center;font-size:28px}.logical p{margin:5px 0;color:#526579}.logical.logical{border-left:6px dashed #7e22ce}.logical.json{border-left:6px dotted #d97706}.erd-tabs{position:fixed;z-index:20;left:0;right:0;bottom:0;height:82px;display:flex;align-items:stretch;gap:3px;padding:7px 10px;background:#081b30f2;border-top:1px solid #34516d;box-shadow:0 -8px 28px #0f172a40;overflow-x:auto}.erd-tabs button{min-width:142px;border:1px solid #45627e;background:#143653;color:#d9e7f5;padding:6px 9px;font:600 12px/1.25 system-ui;cursor:pointer}.erd-tabs button span{display:block;color:#7dd3fc;font-size:12px}.erd-tabs button[aria-current=page]{background:#f8fafc;color:#0f2947;border-color:white}.kbd-help{position:fixed;right:12px;bottom:88px;background:#0f2947;color:white;padding:5px 9px;font-size:13px;z-index:21}@media(max-width:900px){body{padding:10px 10px 104px}.page-header,.domain-grid{grid-template-columns:1fr}.constraint-tables{columns:1}.logical{grid-template-columns:1fr}.logical .arrow{transform:rotate(90deg)}.entity{overflow-x:auto}.entity table{min-width:900px}}@media print{body{padding:0;background:#fff}.erd-tabs,.kbd-help{display:none!important}.erd-page,.erd-page.active{display:block!important;max-width:none;break-after:page;page-break-after:always}.erd-page:last-of-type{break-after:auto;page-break-after:auto}.page-header,.domain,.entity,.catalog,.type-note,.logical{break-inside:avoid;page-break-inside:avoid}.constraint-tables{columns:1}.entity{overflow:visible}.entity table{min-width:0}.catalog pre{overflow:visible;white-space:pre-wrap}}
</style></head><body><main>${sections}</main><div class="kbd-help">← → / Home End Switch pages</div><nav class="erd-tabs" aria-label="ER diagram pages">${navigation}</nav><script>(()=>{const sections=[...document.querySelectorAll('.erd-page')];const buttons=[...document.querySelectorAll('[data-page-target]')];let current=0;function select(index,{focus=false}={}){current=(index+sections.length)%sections.length;sections.forEach((section,i)=>{const active=i===current;section.classList.toggle('active',active);section.setAttribute('aria-hidden',String(!active))});buttons.forEach((button,i)=>button.setAttribute('aria-current',i===current?'page':'false'));const id=sections[current].dataset.pageId;history.replaceState(null,'','#'+id);document.title='Nimblings ER · '+buttons[current].textContent.trim();window.scrollTo({top:0,behavior:'instant'});if(focus)buttons[current].focus()}buttons.forEach((button,index)=>button.addEventListener('click',()=>select(index)));addEventListener('keydown',event=>{if(event.key==='ArrowRight'){event.preventDefault();select(current+1,{focus:true})}else if(event.key==='ArrowLeft'){event.preventDefault();select(current-1,{focus:true})}else if(event.key==='Home'){event.preventDefault();select(0,{focus:true})}else if(event.key==='End'){event.preventDefault();select(sections.length-1,{focus:true})}});const hash=decodeURIComponent(location.hash.slice(1));const initial=sections.findIndex(section=>section.dataset.pageId===hash);select(initial<0?0:initial);document.documentElement.dataset.erdReady='yes'})();</script></body></html>\n`;
}
