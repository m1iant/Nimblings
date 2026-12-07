/** Explicit offline conversion only; never launches a host or calls a model. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { migrateLegacyScenario, type LegacyScriptRules } from "../engine/legacyScenarioCompat";

export function runReplayMigration(argv: readonly string[]): void {
	if (argv.length !== 4) throw new Error("Usage: replay-migrate.ts <original-directory> <fresh-output-directory> <rules.json> <fresh-audit.json>");
	const [input, output, rulesPath, audit] = argv.map(value => resolve(value)) as [string, string, string, string];
	if ([input, output].some(directory => audit === directory || audit.startsWith(`${directory}${sep}`)) || existsSync(audit)) throw new Error("Migration audit must be fresh and outside both two-file directories.");
	const rules = JSON.parse(readFileSync(rulesPath, "utf8")) as LegacyScriptRules;
	const result = migrateLegacyScenario(input, output, rules);
	writeFileSync(audit, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
}

if (import.meta.main) runReplayMigration(process.argv.slice(2));
