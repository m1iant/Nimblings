/**
 * Request diff: compares two request exports (see replay-request-export.ts)
 * written by two checkouts from the same frozen inputs. It only reads files.
 *
 * Verdicts:
 * - "identical": every selected Scenario has requests on both sides, the
 *   coordinate sets match one to one, every line is byte-identical, both
 *   terminals are completed, both exports are complete, and no side has
 *   duplicate or empty coordinates.
 * - "not_comparable": the inputs, frozen config, export format or Scenario set
 *   differ (nothing else is compared).
 * - "different": anything else; every finding is listed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
	REPLAY_REQUEST_EXPORT_FORMAT_VERSION,
	type ReplayRequestCoordinate,
	type ReplayRequestExportLine,
	type ReplayRequestExportManifest,
} from "./replayRequestExport";

export type ReplayRequestExportScenario = Readonly<{
	scenario_id: string;
	manifest: ReplayRequestExportManifest;
	lines: readonly ReplayRequestExportLine[];
	/** Each line's exact text as written. */
	raw_lines: readonly string[];
}>;

export type ReplayRequestExport = Readonly<{
	directory: string;
	scenarios: ReadonlyMap<string, ReplayRequestExportScenario>;
}>;

export type ReplayRequestSide = "before" | "after";

export type ReplayRequestDiffFinding =
	| Readonly<{
			kind: "request_different";
			coordinate: ReplayRequestCoordinate;
			differences: readonly ReplayRequestValueDifference[];
			/** Set by the noise check: the same paths also differ between two runs of the before commit. */
			unstable_in_repeat?: boolean;
	  }>
	| Readonly<{ kind: "missing_request" | "extra_request"; coordinate: ReplayRequestCoordinate }>
	| Readonly<{ kind: "duplicate_coordinate"; side: ReplayRequestSide; coordinate: ReplayRequestCoordinate; count: number }>
	| Readonly<{ kind: "unrouted_request"; side: ReplayRequestSide; count: number; reasons: readonly string[] }>
	| Readonly<{ kind: "terminal_not_completed"; side: ReplayRequestSide; status: string; phase: string; failure_code: string | null }>
	| Readonly<{ kind: "export_incomplete"; side: ReplayRequestSide; completeness: readonly string[] }>
	| Readonly<{ kind: "no_requests"; side: ReplayRequestSide }>;

export type ReplayRequestValueDifference = Readonly<{
	path: string;
	kind: "value" | "key_order" | "missing_before" | "missing_after" | "type" | "array_length";
	before?: string;
	after?: string;
	/** For strings: index of the first differing character. */
	first_difference_at?: number;
}>;

/** Where two exports of the before commit differ: which normalization rule a run-specific value escaped. */
export type ReplayRequestRepeatDifference = Readonly<{
	coordinate: ReplayRequestCoordinate;
	differences: readonly ReplayRequestValueDifference[];
}>;

export type ReplayRequestScenarioDiff = Readonly<{
	scenario_id: string;
	verdict: "identical" | "different";
	request_counts: Readonly<{ before: number; after: number }>;
	findings: readonly ReplayRequestDiffFinding[];
	/**
	 * Report only (the verdict does not use it): requests of the before commit that differ between
	 * its two exports, with each JSON path and both values. Empty without the noise check.
	 */
	repeat_differences: readonly ReplayRequestRepeatDifference[];
}>;

export type ReplayRequestDiffReport = Readonly<{
	verdict: "identical" | "different" | "not_comparable";
	not_comparable_reasons: readonly string[];
	scenarios: readonly ReplayRequestScenarioDiff[];
}>;

const MAX_DIFFERENCES_PER_REQUEST = 50;
const SNIPPET_RADIUS = 60;

export function readReplayRequestExport(directory: string): ReplayRequestExport {
	if (!existsSync(directory)) throw new Error(`Request export directory does not exist: ${directory}`);
	const scenarios = new Map<string, ReplayRequestExportScenario>();
	for (const name of readdirSync(directory).sort()) {
		const manifestPath = join(directory, name, "manifest.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ReplayRequestExportManifest;
		const text = readFileSync(join(directory, name, "requests.jsonl"), "utf8");
		const rawLines = text.split("\n").filter((line) => line.length > 0);
		scenarios.set(name, Object.freeze({
			scenario_id: name,
			manifest,
			lines: Object.freeze(rawLines.map((line) => JSON.parse(line) as ReplayRequestExportLine)),
			raw_lines: Object.freeze(rawLines),
		}));
	}
	return Object.freeze({ directory, scenarios });
}

export function diffReplayRequestExports(
	before: ReplayRequestExport,
	after: ReplayRequestExport,
	options: Readonly<{ before_repeat?: ReplayRequestExport }> = {},
): ReplayRequestDiffReport {
	const reasons: string[] = [];
	const beforeIds = [...before.scenarios.keys()].sort();
	const afterIds = [...after.scenarios.keys()].sort();
	if (beforeIds.join("\n") !== afterIds.join("\n")) {
		reasons.push(`Scenario sets differ: before [${beforeIds.join(", ")}], after [${afterIds.join(", ")}]`);
	}
	if (beforeIds.length === 0) reasons.push("No Scenario was exported.");
	for (const id of beforeIds) {
		const left = before.scenarios.get(id);
		const right = after.scenarios.get(id);
		if (!left || !right) continue;
		for (const [label, a, b] of [
			["export format version", left.manifest.format_version, right.manifest.format_version],
			["scenario.json sha256", left.manifest.input_sha256?.scenario_json, right.manifest.input_sha256?.scenario_json],
			["conversation.jsonl sha256", left.manifest.input_sha256?.conversation_jsonl, right.manifest.input_sha256?.conversation_jsonl],
			["frozen global config sha256", left.manifest.global_config_sha256, right.manifest.global_config_sha256],
		] as const) {
			if (a !== b) reasons.push(`${id}: ${label} differs (${String(a)} vs ${String(b)})`);
		}
		// Same version, different rules: exports written by different normalization cannot be compared.
		if (JSON.stringify(left.manifest.normalization?.rules ?? null) !== JSON.stringify(right.manifest.normalization?.rules ?? null)) {
			reasons.push(`${id}: normalization rules differ between the two exports`);
		}
		for (const [side, scenario] of [["before", left], ["after", right]] as const) {
			if (scenario.manifest.format_version !== REPLAY_REQUEST_EXPORT_FORMAT_VERSION) {
				reasons.push(`${id}: ${side} export format ${String(scenario.manifest.format_version)} is not ${REPLAY_REQUEST_EXPORT_FORMAT_VERSION}`);
			}
		}
	}
	if (reasons.length > 0) {
		return Object.freeze({ verdict: "not_comparable", not_comparable_reasons: Object.freeze(reasons), scenarios: [] });
	}
	const scenarios = beforeIds.map((id) =>
		diffScenario(
			before.scenarios.get(id)!,
			after.scenarios.get(id)!,
			options.before_repeat?.scenarios.get(id),
		),
	);
	return Object.freeze({
		verdict: scenarios.every((scenario) => scenario.verdict === "identical") ? "identical" : "different",
		not_comparable_reasons: [],
		scenarios: Object.freeze(scenarios),
	});
}

function diffScenario(
	before: ReplayRequestExportScenario,
	after: ReplayRequestExportScenario,
	repeat: ReplayRequestExportScenario | undefined,
): ReplayRequestScenarioDiff {
	const findings: ReplayRequestDiffFinding[] = [];
	for (const [side, scenario] of [["before", before], ["after", after]] as const) {
		const terminal = scenario.manifest.terminal;
		if (!terminal || terminal.status !== "completed") {
			findings.push({
				kind: "terminal_not_completed",
				side,
				status: terminal?.status ?? "unknown",
				phase: terminal?.phase ?? "unknown",
				failure_code: terminal?.failure_code ?? null,
			});
		}
		if (!scenario.manifest.complete || (scenario.manifest.completeness?.length ?? 0) > 0) {
			findings.push({ kind: "export_incomplete", side, completeness: scenario.manifest.completeness ?? [] });
		}
		const declared = scenario.manifest.request_count;
		if (!Number.isSafeInteger(declared) || declared < 0 || declared !== scenario.lines.length) {
			findings.push({
				kind: "export_incomplete",
				side,
				completeness: [`manifest request_count ${JSON.stringify(declared)} does not match the ${scenario.lines.length} line(s) in requests.jsonl`],
			});
		}
		if (scenario.lines.length === 0) findings.push({ kind: "no_requests", side });
		const unrouted = scenario.lines.filter((line) => line.coordinate === null);
		if (unrouted.length > 0) {
			findings.push({
				kind: "unrouted_request",
				side,
				count: unrouted.length,
				reasons: [...new Set(unrouted.map((line) => line.unrouted_reason ?? "unknown"))].sort(),
			});
		}
		for (const [key, entries] of groupByCoordinate(scenario)) {
			if (entries.length > 1) {
				findings.push({ kind: "duplicate_coordinate", side, coordinate: entries[0]!.line.coordinate!, count: entries.length });
			}
			void key;
		}
	}
	const left = groupByCoordinate(before);
	const right = groupByCoordinate(after);
	const repeatGroups = repeat ? groupByCoordinate(repeat) : undefined;
	const keys = [...new Set([...left.keys(), ...right.keys()])].sort(compareCoordinateKeys);
	for (const key of keys) {
		const a = left.get(key)?.[0];
		const b = right.get(key)?.[0];
		if (a && !b) {
			findings.push({ kind: "missing_request", coordinate: a.line.coordinate! });
			continue;
		}
		if (!a && b) {
			findings.push({ kind: "extra_request", coordinate: b.line.coordinate! });
			continue;
		}
		if (!a || !b || a.raw === b.raw) continue;
		const differences = diffValues(lineForComparison(a.line), lineForComparison(b.line));
		const finding: ReplayRequestDiffFinding = {
			kind: "request_different",
			coordinate: a.line.coordinate!,
			differences: differences.length > 0
				? differences
				: [{ path: "$", kind: "value", before: "(line text)", after: "(line text)" }],
		};
		const again = repeatGroups?.get(key)?.[0];
		if (again && again.raw !== a.raw) {
			const unstable = new Set(diffValues(lineForComparison(a.line), lineForComparison(again.line)).map((item) => item.path));
			if (differences.every((item) => unstable.has(item.path))) {
				findings.push({ ...finding, unstable_in_repeat: true });
				continue;
			}
		}
		findings.push(finding);
	}
	const repeatDifferences: ReplayRequestRepeatDifference[] = [];
	for (const key of repeatGroups ? [...left.keys()].sort(compareCoordinateKeys) : []) {
		const a = left.get(key)?.[0];
		const again = repeatGroups!.get(key)?.[0];
		if (!a || !again || a.raw === again.raw) continue;
		const differences = diffValues(lineForComparison(a.line), lineForComparison(again.line));
		repeatDifferences.push(Object.freeze({
			coordinate: a.line.coordinate!,
			differences: differences.length > 0
				? differences
				: [{ path: "$", kind: "value", before: "(line text)", after: "(line text)" }],
		}));
	}
	return Object.freeze({
		scenario_id: before.scenario_id,
		verdict: findings.length === 0 ? "identical" : "different",
		request_counts: Object.freeze({ before: before.lines.length, after: after.lines.length }),
		findings: Object.freeze(findings),
		repeat_differences: Object.freeze(repeatDifferences),
	});
}

function lineForComparison(line: ReplayRequestExportLine): unknown {
	return {
		route_status: line.route_status,
		failure_code: line.failure_code,
		request: line.request,
	};
}

type Grouped = Map<string, { line: ReplayRequestExportLine; raw: string }[]>;

function groupByCoordinate(scenario: ReplayRequestExportScenario): Grouped {
	const groups: Grouped = new Map();
	scenario.lines.forEach((line, index) => {
		if (!line.coordinate) return;
		const key = coordinateKey(line.coordinate);
		const entries = groups.get(key) ?? [];
		entries.push({ line, raw: scenario.raw_lines[index]! });
		groups.set(key, entries);
	});
	return groups;
}

function coordinateKey(coordinate: ReplayRequestCoordinate): string {
	return `${coordinate.channel_id}\u0000${String(coordinate.turn_ordinal).padStart(8, "0")}\u0000${String(coordinate.call_ordinal).padStart(8, "0")}`;
}

function compareCoordinateKeys(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

export function formatCoordinate(coordinate: ReplayRequestCoordinate): string {
	return `${coordinate.channel_id}/${coordinate.turn_ordinal}/${coordinate.call_ordinal}`;
}

/** Lists value differences by JSON path, including object key order. */
export function diffValues(before: unknown, after: unknown, path = "$"): ReplayRequestValueDifference[] {
	const out: ReplayRequestValueDifference[] = [];
	walk(before, after, path, out);
	return out.slice(0, MAX_DIFFERENCES_PER_REQUEST);
}

function walk(before: unknown, after: unknown, path: string, out: ReplayRequestValueDifference[]): void {
	if (out.length >= MAX_DIFFERENCES_PER_REQUEST) return;
	const typeA = typeName(before);
	const typeB = typeName(after);
	if (typeA !== typeB) {
		out.push({ path, kind: "type", before: preview(before), after: preview(after) });
		return;
	}
	if (typeA === "array") {
		const a = before as unknown[];
		const b = after as unknown[];
		if (a.length !== b.length) out.push({ path, kind: "array_length", before: String(a.length), after: String(b.length) });
		for (let index = 0; index < Math.min(a.length, b.length); index += 1) walk(a[index], b[index], `${path}[${index}]`, out);
		return;
	}
	if (typeA === "object") {
		const a = before as Record<string, unknown>;
		const b = after as Record<string, unknown>;
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		for (const key of keysA) {
			if (!Object.hasOwn(b, key)) out.push({ path: `${path}.${key}`, kind: "missing_after", before: preview(a[key]) });
		}
		for (const key of keysB) {
			if (!Object.hasOwn(a, key)) out.push({ path: `${path}.${key}`, kind: "missing_before", after: preview(b[key]) });
		}
		const shared = keysA.filter((key) => Object.hasOwn(b, key));
		const sharedB = keysB.filter((key) => Object.hasOwn(a, key));
		if (shared.join("\n") !== sharedB.join("\n")) {
			out.push({ path, kind: "key_order", before: shared.join(","), after: sharedB.join(",") });
		}
		for (const key of shared) walk(a[key], b[key], `${path}.${key}`, out);
		return;
	}
	if (typeA === "string") {
		const a = before as string;
		const b = after as string;
		if (a === b) return;
		let index = 0;
		while (index < a.length && index < b.length && a[index] === b[index]) index += 1;
		out.push({
			path,
			kind: "value",
			first_difference_at: index,
			before: snippet(a, index),
			after: snippet(b, index),
		});
		return;
	}
	if (!Object.is(before, after)) out.push({ path, kind: "value", before: preview(before), after: preview(after) });
}

function typeName(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function snippet(text: string, index: number): string {
	const start = Math.max(0, index - SNIPPET_RADIUS);
	const end = Math.min(text.length, index + SNIPPET_RADIUS);
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function preview(value: unknown): string {
	const text = JSON.stringify(value) ?? String(value);
	return text.length > 2 * SNIPPET_RADIUS ? `${text.slice(0, 2 * SNIPPET_RADIUS)}…` : text;
}

/** A short readable report. */
export function renderReplayRequestDiffMarkdown(
	report: ReplayRequestDiffReport,
	header: readonly string[],
): string {
	const lines = ["# Request diff", "", ...header.map((line) => `- ${line}`), "", `Verdict: **${report.verdict}**`, ""];
	for (const reason of report.not_comparable_reasons) lines.push(`- not comparable: ${reason}`);
	for (const scenario of report.scenarios) {
		lines.push(`## ${scenario.scenario_id}: ${scenario.verdict}`, "");
		lines.push(`Requests: before ${scenario.request_counts.before}, after ${scenario.request_counts.after}`, "");
		for (const finding of scenario.findings) {
			switch (finding.kind) {
				case "request_different":
					lines.push(`- request differs at ${formatCoordinate(finding.coordinate)}${finding.unstable_in_repeat ? " (also differs between two runs of the before commit)" : ""}`);
					for (const difference of finding.differences) {
						lines.push(`  - ${difference.path} [${difference.kind}${difference.first_difference_at !== undefined ? ` @${difference.first_difference_at}` : ""}]: ${difference.before ?? ""} → ${difference.after ?? ""}`);
					}
					break;
				case "missing_request":
					lines.push(`- missing after the change: ${formatCoordinate(finding.coordinate)}`);
					break;
				case "extra_request":
					lines.push(`- extra after the change: ${formatCoordinate(finding.coordinate)}`);
					break;
				case "duplicate_coordinate":
					lines.push(`- ${finding.side}: coordinate ${formatCoordinate(finding.coordinate)} appears ${finding.count} times`);
					break;
				case "unrouted_request":
					lines.push(`- ${finding.side}: ${finding.count} request(s) without a coordinate (${finding.reasons.join("; ")})`);
					break;
				case "terminal_not_completed":
					lines.push(`- ${finding.side}: Replay ended ${finding.status} at ${finding.phase} (${finding.failure_code ?? "no code"})`);
					break;
				case "export_incomplete":
					lines.push(`- ${finding.side}: export incomplete: ${finding.completeness.join("; ")}`);
					break;
				case "no_requests":
					lines.push(`- ${finding.side}: no requests`);
					break;
			}
		}
		if (scenario.repeat_differences.length > 0) {
			lines.push("", "Two exports of the before commit differ here (a run-specific value no normalization rule covers):");
			for (const repeat of scenario.repeat_differences) {
				lines.push(`- ${formatCoordinate(repeat.coordinate)}`);
				for (const difference of repeat.differences) {
					lines.push(`  - ${difference.path} [${difference.kind}${difference.first_difference_at !== undefined ? ` @${difference.first_difference_at}` : ""}]: ${difference.before ?? ""} → ${difference.after ?? ""}`);
				}
			}
		}
		lines.push("");
	}
	return `${lines.join("\n")}\n`;
}
