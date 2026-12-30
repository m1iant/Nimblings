import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { testTime } from "../../support/common/testTime.ts";
import {
	COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
	inventoryProductionSourceFiles,
} from "../audit/sourceArtifactRole.ts";

const rootDir = process.cwd();
const productionFiles = inventoryProductionSourceFiles({
	root_dir: rootDir,
	extensions: COVERAGE_SOURCE_ARTIFACT_EXTENSIONS,
});

if (productionFiles.length === 0) {
	throw new Error("Coverage production-source inventory is empty.");
}

export default defineConfig({
	test: {
		setupFiles: ["src/test/support/common/isolatedNimblingsHome.ts"],
		deps: {
			interopDefault: true,
			optimizer: {
				ssr: {
					enabled: true,
					include: ["zod"],
				},
			},
		},
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: testTime(15_000),
		coverage: {
			enabled: true,
			provider: "v8",
			include: productionFiles,
			exclude: ["src/test/**"],
			reporter: ["json", "json-summary"],
			reportsDirectory: resolve(
				rootDir,
				process.env.NIMBLINGS_COVERAGE_DIRECTORY ?? "coverage/nimblings",
			),
			clean: true,
			cleanOnRerun: true,
			reportOnFailure: true,
		},
	},
});
