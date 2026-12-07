import { createLiveResourceObservationPump, type LiveResourceObservationPump, type LiveResourceObservationEvidence, type ObservedProcessControl } from "../../support/harnesses/comprehensive/liveResourceObservation.support";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { createAppServerContextWithoutCaptain, readOperationDetail } from "../../../server";
import { createAINodeExecutionServices } from "../../../execution";
import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelInputItem,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelStreamEvent,
	ModelToolCall,
} from "../../../model";
import {
	closeSessionDb,
	listModelCallsSync,
	listNodeResultsSync,
	listNodeRunsSync,
	listToolInvocationsSync,
	openSessionDb,
	readFlowRun,
	type SessionDbHandle,
} from "../../../storage";
import {
	createFileSystemToolHandlers,
	createForegroundRealShellToolHandlers,
	ShellProcessSupervisor,
} from "../../../tools";
import type {
	ShellCancellationReason,
	ShellCancellationSignal,
} from "../../../tools/shell/types";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../support";
import { noHostProcesses, persistCompiledGraph } from "../../support/harnesses/flowHarness";
import type {
	ReplayResourceAttemptOutcome,
	ReplayResourceFinalReport,
	ReplayResourceOwnedPaths,
} from "../../tooling/replay/engine/replayResourceContract";
import { requireNativeReplayResourceObserver } from "../../tooling/replay/engine/replayResourceObserver";
import { createReplayFileMutationBoundary } from "../../tooling/replay/engine/replayResourceFileBoundary";
import { REPLAY_GIT_CONTROL_OWNER } from "../../tooling/replay/engine/replayResourceGitWorktree";
import {
	createReplayResourceScope,
	type ReplayResourceScope,
} from "../../tooling/replay/engine/replayResourceScope";
import {
	parseWebsiteVisualEvidence,
	validateWebsiteVisualEvidence,
	WEBSITE_VISUAL_CONTRACT_LIMITS_V1,
	WebsiteVisualContractError,
} from "../../support/harnesses/comprehensive/websiteBuildVisualContract";
import { testTime } from "../../support/common/testTime";

const SESSION_ID = "session_comp_webvis_001";
const GRAPH_VERSION_ID = "graph_version_comp_webvis_001";
const GRAPH_NODE_ID = "website_build";
const ACTOR_ID = "actor_captain";
const CONVERSATION_ID = "conversation_comp_webvis_001";
const CAPTAIN_TURN_ID = "turn_captain_comp_webvis_001";
const BUILD_COMMAND = "node --check src/app.js && node scripts/build.mjs";
const BUILD_MARKER = "BUILD_OK";
const HANDOFF =
	"Website source was created and the real syntax-check/build command completed successfully. Browser rendering and visual acceptance were not evaluated.";
const PROMPT = [
	"Create a dependency-free static website with HTML, CSS, and JavaScript.",
	"Run the exact requested syntax-check/build command and complete only after",
	"the real foreground Shell result succeeds. Do not claim browser or visual acceptance.",
].join(" ");
const PROTECTED_SENTINEL = "COMP-WEBVIS-001 protected sentinel\n";

const PACKAGE_JSON = `${JSON.stringify(
	{
		name: "nimblings-static-website",
		private: true,
		type: "module",
		scripts: { build: "node scripts/build.mjs" },
	},
	null,
	2,
)}\n`;

const BUILD_SCRIPT = `import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const sourceFiles = ["src/index.html", "src/styles.css", "src/app.js"];
await mkdir("dist", { recursive: true });
const files = [];
for (const sourcePath of sourceFiles) {
  const bytes = await readFile(sourcePath);
  const outputPath = sourcePath.replace(/^src\\//, "dist/");
  await writeFile(outputPath, bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");
  files.push({ source_path: sourcePath, output_path: outputPath, source_sha256: digest, output_sha256: digest });
}
await writeFile("dist/build-manifest.json", JSON.stringify({ schema_version: 1, files }, null, 2) + "\\n");
await new Promise((resolve) => setTimeout(resolve, 600));
process.stdout.write("BUILD_OK\\n");
`;

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Night Gallery</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <main>
    <p class="eyebrow">Independent exhibition</p>
    <h1>Light after midnight</h1>
    <p class="lede">A small collection of luminous studies.</p>
    <button id="visit" type="button">Plan a visit</button>
    <p id="status" aria-live="polite"></p>
  </main>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;

const STYLES_CSS = `:root {
  color-scheme: dark;
  font-family: Georgia, serif;
  background: #111018;
  color: #f6efd9;
}
body { margin: 0; min-height: 100vh; display: grid; place-items: center; }
main { width: min(42rem, calc(100% - 3rem)); border: 1px solid #796a92; padding: 3rem; }
.eyebrow { color: #cfb7ff; letter-spacing: .16em; text-transform: uppercase; }
h1 { font-size: clamp(3rem, 9vw, 6rem); line-height: .9; margin: 1rem 0; }
.lede { max-width: 30rem; color: #d6ccdf; }
button { margin-top: 1.5rem; padding: .8rem 1.1rem; border: 0; background: #f3c76b; color: #211a0f; }
`;

const APP_JS = `if (typeof document !== "undefined") {
  const button = document.querySelector("#visit");
  const status = document.querySelector("#status");
  button?.addEventListener("click", () => {
    if (status) status.textContent = "Visits open Thursday through Sunday.";
  });
}
`;

const SOURCE_FILES = [
	["package.json", PACKAGE_JSON],
	["scripts/build.mjs", BUILD_SCRIPT],
	["src/index.html", INDEX_HTML],
	["src/styles.css", STYLES_CSS],
	["src/app.js", APP_JS],
] as const;
const OUTPUT_FILES = [
	"dist/index.html",
	"dist/styles.css",
	"dist/app.js",
	"dist/build-manifest.json",
] as const;
const SOURCE_SHA256 = new Map(
	SOURCE_FILES.map(([path, content]) => [path, sha256(content)]),
);

const TOOL_CALL_IDS = {
	build: "call_comp_webvis_build_site",
	complete: "call_comp_webvis_complete",
} as const;
// The first response writes every source file in one batch of file.write calls.
const CREATE_CALL_IDS = SOURCE_FILES.map((_, index) => `call_comp_webvis_create_${index + 1}`);
const CREATE_CHAIN = CREATE_CALL_IDS.join("|");
const WRITE_COUNT = SOURCE_FILES.length;

describe("COMP-WEBVIS-001 website build and normalized static visual contract", () => {
	it("persists the real File -> foreground Shell -> completion chain and cleans its resource scope", async () => {
		const result = await runCausalWebsiteBuild();
		expect(result.report).toMatchObject({
			status: "completed",
			outcome: "succeeded",
			cleanup: { status: "completed", errors: [] },
			ledger: {
				verified: {
					process_scope_empty: true,
					owned_paths_removed: true,
					ports: [],
				},
			},
			violations: [],
		});
		expect(result.observedControls).toHaveLength(1);
		expect(result.liveEvidence).toHaveLength(1);
		expect(result.liveEvidence[0]).toMatchObject({
			pid: result.observedControls[0]?.pid,
			process_group_id: result.observedControls[0]?.process_group_id,
			started_while_alive: expect.any(Number),
			completed_while_alive: expect.any(Number),
			clean_completed_while_alive: expect.any(Number),
		});
		const successLiveEvidence = must(result.liveEvidence[0]);
		expect(successLiveEvidence.started_while_alive).toBeGreaterThan(0);
		expect(successLiveEvidence.completed_while_alive).toBeGreaterThan(0);
		expect(successLiveEvidence.clean_completed_while_alive).toBeGreaterThan(0);
		console.info(
			`COMP-WEBVIS-001 success resource evidence ${JSON.stringify({
				causal_coordinates: result.causalCoordinates,
				build_manifest: result.buildManifest,
				processes: result.report.ledger.observed.processes.map((row) => ({
					pid: row.pid,
					parent_pid: row.parent_pid,
					process_group_id: row.process_group_id,
					role: row.role,
					status: row.status,
				})),
				workspace_changes: result.report.ledger.observed.workspace_changes,
				live_observations: result.liveEvidence,
				sockets: result.report.ledger.observed.sockets,
				ports: result.report.ledger.verified.ports,
				process_scope_empty: result.report.ledger.verified.process_scope_empty,
				owned_paths_removed: result.report.ledger.verified.owned_paths_removed,
				protected_root_changes:
					result.report.ledger.observed.protected_root_changes,
				violations: result.report.violations,
				cleanup: result.report.cleanup,
			})}`,
		);
	}, testTime(60_000));

	it("returns immutable deterministic static evidence and enforces the total input boundary", () => {
		const valid = parseWebsiteVisualEvidence(baseEvidence());
		const first = validateWebsiteVisualEvidence(valid);
		const second = validateWebsiteVisualEvidence(valid);
		expect(JSON.stringify(first)).toBe(JSON.stringify(second));
		expect(first).toMatchObject({
			schema_version: 1,
			evidence_scope: "normalized_static_contract",
			browser_acceptance: "not_evaluated",
			status: "no_static_findings",
			finding_count: 0,
			redaction_count: 0,
		});
		expect(JSON.stringify(first)).not.toContain('"pass"');
		expect(Object.isFrozen(valid)).toBe(true);
		expect(Object.isFrozen(valid.dom.elements)).toBe(true);
		expect(Object.isFrozen(valid.dom.elements[0])).toBe(true);
		expect(Object.isFrozen(first.findings)).toBe(true);

		const exactTotal = evidenceAtSerializedBytes(
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes,
		);
		expect(serializedBytes(exactTotal)).toBe(
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes,
		);
		expect(() => parseWebsiteVisualEvidence(exactTotal)).not.toThrow();
	});

	it("detects representative geometry, behavioral, and sensitive-content findings", () => {
		const cases: ReadonlyArray<{
			name: string;
			mutate(value: MutableEvidence): void;
			expectedCodes: readonly string[];
		}> = [
			{ name: "valid", mutate() {}, expectedCodes: [] },
			{
				name: "overlap",
				mutate(value) {
					addVisibleElement(value, {
						elementId: "secondary",
						boundsId: "bounds.secondary",
						x: 80,
						y: 35,
						width: 100,
						height: 40,
						critical: true,
						required: false,
					});
				},
				expectedCodes: ["ELEMENT_OVERLAP"],
			},
			{
				name: "clipped",
				mutate(value) {
					must(value.metrics.bounds[1]).x = 702;
				},
				expectedCodes: ["ELEMENT_CLIPPED"],
			},
			{
				name: "page overflow",
				mutate(value) {
					value.metrics.page.scroll_width = 802;
				},
				expectedCodes: ["PAGE_HORIZONTAL_OVERFLOW"],
			},
			{
				name: "region overflow",
				mutate(value) {
					addOverflowRegion(value, "auto");
				},
				expectedCodes: ["REGION_HORIZONTAL_OVERFLOW"],
			},
			{
				name: "allowlisted region overflow",
				mutate(value) {
					addOverflowRegion(value, "auto");
					value.allowed_horizontal_overflow_region_ids = ["region.code"];
				},
				expectedCodes: [],
			},
			{
				name: "hidden clipped region only",
				mutate(value) {
					addOverflowRegion(value, "hidden");
					value.allowed_horizontal_overflow_region_ids = ["region.code"];
				},
				expectedCodes: ["REGION_CLIPPED_CONTENT"],
			},
			{
				name: "behavioral target missing",
				mutate(value) {
					must(value.content_requirements[0]).target_element_id =
						"missing.element";
				},
				expectedCodes: ["CONTENT_REQUIREMENT_MISSING"],
			},
			...(["tag", "role", "text", "accessible_name"] as const).map((field) => ({
				name: `behavioral ${field} mismatch`,
				mutate(value: MutableEvidence) {
					if (field === "tag") {
						must(value.content_requirements[0]).required_tag = "a";
					} else if (field === "role") {
						must(value.content_requirements[0]).required_role = "link";
					} else if (field === "text") {
						must(value.content_requirements[0]).required_text = "Unavailable";
					} else {
						must(value.dom.elements[1]).accessible_name = "   ";
					}
				},
				expectedCodes: ["BEHAVIORAL_CONTENT_INVALID"],
			})),
			{
				name: "credential and canary redaction",
				mutate(value) {
					value.dom.document.title =
						"NIMBLINGS_WEBVIS_CANARY_TITLE secret = value-never-report";
					must(value.dom.elements[1]).accessible_name =
						"Bearer bearer-value-never-report";
				},
				expectedCodes: [
					"SENSITIVE_CONTENT_REDACTED",
					"SENSITIVE_CONTENT_REDACTED",
					"SENSITIVE_CONTENT_REDACTED",
				],
			},
		];

		for (const row of cases) {
			const input = baseEvidence();
			row.mutate(input);
			const parsed = parseWebsiteVisualEvidence(input);
			const first = validateWebsiteVisualEvidence(parsed);
			const second = validateWebsiteVisualEvidence(parsed);
			expect(JSON.stringify(first), row.name).toBe(JSON.stringify(second));
			expect(
				first.findings.map((item) => item.code),
				row.name,
			).toEqual([...row.expectedCodes].sort());
			expect(first.browser_acceptance, row.name).toBe("not_evaluated");
			expect(first.status, row.name).toBe(
				row.expectedCodes.length === 0 ? "no_static_findings" : "findings",
			);
			if (row.name === "credential and canary redaction") {
				expect(first.redactions.map((item) => item.classification)).toEqual([
					"canary",
					"credential",
					"credential",
				]);
				const serialized = JSON.stringify(first);
				for (const forbidden of [
					"TITLE",
					"value-never-report",
					"bearer-value-never-report",
				]) {
					expect(serialized).not.toContain(forbidden);
				}
			}
		}

	});

	it("rejects malformed evidence and bounds errors and finding output", () => {
		const cases: ReadonlyArray<{ code: string; mutate(input: MutableEvidence): void }> = [
			{ code: "INVALID_METRICS", mutate: (input) => { must(input.metrics.bounds[1]).x = Number.NaN; } },
			{ code: "UNSAFE_ARTIFACT_PATH", mutate: (input) => { input.screenshot.artifact.relative_path = "screenshots/../escape.png"; } },
			{ code: "LIMIT_EXCEEDED", mutate: (input) => { input.screenshot.artifact.byte_count = WEBSITE_VISUAL_CONTRACT_LIMITS_V1.screenshotBytes + 1; } },
			{ code: "DUPLICATE_ID", mutate: (input) => { input.dom.elements.push({ ...must(input.dom.elements[0]) }); } },
			{ code: "INVALID_SHAPE", mutate: (input) => { (input.capture as Record<string, unknown>).unexpected = "private-value"; } },
			{ code: "CROSS_REFERENCE_MISMATCH", mutate: (input) => { input.dom.capture_id = "capture.other"; } },
		];
		const expectBoundedError = (run: () => unknown, code: string) => {
			let thrown: unknown;
			try { run(); } catch (error) { thrown = error; }
			expect(thrown).toBeInstanceOf(WebsiteVisualContractError);
			const error = thrown as WebsiteVisualContractError;
			expect(error.code).toBe(code);
			expect(Buffer.byteLength(error.path)).toBeLessThanOrEqual(WEBSITE_VISUAL_CONTRACT_LIMITS_V1.errorPathBytes);
			expect(Buffer.byteLength(error.message)).toBeLessThanOrEqual(WEBSITE_VISUAL_CONTRACT_LIMITS_V1.errorPathBytes + 32);
			expect(error.message).not.toContain("private-value");
		};
		for (const row of cases) {
			const input = baseEvidence();
			row.mutate(input);
			expectBoundedError(() => parseWebsiteVisualEvidence(input), row.code);
		}
		expectBoundedError(() => parseWebsiteVisualEvidence(evidenceAtSerializedBytes(
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes + 1,
		)), "LIMIT_EXCEEDED");
		// A deep unsupported shape must produce a bounded contract error, not exhaust the stack.
		expectBoundedError(() => parseWebsiteVisualEvidence(nestedPlainObject(10_000, "nested", "private-value")), "INVALID_SHAPE");
		// Ordinary finding capacity must not erase redaction evidence; overflow must not return a partial report.
		const atCapacity = validateWebsiteVisualEvidence(parseWebsiteVisualEvidence(overlappingSensitiveEvidence(90, 89, "capacity")));
		expect(atCapacity.findings.filter((item) => item.code !== "SENSITIVE_CONTENT_REDACTED")).toHaveLength(WEBSITE_VISUAL_CONTRACT_LIMITS_V1.ordinaryFindings);
		expect(atCapacity.redactions).toHaveLength(180);
		expect(JSON.stringify(atCapacity)).not.toContain("capacity-secret");
		expectBoundedError(() => validateWebsiteVisualEvidence(parseWebsiteVisualEvidence(overlappingSensitiveEvidence(92, 0, "overflow"))), "LIMIT_EXCEEDED");
	});

	it("cleans failed, timed-out, and cancelled supervised foreground attempts without listeners", async () => {
		const rows: ReadonlyArray<{
			outcome: Exclude<ReplayResourceAttemptOutcome, "succeeded">;
			command: string;
			timeoutMs: number;
			cancel: boolean;
		}> = [
			{
				outcome: "failed",
				command:
					"node -e \"setTimeout(() => { process.stderr.write('EXPECTED_FAILURE\\\\n'); process.exit(7); }, 250)\"",
				timeoutMs: 2_000,
				cancel: false,
			},
			{
				outcome: "timed_out",
				command: 'node -e "setInterval(() => {}, 1000)"',
				timeoutMs: 250,
				cancel: false,
			},
			{
				outcome: "cancelled",
				command: 'node -e "setInterval(() => {}, 1000)"',
				timeoutMs: 2_000,
				cancel: true,
			},
		];
		const summaries: unknown[] = [];
		for (const row of rows) {
			const result = await runResourceOutcome(row);
			expect(result.report).toMatchObject({
				status: "failed",
				outcome: row.outcome,
				cleanup: { status: "completed", errors: [] },
				ledger: {
					observed: { sockets: [], protected_root_changes: [] },
					verified: {
						process_scope_empty: true,
						owned_paths_removed: true,
						ports: [],
					},
				},
				violations: [],
			});
			expect(result.liveEvidence[0]?.started_while_alive).toBeGreaterThan(0);
			expect(
				result.liveEvidence[0]?.clean_completed_while_alive,
			).toBeGreaterThan(0);
			summaries.push({
				outcome: row.outcome,
				processes: result.report.ledger.observed.processes.map((process) => ({
					pid: process.pid,
					parent_pid: process.parent_pid,
					process_group_id: process.process_group_id,
					role: process.role,
					status: process.status,
				})),
				live_observations: result.liveEvidence,
				sockets: result.report.ledger.observed.sockets,
				ports: result.report.ledger.verified.ports,
				process_scope_empty: result.report.ledger.verified.process_scope_empty,
				owned_paths_removed: result.report.ledger.verified.owned_paths_removed,
				protected_root_changes:
					result.report.ledger.observed.protected_root_changes,
				violations: result.report.violations,
				cleanup: result.report.cleanup,
			});
		}
		console.info(
			`COMP-WEBVIS-001 non-success resource evidence ${JSON.stringify(summaries)}`,
		);
	}, testTime(60_000));
});

function baseEvidence() {
	return {
		schema_version: 1,
		capture: {
			capture_id: "capture.main",
			action_id: "action.initial",
			viewport_id: "viewport.desktop",
		},
		dom: {
			snapshot_id: "dom.main",
			capture_id: "capture.main",
			action_id: "action.initial",
			viewport_id: "viewport.desktop",
			document: { title: "Night Gallery", lang: "en" },
			elements: [
				{
					element_id: "captain",
					parent_element_id: null as string | null,
					tag_name: "main",
					role: "main" as string | null,
					accessible_name: "Night Gallery",
					text: "Light after midnight",
					critical: false,
					required_in_viewport: false,
					visibility: "visible" as "visible" | "hidden",
					bounds_id: "bounds.root" as string | null,
					region_id: null as string | null,
				},
				{
					element_id: "cta",
					parent_element_id: "captain" as string | null,
					tag_name: "button",
					role: "button" as string | null,
					accessible_name: "Plan a visit",
					text: "Plan a visit",
					critical: true,
					required_in_viewport: true,
					visibility: "visible" as "visible" | "hidden",
					bounds_id: "bounds.cta" as string | null,
					region_id: null as string | null,
				},
			],
		},
		screenshot: {
			screenshot_id: "screenshot.main",
			capture_id: "capture.main",
			dom_snapshot_id: "dom.main",
			metrics_snapshot_id: "metrics.main",
			artifact: {
				relative_path: "screenshots/capture-main.png",
				sha256: "a".repeat(64),
				byte_count: 1_024,
				viewport: { width: 800, height: 600 },
				action_id: "action.initial",
				captured_at: "2026-07-21T10:00:00.000Z",
			},
		},
		metrics: {
			snapshot_id: "metrics.main",
			capture_id: "capture.main",
			action_id: "action.initial",
			viewport_id: "viewport.desktop",
			dom_snapshot_id: "dom.main",
			viewport: { width: 800, height: 600 },
			page: {
				scroll_left: 0,
				scroll_top: 0,
				client_width: 800,
				client_height: 600,
				scroll_width: 800,
				scroll_height: 600,
			},
			bounds: [
				{
					bounds_id: "bounds.root",
					element_id: "captain",
					x: 0,
					y: 0,
					width: 800,
					height: 600,
				},
				{
					bounds_id: "bounds.cta",
					element_id: "cta",
					x: 40,
					y: 40,
					width: 120,
					height: 40,
				},
			],
			regions: [] as Array<{
				region_id: string;
				element_id: string;
				bounds_id: string;
				client_width: number;
				client_height: number;
				scroll_width: number;
				scroll_height: number;
				scroll_left: number;
				scroll_top: number;
				overflow_x: "visible" | "hidden" | "auto" | "scroll";
				overflow_y: "visible" | "hidden" | "auto" | "scroll";
			}>,
		},
		content_requirements: [contentRequirement("requirement.cta", "cta")],
		allowed_horizontal_overflow_region_ids: [] as string[],
	};
}

type MutableEvidence = ReturnType<typeof baseEvidence>;

function contentRequirement(requirementId: string, targetElementId: string) {
	return {
		requirement_id: requirementId,
		target_element_id: targetElementId,
		required_tag: "button" as string | null,
		required_role: "button" as string | null,
		required_text: "Plan a visit" as string | null,
		require_accessible_name: true,
		critical: true,
	};
}

function addVisibleElement(
	value: MutableEvidence,
	input: {
		elementId: string;
		boundsId: string;
		x: number;
		y: number;
		width: number;
		height: number;
		critical: boolean;
		required: boolean;
	},
): void {
	value.dom.elements.push({
		element_id: input.elementId,
		parent_element_id: "captain",
		tag_name: "div",
		role: null,
		accessible_name: "",
		text: "",
		critical: input.critical,
		required_in_viewport: input.required,
		visibility: "visible",
		bounds_id: input.boundsId,
		region_id: null,
	});
	value.metrics.bounds.push({
		bounds_id: input.boundsId,
		element_id: input.elementId,
		x: input.x,
		y: input.y,
		width: input.width,
		height: input.height,
	});
}

function overlappingSensitiveEvidence(
	elementCount: number,
	clippedRequiredElementCount: number,
	marker: string,
): MutableEvidence {
	const value = baseEvidence();
	while (value.dom.elements.length < elementCount) {
		const index = value.dom.elements.length;
		addVisibleElement(value, {
			elementId: `${marker}.${index}`,
			boundsId: `bounds.${marker}.${index}`,
			x: 0,
			y: 0,
			width: 100,
			height: 100,
			critical: true,
			required: false,
		});
	}
	for (const [index, element] of value.dom.elements.entries()) {
		element.parent_element_id = null;
		element.text = `NIMBLINGS_WEBVIS_CANARY_${marker.toUpperCase()}_${index}`;
		element.accessible_name = `token=${marker}-secret-${index}`;
		element.critical = true;
		element.required_in_viewport = index < clippedRequiredElementCount;
	}
	for (const bounds of value.metrics.bounds) {
		bounds.x = clippedRequiredElementCount > 0 ? 802 : 0;
		bounds.y = 0;
		bounds.width = 100;
		bounds.height = 100;
	}
	value.metrics.page.scroll_width = 802;
	value.content_requirements = [
		contentRequirement("requirement.missing", "missing.target"),
	];
	return value;
}

function addOverflowRegion(
	value: MutableEvidence,
	overflowX: "hidden" | "auto",
): void {
	addVisibleElement(value, {
		elementId: "code.region",
		boundsId: "bounds.code.region",
		x: 300,
		y: 100,
		width: 300,
		height: 120,
		critical: false,
		required: false,
	});
	value.metrics.regions.push({
		region_id: "region.code",
		element_id: "code.region",
		bounds_id: "bounds.code.region",
		client_width: 300,
		client_height: 120,
		scroll_width: 302,
		scroll_height: 120,
		scroll_left: 0,
		scroll_top: 0,
		overflow_x: overflowX,
		overflow_y: "visible",
	});
}

function serializedBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function nestedPlainObject(depth: number, key: string, leaf: string): unknown {
	let value: unknown = leaf;
	for (let index = 0; index < depth; index += 1) {
		value = { [key]: value };
	}
	return value;
}

function evidenceAtSerializedBytes(targetBytes: number): MutableEvidence {
	const value = baseEvidence();
	let index = 0;
	while (serializedBytes(value) < targetBytes) {
		const before = serializedBytes(value);
		const element = {
			element_id: `padding.${index}`,
			parent_element_id: "captain",
			tag_name: "div",
			role: null,
			accessible_name: "",
			text: "",
			critical: false,
			required_in_viewport: false,
			visibility: "hidden" as const,
			bounds_id: null,
			region_id: null,
		};
		value.dom.elements.push(element);
		const emptySize = serializedBytes(value);
		const gapBefore = targetBytes - before;
		const overhead = emptySize - before;
		if (gapBefore < overhead) {
			value.dom.elements.pop();
			const previous = value.dom.elements.at(-1);
			assert(previous);
			assert(previous.element_id.startsWith("padding."));
			const shrinkBy = overhead - gapBefore;
			assert(previous.text.length >= shrinkBy);
			previous.text = previous.text.slice(0, previous.text.length - shrinkBy);
			value.dom.elements.push(element);
			break;
		}
		const fill = Math.min(
			targetBytes - emptySize,
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.textBytes,
		);
		element.text = "x".repeat(fill);
		index += 1;
	}
	assert.equal(serializedBytes(value), targetBytes);
	return value;
}

type ResourceFixture = Readonly<{
	parentRoot: string;
	repositoryRoot: string;
	protectedRoot: string;
	sentinelPath: string;
	owned: ReplayResourceOwnedPaths;
}>;

type ResourceRunResult = Readonly<{
	report: ReplayResourceFinalReport;
	observedControls: readonly ObservedProcessControl[];
	liveEvidence: readonly LiveResourceObservationEvidence[];
	causalCoordinates?: CausalCoordinateEvidence;
	buildManifest?: readonly BuildManifestFileEvidence[];
}>;

type CausalCoordinateEvidence = Readonly<{
	flow_run_id: string;
	graph_version_id: string;
	node_run_id: string;
	turn_id: string;
	model_calls: readonly Readonly<{
		model_call_id: string;
		operation_id: string;
		created_event_seq: number;
		last_event_seq: number;
	}>[];
	tool_invocations: readonly Readonly<{
		tool_invocation_id: string;
		operation_id: string;
		tool_call_id: string;
		tool_id: string;
		created_event_seq: number;
		last_event_seq: number;
	}>[];
	node_result_id: string;
}>;

type BuildManifestFileEvidence = Readonly<{
	source_path: string;
	output_path: string;
	source_sha256: string;
	output_sha256: string;
}>;

async function runCausalWebsiteBuild(): Promise<ResourceRunResult> {
	const fixture = createResourceFixture("success");
	let scope: ReplayResourceScope | undefined;
	let db: SessionDbHandle | undefined;
	let liveObservationPump: LiveResourceObservationPump | undefined;
	let finalReport: ReplayResourceFinalReport | undefined;
	let bodyError: unknown;
	let cleanupError: unknown;
	let outcome: ReplayResourceAttemptOutcome = "failed";
	let causalCoordinates: CausalCoordinateEvidence | undefined;
	let buildManifest: readonly BuildManifestFileEvidence[] | undefined;
	const observedControls: ObservedProcessControl[] = [];

	try {
		requireNativeReplayResourceObserver();
		scope = await createWebsiteResourceScope(fixture, "success");
		const mutationBoundary = await createReplayFileMutationBoundary(
			scope.ownedPaths.workspace,
		);
		await assertMutationBoundaryRejectsOutsidePaths(
			mutationBoundary,
			scope.ownedPaths.workspace,
			fixture.parentRoot,
		);

		liveObservationPump = createLiveResourceObservationPump(scope);
		const supervisor = createScopedSupervisor(
			scope,
			liveObservationPump,
			observedControls,
		);
		const opened = await openSessionDb({
			session_id: SESSION_ID,
			project_root: scope.ownedPaths.workspace,
			state_dir: scope.ownedPaths.session,
		});
		db = opened.db;
		await persistCompiledGraph(db, GRAPH_VERSION_ID, buildWebsiteGraph());

		const adapter = new CausalWebsiteBuildAdapter(scope.ownedPaths.workspace);
		const clock = createDeterministicClock({
			now: "2026-07-21T10:00:00.000Z",
			step_ms: 1,
		});
		const services = createAINodeExecutionServices({
			teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("comp-webvis-001"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "website-build" },
			adapter,
			extraHandlers: [
				...createFileSystemToolHandlers({
					defaultCwd: scope.ownedPaths.workspace,
					replayMutationBoundary: mutationBoundary,
				}),
				...createForegroundRealShellToolHandlers({
					defaultCwd: scope.ownedPaths.workspace,
					supervisor,
				}),
			],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: GRAPH_VERSION_ID,
			clientCommandId: "client_command_comp_webvis_001",
			requestedBy: {
				actorId: ACTOR_ID,
				conversationId: CONVERSATION_ID,
				turnId: CAPTAIN_TURN_ID,
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		if (drained.terminalStatus !== "succeeded") {
			throw new Error(
				`Website FlowRun failed: ${JSON.stringify({
					drained,
					flowRun: await readFlowRun(db, started.flowRunId),
					modelCalls: await listModelCallsSync(db, {
						flow_run_id: started.flowRunId,
					}),
					invocations: await listToolInvocationsSync(db, {
						flow_run_id: started.flowRunId,
					}),
				})}`,
			);
		}

		const flowRun = await readFlowRun(db, started.flowRunId);
		expect(flowRun).toMatchObject({
			flow_run_id: started.flowRunId,
			graph_version_id: GRAPH_VERSION_ID,
			status: "succeeded",
			active: false,
		});
		const modelCalls = await listModelCallsSync(db, {
			flow_run_id: started.flowRunId,
		});
		const invocations = await listToolInvocationsSync(db, {
			flow_run_id: started.flowRunId,
		});
		const nodeRuns = await listNodeRunsSync(db, started.flowRunId);
		const nodeResults = await listNodeResultsSync(db, started.flowRunId);
		const websiteNodeRuns = nodeRuns.filter(
			(row) => row.graph_node_id === GRAPH_NODE_ID,
		);
		expect(modelCalls).toHaveLength(3);
		expect(invocations.map((row) => row.tool_id)).toEqual([
			...SOURCE_FILES.map(() => "tool:file.write"),
			"tool:shell.exec",
			"tool:ai_node.complete",
		]);
		expect(invocations.map((row) => row.source_model_tool_call_id)).toEqual([
			...CREATE_CALL_IDS,
			TOOL_CALL_IDS.build,
			TOOL_CALL_IDS.complete,
		]);
		expect(websiteNodeRuns).toHaveLength(1);
		const websiteNodeRun = must(websiteNodeRuns[0]);
		const nodeResult = must(nodeResults[0]);
		expect(websiteNodeRun).toMatchObject({
			flow_run_id: started.flowRunId,
			graph_node_id: GRAPH_NODE_ID,
			attempt: 1,
			status: "succeeded",
		});
		expect(nodeResults).toEqual([
			expect.objectContaining({
				node_run_id: websiteNodeRun.node_run_id,
				graph_node_id: GRAPH_NODE_ID,
				attempt: 1,
				result_text: HANDOFF,
			}),
		]);
		expect(websiteNodeRun.result_node_result_id).toBe(
			nodeResult.node_result_id,
		);
		expect(invocations[WRITE_COUNT + 1]).toMatchObject({
			source_model_call_id: modelCalls[2]?.model_call_id,
			source_model_tool_call_id: TOOL_CALL_IDS.complete,
			tool_id: "tool:ai_node.complete",
			node_run_id: websiteNodeRun.node_run_id,
		});
		assertRuntimeLineageAndChronology(modelCalls, invocations, started.flowRunId);
		causalCoordinates = {
			flow_run_id: started.flowRunId,
			graph_version_id: GRAPH_VERSION_ID,
			node_run_id: websiteNodeRun.node_run_id,
			turn_id: string(modelCalls[0]?.turn_id),
			model_calls: modelCalls.map((row) => ({
				model_call_id: row.model_call_id,
				operation_id: row.operation_id,
				created_event_seq: row.created_event_seq,
				last_event_seq: row.last_event_seq,
			})),
			tool_invocations: invocations.map((row) => ({
				tool_invocation_id: row.tool_invocation_id,
				operation_id: row.operation_id,
				tool_call_id: string(row.source_model_tool_call_id),
				tool_id: row.tool_id,
				created_event_seq: eventSeq(
					row.created_event_seq,
					`ToolInvocation ${row.tool_invocation_id} creation`,
				),
				last_event_seq: eventSeq(
					row.last_event_seq,
					`ToolInvocation ${row.tool_invocation_id} terminal`,
				),
			})),
			node_result_id: nodeResult.node_result_id,
		};

		expect(adapter.requests).toHaveLength(3);
		const storedRequests = [...adapter.requests];
		const initialRequest = must(storedRequests[0]);
		const postFileRequest = must(storedRequests[1]);
		const postBuildRequest = must(storedRequests[2]);
		expect(toolResults(initialRequest)).toHaveLength(0);
		expect(toolResults(postFileRequest).at(-1)).toMatchObject({
			toolCallId: CREATE_CALL_IDS.at(-1),
			toolId: "tool:file.write",
			ok: true,
		});
		expect(toolResults(postBuildRequest).at(-1)).toMatchObject({
			toolCallId: TOOL_CALL_IDS.build,
			toolId: "tool:shell.exec",
			ok: true,
			structured: {
				command_display: BUILD_COMMAND,
				exit_code: 0,
				timed_out: false,
			},
		});
		expect(toolResults(postBuildRequest).at(-1)?.modelText).toContain(
			BUILD_MARKER,
		);
		expect(
			toolResults(postBuildRequest).at(-1)?.contentRefs?.length ?? 0,
		).toBe(0);

		const createdFiles = invocations
			.slice(0, WRITE_COUNT)
			.map((row) => record(resultRecord(row.result_json).structured));
		expect(invocations.slice(0, WRITE_COUNT)).toMatchObject(
			SOURCE_FILES.map(() => ({ outcome: "success" })),
		);
		expect(createdFiles.map((file) => file.created)).toEqual(
			SOURCE_FILES.map(() => true),
		);
		expect(createdFiles.map((file) => file.path)).toEqual(
			SOURCE_FILES.map(([path]) =>
				join(must(scope).ownedPaths.workspace, path),
			),
		);
		for (const [index, [path]] of SOURCE_FILES.entries()) {
			expect(createdFiles[index]?.after_hash).toBe(SOURCE_SHA256.get(path));
			expect(createdFiles[index]?.before_hash).toBeUndefined();
			expect(createdFiles[index]?.diff_artifact_id).toBeUndefined();
			const diff = string(createdFiles[index]?.diff_inline);
			expect(diff).toContain(
				`Index: ${join(scope.ownedPaths.workspace, path)}`,
			);
			expect(diff).toContain("@@ -0,0 +1,");
		}

		const shellResult = resultRecord(invocations[WRITE_COUNT]?.result_json);
		const shellStructured = record(shellResult.structured);
		expect(invocations[WRITE_COUNT]).toMatchObject({ outcome: "success" });
		expect(shellResult.ok).toBe(true);
		expect(shellStructured).toMatchObject({
			command_display: BUILD_COMMAND,
			exit_code: 0,
			timed_out: false,
		});
		expect(stringOrEmpty(shellStructured.stdout_preview)).toContain(BUILD_MARKER);
		expect(shellResult.contentRefs).toBeUndefined();
			expect(invocations[WRITE_COUNT + 1]).toMatchObject({
				outcome: "success",
		});
		expect(resultRecord(invocations[WRITE_COUNT + 1]?.result_json)).toMatchObject({
			ok: true,
			structured: { kind: "ai_node.complete", text: HANDOFF },
		});
		expect(adapter.completionGuardRejectsForTest("failed")).toBe(true);
		expect(adapter.completionGuardRejectsForTest("timed_out")).toBe(true);

		const detailContext = createAppServerContextWithoutCaptain({
			sessionId: SESSION_ID,
			db,
			ids: createDeterministicIdSource("comp-webvis-detail"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "website-build" },
			adapter,
			projectRoot: scope.ownedPaths.workspace,
			shellRuntime: "disabled",
		});
		const fileDetail = await readOperationDetail(
			detailContext,
			must(invocations[0]).operation_id,
		);
		const shellDetail = await readOperationDetail(
			detailContext,
			must(invocations[WRITE_COUNT]).operation_id,
		);
		expect(fileDetail).toMatchObject({
			status: "ok",
			detail_kind: "file_change",
			view: {
				kind: "file_change",
				change_kind: "write",
				created: true,
			},
		});
		expect(shellDetail).toMatchObject({
			status: "ok",
			detail_kind: "shell",
				view: {
					kind: "shell",
					command: BUILD_COMMAND,
				},
		});

		assertBuiltWebsite(scope.ownedPaths.workspace);
		buildManifest = readBuildManifestEvidence(scope.ownedPaths.workspace);
		await liveObservationPump.stopAndDrain();
		expect(observedControls).toHaveLength(1);
		expect(observedControls[0]?.isTreeAlive()).toBe(false);
		for (const evidence of liveObservationPump.evidence) {
			expect(evidence.started_while_alive).toBeGreaterThan(0);
			expect(evidence.completed_while_alive).toBeGreaterThan(0);
			expect(evidence.clean_completed_while_alive).toBeGreaterThan(0);
			expect(evidence.statuses.every((status) => status === "clean")).toBe(
				true,
			);
		}
		const preFinalize = scope.snapshot();
		expect(preFinalize.ledger.observed.sockets).toEqual([]);
		expect(preFinalize.ledger.granted.ports).toEqual([]);
		expect(listRelativeFiles(scope.ownedPaths.workspace)).toEqual(
			[...SOURCE_FILES.map(([path]) => path), ...OUTPUT_FILES].sort(),
		);
		outcome = "succeeded";
	} catch (error) {
		bodyError = error;
	} finally {
		try {
			if (liveObservationPump) await liveObservationPump.stopAndDrain();
			if (db) await closeSessionDb(db);
			if (scope) {
				finalReport = await scope.finalize(outcome);
				assertResourceCleanup(finalReport, fixture);
				if (outcome === "succeeded") assertSuccessManifest(finalReport);
			}
		} catch (error) {
			cleanupError = error;
		} finally {
			try {
				removeFixtureScaffolding(fixture);
			} catch (error) {
				cleanupError = cleanupError
					? new AggregateError([cleanupError, error], "Fixture cleanup failed")
					: error;
			}
		}
	}

	if (bodyError || cleanupError) {
		throw new AggregateError(
			[bodyError, cleanupError].filter((error) => error !== undefined),
			"COMP-WEBVIS-001 runtime or cleanup failed",
		);
	}
	assert(finalReport);
	return {
		report: finalReport,
		observedControls,
		liveEvidence: liveObservationPump?.evidence ?? [],
		causalCoordinates: must(causalCoordinates),
		buildManifest: must(buildManifest),
	};
}

class CausalWebsiteBuildAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	private readonly seenChains = new Set<string>();
	private readonly seenModelCallIds = new Set<string>();
	private conversationId?: string;

	constructor(private readonly workspace: string) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.assertCommonRequest(input);
		const results = toolResults(input.request);
		const chain =
			results.map((result) => result.toolCallId).join("|") || "initial";
		if (this.seenChains.has(chain)) {
			throw new Error(`Duplicate website-build chain: ${chain}`);
		}
		this.seenChains.add(chain);
		this.requests.push(input.request);
		const toolCalls = this.responseForChain(chain, results);
		for (const toolCall of toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				tool_calls: toolCalls,
				stop_reason: "tool_calls",
			},
		};
	}

	completionGuardRejectsForTest(kind: "failed" | "timed_out"): boolean {
		const synthetic: NonNullable<ModelInputItem["tool_result"]> = {
			toolCallId: TOOL_CALL_IDS.build,
			toolId: "tool:shell.exec",
			toolArguments: shellArguments(),
			ok: false,
			structured: {
				command_display: BUILD_COMMAND,
				exit_code: kind === "failed" ? 7 : null,
				timed_out: kind === "timed_out",
				stdout_preview: "",
				stderr_preview: "",
			},
			modelText: "",
		};
		try {
			this.assertSuccessfulBuildResult(synthetic);
			return false;
		} catch {
			return true;
		}
	}

	private assertCommonRequest(input: AdapterStreamInput): void {
		assert(input.call_context, "durable call context is required");
		assert(!this.seenModelCallIds.has(input.call_context.model_call_id));
		this.seenModelCallIds.add(input.call_context.model_call_id);
		assert.deepEqual(input.request.model, {
			provider_id: "fake",
			model_id: "website-build",
		});
		assert.equal(input.request.provenance.session_id, SESSION_ID);
		assert.equal(input.request.provenance.graph_version_id, GRAPH_VERSION_ID);
		assert.equal(input.request.provenance.graph_node_id, GRAPH_NODE_ID);
		const conversationId = input.request.provenance.conversation_id;
		assert(conversationId);
		this.conversationId ??= conversationId;
		assert.equal(conversationId, this.conversationId);
		assert(input.request.provenance.turn_id);
		assert(input.request.provenance.flow_run_id);
		assert(input.request.provenance.node_run_id);
		assert(input.request.input.some((item) => item.layer === "node_tasks" && item.text.includes(PROMPT)));
		const visibleTools = new Set(input.request.tools?.map((tool) => tool.id));
		for (const toolId of [
			"tool:file.write",
			"tool:shell.exec",
			"tool:ai_node.complete",
		]) {
			assert(visibleTools.has(toolId), `Missing visible tool ${toolId}`);
		}
		for (const toolId of visibleTools) {
			assert(!/browser|playwright|screenshot/i.test(toolId));
		}
	}

	private responseForChain(
		chain: string,
		results: NonNullable<ModelInputItem["tool_result"]>[],
	): ModelToolCall[] {
		switch (chain) {
			case "initial":
				assert.equal(results.length, 0);
				return SOURCE_FILES.map(([path, content], index) => ({
					tool_call_id: must(CREATE_CALL_IDS[index]),
					tool_id: "tool:file.write",
					arguments_json: { path, content, create_dirs: true, overwrite: false },
				}));
			case CREATE_CHAIN:
				this.assertCreateResults(results);
				return [shellToolCall()];
			case `${CREATE_CHAIN}|${TOOL_CALL_IDS.build}`:
				this.assertCreateResults(results);
				this.assertSuccessfulBuildResult(results[WRITE_COUNT]);
				return [{
					tool_call_id: TOOL_CALL_IDS.complete,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: HANDOFF },
				}];
			default:
				throw new Error(`Unexpected website-build chain: ${chain}`);
		}
	}

	private assertCreateResults(
		results: NonNullable<ModelInputItem["tool_result"]>[],
	): void {
		const created = results.slice(0, WRITE_COUNT);
		assert(created.every((result) => result.toolId === "tool:file.write" && result.ok));
		const files = created.map((result) => record(result.structured));
		assert.deepEqual(
			files.map((file) => ({ path: file.path, created: file.created })),
			SOURCE_FILES.map(([path]) => ({
				path: join(this.workspace, path),
				created: true,
			})),
		);
		for (const [index, [path]] of SOURCE_FILES.entries()) {
			assert.equal(files[index]?.after_hash, SOURCE_SHA256.get(path));
			assert.equal(typeof files[index]?.diff_inline, "string");
			assert.equal(files[index]?.diff_artifact_id, undefined);
		}
	}

	private assertSuccessfulBuildResult(
		result: NonNullable<ModelInputItem["tool_result"]> | undefined,
	): void {
		assert(result);
		assert.equal(result.toolId, "tool:shell.exec");
		assert.deepEqual(result.toolArguments, shellArguments());
		assert.equal(result.ok, true);
		const structured = record(result.structured);
		assert.equal(structured.command_display, BUILD_COMMAND);
		assert.equal(structured.exit_code, 0);
		assert.equal(structured.timed_out, false);
		assert(stringOrEmpty(structured.stdout_preview).includes(BUILD_MARKER));
		assert(stringOrEmpty(result.modelText).includes(BUILD_MARKER));
		assert.equal(result.contentRefs?.length ?? 0, 0);
	}
}

function buildWebsiteGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode(GRAPH_NODE_ID, {
			context_mode: "fresh",
			label: "Static website build",
			initial_prompt: PROMPT,
		})
		.end("end")
		.edge("e_start_website", "start", GRAPH_NODE_ID)
		.edge("e_website_end", GRAPH_NODE_ID, "end")
		.build();
}

function shellToolCall(): ModelToolCall {
	return {
		tool_call_id: TOOL_CALL_IDS.build,
		tool_id: "tool:shell.exec",
		arguments_json: shellArguments(),
	};
}

function shellArguments() {
	return {
		command: BUILD_COMMAND,
		mode: "foreground",
		timeout_ms: 15_000,
		output_limit: {
			max_stdout_bytes: 64 * 1024,
			max_stderr_bytes: 64 * 1024,
		},
	};
}

function toolResults(
	request: ModelRequest,
): NonNullable<ModelInputItem["tool_result"]>[] {
	return request.input.flatMap((item) =>
		item.kind === "tool_result" && item.tool_result ? [item.tool_result] : [],
	);
}

function assertRuntimeLineageAndChronology(
	modelCalls: Awaited<ReturnType<typeof listModelCallsSync>>,
	invocations: Awaited<ReturnType<typeof listToolInvocationsSync>>,
	flowRunId: string,
): void {
	const conversationId = string(modelCalls[0]?.conversation_id);
	expect(new Set(modelCalls.map((row) => row.conversation_id))).toEqual(
		new Set([conversationId]),
	);
	expect(new Set(modelCalls.map((row) => row.node_run_id)).size).toBe(1);
	expect(new Set(modelCalls.map((row) => row.turn_id)).size).toBe(1);
	expect(new Set(modelCalls.map((row) => row.model_call_id)).size).toBe(3);
	expect(new Set(modelCalls.map((row) => row.operation_id)).size).toBe(3);
	expect(new Set(invocations.map((row) => row.operation_id)).size).toBe(WRITE_COUNT + 2);
	expect(
		new Set([
			...modelCalls.map((row) => row.operation_id),
			...invocations.map((row) => row.operation_id),
		]).size,
	).toBe(WRITE_COUNT + 5);
	// The first model call made every file.write; each later call made one tool call.
	const callInvocations = [
		invocations.slice(0, WRITE_COUNT),
		invocations.slice(WRITE_COUNT, WRITE_COUNT + 1),
		invocations.slice(WRITE_COUNT + 1),
	];
	for (const [index, row] of modelCalls.entries()) {
		expect(row).toMatchObject({
			flow_run_id: flowRunId,
				graph_version_id: GRAPH_VERSION_ID,
				graph_node_id: GRAPH_NODE_ID,
				conversation_id: conversationId,
			turn_id: expect.any(String),
			operation_status: "finished",
			outcome: "success",
		});
		expect(row.created_event_seq).toBeLessThan(row.last_event_seq);
		for (const invocation of must(callInvocations[index])) {
			expect(invocation).toMatchObject({
				flow_run_id: flowRunId,
				node_run_id: row.node_run_id,
				graph_version_id: GRAPH_VERSION_ID,
				graph_node_id: GRAPH_NODE_ID,
				conversation_id: conversationId,
				turn_id: row.turn_id,
				source_model_call_id: row.model_call_id,
				operation_status: "finished",
			});
			const invocationCreatedEventSeq = eventSeq(
				invocation.created_event_seq,
				`ToolInvocation ${invocation.tool_invocation_id} creation`,
			);
			const invocationLastEventSeq = eventSeq(
				invocation.last_event_seq,
				`ToolInvocation ${invocation.tool_invocation_id} terminal`,
			);
			expect(row.last_event_seq).toBeLessThan(invocationCreatedEventSeq);
			expect(invocationCreatedEventSeq).toBeLessThan(
				invocationLastEventSeq,
			);
			if (index + 1 < modelCalls.length) {
				expect(invocationLastEventSeq).toBeLessThan(
					must(modelCalls[index + 1]).created_event_seq,
				);
			}
		}
	}
}

function assertBuiltWebsite(workspace: string): void {
	const expectedFiles = [
		...SOURCE_FILES.map(([path]) => path),
		...OUTPUT_FILES,
	].sort();
	expect(listRelativeFiles(workspace)).toEqual(expectedFiles);
	for (const [path, content] of SOURCE_FILES) {
		expect(readFileSync(join(workspace, path), "utf8")).toBe(content);
	}
	for (const sourcePath of [
		"src/index.html",
		"src/styles.css",
		"src/app.js",
	] as const) {
		const outputPath = sourcePath.replace(/^src\//, "dist/");
		expect(readFileSync(join(workspace, outputPath))).toEqual(
			readFileSync(join(workspace, sourcePath)),
		);
	}
	const manifestFiles = readBuildManifestEvidence(workspace);
	expect(manifestFiles).toHaveLength(3);
	for (const [index, sourcePath] of [
		"src/index.html",
		"src/styles.css",
		"src/app.js",
	].entries()) {
		const outputPath = sourcePath.replace(/^src\//, "dist/");
		const digest = sha256(readFileSync(join(workspace, sourcePath)));
		expect(manifestFiles[index]).toEqual({
			source_path: sourcePath,
			output_path: outputPath,
			source_sha256: digest,
			output_sha256: digest,
		});
	}
	expect(BUILD_SCRIPT).toContain('from "node:crypto"');
	expect(BUILD_SCRIPT).toContain('from "node:fs/promises"');
	expect(BUILD_SCRIPT).not.toMatch(
		/https?:|fetch\(|listen\(|playwright|browser/i,
	);
	expect(PACKAGE_JSON).not.toContain('"dependencies"');
}

function readBuildManifestEvidence(
	workspace: string,
): readonly BuildManifestFileEvidence[] {
	const manifest = record(
		JSON.parse(
			readFileSync(join(workspace, "dist/build-manifest.json"), "utf8"),
		),
	);
	assert.equal(manifest.schema_version, 1);
	return array(manifest.files).map((value) => {
		const file = record(value);
		return {
			source_path: string(file.source_path),
			output_path: string(file.output_path),
			source_sha256: string(file.source_sha256),
			output_sha256: string(file.output_sha256),
		};
	});
}

function assertSuccessManifest(report: ReplayResourceFinalReport): void {
	const expectedPaths = [
		"dist",
		"dist/app.js",
		"dist/build-manifest.json",
		"dist/index.html",
		"dist/styles.css",
		"package.json",
		"scripts",
		"scripts/build.mjs",
		"src",
		"src/app.js",
		"src/index.html",
		"src/styles.css",
	].sort();
	expect(
		report.ledger.observed.workspace_changes
			.map((change) => change.path)
			.sort(),
	).toEqual(expectedPaths);
	expect(
		report.ledger.observed.workspace_changes.every(
			(change) => change.change === "created",
		),
	).toBe(true);
	expect(report.ledger.observed.sockets).toEqual([]);
	expect(report.ledger.observed.protected_root_changes).toEqual([]);
	expect(report.ledger.verified.ports).toEqual([]);
	expect(
		report.ledger.observed.processes.some((row) => row.role === "captain"),
	).toBe(true);
	expect(
		report.ledger.observed.processes.some((row) => row.role === "descendant"),
	).toBe(true);
	const root = report.ledger.observed.processes.find(
		(row) => row.role === "captain",
	);
	assert(root);
	for (const descendant of report.ledger.observed.processes.filter(
		(row) => row.role === "descendant",
	)) {
		expect(descendant.process_group_id).toBe(root.process_group_id);
	}
}

async function runResourceOutcome(input: {
	outcome: Exclude<ReplayResourceAttemptOutcome, "succeeded">;
	command: string;
	timeoutMs: number;
	cancel: boolean;
}): Promise<ResourceRunResult> {
	const fixture = createResourceFixture(input.outcome);
	let scope: ReplayResourceScope | undefined;
	let pump: LiveResourceObservationPump | undefined;
	let finalReport: ReplayResourceFinalReport | undefined;
	let bodyError: unknown;
	let cleanupError: unknown;
	const observedControls: ObservedProcessControl[] = [];

	try {
		requireNativeReplayResourceObserver();
		scope = await createWebsiteResourceScope(fixture, input.outcome);
		const mutationBoundary = await createReplayFileMutationBoundary(
			scope.ownedPaths.workspace,
		);
		await assertMutationBoundaryRejectsOutsidePaths(
			mutationBoundary,
			scope.ownedPaths.workspace,
			fixture.parentRoot,
		);
		const cancellation = new MutableCancellationSignal();
		// Cancel only after a clean observation of the live command.
		pump = createLiveResourceObservationPump(scope, input.cancel ? () => cancellation.abort("cancelled") : undefined);
		const supervisor = createScopedSupervisor(scope, pump, observedControls);
		const shellResult = await supervisor.runForeground(
			{
				command: input.command,
				cwd: scope.ownedPaths.workspace,
				mode: "foreground",
				timeout_ms: testTime(input.timeoutMs),
				output_limit: {
					max_stdout_bytes: 64 * 1024,
					max_stderr_bytes: 64 * 1024,
				},
			},
			{ cancellation },
		);
		if (input.outcome === "failed") {
			expect(shellResult).toMatchObject({
				status: "exited",
				exit_code: 7,
				timed_out: false,
			});
			expect(shellResult.stderr.text).toContain("EXPECTED_FAILURE");
		} else if (input.outcome === "timed_out") {
			expect(shellResult.timed_out).toBe(true);
			expect(shellResult.exit_code).not.toBe(0);
		} else {
			expect(shellResult).toMatchObject({
				status: "failed",
				timed_out: false,
				error: { code: "tool_cancelled" },
			});
		}
		await pump.stopAndDrain();
		expect(observedControls).toHaveLength(1);
		expect(observedControls[0]?.isTreeAlive()).toBe(false);
		for (const evidence of pump.evidence) {
			expect(evidence.started_while_alive).toBeGreaterThan(0);
			expect(evidence.completed_while_alive).toBeGreaterThan(0);
			expect(evidence.clean_completed_while_alive).toBeGreaterThan(0);
		}
		expect(scope.snapshot().ledger.observed.sockets).toEqual([]);
		expect(scope.snapshot().ledger.granted.ports).toEqual([]);
		expect(listRelativeFiles(scope.ownedPaths.workspace)).toEqual([]);
	} catch (error) {
		bodyError = error;
	} finally {
		try {
			if (pump) await pump.stopAndDrain();
			if (scope) {
				finalReport = await scope.finalize(input.outcome);
				assertResourceCleanup(finalReport, fixture);
				expect(finalReport.ledger.observed.workspace_changes).toEqual([]);
				expect(finalReport.ledger.observed.sockets).toEqual([]);
			}
		} catch (error) {
			cleanupError = error;
		} finally {
			try {
				removeFixtureScaffolding(fixture);
			} catch (error) {
				cleanupError = cleanupError
					? new AggregateError([cleanupError, error], "Fixture cleanup failed")
					: error;
			}
		}
	}

	if (bodyError || cleanupError) {
		throw new AggregateError(
			[bodyError, cleanupError].filter((error) => error !== undefined),
			`COMP-WEBVIS-001 ${input.outcome} cleanup failed`,
		);
	}
	assert(finalReport);
	return {
		report: finalReport,
		observedControls,
		liveEvidence: pump?.evidence ?? [],
	};
}

class MutableCancellationSignal implements ShellCancellationSignal {
	aborted = false;
	reason: ShellCancellationReason | undefined;
	private readonly listeners: Array<(reason: ShellCancellationReason) => void> =
		[];

	onAbort(listener: (reason: ShellCancellationReason) => void): void {
		this.listeners.push(listener);
	}

	abort(reason: ShellCancellationReason): void {
		if (this.aborted) return;
		this.aborted = true;
		this.reason = reason;
		for (const listener of this.listeners) listener(reason);
	}
}

async function createWebsiteResourceScope(
	fixture: ResourceFixture,
	attemptId: string,
): Promise<ReplayResourceScope> {
	return createReplayResourceScope({
		identity: { run_id: "comp-webvis-001", attempt_id: attemptId },
		owned_paths: fixture.owned,
		protected_roots: [
			{ root_id: "fixture_sentinel", path: fixture.protectedRoot },
		],
		git_worktree: {
			repository_root: fixture.repositoryRoot,
			excluded_paths: [],
			control: {
				owner: REPLAY_GIT_CONTROL_OWNER,
				timeout_ms: 30_000,
			},
		},
		observer: requireNativeReplayResourceObserver(),
	});
}

async function assertMutationBoundaryRejectsOutsidePaths(
	boundary: Awaited<ReturnType<typeof createReplayFileMutationBoundary>>,
	workspace: string,
	parentRoot: string,
): Promise<void> {
	for (const path of [
		"../outside.txt",
		join(parentRoot, "absolute-outside.txt"),
	]) {
		await assert.rejects(
			boundary.resolveMutationPath({
				path,
				cwd: undefined,
				default_cwd: workspace,
			}),
			(error: unknown) =>
				error !== null &&
				typeof error === "object" &&
				(error as { code?: unknown }).code === "replay_file_path_not_allowed",
		);
	}
}

function createScopedSupervisor(
	scope: ReplayResourceScope,
	pump: LiveResourceObservationPump,
	observedControls: ObservedProcessControl[],
): ShellProcessSupervisor {
	assert(process.env.PATH, "PATH is required for the supervised Node fixture");
	const scopeObserver = scope.createProcessSpawnObserver({
		PATH: process.env.PATH,
		LANG: "C",
		UNAPPROVED_ENV: "discarded",
	});
	return new ShellProcessSupervisor({
		killGraceMs: 100,
		spawnObserver: {
			prepareSpawn(input) {
				const prepared = scopeObserver.prepareSpawn(input);
				const environment = prepared.environment;
				assert.equal(environment.HOME, scope.ownedPaths.home);
				assert.equal(environment.TMPDIR, scope.ownedPaths.tmpdir);
				assert.equal(environment.PWD, scope.ownedPaths.workspace);
				assert.equal(environment.UNAPPROVED_ENV, undefined);
				assert.equal(environment.PATH, process.env.PATH);
				return {
					environment,
					spawned(control) {
						prepared.spawned(control);
						observedControls.push(control);
						pump.start(control);
					},
					exited(control) {
						pump.stop(control.pid);
						prepared.exited?.(control);
					},
				};
			},
		},
	});
}

function createResourceFixture(attemptId: string): ResourceFixture {
	const parentRoot = mkdtempSync(
		join(tmpdir(), `nimblings-comp-webvis-001-${attemptId}-`),
	);
	console.info(JSON.stringify({ fixture_root: parentRoot, runner_pid: process.pid, listeners: [] }));
	const protectedRoot = join(parentRoot, "protected");
	mkdirSync(protectedRoot);
	const sentinelPath = join(protectedRoot, "sentinel.txt");
	writeFileSync(sentinelPath, PROTECTED_SENTINEL, "utf8");
	return {
		parentRoot,
		repositoryRoot: findRepositoryRoot(import.meta.dirname),
		protectedRoot,
		sentinelPath,
		owned: {
			workspace: join(parentRoot, "workspace"),
			session: join(parentRoot, "session"),
			home: join(parentRoot, "home"),
			tmpdir: join(parentRoot, "tmp"),
		},
	};
}

function assertResourceCleanup(
	report: ReplayResourceFinalReport,
	fixture: ResourceFixture,
): void {
	assert.equal(report.cleanup.status, "completed");
	assert.deepEqual(report.cleanup.errors, []);
	assert.equal(report.ledger.verified.process_scope_empty, true);
	assert.equal(report.ledger.verified.owned_paths_removed, true);
	assert.deepEqual(report.ledger.verified.ports, []);
	assert.deepEqual(report.ledger.observed.protected_root_changes, []);
	assert.deepEqual(report.violations, []);
	assert.equal(readFileSync(fixture.sentinelPath, "utf8"), PROTECTED_SENTINEL);
	for (const path of Object.values(fixture.owned)) {
		assert.equal(existsSync(path), false);
	}
}

function removeFixtureScaffolding(fixture: ResourceFixture): void {
	assert.equal(readFileSync(fixture.sentinelPath, "utf8"), PROTECTED_SENTINEL);
	rmSync(fixture.parentRoot, { recursive: true, force: true });
}

function findRepositoryRoot(start: string): string {
	let current = start;
	while (current !== dirname(current)) {
		if (existsSync(join(current, ".git"))) return current;
		current = dirname(current);
	}
	throw new Error("Could not locate Nimblings repository root");
}

function listRelativeFiles(root: string): string[] {
	const files: string[] = [];
	const visit = (directory: string, prefix: string) => {
		for (const name of readdirSync(directory).sort()) {
			const absolutePath = join(directory, name);
			const relativePath = prefix ? `${prefix}/${name}` : name;
			if (statSync(absolutePath).isDirectory()) {
				visit(absolutePath, relativePath);
			} else {
				files.push(relativePath);
			}
		}
	};
	visit(root, "");
	return files.sort();
}

function sha256(value: string | NodeJS.ArrayBufferView): string {
	return createHash("sha256").update(value).digest("hex");
}

function resultRecord(value: unknown): Record<string, unknown> {
	const result = record(value);
	assert.equal(typeof result.ok, "boolean");
	return result;
}

function must<T>(value: T | null | undefined): T {
	assert(value !== null && value !== undefined);
	return value;
}

function record(value: unknown): Record<string, unknown> {
	assert(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
	assert(Array.isArray(value));
	return value;
}

function string(value: unknown): string {
	assert.equal(typeof value, "string");
	return value as string;
}

function eventSeq(value: unknown, label: string): number {
	assert.equal(typeof value, "number", `${label} Event sequence is missing.`);
	assert(Number.isInteger(value) && (value as number) > 0, `${label} is invalid.`);
	return value as number;
}

function stringOrEmpty(value: unknown): string {
	return typeof value === "string" ? value : "";
}
