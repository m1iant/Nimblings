import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("Node-launched Vitest V8 coverage", () => {
	it("runs a minimal probe and reports an unexecuted production file at zero", () => {
		const fixtureRoot = mkdtempSync(
			join(tmpdir(), "nimblings-node-coverage-probe-"),
		);
		const coverageDir = join(fixtureRoot, "coverage");
		try {
			writeFixture(
				fixtureRoot,
				"src/probe/executed.ts",
				"export function executed(value: number) { return value * 2; }\n",
			);
			writeFixture(
				fixtureRoot,
				"src/probe/unexecuted.ts",
				"export function unexecuted(value: boolean) { return value ? 1 : 0; }\n",
			);
			writeFixture(
				fixtureRoot,
				"src/probe/executed.test.ts",
				[
					'import { executed } from "./executed";',
					'it("executes the probe under Node", () => {',
					"  expect(process.versions.bun).toBeUndefined();",
					"  expect(globalThis.Bun).toBeUndefined();",
					"  expect(executed(3)).toBe(6);",
					"});",
					"",
				].join("\n"),
			);
			writeFixture(
				fixtureRoot,
				"vitest.config.mjs",
				`export default ${JSON.stringify({
					test: {
						globals: true,
						fileParallelism: false,
						maxWorkers: 1,
						coverage: {
							enabled: true,
							provider: "v8",
							include: ["src/probe/executed.ts", "src/probe/unexecuted.ts"],
							reporter: ["json-summary", "json"],
							reportsDirectory: coverageDir,
						},
					},
				})};\n`,
			);

			const vitestEntrypoint = resolve("node_modules/vitest/vitest.mjs");
			const nodeBinary = resolveNodeBinary();
			const run = spawnSync(
				nodeBinary,
				[
					vitestEntrypoint,
					"run",
					"--config",
					join(fixtureRoot, "vitest.config.mjs"),
					"src/probe/executed.test.ts",
				],
				{
					cwd: fixtureRoot,
					encoding: "utf8",
					env: withoutProxyEnvironment(process.env),
				},
			);
			const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;

			expect(run.status, output).toBe(0);
			expect(output).toContain("Test Files  1 passed (1)");
			expect(output).toContain("Tests  1 passed (1)");
			expect(output).not.toContain("Running mixed versions is not supported");
			expect(output).not.toContain("Coverage APIs are not supported");

			const summary = JSON.parse(
				readFileSync(join(coverageDir, "coverage-summary.json"), "utf8"),
			) as Record<
				string,
				{ lines: { covered: number; total: number; pct: number } }
			>;
			const unexecuted = Object.entries(summary).find(([file]) =>
				file.endsWith("/src/probe/unexecuted.ts"),
			)?.[1];
			expect(unexecuted).toBeDefined();
			expect(unexecuted?.lines.total).toBeGreaterThan(0);
			expect(unexecuted?.lines.covered).toBe(0);
			expect(unexecuted?.lines.pct).toBe(0);
			expect(summary.total.lines.pct).toBeLessThan(100);
		} finally {
			removeExactPath(fixtureRoot);
		}
	});
});

function writeFixture(
	rootDir: string,
	relativePath: string,
	body: string,
): void {
	const path = join(rootDir, relativePath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body, "utf8");
}

function removeExactPath(path: string): void {
	rmSync(path, { recursive: true, force: true });
}

function resolveNodeBinary(): string {
	for (const directory of (process.env.PATH ?? "").split(":")) {
		if (!directory) continue;
		const candidate = join(directory, "node");
		const probe = spawnSync(
			candidate,
			[
				"-p",
				"JSON.stringify({ execPath: process.execPath, bun: process.versions.bun })",
			],
			{
				encoding: "utf8",
				env: withoutProxyEnvironment(process.env),
			},
		);
		if (probe.status !== 0) continue;
		const identity = JSON.parse(probe.stdout.trim()) as {
			execPath?: string;
			bun?: string;
		};
		if (identity.execPath && identity.bun === undefined) {
			return identity.execPath;
		}
	}
	throw new Error("Unable to resolve an actual Node runtime for coverage.");
}

function withoutProxyEnvironment(
	environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const result = { ...environment };
	for (const key of [
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"ALL_PROXY",
		"http_proxy",
		"https_proxy",
		"all_proxy",
	]) {
		delete result[key];
	}
	return result;
}
