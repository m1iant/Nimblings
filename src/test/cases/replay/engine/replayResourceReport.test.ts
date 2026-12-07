import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	normalizeReplayResourceReport,
	parseReplayResourceFinalReport,
} from "../../../tooling/replay/engine/replayResourceReport";

const REPORT_UTF8_BUDGET = 64 * 1024 * 1024;

describe("SANDBOX-001 replay path-free report DTOs", () => {
	it("rejects aggregate UTF-8 bytes immediately after the value that crosses the report budget", () => {
		const oversizedAscii = { payload: "a".repeat(REPORT_UTF8_BUDGET + 1) };
		expect(() => parseReplayResourceFinalReport(oversizedAscii))
			.toThrow(/validation budget/u);

		const oversizedMultibyte = {
			payload: "\u{1f642}".repeat(Math.floor(REPORT_UTF8_BUDGET / 4) + 1),
		};
		expect(() => parseReplayResourceFinalReport(oversizedMultibyte))
			.toThrow(/validation budget/u);
	});

	it("rejects an oversized individual report string before schema admission", () => {
		const report = resourceReportFixture();
		report.identity.run_id = "r".repeat(70 * 1024);
		expect(() => parseReplayResourceFinalReport(report)).toThrow();
	});

	it("retains a closed observation reason while admitting legacy adapter-only reports", () => {
		const legacy = {
			...resourceReportFixture(),
			status: "failed" as const,
			outcome: "failed" as const,
			violations: [{
				sequence: 1,
				code: "resource_observation_failed" as const,
				action: "attempt_failed" as const,
				cleanup: "required" as const,
				automatic_llm_retry: false as const,
				observed: { adapter: "darwin_lsof_snapshot" as const },
				granted: [],
			}],
		};
		expect(
			parseReplayResourceFinalReport(legacy).violations[0]?.observed,
		).toEqual({ adapter: "darwin_lsof_snapshot" });

		const reasoned = {
			...legacy,
			violations: [{
				...legacy.violations[0],
				observed: {
					adapter: "darwin_lsof_snapshot" as const,
					reason: "command_timeout" as const,
				},
			}],
		};
		const normalized = normalizeReplayResourceReport(
			parseReplayResourceFinalReport(reasoned),
		);
		expect(normalized.violations[0]?.observed).toEqual({
			adapter: "darwin_lsof_snapshot",
			reason: "command_timeout",
		});

		const arbitrary = {
			...reasoned,
			violations: [{
				...reasoned.violations[0],
				observed: {
					adapter: "darwin_lsof_snapshot",
					reason: "PRIVATE_OBSERVER_FAILURE_CANARY",
				},
			}],
		};
		expect(() => parseReplayResourceFinalReport(arbitrary)).toThrow(
			/malformed final report/u,
		);
	});
});

describe("current public Replay resource report redaction", () => {
	it("redacts host paths and command credentials from the current public resource report", () => {
		const base = resourceReportFixture();
		const secret = "sk-private-resource-report-canary";
		const root = "/private/host/PRIVATE_RESOURCE_REPORT_CANARY";
		const ownedPaths = {
			workspace: `${root}/workspace`,
			session: `${root}/session`,
			home: `${root}/home`,
			tmpdir: `${root}/tmpdir`,
		};
		const filePath = `${ownedPaths.workspace}/private-output.txt`;
		const workspaceChange = "PRIVATE_RESOURCE_REPORT_CANARY/workspace-output.txt";
		const protectedChange = "PRIVATE_RESOURCE_REPORT_CANARY/protected-output.txt";
		const report = parseReplayResourceFinalReport({
			...base,
			ledger: {
				...base.ledger,
				declared: {
					...base.ledger.declared,
					owned_paths: ownedPaths,
					protected_root_ids: ["protected-repository"],
				},
				granted: { ...base.ledger.granted, owned_paths: ownedPaths },
				observed: {
					processes: [{
						pid: 1234,
						parent_pid: null,
						process_group_id: 1234,
						command: `${root}/program --api-key ${secret}`,
						process_ref: `${root}/process-reference`,
						role: "captain",
						status: "exited",
						evidence: "snapshot",
					}],
					files: [{
						pid: 1234, fd: "3", access: "w", type: "REG", scope: "workspace",
						path: filePath, path_hash: null, evidence: "snapshot",
					}],
					sockets: [],
					workspace_changes: [{ path: workspaceChange, change: "created" }],
					protected_root_changes: [{ root_id: "protected-repository", path: protectedChange, change: "modified" }],
				},
			},
		});
		expect(JSON.stringify(report)).toContain(secret);
		expect(JSON.stringify(report)).toContain(root);

		const normalized = normalizeReplayResourceReport(report);
		const serialized = JSON.stringify(normalized);
		expect(serialized).not.toContain(secret);
		expect(serialized).not.toContain("PRIVATE_RESOURCE_REPORT_CANARY");
		expect(serialized).not.toContain("/private/host");
		const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
		const publicPaths = Object.entries(ownedPaths).map(([kind, path]) => ({
			kind, label: `owned_${kind}`, path_hash: sha256(path),
		}));
		expect(normalized.ledger.declared.owned_paths).toEqual(publicPaths);
		expect(normalized.ledger.granted.owned_paths).toEqual(publicPaths);
		expect(normalized.ledger.observed.files[0]).toMatchObject({ path_hash: sha256(`workspace:${filePath}`) });
		expect(normalized.ledger.observed.workspace_changes).toEqual([{ path_hash: sha256(workspaceChange), change: "created" }]);
		expect(normalized.ledger.observed.protected_root_changes).toEqual([{
			root_id: "protected-repository", path_hash: sha256(`protected-repository:${protectedChange}`), change: "modified",
		}]);
		expect(normalized.ledger.observed.processes[0]).not.toHaveProperty("command");
		expect(normalized.ledger.observed.processes[0]).not.toHaveProperty("process_ref");
		expect(normalized).toMatchObject({
			schema_version: 1,
			identity: report.identity,
			status: "completed",
			cleanup: { status: "completed" },
		});
	});
});

it("round-trips the tool-origin inventory separately from workspace changes and normalizes its paths", () => {
	const fixture = resourceReportFixture();
	const dependency = {
		path: "node_modules/playwright-core/bundle.js", producer: "project_playwright" as const,
		source_package: "playwright-core" as const, source_version: "1.60.0", reason: "tool_provisioned_dependency" as const,
		fingerprint: { kind: "file" as const, dev: "1", ino: "2", mode: "33060", size: "3", mtime_ns: "123456789", ctime_ns: "987654321" },
		status: "unchanged" as const, content_hash_excluded: true,
	};
	const input = { ...fixture, ledger: { ...fixture.ledger, observed: { ...fixture.ledger.observed, workspace_tool_dependencies: [dependency] } } };
	const parsed = parseReplayResourceFinalReport(input);
	expect(parsed.ledger.observed.workspace_tool_dependencies).toEqual([dependency]);
	expect(parsed.ledger.observed.workspace_changes).toEqual([]);
	const normalized = normalizeReplayResourceReport(parsed).ledger.observed.workspace_tool_dependencies;
	const { path, ...facts } = dependency;
	expect(normalized).toEqual([{ ...facts, path_hash: createHash("sha256").update(path).digest("hex") }]);
	expect(JSON.stringify(normalized)).not.toContain(path);
	expect(() => parseReplayResourceFinalReport({ ...input, ledger: { ...input.ledger, observed: { ...input.ledger.observed, workspace_tool_dependencies: [{ ...dependency, status: "modified" }] } } })).toThrow(/malformed/);
	expect(() => parseReplayResourceFinalReport({ ...input, ledger: { ...input.ledger, observed: { ...input.ledger.observed, workspace_tool_dependencies: [{ ...dependency, source_version: "/private/source" }] } } })).toThrow(/malformed/);
	expect(parseReplayResourceFinalReport(fixture).ledger.observed.workspace_tool_dependencies).toEqual([]);
});

function resourceReportFixture() {
	const capabilities = Object.fromEntries([
		"structured_file_mutation_boundary",
		"process_spawn_registration",
		"process_descendants",
		"open_files",
		"sockets",
		"port_release_verification",
		"workspace_manifest",
		"protected_root_manifest",
		"syscall_history",
		"network_pre_packet_denial",
		"hostile_code_confinement",
	].map((name) => [name, "snapshot"]));
	const ownedPaths = {
		workspace: "/tmp/replay-workspace",
		session: "/tmp/replay-session",
		home: "/tmp/replay-home",
		tmpdir: "/tmp/replay-tmp",
	};
	return {
		schema_version: 1 as const,
		identity: { run_id: "run-resource-366", attempt_id: "attempt-resource-366" },
		capability_report: {
			schema_version: 1 as const,
			adapter: "darwin_lsof_snapshot" as const,
			capabilities,
		},
		ledger: {
			declared: {
				owned_paths: { ...ownedPaths },
				ports: [],
				protected_root_ids: [],
				shell_cwd_root_ids: [],
			},
			granted: {
				owned_paths: { ...ownedPaths },
				ports: [],
				shell_cwd_root_ids: [],
			},
			observed: {
				processes: [],
				files: [],
				sockets: [],
				workspace_changes: [],
				protected_root_changes: [],
			},
			verified: {
				process_scope_empty: true,
				owned_paths_removed: true,
				ports: [],
			},
		},
		violations: [],
		violations_truncated: false,
		status: "completed" as const,
		outcome: "succeeded" as const,
		automatic_llm_retry: false as const,
		cleanup: { status: "completed" as const, errors: [] },
	};
}
