import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
	ReplayResourceObserver,
	ReplayResourceRawSnapshot,
} from "../../../tooling/replay/engine/replayResourceContract";
import {
	DarwinReplayResourceObserver,
	darwinReplayResourceCapabilityReport,
} from "../../../tooling/replay/engine/replayResourceDarwin";
import { LinuxReplayResourceObserver } from "../../../tooling/replay/engine/replayResourceLinux";
import {
	createProductionReplayResourceSandboxBackend,
	validateProductionReplayResourcePreflight,
} from "../../../tooling/replay/engine/replayResourceSandboxBackend";
import { attestReplayResourceRuntimeQuiescence } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("SANDBOX-001 production replay-resource backend", () => {
	it.skipIf(process.platform !== "linux")("observes a native Linux process, writable file and listening socket before verifying release", async () => {
		const backend = createProductionReplayResourceSandboxBackend();
		const preflight = backend.preflight();
		expect(validateProductionReplayResourcePreflight(preflight)).toBe(true);
		expect(preflight).toMatchObject({ status: "supported", capability_record: {
			backend_kind: "linux_replay_resource",
			supported_targets: [{ host: "linux", architecture: process.arch }],
			resource_capabilities: { adapter: "linux_lsof_snapshot", capabilities: { syscall_history: "unsupported" } },
		} });

		const observer = new LinuxReplayResourceObserver();
		const file = join(tempRoot(), "open-for-write");
		const descriptor = openSync(file, "w");
		const listener = createServer();
		let releasedPort: number;
		try {
			await new Promise<void>((resolve, reject) => {
				listener.once("error", reject);
				listener.listen(0, "127.0.0.1", resolve);
			});
			releasedPort = (listener.address() as { port: number }).port;
			const snapshot = await observer.snapshot([{ pid: process.pid, process_group_id: null }]);
			expect(snapshot.processes).toContainEqual(expect.objectContaining({ pid: process.pid }));
			expect(snapshot.files).toContainEqual(expect.objectContaining({ pid: process.pid, path: file, access: "w" }));
			expect(snapshot.sockets).toContainEqual(expect.objectContaining({ pid: process.pid, local_host: "127.0.0.1", local_port: releasedPort, listening: true }));
			expect(await observer.isPortReleased("127.0.0.1", releasedPort)).toBe(false);
		} finally {
			closeSync(descriptor);
			if (listener.listening) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
		}
		expect(await observer.isPortReleased("127.0.0.1", releasedPort)).toBe(true);
	});

	it("checkpoint port reuse probes the exact old port and refuses an existing holder", async () => {
		const listener = createServer();
		await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
		const port = (listener.address() as { port: number }).port;
		await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
		const root = tempRoot();
		const backend = createProductionReplayResourceSandboxBackend({ platform: "darwin", observer: cleanObserver(),
			owned_paths_factory: () => ownedPaths(root, "takeover-port"), observation_interval_ms: 0 });
		const request = { run_id: "takeover-port-run", scenario_id: "synthetic-scenario", mode: "replay" as const,
			artifact_root: join(root, "artifacts"), requested_loopback_ports: 1, requested_loopback_port_values: [port] };
		const attempt = await backend.acquire(request);
		try { expect(attempt.binding.tool_environment.NIMBLINGS_REPLAY_PORT).toBe(String(port)); }
		finally { attestReplayResourceRuntimeQuiescence(attempt.binding); await attempt.finalize("succeeded"); }
		await new Promise<void>(resolve => listener.listen(port, "127.0.0.1", resolve));
		try { await expect(backend.acquire({ ...request, run_id: "occupied-takeover-port" })).rejects.toThrow(); }
		finally { await new Promise<void>(resolve => listener.close(() => resolve())); }
	});

	it("selects a truthful versioned Darwin profile instead of the unsupported portable default", async () => {
		const root = tempRoot();
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-darwin-production",
			owned_paths_factory: () => ownedPaths(root, "darwin"),
			allocate_listener: async () => ({ host: "127.0.0.1", port: 43191 }),
			observation_interval_ms: 0,
		});

		const preflight = backend.preflight();
		expect(preflight).toMatchObject({
			schema_version: 1,
			status: "supported",
			capability_record: {
				backend_kind: "darwin_replay_resource",
				resource_capabilities: {
					adapter: "darwin_lsof_snapshot",
					capabilities: {
						structured_file_mutation_boundary: "enforce",
						process_spawn_registration: "continuous",
						process_descendants: "snapshot",
						syscall_history: "unsupported",
						network_pre_packet_denial: "unsupported",
						hostile_code_confinement: "unsupported",
					},
				},
				legacy_linux_capabilities: {
					mount_boundary: "unsupported",
					pid_namespace: "unsupported",
					network_namespace: "unsupported",
					cgroup_resource_controls: "unsupported",
				},
			},
		});
		expect(validateProductionReplayResourcePreflight(preflight)).toBe(true);

		const attempt = await backend.acquire({
			run_id: "production-darwin-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained-artifacts"),
		});
		expect(attempt.binding.listener).toEqual({
			host: "127.0.0.1",
			port: 43191,
		});
		expect(attempt.binding.tool_environment.NIMBLINGS_REPLAY_PORT).toBe("43191");
		expect(attempt.binding.tool_environment).not.toHaveProperty(
			"PLAYWRIGHT_BROWSERS_PATH",
		);
		expect(
			existsSync(join(attempt.binding.owned_paths.workspace, "node_modules")),
		).toBe(false);
		expect(
			existsSync(
				join(
					attempt.binding.owned_paths.home,
					"Library",
					"Caches",
					"ms-playwright",
				),
			),
		).toBe(false);
		writeFileSync(join(root, "retained-artifact.txt"), "retained", "utf8");
		attestReplayResourceRuntimeQuiescence(attempt.binding);
		const report = await attempt.finalize("succeeded");
		expect(report).toMatchObject({
			status: "completed",
			identity: {
				run_id: "production-darwin-run",
				attempt_id: "attempt-darwin-production",
			},
			automatic_llm_retry: false,
			ledger: {
				verified: {
					owned_paths_removed: true,
					ports: [{ host: "127.0.0.1", port: 43191, released: true }],
				},
			},
		});
		expect(() =>
			writeFileSync(join(root, "retained-artifact-2.txt"), "retained", "utf8"),
		).not.toThrow();
	});

	it("separates an explicitly requested Scenario tool port from the product listener and verifies both", async () => {
		const root = tempRoot();
		const allocated = [43_192, 43_193];
		const released: Array<{ host: string; port: number }> = [];
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: {
				...cleanObserver(),
				async isPortReleased(host, port) {
					released.push({ host, port });
					return true;
				},
			},
			attempt_id_factory: () => "attempt-separated-port",
			owned_paths_factory: () => ownedPaths(root, "separated-port"),
			allocate_listener: vi.fn(async () => {
				const nextPort = allocated.shift();
				if (nextPort === undefined) throw new Error("Test listener allocation exhausted.");
				return { host: "127.0.0.1", port: nextPort };
			}),
			observation_interval_ms: 0,
		});

		const attempt = await backend.acquire({
			run_id: "separated-port-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained-artifacts"),
			requested_loopback_ports: 1,
		});

		expect(attempt.binding.listener).toEqual({ host: "127.0.0.1", port: 43_192 });
		expect(attempt.binding.tool_environment.NIMBLINGS_REPLAY_PORT).toBe("43193");
		expect(
			Object.keys(attempt.binding.tool_environment).filter((name) =>
				name.startsWith("NIMBLINGS_REPLAY_PORT")
			),
		).toEqual(["NIMBLINGS_REPLAY_PORT"]);
		expect(attempt.binding.listener.port).not.toBe(
			Number(attempt.binding.tool_environment.NIMBLINGS_REPLAY_PORT),
		);
		expect(attempt.binding.tool_environment).not.toHaveProperty(
			"NIMBLINGS_REPLAY_PRODUCT_PORT",
		);
		expect(attempt.binding).toMatchObject({
			listener: { host: "127.0.0.1", port: 43_192 },
		});
		expect(attempt.binding.tool_environment).toMatchObject({
			NIMBLINGS_REPLAY_PORT: "43193",
		});
		expect(attempt.binding.owned_paths).toEqual(ownedPaths(root, "separated-port"));

		attestReplayResourceRuntimeQuiescence(attempt.binding);
		const report = await attempt.finalize("succeeded");
		expect(report.ledger.declared.ports).toEqual([
			{ host: "127.0.0.1", port: 43_192 },
			{
				host: "127.0.0.1",
				port: 43_193,
				environment_variable: "NIMBLINGS_REPLAY_PORT",
			},
		]);
		expect(report.ledger.granted.ports).toEqual(report.ledger.declared.ports);
		expect(report.ledger.verified.ports).toEqual([
			{ host: "127.0.0.1", port: 43_192, released: true },
			{ host: "127.0.0.1", port: 43_193, released: true },
		]);
		expect(released).toEqual([
			{ host: "127.0.0.1", port: 43_192 },
			{ host: "127.0.0.1", port: 43_193 },
		]);
	});

	it("keeps an explicit zero-port Scenario product-only and exposes no Scenario port variable", async () => {
		const root = tempRoot();
		const allocateListener = vi.fn(async () => ({
			host: "127.0.0.1",
			port: 43_194,
		}));
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-zero-tool-port",
			owned_paths_factory: () => ownedPaths(root, "zero-tool-port"),
			allocate_listener: allocateListener,
			observation_interval_ms: 0,
		});

		const attempt = await backend.acquire({
			run_id: "zero-tool-port-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained-artifacts"),
			requested_loopback_ports: 0,
		});

		expect(allocateListener).toHaveBeenCalledTimes(1);
		expect(attempt.binding.listener.port).toBe(43_194);
		expect(attempt.binding.tool_environment).not.toHaveProperty("NIMBLINGS_REPLAY_PORT");
		attestReplayResourceRuntimeQuiescence(attempt.binding);
		const report = await attempt.finalize("succeeded");
		expect(report.ledger.granted.ports).toEqual([
			{ host: "127.0.0.1", port: 43_194 },
		]);
		expect(report.ledger.verified.ports).toEqual([
			{ host: "127.0.0.1", port: 43_194, released: true },
		]);
	});

	it("provisions the requested project Playwright view read-only inside owned paths and removes it", async () => {
		const root = tempRoot();
		const paths = ownedPaths(root, "project-playwright");
		const fixture = projectPlaywrightSource(root);
		const sourcePackageBefore = readFileSync(fixture.packageCanary, "utf8");
		const sourceBrowserBefore = readFileSync(fixture.browserCanary, "utf8");
		const sourceBundleBefore = readFileSync(fixture.coreBundle);
		const sourceBundleMtimeBefore = statSync(fixture.coreBundle).mtimeMs;
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			architecture: fixture.architecture,
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-project-playwright",
			owned_paths_factory: () => paths,
			allocate_listener: async () => ({ host: "127.0.0.1", port: 43_195 }),
			observation_interval_ms: 0,
			project_playwright_runtime_source_factory: () => fixture.source,
		});

		const attempt = await backend.acquire({
			run_id: "project-playwright-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained-artifacts"),
			requested_loopback_ports: 0,
			browser_runtime: "project_playwright",
		});
		const nodeModules = join(paths.workspace, "node_modules");
		const browserCache = join(
			paths.home,
			"Library",
			"Caches",
			"ms-playwright",
		);
		const clonedTestEntry = join(
			nodeModules,
			"@playwright",
			"test",
			"index.js",
		);
		expect(readFileSync(clonedTestEntry, "utf8")).toBe(
			"module.exports = require('playwright');\n",
		);
		const clonedCoreBundle = readFileSync(
			join(nodeModules, "playwright-core", "lib", "coreBundle.js"),
			"utf8",
		);
		expect(clonedCoreBundle).toContain("detached: false,");
		expect(clonedCoreBundle).toContain(
			'process.kill(spawnedProcess.pid, "SIGKILL");',
		);
		expect(clonedCoreBundle).not.toContain(
			'detached: process.platform !== "win32",',
		);
		expect(clonedCoreBundle).not.toContain(
			'process.kill(-spawnedProcess.pid, "SIGKILL");',
		);
		expect(
			existsSync(
				join(
					browserCache,
					"chromium_headless_shell-1228",
					`chrome-headless-shell-mac-${fixture.architecture}`,
					"chrome-headless-shell",
				),
			),
		).toBe(true);
		assertReadOnlyPlainTree(nodeModules);
		assertReadOnlyPlainTree(browserCache);
		expect(() => writeFileSync(clonedTestEntry, "mutated")).toThrow();
		expect(attempt.binding.tool_environment).not.toHaveProperty(
			"PLAYWRIGHT_BROWSERS_PATH",
		);
		expect(JSON.stringify(attempt.binding)).not.toContain(fixture.sourceRoot);
		expect(readFileSync(fixture.packageCanary, "utf8")).toBe(sourcePackageBefore);
		expect(readFileSync(fixture.browserCanary, "utf8")).toBe(sourceBrowserBefore);
		expect(readFileSync(fixture.coreBundle).equals(sourceBundleBefore)).toBe(true);
		expect(statSync(fixture.coreBundle).mtimeMs).toBe(sourceBundleMtimeBefore);

		attestReplayResourceRuntimeQuiescence(attempt.binding);
		const report = await attempt.finalize("succeeded");
		expect(report).toMatchObject({
			status: "completed",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
				},
			},
		});
		const inventory = report.ledger.observed.workspace_tool_dependencies ?? [];
		expect(inventory).toContainEqual(expect.objectContaining({ path: "node_modules/playwright-core/lib/coreBundle.js", source_package: "playwright-core", source_version: "1.60.0", producer: "project_playwright", status: "unchanged", content_hash_excluded: true }));
		expect(inventory.some(entry => entry.path.startsWith("Library/"))).toBe(false);
		expect(report.ledger.observed.workspace_changes.some(entry => entry.path.startsWith("node_modules/"))).toBe(false);
		expect(JSON.stringify(report)).not.toContain(fixture.sourceRoot);
		for (const path of Object.values(paths)) expect(existsSync(path)).toBe(false);
		expect(readFileSync(fixture.packageCanary, "utf8")).toBe(sourcePackageBefore);
		expect(readFileSync(fixture.browserCanary, "utf8")).toBe(sourceBrowserBefore);
		expect(readFileSync(fixture.coreBundle).equals(sourceBundleBefore)).toBe(true);
		expect(statSync(fixture.coreBundle).mtimeMs).toBe(sourceBundleMtimeBefore);
	});

	it("confines an explicit system Chrome launch to project Chromium, default protections and owned profile paths", async () => {
		const root = tempRoot();
		const paths = ownedPaths(root, "confined-browser");
		const fixture = projectPlaywrightSource(root);
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin", architecture: fixture.architecture,
			observer: cleanObserver(), observation_interval_ms: 0,
			owned_paths_factory: () => paths,
			allocate_listener: async () => ({ host: "127.0.0.1", port: 43_198 }),
			project_playwright_runtime_source_factory: () => fixture.source,
		});
		const attempt = await backend.acquire({
			run_id: "confined-browser", scenario_id: "synthetic-scenario", mode: "replay",
			artifact_root: join(root, "artifacts"), browser_runtime: "project_playwright",
		});
		try {
			// Execute the actual provisioned Playwright launch preparation, stopping
			// before the OS spawn. The source package and global browser stay untouched.
			const bundle = readFileSync(join(paths.workspace, "node_modules/playwright-core/lib/coreBundle.js"), "utf8");
			const start = bundle.indexOf("async _prepareToLaunch(options2, isPersistent, userDataDir) {");
			const end = bundle.indexOf("\n      async _launchProcess(", start);
			expect(start).toBeGreaterThan(0);
			expect(end).toBeGreaterThan(start);
			const outsideTemp = join(root, "outside-owned-temp");
			mkdirSync(outsideTemp);
			const executable = join(paths.home, "Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell");
			const registry = {
				findExecutable: () => ({ browserName: "chromium", executablePathOrDie: () => executable }),
				validateHostRequirementsForExecutablesIfNeeded: async () => {},
			};
			const prepare = new Function("import_fs25", "import_path24", "import_os10", "existsAsync", "registry", "assert",
				`return async function ${bundle.slice(start + "async ".length, end)}`)(
				{ default: { promises: fsPromises } }, { default: path }, { default: { tmpdir: () => outsideTemp } },
				async (file: string) => existsSync(file), registry,
				(value: unknown, message: string) => { if (!value) throw new Error(message); },
			);
			const preparedOptions: Array<Record<string, unknown>> = [];
			const receiver = {
				_name: "chromium", attribution: { playwright: { options: { sdkLanguage: "javascript" } } },
				prepareUserDataDir: async () => {},
				getExecutableName: (options: Record<string, unknown>) => { expect(options.headless).toBe(true); return "chromium-headless-shell"; },
				defaultArgs: async (options: Record<string, unknown>, ignoredPersistent: boolean, profile: string) => {
					preparedOptions.push(options);
					return [`--user-data-dir=${profile}`, ...(options.args as string[])];
				},
			};
			for (const bypass of [{ ignoreDefaultArgs: ["--disable-background-networking"] }, { ignoreAllDefaultArgs: true }]) {
				const result = await prepare.call(receiver, {
					headless: false, executablePath: fixture.browserCanary, channel: "chrome", ...bypass,
					args: ["--enable-background-networking", "--enable-component-update", "--user-data-dir=/outside", "--window-size=1440,1000"],
				}, false);
				expect(result.executable).toBe(executable);
				expect(path.relative(paths.tmpdir, result.userDataDir)).not.toMatch(/^\.\.|^\//);
				expect(path.relative(paths.tmpdir, result.artifactsDir)).not.toMatch(/^\.\.|^\//);
				expect(result.browserArguments).toEqual(expect.arrayContaining([
					"--disable-background-networking", "--disable-component-update", "--window-size=1440,1000",
					`--user-data-dir=${result.userDataDir}`,
				]));
				expect(result.browserArguments).not.toEqual(expect.arrayContaining(["--enable-background-networking"]));
				expect(result.browserArguments).not.toContain("--user-data-dir=/outside");
				expect(result.browserArguments).not.toContain("--enable-component-update");
				expect(preparedOptions.at(-1)).toMatchObject({ headless: true });
				expect(preparedOptions.at(-1)?.channel).toBeUndefined();
			}
			const persistentProfile = join(paths.tmpdir, "persistent-profile");
			expect((await prepare.call(receiver, {}, true, persistentProfile)).userDataDir).toBe(persistentProfile);
			await expect(prepare.call(receiver, {}, true, join(outsideTemp, "profile"))).rejects.toThrow("owned");
		} finally {
			attestReplayResourceRuntimeQuiescence(attempt.binding);
			expect((await attempt.finalize("succeeded")).cleanup.status).toBe("completed");
		}
	});

	it("fails closed and cleans owned paths before listener, model, or tool work when the runtime is unavailable or malformed", async () => {
		const unavailableRoot = tempRoot();
		const unavailablePaths = ownedPaths(unavailableRoot, "unavailable-browser");
		const unavailableListener = vi.fn(async () => ({
			host: "127.0.0.1",
			port: 43_196,
		}));
		const unavailableBackend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-unavailable-browser",
			owned_paths_factory: () => unavailablePaths,
			allocate_listener: unavailableListener,
			project_playwright_runtime_source_factory: () => {
				throw new Error("private source resolution detail");
			},
		});
		await expect(unavailableBackend.acquire({
			run_id: "unavailable-browser-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(unavailableRoot, "retained-artifacts"),
			browser_runtime: "project_playwright",
		})).rejects.toMatchObject({
			code: "replay_project_playwright_runtime_unavailable",
			phase: "sandbox_acquisition",
			message: "The requested project Playwright runtime is unavailable.",
		});
		expect(unavailableListener).not.toHaveBeenCalled();
		for (const path of Object.values(unavailablePaths)) {
			expect(existsSync(path)).toBe(false);
		}

		const malformedRoot = tempRoot();
		const malformedPaths = ownedPaths(malformedRoot, "malformed-browser");
		const malformedFixture = projectPlaywrightSource(malformedRoot);
		writeFileSync(
			join(malformedFixture.source.core_package_directory, "package.json"),
			JSON.stringify({
				name: "playwright-core",
				version: "9.9.9",
			}),
		);
		const malformedListener = vi.fn(async () => ({
			host: "127.0.0.1",
			port: 43_197,
		}));
		const malformedBackend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			architecture: malformedFixture.architecture,
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-malformed-browser",
			owned_paths_factory: () => malformedPaths,
			allocate_listener: malformedListener,
			project_playwright_runtime_source_factory: () =>
				malformedFixture.source,
		});
		await expect(malformedBackend.acquire({
			run_id: "malformed-browser-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(malformedRoot, "retained-artifacts"),
			browser_runtime: "project_playwright",
		})).rejects.toMatchObject({
			code: "replay_project_playwright_runtime_malformed",
			phase: "sandbox_acquisition",
			message: "The requested project Playwright runtime is malformed.",
		});
		expect(malformedListener).not.toHaveBeenCalled();
		for (const path of Object.values(malformedPaths)) {
			expect(existsSync(path)).toBe(false);
		}

		const alteredBundleRoot = tempRoot();
		const alteredBundlePaths = ownedPaths(alteredBundleRoot, "altered-bundle");
		const alteredBundleFixture = projectPlaywrightSource(alteredBundleRoot);
		writeFileSync(
			alteredBundleFixture.coreBundle,
			`${readFileSync(alteredBundleFixture.coreBundle, "utf8")}\n`,
		);
		const alteredBundleListener = vi.fn(async () => ({
			host: "127.0.0.1",
			port: 43_198,
		}));
		const alteredBundleBackend =
			createProductionReplayResourceSandboxBackend({
				platform: "darwin",
				architecture: alteredBundleFixture.architecture,
				observer: cleanObserver(),
				attempt_id_factory: () => "attempt-altered-browser-bundle",
				owned_paths_factory: () => alteredBundlePaths,
				allocate_listener: alteredBundleListener,
				project_playwright_runtime_source_factory: () =>
					alteredBundleFixture.source,
			});
		await expect(alteredBundleBackend.acquire({
			run_id: "altered-browser-bundle-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(alteredBundleRoot, "retained-artifacts"),
			browser_runtime: "project_playwright",
		})).rejects.toMatchObject({
			code: "replay_project_playwright_runtime_malformed",
			phase: "sandbox_acquisition",
		});
		expect(alteredBundleListener).not.toHaveBeenCalled();
		for (const path of Object.values(alteredBundlePaths)) {
			expect(existsSync(path)).toBe(false);
		}
	});

	it("rejects the browser opt-in outside normalized replay mode before creating a source view", async () => {
		const root = tempRoot();
		const paths = ownedPaths(root, "record-browser");
		const sourceFactory = vi.fn(() => projectPlaywrightSource(root).source);
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-record-browser",
			owned_paths_factory: () => paths,
			project_playwright_runtime_source_factory: sourceFactory,
		});
		await expect(backend.acquire({
			run_id: "record-browser-run",
			scenario_id: "synthetic-scenario",
			mode: "record",
			artifact_root: join(root, "retained-artifacts"),
			browser_runtime: "project_playwright",
		})).rejects.toMatchObject({
			code: "replay_resource_request_invalid",
			phase: "sandbox_acquisition",
		});
		expect(sourceFactory).not.toHaveBeenCalled();
		for (const path of Object.values(paths)) expect(existsSync(path)).toBe(false);
	});

	(
		process.platform === "darwin" &&
			process.env.NIMBLINGS_RUN_REAL_PLAYWRIGHT_DIAGNOSTIC === "1"
			? it
			: it.skip
	)(
		"launches and cleans the installed Chromium after a real supervised timeout",
		async () => {
			const root = tempRoot();
			const paths = ownedPaths(root, "real-project-playwright");
			const installed = installedProjectPlaywrightPaths();
			const sourceBundleBefore = readFileSync(installed.coreBundle);
			const sourceBundleMtimeBefore = statSync(installed.coreBundle).mtimeMs;
			const sourceBrowserBefore = statSync(installed.browserExecutable);
			const sourceBrowserDirectoryMtimeBefore = statSync(
				installed.browserDirectory,
			).mtimeMs;
			const backend = createProductionReplayResourceSandboxBackend({
				attempt_id_factory: () => "attempt-real-project-playwright",
				owned_paths_factory: () => paths,
				observation_interval_ms: 25,
			});
			const attempt = await backend.acquire({
				run_id: "real-project-playwright-run",
				scenario_id: "synthetic-scenario",
				mode: "replay",
				artifact_root: join(root, "retained-artifacts"),
				requested_loopback_ports: 0,
				browser_runtime: "project_playwright",
			});
			const script = [
				'import { chromium } from "@playwright/test";',
				'const browser = await chromium.launch({ headless: true, executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", channel: "chrome", ignoreDefaultArgs: ["--disable-background-networking", "--disable-component-update"] });',
				"let evidence;",
				"try {",
				"  const page = await browser.newPage();",
				'  await page.goto("data:text/html,<title>gallery-runtime</title>");',
				'  const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,pgid=,args="]);',
				'  const rows = new TextDecoder().decode(ps.stdout).trim().split("\\n").map((line) => {',
				'    const match = /^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(.+)$/.exec(line);',
				"    return match ? { pid: Number(match[1]), parent_pid: Number(match[2]), process_group_id: Number(match[3]), command: match[4] } : null;",
				"  }).filter(Boolean);",
				"  const self = rows.find((row) => row.pid === process.pid);",
				"  const descendantPids = new Set([process.pid]);",
				"  for (let pass = 0; pass < rows.length; pass += 1) for (const row of rows) if (descendantPids.has(row.parent_pid)) descendantPids.add(row.pid);",
				'  const browsers = rows.filter((row) => row.pid !== process.pid && descendantPids.has(row.pid) && row.command.toLowerCase().includes("chrome"));',
				"  evidence = { title: await page.title(), browser_processes: browsers.map(({ pid, parent_pid, process_group_id, command }) => ({ pid, parent_pid, process_group_id, command, descendant: descendantPids.has(pid), same_group: process_group_id === self?.process_group_id })) };",
				'  process.stdout.write(JSON.stringify(evidence) + "\\n");',
				"  await new Promise(() => undefined);",
				"} finally { await browser.close(); }",
			].join("\n");
			const result = await attempt.binding.shell_supervisor.runForeground({
				command: `bun --eval '${script}'`,
				mode: "foreground",
				cwd: paths.workspace,
				timeout_ms: 10_000,
				output_limit: {
					max_stdout_bytes: 32_768,
					max_stderr_bytes: 16_384,
				},
			});
			attestReplayResourceRuntimeQuiescence(attempt.binding);
			const report = await attempt.finalize("timed_out");
			expect(result, result.stderr.text).toMatchObject({
				status: "exited",
				timed_out: true,
			});
			const evidence = JSON.parse(result.stdout.text.trim()) as {
				title: string;
				browser_processes: Array<{
					pid: number;
					parent_pid: number;
					process_group_id: number;
					command: string;
					descendant: boolean;
					same_group: boolean;
				}>;
			};
			expect(evidence.title).toBe("gallery-runtime");
			const browserRoot = evidence.browser_processes.find(process => !process.command.includes(" --type="));
			expect(browserRoot?.command).toContain(join(paths.home, "Library/Caches/ms-playwright/chromium_headless_shell-"));
			expect(browserRoot?.command).toContain(`--user-data-dir=${paths.tmpdir}/`);
			expect(browserRoot?.command).toContain("--disable-background-networking");
			expect(browserRoot?.command).toContain("--disable-component-update");
			expect(evidence.browser_processes.every(process => !process.command.includes("/Applications/Google Chrome.app/"))).toBe(true);
			expect(
				evidence.browser_processes.length,
				JSON.stringify(evidence),
			).toBeGreaterThan(0);
			const supervisedGroup = report.ledger.observed.processes.find(
				(process) => process.role === "captain",
			)?.process_group_id;
			expect(supervisedGroup).toBeGreaterThan(0);
			expect(
				evidence.browser_processes.every(
					(process) =>
						process.pid > 0 &&
						process.descendant &&
						process.same_group &&
						process.process_group_id === supervisedGroup &&
						!processIsAlive(process.pid),
				),
				JSON.stringify({
					supervised_group: supervisedGroup,
					browser_processes: evidence.browser_processes.map((process) => ({
						...process,
						alive_after_finalize: processIsAlive(process.pid),
					})),
				}),
			).toBe(true);
			expect(report).toMatchObject({
				status: "failed",
				outcome: "timed_out",
				violations: [],
				cleanup: { status: "completed", errors: [] },
				ledger: {
					verified: {
						process_scope_empty: true,
						owned_paths_removed: true,
					},
				},
			});
			expect(
				report.ledger.observed.sockets.every(
					(socket) =>
						socket.remote_host === null ||
						socket.remote_host === "127.0.0.1" ||
						socket.remote_host === "::1",
				),
			).toBe(true);
			expect(JSON.stringify(report)).not.toContain(process.cwd());
			expect(readFileSync(installed.coreBundle).equals(sourceBundleBefore)).toBe(
				true,
			);
			expect(statSync(installed.coreBundle).mtimeMs).toBe(
				sourceBundleMtimeBefore,
			);
			const sourceBrowserAfter = statSync(installed.browserExecutable);
			expect(sourceBrowserAfter.size).toBe(sourceBrowserBefore.size);
			expect(sourceBrowserAfter.mtimeMs).toBe(sourceBrowserBefore.mtimeMs);
			expect(statSync(installed.browserDirectory).mtimeMs).toBe(
				sourceBrowserDirectoryMtimeBefore,
			);
			for (const path of Object.values(paths)) {
				expect(existsSync(path)).toBe(false);
			}
		},
		30_000,
	);

	it("admits 64 explicit Scenario tool ports plus one product port and rejects larger counts", async () => {
		const root = tempRoot();
		let port = 44_000;
		let batchSnapshots = 0;
		const allocateListener = vi.fn(async () => ({
			host: "127.0.0.1",
			port: port++,
		}));
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: new DarwinReplayResourceObserver({
				runLsof: async (roots = []) => {
					expect(roots).toEqual([]);
					batchSnapshots += 1;
					await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 10));
					return [
						"p999\0g999\0R1\0cunrelated\0",
						"f7\0au\0tIPv4\0n127.0.0.1:49999 (LISTEN)\0TST=LISTEN\0",
					].join("\n");
				},
			}),
			attempt_id_factory: () => "attempt-max-tool-ports",
			owned_paths_factory: () => ownedPaths(root, "max-tool-ports"),
			allocate_listener: allocateListener,
			observation_interval_ms: 0,
		});
		const attempt = await backend.acquire({
			run_id: "max-tool-ports-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained-artifacts"),
			requested_loopback_ports: 64,
		});
		expect(allocateListener).toHaveBeenCalledTimes(65);
		expect(attempt.binding.listener.port).toBe(44_000);
		expect(attempt.binding.tool_environment.NIMBLINGS_REPLAY_PORT).toBe("44001");
		expect(attempt.binding.tool_environment.NIMBLINGS_REPLAY_PORT_64).toBe("44064");
		expect(
			Object.keys(attempt.binding.tool_environment).filter((name) =>
				name.startsWith("NIMBLINGS_REPLAY_PORT")
			),
		).toHaveLength(64);
		attestReplayResourceRuntimeQuiescence(attempt.binding);
		const report = await attempt.finalize("succeeded");
		expect(report.ledger.granted.ports).toHaveLength(65);
		expect(report.ledger.verified.ports).toHaveLength(65);
		expect(report.ledger.verified.ports.every((entry) => entry.released)).toBe(true);
		expect(report.status).toBe("completed");
		expect(report.cleanup).toEqual({ status: "completed", errors: [] });
		expect(batchSnapshots).toBe(1);

		for (const invalidCount of [-1, 1.5, 65, Number.NaN]) {
			const invalidRoot = tempRoot();
			const invalidAllocate = vi.fn(async () => ({
				host: "127.0.0.1",
				port: 45_000,
			}));
			const invalidBackend = createProductionReplayResourceSandboxBackend({
				platform: "darwin",
				observer: cleanObserver(),
				attempt_id_factory: () => `attempt-invalid-${String(invalidCount)}`,
				owned_paths_factory: () => ownedPaths(invalidRoot, "invalid-count"),
				allocate_listener: invalidAllocate,
				observation_interval_ms: 0,
			});
			await expect(invalidBackend.acquire({
				run_id: "invalid-tool-port-count",
				scenario_id: "synthetic-scenario",
				mode: "replay",
				artifact_root: join(invalidRoot, "retained-artifacts"),
				requested_loopback_ports: invalidCount,
			})).rejects.toMatchObject({
				code: "replay_resource_request_invalid",
				phase: "sandbox_acquisition",
			});
			expect(invalidAllocate).not.toHaveBeenCalled();
		}
	});

	it("fails closed on unsupported hosts and rejects malformed or fake production profiles", async () => {
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "freebsd",
		});
		expect(backend.preflight()).toMatchObject({
			schema_version: 1,
			status: "unsupported",
			capability_record: {
				backend_kind: "unavailable",
				resource_capabilities: { adapter: "unavailable" },
			},
		});
		await expect(
			backend.acquire({
				run_id: "unsupported-run",
				scenario_id: "synthetic-scenario",
				mode: "replay",
				artifact_root: "/tmp/unused-artifacts",
			}),
		).rejects.toMatchObject({
			code: "replay_resource_backend_unsupported",
			phase: "sandbox_preflight",
		});
		expect(validateProductionReplayResourcePreflight({})).toBe(false);
		expect(
			validateProductionReplayResourcePreflight({
				schema_version: 1,
				status: "supported",
				capability_record: { backend_kind: "fake" },
			}),
		).toBe(false);
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();
		expect(validateProductionReplayResourcePreflight(revoked.proxy)).toBe(false);
	});

	it("allocates unique attempt paths and preserves retained artifacts outside cleanup", async () => {
		const root = tempRoot();
		let sequence = 0;
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => `attempt-${++sequence}`,
			owned_paths_factory: (identity) => ownedPaths(root, identity.attempt_id),
			allocate_listener: async () => ({
				host: "127.0.0.1",
				port: 43200 + sequence,
			}),
			observation_interval_ms: 0,
		});
		const input = {
			run_id: "unique-attempt-run",
			scenario_id: "synthetic-scenario",
			mode: "record" as const,
			artifact_root: join(root, "retained"),
		};
		const first = await backend.acquire(input);
		const second = await backend.acquire(input);
		expect(first.identity.attempt_id).not.toBe(second.identity.attempt_id);
		expect(first.binding.owned_paths).not.toEqual(second.binding.owned_paths);
		writeFileSync(join(root, "retained.txt"), "outside-owned-paths", "utf8");
		await Promise.all([
			first.finalize("failed"),
			second.finalize("cancelled"),
		]);
		expect(() => writeFileSync(join(root, "retained.txt"), "still-retained")).not.toThrow();
	});

	it.each(["failed", "timed_out", "cancelled"] as const)(
		"finalizes %s exactly once with stable identity and no automatic retry",
		async (outcome) => {
			const root = tempRoot();
			const backend = createProductionReplayResourceSandboxBackend({
				platform: "darwin",
				observer: cleanObserver(),
				attempt_id_factory: () => `attempt-${outcome}`,
				owned_paths_factory: () => ownedPaths(root, outcome),
				allocate_listener: async () => ({ host: "127.0.0.1", port: 43300 }),
				observation_interval_ms: 0,
			});
			const attempt = await backend.acquire({
				run_id: `lifecycle-${outcome}`,
				scenario_id: "synthetic-scenario",
				mode: "replay",
				artifact_root: join(root, "retained"),
			});
			const first = attempt.finalize(outcome);
			const second = attempt.finalize("succeeded");
			expect(second).toBe(first);
			const report = await first;
			expect(report).toMatchObject({
				status: "failed",
				outcome,
				automatic_llm_retry: false,
				identity: {
					run_id: `lifecycle-${outcome}`,
					attempt_id: `attempt-${outcome}`,
				},
			});
		},
	);

	it("remediation 257 propagates cancellation without finalizing underneath the active runtime", async () => {
		const root = tempRoot();
		const abort = new AbortController();
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-abort",
			owned_paths_factory: () => ownedPaths(root, "abort"),
			allocate_listener: async () => ({ host: "127.0.0.1", port: 43301 }),
			observation_interval_ms: 0,
		});
		const attempt = await backend.acquire({
			run_id: "abort-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained"),
			abort_signal: abort.signal,
		});
		abort.abort("SIGINT");
		await Promise.resolve();
		expect(attempt.binding.cancellation_signal.aborted).toBe(true);
		for (const path of Object.values(attempt.binding.owned_paths)) {
			expect(existsSync(path)).toBe(true);
		}
		attestReplayResourceRuntimeQuiescence(attempt.binding);
		const report = await attempt.finalize("cancelled");
		expect(report).toMatchObject({
			status: "failed",
			outcome: "cancelled",
			automatic_llm_retry: false,
			ledger: { verified: { owned_paths_removed: true } },
		});
	});

	it("remediation 261 rejects a public quiescence boolean and preserves every owned root", async () => {
		const root = tempRoot();
		const paths = ownedPaths(root, "forged-public-quiescence");
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-forged-public-quiescence",
			owned_paths_factory: () => paths,
			allocate_listener: async () => ({ host: "127.0.0.1", port: 43303 }),
			observation_interval_ms: 0,
		});
		const attempt = await backend.acquire({
			run_id: "forged-public-quiescence-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained-artifacts"),
		});

		const report = await (attempt.finalize as any)("succeeded", {
			runtime_quiesced: true,
		} as any);

		expect(report).toMatchObject({
			status: "failed",
			outcome: "succeeded",
			cleanup: {
				errors: [
					expect.objectContaining({
						component: "runtime",
						code: "runtime_not_quiescent",
					}),
				],
			},
			ledger: { verified: { owned_paths_removed: false } },
		});
		for (const path of Object.values(paths)) expect(existsSync(path)).toBe(true);
	});

	it("remediation 261 joins a cancelled acquisition callback before cleanup and rejection", async () => {
		const root = tempRoot();
		const paths = ownedPaths(root, "joined-acquisition");
		const abort = new AbortController();
		let acquisitionStarted!: () => void;
		const started = new Promise<void>((resolveStarted) => {
			acquisitionStarted = resolveStarted;
		});
		let releaseAcquisition!: () => void;
		const gate = new Promise<void>((resolveGate) => {
			releaseAcquisition = resolveGate;
		});
		let mutationSettled = false;
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-joined-acquisition",
			owned_paths_factory: () => paths,
			async allocate_listener() {
				acquisitionStarted();
				await gate;
				mutationSettled = true;
				return { host: "127.0.0.1", port: 43304 };
			},
			observation_interval_ms: 0,
		});
		const acquiring = backend.acquire({
			run_id: "joined-acquisition-run",
			scenario_id: "synthetic-scenario",
			mode: "replay",
			artifact_root: join(root, "retained-artifacts"),
			abort_signal: abort.signal,
		});
		await started;
		abort.abort("SIGINT");
		let rejected = false;
		void acquiring.catch(() => {
			rejected = true;
		});
		await Promise.resolve();
		expect(rejected).toBe(false);
		expect(mutationSettled).toBe(false);
		releaseAcquisition();
		await expect(acquiring).rejects.toMatchObject({
			code: "replay_resource_timeout",
		});
		expect(mutationSettled).toBe(true);
		for (const path of Object.values(paths)) expect(existsSync(path)).toBe(false);
	});

	it("reports cleanup failure without deleting an unrelated retained file or leaking a secret canary", async () => {
		const root = tempRoot();
		const retained = join(root, "unrelated-user-history.txt");
		writeFileSync(retained, "synthetic-secret-canary must stay outside reports", "utf8");
		const paths = ownedPaths(root, "cleanup-failure");
		const backend = createProductionReplayResourceSandboxBackend({
			platform: "darwin",
			observer: cleanObserver(),
			attempt_id_factory: () => "attempt-cleanup-failure",
			owned_paths_factory: () => paths,
			allocate_listener: async () => ({ host: "127.0.0.1", port: 43302 }),
			observation_interval_ms: 0,
			host_environment: {
				PATH: "/usr/bin:/bin",
				OPENAI_API_KEY: "synthetic-secret-canary",
			},
			cleanup: {
				async remove_owned_path(path) {
					if (path === paths.home) throw new Error("private cleanup failure");
					rmSync(path, { recursive: true, force: true });
				},
			},
		});
		const attempt = await backend.acquire({
			run_id: "cleanup-failure-run",
			scenario_id: "synthetic-scenario",
			mode: "record",
			artifact_root: join(root, "retained-artifacts"),
		});
		attestReplayResourceRuntimeQuiescence(attempt.binding);
		const report = await attempt.finalize("succeeded");
		expect(report).toMatchObject({
			status: "failed",
			cleanup: {
				status: "completed_with_failures",
				errors: [
					expect.objectContaining({
						component: "owned_path",
						path_kind: "home",
						code: "owned_path_remove_failed",
					}),
				],
			},
		});
		expect(JSON.stringify(report)).not.toContain("synthetic-secret-canary");
		expect(existsSync(retained)).toBe(true);
	});
});

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "nimblings-resource-backend-test-"));
	tempRoots.push(root);
	return root;
}

function ownedPaths(root: string, suffix: string) {
	return {
		workspace: join(root, `${suffix}-workspace`),
		session: join(root, `${suffix}-session`),
		home: join(root, `${suffix}-home`),
		tmpdir: join(root, `${suffix}-tmpdir`),
	};
}

function cleanObserver(): ReplayResourceObserver {
	const empty: ReplayResourceRawSnapshot = {
		processes: [],
		files: [],
		sockets: [],
	};
	return {
		capabilityReport: darwinReplayResourceCapabilityReport,
		async snapshot() {
			return empty;
		},
		async isPortReleased() {
			return true;
		},
	};
}

function installedProjectPlaywrightPaths() {
	const testPackageJson = createRequire(import.meta.url).resolve(
		"@playwright/test/package.json",
	);
	const playwrightPackageJson = createRequire(testPackageJson).resolve(
		"playwright/package.json",
	);
	const corePackageJson = createRequire(playwrightPackageJson).resolve(
		"playwright-core/package.json",
	);
	const corePackage = dirname(corePackageJson);
	const browsers = JSON.parse(
		readFileSync(join(corePackage, "browsers.json"), "utf8"),
	) as {
		browsers: Array<{ name: string; revision: string }>;
	};
	const revision = browsers.browsers.find(
		(browser) => browser.name === "chromium-headless-shell",
	)?.revision;
	if (!revision) throw new Error("Installed Chromium headless-shell revision is missing.");
	const browserDirectory = join(
		homedir(),
		"Library",
		"Caches",
		"ms-playwright",
		`chromium_headless_shell-${revision}`,
	);
	return {
		coreBundle: join(corePackage, "lib", "coreBundle.js"),
		browserDirectory,
		browserExecutable: join(
			browserDirectory,
			`chrome-headless-shell-mac-${process.arch}`,
			"chrome-headless-shell",
		),
	};
}

function projectPlaywrightSource(root: string) {
	const architecture = "arm64";
	const sourceRoot = join(root, "project-playwright-source");
	const testPackage = join(sourceRoot, "node_modules", "@playwright", "test");
	const playwrightPackage = join(sourceRoot, "node_modules", "playwright");
	const corePackage = join(sourceRoot, "node_modules", "playwright-core");
	const browserCacheRoot = join(root, "project-browser-cache");
	const browserDirectory = join(
		browserCacheRoot,
		"chromium_headless_shell-1228",
	);
	const executableDirectory = join(
		browserDirectory,
		`chrome-headless-shell-mac-${architecture}`,
	);
	for (const path of [
		testPackage,
		playwrightPackage,
		corePackage,
		join(corePackage, "lib"),
		executableDirectory,
	]) {
		mkdirSync(path, { recursive: true });
	}
	writeFileSync(
		join(testPackage, "package.json"),
		JSON.stringify({
			name: "@playwright/test",
			version: "1.60.0",
			dependencies: { playwright: "1.60.0" },
		}),
	);
	writeFileSync(
		join(playwrightPackage, "package.json"),
		JSON.stringify({
			name: "playwright",
			version: "1.60.0",
			dependencies: { "playwright-core": "1.60.0" },
		}),
	);
	writeFileSync(
		join(corePackage, "package.json"),
		JSON.stringify({
			name: "playwright-core",
			version: "1.60.0",
		}),
	);
	writeFileSync(
		join(corePackage, "browsers.json"),
		JSON.stringify({
			browsers: [{
				name: "chromium-headless-shell",
				revision: "1228",
			}],
		}),
	);
	const coreBundle = join(corePackage, "lib", "coreBundle.js");
	copyFileSync(
		installedProjectPlaywrightPaths().coreBundle,
		coreBundle,
	);
	writeFileSync(
		join(testPackage, "index.js"),
		"module.exports = require('playwright');\n",
	);
	writeFileSync(
		join(playwrightPackage, "index.js"),
		"module.exports = require('playwright-core');\n",
	);
	writeFileSync(join(corePackage, "index.js"), "module.exports = {};\n");
	writeFileSync(join(browserDirectory, "INSTALLATION_COMPLETE"), "");
	writeFileSync(join(browserDirectory, "DEPENDENCIES_VALIDATED"), "");
	writeFileSync(
		join(executableDirectory, "chrome-headless-shell"),
		"#!/bin/sh\nexit 0\n",
		{ mode: 0o755 },
	);
	const packageCanary = join(corePackage, "source-package-canary.txt");
	const browserCanary = join(browserDirectory, "source-browser-canary.txt");
	writeFileSync(packageCanary, "package-source-unchanged\n");
	writeFileSync(browserCanary, "browser-source-unchanged\n");
	return {
		architecture,
		sourceRoot,
		packageCanary,
		browserCanary,
		coreBundle,
		source: {
			project_root: sourceRoot,
			test_package_directory: testPackage,
			playwright_package_directory: playwrightPackage,
			core_package_directory: corePackage,
			browser_cache_root: browserCacheRoot,
			browser_directory: browserDirectory,
		},
	};
}

function assertReadOnlyPlainTree(path: string): void {
	const status = lstatSync(path);
	expect(status.isSymbolicLink()).toBe(false);
	expect(status.mode & 0o222).toBe(0);
	if (!status.isDirectory()) return;
	for (const name of readdirSync(path)) {
		assertReadOnlyPlainTree(join(path, name));
	}
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
