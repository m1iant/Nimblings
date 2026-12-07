/** Captures, validates and writes Replay requests. Runtime normalization has one shared owner. */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ModelRequest } from "../../../../model";
import { buildNormalizationContext, readSnapshotFacts, normalizeReplayRequest, routeCoordinate,
	REPLAY_REQUEST_NORMALIZATION_RULES, type Route, type NormalizationContext } from "./requestDiffNormalization";
export { REPLAY_REQUEST_NORMALIZATION_RULES, UNRECOGNIZED_RENDERING_MARKER } from "./requestDiffNormalization";

/**
 * Bumped whenever the normalization changes what an export writes for the same request, so that
 * exports from both sides of such a change are reported as not comparable instead of different.
 * 3: Shared grounded value rules, embedded facts, structured duration and granted ports.
 */
export const REPLAY_REQUEST_EXPORT_FORMAT_VERSION = 3 as const;

export type ReplayRequestCoordinate = Readonly<{
	channel_id: string;
	turn_ordinal: number;
	call_ordinal: number;
}>;

export type CapturedReplayRequest = Readonly<{
	sequence: number;
	model_call_id: string;
	operation_id: string;
	/** JSON text taken at capture time, in the request's own key order. */
	request_json: string;
}>;

export type ReplayRequestRecorder = Readonly<{
	on_model_request(input: Readonly<{
		model_call_id: string;
		operation_id: string;
		request: ModelRequest;
	}>): void;
	captured(): readonly CapturedReplayRequest[];
}>;

export function createReplayRequestRecorder(): ReplayRequestRecorder {
	const captured: CapturedReplayRequest[] = [];
	return Object.freeze({
		on_model_request(input) {
			captured.push(Object.freeze({
				sequence: captured.length + 1,
				model_call_id: input.model_call_id,
				operation_id: input.operation_id,
				request_json: JSON.stringify(input.request),
			}));
		},
		captured: () => Object.freeze([...captured]),
	});
}

export type ReplayRequestExportTerminal = Readonly<{
	status: "completed" | "failed";
	phase: string;
	failure_code: string | null;
}>;

export type ReplayRequestExportLine = Readonly<{
	coordinate: ReplayRequestCoordinate | null;
	route_status: string | null;
	failure_code: string | null;
	/** Why a captured request has no coordinate; null when it has one. */
	unrouted_reason: string | null;
	request: unknown;
}>;

export type ReplayRequestExportManifest = Readonly<{
	format_version: typeof REPLAY_REQUEST_EXPORT_FORMAT_VERSION;
	scenario_id: string;
	input_sha256: Readonly<{ scenario_json: string; conversation_jsonl: string }>;
	global_config_sha256: string;
	expected_commit: string | null;
	actual_commit: string | null;
	checkout_dirty: boolean | null;
	runtime: Readonly<{ bun: string; arch: string }>;
	terminal: ReplayRequestExportTerminal;
	request_count: number;
	complete: boolean;
	completeness: readonly string[];
	normalization: Readonly<{
		rules: readonly string[];
		replacements: Readonly<Record<string, number>>;
		unanchored_identities_in_requests: number;
		identities_kept_as_in_scenario_input: number;
		ambiguous_times_in_requests: number;
	}>;
}>;

export type ReplayRequestExportInput = Readonly<{
	out_directory: string;
	scenario_id: string;
	input_directory: string;
	global_config_sha256: string;
	expected_commit: string | null;
	actual_commit: string | null;
	checkout_dirty: boolean | null;
	terminal: ReplayRequestExportTerminal;
	captured: readonly CapturedReplayRequest[];
	/** The Replay attempt's artifact directory (routes and product DB snapshot). */
	artifact_directory: string | null;
	workspace_paths: readonly string[];
	owned_paths?: Readonly<Partial<Record<"workspace" | "session" | "home" | "tmpdir", string>>>;
	/** Resolved before the sandbox removes its roots. */
	owned_realpaths?: Readonly<Partial<Record<"workspace" | "session" | "home" | "tmpdir", string>>>;
}>;

export function writeReplayRequestExport(
	input: ReplayRequestExportInput,
): ReplayRequestExportManifest {
	const completeness: string[] = [];
	const scenarioText = readFileSync(join(input.input_directory, "scenario.json"), "utf8");
	const conversationText = readFileSync(join(input.input_directory, "conversation.jsonl"), "utf8");
	const routes = readRoutes(input.artifact_directory, completeness);
	const snapshot = readSnapshotFacts(input.artifact_directory, completeness);

	const byModelCall = new Map<string, Route>();
	for (const route of routes) {
		const id = String(route.model_call_id);
		if (byModelCall.has(id)) completeness.push(`route identity duplicated: model call ${byModelCall.size}`);
		else byModelCall.set(id, route);
	}
	const capturedIds = new Set(input.captured.map((entry) => entry.model_call_id));
	let routesWithoutRequest = 0;
	for (const id of byModelCall.keys()) if (!capturedIds.has(id)) routesWithoutRequest += 1;
	if (routesWithoutRequest > 0) {
		completeness.push(`routes without a captured request: ${routesWithoutRequest}`);
	}

	const context = buildNormalizationContext({
		routes,
		snapshot,
		input_text: `${scenarioText}\n${conversationText}`,
		workspaces: input.workspace_paths,
		owned_paths: input.owned_paths, owned_realpaths: input.owned_realpaths, artifact_directory: input.artifact_directory,
		raw_requests: input.captured.map(row => row.request_json).join("\n"),
	});

	const lines = input.captured.map((entry) => {
		const route = byModelCall.get(entry.model_call_id);
		const coordinate = route ? routeCoordinate(route) : null;
		const request = normalizeReplayRequest(JSON.parse(entry.request_json), context);
		return {
			sequence: entry.sequence,
			line: Object.freeze({
				coordinate,
				route_status: route ? stringOrNull(route.route_status) : null,
				failure_code: route ? stringOrNull(route.failure_code) : null,
				unrouted_reason: coordinate
					? null
					: route
						? "route has no coordinate"
						: input.artifact_directory && routes.length === 0 && completeness.some((item) => item.startsWith("routes file missing"))
							? "routes file missing"
							: "no route for this model call (cancelled before claim, yielded after an authoring stop, or rejected before routing)",
				request,
			}) satisfies ReplayRequestExportLine,
		};
	});
	lines.sort((left, right) => compareLines(left, right));
	const unrouted = lines.filter((entry) => entry.line.coordinate === null).length;
	if (unrouted > 0) completeness.push(`captured requests without a coordinate: ${unrouted}`);

	const manifest: ReplayRequestExportManifest = Object.freeze({
		format_version: REPLAY_REQUEST_EXPORT_FORMAT_VERSION,
		scenario_id: input.scenario_id,
		input_sha256: Object.freeze({
			scenario_json: sha256(scenarioText),
			conversation_jsonl: sha256(conversationText),
		}),
		global_config_sha256: input.global_config_sha256,
		expected_commit: input.expected_commit,
		actual_commit: input.actual_commit,
		checkout_dirty: input.checkout_dirty,
		runtime: Object.freeze({ bun: process.versions.bun ?? "unknown", arch: process.arch }),
		terminal: input.terminal,
		request_count: lines.length,
		complete: completeness.length === 0,
		completeness: Object.freeze([...completeness]),
		normalization: Object.freeze({
			rules: REPLAY_REQUEST_NORMALIZATION_RULES,
			replacements: Object.freeze(sortedRecord(context.counts)),
			unanchored_identities_in_requests: context.unanchored.size,
			identities_kept_as_in_scenario_input: context.keptAsInInput.size,
			ambiguous_times_in_requests: context.ambiguousTimes.size,
		}),
	});
	mkdirSync(input.out_directory, { recursive: true });
	writeFileSync(
		join(input.out_directory, "requests.jsonl"),
		lines.map((entry) => `${JSON.stringify(entry.line)}\n`).join(""),
		"utf8",
	);
	writeFileSync(join(input.out_directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	writeFileSync(
		join(input.out_directory, "diagnostics.json"),
		`${JSON.stringify({
			note: "Not byte-stable and never compared.",
			workspace_paths: input.workspace_paths,
			identities: Object.fromEntries(context.identities),
			facts: Object.fromEntries(context.facts),
			unanchored_identities_in_requests: identitySources(context.unanchored, context),
			identities_kept_as_in_scenario_input: identitySources(context.keptAsInInput, context),
			ambiguous_times_in_requests: [...context.ambiguousTimes].sort(),
			workspace_path_slots_kept: context.keptWorkspaceSlots,
			placeholder_collisions: context.placeholderCollisions,
		}, null, 2)}\n`,
		"utf8",
	);
	// The CLI removes its temporary Replay root after export. Preserve the first
	// fence verbatim beside diagnostics; it never enters normalization or verdicts.
	const fenceName = "model-completion-fenced.json";
	const fenceSource = input.artifact_directory ? join(input.artifact_directory, fenceName) : null;
	const fenceOutput = join(input.out_directory, fenceName);
	if (!fenceSource || resolve(fenceSource) !== resolve(fenceOutput)) {
		try {
			if (fenceSource && existsSync(fenceSource)) copyFileSync(fenceSource, fenceOutput);
			else rmSync(fenceOutput, { force: true });
		} catch (error) { console.warn("Replay fence diagnostic export unavailable", error); }
	}
	return manifest;
}

function identitySources(values: ReadonlySet<string>, context: NormalizationContext) {
	return [...values].sort().map((value) => ({ value, columns: context.knownIdentities.get(value) ?? [] }));
}

function compareLines(
	left: { sequence: number; line: ReplayRequestExportLine },
	right: { sequence: number; line: ReplayRequestExportLine },
): number {
	const a = left.line.coordinate;
	const b = right.line.coordinate;
	if (a && !b) return -1;
	if (!a && b) return 1;
	if (a && b) {
		if (a.channel_id !== b.channel_id) return a.channel_id < b.channel_id ? -1 : 1;
		if (a.turn_ordinal !== b.turn_ordinal) return a.turn_ordinal - b.turn_ordinal;
		if (a.call_ordinal !== b.call_ordinal) return a.call_ordinal - b.call_ordinal;
	}
	return left.sequence - right.sequence;
}

function readRoutes(artifactDirectory: string | null, completeness: string[]): Route[] {
	const path = artifactDirectory ? join(artifactDirectory, "channel-routes.json") : null;
	if (!path || !existsSync(path)) {
		completeness.push("routes file missing (channel-routes.json was not exported)");
		return [];
	}
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { routes?: unknown };
		if (!Array.isArray(parsed.routes)) throw new Error("routes is not an array");
		return parsed.routes as Route[];
	} catch (error) {
		completeness.push(`routes file unreadable: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function sortedRecord(record: Record<string, number>): Record<string, number> {
	return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
