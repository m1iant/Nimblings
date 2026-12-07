import { parseCsv, writeCsv } from "./csv";

export type SeedFile = { relative_path: string; content: string };
export type RetailRow = { InvoiceNo: string; StockCode: string; Description: string; Quantity: string; UnitPrice: string; Country: string };

/** Remove publisher/editorial front matter as well as the distribution wrapper; keep only original prose. */
export function bookExcerpt(raw: string, book: { id: number; title: string; author: string; opening: string }, target = 6000) {
	const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const start = /^\*\*\* START OF .+?\*\*\*[^\n]*\n/m.exec(text);
	const end = /^\*\*\* END OF /m.exec(text);
	if (!start || !end || end.index <= start.index) throw new Error("Missing text wrapper.");
	const header = text.slice(0, start.index);
	const normalized = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
	const title = /^Title:\s*(.+)$/m.exec(header)?.[1] ?? "";
	const author = /^Author:\s*(.+)$/m.exec(header)?.[1] ?? "";
	if (!normalized(title).includes(normalized(book.title)) || normalized(author) !== normalized(book.author) ||
		!new RegExp(`\\[eBook #${book.id}\\]`, "i").test(header)) throw new Error(`Book identity mismatch: ${book.id}.`);
	const body = text.slice(start.index + start[0].length, end.index);
	const offset = body.indexOf(book.opening);
	if (offset < 0 || body.indexOf(book.opening, offset + book.opening.length) >= 0) throw new Error(`Ambiguous or missing Chapter 1 opening: ${book.id}.`);
	const prose = body.slice(offset).trimEnd();
	const boundaries = [...prose.matchAll(/\n[\t ]*\n/g)].map(match => match.index!);
	boundaries.push(prose.length);
	const length = boundaries.reduce((best, value) => Math.abs(value - target) < Math.abs(best - target) ? value : best, boundaries[0]!);
	if (length < 5000 || length > 7000) throw new Error(`No paragraph boundary near ${target}: ${book.id}.`);
	const excerpt = prose.slice(0, length);
	if (/gutenberg/i.test(excerpt)) throw new Error(`Distribution text in book ${book.id}.`);
	return { text: excerpt + "\n", characters: length, source_offset: start.index + start[0].length + offset };
}

/** Generator-side counts; browser acceptance independently derives its own expectations. */
function auditCounts(catalog: ReturnType<typeof parseCsv>, descriptions: ReturnType<typeof parseCsv>, movements: ReturnType<typeof parseCsv>) {
 const codes = [...new Set(catalog.map(row => row.stock_code!))];
 const multi = codes.filter(code => catalog.filter(row => row.stock_code === code).length > 1);
 const zero = codes.filter(code => catalog.some(row => row.stock_code === code && Number(row.unit_price) === 0));
 const nonProduct = codes.filter(code => !/^\d{5}[a-z]*$/i.test(code));
 const negative = codes.filter(code => movements.filter(row => row.stock_code === code).reduce((sum, row) => sum + Number(row.sold) - Number(row.returned), 0) < 0);
 const missing = codes.filter(code => descriptions.some(row => row.stock_code === code && !row.description!.trim()));
 const spellings = codes.filter(code => new Set(descriptions.filter(row => row.stock_code === code).map(row => row.description)).size > 1);
 const sampled = new Set(movements.filter(row => row.country === "France" || row.country === "Germany").map(row => row.stock_code));
 const badPrice = catalog.filter(row => Number(row.unit_price) <= 0).map(row => row.stock_code!);
 const flagged = new Set([...multi, ...badPrice, ...nonProduct, ...negative, ...missing.filter(code => sampled.has(code)), ...spellings.filter(code => sampled.has(code))]);
 return { codes: codes.length, multi: multi.length, zero: zero.length, nonProduct: nonProduct.length, negative: negative.length, missing: missing.length, spellings: spellings.length, flagged: flagged.size, clean: codes.length - flagged.size };
}

export function buildAuditSeeds(rows: readonly RetailRow[], selected: readonly string[], date: string): SeedFile[] {
	const codes = [...new Set(selected)].sort(), allowed = new Set(codes);
	const prices = new Map<string, Set<string>>(), descriptions = new Map<string, Set<string>>();
	const movements = new Map<string, { stock_code: string; country: string; sold: number; returned: number }>();
	for (const row of rows) {
		if (!allowed.has(row.StockCode)) continue;
		if (!row.UnitPrice.trim() || !Number.isFinite(Number(row.UnitPrice)) || !/^-?\d+$/.test(row.Quantity) || !row.Country) throw new Error("Invalid source transaction.");
		const price = prices.get(row.StockCode) ?? new Set<string>(); price.add(row.UnitPrice); prices.set(row.StockCode, price);
		const description = descriptions.get(row.StockCode) ?? new Set<string>(); description.add(row.Description); descriptions.set(row.StockCode, description);
		const key = JSON.stringify([row.StockCode, row.Country]);
		const movement = movements.get(key) ?? { stock_code: row.StockCode, country: row.Country, sold: 0, returned: 0 };
		const quantity = Number(row.Quantity);
		if (/^c/i.test(row.InvoiceNo)) movement.returned -= quantity; else movement.sold += quantity;
		movements.set(key, movement);
	}
	if (codes.some(code => !prices.has(code))) throw new Error("Selected code missing from source.");
	const flat = (map: Map<string, Set<string>>) => codes.flatMap(code => [...map.get(code)!].sort().map(value => [code, value]));
	const seeds = [
		{ relative_path: "data/catalog.csv", content: writeCsv(["stock_code", "unit_price"], flat(prices)) },
		{ relative_path: "data/movements.csv", content: writeCsv(["stock_code", "country", "sold", "returned"], [...movements.values()].sort((a, b) => a.stock_code.localeCompare(b.stock_code) || a.country.localeCompare(b.country)).map(row => [row.stock_code, row.country, String(row.sold), String(row.returned)])) },
		{ relative_path: "data/descriptions.csv", content: writeCsv(["stock_code", "description"], flat(descriptions)) },
	];
	const counts = auditCounts(parseCsv(seeds[0]!.content), parseCsv(seeds[2]!.content), parseCsv(seeds[1]!.content));
	seeds.push({ relative_path: "data/SOURCE.md", content: `# Online Retail subset\n\nChen, D. (2015). Online Retail [Dataset]. UCI Machine Learning Repository. https://doi.org/10.24432/C5BW33\nhttps://archive.ics.uci.edu/dataset/352/online-retail\nLicense: CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Retrieved ${date}.\n\nSelected stock codes: ${codes.join(", ")}.\n\nTransformations: select all original invoice rows for these codes; retain original price strings, description spelling, case, whitespace and empty values. Distinct (stock_code, unit_price) and (stock_code, description) pairs become catalog/descriptions. Aggregate quantities by code and country: sold sums signed Quantity on non-C invoices; returned sums -Quantity on C-prefixed cancellation invoices; net=sold-returned. Negative non-C adjustments remain signed. Customer identifiers and invoice/date columns are omitted. No values repaired, no injected rows.\n` });
	seeds[3]!.content += `\nNatural-code counts (all countries): multiple prices ${counts.multi}; zero price ${counts.zero}; non-product ${counts.nonProduct}; negative net ${counts.negative}; missing description ${counts.missing}; multiple descriptions ${counts.spellings}.\n\nReport scope: consistency and inventory across all selected codes; description sampling for codes with France/Germany movements. All products: ${counts.codes}; With issues only: ${counts.flagged}; clean: ${counts.clean}.\n`;
	return seeds;
}

/** Independent delivery gates, run before writing either scenario.json. */
export function validateSeeds(kind: "audit" | "books", seeds: readonly SeedFile[], scenario: unknown): void {
	if (Buffer.byteLength(JSON.stringify(scenario, null, 2) + "\n") > 256 * 1024) throw new Error("scenario.json exceeds 256 KiB.");
	if (new Set(seeds.map(file => file.relative_path)).size !== seeds.length) throw new Error("Duplicate seed path.");
	for (const file of seeds) {
		if (Buffer.byteLength(file.content) > 64 * 1024) throw new Error(`Seed exceeds 64 KiB: ${file.relative_path}`);
		if (/gutenberg/i.test(file.content)) throw new Error(`Distribution text in seed: ${file.relative_path}`);
	}
	const read = (path: string) => { const file = seeds.find(f => f.relative_path === path); if (!file) throw new Error(`Missing seed: ${path}`); return file.content; };
	if (kind === "books") {
		const books = parseCsv(read("data/books.csv"));
		if (books.length !== 10 || new Set(books.map(book => book.file)).size !== 10) throw new Error("Ten distinct book files required.");
		for (const book of books) {
			const prose = read(book.file!);
			if ([...prose.trimEnd()].length < 5000 || [...prose.trimEnd()].length > 7000) throw new Error(`Invalid excerpt size: ${book.file}`);
		}
		return;
	}
	const catalog = parseCsv(read("data/catalog.csv")), descriptions = parseCsv(read("data/descriptions.csv")), movements = parseCsv(read("data/movements.csv"));
	const codes = [...new Set(catalog.map(row => row.stock_code!))];
	const source = read("data/SOURCE.md");
	if (!source.includes("CC BY 4.0") || !/Chen.*2015/.test(source) || !source.includes("10.24432/C5BW33") || !source.includes("Transformations:") || codes.some(code => !new RegExp(`(?:^|[ ,])${code}(?:[,. ]|$)`).test(source))) throw new Error("Missing attribution, selected codes or transformations.");
	if (seeds.some(file => /CustomerID/.test(file.content))) throw new Error("Customer identifiers must not be distributed.");
	const counts = auditCounts(catalog, descriptions, movements);
	const { multi, zero, nonProduct, negative, missing, spellings, flagged, clean } = counts;
	if (codes.length !== 70 || multi < 3 || zero < 2 || nonProduct < 1 || negative < 1 || negative > 2 || missing < 2 || spellings < 2) throw new Error(`Natural issue minima not met: ${JSON.stringify(counts)}`);
	if (flagged === 0 || clean === 0) throw new Error(`Both flagged and clean codes required: ${JSON.stringify(counts)}`);
}
