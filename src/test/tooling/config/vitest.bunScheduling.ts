import {
	configDefaults,
	type Plugin,
	type TestProjectConfiguration,
} from "vitest/config";

const bunTestDirectory = "src/test/cases/unit/bun";

// Java fixtures release an ephemeral port before a child process binds it.
// The SQLite VM budget suite is close to the ordinary timeout even alone;
// preserve its serial execution so other files do not add CPU contention.
// Ordered image history spans three real ModelCalls and a database reopen;
// repeated full runs proved its five-second case deadline is sensitive to
// eight-worker contention even with batched shared-harness cleanup.
// The Teammate notice-budget cases persist long chains of real Turns and
// need the serial group to finish those chains within the ordinary deadline.
// Model input sampling exercises hundreds of complete ModelCalls against live
// SQLite. Keep its storage writes off the workers running other suites.
export const BUN_SERIAL_TEST_FILES = [
	`${bunTestDirectory}/server/runtimeRealToolsJavaListener.prohibited.test.ts`,
	`${bunTestDirectory}/tooling/testing.test.ts`,
	`${bunTestDirectory}/storage/operationReadQueryBudget.test.ts`,
	`${bunTestDirectory}/server/orderedInputHistory.test.ts`,
	`${bunTestDirectory}/server/teammateNotifyNotice.test.ts`,
	`${bunTestDirectory}/storage/modelInputSampling.test.ts`,
];

export function bunSchedulingProjects(): TestProjectConfiguration[] {
	return [
		{
			extends: true,
			test: {
				name: "other-tests",
				include: [...configDefaults.include],
				exclude: [...configDefaults.exclude, `${bunTestDirectory}/**`],
				fileParallelism: false,
				maxWorkers: 1,
				sequence: { groupOrder: 1 },
			},
		},
		{
			extends: true,
			test: {
				name: "bun-parallel",
				include: configDefaults.include.map(
					(pattern) => `${bunTestDirectory}/${pattern}`,
				),
				exclude: [...configDefaults.exclude, ...BUN_SERIAL_TEST_FILES],
				pool: "forks",
				isolate: true,
				fileParallelism: true,
				maxWorkers: 8,
				sequence: { groupOrder: 2 },
			},
		},
		{
			extends: true,
			test: {
				name: "bun-serial",
				include: [...BUN_SERIAL_TEST_FILES],
				pool: "forks",
				isolate: true,
				fileParallelism: false,
				maxWorkers: 1,
				sequence: { groupOrder: 3 },
			},
		},
	];
}

// Vitest 4.1 does not forward CLI --exclude to inline projects. Preserve it
// alongside each project's own exclusions, including the serial fixtures.
export function preserveProjectExcludes(): Plugin {
	return {
		name: "nimblings:preserve-project-excludes",
		configureVitest({ project, vitest }) {
			project.config.exclude = [
				...new Set([...project.config.exclude, ...vitest.config.exclude]),
			];
		},
	};
}
