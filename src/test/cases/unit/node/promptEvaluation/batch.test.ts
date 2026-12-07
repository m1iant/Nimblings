import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runEvaluationBatch } from "../../../../tooling/promptEvaluation/batch";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

const owned = resolve("artifacts/prompt-evaluation");
const paths: string[] = [];
let sequence = 0;
let createdParent = false;

function childArgument(args: string[], name: string): string {
	const index = args.indexOf(name);
	const value = args[index + 1];
	if (index < 0 || !value) throw new Error(`Missing child argument ${name}`);
	return value;
}

afterEach(() => {
	spawnMock.mockReset();
	for (const path of paths.splice(0))
		rmSync(path, { recursive: true, force: true });
	if (createdParent) {
		try {
			rmdirSync(owned);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
		}
		createdParent = false;
	}
});

describe("prompt evaluation batch model selection", () => {
	it.each(
		[undefined, [], [""], ["   "], [" padded "], ["same", "same"]].map(
			(models) => ({ models }),
		),
	)(
		"rejects invalid models before reading source or starting a provider: %j",
		async ({ models }) => {
			await expect(
				runEvaluationBatch({
					sourceRoot: "missing-source-must-not-be-read",
					arm: "unused",
					models: models as string[],
				}),
			).rejects.toThrow("distinct, nonblank model IDs");
			expect(spawnMock).not.toHaveBeenCalled();
		},
	);

	it("uses every selected model in the manifest and child arguments with distinct repeat paths", async () => {
		const arm = `offline-batch-models-${process.pid}-${++sequence}`;
		const sourceRoot = join(owned, `${arm}-source`);
		const batchRoot = join(owned, `${arm}-batch`);
		createdParent = !existsSync(owned);
		paths.push(sourceRoot, batchRoot);
		mkdirSync(sourceRoot, { recursive: true });
		spawnMock.mockImplementation((ignoredCommand: string, args: string[]) => {
			const artifactRoot = childArgument(args, "--artifact-root");
			mkdirSync(artifactRoot);
			writeFileSync(
				join(artifactRoot, "summary.json"),
				JSON.stringify({
					success: true,
					checks: [],
					model_calls: [],
					wire_requests: [],
				}),
			);
			const child = Object.assign(new EventEmitter(), {
				pid: 900_000 + spawnMock.mock.calls.length,
			});
			queueMicrotask(() => child.emit("close", 0, null));
			return child;
		});
		const models = ["sample-model-a", "vendor-a/shared", "vendor-b/shared"];
		const result = await runEvaluationBatch({
			sourceRoot,
			arm,
			models,
			cases: ["captain-nine-results-reload"],
		});
		expect(result).toMatchObject({
			completed: 6,
			planned: 6,
			halted: false,
			active_pids: [],
		});
		const manifest = JSON.parse(
			readFileSync(join(batchRoot, "plan.json"), "utf8"),
		);
		expect(manifest.models).toEqual(models);
		expect(
			manifest.plan.map((sample: { model: string }) => sample.model),
		).toEqual([...models, ...models]);
		const args = spawnMock.mock.calls.map((call) => call[1] as string[]);
		expect(args.map((argv) => childArgument(argv, "--model"))).toEqual([
			...models,
			...models,
		]);
		const roots = args.map((argv) => childArgument(argv, "--artifact-root"));
		expect(new Set(roots).size).toBe(6);
		expect(roots.every((path) => dirname(path) === batchRoot)).toBe(true);
		expect(
			JSON.parse(readFileSync(join(batchRoot, "results.json"), "utf8")),
		).toHaveLength(6);
	});
});
