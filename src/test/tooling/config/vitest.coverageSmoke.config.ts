import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		fileParallelism: false,
		maxWorkers: 1,
		coverage: {
			enabled: true,
			provider: "v8",
			include: ["src/test/tooling/coverage/coverageNodeSmokeSource.ts"],
			reporter: ["json", "json-summary"],
			reportsDirectory: resolve(
				process.cwd(),
				process.env.NIMBLINGS_COVERAGE_DIRECTORY ?? "coverage/nimblings-smoke",
			),
			clean: true,
			cleanOnRerun: true,
		},
	},
});
