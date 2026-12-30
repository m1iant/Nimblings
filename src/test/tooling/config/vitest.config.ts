import { defineConfig } from "vitest/config";
import { testTime } from "../../support/common/testTime.ts";
import {
	bunSchedulingProjects,
	preserveProjectExcludes,
} from "./vitest.bunScheduling.ts";

export default defineConfig({
	plugins: [preserveProjectExcludes()],
	test: {
		setupFiles: [
			"src/test/support/common/isolatedNimblingsHome.ts",
			"src/test/support/common/unitDiagnostics.ts",
		],
		// A full run keeps eight Bun workers busy; tests that drive a real Flow or host need more than the 5 s default.
		// NIMBLINGS_TEST_TIME_SCALE multiplies these limits on a busy machine. See docs/dev/testing.md.
		testTimeout: testTime(30_000),
		hookTimeout: testTime(60_000),
		teardownTimeout: testTime(10_000),
		expect: { poll: { timeout: testTime(1_000) } },
		fileParallelism: false,
		maxWorkers: 1,
		projects: bunSchedulingProjects(),
		deps: {
			interopDefault: true,
			optimizer: {
				ssr: {
					enabled: true,
					include: ["zod"],
				},
			},
		},
	},
});
