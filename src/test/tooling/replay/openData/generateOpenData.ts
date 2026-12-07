import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { BOOKS, SELECTED_STOCK_CODES } from "./books";
import { parseCsv, writeCsv } from "./csv";
import { bookExcerpt, buildAuditSeeds, validateSeeds, type RetailRow } from "./seeds";
import { downloadSources } from "./fetch";

// Network is opt-in; all tests and normal regeneration use only the supplied scratch files.
const args = process.argv.slice(2);
// Reselect audit transactions without fetching or rewriting the independent book recording.
const auditOnly = args.includes("--audit-only");
if (auditOnly && args.includes("--fetch")) throw new Error("--audit-only requires an existing official online-retail.zip in --raw.");
const option = (name: string, fallback: string) => args.includes(name) ? args[args.indexOf(name) + 1]! : fallback;
const raw = resolve(option("--raw", "artifacts/real-open-data/raw"));
const root = resolve(option("--scenario-root", "src/test/data/scenarios"));
const date = option("--date", "2026-11-20");
mkdirSync(raw, { recursive: true });
if (args.includes("--fetch")) await downloadSources(raw);

const python = option("--python", "python3");
const extracted = spawnSync(python, [join(import.meta.dirname, "extract-retail.py"), join(raw, "online-retail.zip"), ...SELECTED_STOCK_CODES], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
if (extracted.status !== 0 || extracted.error) throw new Error(extracted.stderr || String(extracted.error));
const auditSeeds = buildAuditSeeds(parseCsv(extracted.stdout) as RetailRow[], SELECTED_STOCK_CODES, date);
const excerpts = auditOnly ? [] : BOOKS.map(book => ({ ...book, ...bookExcerpt(readFileSync(join(raw, `pg${book.id}.txt`), "utf8"), book) }));
const bookPaths = BOOKS.map((book, i) => `data/books/${String(i + 1).padStart(2, "0")}-${book.slug}.txt`);
const books = JSON.parse(readFileSync(join(root, "example-4-async-desk/scenario.json"), "utf8"));
const bookSeeds = [
	{ relative_path: "data/books.csv", content: writeCsv(["title", "author", "year", "file"], BOOKS.map((book, i) => [book.title, book.author, String(book.year), bookPaths[i]!])) },
	...excerpts.map((excerpt, i) => ({ relative_path: bookPaths[i]!, content: excerpt.text })),
	{ relative_path: "scripts/build_index.sh", content: "#!/bin/sh\nset -eu\nsleep 15\nmkdir -p out\n: > out/index.txt\nfor book in data/books/*.txt; do\n  words=$(wc -w < \"$book\" | tr -d ' ')\n  printf '%s\\t%s\\n' \"$book\" \"$words\" >> out/index.txt\ndone\n" },
	books.workspace.seed_files.find((file: { relative_path: string }) => file.relative_path === "notes/todo.md"),
	...books.workspace.seed_files.filter((file: { relative_path: string }) => file.relative_path === "scripts/wordcount.sh"),
];
const outputs = [
	{ id: "example-3-parallel-audit", kind: "audit" as const, seeds: auditSeeds },
	...(auditOnly ? [] : [{ id: "example-4-async-desk", kind: "books" as const, seeds: bookSeeds }]),
].map(output => {
	const path = join(root, output.id, "scenario.json");
	const scenario = JSON.parse(readFileSync(path, "utf8"));
	const seeds = output.kind === "audit" ? [...output.seeds,
		...scenario.workspace.seed_files.filter((file: { relative_path: string }) => file.relative_path === "scripts/recount.sh"),
	] : output.seeds;
	scenario.workspace.seed_files = seeds;
	validateSeeds(output.kind, seeds, scenario);
	return { ...output, seeds, scenario, path };
});
// No partial writes when any identity, source, issue minimum or size gate fails.
for (const output of outputs) writeFileSync(output.path, JSON.stringify(output.scenario, null, 2) + "\n");
console.log(JSON.stringify({ date, sources: ["online-retail.zip", ...(auditOnly ? [] : BOOKS.map(book => `pg${book.id}.txt`))].map(path => ({ path, sha256: createHash("sha256").update(readFileSync(join(raw, path))).digest("hex") })), excerpts: excerpts.map(book => ({ id: book.id, source_offset: book.source_offset, characters: book.characters })), seeds: outputs.map(output => ({ id: output.id, scenario_bytes: Buffer.byteLength(JSON.stringify(output.scenario, null, 2) + "\n"), files: output.seeds.map(file => ({ path: file.relative_path, bytes: Buffer.byteLength(file.content) })) })) }, null, 2));
