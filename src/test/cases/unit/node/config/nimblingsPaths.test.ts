import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testTime } from "../../../../support/common/testTime";
import {
	WorkspaceIndexError,
	canonicalWorkspacePath,
	configFilePaths,
	ensureWorkspaceId,
	ensureWorkspaceStoragePaths,
	lookupWorkspaceId,
	lookupWorkspaceStoragePaths,
	readWorkspaceIndex,
	resolveDefaultSkillPaths,
	resolveGlobalNimblingsPaths,
	resolveNimblingsHome,
	resolveProjectControlPaths,
	resolveWorkspaceStoragePathsForId,
} from "../../../../../config";

const ownedDirs: string[] = [];

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of ownedDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	ownedDirs.push(dir);
	return dir;
}

describe("NimblingsPaths and workspace index", () => {
	it("isolates the test runner NIMBLINGS_HOME away from the developer home directory and survives unstubAllEnvs", () => {
		const initialHome = resolveNimblingsHome();
		const realHome = resolve(homedir(), ".nimblings");
		expect(initialHome).not.toBe(realHome);

		const customHome = makeTempDir("nimblings-stubbed-home-");
		vi.stubEnv("NIMBLINGS_HOME", customHome);
		expect(resolveNimblingsHome()).toBe(resolve(customHome));

		vi.unstubAllEnvs();
		expect(resolveNimblingsHome()).toBe(initialHome);
		expect(resolveNimblingsHome()).not.toBe(realHome);
	});

	it("gives each worker process its own isolated NIMBLINGS_HOME even when parent env is pre-populated", async () => {
		const helperUrl = new URL("../../../../support/common/isolatedNimblingsHome.ts", import.meta.url).href;
		const [homeA, homeB] = await Promise.all([
			runBunSnippet(
				`import { ensureIsolatedTestNimblingsHome } from ${JSON.stringify(helperUrl)};
				console.log(ensureIsolatedTestNimblingsHome());`,
				{ NIMBLINGS_HOME: resolve(homedir(), ".nimblings"), NIMBLINGS_TEST_ISOLATED_HOME: "1" },
			),
			runBunSnippet(
				`import { ensureIsolatedTestNimblingsHome } from ${JSON.stringify(helperUrl)};
				console.log(ensureIsolatedTestNimblingsHome());`,
				{ NIMBLINGS_HOME: resolve(homedir(), ".nimblings"), NIMBLINGS_TEST_ISOLATED_HOME: "1" },
			),
		]);
		expect(homeA).not.toBe(homeB);
		expect(resolve(homeA)).not.toBe(resolve(homedir(), ".nimblings"));
		expect(resolve(homeB)).not.toBe(resolve(homedir(), ".nimblings"));
	});

	it("resolves NIMBLINGS_HOME dynamically without top-level caching", () => {
		const homeA = makeTempDir("nimblings-home-a-");
		const homeB = makeTempDir("nimblings-home-b-");
		vi.stubEnv("NIMBLINGS_HOME", homeA);
		expect(resolveNimblingsHome()).toBe(resolve(homeA));
		expect(resolveGlobalNimblingsPaths().configFile).toBe(join(resolve(homeA), "config.json"));
		expect(configFilePaths({ projectRoot: makeTempDir("nimblings-proj-") }).global).toBe(
			join(resolve(homeA), "config.json"),
		);
		expect(resolveDefaultSkillPaths({ projectRoot: makeTempDir("nimblings-proj-skill-") }).global).toBe(
			join(resolve(homeA), "skills"),
		);

		vi.stubEnv("NIMBLINGS_HOME", homeB);
		expect(resolveNimblingsHome()).toBe(resolve(homeB));
		expect(resolveGlobalNimblingsPaths().credentialsFile).toBe(
			join(resolve(homeB), "credentials.json"),
		);

		const customUserHome = makeTempDir("nimblings-user-home-");
		expect(resolveNimblingsHome({ userHome: customUserHome })).toBe(
			join(resolve(customUserHome), ".nimblings"),
		);
		expect(resolveNimblingsHome({ nimblingsHome: homeA, userHome: customUserHome })).toBe(
			resolve(homeA),
		);
	});

	it("computes global, project control, and workspace paths purely without creating files", () => {
		const base = makeTempDir("nimblings-pure-");
		const home = join(base, "home-does-not-exist");
		const project = join(base, "project-does-not-exist");

		const globalPaths = resolveGlobalNimblingsPaths({ nimblingsHome: home });
		expect(globalPaths).toEqual({
			home: resolve(home),
			configFile: join(resolve(home), "config.json"),
			credentialsFile: join(resolve(home), "credentials.json"),
			skillsDir: join(resolve(home), "skills"),
			workspacesDir: join(resolve(home), "workspaces"),
			workspaceIndexFile: join(resolve(home), "workspaces", "index.json"),
		});

		const control = resolveProjectControlPaths(project);
		expect(control).toEqual({
			projectRoot: resolve(project),
			controlDir: join(resolve(project), ".nimblings"),
			gitignoreFile: join(resolve(project), ".nimblings", ".gitignore"),
			projectConfigFile: join(resolve(project), ".nimblings", "project.json"),
			projectLocalConfigFile: join(resolve(project), ".nimblings", "project.local.json"),
			graphTemplatesDir: join(resolve(project), ".nimblings", "graphTemplates"),
			graphTemplatesLocalDir: join(resolve(project), ".nimblings", "graphTemplates.local"),
			teammatesDir: join(resolve(project), ".nimblings", "teammates"),
			teammatesLocalDir: join(resolve(project), ".nimblings", "teammates.local"),
			skillsDir: join(resolve(project), ".nimblings", "skills"),
			skillsLocalDir: join(resolve(project), ".nimblings", "skills.local"),
		});

		expect(lookupWorkspaceStoragePaths(project, { nimblingsHome: home })).toBeUndefined();
		expect(existsSync(home)).toBe(false);
		expect(existsSync(project)).toBe(false);
	});

	it("registers stable workspace IDs across symlink aliases and rejects overlapping or symlink-escaped roots", () => {
		const base = makeTempDir("nimblings-ws-");
		const home = join(base, "home");
		const project = join(base, "real-project");
		const link = join(base, "linked-project");
		mkdirSync(project, { recursive: true });
		symlinkSync(project, link);

		const first = ensureWorkspaceStoragePaths(project, { nimblingsHome: home });
		expect(first.workspaceId).toMatch(/^ws_[a-f0-9]{24}$/u);
		expect(existsSync(join(home, "workspaces", "index.json"))).toBe(true);
		expect(existsSync(first.sessionsDir)).toBe(false);
		expect(existsSync(first.artifactsDir)).toBe(false);
		expect(existsSync(first.inputUploadsDir)).toBe(false);

		const viaLink = lookupWorkspaceStoragePaths(link, { nimblingsHome: home });
		expect(viaLink?.workspaceId).toBe(first.workspaceId);
		expect(first.sessionArtifactsDir("sess_1")).toBe(
			join(first.artifactsDir, "sess_1"),
		);

		expect(() => first.sessionArtifactsDir("../escape")).toThrow();
		expect(() => resolveWorkspaceStoragePathsForId("../escape", { nimblingsHome: home })).toThrow(
			WorkspaceIndexError,
		);
		// Must reject direct children whose basename starts with "..", such as ..private.
		expect(() =>
			ensureWorkspaceId({ projectRoot: project, nimblingsHome: join(project, "..private") }),
		).toThrow(/nimblings_home_overlaps_project/u);
		expect(() =>
			ensureWorkspaceId({ projectRoot: join(home, "nested-repo"), nimblingsHome: home }),
		).toThrow(/nimblings_home_overlaps_project/u);

		// Must reject a workspaces symlink pointing inside the project tree without writing inside project.
		const escapedHome = join(base, "escaped-home");
		const projectSub = join(project, "target-dir");
		mkdirSync(escapedHome, { recursive: true });
		mkdirSync(projectSub, { recursive: true });
		symlinkSync(projectSub, join(escapedHome, "workspaces"));
		expect(() =>
			lookupWorkspaceId({ projectRoot: project, nimblingsHome: escapedHome }),
		).toThrow(/workspace_index_boundary_escaped/u);
		expect(() =>
			ensureWorkspaceId({ projectRoot: project, nimblingsHome: escapedHome }),
		).toThrow(/workspace_index_boundary_escaped/u);
		expect(existsSync(join(projectSub, "index.json"))).toBe(false);
	});

	it("rejects duplicate workspace_id mappings in index.json without silently rebuilding", () => {
		const base = makeTempDir("nimblings-dup-id-");
		const home = join(base, "home");
		const projectA = join(base, "project-a");
		const projectB = join(base, "project-b");
		mkdirSync(join(home, "workspaces"), { recursive: true });
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });
		const dupId = "ws_0123456789abcdef01234567";
		writeFileSync(
			join(home, "workspaces", "index.json"),
			JSON.stringify({
				version: 1,
				workspaces: {
					[canonicalWorkspacePath(projectA)]: dupId,
					[canonicalWorkspacePath(projectB)]: dupId,
				},
			}),
		);

		expect(() => readWorkspaceIndex(home)).toThrow(/workspace_index_corrupt/u);
		expect(() =>
			ensureWorkspaceId({ projectRoot: projectA, nimblingsHome: home }),
		).toThrow(/workspace_index_corrupt/u);
	});

	it("never evicts an aged lock held by a live process or a fresh unreadable lock", () => {
		const base = makeTempDir("nimblings-live-lock-");
		const home = join(base, "home");
		const project = join(base, "project");
		const lockDir = join(home, "workspaces", "index.json.lock");
		mkdirSync(lockDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		const liveToken = "aabbccddeeff001122334455";
		const ownerPath = join(lockDir, `owner-${liveToken}.json`);
		writeFileSync(
			ownerPath,
			JSON.stringify({ pid: process.pid, token: liveToken, created_at: Date.now() - 120_000 }),
		);
		const past = new Date(Date.now() - 120_000);
		utimesSync(ownerPath, past, past);

		expect(() =>
			ensureWorkspaceId({ projectRoot: project, nimblingsHome: home, lockTimeoutMs: testTime(80) }),
		).toThrow(/workspace_index_lock_timeout/u);
		expect(JSON.parse(readFileSync(ownerPath, "utf8"))).toMatchObject({
			pid: process.pid,
			token: liveToken,
		});

		// Fresh unreadable lock metadata must not be deleted prematurely.
		rmSync(ownerPath);
		const unreadablePath = join(lockDir, "owner-00112233445566778899aabb.json");
		writeFileSync(unreadablePath, "{not-json");
		expect(() =>
			ensureWorkspaceId({ projectRoot: project, nimblingsHome: home, lockTimeoutMs: testTime(80) }),
		).toThrow(/workspace_index_lock_timeout/u);
		expect(existsSync(unreadablePath)).toBe(true);
	});

	it("refuses symlinked lock paths and never deletes non-owner files during lock reclamation", () => {
		const base = makeTempDir("nimblings-lock-symlink-");
		const home = join(base, "home");
		const project = join(base, "project");
		const externalDir = join(base, "external-victim");
		mkdirSync(join(home, "workspaces"), { recursive: true });
		mkdirSync(project, { recursive: true });
		mkdirSync(externalDir, { recursive: true });

		const victimFile = join(externalDir, "important.txt");
		const victimOwnerLikeFile = join(externalDir, "owner-deadbeef0011223344556677.json");
		writeFileSync(victimFile, "do not delete");
		writeFileSync(victimOwnerLikeFile, "{not-json");
		const aged = new Date(Date.now() - 120_000);
		utimesSync(victimFile, aged, aged);
		utimesSync(victimOwnerLikeFile, aged, aged);

		const lockDir = join(home, "workspaces", "index.json.lock");
		symlinkSync(externalDir, lockDir);

		expect(() =>
			ensureWorkspaceId({ projectRoot: project, nimblingsHome: home, lockTimeoutMs: testTime(80) }),
		).toThrow(/workspace_index_corrupt/u);
		expect(readFileSync(victimFile, "utf8")).toBe("do not delete");
		expect(readFileSync(victimOwnerLikeFile, "utf8")).toBe("{not-json");

		// Even inside a real lock directory, unrelated aged files are never unlinked.
		rmSync(lockDir);
		mkdirSync(lockDir, { recursive: true });
		const strayFile = join(lockDir, "stray.txt");
		writeFileSync(strayFile, "keep");
		utimesSync(strayFile, aged, aged);
		expect(() =>
			ensureWorkspaceId({ projectRoot: project, nimblingsHome: home, lockTimeoutMs: testTime(80) }),
		).toThrow(/workspace_index_lock_timeout/u);
		expect(readFileSync(strayFile, "utf8")).toBe("keep");
	});

	it("safely reclaims a dead-owner lock directory when multiple processes race to register distinct projects", async () => {
		const base = makeTempDir("nimblings-dead-race-");
		const home = join(base, "home");
		const projects = Array.from({ length: 6 }, (_, i) => join(base, `project-${i}`));
		const lockDir = join(home, "workspaces", "index.json.lock");
		mkdirSync(lockDir, { recursive: true });
		for (const p of projects) mkdirSync(p, { recursive: true });

		const deadOwnerPath = join(lockDir, "owner-deadbeefdeadbeefdeadbeef.json");
		writeFileSync(
			deadOwnerPath,
			JSON.stringify({
				pid: 999_999_999,
				token: "deadbeefdeadbeefdeadbeef",
				created_at: Date.now() - 60_000,
			}),
		);
		const past = new Date(Date.now() - 60_000);
		utimesSync(deadOwnerPath, past, past);

		const moduleUrl = new URL("../../../../../config/workspaceIndex.ts", import.meta.url).href;
		const ids = await Promise.all(
			projects.map((project) =>
				runBunSnippet(
					`import { ensureWorkspaceId } from ${JSON.stringify(moduleUrl)};
					console.log(ensureWorkspaceId({ projectRoot: ${JSON.stringify(project)}, nimblingsHome: ${JSON.stringify(home)} }));`,
				),
			),
		);
		expect(new Set(ids).size).toBe(6);
		const index = readWorkspaceIndex(home);
		expect(Object.keys(index.workspaces)).toHaveLength(6);
		for (let i = 0; i < projects.length; i++) {
			expect(index.workspaces[canonicalWorkspacePath(projects[i])]).toBe(ids[i]);
		}
		expect(readdirSync(join(home, "workspaces"))).toEqual(["index.json"]);
	});

	it("handles concurrent multi-process workspace registration without duplicate IDs or lost entries", async () => {
		const base = makeTempDir("nimblings-concurrent-index-");
		const home = join(base, "home");
		const sharedProject = join(base, "shared-project");
		const extraProjects = [
			join(base, "project-alpha"),
			join(base, "project-beta"),
			join(base, "project-gamma"),
		];
		mkdirSync(sharedProject, { recursive: true });
		for (const p of extraProjects) mkdirSync(p, { recursive: true });

		const workerTargets = [
			sharedProject,
			sharedProject,
			sharedProject,
			sharedProject,
			sharedProject,
			...extraProjects,
		];
		const moduleUrl = new URL("../../../../../config/workspaceIndex.ts", import.meta.url).href;
		const results = await Promise.all(
			workerTargets.map((target) =>
				runBunSnippet(
					`import { ensureWorkspaceId } from ${JSON.stringify(moduleUrl)};
					console.log(ensureWorkspaceId({ projectRoot: ${JSON.stringify(target)}, nimblingsHome: ${JSON.stringify(home)} }));`,
				),
			),
		);

		const sharedIds = new Set(results.slice(0, 5));
		expect(sharedIds.size).toBe(1);
		const allIds = new Set(results);
		expect(allIds.size).toBe(4);

		const index = readWorkspaceIndex(home);
		expect(Object.keys(index.workspaces)).toHaveLength(4);
		expect(index.workspaces[canonicalWorkspacePath(sharedProject)]).toBe(results[0]);
		for (let i = 0; i < extraProjects.length; i++) {
			expect(index.workspaces[canonicalWorkspacePath(extraProjects[i])]).toBe(results[5 + i]);
		}
		expect(readdirSync(join(home, "workspaces"))).toEqual(["index.json"]);
	});
});

function runBunSnippet(
	code: string,
	extraEnv: Record<string, string> = {},
): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn("bun", ["-e", code], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...extraEnv },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("close", (exitCode) => {
			if (exitCode !== 0) {
				reject(new Error(`Child exited with ${exitCode}: ${stderr}`));
				return;
			}
			resolvePromise(stdout.trim());
		});
	});
}
