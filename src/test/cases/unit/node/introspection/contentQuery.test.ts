import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IntrospectionReadError, readContent } from "../../../../../introspection/contentRead";
import { runJsonQuerySync } from "../../../../../typescriptExecution/query";

const QUERY_ENTRYPOINT = join(process.cwd(), "src/typescriptExecution/runner/query-entrypoint.cjs");

const ledger = {
	domain: "F04",
	recipes: {
		"REC-1": { status: "PASS", domains: ["F01"] },
		"REC-2": { status: "UNREVIEWED", domains: ["F04"] },
		"REC-3": { status: "NEEDS_REVIEW", domains: ["F02", "F04"] },
	},
};

describe("Introspection read.query", () => {
	it("filters and projects the selected JSON value with a read-only arrow function", () => {
		expect(readContent(ledger, { query: 'v => Object.entries(v.recipes).filter(([id, r]) => r.status !== "PASS").map(([id]) => id)' }))
			.toMatchObject({ available: true, complete: true, value: ["REC-2", "REC-3"] });
		// Combined with json_pointer, the query sees the selected part; a JSON string is parsed first.
		expect(readContent(JSON.stringify(ledger), { json_pointer: "/recipes", query: "v => Object.keys(v).length" }))
			.toMatchObject({ value: 3 });
		// Line reads and grep then see the query result.
		expect(readContent(ledger, { query: "v => v.recipes", start_line: 1, max_lines: 2 })).toMatchObject({ available: true });
	});

	it("explains a query that does not compile, returns nothing or uses unavailable APIs", () => {
		expect(() => readContent(ledger, { query: "v => v.recipes.(" })).toThrow(IntrospectionReadError);
		expect(() => readContent(ledger, { query: "v => undefined" })).toThrow(/return a JSON value/);
		const escapes = [
			"v => process.env.PATH",
			"v => globalThis.constructor.constructor('return process')()",
			// The reviewer's probe: build code from a string through the async function constructor.
			"async v => typeof (await (async () => {}).constructor(\"return import('node:' + 'fs')\")()).readFileSync",
			"v => (() => {}).constructor('return this')()",
			"v => import('node:fs')",
			"v => import /* c */ ('node:fs')",
			"v => import.meta",
			// Round 2 probe: a host-realm rejection reason from a refused import.
			'v => { import("node:fs").catch(e => e.constructor.constructor("return process")()); return 1; }',
			"v => require('node:fs')",
			"v => Date.now()",
			"v => Math.random()",
			"v => { while (true) {} }",
			"v => Promise.resolve(1)",
		];
		for (const query of escapes) {
			const result = runJsonQuerySync(query, ledger);
			expect(result.ok, `${query} -> ${JSON.stringify(result)}`).toBe(false);
		}
		// Even past the syntax check, the runner's own import() hook rejects with an error of the query's
		// context and nothing scheduled by the query runs: run the entrypoint directly as the parent does.
		const probe = join(tmpdir(), `nimblings-query-probe-${process.pid}-${Date.now()}.txt`);
		const direct = spawnSync("node", ["--experimental-vm-modules", "--no-warnings", QUERY_ENTRYPOINT], {
			input: JSON.stringify({ expression: `v => { import("node:fs").then((m) => m.writeFileSync(${JSON.stringify(probe)}, "x"), (e) => { const p = e.constructor.constructor("return process")(); p.stderr.write("ESCAPED"); }); return 1; }`, value_json: "{}", timeout_ms: 2000 }),
			encoding: "utf8",
		});
		expect(direct.stderr).not.toContain("ESCAPED");
		expect(JSON.parse(direct.stdout)).toEqual({ ok: true, value_json: "1" });
		expect(existsSync(probe)).toBe(false);
		// The value is a copy: a query cannot change what later reads see.
		expect(runJsonQuerySync("v => { v.recipes = null; return 1; }", ledger)).toEqual({ ok: true, value: 1 });
		expect(ledger.recipes["REC-1"]).toBeDefined();
	});
});
