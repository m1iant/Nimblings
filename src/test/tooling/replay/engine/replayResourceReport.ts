import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

import { z } from "zod";

import {
	REPLAY_RESOURCE_ADAPTERS,
	REPLAY_RESOURCE_CAPABILITY_NAMES,
	REPLAY_RESOURCE_OBSERVATION_FAILURE_REASONS,
	type ReplayResourceFinalReport,
	type ReplayResourceOwnedPathKind,
} from "./replayResourceContract";

const toolDependencySchema = z.object({
	path: z.string().min(1),
	producer: z.literal("project_playwright"),
	source_package: z.enum(["project_playwright", "@playwright/test", "playwright", "playwright-core"]),
	source_version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
	reason: z.literal("tool_provisioned_dependency"),
	fingerprint: z.object({
		kind: z.enum(["directory", "file"]),
		dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/), mode: z.string().regex(/^\d+$/), size: z.string().regex(/^\d+$/),
		mtime_ns: z.string().regex(/^-?\d+$/), ctime_ns: z.string().regex(/^-?\d+$/),
	}).strict(),
	status: z.enum(["unchanged", "modified", "deleted"]),
	content_hash_excluded: z.boolean(),
}).strict().refine(entry => !entry.content_hash_excluded || (entry.status === "unchanged" && entry.fingerprint.kind === "file"));

const OWNED_PATH_KINDS: readonly ReplayResourceOwnedPathKind[] = [
	"workspace",
	"session",
	"home",
	"tmpdir",
];
export const REPLAY_RESOURCE_REPORT_MAX_UTF8_BYTES = 64 * 1024 * 1024;
export const REPLAY_RESOURCE_REPORT_MAX_FIELD_UTF8_BYTES = 64 * 1024;
const boundedTextSchema = z.string().refine(
	(value) => Buffer.byteLength(value, "utf8") <=
		REPLAY_RESOURCE_REPORT_MAX_FIELD_UTF8_BYTES,
);
const nonblankTextSchema = boundedTextSchema.refine(
	(value) => value.trim().length > 0,
);
const safeIntegerSchema = z.number().refine(Number.isSafeInteger);
const positiveIntegerSchema = safeIntegerSchema.refine((value) => value > 0);
const nonnegativeIntegerSchema = safeIntegerSchema.refine((value) => value >= 0);
const portNumberSchema = positiveIntegerSchema.refine((value) => value <= 65_535);
const nullablePositiveIntegerSchema = positiveIntegerSchema.nullable();
const resourcePortSchema = z.object({
	host: nonblankTextSchema,
	port: portNumberSchema,
	environment_variable: nonblankTextSchema.optional(),
}).strict();
const ownedPathsSchema = z.object({
	workspace: nonblankTextSchema.refine(isAbsolute),
	session: nonblankTextSchema.refine(isAbsolute),
	home: nonblankTextSchema.refine(isAbsolute),
	tmpdir: nonblankTextSchema.refine(isAbsolute),
}).strict();
const capabilityLevelSchema = z.enum([
	"enforce",
	"continuous",
	"snapshot",
	"unsupported",
]);
const capabilityReportSchema = z.object({
	schema_version: z.literal(1),
	adapter: z.enum(REPLAY_RESOURCE_ADAPTERS),
	capabilities: z.object({
		structured_file_mutation_boundary: capabilityLevelSchema,
		process_spawn_registration: capabilityLevelSchema,
		process_descendants: capabilityLevelSchema,
		open_files: capabilityLevelSchema,
		sockets: capabilityLevelSchema,
		port_release_verification: capabilityLevelSchema,
		workspace_manifest: capabilityLevelSchema,
		protected_root_manifest: capabilityLevelSchema,
		syscall_history: capabilityLevelSchema,
		network_pre_packet_denial: capabilityLevelSchema,
		hostile_code_confinement: capabilityLevelSchema,
	}).strict(),
}).strict();
const processObservationSchema = z.object({
	pid: positiveIntegerSchema,
	parent_pid: nullablePositiveIntegerSchema,
	process_group_id: nullablePositiveIntegerSchema,
	command: nonblankTextSchema,
	role: z.enum(["captain", "descendant"]),
	process_ref: nonblankTextSchema.nullable(),
	status: z.enum(["running", "exited", "stopped"]),
	evidence: z.enum(["continuous", "snapshot"]),
}).strict();
const fileObservationSchema = z.object({
	pid: positiveIntegerSchema,
	fd: nonblankTextSchema,
	access: boundedTextSchema.nullable(),
	type: nonblankTextSchema,
	scope: z.enum(["workspace", "session", "home", "tmpdir", "external"]),
	path: boundedTextSchema.nullable(),
	path_hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
	evidence: z.literal("snapshot"),
}).strict();
const socketObservationSchema = z.object({
	pid: positiveIntegerSchema,
	fd: nonblankTextSchema,
	family: nonblankTextSchema,
	local_host: nonblankTextSchema,
	local_port: nonnegativeIntegerSchema.refine((value) => value <= 65_535),
	remote_host: boundedTextSchema.nullable(),
	remote_port: nonnegativeIntegerSchema.refine((value) => value <= 65_535).nullable(),
	state: boundedTextSchema.nullable(),
	listening: z.boolean(),
	evidence: z.literal("snapshot"),
}).strict();
const manifestChangeSchema = z.object({
	path: nonblankTextSchema,
	change: z.enum(["created", "modified", "deleted"]),
}).strict();
const protectedRootChangeSchema = manifestChangeSchema.extend({
	root_id: nonblankTextSchema,
}).strict();
const verifiedPortSchema = z.object({
	host: nonblankTextSchema,
	port: portNumberSchema,
	released: z.boolean(),
}).strict();
const violationObservationSchema = z.union([
	z.object({
		host: nonblankTextSchema,
		port: portNumberSchema,
		pid: positiveIntegerSchema,
	}).strict(),
	z.object({
		path_hash: z.string().regex(/^[a-f0-9]{64}$/),
		pid: positiveIntegerSchema,
		access: nonblankTextSchema,
	}).strict(),
	z.object({
		root_id: nonblankTextSchema,
		change_count: positiveIntegerSchema,
	}).strict(),
	z.object({
		adapter: z.enum(REPLAY_RESOURCE_ADAPTERS),
		reason: z.enum(REPLAY_RESOURCE_OBSERVATION_FAILURE_REASONS).optional(),
	}).strict(),
]);
const violationSchema = z.object({
	sequence: positiveIntegerSchema,
	code: z.enum([
		"port_not_granted",
		"network_not_granted",
		"external_writable_file",
		"protected_root_changed",
		"resource_observation_failed",
	]),
	action: z.enum(["attempt_terminated", "attempt_failed"]),
	cleanup: z.literal("required"),
	automatic_llm_retry: z.literal(false),
	observed: violationObservationSchema,
	granted: z.array(resourcePortSchema).max(4_096),
}).strict();
const cleanupErrorSchema = z.object({
	component: z.enum([
		"owned_path",
		"process_scope",
		"port_verification",
		"manifest",
		"runtime",
	]),
	path_kind: z.enum(["workspace", "session", "home", "tmpdir"]).nullable(),
	code: z.enum([
		"owned_path_remove_failed",
		"process_scope_release_failed",
		"port_release_verification_failed",
		"manifest_capture_failed",
		"runtime_not_quiescent",
	]),
}).strict();
const finalReportSchema = z.object({
	schema_version: z.literal(1),
	identity: z.object({
		run_id: nonblankTextSchema,
		attempt_id: nonblankTextSchema,
	}).strict(),
	capability_report: capabilityReportSchema,
	ledger: z.object({
		declared: z.object({
			owned_paths: ownedPathsSchema,
			ports: z.array(resourcePortSchema).max(4_096),
			protected_root_ids: z.array(nonblankTextSchema).max(4_096),
			shell_cwd_root_ids: z.array(z.enum(["workspace", "session"])).max(2),
		}).strict(),
		granted: z.object({
			owned_paths: ownedPathsSchema,
			ports: z.array(resourcePortSchema).max(4_096),
			shell_cwd_root_ids: z.array(z.enum(["workspace", "session"])).max(2),
		}).strict(),
		observed: z.object({
			processes: z.array(processObservationSchema).max(65_536),
			files: z.array(fileObservationSchema).max(65_536),
			sockets: z.array(socketObservationSchema).max(65_536),
			workspace_changes: z.array(manifestChangeSchema).max(65_536),
			workspace_tool_dependencies: z.array(toolDependencySchema).max(8_192).default([]),
			protected_root_changes: z.array(protectedRootChangeSchema).max(65_536),
		}).strict(),
		verified: z.object({
			process_scope_empty: z.boolean(),
			owned_paths_removed: z.boolean(),
			ports: z.array(verifiedPortSchema).max(65_536),
		}).strict(),
	}).strict(),
	violations: z.array(violationSchema).max(4_096),
	violations_truncated: z.boolean(),
	status: z.enum(["completed", "failed"]),
	outcome: z.enum(["succeeded", "failed", "timed_out", "cancelled"]),
	automatic_llm_retry: z.literal(false),
	cleanup: z.object({
		status: z.enum(["completed", "completed_with_failures"]),
		errors: z.array(cleanupErrorSchema).max(4_096),
	}).strict(),
}).strict();

export function parseReplayResourceFinalReport(
	value: unknown,
): ReplayResourceFinalReport {
	assertPlainReportData(value);
	const parsed = finalReportSchema.safeParse(value);
	if (!parsed.success || !internallyConsistentFinalReport(parsed.data)) {
		throw new Error("Replay resource backend returned a malformed final report.");
	}
	return parsed.data as ReplayResourceFinalReport;
}

export function normalizeReplayResourceReport(report: ReplayResourceFinalReport) {
	const normalizeOwnedPaths = (
		paths: ReplayResourceFinalReport["ledger"]["declared"]["owned_paths"],
	) =>
		OWNED_PATH_KINDS.map((kind) => ({
			kind,
			label: `owned_${kind}`,
			path_hash: sha256(paths[kind]),
		}));
	const normalized = Object.freeze({
		schema_version: 1 as const,
		identity: { ...report.identity },
		capability_report: {
			schema_version: report.capability_report.schema_version,
			adapter: closedResourceAdapter(report.capability_report.adapter),
			capabilities: Object.fromEntries(
				REPLAY_RESOURCE_CAPABILITY_NAMES.map((name) => [
					name,
					closedCapabilityLevel(report.capability_report.capabilities[name]),
				]),
			),
		},
		ledger: {
			declared: {
				owned_paths: normalizeOwnedPaths(report.ledger.declared.owned_paths),
				ports: report.ledger.declared.ports.map((port) => ({ ...port })),
				protected_root_ids: [...report.ledger.declared.protected_root_ids],
				shell_cwd_root_ids: [
					...(report.ledger.declared.shell_cwd_root_ids ?? []),
				],
			},
			granted: {
				owned_paths: normalizeOwnedPaths(report.ledger.granted.owned_paths),
				ports: report.ledger.granted.ports.map((port) => ({ ...port })),
				shell_cwd_root_ids: [
					...(report.ledger.granted.shell_cwd_root_ids ?? []),
				],
			},
			observed: {
				processes: report.ledger.observed.processes.map((entry) => ({
					pid: entry.pid,
					parent_pid: entry.parent_pid,
					process_group_id: entry.process_group_id,
					role: entry.role === "captain" || entry.role === "descendant"
						? entry.role
						: "unknown",
					status: closedProcessStatus(entry.status),
					evidence: entry.evidence === "continuous" || entry.evidence === "snapshot"
						? entry.evidence
						: "unknown",
				})),
				files: report.ledger.observed.files.map((entry) => ({
					pid: entry.pid,
					fd: entry.fd,
					access: entry.access,
					type: entry.type,
					scope: [...OWNED_PATH_KINDS, "external"].includes(entry.scope)
						? entry.scope
						: "unknown",
					path_hash:
						entry.path_hash ?? sha256(`${entry.scope}:${entry.path ?? "."}`),
					evidence: entry.evidence === "snapshot" ? "snapshot" : "unknown",
				})),
				sockets: report.ledger.observed.sockets.map((entry) => ({ ...entry })),
				workspace_tool_dependencies: (report.ledger.observed.workspace_tool_dependencies ?? []).map(entry => ({
					path_hash: sha256(entry.path), producer: entry.producer,
					source_package: entry.source_package, source_version: entry.source_version,
					reason: entry.reason, fingerprint: { ...entry.fingerprint },
					status: entry.status, content_hash_excluded: entry.content_hash_excluded,
				})),
				workspace_changes: report.ledger.observed.workspace_changes.map(
					(entry) => ({
						path_hash: sha256(entry.path),
						change: closedManifestChange(entry.change),
					}),
				),
				protected_root_changes:
					report.ledger.observed.protected_root_changes.map((entry) => ({
						root_id: entry.root_id,
						path_hash: sha256(`${entry.root_id}:${entry.path}`),
						change: closedManifestChange(entry.change),
					})),
			},
			verified: {
				process_scope_empty: report.ledger.verified.process_scope_empty,
				owned_paths_removed: report.ledger.verified.owned_paths_removed,
				ports: report.ledger.verified.ports.map((entry) => ({ ...entry })),
			},
		},
		violations: report.violations.map((violation) => ({
			sequence: violation.sequence,
			code: closedViolationCode(violation.code),
			action: violation.action === "attempt_terminated"
				? "attempt_terminated"
				: "attempt_failed",
			cleanup: "required" as const,
			automatic_llm_retry: false as const,
			observed: normalizeViolationObservation(violation.observed),
			granted: violation.granted.map((port) => ({ ...port })),
		})),
		violations_truncated: report.violations_truncated,
		status: report.status === "completed" ? "completed" : "failed",
		outcome: closedAttemptOutcome(report.outcome),
		automatic_llm_retry: false as const,
		cleanup: {
			status: report.cleanup.status === "completed"
				? "completed"
				: "completed_with_failures",
			errors: report.cleanup.errors.map((error) => ({
				component: closedCleanupComponent(error.component),
				path_kind: OWNED_PATH_KINDS.includes(error.path_kind as ReplayResourceOwnedPathKind)
					? error.path_kind
					: null,
				code: closedCleanupCode(error.code),
			})),
		},
	});
	return normalized;
}

function normalizeViolationObservation(
	value: ReplayResourceFinalReport["violations"][number]["observed"],
): Record<string, string | number> {
	if ("path_hash" in value) {
		return {
			path_hash: value.path_hash,
			pid: value.pid,
			access: value.access,
		};
	}
	if ("root_id" in value) {
		return { root_id: value.root_id, change_count: value.change_count };
	}
	if ("adapter" in value) {
		return {
			adapter: closedResourceAdapter(value.adapter),
			...(value.reason &&
			REPLAY_RESOURCE_OBSERVATION_FAILURE_REASONS.includes(value.reason)
				? { reason: value.reason }
				: {}),
		};
	}
	return { host: value.host, port: value.port, pid: value.pid };
}

function internallyConsistentFinalReport(
	report: z.infer<typeof finalReportSchema>,
): boolean {
	const cleanupSucceeded = report.cleanup.errors.length === 0;
	if (
		(report.cleanup.status === "completed") !== cleanupSucceeded ||
		!sameOwnedPaths(
			report.ledger.declared.owned_paths,
			report.ledger.granted.owned_paths,
		) ||
		!sameUniqueSet(
			report.ledger.declared.shell_cwd_root_ids,
			report.ledger.granted.shell_cwd_root_ids,
		) ||
		!unique(report.ledger.declared.protected_root_ids) ||
		!unique(report.ledger.declared.ports.map(resourcePortIdentity)) ||
		!unique(report.ledger.granted.ports.map(resourcePortIdentity)) ||
		!unique(report.ledger.verified.ports.map(resourcePortIdentity)) ||
		!unique(report.violations.map((violation) => String(violation.sequence))) ||
		report.violations.some((violation, index) => violation.sequence !== index + 1) ||
		report.ledger.observed.protected_root_changes.some((change) =>
			!report.ledger.declared.protected_root_ids.includes(change.root_id)
		) ||
		report.ledger.verified.process_scope_empty &&
			report.ledger.observed.processes.some((process) => process.status === "running") ||
		report.violations.some((violation) => !violationObservationMatchesCode(violation))
	) return false;

	const completed = report.outcome === "succeeded" &&
		report.violations.length === 0 &&
		cleanupSucceeded &&
		report.ledger.verified.process_scope_empty &&
		report.ledger.verified.owned_paths_removed &&
		report.ledger.verified.ports.every((port) => port.released);
	return (report.status === "completed") === completed;
}

function violationObservationMatchesCode(
	violation: z.infer<typeof violationSchema>,
): boolean {
	if (
		violation.code === "port_not_granted" ||
		violation.code === "network_not_granted"
	) return "host" in violation.observed;
	if (violation.code === "external_writable_file") {
		return "path_hash" in violation.observed;
	}
	if (violation.code === "protected_root_changed") {
		return "root_id" in violation.observed;
	}
	return "adapter" in violation.observed;
}

function sameOwnedPaths(
	left: z.infer<typeof ownedPathsSchema>,
	right: z.infer<typeof ownedPathsSchema>,
): boolean {
	return OWNED_PATH_KINDS.every((kind) => left[kind] === right[kind]);
}

function sameUniqueSet(left: readonly string[], right: readonly string[]): boolean {
	return unique(left) && unique(right) &&
		left.length === right.length && left.every((value) => right.includes(value));
}

function unique(values: readonly string[]): boolean {
	return new Set(values).size === values.length;
}

function resourcePortIdentity(port: { host: string; port: number }): string {
	return `${port.host}\u0000${port.port}`;
}

function assertPlainReportData(value: unknown): void {
	const seen = new Set<object>();
	const budget = { nodes: 0, utf8Bytes: 0 };
	visitPlainReportData(value, seen, budget, 0);
}

function visitPlainReportData(
	value: unknown,
	seen: Set<object>,
	budget: { nodes: number; utf8Bytes: number },
	depth: number,
): void {
	if (depth > 32) {
		throw new Error("Replay resource report exceeds its validation budget.");
	}
	if (typeof value === "string") {
		addReportUtf8Bytes(budget, value);
		if (Buffer.byteLength(value, "utf8") >
			REPLAY_RESOURCE_REPORT_MAX_FIELD_UTF8_BYTES) {
			throw new Error("Replay resource report field exceeds its UTF-8 byte limit.");
		}
		return;
	}
	if (value === null || typeof value === "number" || typeof value === "boolean") return;
	if (!value || typeof value !== "object" || seen.has(value)) {
		throw new Error("Replay resource report must be an acyclic plain-data value.");
	}
	seen.add(value);
	budget.nodes += 1;
	if (budget.nodes > 500_000) {
		throw new Error("Replay resource report exceeds its validation budget.");
	}
	if (Object.getOwnPropertySymbols(value).length > 0) {
		throw new Error("Replay resource report cannot contain symbol properties.");
	}
	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 65_536) {
			throw new Error("Replay resource report array is malformed.");
		}
		for (let index = 0; index < value.length; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
				throw new Error("Replay resource report arrays must be dense data arrays.");
			}
			visitPlainReportData(descriptor.value, seen, budget, depth + 1);
		}
		if (Object.keys(value).length !== value.length) {
			throw new Error("Replay resource report arrays cannot have named properties.");
		}
		seen.delete(value);
		return;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		throw new Error("Replay resource report objects must be plain records.");
	}
	for (const [key, descriptor] of Object.entries(
		Object.getOwnPropertyDescriptors(value),
	)) {
		if (!("value" in descriptor) || !descriptor.enumerable) {
			throw new Error("Replay resource report fields must be enumerable data fields.");
		}
		// Aggregate admission is measured as UTF-8 bytes of every string value and
		// every plain-record field name. The check occurs after each addition.
		addReportUtf8Bytes(budget, key);
		visitPlainReportData(descriptor.value, seen, budget, depth + 1);
	}
	seen.delete(value);
}

function addReportUtf8Bytes(
	budget: { utf8Bytes: number },
	value: string,
): void {
	budget.utf8Bytes += Buffer.byteLength(value, "utf8");
	if (budget.utf8Bytes > REPLAY_RESOURCE_REPORT_MAX_UTF8_BYTES) {
		throw new Error("Replay resource report exceeds its validation budget.");
	}
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function closedResourceAdapter(value: unknown): string {
	return REPLAY_RESOURCE_ADAPTERS.find(adapter => adapter === value) ?? "unknown";
}

function closedCapabilityLevel(value: unknown): string {
	return value === "enforce" || value === "continuous" ||
		value === "snapshot" || value === "unsupported"
		? value
		: "unsupported";
}

function closedProcessStatus(value: unknown): string {
	return value === "running" || value === "exited" || value === "stopped"
		? value
		: "unknown";
}

function closedManifestChange(value: unknown): string {
	return value === "created" || value === "modified" || value === "deleted"
		? value
		: "unknown";
}

function closedViolationCode(value: unknown): string {
	return value === "port_not_granted" || value === "network_not_granted" ||
		value === "external_writable_file" || value === "protected_root_changed" ||
		value === "resource_observation_failed"
		? value
		: "resource_observation_failed";
}

function closedAttemptOutcome(value: unknown): string {
	return value === "succeeded" || value === "failed" ||
		value === "timed_out" || value === "cancelled"
		? value
		: "failed";
}

function closedCleanupComponent(value: unknown): string {
	return value === "owned_path" || value === "process_scope" ||
		value === "port_verification" || value === "manifest" || value === "runtime"
		? value
		: "runtime";
}

function closedCleanupCode(value: unknown): string {
	return value === "owned_path_remove_failed" ||
		value === "process_scope_release_failed" ||
		value === "port_release_verification_failed" ||
		value === "manifest_capture_failed" || value === "runtime_not_quiescent"
		? value
		: "runtime_not_quiescent";
}
