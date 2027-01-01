import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	compareDelegationReports,
	computeIntervalConcurrency,
	extractDelegationReport,
	formatComparisonReport,
	formatDelegationReport,
} from "../../../../../../scripts/delegation-report";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function createMinimalSessionDb(name: string): { dbPath: string; db: Database } {
	const dir = mkdtempSync(join(tmpdir(), "delegation-report-test-"));
	tempDirs.push(dir);
	const dbPath = join(dir, `${name}.sqlite`);
	const db = new Database(dbPath);
	db.exec(`
		CREATE TABLE actors (
			actor_id TEXT PRIMARY KEY,
			actor_kind TEXT NOT NULL,
			teammate_id TEXT
		);
		CREATE TABLE turns (
			turn_id TEXT PRIMARY KEY,
			conversation_id TEXT NOT NULL,
			actor_id TEXT NOT NULL,
			parent_turn_id TEXT,
			node_run_id TEXT,
			execution_teammate_id TEXT,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			started_at TEXT,
			terminal_at TEXT
		);
		CREATE TABLE operations (
			operation_id TEXT PRIMARY KEY,
			started_at TEXT,
			terminal_at TEXT
		);
		CREATE TABLE model_calls (
			model_call_id TEXT PRIMARY KEY,
			turn_id TEXT NOT NULL,
			usage_json TEXT,
			stop_reason TEXT
		);
		CREATE TABLE conversation_items (
			item_id TEXT PRIMARY KEY,
			producer_turn_id TEXT,
			item_kind TEXT NOT NULL,
			item_ordinal INTEGER NOT NULL,
			text_body TEXT,
			json_body TEXT,
			created_at TEXT NOT NULL
		);
		CREATE TABLE tool_invocations (
			tool_invocation_id TEXT PRIMARY KEY,
			tool_id TEXT NOT NULL,
			source_model_call_id TEXT NOT NULL,
			source_tool_call_item_id TEXT,
			result_item_id TEXT,
			error_json TEXT
		);
		CREATE TABLE agent_spawns (
			agent_spawn_id TEXT PRIMARY KEY,
			child_turn_id TEXT,
			mode TEXT NOT NULL
		);
	`);
	return { dbPath, db };
}

describe("scripts/delegation-report", () => {
	it("computes exact sweep-line concurrency across overlapping and disjoint intervals", () => {
		expect(computeIntervalConcurrency([])).toEqual({
			unionMs: 0,
			overlapMs: 0,
			maxConcurrency: 0,
		});
		// Serialized intervals: [0, 10] and [10, 25]
		expect(
			computeIntervalConcurrency([
				{ start: 0, end: 10 },
				{ start: 10, end: 25 },
			]),
		).toEqual({ unionMs: 25, overlapMs: 0, maxConcurrency: 1 });

		// Three overlapping intervals: [0, 10], [4, 15], [6, 9]
		// Union = [0, 15] = 15; >=2 active on [4, 10] = 6; peak = 3 on [6, 9]
		expect(
			computeIntervalConcurrency([
				{ start: 0, end: 10 },
				{ start: 4, end: 15 },
				{ start: 6, end: 9 },
			]),
		).toEqual({ unionMs: 15, overlapMs: 6, maxConcurrency: 3 });
	});

	it("extracts parallelism, write conflicts, overlap reads, reinspection, compression, and after-turn filtering", () => {
		const { dbPath, db } = createMinimalSessionDb("candidate");
		try {
			db.exec(`
				INSERT INTO actors VALUES
					('captain', 'captain', NULL),
					('nim1', 'nimbling', NULL),
					('nim2', 'nimbling', NULL);

				INSERT INTO turns VALUES
					('t_setup', 'c_cap', 'captain', NULL, NULL, NULL, 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:05.000Z'),
					('t_root',  'c_cap', 'captain', NULL, NULL, NULL, 'completed', '2026-01-01T00:00:10.000Z', '2026-01-01T00:00:10.000Z', '2026-01-01T00:00:40.000Z'),
					('t_c1',    'c_n1',  'nim1',    't_root', NULL, NULL, 'completed', '2026-01-01T00:00:12.000Z', '2026-01-01T00:00:12.000Z', '2026-01-01T00:00:30.000Z'),
					('t_c2',    'c_n2',  'nim2',    't_root', NULL, NULL, 'completed', '2026-01-01T00:00:15.000Z', '2026-01-01T00:00:15.000Z', '2026-01-01T00:00:35.000Z');

				INSERT INTO model_calls VALUES
					('mc_setup', 't_setup', '{"input_tokens":5000,"cached_input_tokens":0,"output_tokens":100}', 'stop'),
					('mc_root',  't_root',  '{"input_tokens":10000,"cached_input_tokens":5000,"output_tokens":500}', 'stop'),
					('mc_c1',    't_c1',    '{"input_tokens":8000,"cached_input_tokens":4000,"output_tokens":300}', 'stop'),
					('mc_c2',    't_c2',    '{"input_tokens":7000,"cached_input_tokens":3500,"output_tokens":200}', 'stop');

				INSERT INTO conversation_items VALUES
					-- Setup turn item (must be excluded by --after-turn t_setup)
					('ci_setup_read_c', 't_setup', 'tool_call', 1, NULL, '{"arguments":{"path":"src/setup.ts"}}', '2026-01-01T00:00:02.000Z'),
					('ci_setup_read_r', 't_setup', 'tool_result', 2, 'setup content', NULL, '2026-01-01T00:00:03.000Z'),

					-- Two spawns: background + foreground
					('ci_sp1_c', 't_root', 'tool_call', 10, NULL, '{"arguments":{"mode":"background","prompt":"Build module A"}}', '2026-01-01T00:00:11.000Z'),
					('ci_sp1_r', 't_root', 'tool_result', 11, NULL, '{"ok":true}', '2026-01-01T00:00:11.500Z'),
					('ci_sp2_c', 't_root', 'tool_call', 12, NULL, '{"arguments":{"mode":"foreground","prompt":"Build module B"}}', '2026-01-01T00:00:14.000Z'),
					('ci_sp2_r', 't_root', 'tool_result', 13, NULL, '{"ok":true}', '2026-01-01T00:00:35.000Z'),

					-- Child 1 reads shared types.ts (2500B), writes modA.ts and index.ts
					('ci_c1_r_c', 't_c1', 'tool_call', 20, NULL, '{"arguments":{"path":"src/types.ts"}}', '2026-01-01T00:00:16.000Z'),
					('ci_c1_r_r', 't_c1', 'tool_result', 21, '${"x".repeat(2500)}', NULL, '2026-01-01T00:00:16.500Z'),
					('ci_c1_w1_c', 't_c1', 'tool_call', 22, NULL, '{"arguments":{"path":"src/modA.ts"}}', '2026-01-01T00:00:20.000Z'),
					('ci_c1_w1_r', 't_c1', 'tool_result', 23, 'ok', NULL, '2026-01-01T00:00:20.500Z'),
					('ci_c1_w2_c', 't_c1', 'tool_call', 24, NULL, '{"arguments":{"path":"src/index.ts"}}', '2026-01-01T00:00:25.000Z'),
					('ci_c1_w2_r', 't_c1', 'tool_result', 25, 'ok', NULL, '2026-01-01T00:00:25.500Z'),
					('ci_c1_out', 't_c1', 'assistant_output', 26, 'Implemented modA and wired index.', NULL, '2026-01-01T00:00:30.000Z'),

					-- Child 2 reads shared types.ts (2500B), writes modB.ts and ALSO index.ts (write conflict!)
					('ci_c2_r_c', 't_c2', 'tool_call', 30, NULL, '{"arguments":{"path":"src/types.ts"}}', '2026-01-01T00:00:18.000Z'),
					('ci_c2_r_r', 't_c2', 'tool_result', 31, '${"y".repeat(2500)}', NULL, '2026-01-01T00:00:18.500Z'),
					('ci_c2_w1_c', 't_c2', 'tool_call', 32, NULL, '{"arguments":{"path":"/workspace/private-module.ts"}}', '2026-01-01T00:00:22.000Z'),
					('ci_c2_w1_r', 't_c2', 'tool_result', 33, 'ok', NULL, '2026-01-01T00:00:22.500Z'),
					('ci_c2_w2_c', 't_c2', 'tool_call', 34, NULL, '{"arguments":{"path":"src/index.ts"}}', '2026-01-01T00:00:28.000Z'),
					('ci_c2_w2_r', 't_c2', 'tool_result', 35, 'ok', NULL, '2026-01-01T00:00:28.500Z'),
					('ci_c2_out', 't_c2', 'assistant_output', 36, 'Implemented modB and wired index.', NULL, '2026-01-01T00:00:35.000Z'),

					-- Parent re-reads src/modA.ts after child 1 ended (reinspection)
					('ci_p_re_c', 't_root', 'tool_call', 40, NULL, '{"arguments":{"path":"src/modA.ts"}}', '2026-01-01T00:00:37.000Z'),
					('ci_p_re_r', 't_root', 'tool_result', 41, 'modA body', NULL, '2026-01-01T00:00:37.500Z');

				INSERT INTO tool_invocations VALUES
					('ti_setup_r', 'tool:file.read', 'mc_setup', 'ci_setup_read_c', 'ci_setup_read_r', NULL),
					('sp1', 'tool:agent.spawn', 'mc_root', 'ci_sp1_c', 'ci_sp1_r', NULL),
					('sp2', 'tool:agent.spawn', 'mc_root', 'ci_sp2_c', 'ci_sp2_r', NULL),
					('ti_c1_r', 'tool:file.read', 'mc_c1', 'ci_c1_r_c', 'ci_c1_r_r', NULL),
					('ti_c1_w1', 'tool:file.write', 'mc_c1', 'ci_c1_w1_c', 'ci_c1_w1_r', NULL),
					('ti_c1_w2', 'tool:file.update', 'mc_c1', 'ci_c1_w2_c', 'ci_c1_w2_r', NULL),
					('ti_c2_r', 'tool:file.read', 'mc_c2', 'ci_c2_r_c', 'ci_c2_r_r', NULL),
					('ti_c2_w1', 'tool:file.write', 'mc_c2', 'ci_c2_w1_c', 'ci_c2_w1_r', NULL),
					('ti_c2_w2', 'tool:file.update', 'mc_c2', 'ci_c2_w2_c', 'ci_c2_w2_r', NULL),
					('ti_p_re', 'tool:file.read', 'mc_root', 'ci_p_re_c', 'ci_p_re_r', NULL);

				INSERT INTO agent_spawns VALUES
					('sp1', 't_c1', 'background'),
					('sp2', 't_c2', 'foreground');
			`);
		} finally {
			db.close();
		}

		const report = extractDelegationReport(dbPath, { afterTurnId: "t_setup" });
		expect(JSON.stringify(report)).not.toContain(dbPath);
		expect(JSON.stringify(report)).not.toContain("/workspace/private-module.ts");
		expect(report.spawns.flatMap((spawn) => spawn.child_write_files)).toContain("<file-1>");
		expect(report.evaluated_turn_count).toBe(3);
		expect(report.total_input_tokens).toBe(25_000);
		expect(report.total_cached_input_tokens).toBe(12_500);
		expect(report.cache_hit_ratio).toBe(0.5);
		expect(report.spawns_admitted).toBe(2);
		expect(report.nimbling_spawns_admitted).toBe(2);
		expect(report.background_spawns_admitted).toBe(1);
		// Child 1 [12s, 30s], Child 2 [15s, 35s] => overlap = [15s, 30s] = 15s, union = [12s, 35s] = 23s
		expect(report.parallel_overlap_ms).toBe(15_000);
		expect(report.child_union_wall_ms).toBe(23_000);
		expect(report.max_child_concurrency).toBe(2);
		expect(report.write_conflict_files).toEqual(["src/index.ts"]);
		expect(report.sibling_overlap_bytes).toBe(2500);
		expect(report.overlapping_read_files).toEqual(["src/types.ts"]);
		expect(report.parent_reinspection_files).toEqual(["src/modA.ts"]);
		expect(report.anomaly_hints).toEqual(
			expect.arrayContaining(["WRITE_CONFLICT", "HIGH_OVERLAP_READ", "PARENT_REINSPECTION"]),
		);
		expect(report.anomaly_hints).not.toContain("SERIALIZED_MULTI_SPAWN");
		expect(formatDelegationReport(report)).toContain("Parallelism: overlap=15.0s");

		// With --shared-read-ignore src/types.ts, sibling overlap drops to 0 and is tracked transparently
		const ignored = extractDelegationReport(dbPath, {
			afterTurnId: "t_setup",
			sharedReadIgnore: new Set(["src/types.ts"]),
		});
		expect(ignored.overlapping_read_bytes).toBe(0);
		expect(ignored.ignored_shared_read_files).toEqual(["src/types.ts"]);
		expect(ignored.anomaly_hints).not.toContain("HIGH_OVERLAP_READ");
	});

	it("flags unfavorable counterfactuals when token ratio > 1.5x without wall speedup >= 1.1x", () => {
		const { dbPath: basePath, db: baseDb } = createMinimalSessionDb("direct");
		const { dbPath: candPath, db: candDb } = createMinimalSessionDb("delegated");
		try {
			baseDb.exec(`
				INSERT INTO actors VALUES ('captain', 'captain', NULL);
				INSERT INTO turns VALUES ('t1', 'c1', 'captain', NULL, NULL, NULL, 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:10.000Z');
				INSERT INTO model_calls VALUES ('mc1', 't1', '{"input_tokens":20000,"cached_input_tokens":0,"output_tokens":400}', 'stop');
			`);
			candDb.exec(`
				INSERT INTO actors VALUES ('captain', 'captain', NULL);
				INSERT INTO turns VALUES ('t1', 'c1', 'captain', NULL, NULL, NULL, 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:12.000Z');
				INSERT INTO model_calls VALUES ('mc1', 't1', '{"input_tokens":40000,"cached_input_tokens":10000,"output_tokens":600}', 'stop');
			`);
		} finally {
			baseDb.close();
			candDb.close();
		}

		const cmp = compareDelegationReports(
			extractDelegationReport(basePath),
			extractDelegationReport(candPath),
		);
		expect(cmp.token_ratio).toBe(2);
		expect(cmp.wall_speedup).toBeCloseTo(0.833, 2);
		expect(cmp.unfavorable_counterfactual).toBe(true);
		expect(formatComparisonReport(cmp)).toContain("UNFAVORABLE");
	});
});
