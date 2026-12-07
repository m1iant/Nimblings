import { testTime } from "../common/testTime";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export function coverageChildPids(): number[] {
	const directory =
		process.env.NIMBLINGS_TYPESCRIPT_CHILD_COVERAGE_DIRECTORY?.trim();
	if (!directory) return [];
	try {
		return readdirSync(resolve(directory, "started"))
			.flatMap((entry) =>
				/^(\d+)\.json$/u.exec(entry)?.[1]
					? [Number.parseInt(entry, 10)]
					: [],
			)
			.sort((left, right) => left - right);
	} catch {
		return [];
	}
}

export async function waitForCoverageChildCheckpoint(
	previousPids: number[],
): Promise<void> {
	if (!process.env.NIMBLINGS_TYPESCRIPT_CHILD_COVERAGE_DIRECTORY?.trim()) {
		await new Promise<void>((resolvePromise) => {
			setTimeout(resolvePromise, 25);
		});
		return;
	}
	const previous = new Set(previousPids);
	const limitMs = testTime(1_000);
	const deadline = Date.now() + limitMs;
	while (Date.now() < deadline) {
		const startedPid = coverageChildPids().find((pid) => !previous.has(pid));
		if (
			startedPid !== undefined &&
			coverageFragmentHasPositiveCounter(startedPid)
		) {
			return;
		}
		await new Promise<void>((resolvePromise) => {
			setTimeout(resolvePromise, 10);
		});
	}
	throw new Error(
		`Coverage cancellation child did not write a positive checkpoint within ${limitMs}ms.`,
	);
}

export function recordCoverageScenario(
	kind: "successful" | "timeout" | "cancel" | "spawn_failure",
	pidsBefore: number[],
): void {
	const directory =
		process.env.NIMBLINGS_TYPESCRIPT_CHILD_COVERAGE_DIRECTORY?.trim();
	if (!directory) return;
	const previous = new Set(pidsBefore);
	const startedPids = coverageChildPids().filter((pid) => !previous.has(pid));
	if (kind === "spawn_failure" && startedPids.length !== 0) {
		throw new Error("Spawn-failure coverage scenario unexpectedly started a child.");
	}
	if (kind !== "spawn_failure" && startedPids.length !== 1) {
		throw new Error(
			`${kind} coverage scenario started ${startedPids.length}/1 children.`,
		);
	}
	if (
		(kind === "timeout" || kind === "cancel") &&
		!coverageFragmentHasPositiveCounter(startedPids[0] as number)
	) {
		throw new Error(`${kind} child did not retain a positive coverage fragment.`);
	}
	const scenarioDirectory = resolve(directory, "scenarios");
	mkdirSync(scenarioDirectory, { recursive: true });
	writeFileSync(
		resolve(scenarioDirectory, `${kind}.json`),
		`${JSON.stringify({ kind, started_pids: startedPids })}\n`,
		"utf8",
	);
}

function coverageFragmentHasPositiveCounter(pid: number): boolean {
	const directory =
		process.env.NIMBLINGS_TYPESCRIPT_CHILD_COVERAGE_DIRECTORY?.trim();
	if (!directory) return false;
	try {
		const fragment = JSON.parse(
			readFileSync(resolve(directory, "fragments", `${pid}.json`), "utf8"),
		) as Record<
			string,
			{
				s: Record<string, number>;
				f: Record<string, number>;
				b: Record<string, number[]>;
			}
		>;
		return Object.values(fragment).some(
			(file) =>
				Object.values(file.s).some((count) => count > 0) ||
				Object.values(file.f).some((count) => count > 0) ||
				Object.values(file.b)
					.flat()
					.some((count) => count > 0),
		);
	} catch {
		return false;
	}
}
