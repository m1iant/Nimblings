import {
	createHash,
} from "node:crypto";
import {
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import {
	dirname,
	resolve,
} from "node:path";
import {
	fileURLToPath,
} from "node:url";
import {
	assertExpectedDatabaseCatalogTotals,
	type DatabaseCatalog,
	loadDatabaseCatalog,
} from "./databaseErdCatalog";
import {
	assertDatabaseErdModel,
	DATABASE_ERD_PAGES,
} from "./databaseErdModel";
import {
	renderDrawio,
} from "./databaseErdDrawio";
import {
	renderPreview,
} from "./databaseErdPreview";

// import.meta.dir exists only under Bun; the test runner also loads this module through Vite.
const scriptDirectory = dirname(fileURLToPath(import.meta.url));

export const DATABASE_ERD_DRAWIO_PATH = resolve(
	scriptDirectory,
	"../docs/nimblings-database-design-current.drawio",
);
export const DATABASE_ERD_PREVIEW_PATH = resolve(
	scriptDirectory,
	"../docs/nimblings-database-design-current-preview.html",
);

export type GeneratedDatabaseErdArtifacts = {
	drawio: string;
	preview: string;
	catalog_digest: string;
	artifact_digest: string;
	page_ids: string[];
};

export function generateDatabaseErdArtifacts(
	catalog: DatabaseCatalog,
): GeneratedDatabaseErdArtifacts {
	assertExpectedDatabaseCatalogTotals(catalog);
	assertDatabaseErdModel(catalog);
	const drawio = renderDrawio(catalog);
	const preview = renderPreview(catalog);
	return {
		drawio,
		preview,
		catalog_digest: catalog.digest,
		artifact_digest: createHash("sha256")
			.update(drawio)
			.update("\0")
			.update(preview)
			.digest("hex"),
		page_ids: DATABASE_ERD_PAGES.map((page) => page.id),
	};
}

export function assertDatabaseErdArtifactsCurrent(
	actual: Pick<GeneratedDatabaseErdArtifacts, "drawio" | "preview">,
	expected: Pick<GeneratedDatabaseErdArtifacts, "drawio" | "preview">,
): void {
	const stale: string[] = [];
	if (actual.drawio !== expected.drawio) stale.push(DATABASE_ERD_DRAWIO_PATH);
	if (actual.preview !== expected.preview)
		stale.push(DATABASE_ERD_PREVIEW_PATH);
	if (stale.length > 0)
		throw new Error(
			`Generated database ER artifact is stale: ${stale.join(", ")}`,
		);
}

export async function writeOrCheckDatabaseErdArtifacts(
	check: boolean,
): Promise<void> {
	const catalog = await loadDatabaseCatalog();
	const generated = generateDatabaseErdArtifacts(catalog);
	if (check) {
		if (
			!existsSync(DATABASE_ERD_DRAWIO_PATH) ||
			!existsSync(DATABASE_ERD_PREVIEW_PATH)
		)
			throw new Error(
				"Generated database ER artifacts are missing; run db:erd:generate",
			);
		assertDatabaseErdArtifactsCurrent(
			{
				drawio: readFileSync(DATABASE_ERD_DRAWIO_PATH, "utf8"),
				preview: readFileSync(DATABASE_ERD_PREVIEW_PATH, "utf8"),
			},
			generated,
		);
	} else {
		writeFileSync(DATABASE_ERD_DRAWIO_PATH, generated.drawio, "utf8");
		writeFileSync(DATABASE_ERD_PREVIEW_PATH, generated.preview, "utf8");
	}
	console.log(
		JSON.stringify({
			mode: check ? "check" : "write",
			catalog_digest: generated.catalog_digest,
			artifact_digest: generated.artifact_digest,
			pages: generated.page_ids.length,
			drawio: DATABASE_ERD_DRAWIO_PATH,
			preview: DATABASE_ERD_PREVIEW_PATH,
		}),
	);
}

if (import.meta.main)
	await writeOrCheckDatabaseErdArtifacts(process.argv.includes("--check"));
