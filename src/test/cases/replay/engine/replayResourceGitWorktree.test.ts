import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	mkdirSync,
 realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { ReplayManifestCaptureDiagnostics } from "../../../tooling/replay/engine/replayResourceManifest";

import {
	captureReplayGitWorktreeSnapshot,
	compareReplayGitWorktreeSnapshots,
} from "../../../tooling/replay/engine/replayResourceGitWorktree";
import { darwinReplayResourceCapabilityReport } from "../../../tooling/replay/engine/replayResourceDarwin";
import { createProductionReplayResourceSandboxBackend } from "../../../tooling/replay/engine/replayResourceSandboxBackend";
import { testTime } from "../../../support/common/testTime";

describe("SANDBOX-001 replay Git worktree containment", () => {
	it("remediation 259 performs no Git discovery while evaluating preflight", () => {
		let discoveryCalls = 0;
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: {
				capabilityReport: darwinReplayResourceCapabilityReport,
				async snapshot() {
					return { processes: [], files: [], sockets: [] };
				},
				async isPortReleased() {
					return true;
				},
			},
			async git_worktree_root_factory() {
				discoveryCalls += 1;
				throw new Error("must not run during preflight");
			},
		});

		expect(backend.preflight().status).toBe("supported");
		expect(discoveryCalls).toBe(0);
	});

	it.each(["repository", "ancestor", "symlink alias"] as const)(
		"remediation 259 rejects an artifact root that is the %s of the repository",
		async (kind) => {
			const fixture = gitFixture(`artifact-${kind.replace(" ", "-")}`);
			try {
				const alias = join(fixture.root, "repository-alias");
				if (kind === "symlink alias") symlinkSync(fixture.repository, alias);
				const artifactRoot = kind === "repository"
					? fixture.repository
					: kind === "ancestor"
						? fixture.root
						: alias;

				await expect(
					captureReplayGitWorktreeSnapshot({
						repository_root: fixture.repository,
						artifact_root: artifactRoot,
						control: controlPolicy(),
					} as any),
				).rejects.toThrow(/artifact root.*repository/i);
			} finally {
				rmSync(fixture.root, { recursive: true, force: true });
			}
		},
	);

	it("remediation 259 rejects an exclusion that would hide the repository", async () => {
		const fixture = gitFixture("ancestor-exclusion");
		try {
			await expect(captureReplayGitWorktreeSnapshot({
				repository_root: fixture.repository,
				excluded_paths: [fixture.root],
				control: controlPolicy(),
			})).rejects.toThrow(/exclusion.*repository/i);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("remediation 259 excludes only the exact generated attempt while detecting sibling and mode changes", async () => {
		const fixture = gitFixture("narrow-exclusion");
		const generatedAttempt = join(
			fixture.repository,
			"artifacts",
			"run-259",
			"scenario-259",
		);
		try {
			const before = await captureReplayGitWorktreeSnapshot({
				repository_root: fixture.repository,
				excluded_paths: [generatedAttempt],
				artifact_root: join(fixture.repository, "artifacts"),
				control: controlPolicy(),
			} as any);
			mkdirSync(generatedAttempt, { recursive: true });
			writeFileSync(join(generatedAttempt, "owned.json"), "owned\n", "utf8");
			const sibling = join(fixture.repository, "artifacts", "user-sibling.txt");
			writeFileSync(sibling, "retain and detect\n", "utf8");
			chmodSync(fixture.tracked, 0o755);

			const after = await captureReplayGitWorktreeSnapshot({
				repository_root: fixture.repository,
				excluded_paths: [generatedAttempt],
				artifact_root: join(fixture.repository, "artifacts"),
				control: controlPolicy(),
			} as any);

			expect(compareReplayGitWorktreeSnapshots(before, after)).toEqual([
				{ path: "artifacts/user-sibling.txt", change: "created" },
				{ path: "tracked.txt", change: "modified" },
			]);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("remediation 259 refuses a pre-existing generated destination without changing its content", async () => {
		const fixture = gitFixture("preexisting-generated");
		const destination = join(
			fixture.repository,
			"artifacts",
			"run-259",
			"scenario-259",
		);
		const marker = join(destination, "user-marker.txt");
		mkdirSync(destination, { recursive: true });
		writeFileSync(marker, "preserve me\n", "utf8");
		try {
			await expect(
				captureReplayGitWorktreeSnapshot({
					repository_root: fixture.repository,
					excluded_paths: [destination],
					generated_paths: [destination],
					artifact_root: join(fixture.repository, "artifacts"),
					control: controlPolicy(),
				} as any),
			).rejects.toThrow(/generated destination already exists/i);
			await expect(Bun.file(marker).text()).resolves.toBe("preserve me\n");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("remediation 259 detects HEAD, index, type, deletion, creation, and same-size content deltas", async () => {
		const fixture = gitFixture("complete-delta");
		const typePath = join(fixture.repository, "type.txt");
		const deletedPath = join(fixture.repository, "deleted.txt");
		const indexPath = join(fixture.repository, "index.txt");
		const untrackedPath = join(fixture.repository, "untracked.txt");
		writeFileSync(typePath, "regular\n", "utf8");
		writeFileSync(deletedPath, "delete me\n", "utf8");
		writeFileSync(indexPath, "index old\n", "utf8");
		execFileSync("git", [
			"-C",
			fixture.repository,
			"add",
			"type.txt",
			"deleted.txt",
			"index.txt",
		]);
		execFileSync("git", [
			"-C",
			fixture.repository,
			"-c",
			"user.name=Offline Test",
			"-c",
			"user.email=offline@example.invalid",
			"commit",
			"-q",
			"-m",
			"delta baseline",
		]);
		writeFileSync(untrackedPath, "untracked old\n", "utf8");
		try {
			const before = await captureReplayGitWorktreeSnapshot({
				repository_root: fixture.repository,
				control: controlPolicy(),
			});
			writeFileSync(fixture.tracked, "changed content!\n", "utf8");
			chmodSync(fixture.tracked, 0o755);
			rmSync(typePath);
			symlinkSync("tracked.txt", typePath);
			rmSync(deletedPath);
			writeFileSync(join(fixture.repository, "created.txt"), "created\n", "utf8");
			writeFileSync(indexPath, "index new\n", "utf8");
			execFileSync("git", ["-C", fixture.repository, "add", "index.txt"]);
			writeFileSync(untrackedPath, "untracked new\n", "utf8");
			execFileSync("git", [
				"-C",
				fixture.repository,
				"-c",
				"user.name=Offline Test",
				"-c",
				"user.email=offline@example.invalid",
				"commit",
				"--allow-empty",
				"-q",
				"-m",
				"head changed",
			]);
			const after = await captureReplayGitWorktreeSnapshot({
				repository_root: fixture.repository,
				control: controlPolicy(),
			});

			expect(compareReplayGitWorktreeSnapshots(before, after)).toEqual([
				{ path: "@git/HEAD", change: "modified" },
				{ path: "created.txt", change: "created" },
				{ path: "deleted.txt", change: "deleted" },
				{ path: "index.txt", change: "modified" },
				{ path: "tracked.txt", change: "modified" },
				{ path: "type.txt", change: "modified" },
				{ path: "untracked.txt", change: "modified" },
			]);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it.sequential(
		"remediation 259 bounds Git control children under the explicit harness owner",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "nimblings-git-control-timeout-"));
			const bin = join(root, "bin");
			const repository = join(root, "repository");
			mkdirSync(bin);
			mkdirSync(repository);
			const fakeGit = join(bin, "git");
			writeFileSync(fakeGit, "#!/bin/sh\nsleep 0.25\nexit 1\n", "utf8");
			chmodSync(fakeGit, 0o755);
			const previousPath = process.env.PATH;
			process.env.PATH = `${bin}:${previousPath ?? "/usr/bin:/bin"}`;
			const startedAt = Date.now();
			try {
				await expect(
					captureReplayGitWorktreeSnapshot({
						repository_root: repository,
						control: controlPolicy(30),
					} as any),
				).rejects.toThrow(/Git worktree capture|control process/i);
				expect(Date.now() - startedAt).toBeLessThan(150);
			} finally {
				if (previousPath === undefined) delete process.env.PATH;
				else process.env.PATH = previousPath;
				rmSync(root, { recursive: true, force: true });
			}
		},
		testTime(5_000),
	);
});

function gitFixture(label: string): {
	root: string;
	repository: string;
	tracked: string;
} {
	const root = mkdtempSync(join(tmpdir(), `nimblings-git-${label}-`));
	const repository = join(root, "repository");
	mkdirSync(repository);
	execFileSync("git", ["init", "-q", repository]);
	const tracked = join(repository, "tracked.txt");
	writeFileSync(tracked, "tracked baseline\n", "utf8");
	execFileSync("git", ["-C", repository, "add", "tracked.txt"]);
	execFileSync("git", [
		"-C",
		repository,
		"-c",
		"user.name=Offline Test",
		"-c",
		"user.email=offline@example.invalid",
		"commit",
		"-q",
		"-m",
		"baseline",
	]);
	return { root, repository, tracked };
}

function controlPolicy(timeoutMs = 2_000) {
	return {
		owner: "replay_harness_control" as const,
		timeout_ms: timeoutMs,
	};
}


it("keeps a native Git failure and records its actual command and child PID", async () => {
 const fixture = gitFixture("capture-diagnostics");
 const normalizedRoot = realpathSync(fixture.root);
 const diagnostics = new ReplayManifestCaptureDiagnostics({ run_id: "git-diagnostics", attempt_id: "attempt-01" });
 const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
 try {
  // The fixture root contains a repository but is not itself a Git worktree.
  await expect(captureReplayGitWorktreeSnapshot({ repository_root: fixture.root, control: controlPolicy(), diagnostics }))
   .rejects.toThrow("Replay Git worktree capture failed");
  await vi.waitFor(() => {
   diagnostics.report("test_failure");
   const snapshot = JSON.parse(String(warn.mock.lastCall![0]).slice("[replay-manifest-capture] ".length));
   expect(snapshot.pending_count).toBe(0);
   expect(snapshot.failed).toMatchObject({ phase: "git", target_path: normalizedRoot, process_id: expect.any(Number) });
   expect(snapshot.failed.process_id).toBeGreaterThan(0);
   expect(snapshot.failed.command.slice(0, 3)).toEqual(["git", "-C", normalizedRoot]);
  }, { timeout: testTime(1_000) });
 } finally { warn.mockRestore(); rmSync(fixture.root, { recursive: true, force: true }); }
});
